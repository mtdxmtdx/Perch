//! TTS 语音输出：把桌宠说的话读出来。默认不读，用户在设置里选了引擎才读。
//!
//! 两种引擎：
//! - 云端（`cloud`）：OpenAI 兼容的 `/audio/speech`（OpenAI、硅基流动等），在「模型」里配一个服务商、选为"语音合成"用途；
//! - 本地服务（`local`）：GPT-SoVITS 风格的 HTTP 接口（`refer_wav_path` + `text`），用户自己跑服务、自己提供参考音频。
//!
//! 都要 wav 格式的音频，解码后用默认的扬声器播放。读什么：
//! - 桌宠主动说的话（agent 汇报、主动聊天）整句读；
//! - 对话回复只读开头一小段（`reply_chars`），其余看文字。
//!
//! 选了朗读语言时，朗读前先用辅助模型翻译成这种语言，显示的文字不变；翻译失败就读原文。
//!
//! 什么时候不出声：桌宠隐藏、全屏 / 开会 / 直播（静默状态）时不读；工作模式和免打扰时段默认也不读。
//! 要读的话排队，一段读完再读下一段（比如两条 agent 完成通知先后到）；
//! 开始录音、发新消息时打断正在读的，并清掉排着的。
//!
//! 每个人格可以有自己的声音（`PersonaVoice`），没填的项跟随全局设置。
//! 长的话按句子切开逐句合成：第一句合成好就开始读，读的同时合成下一句，接在同一条播放流后面。

use crate::config::{Config, TtsParams};
use crate::llm::{self, ChatMessage, Endpoint};
use crate::AppState;
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};

/// 读的是什么（设置里可以分开开关）
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum What {
    Reply,
    Agent,
    System,
    Proactive,
}

impl From<crate::speak::Source> for What {
    fn from(s: crate::speak::Source) -> Self {
        match s {
            crate::speak::Source::Agent => What::Agent,
            crate::speak::Source::System => What::System,
            crate::speak::Source::Proactive => What::Proactive,
        }
    }
}

/// 这类内容要不要读（只看设置，不看当前能不能出声）
pub fn wants(p: &TtsParams, what: What) -> bool {
    p.enabled
        && p.provider != "none"
        && match what {
            What::Reply => p.read_replies,
            What::Agent | What::Proactive => p.read_reports,
            What::System => false,
        }
}

/// 现在能不能出声：桌宠隐藏、静默状态（全屏、开会、直播）不出声；工作模式、免打扰时段按设置
fn sound_allowed(app: &AppHandle, p: &TtsParams) -> bool {
    let state = app.state::<AppState>();
    if state.shared.lock().unwrap().pet_hidden {
        return false;
    }
    let (silent, quiet) = crate::proactive::sound_state(app);
    !silent && (!quiet || !p.mute_when_quiet)
}

/// 打断时加一：正在读的发现它变了就停，排着的轮到时发现它变了就不读
static GENERATION: AtomicU64 = AtomicU64::new(0);

/// 正在处理的朗读数（排队、翻译、合成、播放都算）
static ACTIVE: AtomicUsize = AtomicUsize::new(0);

/// 同一时间只读一段；tokio 的锁按先来后到排队
static TURN: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// 最多排几段（含正在读的），再多的不读，免得一下子来很多通知时读个没完
const MAX_QUEUED: usize = 5;

/// 告诉气泡有没有在读：读完之前别收起。从第一句开始、到最后一句结束各发一次
fn set_active(app: &AppHandle, on: bool) {
    let changed = if on { ACTIVE.fetch_add(1, Ordering::SeqCst) == 0 } else { ACTIVE.fetch_sub(1, Ordering::SeqCst) == 1 };
    if changed {
        let _ = app.emit_to(crate::windows::BUBBLE, "tts-speaking", on);
    }
}

/// 按设置读一段文字（不读就什么都不做）。在后台读，不阻塞调用方
pub fn speak(app: &AppHandle, text: &str, what: What) {
    let mut cfg = app.state::<AppState>().config.lock().unwrap().clone();
    cfg.tts = cfg.tts.for_persona(&cfg.active_persona().voice);
    let p = &cfg.tts;
    if !wants(p, what) || !sound_allowed(app, p) {
        return;
    }
    let mut text = plain_text(text);
    if what == What::Reply {
        text = excerpt(&text, p.reply_chars.max(10));
    }
    if text.is_empty() {
        return;
    }
    if ACTIVE.load(Ordering::SeqCst) >= MAX_QUEUED {
        eprintln!("[tts] 排队的太多了，这段不读");
        return;
    }
    // 排到时如果期间被打断过（录音、发新消息），就不读了
    let generation = GENERATION.load(Ordering::SeqCst);
    let app = app.clone();
    set_active(&app, true);
    tauri::async_runtime::spawn(async move {
        let _turn = TURN.lock().await;
        if GENERATION.load(Ordering::SeqCst) == generation {
            if let Err(e) = synth_and_play(&app, &cfg, &text, generation, false).await {
                eprintln!("[tts] 朗读失败：{e}");
            }
        }
        set_active(&app, false);
    });
}

/// 对话回复边生成边读：回复开始时 [`ReplyReader::start`]，每段新文字 [`ReplyReader::push`]，
/// 说完时 [`ReplyReader::finish`]。句子切好一句就送去合成，读够 `reply_chars` 字就不再收。
/// 关了逐句合成、或者选了朗读语言（要整段翻译）时不边生成边读，回复说完后整段读
pub struct ReplyReader {
    tx: Option<tokio::sync::mpsc::UnboundedSender<String>>,
    markdown: MarkdownStream,
    splitter: Splitter,
    spoken: usize,
    limit: usize,
}

impl ReplyReader {
    /// 能边生成边读时返回 Some；返回 None 时照旧在回复说完后读
    pub fn start(app: &AppHandle) -> Option<Self> {
        let mut cfg = app.state::<AppState>().config.lock().unwrap().clone();
        cfg.tts = cfg.tts.for_persona(&cfg.active_persona().voice);
        let p = &cfg.tts;
        if !wants(p, What::Reply) || !sound_allowed(app, p) || !p.split_sentences || speak_language(&cfg).is_some() {
            return None;
        }
        if ACTIVE.load(Ordering::SeqCst) >= MAX_QUEUED {
            return None;
        }
        let limit = p.reply_chars.max(10);
        let generation = GENERATION.load(Ordering::SeqCst);
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
        let app = app.clone();
        set_active(&app, true);
        tauri::async_runtime::spawn(async move {
            let _turn = TURN.lock().await;
            if GENERATION.load(Ordering::SeqCst) == generation {
                if let Err(e) = play_pieces(&app, &cfg, rx, None, generation).await {
                    eprintln!("[tts] 朗读失败：{e}");
                }
            }
            set_active(&app, false);
        });
        Some(Self { tx: Some(tx), markdown: MarkdownStream::default(), splitter: Splitter::new(SENTENCE_MIN, SENTENCE_MAX), spoken: 0, limit })
    }

    pub fn push(&mut self, delta: &str) {
        if self.tx.is_none() {
            return;
        }
        let text = self.markdown.push(delta);
        self.splitter.push(&text);
        self.send_ready();
    }

    pub fn finish(mut self) {
        if self.tx.is_none() {
            return;
        }
        let text = self.markdown.finish();
        self.splitter.push(&text);
        self.splitter.finish();
        self.send_ready();
    }

    /// 和 [`excerpt`] 一样按句子取到 limit 字：第一句就太长时截断，再加一句会超过时停下
    fn send_ready(&mut self) {
        for s in self.splitter.take_ready() {
            let Some(tx) = &self.tx else { return };
            let n = s.chars().count();
            if self.spoken > 0 && self.spoken + n > self.limit {
                self.tx = None; // 读够了，关掉让播放读完就结束
                return;
            }
            let s: String = if n > self.limit { s.chars().take(self.limit).collect() } else { s };
            self.spoken += s.chars().count();
            let _ = tx.send(s);
            if self.spoken >= self.limit {
                self.tx = None;
                return;
            }
        }
    }
}

/// 设置页的"试听"：不管开关和当前状态，用传进来的设置读一句，出错返回原因。
/// 给了人格就用这个人格的声音
pub async fn test(app: &AppHandle, mut cfg: Config, text: &str, persona: Option<&str>) -> Result<(), String> {
    if let Some(p) = persona.and_then(|id| cfg.personas.iter().find(|p| p.id == id)) {
        cfg.tts = cfg.tts.for_persona(&p.voice);
        cfg.active_persona = p.id.clone();
    }
    let text = plain_text(text);
    if text.is_empty() {
        return Err("写一句要试听的话".into());
    }
    if cfg.tts.provider == "none" {
        return Err("先选一个朗读引擎".into());
    }
    // 试听打断正在读的和排着的，马上读
    let generation = GENERATION.fetch_add(1, Ordering::SeqCst) + 1;
    let _turn = TURN.lock().await;
    if GENERATION.load(Ordering::SeqCst) != generation {
        return Ok(()); // 等的时候又被打断了
    }
    // 试听时翻译失败要让用户看到原因
    synth_and_play(app, &cfg, &text, generation, true).await
}

/// 打断正在读的，排着的也不读了（开始录音、发新消息时）
pub fn stop() {
    GENERATION.fetch_add(1, Ordering::SeqCst);
}

async fn synth_and_play(app: &AppHandle, cfg: &Config, text: &str, generation: u64, strict: bool) -> Result<(), String> {
    let translated = match translate(cfg, text).await {
        Ok(t) => t,
        Err(e) if strict => return Err(e),
        Err(e) => {
            eprintln!("[tts] 翻译失败，读原文：{e}");
            None
        }
    };
    if GENERATION.load(Ordering::SeqCst) != generation {
        return Ok(()); // 翻译期间被打断或者有新的要读
    }
    let lang = translated.as_ref().and(speak_language(cfg));
    let spoken = translated.as_deref().unwrap_or(text);
    let pieces = if cfg.tts.split_sentences { sentences(spoken, SENTENCE_MIN, SENTENCE_MAX) } else { vec![spoken.to_string()] };
    let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
    for piece in pieces {
        let _ = tx.send(piece);
    }
    drop(tx);
    play_pieces(app, cfg, rx, lang, generation).await
}

/// 一句句合成并播放从 pieces 收到的句子，直到它关闭或者被打断。
/// 句子可以边收边读（对话回复还在生成时）
async fn play_pieces(
    app: &AppHandle,
    cfg: &Config,
    mut pieces: tokio::sync::mpsc::UnboundedReceiver<String>,
    lang: Option<&str>,
    generation: u64,
) -> Result<(), String> {
    let interrupted = || GENERATION.load(Ordering::SeqCst) != generation;

    // 播放线程先开着，合成好一句就送过去一句；读这一句的同时合成下一句
    let (tx, rx) = std::sync::mpsc::channel::<(Vec<f32>, u32)>();
    let volume = cfg.tts.volume.clamp(0.0, 2.0) as f32;
    let player = tauri::async_runtime::spawn_blocking(move || play(rx, volume, generation));
    let mut result = Ok(());
    // 说话动画放到已排队的音频读完为止
    let mut talk_until = Instant::now();
    let mut i = 0;
    while let Some(piece) = pieces.recv().await {
        i += 1;
        if interrupted() {
            break;
        }
        let mut audio = match synthesize(cfg, &piece, lang).await.and_then(|wav| decode_wav(&wav)) {
            Ok(a) => a,
            Err(e) => {
                // 后面的句子失败时已经读了一部分，只记下来
                if i == 1 {
                    result = Err(e);
                } else {
                    eprintln!("[tts] 第 {i} 句合成失败，后面的不读了：{e}");
                }
                break;
            }
        };
        if interrupted() || audio.0.is_empty() {
            continue;
        }
        // 逐句合成时句子之间补一点停顿：合成服务给的音频句尾几乎没有空白，直接接上会显得急
        let pause = pause_after(&piece);
        audio.0.extend(std::iter::repeat_n(0.0, (audio.1 as f64 * pause) as usize));
        let secs = audio.0.len() as f64 / audio.1 as f64;
        talk_until = talk_until.max(Instant::now()) + Duration::from_secs_f64(secs);
        crate::chat::set_speech(app, Some("talk"), Some(talk_until + Duration::from_millis(200)));
        if tx.send(audio).is_err() {
            break; // 播放线程已经退出（打不开扬声器或被打断）
        }
    }
    drop(tx);
    let played = player.await.map_err(|e| e.to_string())?;
    result.and(played)
}

/// 一句读完后停多久（秒）：句号、问号、感叹号停得久一点，分号次之，在逗号处切开的停得短
fn pause_after(piece: &str) -> f64 {
    let last = piece.trim_end().trim_end_matches(|c: char| "」』”\"’）)".contains(c)).chars().last();
    match last {
        Some(c) if "。！？!?….".contains(c) => 0.4,
        Some(c) if "；;".contains(c) => 0.3,
        Some(c) if "，,、：:".contains(c) => 0.2,
        _ => 0.15,
    }
}

/// 分句：太短的句子并到下一句（合成太碎会断断续续），太长的在逗号处切开
const SENTENCE_MIN: usize = 8;
const SENTENCE_MAX: usize = 80;

// ---------- 朗读语言 ----------

fn speak_language(cfg: &Config) -> Option<&str> {
    filled(&cfg.tts.speak_language)
}

/// 写给翻译模型看的语言名
fn language_name(code: &str) -> &str {
    match code {
        "zh" => "中文",
        "en" => "英语",
        "ja" => "日语",
        "ko" => "韩语",
        "de" => "德语",
        "fr" => "法语",
        "ru" => "俄语",
        "pt" => "葡萄牙语",
        "es" => "西班牙语",
        "it" => "意大利语",
        other => other,
    }
}

/// 这句话是不是已经是目标语言了。只判断有专用文字的：假名算日语（只有汉字分不出来），谚文算韩语
fn already_in(lang: &str, s: &str) -> bool {
    match lang {
        "ja" => s.chars().any(|c| matches!(c, '\u{3040}'..='\u{30ff}')),
        "ko" => s.chars().any(|c| matches!(c, '\u{ac00}'..='\u{d7a3}')),
        _ => false,
    }
}

/// 模型偶尔会给译文加引号
fn clean_translation(s: &str) -> String {
    s.trim().trim_matches(|c: char| matches!(c, '"' | '“' | '”' | '「' | '」' | '『' | '』')).trim().to_string()
}

/// 要读的译文；没选朗读语言时是 None
async fn translate(cfg: &Config, text: &str) -> Result<Option<String>, String> {
    let Some(lang) = speak_language(cfg) else { return Ok(None) };
    if already_in(lang, text) {
        return Ok(Some(text.to_string()));
    }
    let persona = cfg.active_persona();
    let provider = cfg.aux_provider(&persona).ok_or("选了朗读语言要先配一个对话或辅助模型来翻译")?;
    let name = language_name(lang);
    let system = format!(
        "把桌宠「{}」说的话翻译成自然的{name}口语，用来语音朗读。保持原来的语气和情绪，人名和专有名词用{name}的常见写法。\
只输出译文，不要解释，不要加引号、括号或注音。",
        persona.name
    );
    let messages = [ChatMessage::text("system", system), ChatMessage::text("user", text)];
    let translated = clean_translation(&llm::chat_once(&Endpoint::from_provider(provider), &messages, Some(0.3)).await?);
    if translated.is_empty() {
        return Err("翻译模型没有返回内容".into());
    }
    Ok(Some(translated))
}

// ---------- 引擎 ----------

async fn synthesize(cfg: &Config, text: &str, lang: Option<&str>) -> Result<Vec<u8>, String> {
    match cfg.tts.provider.as_str() {
        "cloud" => cloud(cfg, text).await,
        "local" => local(&cfg.tts, text, lang).await,
        other => Err(format!("不认识的朗读引擎：{other}")),
    }
}

fn http() -> reqwest::Client {
    reqwest::Client::builder().connect_timeout(Duration::from_secs(10)).build().unwrap_or_default()
}

/// 读响应：失败时把服务返回的错误说明带上
async fn wav_body(resp: reqwest::Response) -> Result<Vec<u8>, String> {
    let status = resp.status();
    let bytes = resp.bytes().await.map_err(|e| format!("读取音频失败：{e}"))?;
    if !status.is_success() {
        let body = String::from_utf8_lossy(&bytes);
        return Err(format!("HTTP {}：{}", status.as_u16(), body.chars().take(240).collect::<String>()));
    }
    Ok(bytes.to_vec())
}

/// OpenAI 兼容的 /audio/speech
async fn cloud(cfg: &Config, text: &str) -> Result<Vec<u8>, String> {
    let provider = cfg.provider(cfg.roles.tts.as_deref()).ok_or("还没有选语音合成用的模型（设置 → 对话与模型 → 模型用途）")?;
    let ep = Endpoint::from_provider(provider);
    let mut body = serde_json::json!({ "model": ep.model, "input": text, "response_format": "wav" });
    if let Some(v) = cfg.tts.voice.as_deref().map(str::trim).filter(|v| !v.is_empty()) {
        body["voice"] = v.into();
    }
    if (cfg.tts.speed - 1.0).abs() > 0.01 {
        body["speed"] = cfg.tts.speed.clamp(0.5, 2.0).into();
    }
    let mut req = http().post(format!("{}/audio/speech", ep.base_url)).timeout(Duration::from_secs(60)).json(&body);
    if let Some(k) = &ep.api_key {
        req = req.bearer_auth(k);
    }
    let resp = req.send().await.map_err(|e| format!("连不上 {}：{e}", ep.base_url))?;
    wav_body(resp).await
}

/// GPT-SoVITS 风格的本地服务：POST JSON，返回 wav
fn filled(s: &Option<String>) -> Option<&str> {
    s.as_deref().map(str::trim).filter(|s| !s.is_empty())
}

/// 请求内容：选了服务里的角色声音就用它，否则要有参考音频
fn local_body(p: &TtsParams, text: &str, lang: Option<&str>) -> Result<serde_json::Value, String> {
    let mut body = serde_json::json!({
        "text": text,
        "text_language": lang.unwrap_or(p.local_text_lang.trim()),
        "media_type": "wav",
    });
    if let Some(lora) = filled(&p.local_lora) {
        body["lora_id"] = lora.into();
        if let Some(s) = filled(&p.local_speaker) {
            body["speaker"] = s.into();
        }
        return Ok(body);
    }
    body["refer_wav_path"] = filled(&p.local_ref_audio).ok_or("还没有选参考音频或角色声音")?.into();
    if let Some(t) = filled(&p.local_ref_text) {
        body["prompt_text"] = t.into();
        body["prompt_language"] = p.local_ref_lang.trim().into();
    }
    Ok(body)
}

/// 服务里预置的一个角色声音
#[derive(serde::Serialize, Debug, PartialEq, Eq)]
pub struct LocalVoice {
    pub lora: String,
    pub speaker: Option<String>,
}

/// 解析 GET /lora/list 的返回；单说话人的 LoRA 没有 speakers
fn parse_voices(v: &serde_json::Value) -> Option<Vec<LocalVoice>> {
    let mut out = Vec::new();
    for (lora, info) in v.get("loras")?.as_object()? {
        let speakers: Vec<&str> = info.get("speakers").and_then(|s| s.as_array()).map(|a| a.iter().filter_map(|s| s.as_str()).collect()).unwrap_or_default();
        if speakers.is_empty() {
            out.push(LocalVoice { lora: lora.clone(), speaker: None });
        }
        out.extend(speakers.iter().map(|s| LocalVoice { lora: lora.clone(), speaker: Some((*s).to_string()) }));
    }
    Some(out)
}

/// 问本地服务有哪些角色声音（设置页用）
pub async fn local_voices(url: &str) -> Result<Vec<LocalVoice>, String> {
    let url = format!("{}/lora/list", url.trim().trim_end_matches('/'));
    let resp = http().get(&url).timeout(Duration::from_secs(10)).send().await.map_err(|e| format!("连不上本地 TTS 服务：{e}"))?;
    if !resp.status().is_success() {
        return Err("这个服务没有提供角色声音列表，请用参考音频".into());
    }
    let v: serde_json::Value = resp.json().await.map_err(|e| format!("读不懂服务返回的内容：{e}"))?;
    parse_voices(&v).ok_or_else(|| "读不懂服务返回的内容".to_string())
}

async fn local(p: &TtsParams, text: &str, lang: Option<&str>) -> Result<Vec<u8>, String> {
    let url = p.local_url.trim();
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return Err("本地服务地址要以 http:// 开头，比如 http://127.0.0.1:9880/".into());
    }
    let mut body = local_body(p, text, lang)?;
    let speed = (p.speed - 1.0).abs() > 0.01;
    if speed {
        body["speed_factor"] = p.speed.clamp(0.5, 2.0).into();
    }
    let send = |body: &serde_json::Value| http().post(url).timeout(Duration::from_secs(120)).json(body).send();
    let resp = send(&body).await.map_err(|e| format!("连不上本地 TTS 服务 {url}：{e}"))?;
    // 有的服务不认 speed_factor：去掉再试一次
    if !resp.status().is_success() && speed {
        body.as_object_mut().unwrap().remove("speed_factor");
        let resp = send(&body).await.map_err(|e| format!("连不上本地 TTS 服务 {url}：{e}"))?;
        return wav_body(resp).await;
    }
    wav_body(resp).await
}

// ---------- 随 Perch 启动本地服务 ----------

/// Perch 启动的服务进程。用户自己开的服务不在这里，退出时也不会动
static SERVICE: Mutex<Option<Child>> = Mutex::new(None);

/// 按设置在后台启动本地服务；服务已经在跑就不管
pub fn autostart_service(app: &AppHandle) {
    let p = app.state::<AppState>().config.lock().unwrap().tts.clone();
    if p.provider != "local" || !p.local_autostart {
        return;
    }
    let Some(script) = filled(&p.local_start_script).map(str::to_string) else { return };
    tauri::async_runtime::spawn(async move {
        // 有任何回应都算服务已经在跑（根路径没带参数时会返回错误，这没关系）
        if http().get(p.local_url.trim()).timeout(Duration::from_millis(1500)).send().await.is_ok() {
            eprintln!("[tts] 本地服务已经在运行");
            return;
        }
        match start_service(Path::new(&script)) {
            Ok(child) => {
                eprintln!("[tts] 已启动本地服务 {script}");
                *SERVICE.lock().unwrap() = Some(child);
            }
            Err(e) => eprintln!("[tts] 启动本地服务失败：{e}"),
        }
    });
}

/// 不开窗口运行脚本，输出写到数据目录的 tts-service.log。stdin 接空，脚本末尾的 pause 不会卡住
fn start_service(script: &Path) -> Result<Child, String> {
    if !script.is_file() {
        return Err(format!("找不到 {}", script.display()));
    }
    let log = std::fs::File::create(crate::config::data_dir().join("tts-service.log")).map_err(|e| e.to_string())?;
    let log2 = log.try_clone().map_err(|e| e.to_string())?;
    let mut cmd = service_command(script);
    if let Some(dir) = script.parent() {
        cmd.current_dir(dir);
    }
    cmd.stdin(Stdio::null()).stdout(log).stderr(log2).spawn().map_err(|e| e.to_string())
}

#[cfg(windows)]
fn service_command(script: &Path) -> Command {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let ext = script.extension().and_then(|e| e.to_str()).unwrap_or_default().to_lowercase();
    let mut cmd = if ext == "bat" || ext == "cmd" {
        let mut c = Command::new("cmd");
        // cmd /C 会去掉最外层引号，路径有空格时要再包一层
        c.raw_arg(format!("/C \"\"{}\"\"", script.display()));
        c
    } else {
        Command::new(script)
    };
    cmd.creation_flags(CREATE_NO_WINDOW);
    cmd
}

#[cfg(not(windows))]
fn service_command(script: &Path) -> Command {
    Command::new(script)
}

/// Perch 退出时调用：关掉自己启动的服务，连同它启动的子进程（脚本里的 python）
pub fn stop_service() {
    let Some(mut child) = SERVICE.lock().unwrap().take() else { return };
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let _ = Command::new("taskkill").args(["/PID", &child.id().to_string(), "/T", "/F"]).creation_flags(0x0800_0000).output();
    }
    let _ = child.kill();
    let _ = child.wait();
}

// ---------- 解码和播放 ----------

/// 解析 wav：支持 16 位整数、24 位、32 位整数和 32 位浮点 PCM，多声道混成单声道。
/// 流式服务返回的 wav 头里长度可能是 0 或 0xFFFFFFFF，这时把剩下的数据都当作音频
pub fn decode_wav(b: &[u8]) -> Result<(Vec<f32>, u32), String> {
    if b.len() < 12 || &b[0..4] != b"RIFF" || &b[8..12] != b"WAVE" {
        return Err("服务返回的不是 wav 音频".into());
    }
    let u16_at = |i: usize| u16::from_le_bytes([b[i], b[i + 1]]);
    let u32_at = |i: usize| u32::from_le_bytes([b[i], b[i + 1], b[i + 2], b[i + 3]]);
    let mut pos = 12;
    let mut fmt: Option<(u16, u16, u32, u16)> = None;
    while pos + 8 <= b.len() {
        let id = &b[pos..pos + 4];
        let size = u32_at(pos + 4) as usize;
        let body = pos + 8;
        if id == b"fmt " && body + 16 <= b.len() {
            let mut format = u16_at(body);
            if format == 0xFFFE && body + 26 <= b.len() {
                format = u16_at(body + 24); // WAVE_FORMAT_EXTENSIBLE：真正的格式在子格式里
            }
            fmt = Some((format, u16_at(body + 2), u32_at(body + 4), u16_at(body + 14)));
        } else if id == b"data" {
            let (format, channels, rate, bits) = fmt.ok_or("wav 里缺少格式信息")?;
            let end = if size == 0 || size == u32::MAX as usize { b.len() } else { (body + size).min(b.len()) };
            let data = &b[body..end];
            let channels = channels.max(1) as usize;
            let bytes = (bits / 8) as usize;
            let sample = |s: &[u8]| -> Option<f32> {
                Some(match (format, bits) {
                    (1, 16) => i16::from_le_bytes([s[0], s[1]]) as f32 / 32768.0,
                    (1, 24) => (i32::from_le_bytes([0, s[0], s[1], s[2]]) >> 8) as f32 / 8_388_608.0,
                    (1, 32) => i32::from_le_bytes([s[0], s[1], s[2], s[3]]) as f32 / 2_147_483_648.0,
                    (3, 32) => f32::from_le_bytes([s[0], s[1], s[2], s[3]]),
                    _ => return None,
                })
            };
            if bytes == 0 || sample(&vec![0u8; bytes]).is_none() {
                return Err(format!("不支持的 wav 格式（格式 {format}，{bits} 位）"));
            }
            let frame = bytes * channels;
            let out = data
                .chunks_exact(frame)
                .map(|f| f.chunks_exact(bytes).filter_map(sample).sum::<f32>() / channels as f32)
                .collect();
            return Ok((out, rate.max(1)));
        }
        // 块按偶数字节对齐
        pos = body + size + (size & 1);
    }
    Err("wav 里没有音频数据".into())
}

/// 线性插值重采样到 to 赫兹（说话声用这个就够了）
pub fn resample(input: &[f32], from: u32, to: u32) -> Vec<f32> {
    if from == to || input.is_empty() {
        return input.to_vec();
    }
    let ratio = from as f64 / to as f64;
    let n = (input.len() as f64 / ratio).floor() as usize;
    (0..n)
        .map(|i| {
            let x = i as f64 * ratio;
            let j = x.floor() as usize;
            let t = (x - j as f64) as f32;
            let a = input[j.min(input.len() - 1)];
            let b = input[(j + 1).min(input.len() - 1)];
            a + (b - a) * t
        })
        .collect()
}

/// 用默认扬声器播放从 rx 收到的一段段音频（单声道样本，采样率），前后接成一条流。
/// rx 关闭且都读完、或者被打断（GENERATION 变了）才返回
fn play(rx: std::sync::mpsc::Receiver<(Vec<f32>, u32)>, volume: f32, generation: u64) -> Result<(), String> {
    use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
    use cpal::SampleFormat;
    use std::collections::VecDeque;
    use std::sync::mpsc::RecvTimeoutError;
    use std::sync::Arc;

    let interrupted = || GENERATION.load(Ordering::SeqCst) != generation;
    // 第一句还没合成好时不占用扬声器
    let first = loop {
        match rx.recv_timeout(Duration::from_millis(30)) {
            Ok(a) => break a,
            Err(RecvTimeoutError::Timeout) if !interrupted() => continue,
            _ => return Ok(()),
        }
    };
    let host = cpal::default_host();
    let dev = host.default_output_device().ok_or("没有找到扬声器")?;
    let supported = dev.default_output_config().map_err(|e| format!("读取扬声器格式失败：{e}"))?;
    let out_rate = supported.sample_rate();
    let channels = supported.channels() as usize;
    let prepare = |(samples, rate): (Vec<f32>, u32)| -> Vec<f32> { resample(&samples, rate, out_rate).into_iter().map(|s| (s * volume).clamp(-1.0, 1.0)).collect() };
    let queue: Arc<Mutex<VecDeque<f32>>> = Arc::new(Mutex::new(prepare(first).into()));
    let config = supported.config();
    let err_fn = |e| eprintln!("[tts] 播放出错：{e}");

    macro_rules! build {
        ($t:ty, $conv:expr) => {{
            let q = queue.clone();
            dev.build_output_stream::<$t, _, _>(
                config.clone(),
                move |out: &mut [$t], _| {
                    let mut q = q.lock().unwrap();
                    for frame in out.chunks_mut(channels.max(1)) {
                        let v = q.pop_front().unwrap_or(0.0);
                        for s in frame.iter_mut() {
                            *s = $conv(v);
                        }
                    }
                },
                err_fn,
                None,
            )
        }};
    }
    let stream = match supported.sample_format() {
        SampleFormat::F32 => build!(f32, |v: f32| v),
        SampleFormat::I16 => build!(i16, |v: f32| (v * 32767.0) as i16),
        SampleFormat::U16 => build!(u16, |v: f32| ((v * 32767.0) + 32768.0) as u16),
        SampleFormat::I32 => build!(i32, |v: f32| (v as f64 * 2_147_483_647.0) as i32),
        other => return Err(format!("不支持的扬声器采样格式 {other:?}")),
    }
    .map_err(|e| format!("打开扬声器失败：{e}"))?;
    stream.play().map_err(|e| format!("开始播放失败：{e}"))?;
    // 收后面的句子，直到都读完或者被打断
    let mut open = true;
    let mut drained_at: Option<Instant> = None;
    loop {
        if interrupted() {
            break;
        }
        if open {
            match rx.recv_timeout(Duration::from_millis(30)) {
                Ok(a) => {
                    let more = prepare(a);
                    queue.lock().unwrap().extend(more);
                }
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => open = false,
            }
        } else {
            std::thread::sleep(Duration::from_millis(30));
        }
        if queue.lock().unwrap().is_empty() {
            // 不再有新句子时，多留 0.1 秒让声卡缓冲区放完
            let at = *drained_at.get_or_insert_with(Instant::now);
            if !open && at.elapsed() > Duration::from_millis(100) {
                break;
            }
        } else {
            drained_at = None;
        }
    }
    drop(stream);
    Ok(())
}

// ---------- 文字处理 ----------

/// 句末标点
const ENDS: &str = "。！？!?；;…";
/// 跟在句末标点后面、还算这一句的：更多标点、右引号和右括号
const TRAIL: &str = "。！？!?；;….」』”\"’）)";

/// 分句器：文字可以一段段送进来（对话回复边生成边读），切好的句子放在 ready 里。
/// 不足 min 字的句子并到下一句；超过 max 字的在逗号处切开，没有逗号就硬切；空白合成一个空格
pub struct Splitter {
    min: usize,
    max: usize,
    cur: String,
    /// 刚读到句末标点，后面再来的不是标点或右引号就切
    ending: bool,
    /// 刚读到英文句号，后面是空白或结尾才算句末（小数点不切）
    dot: bool,
    space: bool,
    pending: String,
    ready: Vec<String>,
}

impl Splitter {
    pub fn new(min: usize, max: usize) -> Self {
        Self { min, max, cur: String::new(), ending: false, dot: false, space: false, pending: String::new(), ready: Vec::new() }
    }

    pub fn push(&mut self, text: &str) {
        for c in text.chars() {
            self.feed(c);
        }
    }

    fn feed(&mut self, c: char) {
        if c.is_whitespace() {
            if self.ending || self.dot {
                self.complete();
            } else if !self.cur.is_empty() {
                self.space = true;
            }
            return;
        }
        if self.ending && !TRAIL.contains(c) {
            self.complete();
        }
        self.dot = false;
        if std::mem::take(&mut self.space) && !self.cur.is_empty() {
            self.cur.push(' ');
        }
        self.cur.push(c);
        if ENDS.contains(c) {
            self.ending = true;
        } else if c == '.' && !self.ending {
            self.dot = true;
        }
        if self.cur.chars().count() > self.max {
            self.cut_long();
        }
    }

    /// 一句太长还没完：在前 max 字里最后一个逗号处切开，没有就在 max 字处硬切
    fn cut_long(&mut self) {
        let chars: Vec<char> = self.cur.chars().collect();
        let cut = chars[..self.max]
            .iter()
            .rposition(|c| "，,、：:".contains(*c))
            .map(|i| i + 1)
            .filter(|&i| i >= self.min)
            .unwrap_or(self.max);
        let head: String = chars[..cut].iter().collect();
        self.cur = chars[cut..].iter().collect::<String>().trim_start().to_string();
        self.emit(head.trim().to_string());
    }

    fn complete(&mut self) {
        let s = std::mem::take(&mut self.cur).trim().to_string();
        self.ending = false;
        self.dot = false;
        self.space = false;
        self.emit(s);
    }

    fn emit(&mut self, s: String) {
        if s.is_empty() {
            return;
        }
        if !self.pending.is_empty() && self.pending.chars().count() + s.chars().count() > self.max {
            self.ready.push(std::mem::take(&mut self.pending));
        }
        self.pending.push_str(&s);
        if self.pending.chars().count() >= self.min {
            self.ready.push(std::mem::take(&mut self.pending));
        }
    }

    /// 文字送完了：没切完的算一句，最后剩下的短句并到前一句（前一句还没被取走的话）
    pub fn finish(&mut self) {
        if !self.cur.is_empty() {
            self.complete();
        }
        if self.pending.is_empty() {
            return;
        }
        let pending = std::mem::take(&mut self.pending);
        match self.ready.last_mut() {
            Some(last) if last.chars().count() + pending.chars().count() <= self.max => last.push_str(&pending),
            _ => self.ready.push(pending),
        }
    }

    /// 取走已经切好的句子
    pub fn take_ready(&mut self) -> Vec<String> {
        std::mem::take(&mut self.ready)
    }
}

/// 按句子切开一整段话，用来逐句合成
pub fn sentences(text: &str, min: usize, max: usize) -> Vec<String> {
    let mut s = Splitter::new(min, max);
    s.push(text);
    s.finish();
    s.take_ready()
}

/// 一边收 Markdown 一边去掉记号（和 [`plain_text`] 的规则一样）。
/// 没收完的一行只放出到已经说完的最后一句为止：句末标点（连同后面的引号、括号）后面已经有别的字了，
/// 这时在后面补一个空格，让分句器马上知道这句完了，不用等下一句写完。不能停在没写完的链接里；
/// 以 ` 开头的行要等整行收完（可能是代码块的开头）
#[derive(Default)]
pub struct MarkdownStream {
    line: String,
    in_code: bool,
    /// 这一行已经放出去的、去掉记号后的字数
    sent: usize,
}

impl MarkdownStream {
    pub fn push(&mut self, delta: &str) -> String {
        let mut out = String::new();
        for c in delta.chars() {
            if c == '\n' {
                out.push_str(&self.end_line());
                out.push('\n');
            } else {
                self.line.push(c);
            }
        }
        out.push_str(&self.partial());
        out
    }

    pub fn finish(&mut self) -> String {
        self.end_line()
    }

    fn end_line(&mut self) -> String {
        let line = std::mem::take(&mut self.line);
        let sent = std::mem::take(&mut self.sent);
        if line.trim_start().starts_with("```") {
            let opening = !self.in_code;
            self.in_code = !self.in_code;
            return if opening { "（代码略）".into() } else { String::new() };
        }
        if self.in_code {
            return String::new();
        }
        clean_line(&line).chars().skip(sent).collect()
    }

    fn partial(&mut self) -> String {
        if self.in_code || self.line.trim_start().starts_with('`') {
            return String::new();
        }
        // 说完了的句子的结尾：句末标点和后面跟着的引号、括号，再后面已经有别的字
        let chars: Vec<(usize, char)> = self.line.char_indices().collect();
        let mut ends = Vec::new();
        for (k, &(_, c)) in chars.iter().enumerate() {
            let next = chars.get(k + 1).map(|x| x.1);
            let end_here = ENDS.contains(c) || (c == '.' && next.is_some_and(char::is_whitespace));
            if !end_here {
                continue;
            }
            let mut j = k + 1;
            while chars.get(j).is_some_and(|x| TRAIL.contains(x.1)) {
                j += 1;
            }
            if let Some(&(i, _)) = chars.get(j) {
                ends.push(i);
            }
        }
        ends.dedup();
        // 从右往左找一个能放出去的
        while let Some(end) = ends.pop() {
            let head = &self.line[..end];
            let open_link = head.rfind('[').is_some_and(|b| !head[b..].contains(')'));
            if open_link {
                continue;
            }
            let clean = clean_line(head);
            let n = clean.chars().count();
            if n <= self.sent {
                return String::new();
            }
            let mut out: String = clean.chars().skip(self.sent).collect();
            out.push(' ');
            self.sent = n;
            return out;
        }
        String::new()
    }
}

/// 对话回复只读开头：按句子取，取到超过 max 字为止；第一句就太长时在 max 字处截断
pub fn excerpt(text: &str, max: usize) -> String {
    let text = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut out = String::new();
    let mut count = 0;
    let mut sentence = String::new();
    for c in text.chars() {
        sentence.push(c);
        if "。！？!?；;…\n".contains(c) || (c == '.' && sentence.chars().count() > 1) {
            let n = sentence.chars().count();
            if count > 0 && count + n > max {
                return out;
            }
            if count == 0 && n > max {
                return sentence.chars().take(max).collect();
            }
            out.push_str(&sentence);
            count += n;
            sentence.clear();
            if count >= max {
                return out;
            }
        }
    }
    if count == 0 {
        return sentence.chars().take(max).collect();
    }
    if count + sentence.chars().count() <= max {
        out.push_str(&sentence);
    }
    out
}

/// 一行 Markdown 去掉记号：标题、引用、列表符号，链接只留文字，去掉强调
fn clean_line(line: &str) -> String {
    let line = line.trim_start().trim_start_matches(['#', '>']).trim_start();
    let line = line.strip_prefix("- ").or_else(|| line.strip_prefix("* ")).unwrap_or(line);
    // [文字](链接) → 文字
    let mut rest = line;
    let mut buf = String::new();
    while let Some(i) = rest.find('[') {
        match (rest[i..].find("]("), rest[i..].find(')')) {
            (Some(j), Some(k)) if j < k => {
                buf.push_str(&rest[..i]);
                buf.push_str(&rest[i + 1..i + j]);
                rest = &rest[i + k + 1..];
            }
            _ => break,
        }
    }
    buf.push_str(rest);
    buf.replace(['*', '`', '_'], "")
}

/// 读之前去掉 Markdown 记号：代码块换成"（代码略）"，链接只留文字，去掉强调、标题、引用符号
pub fn plain_text(s: &str) -> String {
    let mut out = String::new();
    let mut in_code = false;
    for line in s.lines() {
        if line.trim_start().starts_with("```") {
            if !in_code {
                out.push_str("（代码略）\n");
            }
            in_code = !in_code;
            continue;
        }
        if in_code {
            continue;
        }
        out.push_str(&clean_line(line));
        out.push('\n');
    }
    out.trim().to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strips_markdown_for_reading() {
        let md = "# 标题\n**好的**，看 [文档](https://x.y/z)：\n```rust\nfn main() {}\n```\n- 第一条\n> 引用";
        assert_eq!(plain_text(md), "标题\n好的，看 文档：\n（代码略）\n第一条\n引用");
        assert_eq!(plain_text("   "), "");
    }

    #[test]
    fn local_request_uses_character_voice_or_reference_audio() {
        let mut p = TtsParams::default();
        assert!(local_body(&p, "你好", None).unwrap_err().contains("参考音频"));

        p.local_ref_audio = Some("D:/ref.wav".into());
        p.local_ref_text = Some("参考".into());
        let b = local_body(&p, "你好", None).unwrap();
        assert_eq!((b["refer_wav_path"].as_str(), b["prompt_text"].as_str()), (Some("D:/ref.wav"), Some("参考")));
        assert_eq!(b["text_language"].as_str(), Some("zh"));
        assert!(b.get("lora_id").is_none());

        // 选了角色声音就不发参考音频
        p.local_lora = Some("roselia_qwen3tts".into());
        p.local_speaker = Some("yukina".into());
        let b = local_body(&p, "こんにちは", Some("ja")).unwrap();
        assert_eq!(b["text_language"].as_str(), Some("ja"));
        assert_eq!((b["lora_id"].as_str(), b["speaker"].as_str()), (Some("roselia_qwen3tts"), Some("yukina")));
        assert!(b.get("refer_wav_path").is_none() && b.get("prompt_text").is_none());
    }

    #[test]
    fn recognises_target_language_and_cleans_translation() {
        assert!(already_in("ja", "続けましょう") && already_in("ja", "カタカナ"));
        assert!(!already_in("ja", "继续吧") && !already_in("ja", "hello"));
        assert!(already_in("ko", "안녕하세요") && !already_in("ko", "继续吧"));
        assert!(!already_in("en", "hello"));
        assert_eq!(language_name("en"), "英语");
        assert_eq!(language_name("nl"), "nl");
        assert_eq!(clean_translation(" 「続けましょう」\n"), "続けましょう");
    }

    #[test]
    fn service_is_off_by_default_and_reports_missing_script() {
        let p = TtsParams::default();
        assert!(!p.local_autostart && p.local_start_script.is_none());
        assert!(start_service(Path::new("D:/没有这个/start.bat")).unwrap_err().contains("找不到"));
    }

    #[test]
    fn parses_voice_list() {
        let v = serde_json::json!({ "active_lora_id": null, "loras": {
            "roselia": { "speakers": ["yukina", "lisa"], "multi_speaker": true },
            "solo": { "speakers": [], "multi_speaker": false },
        }});
        let voices = parse_voices(&v).unwrap();
        assert_eq!(voices.len(), 3);
        assert_eq!(voices[0], LocalVoice { lora: "roselia".into(), speaker: Some("yukina".into()) });
        assert_eq!(voices[2], LocalVoice { lora: "solo".into(), speaker: None });
        assert!(parse_voices(&serde_json::json!({ "code": 400 })).is_none());
    }

    #[test]
    fn reading_is_off_by_default_and_follows_switches() {
        let mut p = TtsParams::default();
        assert!(!wants(&p, What::Reply) && !wants(&p, What::Agent));
        p.enabled = true;
        assert!(!wants(&p, What::Reply)); // 没选引擎也不读
        p.provider = "cloud".into();
        assert!(wants(&p, What::Reply) && wants(&p, What::Agent) && wants(&p, What::Proactive));
        assert!(!wants(&p, What::System));
        p.read_replies = false;
        assert!(!wants(&p, What::Reply));
    }

    #[test]
    fn splits_into_sentences_for_streaming() {
        assert_eq!(sentences("你好呀！今天天气真好。我们出去玩吧？", 4, 80), ["你好呀！", "今天天气真好。", "我们出去玩吧？"]);
        // 短句并到下一句，最后剩下的短句并到前一句
        assert_eq!(sentences("嗯。好的。我知道了，马上就去。哦", 4, 80), ["嗯。好的。", "我知道了，马上就去。哦"]);
        // 连续标点和引号不拆开
        assert_eq!(sentences("真的吗？！「对呀。」那太好了……", 2, 80), ["真的吗？！", "「对呀。」", "那太好了……"]);
        // 英文句号后面要有空格才算句末，小数点不切
        assert_eq!(sentences("It costs 3.5 dollars. Nice!", 4, 80), ["It costs 3.5 dollars.", "Nice!"]);
        // 太长的在逗号处切，没逗号就硬切
        assert_eq!(sentences("一二三四五，六七八九十，甲乙丙丁戊。", 2, 8), ["一二三四五，", "六七八九十，", "甲乙丙丁戊。"]);
        assert_eq!(sentences("一二三四五六七八九十", 2, 4), ["一二三四", "五六七八", "九十"]);
        assert!(sentences("  ", 4, 80).is_empty());
    }

    #[test]
    fn splitter_gives_the_same_sentences_when_fed_piece_by_piece() {
        let text = "你好呀！今天天气真好。It costs 3.5 dollars. Nice!真的吗？！「对呀。」一二三四五，六七八九十，甲乙丙丁戊己庚辛壬癸。";
        let whole = sentences(text, 4, 12);
        let mut s = Splitter::new(4, 12);
        let mut got = Vec::new();
        for c in text.chars() {
            s.push(&c.to_string());
            got.extend(s.take_ready());
        }
        s.finish();
        got.extend(s.take_ready());
        assert_eq!(got, whole);
        // 回复边生成边送：第一句后面一出现别的字就能取到
        let mut m = MarkdownStream::default();
        let mut s = Splitter::new(4, 80);
        for d in ["好的，", "我来", "说一下。", "今天"] {
            s.push(&m.push(d));
        }
        assert_eq!(s.take_ready(), ["好的，我来说一下。"]);
        // 第一句一说完就能取到，不用等后面
        let mut s = Splitter::new(4, 80);
        s.push("今天天气真好。");
        assert!(s.take_ready().is_empty()); // 后面可能还跟着引号
        s.push("我");
        assert_eq!(s.take_ready(), ["今天天气真好。"]);
    }

    #[test]
    fn markdown_stream_matches_plain_text() {
        let md = "# 标题\n**好的**，看 [文档](https://x.y/z)。还有呢\n```rust\nfn main() {}\n```\n- 第一条。\n> 引用";
        let mut m = MarkdownStream::default();
        let mut got = String::new();
        for c in md.chars() {
            got.push_str(&m.push(&c.to_string()));
        }
        got.push_str(&m.finish());
        assert_eq!(got.split_whitespace().collect::<String>(), plain_text(md).split_whitespace().collect::<String>());
        // 没写完的一行：说完的句子先放出来（后面补空格表示这句完了），没写完的链接不放
        let mut m = MarkdownStream::default();
        assert_eq!(m.push("**好的**。"), ""); // 后面可能还有引号
        assert_eq!(m.push("看 [文"), "好的。 ");
        assert_eq!(m.push("档](u)。」再"), "看 文档。」 ");
        assert_eq!(m.finish(), "再");
        // 代码块开头的 ` 要等整行
        let mut m = MarkdownStream::default();
        assert_eq!(m.push("``"), "");
        assert_eq!(m.push("`\nlet a = 1;\n```\n"), "（代码略）\n\n\n");
    }

    #[test]
    fn pauses_longer_after_a_full_stop_than_a_comma() {
        assert_eq!(pause_after("今天天气真好。"), 0.4);
        assert_eq!(pause_after("「对呀！」"), 0.4);
        assert_eq!(pause_after("Nice."), 0.4);
        assert_eq!(pause_after("先这样；"), 0.3);
        assert_eq!(pause_after("一二三四五，"), 0.2);
        assert_eq!(pause_after("没有标点"), 0.15);
    }

    #[test]
    fn persona_voice_overrides_only_what_it_sets() {
        use crate::config::PersonaVoice;
        let global = TtsParams {
            local_lora: Some("roselia".into()),
            local_speaker: Some("yukina".into()),
            speak_language: Some("ja".into()),
            voice: Some("alloy".into()),
            ..Default::default()
        };
        assert_eq!(global.for_persona(&PersonaVoice::default()).local_speaker.as_deref(), Some("yukina"));
        let t = global.for_persona(&PersonaVoice { local_lora: Some("roselia".into()), local_speaker: Some("sayo".into()), voice: Some("nova".into()), ..Default::default() });
        assert_eq!((t.local_speaker.as_deref(), t.voice.as_deref(), t.speak_language.as_deref()), (Some("sayo"), Some("nova"), Some("ja")));
        // 人格用参考音频时不再用全局的角色声音；朗读语言填空表示不翻译
        let t = global.for_persona(&PersonaVoice { local_ref_audio: Some("D:/a.wav".into()), local_ref_lang: Some("ja".into()), speak_language: Some(String::new()), ..Default::default() });
        assert_eq!((t.local_lora, t.local_ref_audio.as_deref(), t.local_ref_lang.as_str(), t.speak_language), (None, Some("D:/a.wav"), "ja", None));
    }

    #[test]
    fn excerpt_reads_only_the_beginning() {
        assert_eq!(excerpt("早上好！今天天气不错。要不要出去走走？", 12), "早上好！今天天气不错。");
        assert_eq!(excerpt("短句。", 80), "短句。");
        assert_eq!(excerpt("没有标点的一整段很长很长的话", 5), "没有标点的");
        assert_eq!(excerpt("第一句特别特别长超过上限了。第二句。", 5), "第一句特别");
        assert_eq!(excerpt("好的。剩下的没有句号", 80), "好的。剩下的没有句号");
        assert_eq!(excerpt("Hello there. How are you?", 14), "Hello there.");
    }

    fn wav(format: u16, channels: u16, rate: u32, bits: u16, data: &[u8], data_len: u32) -> Vec<u8> {
        let mut v = b"RIFF\0\0\0\0WAVE".to_vec();
        v.extend(b"fmt ");
        v.extend(16u32.to_le_bytes());
        v.extend(format.to_le_bytes());
        v.extend(channels.to_le_bytes());
        v.extend(rate.to_le_bytes());
        v.extend((rate * channels as u32 * bits as u32 / 8).to_le_bytes());
        v.extend((channels * bits / 8).to_le_bytes());
        v.extend(bits.to_le_bytes());
        v.extend(b"LIST");
        v.extend(3u32.to_le_bytes());
        v.extend([1, 2, 3, 0]); // 奇数长度的块，后面补一个字节
        v.extend(b"data");
        v.extend(data_len.to_le_bytes());
        v.extend(data);
        v
    }

    #[test]
    fn decodes_wav_variants() {
        // 16 位单声道
        let pcm: Vec<u8> = [0i16, 16384, -32768].iter().flat_map(|s| s.to_le_bytes()).collect();
        let (s, r) = decode_wav(&wav(1, 1, 24000, 16, &pcm, pcm.len() as u32)).unwrap();
        assert_eq!((s, r), (vec![0.0, 0.5, -1.0], 24000));
        // 立体声混成单声道
        let st: Vec<u8> = [16384i16, 0, -16384, -16384].iter().flat_map(|s| s.to_le_bytes()).collect();
        assert_eq!(decode_wav(&wav(1, 2, 48000, 16, &st, st.len() as u32)).unwrap().0, vec![0.25, -0.5]);
        // 32 位浮点；流式服务的长度写成 0xFFFFFFFF
        let f: Vec<u8> = [0.25f32, -0.75].iter().flat_map(|s| s.to_le_bytes()).collect();
        assert_eq!(decode_wav(&wav(3, 1, 32000, 32, &f, u32::MAX)).unwrap().0, vec![0.25, -0.75]);
        // 不是 wav、不支持的格式
        assert!(decode_wav(b"ID3\x04mp3 data here").unwrap_err().contains("不是 wav"));
        assert!(decode_wav(&wav(1, 1, 8000, 8, &[1, 2], 2)).unwrap_err().contains("不支持"));
    }

    #[test]
    fn resamples_linearly() {
        assert_eq!(resample(&[0.0, 1.0], 1, 1), vec![0.0, 1.0]);
        let up = resample(&[0.0, 1.0, 0.0, -1.0], 1, 2);
        assert_eq!(up, vec![0.0, 0.5, 1.0, 0.5, 0.0, -0.5, -1.0, -1.0]);
        assert_eq!(resample(&[0.0, 1.0, 2.0, 3.0], 2, 1), vec![0.0, 2.0]);
    }
}
