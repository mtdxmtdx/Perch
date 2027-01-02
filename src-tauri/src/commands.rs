//! M2 的前端命令：设置、对话、记忆、窗口。

use crate::config::{self, AgentsParams, AwarenessParams, ChatParams, ImageParams, Persona, ProactiveParams, Provider, Roles, ToolParams, TtsParams, VoiceParams};
use crate::files;
use crate::llm::{self, Endpoint};
use crate::store::{Memory, Message};
use crate::{chat, skin, tray, windows, AppState};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use tauri::ipc::Response;
use tauri::{AppHandle, Emitter, State};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderView {
    #[serde(flatten)]
    pub provider: Provider,
    pub has_key: bool,
    /// 设置了推理强度，但服务不接受推理参数，已自动忽略
    pub reasoning_ignored: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsView {
    pub revision: String,
    pub theme: String,
    pub providers: Vec<ProviderView>,
    pub roles: Roles,
    pub personas: Vec<Persona>,
    pub active_persona: String,
    pub chat: ChatParams,
    pub tools: ToolParams,
    pub image: ImageParams,
    pub voice: VoiceParams,
    pub agents: AgentsParams,
    pub proactive: ProactiveParams,
    pub awareness: AwarenessParams,
    pub timezone: Option<String>,
    /// 锁死名单（只读展示）
    pub capture_locked_processes: Vec<String>,
    pub capture_locked_title_keywords: Vec<String>,
    pub tts: TtsParams,
    pub skins: Vec<skin::SkinEntry>,
    /// 生成的图片另存到哪
    pub pictures_dir: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsIn {
    pub theme: Option<String>,
    pub providers: Vec<Provider>,
    pub roles: Roles,
    pub personas: Vec<Persona>,
    pub active_persona: String,
    pub chat: ChatParams,
    pub tools: ToolParams,
    pub image: ImageParams,
    pub voice: VoiceParams,
    pub agents: AgentsParams,
    pub proactive: ProactiveParams,
    /// 老版本设置页不发：沿用原来的
    #[serde(default)]
    pub awareness: Option<AwarenessParams>,
    #[serde(default)]
    pub timezone: Option<String>,
    /// 老版本的设置页不发这个字段：沿用原来的
    #[serde(default)]
    pub tts: Option<TtsParams>,
}

// 仅比较表单可以覆盖的配置。桌宠移动、字号等独立操作不会阻止保存。
fn revision(cfg: &config::Config) -> String {
    use std::hash::{DefaultHasher, Hash, Hasher};
    let mut hash = DefaultHasher::new();
    let mut editable = cfg.clone();
    editable.pet_place = None;
    editable.skin = None;
    editable.pet_screen = None;
    editable.scale = 1.0;
    editable.work_mode = false;
    editable.hide_on_fullscreen = false;
    editable.fullscreen_switch = false;
    editable.model_onboarded = false;
    editable.builtin_skin_migrated = false;
    editable.agents.onboarded = false;
    editable.agents.claude_code = false;
    editable.agents.codex = false;
    editable.agents.dsh = false;
    serde_json::to_string(&editable).unwrap_or_default().hash(&mut hash);
    hash.finish().to_string()
}

/// 常驻窗口只需要少量展示项。避免为每个窗口枚举皮肤、查询密钥和加载所有人设。
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationProfile {
    active_persona: String,
    personas: Vec<PersonaSummary>,
    voice: bool,
    relationship: bool,
    bubble_chars: usize,
    drawing: bool,
    configured: bool,
    status_tag: bool,
}

#[derive(Serialize)]
struct PersonaSummary {
    id: String,
    name: String,
}

#[tauri::command]
pub fn conversation_profile(state: State<AppState>) -> ConversationProfile {
    let cfg = state.config.lock().unwrap();
    ConversationProfile {
        active_persona: cfg.active_persona.clone(),
        personas: cfg.personas.iter().map(|p| PersonaSummary { id: p.id.clone(), name: p.name.clone() }).collect(),
        voice: cfg.voice.enabled,
        relationship: cfg.chat.relationship,
        bubble_chars: cfg.chat.bubble_chars,
        drawing: cfg.provider(cfg.roles.image.as_deref()).is_some(),
        configured: cfg.chat_provider(&cfg.active_persona()).is_some(),
        status_tag: cfg.agents.status_tag,
    }
}

#[tauri::command]
pub fn theme_get(state: State<AppState>) -> String {
    state.config.lock().unwrap().theme.clone().unwrap_or_else(|| "system".into())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelChoice {
    model: Option<String>,
    source: &'static str,
    has_aux: bool,
    has_vision: bool,
    voice: String,
}

fn choice(cfg: &config::Config, persona: &Persona) -> ModelChoice {
    let provider = cfg.chat_provider(persona);
    let tts = cfg.tts.for_persona(&persona.voice);
    let voice = match tts.provider.as_str() {
        "cloud" => tts.voice.unwrap_or_else(|| "云端默认音色".into()),
        "local" if tts.local_ref_audio.is_some() => "本地参考音频".into(),
        "local" => tts.local_speaker.or(tts.local_lora).unwrap_or_else(|| "本地默认音色".into()),
        _ => "未选择朗读引擎".into(),
    };
    let source = match provider {
        Some(p) if Some(&p.id) == persona.provider.as_ref() => "角色指定",
        Some(_) => "全局主对话",
        None => "尚未配置",
    };
    ModelChoice {
        model: provider.map(|p| format!("{} · {}", p.name, p.model)),
        source,
        has_aux: cfg.aux_provider(persona).is_some(),
        has_vision: provider.is_some_and(|p| p.supports_vision || p.is_acp()) || cfg.provider(cfg.roles.vision.as_deref()).is_some(),
        voice,
    }
}

#[tauri::command]
pub fn settings_model(settings: SettingsIn, persona: String) -> Result<ModelChoice, String> {
    let p = settings.personas.iter().find(|p| p.id == persona).ok_or("角色不存在")?;
    let cfg = config::Config {
        providers: settings.providers,
        roles: settings.roles,
        tts: settings.tts.unwrap_or_default(),
        ..Default::default()
    };
    Ok(choice(&cfg, p))
}

#[tauri::command]
pub fn hotkey_retry(app: AppHandle) -> Result<(), String> {
    let result = crate::voice::register_hotkey(&app);
    let _ = app.emit_to(windows::SETTINGS, "hotkey-changed", result.as_ref().err());
    result
}

#[tauri::command]
pub fn settings_get(state: State<AppState>) -> SettingsView {
    let cfg = state.config.lock().unwrap().clone();
    SettingsView {
        revision: revision(&cfg),
        theme: cfg.theme.unwrap_or_else(|| "system".into()),
        providers: cfg
            .providers
            .into_iter()
            .map(|p| ProviderView {
                has_key: !p.is_acp() && config::get_api_key(&p.id).is_some(),
                reasoning_ignored: !p.reasoning_effort.is_empty() && state.store.get_state(&p.reasoning_flag_key()).is_some(),
                provider: p,
            })
            .collect(),
        roles: cfg.roles,
        personas: cfg.personas,
        active_persona: cfg.active_persona,
        chat: cfg.chat,
        tools: cfg.tools,
        image: cfg.image,
        voice: cfg.voice,
        agents: cfg.agents,
        proactive: cfg.proactive,
        awareness: cfg.awareness,
        timezone: cfg.timezone,
        capture_locked_processes: crate::awareness::gate::LOCKED_PROCESSES.iter().map(|s| (*s).to_string()).collect(),
        capture_locked_title_keywords: crate::awareness::gate::LOCKED_TITLE_KEYWORDS.iter().map(|s| (*s).to_string()).collect(),
        tts: cfg.tts,
        skins: skin::list(),
        pictures_dir: crate::tools::display(&crate::imagegen::pictures_dir()),
    }
}

fn validate(s: &SettingsIn) -> Result<(), String> {
    let mut ids = HashSet::new();
    for p in &s.providers {
        if p.id.trim().is_empty() || !ids.insert(p.id.as_str()) {
            return Err(format!("模型 \"{}\" 的 id 为空或重复", p.name));
        }
        if p.is_acp() {
            let roles = &s.roles;
            let assigned = |id: &Option<String>| id.as_ref() == Some(&p.id);
            if [&roles.aux, &roles.vision, &roles.image, &roles.embedding, &roles.tts].into_iter().any(assigned) {
                return Err("Antigravity 仅支持用户主动对话".into());
            }
            let used_in_chat = assigned(&roles.chat) || s.personas.iter().any(|a| assigned(&a.provider));
            if used_in_chat && p.model.trim().is_empty() {
                return Err("请先刷新并选择 Antigravity 模型".into());
            }
            continue;
        }
        if !p.base_url.starts_with("http://") && !p.base_url.starts_with("https://") {
            return Err(format!("模型 \"{}\" 的接口地址要以 http:// 或 https:// 开头", p.name));
        }
        if p.model.trim().is_empty() {
            return Err(format!("模型 \"{}\" 没填模型名", p.name));
        }
    }
    let mut pids = HashSet::new();
    for p in &s.personas {
        if p.id.trim().is_empty() || !pids.insert(p.id.as_str()) {
            return Err(format!("人格 \"{}\" 的 id 为空或重复", p.name));
        }
    }
    if s.personas.is_empty() {
        return Err("至少要保留一个人格".into());
    }
    Ok(())
}

#[tauri::command]
pub fn settings_save(app: AppHandle, state: State<AppState>, settings: SettingsIn, expected: Option<String>) -> Result<Option<String>, String> {
    validate(&settings)?;
    crate::voice::parse_hotkey(&settings.voice.hotkey)?;
    let hotkey_changed = {
        let old = &state.config.lock().unwrap().voice;
        old.hotkey != settings.voice.hotkey || old.enabled != settings.voice.enabled
    };
    let (skin_changed, removed): (bool, Vec<String>) = {
        let mut saved = state.config.lock().unwrap();
        if expected.is_some_and(|value| value != revision(&saved)) {
            return Err("配置刚刚发生变化，请核对更新后再保存".into());
        }
        let mut cfg = saved.clone();
        if let Some(theme) = settings.theme {
            cfg.theme = match theme.as_str() {
                "system" => None,
                "light" | "dark" => Some(theme),
                _ => return Err("未知的外观设置".into()),
            };
        }
        let removed = cfg
            .providers
            .iter()
            .filter(|old| !old.is_acp() && !settings.providers.iter().any(|p| p.id == old.id))
            .map(|p| p.id.clone())
            .collect();
        let old_skin = cfg.skin.clone();
        // 推理强度改了就重新尝试（之前判定"不支持"的记录作废）
        for p in &settings.providers {
            let changed = cfg.providers.iter().find(|o| o.id == p.id).is_none_or(|o| o.reasoning_effort != p.reasoning_effort);
            if changed {
                state.store.delete_state(&p.reasoning_flag_key());
            }
        }
        cfg.providers = settings.providers;
        cfg.roles = settings.roles;
        cfg.personas = settings.personas;
        cfg.active_persona = settings.active_persona;
        cfg.chat = settings.chat;
        cfg.tools = settings.tools;
        cfg.image = settings.image;
        cfg.voice = settings.voice;
        cfg.proactive = settings.proactive;
        if let Some(a) = settings.awareness {
            cfg.awareness = a;
        }
        cfg.timezone = settings.timezone.filter(|z| crate::clock::valid(z));
        if let Some(t) = settings.tts {
            cfg.tts = t;
        }
        // 各接入的开关由"Agent 接入"页单独控制（要改外部配置），这里只保存其余参数
        let (cc, cx, ds, onboarded) = (cfg.agents.claude_code, cfg.agents.codex, cfg.agents.dsh, cfg.agents.onboarded);
        cfg.agents = AgentsParams { claude_code: cc, codex: cx, dsh: ds, onboarded, ..settings.agents };
        cfg.normalize();
        let next_skin = cfg.active_persona().skin;
        if cfg.active_persona != saved.active_persona || next_skin != saved.active_persona().skin {
            if let Some(skin) = next_skin {
                cfg.skin = Some(skin);
            }
        }
        config::try_save(&cfg)?;
        crate::clock::set(cfg.timezone.as_deref());
        *saved = cfg;
        (saved.skin != old_skin, removed)
    };
    // 删掉的 provider 顺手清理它的 Key
    for id in removed {
        let _ = config::set_api_key(&id, "");
    }
    if skin_changed {
        let _ = app.emit_to("pet", "pet-skin-changed", ());
        let _ = app.emit_to(windows::SETTINGS, "desktop-changed", ());
    }
    // 先完成注册再通知设置页读取状态，避免仍显示上一次的注册结果。
    let hotkey_error = if hotkey_changed {
        crate::voice::register_hotkey(&app).err()
    } else {
        None
    };
    let _ = app.emit("settings-changed", ());
    tray::refresh_menu(&app);
    Ok(hotkey_error)
}

#[tauri::command]
pub fn provider_set_key(id: String, key: String) -> Result<(), String> {
    config::set_api_key(&id, key.trim())
}

/// 用设置页里还没保存的值测试；key 为空时用已保存的。image_only：这个模型只用来生图
#[tauri::command]
pub async fn provider_test(
    provider: Provider,
    key: Option<String>,
    image_only: Option<bool>,
    embedding_only: Option<bool>,
) -> Result<String, String> {
    if provider.is_acp() {
        return crate::antigravity::test_connection(provider).await;
    }
    let mut ep = Endpoint::from_provider(&provider);
    if let Some(k) = key.filter(|k| !k.trim().is_empty()) {
        ep.api_key = Some(k.trim().to_string());
    }
    if embedding_only.unwrap_or(false) {
        let v = llm::embed(&ep, &["测试".to_string()]).await?;
        return Ok(format!("连接成功，向量维度 {}", v.first().map_or(0, Vec::len)));
    }
    llm::test_connection(&ep, !image_only.unwrap_or(false)).await
}

pub fn activate_persona(app: &AppHandle, id: &str) {
    let state = tauri::Manager::state::<AppState>(app);
    let skin_changed = {
        let mut cfg = state.config.lock().unwrap();
        if !cfg.personas.iter().any(|p| p.id == id) {
            return;
        }
        cfg.active_persona = id.to_string();
        let old = cfg.skin.clone();
        if let Some(skin) = cfg.active_persona().skin {
            cfg.skin = Some(skin);
        }
        config::save(&cfg);
        cfg.skin != old
    };
    if skin_changed {
        let _ = app.emit_to("pet", "pet-skin-changed", ());
        let _ = app.emit_to(windows::SETTINGS, "desktop-changed", ());
    }
    let _ = app.emit("settings-changed", ());
    tray::refresh_menu(app);
}

#[tauri::command]
pub fn persona_activate(app: AppHandle, id: String) {
    activate_persona(&app, &id);
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryView {
    pub persona: String,
    pub persona_name: String,
    pub messages: Vec<Message>,
    pub live: chat::Snapshot,
}

#[tauri::command]
pub fn chat_history(state: State<AppState>, before: Option<i64>, limit: Option<usize>) -> Result<HistoryView, String> {
    let persona = state.config.lock().unwrap().active_persona();
    let live = state.chat.snapshot(&persona.id);
    let messages = state
        .store
        .history(&persona.id, before, limit.unwrap_or(50).min(200))
        .map_err(|e| e.to_string())?;
    Ok(HistoryView { persona: persona.id, persona_name: persona.name, messages, live })
}

#[tauri::command]
pub async fn chat_send(app: AppHandle, persona: String, version: u64) -> Result<(), String> {
    chat::send(app, persona, Some(version), String::new())
        .await
        .map_err(|failure| failure.message)
}

#[tauri::command]
pub fn chat_cancel(app: AppHandle, persona: String, request_id: u64) {
    chat::cancel(&app, &persona, request_id);
}

#[tauri::command]
pub fn tool_approve(app: AppHandle, id: u64, decision: chat::Decision) {
    chat::approve(&app, id, decision);
}

#[tauri::command]
pub fn chat_clear(app: AppHandle, state: State<AppState>, persona: String) -> Result<(), String> {
    let _guard = crate::antigravity::lock()?;
    if state.chat.is_generating(&persona) {
        return Err("请等待当前对话结束后再清空".into());
    }
    state.store.clear_persona(&persona).map_err(|e| e.to_string())?;
    state.chat.forget_failure(&persona);
    let _ = app.emit("chat-cleared", persona);
    Ok(())
}

#[tauri::command]
pub fn attachment_image(file: String) -> Result<Response, String> {
    files::read_saved(&file).map(Response::new)
}

#[tauri::command]
pub fn memory_list(state: State<AppState>) -> Result<Vec<Memory>, String> {
    state.store.memories().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn memory_save(state: State<AppState>, id: Option<i64>, kind: String, content: String) -> Result<(), String> {
    let kind = if kind == "core" { "core" } else { "event" };
    let content = content.trim();
    if content.is_empty() {
        return Err("记忆内容不能为空".into());
    }
    match id {
        Some(id) => state.store.update_memory(id, Some(kind), content),
        None => state.store.add_memory(kind, content).map(|_| ()),
    }
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn memory_delete(state: State<AppState>, id: i64) -> Result<(), String> {
    state.store.delete_memory(id).map_err(|e| e.to_string())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RelationView {
    pub persona: String,
    pub persona_name: String,
    pub affection: f64,
    pub trust: f64,
    pub familiarity: f64,
    /// 此刻的心情（已经按时间回落）
    pub mood: f64,
    /// 给模型看的文字描述
    pub note: String,
}

/// 从 zip（或文件夹）导入皮肤；apply 为 true 时顺便换上
#[tauri::command]
pub async fn skin_import(app: AppHandle, path: String, apply: Option<bool>) -> Result<skin::SkinEntry, String> {
    let entry = tauri::async_runtime::spawn_blocking(move || skin::import(std::path::Path::new(&path)))
        .await
        .map_err(|e| e.to_string())??;
    tray::after_skin_import(&app, &entry, apply.unwrap_or(false));
    Ok(entry)
}

/// 设置页的"试听"：用还没保存的朗读设置读一句
#[tauri::command]
pub async fn tts_test(app: AppHandle, state: State<'_, AppState>, settings: SettingsIn, text: String, persona: Option<String>) -> Result<(), String> {
    let mut cfg = state.config.lock().unwrap().clone();
    if let Some(t) = settings.tts {
        cfg.tts = t;
    }
    cfg.roles = settings.roles;
    cfg.providers = settings.providers;
    cfg.personas = settings.personas;
    crate::tts::test(&app, cfg, &text, persona.as_deref()).await
}

/// 问本地 TTS 服务有哪些角色声音
#[tauri::command]
pub async fn tts_local_voices(url: String) -> Result<Vec<crate::tts::LocalVoice>, String> {
    crate::tts::local_voices(&url).await
}

/// 问 GitHub 有没有新版本
#[tauri::command]
pub async fn update_check(app: AppHandle) -> Result<crate::update::UpdateCheck, String> {
    crate::update::check(&app).await
}

/// 在后台下载并安装新版本，进度通过 update-status 事件发出
#[tauri::command]
pub fn update_start(app: AppHandle) {
    crate::update::start(&app)
}

/// 下载和安装进行到哪一步（设置页打开时接着显示）
#[tauri::command]
pub fn update_status() -> crate::update::Status {
    crate::update::status()
}

/// 新用户引导卡片是否要显示
#[tauri::command]
pub fn model_setup_pending(app: AppHandle) -> bool {
    crate::onboarding::pending(&app)
}

#[tauri::command]
pub fn model_setup_dismiss(app: AppHandle) {
    crate::onboarding::dismiss(&app);
}

/// 测试并保存新用户填的服务商和 Key
#[tauri::command]
pub async fn model_setup_save(app: AppHandle, provider: Provider, key: String) -> Result<String, String> {
    crate::onboarding::save(&app, provider, key).await
}

/// 用浏览器打开链接（拿 Key 的页面、语音运行库下载地址；只允许几个已知的网站）
#[tauri::command]
pub fn open_link(url: String) -> Result<(), String> {
    crate::onboarding::open_link(&url)
}

/// 当前人格的关系数值
fn relation_persona(cfg: &config::Config, id: &str) -> Result<Persona, String> {
    if !cfg.chat.relationship {
        return Err("关系功能已关闭".into());
    }
    cfg.personas.iter().find(|p| p.id == id).cloned().ok_or_else(|| "请先保存角色".into())
}

#[tauri::command]
pub fn relation_get(state: State<AppState>, persona: String) -> Result<RelationView, String> {
    let persona = relation_persona(&state.config.lock().unwrap(), &persona)?;
    let r = state.store.relation(&persona.id);
    let now = crate::store::now_secs();
    Ok(RelationView {
        persona: persona.id,
        persona_name: persona.name,
        affection: r.affection,
        trust: r.trust,
        familiarity: r.familiarity,
        mood: r.mood_at(now),
        note: r.note(now),
    })
}

/// 手动设置指定人格的关系数值；reset 为 true 时恢复默认
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub fn relation_set(
    app: AppHandle,
    state: State<AppState>,
    persona: String,
    affection: f64,
    trust: f64,
    familiarity: f64,
    mood: f64,
    reset: Option<bool>,
) -> Result<(), String> {
    let persona = relation_persona(&state.config.lock().unwrap(), &persona)?;
    if reset.unwrap_or(false) {
        state.store.delete_relation(&persona.id).map_err(|e| e.to_string())?;
    } else {
        let c = |v: f64| if v.is_finite() { v.clamp(0.0, 100.0) } else { 50.0 };
        let r = crate::relation::Relation {
            affection: c(affection),
            trust: c(trust),
            familiarity: c(familiarity),
            mood: c(mood),
            updated_at: crate::store::now_secs(),
        };
        state.store.set_relation(&persona.id, &r).map_err(|e| e.to_string())?;
    }
    let _ = app.emit("relation-changed", persona.id);
    Ok(())
}

#[tauri::command]
pub fn bubble_open(app: AppHandle, mode: String) {
    windows::open_bubble(&app, &mode);
}

#[tauri::command]
pub fn bubble_close(app: AppHandle) {
    windows::close_bubble(&app);
}

#[tauri::command]
pub fn bubble_resize(app: AppHandle, width: f64, height: f64) {
    windows::resize_bubble(&app, width, height);
}

#[tauri::command]
pub fn status_resize(app: AppHandle, width: f64, height: f64) {
    windows::resize_status(&app, width, height);
}

/// 开机自启动开没开（以注册表为准）
#[tauri::command]
pub fn autostart_get() -> bool {
    crate::autostart::is_enabled()
}

#[tauri::command]
pub fn autostart_set(enabled: bool) -> Result<(), String> {
    crate::autostart::set(enabled)
}

#[tauri::command]
pub fn open_chat(app: AppHandle) {
    windows::open_chat(&app);
}

#[tauri::command]
pub fn open_settings(app: AppHandle, tab: Option<String>) {
    windows::open_settings(&app);
    if let Some(tab) = tab {
        let _ = app.emit_to(windows::SETTINGS, "settings-tab", tab);
    }
}

/// 把文件拖到桌宠身上：打开输入气泡并把文件交给它
#[tauri::command]
pub fn pet_drop_files(app: AppHandle, paths: Vec<String>) {
    windows::open_bubble(&app, "input");
    let state = tauri::Manager::state::<AppState>(&app);
    let persona = state.config.lock().unwrap().active_persona().id;
    state.drafts.append(&app, &persona, "", paths);
}

#[tauri::command]
pub fn voice_status(app: AppHandle) -> crate::voice::Status {
    crate::voice::status(&app)
}

#[tauri::command]
pub async fn voice_download(app: AppHandle) -> Result<(), String> {
    crate::voice::download(&app).await
}

#[tauri::command]
pub fn voice_download_cancel(app: AppHandle) {
    crate::voice::cancel_download(&app);
}

#[tauri::command]
pub fn voice_start(app: AppHandle) -> Result<(), String> {
    crate::voice::start(&app)
}

/// send 为 true 时直接发送，false 时追加到录音所属角色的草稿，不传则按设置。
#[tauri::command]
pub async fn voice_stop(app: AppHandle, send: Option<bool>) -> Result<String, String> {
    crate::voice::stop(&app, send).await
}

#[tauri::command]
pub fn voice_cancel(app: AppHandle) {
    crate::voice::cancel(&app);
}

#[tauri::command]
pub fn agents_overview(app: AppHandle) -> crate::agents::AgentsOverview {
    crate::agents::overview(&app)
}

#[tauri::command]
pub fn agents_set(app: AppHandle, agent: String, enabled: bool) -> Result<(), String> {
    let a = crate::agents::model::Agent::from_slug(&agent).ok_or("未知的 agent")?;
    crate::agents::set_enabled(&app, a, enabled)
}

/// 仅在用户主动展开批量接入时列出候选项
#[tauri::command]
pub fn agents_offer(app: AppHandle) -> Vec<crate::agents::OfferItem> {
    crate::agents::offer_candidates(&app)
}

/// 回答接入询问：接入选中的 agent（空列表 = 以后再说）。装 DSH 插件要跑 dsh 命令，放到后台线程
#[tauri::command]
pub async fn agents_onboard(app: AppHandle, agents: Vec<String>) -> Result<Vec<crate::agents::OnboardResult>, String> {
    let list: Vec<_> = agents.iter().filter_map(|a| crate::agents::model::Agent::from_slug(a)).collect();
    tauri::async_runtime::spawn_blocking(move || crate::agents::onboard(&app, &list)).await.map_err(|e| e.to_string())
}

#[tauri::command]
pub fn agents_repair(app: AppHandle) -> Result<(), String> {
    crate::agents::repair(&app)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn persona_override_and_aux_follow_runtime_rules() {
        let mut cfg = config::Config::default();
        let mut p = cfg.active_persona();
        cfg.providers.push(Provider { id: "global".into(), model: "chat".into(), ..Default::default() });
        cfg.providers.push(Provider { id: "acp".into(), kind: config::ProviderKind::Antigravity, model: "private".into(), ..Default::default() });
        cfg.roles.chat = Some("global".into());
        p.provider = Some("acp".into());
        assert_eq!(choice(&cfg, &p).source, "角色指定");
        assert!(!choice(&cfg, &p).has_aux);
        p.provider = Some("missing".into());
        assert_eq!(choice(&cfg, &p).source, "全局主对话");
        assert!(choice(&cfg, &p).has_aux);
    }

    #[test]
    fn relation_never_falls_back_to_current_persona() {
        let mut cfg = config::Config::default();
        cfg.personas.push(Persona { id: "second".into(), ..Default::default() });
        assert_eq!(relation_persona(&cfg, "second").unwrap().id, "second");
        assert!(relation_persona(&cfg, "missing").is_err());
        cfg.chat.relationship = false;
        assert!(relation_persona(&cfg, "second").is_err());
    }

    #[test]
    fn only_ordinary_settings_require_reconciliation() {
        let mut cfg = config::Config::default();
        let before = revision(&cfg);
        cfg.work_mode = !cfg.work_mode;
        cfg.pet_screen = Some("test".into());
        assert_eq!(before, revision(&cfg));
        cfg.active_persona = "other".into();
        assert_ne!(before, revision(&cfg));
    }
}
