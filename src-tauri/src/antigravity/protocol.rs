//! ACP v1 (newline delimited JSON-RPC). A client owns one turn and one session at a time.
use super::runtime::{self, VerifiedCli};
use serde_json::{json, Value};
use std::{os::windows::io::OwnedHandle, path::PathBuf, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader, Lines},
    process::{Child, ChildStdout},
    time::timeout,
};

pub struct Client {
    child: Child,
    _job: OwnedHandle,
    reader: Lines<BufReader<ChildStdout>>,
    root: PathBuf,
    sequence: u64,
    session: Option<String>,
    pub images: bool,
    _cli: VerifiedCli,
}

fn rpc_error(error: &Value) -> String {
    match error["code"].as_i64() {
        Some(-32000) => "请先使用官方 agy login 登录；Perch 不接收凭据".into(),
        Some(-32002) => "专属会话不存在，请清空该人格对话后重试".into(),
        code => format!(
            "Antigravity 请求失败（{}），请检查账号额度和模型状态",
            code.unwrap_or_default()
        ),
    }
}

fn delta<'a>(event: &'a Value, session: &str) -> Option<&'a str> {
    let params = &event["params"];
    let update = &params["update"];
    if event["method"] == "session/update"
        && params["sessionId"] == session
        && update["sessionUpdate"] == "agent_message_chunk"
        && update["content"]["type"] == "text"
    {
        update["content"]["text"].as_str()
    } else {
        None
    }
}

fn check_capabilities(init: &Value) -> Result<bool, String> {
    let caps = &init["agentCapabilities"];
    if init["protocolVersion"] != 1
        || init["agentInfo"]["name"] != "Antigravity ACP Server"
        || caps.pointer("/_meta/antigravity/systemPrompt/append") != Some(&Value::Bool(true))
        || !caps["sessionCapabilities"]["resume"].is_object()
        || !caps["sessionCapabilities"]["close"].is_object()
    {
        return Err("当前 CLI 不支持 Perch 所需的 ACP 会话或人格设置，已停止连接".into());
    }
    Ok(caps["promptCapabilities"]["image"] == true)
}

impl Client {
    pub async fn start(cli: VerifiedCli) -> Result<Self, String> {
        let root = runtime::root()?;
        let (mut child, job) = runtime::launch(&cli, &root)?;
        let reader = BufReader::new(child.stdout.take().ok_or("CLI 输出不可用")?).lines();
        let mut client = Self {
            child,
            _job: job,
            reader,
            root,
            sequence: 0,
            session: None,
            images: false,
            _cli: cli,
        };
        let init = client
            .call(
                "initialize",
                json!({"protocolVersion":1,"clientCapabilities":{},
            "clientInfo":{"name":"perch","version":env!("CARGO_PKG_VERSION")}}),
            )
            .await?;
        client.images = check_capabilities(&init)?;
        Ok(client)
    }

    async fn send(&mut self, msg: Value) -> Result<(), String> {
        let mut line = serde_json::to_vec(&msg).map_err(|e| e.to_string())?;
        line.push(b'\n');
        self.child
            .stdin
            .as_mut()
            .ok_or("CLI 已退出")?
            .write_all(&line)
            .await
            .map_err(|_| "写入 CLI 失败".into())
    }

    async fn request(
        &mut self,
        method: &str,
        params: Value,
        mut on_text: impl FnMut(&str),
    ) -> Result<Value, String> {
        self.sequence += 1;
        self.send(json!({"jsonrpc":"2.0","id":self.sequence,"method":method,"params":params}))
            .await?;
        loop {
            let line = self
                .reader
                .next_line()
                .await
                .map_err(|_| "读取 ACP 失败")?
                .ok_or("CLI 意外退出")?;
            let ev: Value = serde_json::from_str(&line).map_err(|_| "无效的 ACP 消息")?;
            if let Some(op) = ev["method"].as_str() {
                if let Some(id) = ev.get("id") {
                    // Do not delegate terminal, filesystem, permission, or interactive access.
                    let reply = if op == "session/request_permission" {
                        json!({"jsonrpc":"2.0","id":id,"result":{"outcome":{"outcome":"cancelled"}}})
                    } else {
                        json!({"jsonrpc":"2.0","id":id,"error":{"code":-32601,"message":"unsupported"}})
                    };
                    self.send(reply).await?;
                } else if let Some(text) = self.session.as_deref().and_then(|id| delta(&ev, id)) {
                    on_text(text);
                }
                continue;
            }
            if ev["id"] != self.sequence {
                continue;
            }
            if let Some(err) = ev.get("error") {
                return Err(rpc_error(err));
            }
            return ev
                .get("result")
                .cloned()
                .ok_or_else(|| "ACP 缺少结果".into());
        }
    }

    async fn call(&mut self, method: &str, params: Value) -> Result<Value, String> {
        timeout(
            Duration::from_secs(35),
            self.request(method, params, |_| {}),
        )
        .await
        .map_err(|_| format!("{method} 超时"))?
    }

    pub async fn open(
        &mut self,
        previous: Option<&str>,
        instructions: &str,
    ) -> Result<(String, Value), String> {
        let mut params = json!({"cwd":self.root.join("workspace"),"mcpServers":[],
            "_meta":{"antigravity":{"systemPrompt":{"append":instructions}}}});
        let response = if let Some(id) = previous {
            runtime::verify_session(&self.root, id)?;
            params["sessionId"] = json!(id);
            self.call("session/resume", params).await?
        } else {
            self.call("session/new", params).await?
        };
        let id = response["sessionId"]
            .as_str()
            .or(previous)
            .ok_or("缺少会话编号")?;
        if previous.is_some_and(|old| old != id) {
            return Err("恢复的会话编号与该人格不符，已停止连接".into());
        }
        runtime::verify_session(&self.root, id)?;
        self.session = Some(id.to_owned());
        Ok((id.to_owned(), response["configOptions"].clone()))
    }

    pub async fn configure(
        &mut self,
        mut options: Value,
        key: &str,
        value: &str,
    ) -> Result<Value, String> {
        if value.is_empty() {
            return Ok(options);
        }
        let option = find(&options, key).ok_or_else(|| format!("CLI 不支持 {key}"))?;
        if option["currentValue"] == value {
            return Ok(options);
        }
        if !option["options"]
            .as_array()
            .is_some_and(|list| list.iter().any(|o| o["value"] == value))
        {
            return Err(format!("该账号或模型不支持 {value}，请刷新模型"));
        }
        let result = self
            .call(
                "session/set_config_option",
                json!({"sessionId":self.session,"configId":key,"value":value}),
            )
            .await?;
        options = result["configOptions"].clone();
        if !find(&options, key).is_some_and(|o| o["currentValue"] == value) {
            return Err(format!("{key} 设置未生效"));
        }
        Ok(options)
    }

    pub async fn prompt(&mut self, blocks: Value, on_text: impl FnMut(&str)) -> Result<(), String> {
        let id = self.session.as_deref().ok_or("专属会话尚未建立")?;
        runtime::verify_session(&self.root, id)?;
        let result = self
            .request(
                "session/prompt",
                json!({"sessionId":self.session,"prompt":blocks}),
                on_text,
            )
            .await?;
        match result["stopReason"].as_str() {
            Some("end_turn") => Ok(()),
            Some("cancelled") => Err("已停止".into()),
            _ => Err("Antigravity 未正常完成回复".into()),
        }
    }

    pub async fn finish(mut self, cancel: bool) {
        let close = async {
            if let Some(id) = self.session.take() {
                if cancel {
                    let _ = self.send(cancel_message(&id)).await;
                }
                let _ = self.call("session/close", json!({"sessionId": id})).await;
            }
            self.child.stdin.take();
            let _ = self.child.wait().await;
        };
        let _ = timeout(Duration::from_secs(3), close).await;
    }
}

fn cancel_message(id: &str) -> Value {
    json!({"jsonrpc": "2.0", "method": "session/cancel", "params": {"sessionId": id}})
}

pub fn find<'a>(options: &'a Value, key: &str) -> Option<&'a Value> {
    options.as_array()?.iter().find(|o| o["id"] == key)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn handshake_checks_features_independently_of_cli_releases() {
        let mut init = json!({
            "protocolVersion": 1,
            "agentInfo": {"name": "Antigravity ACP Server", "version": "future"},
            "agentCapabilities": {
                "sessionCapabilities": {"resume": {}, "close": {}},
                "_meta": {"antigravity": {"systemPrompt": {"append": true}}},
                "promptCapabilities": {"image": true}
            }
        });
        assert_eq!(check_capabilities(&init), Ok(true));
        init["agentInfo"]["version"] = Value::Null;
        init["agentCapabilities"]["promptCapabilities"]["image"] = json!(false);
        assert_eq!(check_capabilities(&init), Ok(false));
        for field in [
            "/agentInfo/name",
            "/protocolVersion",
            "/agentCapabilities/sessionCapabilities/resume",
            "/agentCapabilities/sessionCapabilities/close",
            "/agentCapabilities/_meta/antigravity/systemPrompt/append",
        ] {
            let mut unsupported = init.clone();
            *unsupported.pointer_mut(field).unwrap() = Value::Null;
            assert!(check_capabilities(&unsupported).is_err(), "{field}");
        }
    }

    #[test]
    fn cancel_is_a_notification_for_one_session() {
        let notification = cancel_message("a");
        assert!(notification.get("id").is_none());
        assert_eq!(notification["method"], "session/cancel");
        assert_eq!(notification["params"]["sessionId"], "a");
    }

    #[test]
    fn only_the_active_agents_text_is_shown() {
        let mut ev = json!({"method":"session/update","params":{"sessionId":"a","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"测试"}}}});
        assert_eq!(delta(&ev, "a"), Some("测试"));
        assert_eq!(delta(&ev, "b"), None);
        for kind in [
            "agent_thought_chunk",
            "tool_call",
            "user_message_chunk",
            "plan",
        ] {
            ev["params"]["update"]["sessionUpdate"] = json!(kind);
            assert_eq!(delta(&ev, "a"), None);
        }
    }
}
