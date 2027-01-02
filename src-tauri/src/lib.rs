pub mod agents;
mod antigravity;
mod awareness;
mod autostart;
mod chat;
mod clock;
mod commands;
mod config;
mod drafts;
mod files;
mod imagegen;
mod llm;
mod memory;
mod onboarding;
mod pet;
mod proactive;
mod relation;
mod plugins;
mod skin;
mod speak;
mod store;
mod tools;
mod tray;
mod logfile;
mod tts;
mod update;
mod voice;
mod windows;

use pet::hittest::Masks;
use pet::{Metrics, Shared, SharedState};
use serde::Deserialize;
use std::sync::{Arc, Mutex};
use tauri::ipc::Response;
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow, WindowEvent};

pub struct AppState {
    pub shared: SharedState,
    pub config: Mutex<config::Config>,
    pub store: store::Store,
    pub chat: chat::ChatRuntime,
    pub drafts: drafts::Drafts,
    pub voice: voice::VoiceRuntime,
    pub agents: agents::AgentRuntime,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SkinMetrics {
    cell_w: f64,
    cell_h: f64,
    /// 预先算好的每帧掩码（精灵图集用）；运行时才知道画面的渲染器不传，改用 set_live_mask
    #[serde(default)]
    mask_w: usize,
    #[serde(default)]
    mask_h: usize,
    #[serde(default)]
    masks: Vec<Vec<u8>>,
    foot_ratio: f64,
    center_ratio: f64,
    top_ratio: f64,
    /// 皮肤定义了"坐"的动画
    #[serde(default)]
    can_sit: bool,
}

fn current_skin(state: &AppState, preview: Option<String>) -> Result<Option<skin::SkinEntry>, String> {
    // 预览只允许读取程序已经发现的皮肤，不改当前皮肤，也不加载第三方插件。
    if let Some(id) = preview {
        let entry = skin::list().into_iter().find(|entry| entry.id == id).ok_or("找不到这套皮肤")?;
        return Ok(Some(entry));
    }
    let cfg = state.config.lock().unwrap();
    Ok(skin::resolve(cfg.skin.as_deref()))
}

/// 当前皮肤的 pet.json 等信息；没有任何皮肤时返回 null，前端改用占位形象
#[tauri::command]
fn skin_info(state: State<AppState>, preview: Option<String>) -> Result<Option<skin::SkinInfo>, String> {
    current_skin(&state, preview)?.map(|e| skin::load_info(&e)).transpose()
}

/// 读当前皮肤目录里的文件，交给前端的渲染器解析
#[tauri::command]
fn skin_file(state: State<AppState>, path: String, preview: Option<String>) -> Result<Response, String> {
    let entry = current_skin(&state, preview)?.ok_or("没有可用的皮肤")?;
    skin::file_bytes(&entry, &path).map(Response::new)
}

#[tauri::command]
fn set_skin_metrics(app: AppHandle, state: State<AppState>, metrics: SkinMetrics) {
    {
        let mut s = state.shared.lock().unwrap();
        s.metrics = Metrics {
            cell_w: metrics.cell_w,
            cell_h: metrics.cell_h,
            foot_ratio: metrics.foot_ratio.clamp(0.1, 1.0),
            center_ratio: metrics.center_ratio.clamp(0.0, 1.0),
            top_ratio: metrics.top_ratio.clamp(0.0, 0.9),
        };
        s.masks = Masks { w: metrics.mask_w, h: metrics.mask_h, frames: metrics.masks };
        s.can_sit = metrics.can_sit;
        s.frame = 0;
        s.ready = true;
        s.bubble_moved = true;
    }
    tray::apply_size(&app);
}

#[tauri::command]
fn set_frame(state: State<AppState>, index: usize) {
    state.shared.lock().unwrap().frame = index;
}

/// 提供某个渲染器的插件代码（皮肤用到非内置渲染器时前端来要）
#[tauri::command]
fn renderer_plugin(kind: String) -> Result<Option<plugins::PluginCode>, String> {
    plugins::renderer_plugin(&plugins::plugins_dir(), &kind)
}

/// 运行时掩码：渲染器按当前画面算出来的（骨骼动画这类没法预先算每一帧的），替换掉原来的掩码
#[tauri::command]
fn set_live_mask(state: State<AppState>, w: usize, h: usize, bits: Vec<u8>) -> Result<(), String> {
    let masks = Masks::live(w, h, bits)?;
    let mut s = state.shared.lock().unwrap();
    s.masks = masks;
    s.frame = 0;
    Ok(())
}

#[tauri::command]
fn pointer_down(state: State<AppState>) {
    state.shared.lock().unwrap().pointer_pressed = true;
}

#[tauri::command]
fn show_menu(app: AppHandle, window: WebviewWindow) -> Result<(), String> {
    let menu = tray::build_menu(&app).map_err(|e| e.to_string())?;
    window.popup_menu(&menu).map_err(|e| e.to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // 改名前（table pet）的数据目录和 API Key 搬到新名字下
    config::migrate_legacy_dir();
    let cfg = config::load();
    clock::set(cfg.timezone.as_deref());
    logfile::init();
    config::migrate_legacy_keys(&cfg.providers.iter().filter(|p| !p.is_acp()).map(|p| p.id.clone()).collect::<Vec<_>>());
    let shared: SharedState = Arc::new(Mutex::new(Shared {
        work_mode: cfg.work_mode,
        hide_on_fullscreen: cfg.hide_on_fullscreen,
        screen_scope: cfg.pet_screen.clone(),
        fs_switch: cfg.fullscreen_switch,
        ..Default::default()
    }));
    let store = store::Store::open(&config::data_dir().join("data.db")).expect("打开数据库失败");
    let shared_for_setup = shared.clone();

    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            // 再次启动时把已有的桌宠叫出来
            app.state::<AppState>().shared.lock().unwrap().user_hidden = false;
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, _shortcut, event| {
                    // 按住说话：按下开始录音，松开识别
                    match event.state() {
                        tauri_plugin_global_shortcut::ShortcutState::Pressed => {
                            if let Err(e) = voice::start(app) {
                                voice::report_error(app, e);
                            }
                        }
                        tauri_plugin_global_shortcut::ShortcutState::Released => {
                            let app = app.clone();
                            tauri::async_runtime::spawn(async move {
                                let _ = voice::stop(&app, None).await;
                            });
                        }
                    }
                })
                .build(),
        )
        .manage(AppState {
            shared,
            config: Mutex::new(cfg),
            store,
            chat: chat::ChatRuntime::default(),
            drafts: drafts::Drafts::default(),
            voice: voice::VoiceRuntime::default(),
            agents: agents::AgentRuntime::default(),
        })
        .invoke_handler(tauri::generate_handler![
            skin_info,
            skin_file,
            set_skin_metrics,
            set_frame,
            set_live_mask,
            renderer_plugin,
            pointer_down,
            show_menu,
            tray::desktop_get,
            tray::desktop_action,
            commands::conversation_profile,
            commands::theme_get,
            commands::settings_model,
            commands::hotkey_retry,
            commands::settings_get,
            commands::settings_save,
            commands::provider_set_key,
            commands::provider_test,
            antigravity::antigravity_status,
            antigravity::antigravity_models,
            antigravity::antigravity_clear,
            commands::persona_activate,
            drafts::draft_get,
            drafts::draft_put,
            drafts::draft_image,
            chat::chat_restore,
            chat::pending_approvals,
            chat::approval_diff,
            windows::conversation_switch,
            commands::chat_history,
            commands::chat_send,
            commands::chat_cancel,
            commands::tool_approve,
            commands::chat_clear,
            commands::attachment_image,
            commands::memory_list,
            commands::memory_save,
            commands::memory_delete,
            commands::relation_get,
            commands::skin_import,
            commands::tts_test,
            commands::tts_local_voices,
            commands::update_check,
            commands::update_start,
            commands::update_status,
            commands::model_setup_pending,
            commands::model_setup_dismiss,
            commands::model_setup_save,
            commands::open_link,
            commands::relation_set,
            commands::bubble_open,
            commands::bubble_close,
            commands::bubble_resize,
            commands::status_resize,
            commands::autostart_get,
            commands::autostart_set,
            commands::open_chat,
            commands::open_settings,
            commands::pet_drop_files,
            commands::voice_status,
            commands::voice_download,
            commands::voice_download_cancel,
            commands::voice_start,
            commands::voice_stop,
            commands::voice_cancel,
            commands::agents_overview,
            commands::agents_set,
            commands::agents_offer,
            commands::agents_onboard,
            commands::agents_repair,
        ])
        .on_menu_event(|app, event| tray::handle(app, event.id().as_ref()))
        .on_window_event(|window, event| {
            // 聊天和设置窗口点关闭只是隐藏，下次打开更快，也保留输入状态
            if let WindowEvent::CloseRequested { api, .. } = event {
                if matches!(window.label(), windows::CHAT | windows::SETTINGS) {
                    api.prevent_close();
                    let _ = window.hide();
                    let _ = window.emit_to(window.label(), "surface-visible", false);
                }
            }
        })
        .setup(move |app| {
            tray::create(app.handle())?;
            if let Err(e) = voice::register_hotkey(app.handle()) {
                eprintln!("[voice] {e}");
            }
            pet::controller::spawn(app.handle().clone(), shared_for_setup);
            agents::start(app.handle());
            proactive::start(app.handle());
            onboarding::start(app.handle());
            tts::autostart_service(app.handle());
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("启动 Perch 失败")
        .run(|app, event| {
            if let tauri::RunEvent::Exit = event {
                tts::stop_service();
                // 记下桌宠在哪块屏，下次从这里落下
                let state = app.state::<AppState>();
                let place = state.shared.lock().unwrap().place.clone();
                if let Some((screen, x)) = place {
                    let mut cfg = state.config.lock().unwrap();
                    let p = config::PetPlace { screen, x };
                    if cfg.pet_place.as_ref() != Some(&p) {
                        cfg.pet_place = Some(p);
                        config::save(&cfg);
                    }
                }
            }
        });
}
