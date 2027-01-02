//! 对话流程：处理附件 → 拼上下文 → 流式回复 → 后台维护（滚动总结、长期记忆）。
//! 通过 "chat-event" 事件把过程广播给气泡窗口和聊天窗口。

use crate::awareness::capture::{self, CaptureFailure, Request, Scope};
use crate::awareness::gate::WindowInfo;
use crate::config::{Config, Persona};
use crate::drafts::Draft;
use crate::files::{self, AttachmentIn};
use crate::llm::{self, ChatMessage, Endpoint, ImageUrl, Part};
use crate::memory;
use crate::relation::{self, Relation};
use crate::store::{AttachmentMeta, Message, StoredReasoning};
use crate::{imagegen, tools, windows, AppState};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};

/// 最近几条消息里的图片会原样发给支持视觉的模型，更早的只留占位
const IMAGE_WINDOW: usize = 6;
/// 回复结束后说话动画再保持多久
const TALK_LINGER: Duration = Duration::from_millis(1500);
/// 修改确认框多久没人理就当拒绝
const APPROVAL_TIMEOUT: Duration = Duration::from_secs(300);

#[derive(Default)]
pub struct ChatRuntime {
    busy: AtomicBool,
    cancel: Arc<AtomicBool>,
    maintenance: AtomicBool,
    live: Mutex<Live>,
    approvals: Mutex<HashMap<u64, PendingApproval>>,
    next_approval: AtomicU64,
}

#[derive(Serialize, Clone)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum ChatEvent {
    Begin { persona: String, name: String },
    Finish { persona: String, error: Option<String> },
    User { persona: String, message: Message },
    Start { persona: String },
    Delta { persona: String, text: String },
    Done { persona: String, message: Message },
    /// 对话之外加进来的消息（桌宠主动说的话）
    Added { persona: String, message: Message },
    /// 工具调用进度。status: running / ok / error / denied
    Tool { persona: String, id: String, title: String, status: String, detail: Option<String> },
}

#[derive(Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ChatRequest {
    id: u64,
    persona: String,
    name: String,
    user_id: Option<i64>,
    text: String,
    tools: Vec<ChatEvent>,
    #[serde(skip)]
    sent: Option<Draft>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Failure {
    user_id: Option<i64>,
    error: String,
    #[serde(skip)]
    draft: Draft,
}

#[derive(Default)]
struct Live {
    seq: u64,
    active: Option<ChatRequest>,
    failures: HashMap<String, Failure>,
}

#[derive(Serialize)]
pub struct Snapshot {
    seq: u64,
    active: Option<ChatRequest>,
    failure: Option<Failure>,
}

impl ChatRuntime {
    pub fn is_generating(&self, persona: &str) -> bool {
        self.live.lock().unwrap().active.as_ref().is_some_and(|request| request.persona == persona)
    }

    pub fn forget_failure(&self, persona: &str) {
        self.live.lock().unwrap().failures.remove(persona);
    }

    pub fn snapshot(&self, persona: &str) -> Snapshot {
        let live = self.live.lock().unwrap();
        Snapshot { seq: live.seq, active: live.active.clone(), failure: live.failures.get(persona).cloned() }
    }
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct Update {
    seq: u64,
    request_id: Option<u64>,
    #[serde(flatten)]
    event: ChatEvent,
}

impl Live {
    fn update(&mut self, event: ChatEvent) -> Update {
        self.seq += 1;
        let request_id = self.active.as_ref().map(|run| run.id);
        match &event {
            ChatEvent::Begin { persona, .. } => { self.failures.remove(persona); }
            ChatEvent::Finish { persona, error } => {
                if let (Some(run), Some(error)) = (self.active.take(), error) {
                    // 入库前失败时原稿仍在输入框，不再额外持有已移除的图片。
                    let draft = if run.user_id.is_some() {
                        run.sent.unwrap_or_default()
                    } else {
                        Draft::default()
                    };
                    self.failures.insert(persona.clone(), Failure { user_id: run.user_id, error: error.clone(), draft });
                }
            }
            ChatEvent::Added { .. } => (),
            _ => if let Some(run) = self.active.as_mut() {
                match &event {
                    ChatEvent::User { message, .. } => {
                        run.user_id = Some(message.id);
                        if run.sent.is_none() {
                            run.sent = Some(Draft::from_text(message.display.clone()));
                        }
                    }
                    ChatEvent::Delta { text, .. } => run.text.push_str(text),
                    ChatEvent::Tool { id, .. } => {
                        if let Some(line) = run.tools.iter_mut().find(|e| matches!(e, ChatEvent::Tool { id: key, .. } if key == id)) {
                            *line = event.clone();
                        } else {
                            run.tools.push(event.clone());
                        }
                    }
                    ChatEvent::Done { .. } => { run.text.clear(); run.tools.clear(); }
                    _ => (),
                }
            },
        }
        Update { seq: self.seq, request_id, event }
    }
}

fn emit(app: &AppHandle, event: ChatEvent) {
    let state = app.state::<AppState>();
    let mut live = state.chat.live.lock().unwrap();
    if let (ChatEvent::User { persona, message }, Some(request)) = (&event, &live.active) {
        if let Some(draft) = &request.sent {
            state.drafts.clear_sent(app, persona, draft.version);
        } else {
            // 语音自动发送不消费手写草稿。只有消息入库后才通知界面已发送。
            crate::voice::report_sent(app, persona, &message.display);
        }
    }
    let _ = app.emit("chat-event", live.update(event));
}

#[tauri::command]
pub fn chat_restore(app: AppHandle, persona: String, user_id: i64) -> Result<(), String> {
    let state = app.state::<AppState>();
    let live = state.chat.live.lock().unwrap();
    let failure = live.failures.get(&persona).filter(|f| f.user_id == Some(user_id)).ok_or("这条消息已过期")?;
    state.drafts.restore(&app, &persona, failure.draft.clone())
}

pub(crate) fn set_speech(app: &AppHandle, anim: Option<&'static str>, until: Option<Instant>) {
    let state = app.state::<AppState>();
    let mut s = state.shared.lock().unwrap();
    s.speech = anim;
    s.speech_until = until;
}

pub(crate) fn now_label() -> String {
    let now = crate::clock::now();
    let week = ["一", "二", "三", "四", "五", "六", "日"][chrono::Datelike::weekday(&now).num_days_from_monday() as usize];
    format!("{}（周{}）", now.format("%Y-%m-%d %H:%M"), week)
}

fn today_label() -> String {
    crate::clock::now().format("%Y-%m-%d").to_string()
}

/// 用户消息发给模型的文字：原话 + 文件内容 + 图片转述
fn compose_llm_text(text: &str, blocks: &[String], metas: &[AttachmentMeta]) -> String {
    let mut parts: Vec<String> = Vec::new();
    if !text.trim().is_empty() {
        parts.push(text.to_string());
    }
    parts.extend(blocks.iter().cloned());
    for m in metas.iter().filter(|m| m.kind == "image") {
        if let Some(d) = &m.desc {
            parts.push(format!("【图片：{}】（由视觉模型转述）{}", m.name, d));
        }
    }
    parts.join("\n\n")
}

/// 拼装上下文（稳定内容在前，方便命中前缀缓存）：
/// 人格 → 长期记忆 → 关系说明 → 滚动总结 → 预设对话 → 未总结的历史消息
#[allow(clippy::too_many_arguments)]
pub fn build_context(
    persona: &Persona,
    memory_block: Option<String>,
    summary: Option<String>,
    history: &[Message],
    vision: bool,
    now: &str,
    provider_id: &str,
    relation_note: Option<&str>,
) -> Vec<ChatMessage> {
    let mut system = persona.system_prompt.trim().to_string();
    if let Some(m) = memory_block {
        system.push_str("\n\n");
        system.push_str(&m);
    }
    if relation_note.is_some() {
        system.push_str("\n\n");
        system.push_str(relation::GUIDE);
    }
    if let Some(s) = summary.filter(|s| !s.trim().is_empty()) {
        system.push_str("\n\n## 更早对话的摘要\n");
        system.push_str(&s);
    }
    let mut out = vec![ChatMessage::text("system", system)];
    for d in &persona.begin_dialogs {
        if !d.user.trim().is_empty() && !d.assistant.trim().is_empty() {
            out.push(ChatMessage::text("user", &d.user));
            out.push(ChatMessage::text("assistant", &d.assistant));
        }
    }

    // 聊天命令（@状态 等）的来回不给模型看
    let history: Vec<&Message> = history.iter().filter(|m| !m.llm_text.is_empty()).collect();
    let n = history.len();
    for (i, m) in history.iter().copied().enumerate() {
        let is_last = i + 1 == n;
        let mut text = m.llm_text.clone();
        if is_last && m.role == "user" {
            // 当前时间和关系只放在最后一条，不破坏前面的缓存前缀
            match relation_note {
                Some(r) => text.push_str(&format!("\n\n（当前时间：{now}；{r}）")),
                None => text.push_str(&format!("\n\n（当前时间：{now}）")),
            }
        }
        let images: Vec<&AttachmentMeta> =
            m.attachments.iter().filter(|a| a.kind == "image" && a.desc.is_none()).collect();
        if m.role == "user" && !images.is_empty() {
            if vision && i + IMAGE_WINDOW >= n {
                let mut parts = vec![Part::Text { text }];
                for a in images {
                    match a.file.as_deref().map(files::image_data_url) {
                        Some(Ok(url)) => parts.push(Part::ImageUrl { image_url: ImageUrl { url } }),
                        _ => parts.push(Part::Text { text: format!("【图片：{}（文件已丢失）】", a.name) }),
                    }
                }
                out.push(ChatMessage::parts("user", parts));
                continue;
            }
            for a in images {
                text.push_str(&format!("\n【图片：{}（较早发送，已省略）】", a.name));
            }
        }
        if m.role == "assistant" {
            // 思考过程只传回给产生它的同一个 provider（DeepSeek 带工具时要求完整传回）
            let reasoning = m.reasoning.as_ref().filter(|r| !provider_id.is_empty() && r.provider == provider_id);
            push_tool_history(&mut out, m, reasoning.map_or("", |r| r.tools.as_str()));
            let reply = strip_fake_ops(&text);
            let msg = ChatMessage::text("assistant", if reply.trim().is_empty() { "（已完成）" } else { reply });
            out.push(msg.with_reasoning(reasoning.map_or("", |r| r.final_answer.as_str())));
            continue;
        }
        out.push(ChatMessage::text(&m.role, text));
    }
    out
}

/// 早期版本把"（本轮操作：……）"拼在回复后面，模型学会了模仿这句话而不调用工具，发给模型前去掉
fn strip_fake_ops(text: &str) -> &str {
    match text.rfind("（本轮操作：") {
        Some(i) => text[..i].trim_end(),
        None => text,
    }
}

/// 把这条回复之前执行过的工具调用还原成 assistant(tool_calls) + tool 消息，让模型看到"做事要调用工具"
fn push_tool_history(out: &mut Vec<ChatMessage>, m: &Message, reasoning: &str) {
    let calls: Vec<(&AttachmentMeta, llm::ToolCall)> = m
        .attachments
        .iter()
        .filter(|a| a.kind == "tool")
        .filter_map(|a| {
            let v: Value = serde_json::from_str(a.call.as_deref()?).ok()?;
            Some((a, v))
        })
        .enumerate()
        .map(|(i, (a, v))| {
            let call = llm::ToolCall {
                id: format!("h{}_{i}", m.id),
                kind: "function".into(),
                function: llm::FunctionCall {
                    name: v.get("name").and_then(Value::as_str).unwrap_or_default().into(),
                    arguments: v.get("arguments").and_then(Value::as_str).unwrap_or("{}").into(),
                },
            };
            (a, call)
        })
        .collect();
    if calls.is_empty() {
        return;
    }
    out.push(ChatMessage::assistant_tool_calls("", calls.iter().map(|(_, c)| c.clone()).collect()).with_reasoning(reasoning));
    for (a, c) in &calls {
        let detail = a.desc.clone().unwrap_or_default();
        let result = match a.note.as_deref() {
            Some("ok") if c.function.name == "read_file" => "（读取成功，内容较早，已省略）".to_string(),
            Some("ok") => format!("完成 {detail}"),
            Some("denied") => "用户拒绝了这次修改，文件没有改动。".to_string(),
            _ => format!("失败：{detail}"),
        };
        out.push(ChatMessage::tool_result(&c.id, result));
    }
}

async fn describe_image(ep: &Endpoint, file: &str, user_text: &str) -> Result<String, String> {
    describe_image_url(ep, files::image_data_url(file)?, user_text).await
}

/// 同上，图片直接给 data URL（看屏的原图不落盘）
pub(crate) async fn describe_image_url(ep: &Endpoint, url: String, user_text: &str) -> Result<String, String> {
    let prompt = if user_text.trim().is_empty() {
        "请描述这张图片。".to_string()
    } else {
        format!("用户发这张图时说：{user_text}\n请描述这张图片。")
    };
    llm::chat_once(
        ep,
        &[
            ChatMessage::text(
                "system",
                "你是图片转述助手。用中文客观、具体地描述图片：画面内容、人物和物体、场景、情绪氛围；图中的文字原样转写。不要评论，不要寒暄。",
            ),
            ChatMessage::parts("user", vec![Part::Text { text: prompt }, Part::ImageUrl { image_url: ImageUrl { url } }]),
        ],
        Some(0.2),
    )
    .await
}

struct BusyGuard<'a>(&'a AtomicBool);
impl Drop for BusyGuard<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

/// 用户对一次文件修改的决定
#[derive(Clone, Copy, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Decision {
    Allow,
    AllowTurn,
    Deny,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalRequest {
    persona: String,
    request_id: u64,
    id: u64,
    tool: String,
    path: String,
    diff: String,
    truncated: bool,
    added: usize,
    removed: usize,
    created: bool,
}

struct PendingApproval {
    request: ApprovalRequest,
    full_diff: String,
    answer: tokio::sync::oneshot::Sender<Decision>,
}

#[tauri::command]
pub fn approval_diff(app: AppHandle, id: u64) -> Result<String, String> {
    app.state::<AppState>().chat.approvals.lock().unwrap().get(&id)
        .map(|pending| pending.full_diff.clone()).ok_or_else(|| "该请求已处理或过期".into())
}

/// 弹出确认框（在聊天窗口里），等用户决定；超时、点停止都算拒绝
async fn ask_approval(app: &AppHandle, tool: &str, change: &tools::Change) -> Decision {
    let state = app.state::<AppState>();
    let id = state.chat.next_approval.fetch_add(1, Ordering::SeqCst);
    let (tx, rx) = tokio::sync::oneshot::channel();
    let (added, removed) = change.stats();
    let Some((persona, request_id)) = state.chat.live.lock().unwrap().active.as_ref().map(|run| (run.persona.clone(), run.id)) else {
        return Decision::Deny;
    };
    let full_diff = change.full_diff();
    let diff = tools::Change::preview_diff(&full_diff);
    let req = ApprovalRequest {
        persona,
        request_id,
        id,
        tool: tool.into(),
        path: tools::display(&change.path),
        truncated: diff != full_diff,
        diff,
        added,
        removed,
        created: change.old.is_none(),
    };
    state.chat.approvals.lock().unwrap().insert(id, PendingApproval { request: req.clone(), full_diff, answer: tx });
    let _ = app.emit("tool-approval", req);
    let chat_focused = app
        .get_webview_window(windows::CHAT)
        .map(|w| w.is_visible().unwrap_or(false) && w.is_focused().unwrap_or(false))
        .unwrap_or(false);
    if !chat_focused {
        windows::open_bubble(app, "input");
    }
    set_speech(app, Some("attention"), None);
    let decision = wait_for_approval(rx, &state.chat.cancel, APPROVAL_TIMEOUT).await;
    state.chat.approvals.lock().unwrap().remove(&id);
    let _ = app.emit("tool-approval-done", id);
    set_speech(app, Some("think"), None);
    decision
}

async fn wait_for_approval(
    answer: tokio::sync::oneshot::Receiver<Decision>,
    cancel: &AtomicBool,
    timeout: Duration,
) -> Decision {
    tokio::select! {
        biased;
        _ = llm::wait_cancel(cancel) => Decision::Deny,
        _ = tokio::time::sleep(timeout) => Decision::Deny,
        result = answer => result.unwrap_or(Decision::Deny),
    }
}

#[tauri::command]
pub fn pending_approvals(app: AppHandle) -> Vec<ApprovalRequest> {
    app.state::<AppState>().chat.approvals.lock().unwrap().values().map(|pending| pending.request.clone()).collect()
}

pub fn approve(app: &AppHandle, id: u64, decision: Decision) {
    if let Some(pending) = app.state::<AppState>().chat.approvals.lock().unwrap().remove(&id) {
        let _ = pending.answer.send(decision);
    }
}

/// 仅保存在当前工具轮次中，发送前仍需验证目标和授权。
struct PendingScreen {
    request: Request,
    target: WindowInfo,
    shot: capture::Shot,
    report_id: String,
    call: Option<String>,
}

/// 一轮对话里的工具执行状态
struct Turn<'a> {
    app: &'a AppHandle,
    cfg: &'a Config,
    persona: String,
    allowed: Vec<PathBuf>,
    allow_all_writes: bool,
    /// 记到助手消息里的操作记录（kind = "tool"）和生成的图片
    log: Vec<AttachmentMeta>,
    images: Vec<AttachmentMeta>,
    seq: u32,
    /// 正在执行的这次调用 {"name","arguments"}，记进日志用来重建历史
    current_call: Option<String>,
    /// 本轮是否已调用过 see_screen
    see_screen_used: bool,
    /// 对话模型支持图片时，工具结果后补一条带图的 user 消息（data URL）
    pending_see_image: Option<PendingScreen>,
    chat_supports_vision: bool,
}

impl Turn<'_> {
    fn report(&mut self, call_id: &str, title: &str, status: &str, detail: Option<String>) {
        emit(
            self.app,
            ChatEvent::Tool {
                persona: self.persona.clone(),
                id: call_id.into(),
                title: title.into(),
                status: status.into(),
                detail: detail.clone(),
            },
        );
        if status != "running" {
            self.log.push(AttachmentMeta { kind: "tool".into(), name: title.into(), file: None, desc: detail, note: Some(status.into()), call: self.current_call.clone() });
        }
    }

    /// 执行一次工具调用，返回给模型看的结果文字
    async fn run(&mut self, call: &llm::ToolCall) -> String {
        // 界面上区分每次调用用的 id（有的服务不给 call id，每轮都从 call_0 开始）
        self.seq += 1;
        let rid = format!("t{}", self.seq);
        self.current_call = Some(serde_json::json!({ "name": call.function.name, "arguments": call.function.arguments }).to_string());
        let args: Value = match serde_json::from_str(if call.function.arguments.trim().is_empty() { "{}" } else { &call.function.arguments }) {
            Ok(v) => v,
            Err(e) => return format!("参数不是有效的 JSON：{e}"),
        };
        let s = |k: &str| args.get(k).and_then(Value::as_str).unwrap_or("").to_string();
        let path = s("path");
        match call.function.name.as_str() {
            "read_file" => {
                let title = format!("读取 {path}");
                self.report(&rid, &title, "running", None);
                let r = tools::resolve(&path, &self.allowed, true).and_then(|p| {
                    tools::read(&p, args.get("offset").and_then(Value::as_u64).map(|v| v as usize), args.get("limit").and_then(Value::as_u64).map(|v| v as usize))
                });
                match r {
                    Ok(text) => {
                        self.report(&rid, &title, "ok", None);
                        text
                    }
                    Err(e) => {
                        self.report(&rid, &title, "error", Some(e.clone()));
                        format!("读取失败：{e}")
                    }
                }
            }
            name @ ("write_file" | "edit_file") => {
                let verb = if name == "write_file" { "写入" } else { "修改" };
                let title = format!("{verb} {path}");
                self.report(&rid, &title, "running", None);
                let planned = tools::resolve(&path, &self.allowed, name == "edit_file").and_then(|p| {
                    if name == "write_file" {
                        tools::plan_write(&p, &s("content"))
                    } else {
                        let all = args.get("replace_all").and_then(Value::as_bool).unwrap_or(false);
                        tools::plan_edit(&p, &s("old_string"), &s("new_string"), all)
                    }
                });
                let change = match planned {
                    Ok(c) => c,
                    Err(e) => {
                        self.report(&rid, &title, "error", Some(e.clone()));
                        return format!("{verb}失败：{e}");
                    }
                };
                if !self.allow_all_writes {
                    match ask_approval(self.app, name, &change).await {
                        Decision::Deny => {
                            self.report(&rid, &title, "denied", None);
                            return "用户拒绝了这次修改，文件没有改动。".into();
                        }
                        Decision::AllowTurn => self.allow_all_writes = true,
                        Decision::Allow => {}
                    }
                }
                let (added, removed) = change.stats();
                match change.apply() {
                    Ok(()) => {
                        let detail = format!("+{added} -{removed}");
                        self.report(&rid, &title, "ok", Some(detail.clone()));
                        format!("已{verb} {}（{detail} 行）", tools::display(&change.path))
                    }
                    Err(e) => {
                        self.report(&rid, &title, "error", Some(e.clone()));
                        format!("{verb}失败：{e}")
                    }
                }
            }
            "generate_image" => {
                let prompt = s("prompt");
                let title = format!("画图：{}", prompt.chars().take(40).collect::<String>());
                self.report(&rid, &title, "running", None);
                let store = &self.app.state::<AppState>().store;
                match imagegen::generate(self.cfg, store, &prompt).await {
                    Ok(g) => {
                        let saved = tools::display(&g.saved);
                        self.report(&rid, &title, "ok", Some(saved.clone()));
                        self.images.push(AttachmentMeta { kind: "image".into(), name: prompt.clone(), file: Some(g.file), desc: Some(prompt), note: Some(saved.clone()), call: None });
                        format!("图片已生成并展示给用户，另存在 {saved}。不要在回复里再描述图片链接。")
                    }
                    Err(e) => {
                        self.report(&rid, &title, "error", Some(e.clone()));
                        format!("生图失败：{e}")
                    }
                }
            }
            "see_screen" => self.run_see_screen(&rid, &args).await,
            other => format!("没有名为 {other} 的工具"),
        }
    }

    async fn run_see_screen(&mut self, rid: &str, args: &Value) -> String {
        let title = "看屏";
        self.report(rid, title, "running", None);
        if !(self.cfg.awareness.vision_tool && self.cfg.awareness.vision_authorized) {
            let e = "未授权看屏，或看屏工具已关闭".to_string();
            self.report(rid, title, "error", Some(e.clone()));
            return e;
        }
        if self.see_screen_used {
            let e = "本轮已经看过一次屏幕，请根据已有画面回答".to_string();
            self.report(rid, title, "error", Some(e.clone()));
            return e;
        }
        self.see_screen_used = true;
        let request = Request::Manual(Scope::parse(args.get("scope").and_then(Value::as_str)));
        let target = match capture::resolve_target(request) {
            Ok(target) => target,
            Err(reason) => {
                let error = CaptureFailure::denied(reason, None);
                error.log(request, None, 0);
                let message = error.user_message();
                self.report(rid, title, "error", Some(message.clone()));
                return message;
            }
        };
        let shot = match capture::capture(self.app, request, &target, &self.cfg.awareness).await {
            Ok(shot) => shot,
            Err(error) => {
                error.log(request, Some(&target), 0);
                let message = error.user_message();
                self.report(rid, title, "error", Some(message.clone()));
                return message;
            }
        };
        crate::proactive::manual_capture_succeeded(target.id);
        let screen =
            PendingScreen { target, request, shot, report_id: rid.into(), call: self.current_call.clone() };
        if self.chat_supports_vision {
            // 同一轮的其它工具可能等待用户确认，等它们结束后再复核和保存。
            self.pending_see_image = Some(screen);
            return "截图见下一条，请根据画面回答用户。".into();
        }
        let Some(vision) = self.cfg.provider(self.cfg.roles.vision.as_deref()).filter(|p| p.supports_vision)
        else {
            let message = "没有可用的看图模型，无法理解截图".to_string();
            self.report(rid, title, "error", Some(message.clone()));
            return message;
        };
        let ep = Endpoint::from_provider(vision);
        let (url, record) = match self.finish_screen(&screen) {
            Ok(result) => result,
            Err(message) => return message,
        };
        let prompt = format!("这是用户「{}」窗口的截图", screen.shot.process);
        match describe_image_url(&ep, url, &prompt).await {
            Ok(text) => format!("{record}。画面转述：{text}"),
            Err(e) => format!("{record}。视觉转述失败：{e}"),
        }
    }

    fn finish_screen(&mut self, screen: &PendingScreen) -> Result<(String, String), String> {
        use base64::Engine;
        let shot = &screen.shot;
        let rid = &screen.report_id;
        self.current_call = screen.call.clone();
        let url =
            format!("data:image/png;base64,{}", base64::engine::general_purpose::STANDARD.encode(&shot.png));
        if let Err(error) = capture::verify_current(self.app, screen.request, &screen.target) {
            error.log(screen.request, Some(&screen.target), 0);
            let message = error.user_message();
            self.report(rid, "看屏", "error", Some(message.clone()));
            return Err(message);
        }
        let thumb_file = files::save_image(&shot.thumb_png, "png").map_err(|error| {
            let message = format!("保存缩略图失败：{error}");
            self.report(rid, "看屏", "error", Some(message.clone()));
            message
        })?;
        let record = format!("看了「{}」的窗口（{}×{}）", shot.process, shot.width, shot.height);
        self.report(rid, "看屏", "ok", Some(record.clone()));
        self.images.push(AttachmentMeta {
            kind: "image".into(),
            name: format!("看屏 · {}", shot.process),
            file: Some(thumb_file),
            desc: Some(record.clone()),
            note: Some(record.clone()),
            call: None,
        });
        Ok((url, record))
    }
}

/// 回复里声称完成了文件操作的说法
const CLAIM_WORDS: &[&str] = &[
    "建好", "创建好", "创建了", "新建了", "已创建", "写好", "写入了", "已写入", "写进去", "改好", "修改好", "改完",
    "已修改", "删掉了", "删好", "删除了", "已删除", "保存好", "已保存",
];

/// 模型有时嘴上说"建好啦"却没调用工具（尤其历史里有过这种例子时）
fn claims_file_done(text: &str) -> bool {
    CLAIM_WORDS.iter().any(|w| text.contains(w))
}

const NUDGE: &str = "【系统提示，不是用户说的】你刚才说已经完成了文件操作，但这一轮并没有调用任何工具，文件实际上没有任何变化。\
请现在调用 write_file 或 edit_file 真正完成；如果做不到，就如实告诉用户没有完成。如果你刚才说的根本不是文件操作，就照常回答。不要提到这条提示。";

fn tool_note(allowed: &[PathBuf], with_image: bool, with_see: bool) -> String {
    let mut s = String::from("\n\n## 工具\n");
    if !allowed.is_empty() {
        s.push_str("你可以用 read_file / write_file / edit_file 读写用户电脑上的文件，只允许访问这些目录：\n");
        for a in allowed {
            s.push_str(&format!("- {}\n", tools::display(a)));
        }
        s.push_str("只在用户的请求需要时才使用；写入和修改前用户会看到确认框，被拒绝就不要重试同样的修改。\n");
        s.push_str("创建、写入、修改文件必须真的调用 write_file 或 edit_file。没有调用工具时，绝对不要说文件已经创建或改好了。\n");
    }
    if with_image {
        s.push_str("用户明确要求画图时，可以用 generate_image 生成图片。\n");
    }
    if with_see {
        s.push_str("用户明确要求看屏幕时，可以用 see_screen；默认截当前工作窗口，弹窗/菜单/对话框用 scope:\"screen\"。每轮最多看一次。\n");
    }
    s
}

/// 桌宠主动说的话记进对话（可带附件，比如看屏缩略图）：用户回复时，模型知道自己刚说了什么
pub(crate) fn add_assistant_message_with_atts(
    app: &AppHandle,
    persona: &str,
    text: &str,
    atts: &[AttachmentMeta],
) -> Result<(), String> {
    let msg = app
        .state::<AppState>()
        .store
        .insert_message(persona, "assistant", text, text, atts)
        .map_err(|e| e.to_string())?;
    emit(app, ChatEvent::Added { persona: persona.to_string(), message: msg });
    Ok(())
}

/// 正在回复中（主动聊天据此判断能不能打扰）
pub fn is_busy(app: &AppHandle) -> bool {
    app.state::<AppState>().chat.busy.load(Ordering::SeqCst)
}

pub struct SendError {
    pub message: String,
    pub recorded: bool,
}

impl SendError {
    fn unsent(message: &str) -> Self {
        Self { message: message.into(), recorded: false }
    }
}

/// 通过版本号从内存取出待发送草稿。语音自动发送不消费输入框的内容。
pub async fn send(app: AppHandle, expected: String, version: Option<u64>, voice: String) -> Result<(), SendError> {
    let state = app.state::<AppState>();
    if state.chat.busy.swap(true, Ordering::SeqCst) {
        return Err(SendError::unsent("上一条还没回完，稍等一下"));
    }
    let _guard = BusyGuard(&state.chat.busy);
    let cfg = state.config.lock().unwrap().clone();
    let persona = cfg.active_persona();
    if expected != persona.id {
        return Err(SendError::unsent("当前角色已经切换，未发送"));
    }
    let sent = if let Some(version) = version {
        let draft = state.drafts.get(&expected);
        if draft.version != version {
            return Err(SendError::unsent("草稿已更改，请核对后再发送"));
        }
        Some(draft)
    } else { None };
    let (text, attachments) = sent.as_ref().map(|d| (d.text.clone(), d.attachments())).unwrap_or((voice, vec![]));
    state.chat.cancel.store(false, Ordering::SeqCst);
    crate::tts::stop();
    {
        let mut live = state.chat.live.lock().unwrap();
        live.active = Some(ChatRequest { id: live.seq + 1, persona: expected.clone(), name: persona.name.clone(), sent, ..Default::default() });
    }
    emit(&app, ChatEvent::Begin { persona: expected.clone(), name: persona.name.clone() });
    let result = run_turn(app.clone(), cfg, persona, text, attachments)
        .await
        .map_err(|message| {
            let live = state.chat.live.lock().unwrap();
            let recorded = live.active.as_ref().is_some_and(|request| request.user_id.is_some());
            SendError { message, recorded }
        });
    let error = result.as_ref().err().map(|failure| failure.message.clone());
    emit(&app, ChatEvent::Finish { persona: expected, error });
    result
}

async fn run_turn(app: AppHandle, cfg: Config, persona: Persona, text: String, attachments: Vec<AttachmentIn>) -> Result<(), String> {
    let state = app.state::<AppState>();
    if text.trim().is_empty() && attachments.is_empty() {
        return Err("说点什么吧".into());
    }
    if attachments.is_empty() {
        if let Some(cmd) = relation::parse_command(&text) {
            return run_command(&app, &cfg, &persona, &text, cmd);
        }
    }
    if let Some(prompt) = text.trim().strip_prefix("/draw") {
        if !attachments.is_empty() {
            return Err("/draw 只接受文字描述，请先移除附件。草稿已保留。".into());
        }
        return draw(&app, &cfg, &persona, &text, prompt.trim()).await;
    }
    let Some(provider) = cfg.chat_provider(&persona).cloned() else {
        // 在气泡里弹出接模型的卡片
        crate::onboarding::request(&app, "input");
        return Err("还没有配置对话模型，请在气泡或「设置 → 对话与模型」中连接服务商。".into());
    };

    let acp = if provider.is_acp() {
        Some(crate::antigravity::prepare_chat(&provider).await?)
    } else {
        None
    };
    let mut unsent_images = files::UnsentImages::default();
    let mut metas = Vec::new();
    let mut blocks = Vec::new();
    for a in attachments {
        let label = match &a {
            AttachmentIn::Path { path } => path.rsplit(['/', '\\']).next().unwrap_or(path).to_string(),
            AttachmentIn::ImageData { name, .. } => name.clone(),
        };
        let p = files::process(a, cfg.chat.file_chars).map_err(|error| {
            if error.contains(&label) { error } else { format!("{label}：{error}") }
        })?;
        unsent_images.track(&p.meta);
        metas.push(p.meta);
        blocks.extend(p.text_block);
    }

    let has_images = metas.iter().any(|m| m.kind == "image");
    if has_images && !provider.is_acp() && !provider.supports_vision {
        let vision = cfg
            .provider(cfg.roles.vision.as_deref())
            .ok_or("当前对话模型不支持图片，请在设置里配置一个视觉模型")?;
        set_speech(&app, Some("think"), None);
        let ep = Endpoint::from_provider(vision);
        for m in metas.iter_mut().filter(|m| m.kind == "image") {
            let file = m.file.clone().unwrap_or_default();
            match describe_image(&ep, &file, &text).await {
                Ok(d) => m.desc = Some(d),
                Err(e) => {
                    set_speech(&app, None, None);
                    return Err(format!("视觉模型转述图片失败：{e}"));
                }
            }
        }
    }

    if state.chat.cancel.load(Ordering::SeqCst) {
        set_speech(&app, None, None);
        return Err("已停止".into());
    }
    let llm_text = compose_llm_text(&text, &blocks, &metas);
    let user_msg = state
        .store
        .insert_message(&persona.id, "user", &text, &llm_text, &metas)
        .map_err(|e| e.to_string())?;
    unsent_images.commit();
    emit(&app, ChatEvent::User { persona: persona.id.clone(), message: user_msg });

    let now = crate::store::now_secs();
    let relation_note = cfg.chat.relationship.then(|| {
        let mut r = state.store.relation(&persona.id);
        r.on_user_message(now);
        if state.store.set_relation(&persona.id, &r).is_ok() {
            let _ = app.emit("relation-changed", &persona.id);
        }
        r.note(now)
    });
    if let Some(prepared) = acp {
        // ACP 是独立的对话客户端。既不重放历史，也不进入 OpenAI 的工具调用循环。
        set_speech(&app, Some("think"), None);
        emit(&app, ChatEvent::Start { persona: persona.id.clone() });
        let mut reader = if crate::speak::pet_hidden(&app) { None } else { crate::tts::ReplyReader::start(&app) };
        let mut started = false;
        let result = crate::antigravity::chat(
            prepared, &state.store, &persona, &llm_text, &metas, &state.chat.cancel,
            |delta| {
                if !started {
                    set_speech(&app, Some("talk"), None);
                    started = true;
                }
                if let Some(r) = reader.as_mut() {
                    r.push(delta);
                }
                emit(&app, ChatEvent::Delta { persona: persona.id.clone(), text: delta.to_owned() });
            },
        ).await;
        let reply = match result {
            Ok(reply) => reply,
            Err(error) => {
                set_speech(&app, None, None);
                return Err(error);
            }
        };
        let message = state.store.insert_message(&persona.id, "assistant", &reply, &reply, &[])
            .map_err(|e| e.to_string())?;
        match reader {
            Some(r) => r.finish(),
            None => crate::speak::reply_finished(&app, &reply),
        }
        emit(&app, ChatEvent::Done { persona: persona.id.clone(), message });
        set_speech(&app, Some("talk"), Some(Instant::now() + TALK_LINGER));
        if cfg.aux_provider(&persona).is_some() {
            spawn_maintenance(app.clone(), persona);
        }
        return Ok(());
    }
    let history = state.store.unsummarized(&persona.id).map_err(|e| e.to_string())?;
    let recall = memory::Recall::from_config(&cfg);
    let memory_block = memory::prompt_block(&memory::recall(&state.store, recall.as_ref(), &memory::query_text(&history)).await);
    let summary = state.store.summary(&persona.id).map_err(|e| e.to_string())?;
    let mut messages = build_context(
        &persona,
        memory_block,
        summary,
        &history,
        provider.supports_vision,
        &now_label(),
        &provider.id,
        relation_note.as_deref(),
    );

    // 工具：模型支持、用户开启，且有可用的目录 / 生图 / 看屏 之一
    let allowed = tools::canonical_allowed(&cfg.tools.allowed_dirs);
    let with_image = cfg.provider(cfg.roles.image.as_deref()).is_some();
    let has_vision_model = provider.supports_vision
        || cfg.provider(cfg.roles.vision.as_deref()).is_some_and(|p| p.supports_vision);
    let can_see = tools::see_screen_enabled(
        cfg.awareness.vision_tool,
        cfg.awareness.vision_authorized,
        has_vision_model,
    );
    let tools_on = cfg.tools.enabled && provider.supports_tools && (!allowed.is_empty() || with_image || can_see);
    let mut tool_defs = tools_on.then(|| tools::definitions(with_image, can_see));
    if let Some(defs) = tool_defs.as_mut() {
        if allowed.is_empty() {
            // 没配目录时去掉文件工具，保留生图 / 看屏
            if let Some(arr) = defs.as_array_mut() {
                arr.retain(|t| {
                    matches!(
                        t.pointer("/function/name").and_then(Value::as_str),
                        Some("generate_image" | "see_screen")
                    )
                });
            }
        }
        if let Some(llm::Content::Text(sys)) = messages[0].content.as_mut() {
            sys.push_str(&tool_note(&allowed, with_image, can_see));
        }
    }

    set_speech(&app, Some("think"), None);
    emit(&app, ChatEvent::Start { persona: persona.id.clone() });
    let reasoning_key = provider.reasoning_flag_key();
    let mut ep = Endpoint::for_chat(&provider, state.store.get_state(&reasoning_key).is_some());
    let cancel = state.chat.cancel.clone();
    let file_tools_on = tool_defs.is_some() && !allowed.is_empty();
    // 每轮最多纠正一次"说做了但没调用工具"
    let mut nudged = false;
    let mut turn = Turn {
        app: &app,
        cfg: &cfg,
        persona: persona.id.clone(),
        allowed,
        allow_all_writes: false,
        log: Vec::new(),
        images: Vec::new(),
        seq: 0,
        current_call: None,
        see_screen_used: false,
        pending_see_image: None,
        chat_supports_vision: provider.supports_vision,
    };
    let mut final_text = String::new();
    // 调用工具那几步的思考 / 最后回答那一步的思考
    let mut tools_reasoning = String::new();
    let mut final_reasoning = String::new();
    let mut calls_used = 0usize;
    let max_calls = cfg.tools.max_calls.max(1);
    // 能边生成边读时，回复一边出来一边读；否则说完后整段读
    let mut reader = if crate::speak::pet_hidden(&app) { None } else { crate::tts::ReplyReader::start(&app) };

    let outcome: Result<(), String> = loop {
        let pid = persona.id.clone();
        let app2 = app.clone();
        let mut started = false;
        let need_sep = !final_text.is_empty() || nudged;
        let r = llm::chat_stream(&ep, &messages, persona.temperature, tool_defs.as_ref(), &cancel, |delta| {
            if !started {
                started = true;
                set_speech(&app2, Some("talk"), None);
                if need_sep {
                    emit(&app2, ChatEvent::Delta { persona: pid.clone(), text: "\n\n".into() });
                    if let Some(r) = reader.as_mut() {
                        r.push("\n\n");
                    }
                }
            }
            if let Some(r) = reader.as_mut() {
                r.push(delta);
            }
            emit(&app2, ChatEvent::Delta { persona: pid.clone(), text: delta.to_string() });
        })
        .await;
        let out = match r {
            Ok(o) => o,
            Err(e) => break Err(e),
        };
        if out.reasoning_dropped {
            // 记住这个模型不接受推理参数，以后直接不发
            state.store.set_state(&reasoning_key, "1");
            ep.reasoning = None;
        }
        if !out.content.trim().is_empty() {
            if !final_text.is_empty() {
                final_text.push_str("\n\n");
            }
            final_text.push_str(&out.content);
        }
        if out.tool_calls.is_empty() {
            final_reasoning = out.reasoning_content.clone();
        } else {
            tools_reasoning.push_str(&out.reasoning_content);
        }
        if out.tool_calls.is_empty() || cancel.load(Ordering::SeqCst) {
            let faked = file_tools_on && tool_defs.is_some() && turn.log.is_empty() && claims_file_done(&out.content);
            if faked && !nudged && !cancel.load(Ordering::SeqCst) {
                nudged = true;
                messages.push(ChatMessage::text("assistant", out.content.clone()).with_reasoning(&out.reasoning_content));
                messages.push(ChatMessage::text("user", NUDGE));
                // 假话不存进历史，免得再被模仿
                final_text.clear();
                continue;
            }
            break Ok(());
        }

        set_speech(&app, Some("think"), None);
        messages.push(ChatMessage::assistant_tool_calls(&out.content, out.tool_calls.clone()).with_reasoning(&out.reasoning_content));
        let mut screen_result = None;
        for call in &out.tool_calls {
            let result = if cancel.load(Ordering::SeqCst) {
                "用户停止了本轮对话".to_string()
            } else if calls_used >= max_calls {
                format!("本轮工具调用次数已达上限（{max_calls} 次），请根据已有信息直接回答用户")
            } else {
                calls_used += 1;
                turn.run(call).await
            };
            if turn.pending_see_image.is_some() && screen_result.is_none() {
                screen_result = Some(messages.len());
            }
            messages.push(ChatMessage::tool_result(&call.id, result));
        }
        if let (Some(index), Some(screen)) = (screen_result, turn.pending_see_image.take()) {
            match turn.finish_screen(&screen) {
                Err(message) => messages[index].content = Some(llm::Content::Text(message)),
                Ok((url, _)) => {
                    let proc = screen.shot.process;
                    // OpenAI 兼容接口的 tool 消息不能带图：紧跟一条 user 消息附图。
                    messages.push(ChatMessage::parts(
                        "user",
                        vec![
                            Part::Text {
                                text: format!(
                                    "（系统）下面是 see_screen 截到的「{proc}」窗口画面，请据此回答用户。"
                                ),
                            },
                            Part::ImageUrl { image_url: ImageUrl { url } },
                        ],
                    ));
                }
            }
        }
        if calls_used >= max_calls {
            // 下一次不再提供工具，逼模型给出回答
            tool_defs = None;
        }
    };

    if let Err(e) = outcome {
        set_speech(&app, None, None);
        return Err(e);
    }
    if final_text.trim().is_empty() && turn.images.is_empty() && turn.log.is_empty() {
        set_speech(&app, None, None);
        let error = if cancel.load(Ordering::SeqCst) { "已停止".to_string() } else { "模型没有返回内容".to_string() };
        return Err(error);
    }

    let mut atts = turn.log.clone();
    atts.extend(turn.images.clone());
    let msg = state
        .store
        .insert_message(&persona.id, "assistant", &final_text, &final_text, &atts)
        .map_err(|e| e.to_string())?;
    if !tools_reasoning.is_empty() || !final_reasoning.is_empty() {
        let r = StoredReasoning { provider: provider.id.clone(), tools: tools_reasoning, final_answer: final_reasoning };
        if let Err(e) = state.store.set_reasoning(msg.id, &r) {
            eprintln!("[chat] 保存思考过程失败: {e}");
        }
    }
    match reader {
        Some(r) => r.finish(),
        None => crate::speak::reply_finished(&app, &final_text),
    }
    emit(&app, ChatEvent::Done { persona: persona.id.clone(), message: msg });
    set_speech(&app, Some("talk"), Some(Instant::now() + TALK_LINGER));
    spawn_maintenance(app.clone(), persona);
    Ok(())
}

/// /draw 命令：不经过对话模型，直接生图
/// 聊天命令：本地处理，不发给模型。命令和回复会显示在聊天里，但不进模型的上下文（llm_text 为空）
fn run_command(app: &AppHandle, cfg: &Config, persona: &Persona, text: &str, cmd: relation::Command) -> Result<(), String> {
    use relation::Command;
    let state = app.state::<AppState>();
    let now = crate::store::now_secs();
    let off = "关系数值已在设置里关闭，可以在「设置 → 对话与模型 → 对话参数」里打开。";
    let reply = match cmd {
        Command::Help => relation::HELP.to_string(),
        Command::Unknown => format!("没认出这个命令。\n{}", relation::HELP),
        Command::Status if !cfg.chat.relationship => off.to_string(),
        Command::Status => relation::status_text(&state.store.relation(&persona.id), now, &persona.name),
        Command::Set { .. } if !cfg.chat.relationship => off.to_string(),
        Command::Set { field, value } => {
            let mut r = state.store.relation(&persona.id);
            relation::set_field(&mut r, field, value, now);
            state.store.set_relation(&persona.id, &r).map_err(|e| e.to_string())?;
            let _ = app.emit("relation-changed", &persona.id);
            format!("{}已设为 {:.0}。", relation::field_label(field), value)
        }
        Command::Remember(content) => {
            state.store.add_memory("core", &content).map_err(|e| e.to_string())?;
            let _ = app.emit("memories-changed", ());
            format!("记住了：{content}")
        }
        Command::Forget(key) => {
            let hits: Vec<_> = state
                .store
                .memories()
                .map_err(|e| e.to_string())?
                .into_iter()
                .filter(|m| m.content.contains(key.as_str()))
                .collect();
            for m in &hits {
                state.store.delete_memory(m.id).map_err(|e| e.to_string())?;
            }
            let _ = app.emit("memories-changed", ());
            if hits.is_empty() {
                format!("没有找到包含「{key}」的记忆。")
            } else {
                let list: Vec<String> = hits.iter().map(|m| format!("- {}", m.content)).collect();
                format!("忘掉了 {} 条：\n{}", hits.len(), list.join("\n"))
            }
        }
    };
    let user_msg = state.store.insert_message(&persona.id, "user", text, "", &[]).map_err(|e| e.to_string())?;
    emit(app, ChatEvent::User { persona: persona.id.clone(), message: user_msg });
    let msg = state.store.insert_message(&persona.id, "assistant", &reply, "", &[]).map_err(|e| e.to_string())?;
    emit(app, ChatEvent::Added { persona: persona.id.clone(), message: msg });
    Ok(())
}

async fn draw(app: &AppHandle, cfg: &Config, persona: &Persona, text: &str, prompt: &str) -> Result<(), String> {
    let state = app.state::<AppState>();
    if prompt.is_empty() {
        return Err("画什么呢？在 /draw 后面写上描述，比如 /draw 一只在窗台晒太阳的橘猫".into());
    }
    // 额度和配置先检查，失败时不留下一条没有回复的消息
    imagegen::check_quota(cfg, &state.store)?;
    let user_msg = state.store.insert_message(&persona.id, "user", text, text, &[]).map_err(|e| e.to_string())?;
    emit(app, ChatEvent::User { persona: persona.id.clone(), message: user_msg });
    emit(app, ChatEvent::Start { persona: persona.id.clone() });
    set_speech(app, Some("think"), None);
    let title = format!("画图：{}", prompt.chars().take(40).collect::<String>());
    emit(app, ChatEvent::Tool { persona: persona.id.clone(), id: "draw".into(), title: title.clone(), status: "running".into(), detail: None });
    match imagegen::generate(cfg, &state.store, prompt).await {
        Ok(g) => {
            let saved = tools::display(&g.saved);
            let display = "画好啦～".to_string();
            let llm = format!("（应用户的 /draw 命令画了一张图：{prompt}）");
            let img = AttachmentMeta { kind: "image".into(), name: prompt.into(), file: Some(g.file), desc: Some(prompt.into()), note: Some(saved), call: None };
            let msg = state.store.insert_message(&persona.id, "assistant", &display, &llm, &[img]).map_err(|e| e.to_string())?;
            emit(app, ChatEvent::Done { persona: persona.id.clone(), message: msg });
            set_speech(app, Some("talk"), Some(Instant::now() + TALK_LINGER));
            Ok(())
        }
        Err(e) => {
            set_speech(app, None, None);
            Err(e)
        }
    }
}

pub fn cancel(app: &AppHandle, persona: &str, request_id: u64) {
    let state = app.state::<AppState>();
    let live = state.chat.live.lock().unwrap();
    if live.active.as_ref().is_some_and(|r| r.id == request_id && r.persona == persona) {
        state.chat.cancel.store(true, Ordering::SeqCst);
    }
}

/// 选出要并入总结的最早一段：保留大约一半预算的最近消息，且切在助手回复之后
pub fn pick_summary_cut(history: &[Message], budget: usize) -> Option<usize> {
    let total: usize = history.iter().map(|m| llm::estimate_tokens(&m.llm_text)).sum();
    if total <= budget || history.len() < 4 {
        return None;
    }
    let target_remove = total - budget / 2;
    let mut removed = 0;
    let mut cut = None;
    // 至少留下最后两条，不把正在进行的一轮也总结掉
    for (i, m) in history.iter().enumerate().take(history.len() - 2) {
        removed += llm::estimate_tokens(&m.llm_text);
        if m.role == "assistant" {
            cut = Some(i);
            if removed >= target_remove {
                break;
            }
        }
    }
    cut
}

const SUMMARY_PROMPT: &str = "你负责维护桌宠与用户之间的对话摘要。把新增的对话并入已有摘要，输出更新后的完整摘要：\
按时间顺序记录聊过的话题、用户提到的重要事情和情绪、双方的约定。不超过 800 字，只输出摘要正文。";

async fn summarize_if_needed(state: &AppState, cfg: &Config, persona: &Persona) -> Result<(), String> {
    let history = state.store.unsummarized(&persona.id).map_err(|e| e.to_string())?;
    let Some(cut) = pick_summary_cut(&history, cfg.chat.context_tokens) else { return Ok(()) };
    let ep = Endpoint::from_provider(cfg.aux_provider(persona).ok_or("没有可用的辅助模型")?);
    let old = state.store.summary(&persona.id).map_err(|e| e.to_string())?.unwrap_or_default();
    let dialog: String = history[..=cut]
        .iter()
        .filter(|m| !m.llm_text.is_empty())
        .map(|m| format!("{}：{}", if m.role == "user" { "用户" } else { persona.name.as_str() }, m.llm_text))
        .collect::<Vec<_>>()
        .join("\n");
    let user = format!("已有摘要：\n{}\n\n新增对话：\n{}", if old.is_empty() { "（无）" } else { &old }, dialog);
    let summary = llm::chat_once(&ep, &[ChatMessage::text("system", SUMMARY_PROMPT), ChatMessage::text("user", user)], Some(0.3)).await?;
    state.store.set_summary(&persona.id, summary.trim()).map_err(|e| e.to_string())?;
    state.store.mark_summarized(&persona.id, history[cut].id).map_err(|e| e.to_string())
}

async fn update_memories(app: &AppHandle, state: &AppState, cfg: &Config, persona: &Persona) -> Result<(), String> {
    let turns: usize = state.store.get_state("memory_turns").and_then(|v| v.parse().ok()).unwrap_or(0) + 1;
    if turns < cfg.chat.memory_extract_every.max(1) {
        state.store.set_state("memory_turns", &turns.to_string());
        return Ok(());
    }
    state.store.set_state("memory_turns", "0");
    let ep = Endpoint::from_provider(cfg.aux_provider(persona).ok_or("没有可用的辅助模型")?);
    let recent: Vec<Message> = state
        .store
        .recent(&persona.id, cfg.chat.memory_extract_every * 2 + 2)
        .map_err(|e| e.to_string())?
        .into_iter()
        .filter(|m| !m.llm_text.is_empty())
        .collect();
    if cfg.chat.relationship {
        if let Err(e) = update_relation(app, state, &ep, persona, &recent).await {
            eprintln!("[chat] 关系评估失败: {e}");
        }
    }
    // 配了向量模型时只给辅助模型看和这段对话相关的旧记忆，记忆多了也不会撑爆提示词
    let recall = memory::Recall::from_config(cfg);
    let topic: String = recent.iter().map(|m| m.display.chars().take(200).collect::<String>()).collect::<Vec<_>>().join("\n");
    let existing = memory::recall_for_extract(&state.store, recall.as_ref(), &topic).await;
    memory::extract(&state.store, &ep, &existing, &recent, &persona.name, &today_label()).await?;
    memory::consolidate(&state.store, &ep, memory::memory_limit(cfg)).await?;
    if let Some(r) = &recall {
        memory::backfill(&state.store, r).await?;
    }
    let _ = app.emit("memories-changed", ());
    Ok(())
}

/// 按最近的对话调整好感、信任、心情
async fn update_relation(app: &AppHandle, state: &AppState, ep: &Endpoint, persona: &Persona, recent: &[Message]) -> Result<(), String> {
    let now = crate::store::now_secs();
    let mut r: Relation = state.store.relation(&persona.id);
    let d = relation::evaluate(ep, &persona.name, recent, &r, now).await?;
    // 评估期间可能被用户用命令改过，重新读一次再加
    r = state.store.relation(&persona.id);
    r.apply(&d, now);
    state.store.set_relation(&persona.id, &r).map_err(|e| e.to_string())?;
    let _ = app.emit("relation-changed", &persona.id);
    Ok(())
}

fn spawn_maintenance(app: AppHandle, persona: Persona) {
    tauri::async_runtime::spawn(async move {
        let state = app.state::<AppState>();
        if state.chat.maintenance.swap(true, Ordering::SeqCst) {
            return;
        }
        let cfg = state.config.lock().unwrap().clone();
        if let Err(e) = summarize_if_needed(&state, &cfg, &persona).await {
            log::warn!("滚动总结失败: {e}");
            eprintln!("[chat] 滚动总结失败: {e}");
        }
        if let Err(e) = update_memories(&app, &state, &cfg, &persona).await {
            log::warn!("记忆维护失败: {e}");
            eprintln!("[chat] 记忆维护失败: {e}");
        }
        state.chat.maintenance.store(false, Ordering::SeqCst);
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn msg(id: i64, role: &str, text: &str, atts: Vec<AttachmentMeta>) -> Message {
        Message {
            id,
            persona: "p".into(),
            role: role.into(),
            display: text.into(),
            llm_text: text.into(),
            attachments: atts,
            created_at: 0,
            reasoning: None,
        }
    }

    fn image(desc: Option<&str>) -> AttachmentMeta {
        AttachmentMeta { kind: "image".into(), name: "a.png".into(), file: Some("missing.png".into()), desc: desc.map(Into::into), note: None, call: None }
    }

    #[tokio::test]
    async fn timeout_and_cancel_always_deny_the_pending_change() {
        assert_eq!(APPROVAL_TIMEOUT, Duration::from_secs(300));
        let cancel = AtomicBool::new(false);
        let (answer, pending) = tokio::sync::oneshot::channel();
        let decision = wait_for_approval(pending, &cancel, Duration::from_millis(5)).await;
        assert_eq!(decision, Decision::Deny);
        assert!(answer.send(Decision::AllowTurn).is_err());

        let (answer, pending) = tokio::sync::oneshot::channel();
        answer.send(Decision::Allow).unwrap();
        cancel.store(true, Ordering::SeqCst);
        assert_eq!(wait_for_approval(pending, &cancel, APPROVAL_TIMEOUT).await, Decision::Deny);
    }

    #[test]
    fn live_snapshot_tracks_one_turn_and_recovers_only_the_original_persona() {
        let runtime = ChatRuntime::default();
        let mut live = runtime.live.lock().unwrap();
        live.active = Some(ChatRequest { id: 9, persona: "p".into(), ..Default::default() });
        let event = live.update(ChatEvent::User { persona: "p".into(), message: msg(42, "user", "hello", vec![]) });
        assert_eq!(event.request_id, Some(9));
        live.update(ChatEvent::Delta { persona: "p".into(), text: "part".into() });
        for status in ["running", "ok"] {
            live.update(ChatEvent::Tool { persona: "p".into(), id: "t1".into(), title: "read".into(), status: status.into(), detail: None });
        }
        drop(live);
        let active = runtime.snapshot("p").active.unwrap();
        assert_eq!(active.text, "part");
        assert_eq!(active.tools.len(), 1);
        runtime.live.lock().unwrap().update(ChatEvent::Finish { persona: "p".into(), error: Some("offline".into()) });
        assert!(runtime.snapshot("p").active.is_none());
        assert!(runtime.snapshot("other").failure.is_none());
        let failure = runtime.snapshot("p").failure.unwrap();
        assert_eq!(failure.user_id, Some(42));
        assert_eq!(failure.draft.text, "hello");
    }

    #[test]
    fn relation_note_goes_last_and_commands_are_hidden() {
        let mut cmd = msg(2, "user", "@状态", vec![]);
        cmd.llm_text = String::new();
        let mut cmd_reply = msg(3, "assistant", "好感度 50", vec![]);
        cmd_reply.llm_text = String::new();
        let hist = vec![msg(1, "assistant", "早呀", vec![]), cmd, cmd_reply, msg(4, "user", "在吗", vec![])];
        let v = serde_json::to_value(build_context(&Persona::default(), None, None, &hist, false, "T", "", Some("关系不错"))).unwrap();
        let msgs = v.as_array().unwrap();
        // system + 早呀 + 在吗：命令的来回被跳过
        assert_eq!(msgs.len(), 3);
        assert!(msgs[0]["content"].as_str().unwrap().contains("你和用户的关系"));
        assert_eq!(msgs[2]["content"], "在吗\n\n（当前时间：T；关系不错）");
        // 关掉时 system 里没有关系说明
        let v = serde_json::to_value(build_context(&Persona::default(), None, None, &hist, false, "T", "", None)).unwrap();
        assert!(!v[0]["content"].as_str().unwrap().contains("你和用户的关系"));
    }

    #[test]
    fn context_order_and_time_on_last_message() {
        let mut p = Persona::default();
        p.begin_dialogs = vec![crate::config::DialogPair { user: "你是谁".into(), assistant: "我是小桌宠".into() }];
        let hist = vec![msg(1, "user", "早", vec![]), msg(2, "assistant", "早呀", vec![]), msg(3, "user", "在吗", vec![])];
        let ctx = build_context(&p, Some("## 记忆\n- x".into()), Some("聊过天气".into()), &hist, false, "T", "", None);
        let v = serde_json::to_value(&ctx).unwrap();
        let sys = v[0]["content"].as_str().unwrap();
        assert!(sys.starts_with("你是栖栖"));
        assert!(sys.find("## 记忆").unwrap() < sys.find("聊过天气").unwrap());
        assert_eq!(v[1]["content"], "你是谁");
        assert_eq!(v[2]["content"], "我是小桌宠");
        assert_eq!(v[3]["content"], "早");
        assert!(v[5]["content"].as_str().unwrap().ends_with("（当前时间：T）"));
        assert_eq!(ctx.len(), 6);
    }

    #[test]
    fn images_only_sent_when_vision_and_recent() {
        let p = Persona::default();
        let hist = vec![msg(1, "user", "看", vec![image(None)])];
        let v = serde_json::to_value(build_context(&p, None, None, &hist, true, "T", "", None)).unwrap();
        // 文件不存在时退化成文字占位，但仍是 parts 形式
        assert!(v[1]["content"].is_array());
        let v = serde_json::to_value(build_context(&p, None, None, &hist, false, "T", "", None)).unwrap();
        assert!(v[1]["content"].as_str().unwrap().contains("已省略"));
        // 已经转述过的图片不再重复发送
        let hist = vec![msg(1, "user", "看", vec![image(Some("一只猫"))])];
        let v = serde_json::to_value(build_context(&p, None, None, &hist, true, "T", "", None)).unwrap();
        assert!(v[1]["content"].is_string());
    }

    #[test]
    fn summary_cut_keeps_recent_and_ends_on_assistant() {
        let long = "字".repeat(1000);
        let hist: Vec<Message> = (0..10)
            .map(|i| msg(i, if i % 2 == 0 { "user" } else { "assistant" }, &long, vec![]))
            .collect();
        let cut = pick_summary_cut(&hist, 4000).unwrap();
        assert_eq!(hist[cut].role, "assistant");
        assert!(cut + 2 < hist.len());
        assert!(pick_summary_cut(&hist, 1_000_000).is_none());
    }

    #[test]
    fn past_tool_calls_rebuilt_as_real_messages() {
        let tool = |name: &str, args: &str, note: &str| AttachmentMeta {
            kind: "tool".into(),
            name: format!("写入 {args}"),
            file: None,
            desc: Some("+1 -0".into()),
            note: Some(note.into()),
            call: Some(serde_json::json!({ "name": name, "arguments": args }).to_string()),
        };
        let mut reply = msg(2, "assistant", "写好啦", vec![tool("write_file", "{\"path\":\"D:\\\\1.txt\"}", "ok"), tool("edit_file", "{}", "denied")]);
        reply.llm_text = "写好啦".into();
        let hist = vec![msg(1, "user", "写个文件", vec![]), reply, msg(3, "user", "再写一个", vec![])];
        let v = serde_json::to_value(build_context(&Persona::default(), None, None, &hist, false, "T", "", None)).unwrap();
        // system, user, assistant(tool_calls), tool, tool, assistant(文字), user
        assert_eq!(v.as_array().unwrap().len(), 7);
        assert_eq!(v[2]["tool_calls"][0]["function"]["name"], "write_file");
        assert_eq!(v[3]["role"], "tool");
        assert_eq!(v[3]["tool_call_id"], v[2]["tool_calls"][0]["id"]);
        assert!(v[4]["content"].as_str().unwrap().contains("拒绝"));
        assert_eq!(v[5]["content"], "写好啦");
    }

    #[test]
    fn reasoning_replayed_only_to_same_provider() {
        let mut a = msg(2, "assistant", "答案", vec![]);
        a.reasoning = Some(StoredReasoning { provider: "ds".into(), tools: String::new(), final_answer: "我想了想".into() });
        let hist = vec![msg(1, "user", "问", vec![]), a, msg(3, "user", "再问", vec![])];
        let same = serde_json::to_value(build_context(&Persona::default(), None, None, &hist, false, "T", "ds", None)).unwrap();
        assert_eq!(same[2]["reasoning_content"], "我想了想");
        let other = serde_json::to_value(build_context(&Persona::default(), None, None, &hist, false, "T", "openai", None)).unwrap();
        assert!(other[2].get("reasoning_content").is_none());
    }

    #[test]
    fn fake_ops_text_is_stripped() {
        let fake = msg(2, "assistant", "建好啦～  （本轮操作：创建 D:\\2.txt（完成））", vec![]);
        let v = serde_json::to_value(build_context(&Persona::default(), None, None, &[msg(1, "user", "建", vec![]), fake], false, "T", "", None)).unwrap();
        assert_eq!(v[2]["content"], "建好啦～");
        assert_eq!(strip_fake_ops("没有说明"), "没有说明");
    }

    #[test]
    fn detects_claimed_file_operations() {
        assert!(claims_file_done("4.txt 也建好了，在 D:\\desktop 下"));
        assert!(claims_file_done("写好啦，里面现在是你好"));
        assert!(claims_file_done("已删除第一行"));
        assert!(!claims_file_done("今天天气不错，要出去走走吗"));
        assert!(!claims_file_done("要我帮你建一个文件吗？"));
    }

    #[test]
    fn compose_includes_files_and_relayed_images() {
        let t = compose_llm_text("看看", &["【附件：a.txt】\nhi".into()], &[image(Some("一只猫"))]);
        assert!(t.starts_with("看看") && t.contains("【附件：a.txt】") && t.contains("一只猫"));
    }
}
