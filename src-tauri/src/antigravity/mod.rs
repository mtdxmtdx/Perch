//! Antigravity is an interactive chat client, never an HTTP endpoint or auxiliary model.
mod protocol;
mod runtime;
mod signature;
use crate::{
    config::{Persona, Provider},
    files, llm,
    store::{AttachmentMeta, Store},
    AppState,
};
use protocol::{find, Client};
use runtime::VerifiedCli;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    fs,
    sync::atomic::{AtomicBool, Ordering},
    time::Duration,
};
use tokio::sync::{Mutex, MutexGuard};

static ACTIVE: Mutex<()> = Mutex::const_new(());
pub fn lock() -> Result<MutexGuard<'static, ()>, String> {
    ACTIVE
        .try_lock()
        .map_err(|_| "Antigravity 正在工作，请稍后再试".into())
}

#[derive(Serialize)]
pub struct Status {
    path: String,
    verified: bool,
    message: String,
}

#[tauri::command]
pub async fn antigravity_status(provider: Provider) -> Result<Status, String> {
    let path = runtime::executable(&provider)?.display().to_string();
    let verified = VerifiedCli::verify(&provider).await;
    Ok(Status {
        path,
        verified: verified.is_ok(),
        message: match verified {
            Ok(_) => "Google 数字签名有效".into(),
            Err(e) => e,
        },
    })
}

#[derive(Serialize, Deserialize)]
pub struct Choice {
    value: String,
    name: String,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Models {
    models: Vec<Choice>,
    efforts: Vec<Choice>,
    model: String,
    effort: String,
}

fn choices(options: &Value, key: &str) -> Result<(String, Vec<Choice>), String> {
    let opt = find(options, key).ok_or_else(|| format!("缺少 {key} 选项"))?;
    let selected = opt["currentValue"].as_str().ok_or("缺少当前值")?.to_owned();
    let entries =
        serde_json::from_value(opt["options"].clone()).map_err(|_| "读取 CLI 选项失败")?;
    Ok((selected, entries))
}

async fn discover(provider: &Provider, test: bool) -> Result<Models, String> {
    let _guard = lock()?;
    let mut cli = Client::start(VerifiedCli::verify(provider).await?).await?;
    let result = async {
        let (_, mut options) = cli
            .open(None, "你正在为 Perch 检查对话连接。不要调用任何工具。")
            .await?;
        let (_, models) = choices(&options, "model")?;
        if test || models.iter().any(|m| m.value == provider.model) {
            options = cli.configure(options, "model", &provider.model).await?;
        }
        if test {
            if provider.model.is_empty() {
                return Err("请先选择模型".into());
            }
            options = cli
                .configure(options, "thought_level", &provider.reasoning_effort)
                .await?;
        }
        let (model, models) = choices(&options, "model")?;
        if model.trim().is_empty() || !models.iter().any(|choice| choice.value == model) {
            return Err("当前账号没有可选的默认模型，请检查 agy 登录状态和模型权限".into());
        }
        let (effort, efforts) = if find(&options, "thought_level").is_some() {
            choices(&options, "thought_level")?
        } else {
            Default::default()
        };
        Ok(Models {
            models,
            efforts,
            model,
            effort,
        })
    }
    .await;
    cli.finish(false).await;
    result
}

#[tauri::command]
pub async fn antigravity_models(provider: Provider) -> Result<Models, String> {
    discover(&provider, false).await
}

/// 初次连接直接采用 CLI 的选项，不发聊天消息或额外创建测试会话。
pub async fn connect_default(provider: &mut Provider) -> Result<(), String> {
    let defaults = discover(provider, false).await?;
    provider.model = defaults.model;
    provider.reasoning_effort = defaults.effort;
    provider.supports_tools = false;
    Ok(())
}

pub async fn test_connection(provider: Provider) -> Result<String, String> {
    let selected = discover(&provider, true).await?;
    Ok(format!(
        "已建立独立会话，模型 {}（未发送聊天消息）",
        selected.model
    ))
}

#[tauri::command]
pub async fn antigravity_clear(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, AppState>,
) -> Result<(), String> {
    if window.label() != crate::windows::SETTINGS {
        return Err("请从设置窗口操作".into());
    }
    let _guard = lock()?;
    let root = runtime::root()?;
    runtime::validate_root(&root)?;
    if root.exists() {
        let path = root.canonicalize().map_err(|e| e.to_string())?;
        let base = dirs::data_local_dir()
            .ok_or("应用目录不存在")?
            .canonicalize()
            .map_err(|e| e.to_string())?;
        if path != base.join("Perch/Antigravity") {
            return Err("专属目录异常".into());
        }
        fs::remove_dir_all(path).map_err(|e| format!("清除专属数据失败：{e}"))?;
    }
    state.store.clear_acp_sessions().map_err(|e| e.to_string())
}

fn instructions(persona: &Persona) -> String {
    let mut text = format!(
        "你正在 Perch 中与用户对话。你的名字是{}。仅回复对话，不执行命令、不读写文件、不使用工具。\n{}",
        persona.name, persona.system_prompt
    );
    for pair in &persona.begin_dialogs {
        text.push_str(&format!(
            "\n示例用户：{}\n示例回复：{}",
            pair.user, pair.assistant
        ));
    }
    text
}

fn blocks(text: &str, attachments: &[AttachmentMeta], images: bool) -> Result<Value, String> {
    let mut blocks = Vec::new();
    if !text.trim().is_empty() {
        blocks.push(json!({"type":"text","text":text}));
    }
    for image in attachments.iter().filter(|a| a.kind == "image") {
        if !images {
            return Err("此版本的 Antigravity 不支持图片".into());
        }
        let url = files::image_data_url(image.file.as_deref().ok_or("图片丢失")?)?;
        let (mime, data) = url
            .strip_prefix("data:")
            .and_then(|url| url.split_once(";base64,"))
            .ok_or("图片格式错误")?;
        blocks.push(json!({"type":"image","mimeType":mime,"data":data}));
    }
    if blocks.is_empty() {
        return Err("没有可发送的内容".into());
    }
    Ok(Value::Array(blocks))
}

pub struct PreparedChat<'a> {
    _guard: MutexGuard<'static, ()>,
    provider: &'a Provider,
    cli: VerifiedCli,
}

/// Check the selected CLI before Perch saves the input or copies attachments.
pub async fn prepare_chat(provider: &Provider) -> Result<PreparedChat<'_>, String> {
    if !provider.is_acp() || provider.model.trim().is_empty() {
        return Err("请先选择 Antigravity 模型".into());
    }
    Ok(PreparedChat {
        _guard: lock()?,
        provider,
        cli: VerifiedCli::verify(provider).await?,
    })
}

/// The CLI owns its session history. Only send the current user message, never replay Perch history.
pub async fn chat(
    prepared: PreparedChat<'_>,
    store: &Store,
    persona: &Persona,
    text: &str,
    attachments: &[AttachmentMeta],
    cancel: &AtomicBool,
    mut on_text: impl FnMut(&str),
) -> Result<String, String> {
    let provider = prepared.provider;
    let mut client = tokio::select! {
        biased;
        _ = llm::wait_cancel(cancel) => return Err("已停止".into()),
        client = Client::start(prepared.cli) => client?,
    };
    let mut reply = String::new();
    let key = format!("acp:{}", persona.id);
    let previous = store.get_state(&key);
    let turn = async {
        let prompt = blocks(text, attachments, client.images)?;
        let (id, options) = client
            .open(previous.as_deref(), &instructions(persona))
            .await?;
        let options = client.configure(options, "model", &provider.model).await?;
        client
            .configure(options, "thought_level", &provider.reasoning_effort)
            .await?;
        if previous.is_none() {
            store.set_state(&key, &id);
            if store.get_state(&key) != Some(id) {
                return Err("保存会话失败".into());
            }
        }
        client
            .prompt(prompt, |delta| {
                reply.push_str(delta);
                on_text(delta);
            })
            .await
    };
    let result = tokio::select! {
        biased;
        _ = llm::wait_cancel(cancel) => Err("已停止".to_string()),
        _ = tokio::time::sleep(Duration::from_secs(180)) => Err("Antigravity 回复超时".to_string()),
        result = turn => result,
    };
    client.finish(result.is_err()).await;
    if cancel.load(Ordering::Relaxed) && !reply.is_empty() {
        return Ok(reply);
    }
    result?;
    if reply.trim().is_empty() {
        return Err("Antigravity 未返回正文".into());
    }
    Ok(reply)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{Config, ProviderKind};
    #[test]
    fn background_never_uses_acp() {
        let mut cfg = Config::default();
        let mut persona = cfg.active_persona();
        let http: Provider = serde_json::from_str(r#"{"id":"web","model":"old"}"#).unwrap();
        assert!(!http.is_acp());
        cfg.providers = vec![
            http,
            Provider {
                id: "acp".into(),
                kind: ProviderKind::Antigravity,
                ..Default::default()
            },
        ];
        cfg.roles.chat = Some("web".into());
        assert_eq!(cfg.aux_provider(&persona).unwrap().id, "web");
        persona.provider = Some("acp".into());
        assert!(cfg.chat_provider(&persona).unwrap().is_acp());
        assert!(cfg.provider(Some("acp")).is_none());
        assert!(cfg.aux_provider(&persona).is_none());
        cfg.roles.aux = Some("web".into());
        assert_eq!(cfg.aux_provider(&persona).unwrap().id, "web");
        cfg.roles.aux = Some("acp".into());
        assert!(cfg.aux_provider(&persona).is_none());
    }
    #[test]
    fn clearing_one_persona_breaks_only_its_binding() {
        let db = Store::open(std::path::Path::new(":memory:")).unwrap();
        db.set_state("acp:a", "one");
        db.set_state("acp:b", "two");
        db.set_state("keep", "three");
        db.clear_persona("a").unwrap();
        assert!(db.get_state("acp:a").is_none());
        assert_eq!(db.get_state("acp:b").as_deref(), Some("two"));
        db.clear_acp_sessions().unwrap();
        assert!(db.get_state("acp:b").is_none());
        assert_eq!(db.get_state("keep").as_deref(), Some("three"));
    }
    #[tokio::test]
    async fn invalid_cli_blocks_status_discovery_and_chat() {
        let p = Provider {
            kind: crate::config::ProviderKind::Antigravity,
            model: "selected".into(),
            cli_path: std::env::temp_dir()
                .join(uuid::Uuid::new_v4().to_string())
                .join("agy.exe")
                .display()
                .to_string(),
            ..Default::default()
        };
        assert!(!antigravity_status(p.clone()).await.unwrap().verified);
        assert!(antigravity_models(p.clone()).await.is_err());
        assert!(test_connection(p.clone()).await.is_err());
        assert!(prepare_chat(&p).await.is_err());
    }

    async fn test_client() -> Client {
        let cli = VerifiedCli::verify(&Provider::default()).await.unwrap();
        Client::start(cli).await.unwrap()
    }
    #[tokio::test]
    #[ignore = "manual isolation check with the official local CLI; no prompt"]
    async fn isolated_handshake() {
        let _guard = lock().unwrap();
        let mut cli = test_client().await;
        let (id, options) = cli.open(None, "Perch 环境隔离测试").await.unwrap();
        let (_, models) = choices(&options, "model").unwrap();
        assert!(!models.is_empty());
        let selected = cli
            .configure(options, "thought_level", "low")
            .await
            .unwrap();
        assert_eq!(choices(&selected, "thought_level").unwrap().0, "low");
        cli.finish(false).await;
        let mut cli = test_client().await;
        let (restored, _) = cli.open(Some(&id), "Perch 环境隔离测试").await.unwrap();
        assert_eq!(restored, id);
        cli.finish(false).await;
    }

    #[test]
    fn only_user_content_is_forwarded() {
        assert_eq!(
            blocks("你好", &[], false).unwrap(),
            json!([{"type":"text","text":"你好"}])
        );
        assert!(blocks("", &[], true).is_err());
        let persona = Persona {
            name: "测试人格".into(),
            system_prompt: "用中文回答".into(),
            ..Default::default()
        };
        assert!(instructions(&persona).contains("测试人格"));
        assert!(instructions(&persona).contains("用中文回答"));
    }

    #[tokio::test]
    #[ignore = "manual: sends a synthetic red image through the isolated official CLI"]
    async fn isolated_image_turn() {
        let _guard = lock().unwrap();
        let mut cli = test_client().await;
        assert!(cli.images);
        let marker = format!("PERCH{}", &uuid::Uuid::new_v4().simple().to_string()[..10]);
        let system=format!("For this image test reply only with {marker} followed by a space and the uppercase English color name. No tools.");
        let (_, options) = cli.open(None, &system).await.unwrap();
        cli.configure(options, "thought_level", "low")
            .await
            .unwrap();
        let image="iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAcElEQVR4nO3PAQkAAAyEwO9feoshgnABdLep8QUNyPEFDcjxBQ3I8QUNyPEFDcjxBQ3I8QUNyPEFDcjxBQ3I8QUNyPEFDcjxBQ3I8QUNyPEFDcjxBQ3I8QUNyPEFDcjxBQ3I8QUNyPEFDcjxBQ3M7QGp3PDiCKMcygAAAABJRU5ErkJggg==";
        let mut answer = String::new();
        let request = json!([
            {"type":"text","text":"What color is this square?"},
            {"type":"image","mimeType":"image/png","data":image}
        ]);
        tokio::time::timeout(
            Duration::from_secs(90),
            cli.prompt(request, |part| answer.push_str(part)),
        )
        .await
        .unwrap()
        .unwrap();
        cli.finish(false).await;
        assert_eq!(answer.trim(), format!("{marker} RED"));
    }
}
