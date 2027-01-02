//! 未发送内容只存在当前进程中。图片只在首次粘贴时传入，之后用 key 标识。
use crate::{files::AttachmentIn, AppState};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, Manager, State};

#[derive(Clone, Serialize, Deserialize)]
pub struct Item {
    key: String,
    label: String,
    path: Option<String>,
    #[serde(skip_serializing)]
    image: Option<String>,
}

#[derive(Default, Clone, Serialize, Deserialize)]
pub struct Draft {
    pub version: u64,
    pub text: String,
    items: Vec<Item>,
    #[serde(skip)]
    images: HashMap<String, Arc<String>>,
}

impl Draft {
    pub fn from_text(text: String) -> Self {
        Self {
            text,
            ..Default::default()
        }
    }

    pub fn attachments(&self) -> Vec<AttachmentIn> {
        self.items
            .iter()
            .map(|item| match &item.path {
                Some(path) => AttachmentIn::Path { path: path.clone() },
                None => {
                    let data = self.images[&item.key].as_ref().clone();
                    let mime = data
                        .trim_start_matches("data:")
                        .split(';')
                        .next()
                        .unwrap_or("image/png")
                        .to_string();
                    AttachmentIn::ImageData {
                        name: item.label.clone(),
                        mime,
                        data,
                    }
                }
            })
            .collect()
    }

    fn replace(&mut self, mut next: Draft) -> Result<bool, String> {
        if self.version != next.version {
            return Ok(false);
        }
        let mut keys = HashSet::new();
        for item in &mut next.items {
            if !keys.insert(&item.key) {
                return Err("附件编号重复".into());
            }
            if item.path.is_none() {
                let image = match item.image.take() {
                    Some(data)
                        if data.starts_with("data:image/") && data.len() <= 28 * 1024 * 1024 =>
                    {
                        Arc::new(data)
                    }
                    Some(_) => return Err("粘贴的图片过大或格式错误".into()),
                    None => self
                        .images
                        .get(&item.key)
                        .cloned()
                        .ok_or("图片已失效，请重新粘贴")?,
                };
                next.images.insert(item.key.clone(), image);
            }
        }
        next.version += 1;
        *self = next;
        Ok(true)
    }

    fn clear_sent(&mut self, version: u64) -> bool {
        if self.version != version {
            return false;
        }
        *self = Draft {
            version: version + 1,
            ..Default::default()
        };
        true
    }
}

#[derive(Default)]
pub struct Drafts(Mutex<HashMap<String, Draft>>);

impl Drafts {
    pub fn get(&self, persona: &str) -> Draft {
        self.0
            .lock()
            .unwrap()
            .get(persona)
            .cloned()
            .unwrap_or_default()
    }

    pub fn clear_sent(&self, app: &AppHandle, persona: &str, version: u64) {
        let mut book = self.0.lock().unwrap();
        let draft = book.entry(persona.to_owned()).or_default();
        if draft.clear_sent(version) {
            broadcast(app, persona, draft);
        }
    }

    pub fn append(&self, app: &AppHandle, persona: &str, text: &str, paths: Vec<String>) {
        let mut book = self.0.lock().unwrap();
        let draft = book.entry(persona.to_owned()).or_default();
        draft.text.push_str(text);
        for path in paths {
            let label = path.rsplit(['/', '\\']).next().unwrap_or(&path).to_owned();
            draft.items.push(Item {
                key: uuid::Uuid::new_v4().to_string(),
                label,
                path: Some(path),
                image: None,
            });
        }
        draft.version += 1;
        broadcast(app, persona, draft);
    }

    pub fn restore(
        &self,
        app: &AppHandle,
        persona: &str,
        mut previous: Draft,
    ) -> Result<(), String> {
        let mut book = self.0.lock().unwrap();
        let draft = book.entry(persona.to_owned()).or_default();
        if !draft.text.is_empty() || !draft.items.is_empty() {
            return Err("请先处理当前草稿，恢复不会覆盖新输入".into());
        }
        previous.version = draft.version + 1;
        *draft = previous;
        broadcast(app, persona, draft);
        Ok(())
    }
}

fn broadcast(app: &AppHandle, persona: &str, draft: &Draft) {
    for label in [crate::windows::BUBBLE, crate::windows::CHAT] {
        let _ = app.emit_to(label, "draft-changed", (persona, draft));
    }
}

#[tauri::command]
pub fn draft_get(state: State<AppState>, persona: String) -> Draft {
    state.drafts.get(&persona)
}

#[tauri::command]
pub fn draft_put(app: AppHandle, persona: String, draft: Draft) -> Result<(bool, Draft), String> {
    let state = app.state::<AppState>();
    let mut book = state.drafts.0.lock().unwrap();
    let current = book.entry(persona.clone()).or_default();
    let accepted = current.replace(draft)?;
    if accepted {
        broadcast(&app, &persona, current);
    }
    Ok((accepted, current.clone()))
}

#[tauri::command]
pub fn draft_image(state: State<AppState>, persona: String, key: String) -> Option<String> {
    let book = state.drafts.0.lock().unwrap();
    book.get(&persona)?
        .images
        .get(&key)
        .map(|image| image.as_ref().clone())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stale_writes_and_late_send_do_not_erase_new_input() {
        let mut current = Draft::default();
        assert!(current
            .replace(Draft {
                text: "新输入".into(),
                ..Default::default()
            })
            .unwrap());
        assert!(!current.replace(Draft::default()).unwrap());
        assert!(!current.clear_sent(0));
        assert_eq!(current.text, "新输入");
        assert!(current.clear_sent(1));
        assert_eq!(current.version, 2);
    }

    #[test]
    fn image_reference_survives_edits_but_never_leaves_in_events() {
        let mut current = Draft::default();
        let item = Item {
            key: "one".into(),
            label: "图片".into(),
            path: None,
            image: Some("data:image/png;base64,AA==".into()),
        };
        current
            .replace(Draft {
                items: vec![item],
                ..Default::default()
            })
            .unwrap();
        let json = serde_json::to_string(&current).unwrap();
        assert!(!json.contains("base64"));
        let image = current.images["one"].clone();
        for _ in 0..3 {
            let edited = serde_json::from_value(serde_json::to_value(&current).unwrap()).unwrap();
            assert!(current.replace(edited).unwrap());
            assert!(Arc::ptr_eq(&image, &current.images["one"]));
            assert_eq!(current.attachments().len(), 1);
        }
        current.clear_sent(current.version);
        assert!(current.images.is_empty());
    }
}
