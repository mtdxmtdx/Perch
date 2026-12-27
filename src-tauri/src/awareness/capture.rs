//! 按需截屏：目标窗口追踪、缩放、PNG、WGC 单帧。
//!
//! Windows 下用 MIT 的 `windows-capture`（依赖与本仓库相同的 `windows` 0.61）做 WGC；
//! 门禁与缩放/编码是纯逻辑，可在任意平台单测。选库原因见 PR：比手写 WinRT/D3D11 帧池更稳，依赖仍少。

use crate::awareness::gate::{self, CaptureDeny, WindowId, WindowInfo};
use crate::config::AwarenessParams;
use flate2::write::ZlibEncoder;
use flate2::Compression;
use std::io::Write;
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};

/// 截图范围
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Scope {
    Window,
    Screen,
}

impl Scope {
    pub fn parse(s: Option<&str>) -> Self {
        match s.map(|x| x.trim().to_lowercase()).as_deref() {
            Some("screen") | Some("monitor") | Some("display") => Self::Screen,
            _ => Self::Window,
        }
    }
}

/// 一次成功截图（原图只在内存）
#[derive(Clone, Debug)]
pub struct Shot {
    pub png: Vec<u8>,
    pub thumb_png: Vec<u8>,
    pub process: String,
    pub width: u32,
    pub height: u32,
    /// 缩放后画面的 64×36 HSV 网格（主动看屏变化比对用）
    pub hsv_grid: Vec<f32>,
}

/// 主动模式没有整屏选项。只有手动请求、且焦点在 Perch 上时才用最近窗口。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Request {
    Proactive,
    Manual(Scope),
}

#[derive(Default)]
struct Foreground {
    current: Option<WindowId>,
    recent: Option<WindowId>,
    revision: u64,
}

impl Foreground {
    fn observe(&mut self, current: Option<WindowId>, own_pid: u32) {
        if self.current != current {
            self.current = current;
            self.revision = self.revision.wrapping_add(1);
        }
        if current.is_some_and(|id| id.pid != own_pid) {
            self.recent = current;
        }
    }

    fn select(&self, request: Request, own_pid: u32) -> Option<WindowId> {
        let current = self.current?;
        if current.pid != own_pid {
            return Some(current);
        }
        match request {
            Request::Proactive => None,
            Request::Manual(_) => self.recent,
        }
    }
}

static FOREGROUND: Mutex<Foreground> = Mutex::new(Foreground { current: None, recent: None, revision: 0 });

#[cfg(windows)]
fn sample_foreground(state: &mut Foreground) {
    use windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow;
    let hwnd = unsafe { GetForegroundWindow() }.0 as isize;
    let pid = if hwnd == 0 { 0 } else { crate::pet::win::window_pid(hwnd) };
    state.observe((hwnd != 0 && pid != 0).then_some(WindowId { hwnd, pid }), std::process::id());
}

pub fn note_foreground() {
    #[cfg(windows)]
    sample_foreground(&mut FOREGROUND.lock().unwrap());
}

#[derive(Debug, PartialEq, Eq)]
pub enum CaptureFailure {
    Denied { reason: CaptureDeny, process: String, class_name: String },
    Capture { stage: &'static str, code: Option<u32> },
}

impl CaptureFailure {
    pub fn denied(reason: CaptureDeny, target: Option<&WindowInfo>) -> Self {
        Self::Denied {
            reason,
            process: target.map(|w| w.process.clone()).unwrap_or_default(),
            class_name: target.map(|w| w.class_name.clone()).unwrap_or_default(),
        }
    }

    fn at(stage: &'static str) -> Self {
        Self::Capture { stage, code: None }
    }

    pub fn user_message(&self) -> String {
        match self {
            Self::Denied { reason, .. } if reason.is_unsupported() => {
                "这个窗口暂时看不到，请切换到普通应用窗口".into()
            }
            Self::Denied { reason, process, .. } => reason.message(process),
            Self::Capture { stage: "black_frame", .. } => "画面受保护，看不到".into(),
            Self::Capture { .. } => "这次截图失败了，请稍后重试".into(),
        }
    }

    /// 仅拼接允许记录的字段。原始错误文本可能夹带标题、路径或模型响应。
    fn diagnostic(&self, target: Option<&WindowInfo>, failures: u8) -> String {
        let (process, class, detail) = match self {
            Self::Denied { reason, process, class_name } => (
                process.as_str(),
                class_name.as_str(),
                format!("跳过 阶段=窗口检查 原因={}", reason.message(process)),
            ),
            Self::Capture { stage, code } => {
                let code = code.map(|c| format!("0x{c:08X}")).unwrap_or_else(|| "无".into());
                let retry = match failures {
                    0 => "",
                    1 => " 连续失败=1 下次重试=5分钟后",
                    _ => " 连续失败=2 已暂停该窗口的主动截图",
                };
                (
                    target.map_or("", |w| &w.process),
                    target.map_or("", |w| &w.class_name),
                    format!("截图失败 阶段={stage} 错误码={code}{retry}"),
                )
            }
        };
        let process = if process.is_empty() { "未知".into() } else { format!("{process}.exe") };
        let class = if class.is_empty() { "未知" } else { class };
        format!("{detail} 进程={process} 窗口类型={class}").replace(['\r', '\n'], " ")
    }

    pub fn log(&self, request: Request, target: Option<&WindowInfo>, failures: u8) {
        static SKIPS: Mutex<Vec<(CaptureDeny, Instant)>> = Mutex::new(Vec::new());
        if let (Request::Proactive, Self::Denied { reason, .. }) = (request, self) {
            if !should_log_skip(&mut SKIPS.lock().unwrap(), *reason, Instant::now()) {
                return;
            }
        }
        let source = if request == Request::Proactive { "主动看屏" } else { "手动看屏" };
        eprintln!("[{}] [{source}] {}", crate::logfile::stamp(), self.diagnostic(target, failures));
    }
}

fn should_log_skip(skips: &mut Vec<(CaptureDeny, Instant)>, reason: CaptureDeny, now: Instant) -> bool {
    skips.retain(|(_, at)| now.duration_since(*at) < Duration::from_secs(600));
    if skips.iter().any(|(r, _)| *r == reason) {
        return false;
    }
    skips.push((reason, now));
    true
}

/// 面积平均缩放到长边不超过 `long_side`（0 或极大值表示不缩放）
pub fn downscale_area_average(rgba: &[u8], w: u32, h: u32, long_side: u32) -> (Vec<u8>, u32, u32) {
    assert_eq!(rgba.len(), (w as usize) * (h as usize) * 4);
    if w == 0 || h == 0 {
        return (Vec::new(), 0, 0);
    }
    let long = w.max(h);
    if long_side == 0 || long <= long_side {
        return (rgba.to_vec(), w, h);
    }
    let scale = long_side as f64 / long as f64;
    let nw = ((w as f64) * scale).round().max(1.0) as u32;
    let nh = ((h as f64) * scale).round().max(1.0) as u32;
    let mut out = vec![0u8; (nw as usize) * (nh as usize) * 4];
    for y in 0..nh {
        let y0 = (y as u64 * h as u64) / nh as u64;
        let y1 = ((y as u64 + 1) * h as u64) / nh as u64;
        let y1 = y1.max(y0 + 1);
        for x in 0..nw {
            let x0 = (x as u64 * w as u64) / nw as u64;
            let x1 = ((x as u64 + 1) * w as u64) / nw as u64;
            let x1 = x1.max(x0 + 1);
            let mut sum = [0u64; 4];
            let mut n = 0u64;
            for yy in y0..y1 {
                for xx in x0..x1 {
                    let i = ((yy as u32 * w + xx as u32) as usize) * 4;
                    for c in 0..4 {
                        sum[c] += rgba[i + c] as u64;
                    }
                    n += 1;
                }
            }
            let o = ((y * nw + x) as usize) * 4;
            for c in 0..4 {
                out[o + c] = ((sum[c] + n / 2) / n) as u8;
            }
        }
    }
    (out, nw, nh)
}

/// 裸 RGBA8 → PNG（IHDR/IDAT/IEND），压缩用 flate2
pub fn encode_png_rgba(rgba: &[u8], w: u32, h: u32) -> Result<Vec<u8>, String> {
    if w == 0 || h == 0 {
        return Err("空图像".into());
    }
    if rgba.len() != (w as usize) * (h as usize) * 4 {
        return Err("RGBA 长度与宽高不符".into());
    }
    let mut raw = Vec::with_capacity(((w as usize) * 4 + 1) * h as usize);
    for y in 0..h as usize {
        raw.push(0); // filter None
        let row = y * (w as usize) * 4;
        raw.extend_from_slice(&rgba[row..row + (w as usize) * 4]);
    }
    let mut enc = ZlibEncoder::new(Vec::new(), Compression::fast());
    enc.write_all(&raw).map_err(|e| e.to_string())?;
    let compressed = enc.finish().map_err(|e| e.to_string())?;

    let mut out = Vec::new();
    out.extend_from_slice(&[137, 80, 78, 71, 13, 10, 26, 10]); // signature
    write_chunk(&mut out, b"IHDR", &{
        let mut d = Vec::new();
        d.extend_from_slice(&w.to_be_bytes());
        d.extend_from_slice(&h.to_be_bytes());
        d.extend_from_slice(&[8, 6, 0, 0, 0]); // 8-bit RGBA
        d
    });
    write_chunk(&mut out, b"IDAT", &compressed);
    write_chunk(&mut out, b"IEND", &[]);
    Ok(out)
}

fn write_chunk(out: &mut Vec<u8>, ty: &[u8; 4], data: &[u8]) {
    out.extend_from_slice(&(data.len() as u32).to_be_bytes());
    out.extend_from_slice(ty);
    out.extend_from_slice(data);
    let mut c = crc32_init();
    c = crc32_update(c, ty);
    c = crc32_update(c, data);
    out.extend_from_slice(&crc32_finalize(c).to_be_bytes());
}

fn crc32_init() -> u32 {
    0xffff_ffff
}
fn crc32_update(mut c: u32, data: &[u8]) -> u32 {
    for &b in data {
        c ^= b as u32;
        for _ in 0..8 {
            if c & 1 != 0 {
                c = (c >> 1) ^ 0xEDB88320;
            } else {
                c >>= 1;
            }
        }
    }
    c
}
fn crc32_finalize(c: u32) -> u32 {
    !c
}

/// DRM / 受保护内容：几乎全黑
pub fn is_mostly_black(rgba: &[u8], threshold: u8, black_ratio: f32) -> bool {
    if rgba.len() < 4 {
        return true;
    }
    let mut black = 0usize;
    let n = rgba.len() / 4;
    for px in rgba.chunks_exact(4) {
        if px[0] <= threshold && px[1] <= threshold && px[2] <= threshold {
            black += 1;
        }
    }
    (black as f32) / (n as f32) >= black_ratio
}

pub fn prepare_shot(
    bgra_or_rgba: &[u8],
    w: u32,
    h: u32,
    long_side: u32,
    is_bgra: bool,
) -> Result<Shot, CaptureFailure> {
    if w == 0
        || h == 0
        || (w as usize).checked_mul(h as usize).and_then(|n| n.checked_mul(4)) != Some(bgra_or_rgba.len())
    {
        return Err(CaptureFailure::at("frame_size"));
    }
    let mut rgba = bgra_or_rgba.to_vec();
    if is_bgra {
        for px in rgba.chunks_exact_mut(4) {
            px.swap(0, 2);
        }
    }
    if is_mostly_black(&rgba, 8, 0.98) {
        return Err(CaptureFailure::at("black_frame"));
    }
    let (scaled, sw, sh) = downscale_area_average(&rgba, w, h, long_side);
    let png = encode_png_rgba(&scaled, sw, sh).map_err(|_| CaptureFailure::at("encode_png"))?;
    let (thumb, tw, th) = downscale_area_average(&scaled, sw, sh, 320);
    let thumb_png = encode_png_rgba(&thumb, tw, th).map_err(|_| CaptureFailure::at("encode_thumbnail"))?;
    let hsv_grid = crate::awareness::cuts::hsv_grid_from_rgba(&scaled, sw, sh);
    Ok(Shot { png, thumb_png, process: String::new(), width: sw, height: sh, hsv_grid })
}

pub fn window_still_exists(id: WindowId) -> bool {
    #[cfg(windows)]
    {
        use crate::pet::win;
        use windows::Win32::UI::WindowsAndMessaging::IsWindow;
        unsafe { IsWindow(Some(win::hwnd(id.hwnd))).as_bool() && win::window_pid(id.hwnd) == id.pid }
    }
    #[cfg(not(windows))]
    {
        let _ = id;
        false
    }
}

/// 仅在前台采样时持锁。读取标题、进程名以及截屏都不阻塞控制器。
pub fn resolve_target(request: Request) -> Result<WindowInfo, CaptureDeny> {
    #[cfg(windows)]
    {
        let (id, revision) = {
            let mut state = FOREGROUND.lock().unwrap();
            sample_foreground(&mut state);
            let id = state.select(request, std::process::id()).ok_or(CaptureDeny::NoTarget)?;
            (id, state.revision)
        };
        window_info(id, revision)
    }
    #[cfg(not(windows))]
    {
        let _ = request;
        Err(CaptureDeny::NoTarget)
    }
}

#[cfg(windows)]
fn window_info(id: WindowId, foreground_revision: u64) -> Result<WindowInfo, CaptureDeny> {
    use crate::pet::win;
    use windows::Win32::Graphics::Gdi::{MonitorFromWindow, MONITOR_DEFAULTTONULL};
    use windows::Win32::UI::WindowsAndMessaging::{GetWindowDisplayAffinity, GetWindowTextW};

    let raw = id.hwnd;
    if !window_still_exists(id) {
        return Err(CaptureDeny::TargetChanged);
    }
    if !win::is_visible(raw) {
        return Err(CaptureDeny::Minimized);
    }
    if win::is_cloaked(raw) {
        return Err(CaptureDeny::Cloaked);
    }
    let process = win::process_name(id.pid).filter(|s| !s.is_empty()).ok_or(CaptureDeny::NoTarget)?;
    let hwnd = win::hwnd(raw);
    let length = unsafe { windows::Win32::UI::WindowsAndMessaging::GetWindowTextLengthW(hwnd) };
    let mut buf = vec![0u16; (length.max(0) as usize + 2).clamp(512, 32768)];
    let n = unsafe { GetWindowTextW(hwnd, &mut buf) };
    if n as usize == buf.len() - 1 || (n == 0 && length > 0) {
        return Err(CaptureDeny::TargetChanged);
    }
    let title = String::from_utf16_lossy(&buf[..n.max(0) as usize]);
    let mut display_affinity = 0;
    // 不支持此查询的普通窗口不等于声明了保护。只拦截明确的非零值。
    if unsafe { GetWindowDisplayAffinity(hwnd, &mut display_affinity) }.is_err() {
        display_affinity = 0;
    }
    let has_display_area =
        win::frame_bounds(raw).or_else(|| win::window_rect(raw)).is_some_and(|r| r.w() > 0 && r.h() > 0);
    let info = WindowInfo {
        id,
        foreground_revision,
        process,
        title,
        class_name: win::class_name(raw),
        style: win::style(raw) as u32,
        ex_style: win::ex_style(raw) as u32,
        display_affinity,
        has_display_area,
        monitor: unsafe { MonitorFromWindow(hwnd, MONITOR_DEFAULTTONULL) }.0 as isize,
    };
    if info.class_name.is_empty() || !window_still_exists(id) {
        return Err(CaptureDeny::TargetChanged);
    }
    Ok(info)
}

/// 仅用户明确要求整屏时检查。跨屏窗口即使主要在另一块屏幕，也要检查露出的部分。
#[cfg(windows)]
fn check_monitor(monitor: isize, p: &AwarenessParams) -> Result<(), CaptureFailure> {
    use crate::pet::win;
    use windows::core::BOOL;
    use windows::Win32::Foundation::{HWND, LPARAM};
    use windows::Win32::UI::WindowsAndMessaging::EnumWindows;

    struct Data {
        bounds: win::Rect,
        visible: Vec<WindowId>,
    }
    unsafe extern "system" fn cb(hwnd: HWND, lp: LPARAM) -> BOOL {
        let data = &mut *(lp.0 as *mut Data);
        let raw = hwnd.0 as isize;
        let pid = win::window_pid(raw);
        if pid == std::process::id() || !win::is_visible(raw) || win::is_cloaked(raw) {
            return BOOL(1);
        }
        if let Some(r) = win::frame_bounds(raw).or_else(|| win::window_rect(raw)) {
            let screen = &data.bounds;
            if r.w() <= 0
                || r.h() <= 0
                || r.l >= screen.r
                || r.r <= screen.l
                || r.t >= screen.b
                || r.b <= screen.t
            {
                return BOOL(1);
            }
        }
        data.visible.push(WindowId { hwnd: raw, pid });
        BOOL(1)
    }
    let display = win::monitors()
        .into_iter()
        .find(|m| m.handle == monitor)
        .ok_or_else(|| CaptureFailure::denied(CaptureDeny::NoDisplayArea, None))?;
    let mut data = Data { bounds: display.full, visible: Vec::new() };
    unsafe { EnumWindows(Some(cb), LPARAM(&mut data as *mut _ as isize)) }
        .map_err(|_| CaptureFailure::denied(CaptureDeny::NoTarget, None))?;
    for id in data.visible {
        let w = window_info(id, 0).map_err(|reason| CaptureFailure::denied(reason, None))?;
        gate::privacy(&w, p).map_err(|reason| CaptureFailure::denied(reason, Some(&w)))?;
    }
    Ok(())
}

fn validate(expected: &WindowInfo, current: &WindowInfo, p: &AwarenessParams) -> Result<(), CaptureFailure> {
    if current.id != expected.id
        || current.foreground_revision != expected.foreground_revision
        || current.monitor != expected.monitor
        || current.process != expected.process
        || current.class_name != expected.class_name
        || current.title != expected.title
    {
        return Err(CaptureFailure::denied(CaptureDeny::TargetChanged, Some(expected)));
    }
    gate::gate(current, p).map_err(|reason| CaptureFailure::denied(reason, Some(current)))
}

fn verify(request: Request, target: &WindowInfo, p: &AwarenessParams) -> Result<(), CaptureFailure> {
    gate::gate(target, p).map_err(|reason| CaptureFailure::denied(reason, Some(target)))?;
    #[cfg(windows)]
    if request == Request::Manual(Scope::Screen) {
        check_monitor(target.monitor, p)?;
    }
    let current = resolve_target(request).map_err(|reason| CaptureFailure::denied(reason, Some(target)))?;
    validate(target, &current, p)
}

/// 排队、取帧、等待其它工具或检索记忆期间，用户可能切换窗口或撤回授权。
pub fn verify_current(app: &AppHandle, request: Request, target: &WindowInfo) -> Result<(), CaptureFailure> {
    let state = app.state::<crate::AppState>();
    let params = {
        let config = state.config.lock().unwrap();
        let enabled = match request {
            Request::Proactive => {
                config.proactive.enabled && config.proactive.use_model && config.awareness.proactive_vision
            }
            Request::Manual(_) => config.awareness.vision_tool,
        };
        if !config.awareness.vision_authorized || !enabled {
            return Err(CaptureFailure::denied(CaptureDeny::Disabled, Some(target)));
        }
        config.awareness.clone()
    };
    verify(request, target, &params)
}

/// 失败时也复核：窗口中途关闭不是截图接口故障，不能记在原窗口名下。
fn checked_capture<T>(
    check: impl Fn() -> Result<(), CaptureFailure>,
    grab: impl FnOnce() -> Result<T, CaptureFailure>,
) -> Result<T, CaptureFailure> {
    check()?;
    let result = grab();
    check()?;
    result
}

struct Seeing<'a>(&'a AppHandle);

impl Seeing<'_> {
    fn show(&self, on: bool) {
        let _ = self.0.emit("seeing-screen", on);
        crate::tray::refresh_tooltip(self.0, on);
    }
}

impl Drop for Seeing<'_> {
    fn drop(&mut self) {
        self.show(false);
    }
}

/// 在阻塞线程里排队、复核、显示状态和收尾，异步任务取消也能收回标签。
pub async fn capture(
    app: &AppHandle,
    request: Request,
    target: &WindowInfo,
    p: &AwarenessParams,
) -> Result<Shot, CaptureFailure> {
    static SESSION: Mutex<()> = Mutex::new(());
    let (app, target, long_side) = (app.clone(), target.clone(), p.see_screen_long_side);
    tokio::task::spawn_blocking(move || {
        let _session = SESSION.lock().unwrap_or_else(|e| e.into_inner());
        checked_capture(
            || verify_current(&app, request, &target),
            || {
                let seeing = Seeing(&app);
                seeing.show(true);
                #[cfg(windows)]
                {
                    let (w, h, bgra) = match request {
                        Request::Proactive | Request::Manual(Scope::Window) => {
                            wgc_grab_window(target.id.hwnd)?
                        }
                        Request::Manual(Scope::Screen) => {
                            let _guard = ExcludeFromCaptureGuard::apply();
                            verify_current(&app, request, &target)?;
                            wgc_grab_monitor(target.monitor)?
                        }
                    };
                    let mut shot = prepare_shot(&bgra, w, h, long_side, true)?;
                    shot.process = target.process.clone();
                    Ok(shot)
                }
                #[cfg(not(windows))]
                Err(CaptureFailure::at("platform"))
            },
        )
    })
    .await
    .map_err(|_| CaptureFailure::at("capture_task"))?
}

#[cfg(windows)]
struct ExcludeFromCaptureGuard {
    restored: Vec<(isize, u32)>,
}

#[cfg(windows)]
impl ExcludeFromCaptureGuard {
    fn apply() -> Self {
        use windows::Win32::UI::WindowsAndMessaging::{
            GetWindowDisplayAffinity, SetWindowDisplayAffinity, WDA_EXCLUDEFROMCAPTURE,
        };
        use crate::pet::win;
        let mut restored = Vec::new();
        // 尽最大努力：枚举本进程顶层窗
        let self_pid = std::process::id();
        for hwnd in enum_self_top_level(self_pid) {
            let mut prev = 0u32;
            let _ = unsafe { GetWindowDisplayAffinity(win::hwnd(hwnd), &mut prev) };
            if unsafe { SetWindowDisplayAffinity(win::hwnd(hwnd), WDA_EXCLUDEFROMCAPTURE) }.is_ok() {
                restored.push((hwnd, prev));
            }
        }
        // 给合成器一点时间
        std::thread::sleep(std::time::Duration::from_millis(30));
        Self { restored }
    }
}

#[cfg(windows)]
impl Drop for ExcludeFromCaptureGuard {
    fn drop(&mut self) {
        use windows::Win32::UI::WindowsAndMessaging::{
            SetWindowDisplayAffinity, WINDOW_DISPLAY_AFFINITY,
        };
        use crate::pet::win;
        for (hwnd, prev) in self.restored.drain(..) {
            if win::window_pid(hwnd) == std::process::id() {
                let _ = unsafe { SetWindowDisplayAffinity(win::hwnd(hwnd), WINDOW_DISPLAY_AFFINITY(prev)) };
            }
        }
    }
}

#[cfg(windows)]
fn enum_self_top_level(self_pid: u32) -> Vec<isize> {
    use crate::pet::win;
    use windows::core::BOOL;
    use windows::Win32::Foundation::{HWND, LPARAM};
    use windows::Win32::UI::WindowsAndMessaging::EnumWindows;
    struct D { pid: u32, out: Vec<isize> }
    unsafe extern "system" fn cb(hwnd: HWND, lp: LPARAM) -> BOOL {
        let d = &mut *(lp.0 as *mut D);
        let raw = hwnd.0 as isize;
        if win::window_pid(raw) == d.pid {
            d.out.push(raw);
        }
        BOOL(1)
    }
    let mut d = D { pid: self_pid, out: Vec::new() };
    unsafe { let _ = EnumWindows(Some(cb), LPARAM(&mut d as *mut _ as isize)); }
    d.out
}

#[cfg(windows)]
fn wgc_grab_window(hwnd: isize) -> Result<(u32, u32, Vec<u8>), CaptureFailure> {
    use windows_capture::window::Window;
    let window = Window::from_raw_hwnd(hwnd as *mut std::ffi::c_void);
    wgc_grab(window, "CreateForWindow")
}

#[cfg(windows)]
fn wgc_grab_monitor(hmonitor: isize) -> Result<(u32, u32, Vec<u8>), CaptureFailure> {
    use windows_capture::monitor::Monitor;
    let mon = Monitor::from_raw_hmonitor(hmonitor as *mut std::ffi::c_void);
    wgc_grab(mon, "CreateForMonitor")
}

/// 让库在初始化 WinRT 后照常转换一次。在它把错误折叠为 ItemConvertFailed 前取出 HRESULT。
#[cfg(windows)]
struct DiagnosticItem<T> {
    item: T,
    code: std::sync::mpsc::Sender<u32>,
}

#[cfg(windows)]
impl<T: windows_capture::settings::TryIntoCaptureItemWithType>
    windows_capture::settings::TryIntoCaptureItemWithType for DiagnosticItem<T>
{
    fn try_into_capture_item(
        self,
    ) -> Result<
        (windows_capture::WindowsCaptureGraphicsCaptureItem, windows_capture::settings::CaptureItemTypes),
        windows::core::Error,
    > {
        self.item.try_into_capture_item().inspect_err(|error| {
            let _ = self.code.send(error.code().0 as u32);
        })
    }
}

#[cfg(windows)]
fn windows_code(mut error: &(dyn std::error::Error + 'static)) -> Option<u32> {
    loop {
        if let Some(error) = error.downcast_ref::<windows::core::Error>() {
            return Some(error.code().0 as u32);
        }
        error = error.source()?;
    }
}

#[cfg(windows)]
fn wgc_grab<T>(item: T, stage: &'static str) -> Result<(u32, u32, Vec<u8>), CaptureFailure>
where
    T: windows_capture::settings::TryIntoCaptureItemWithType + Send + 'static,
{
    use std::sync::mpsc;
    use windows_capture::capture::{Context, GraphicsCaptureApiError, GraphicsCaptureApiHandler};
    use windows_capture::frame::Frame;
    use windows_capture::graphics_capture_api::InternalCaptureControl;
    use windows_capture::settings::{
        ColorFormat, CursorCaptureSettings, DirtyRegionSettings, DrawBorderSettings,
        MinimumUpdateIntervalSettings, SecondaryWindowSettings, Settings,
    };

    type Tx = mpsc::Sender<Result<(u32, u32, Vec<u8>), CaptureFailure>>;

    struct Once {
        tx: Option<Tx>,
    }
    impl GraphicsCaptureApiHandler for Once {
        type Flags = Tx;
        type Error = Box<dyn std::error::Error + Send + Sync>;
        fn new(ctx: Context<Self::Flags>) -> Result<Self, Self::Error> {
            Ok(Self { tx: Some(ctx.flags) })
        }
        fn on_frame_arrived(
            &mut self,
            frame: &mut Frame,
            capture_control: InternalCaptureControl,
        ) -> Result<(), Self::Error> {
            let w = frame.width();
            let h = frame.height();
            let result = (|| {
                let frame_error = |error: windows_capture::frame::Error| CaptureFailure::Capture {
                    stage: "frame_buffer",
                    code: windows_code(&error),
                };
                let mut buf = frame.buffer().map_err(frame_error)?;
                let pixels = buf.as_nopadding_buffer().map_err(frame_error)?.to_vec();
                Ok((w, h, pixels))
            })();
            if let Some(tx) = self.tx.take() {
                let _ = tx.send(result);
            }
            capture_control.stop();
            Ok(())
        }
        fn on_closed(&mut self) -> Result<(), Self::Error> {
            if let Some(tx) = self.tx.take() {
                let _ = tx.send(Err(CaptureFailure::at("session_closed")));
            }
            Ok(())
        }
    }

    let (tx, rx) = mpsc::channel();
    let (code, errors) = mpsc::channel();
    let settings = Settings::new(
        DiagnosticItem { item, code },
        CursorCaptureSettings::Default,
        DrawBorderSettings::Default,
        SecondaryWindowSettings::Default,
        MinimumUpdateIntervalSettings::Default,
        DirtyRegionSettings::Default,
        ColorFormat::Bgra8,
        tx,
    );

    // 同一套 WGC 接口，使用库的独立会话线程，避免等不到首帧时一直挂着状态标签。
    let session = Once::start_free_threaded(settings).map_err(|error| match error {
        GraphicsCaptureApiError::ItemConvertFailed => {
            CaptureFailure::Capture { stage, code: errors.try_recv().ok() }
        }
        GraphicsCaptureApiError::GraphicsCaptureApiError(inner) => {
            CaptureFailure::Capture { stage: "capture_session", code: windows_code(&inner) }
        }
        other => CaptureFailure::Capture { stage: "capture_start", code: windows_code(&other) },
    })?;
    match rx.recv_timeout(Duration::from_secs(5)) {
        Ok(frame) => {
            session.wait().map_err(|error| CaptureFailure::Capture {
                stage: "capture_stop",
                code: windows_code(&error),
            })?;
            frame
        }
        Err(_) => {
            let _ = session.stop();
            Err(CaptureFailure::at("frame_timeout"))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_manual_requests_can_use_recent_work_window() {
        let work = WindowId { hwnd: 1, pid: 2 };
        let chat = WindowId { hwnd: 3, pid: 4 };
        let manual = Request::Manual(Scope::Window);
        let mut state = Foreground::default();
        state.observe(Some(work), chat.pid);
        assert_eq!(state.select(Request::Proactive, chat.pid), Some(work));
        let before = state.revision;
        state.observe(Some(work), chat.pid);
        assert_eq!(before, state.revision);
        state.observe(Some(chat), chat.pid);
        assert_eq!(state.select(Request::Proactive, chat.pid), None);
        assert_eq!(state.select(manual, chat.pid), Some(work));
        state.observe(None, chat.pid);
        assert_eq!(state.select(manual, chat.pid), None);
        state.observe(Some(work), chat.pid);
        assert_ne!(before, state.revision);
    }

    #[test]
    fn invalid_target_never_starts_and_changes_discard_even_failed_grabs() {
        use std::cell::Cell;
        let expected = WindowInfo::new(7, 8, "msedge".into(), "工作".into());
        let params = AwarenessParams::default();
        let mut denied = expected.clone();
        denied.display_affinity = 17;
        let result =
            checked_capture::<()>(|| validate(&expected, &denied, &params), || panic!("must not start"));
        assert_eq!(result.unwrap_err().user_message(), "这个窗口暂时看不到，请切换到普通应用窗口");
        let mut variants = vec![expected.clone(); 7];
        variants[0].id.pid += 1;
        variants[1].id.hwnd += 1;
        variants[2].monitor += 1;
        variants[3].foreground_revision += 1;
        variants[4].title = "InPrivate".into();
        variants[5].class_name = "Shell_TrayWnd".into();
        variants[6].display_affinity = 1;
        for changed in variants {
            for succeeded in [true, false] {
                let captured = Cell::new(false);
                let result = checked_capture(
                    || validate(&expected, if captured.get() { &changed } else { &expected }, &params),
                    || {
                        captured.set(true);
                        if succeeded {
                            Ok(())
                        } else {
                            Err(CaptureFailure::at("frame"))
                        }
                    },
                );
                assert!(captured.get());
                assert!(matches!(result, Err(CaptureFailure::Denied { .. })));
            }
        }
    }

    #[test]
    fn diagnostics_exclude_titles_and_limit_each_reason_independently() {
        let mut window = WindowInfo::new(7, 8, "msedge".into(), "保密标题".into());
        window.class_name = "Chrome_WidgetWin_1".into();
        let failure = CaptureFailure::Capture { stage: "CreateForWindow", code: Some(0x80070057) };
        let line = failure.diagnostic(Some(&window), 1);
        for key in ["msedge.exe", "Chrome_WidgetWin_1", "CreateForWindow", "0x80070057", "5分钟后"] {
            assert!(line.contains(key));
        }
        assert!(!line.contains(&window.title));
        let privacy = CaptureFailure::denied(CaptureDeny::UserBlockedTitle, Some(&window));
        assert!(!privacy.diagnostic(Some(&window), 0).contains(&window.title));
        assert!(privacy.user_message().contains("拦截"));
        let mut skips = Vec::new();
        let start = Instant::now();
        assert!(should_log_skip(&mut skips, CaptureDeny::SystemWindow, start));
        assert!(should_log_skip(&mut skips, CaptureDeny::ToolWindow, start));
        assert!(!should_log_skip(&mut skips, CaptureDeny::SystemWindow, start + Duration::from_secs(30)));
        assert!(should_log_skip(&mut skips, CaptureDeny::SystemWindow, start + Duration::from_secs(600)));
    }

    #[cfg(windows)]
    #[test]
    fn conversion_preserves_original_hresult_without_repeating_the_call() {
        use std::sync::mpsc;
        use windows_capture::settings::{CaptureItemTypes, TryIntoCaptureItemWithType};
        struct FailedItem;
        impl TryIntoCaptureItemWithType for FailedItem {
            fn try_into_capture_item(
                self,
            ) -> Result<
                (windows_capture::WindowsCaptureGraphicsCaptureItem, CaptureItemTypes),
                windows::core::Error,
            > {
                Err(windows::core::Error::from_hresult(windows::Win32::Foundation::E_INVALIDARG))
            }
        }
        let (code, errors) = mpsc::channel();
        assert!(DiagnosticItem { item: FailedItem, code }.try_into_capture_item().is_err());
        assert_eq!(errors.into_iter().collect::<Vec<_>>(), [0x80070057]);
    }

    #[test]
    fn downscale_halves_long_side() {
        // 4x2 red image
        let mut rgba = vec![0u8; 4 * 2 * 4];
        for px in rgba.chunks_exact_mut(4) {
            px[0] = 255;
            px[3] = 255;
        }
        let (out, w, h) = downscale_area_average(&rgba, 4, 2, 2);
        assert_eq!((w, h), (2, 1));
        assert_eq!(out.len(), 8);
        assert_eq!(out[0], 255);
    }

    #[test]
    fn png_roundtrip_header() {
        let rgba = vec![0u8, 128, 255, 255, 255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255];
        // fix CRC first - this test will validate after CRC fix
        let png = encode_png_rgba(&rgba, 2, 2).expect("png");
        assert!(png.starts_with(&[137, 80, 78, 71, 13, 10, 26, 10]));
        assert!(png.len() > 50);
    }

    #[test]
    fn black_frame_detected() {
        let rgba = vec![0u8; 16 * 16 * 4];
        assert!(is_mostly_black(&rgba, 8, 0.98));
        let mut mixed = rgba;
        for i in 0..32 {
            mixed[i * 4] = 200;
        }
        assert!(!is_mostly_black(&mixed, 8, 0.98));
    }

    /// 真实截一次前台窗口（需要桌面会话）：cargo test -- --ignored wgc_grabs
    #[cfg(windows)]
    #[test]
    #[ignore]
    fn wgc_grabs_foreground_window() {
        use windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow;
        let hwnd = unsafe { GetForegroundWindow() }.0 as isize;
        assert_ne!(hwnd, 0);
        let (w, h, bgra) = wgc_grab_window(hwnd).expect("grab");
        assert!(w > 0 && h > 0);
        assert_eq!(bgra.len(), (w * h * 4) as usize);
        let shot = prepare_shot(&bgra, w, h, 1280, true).expect("shot");
        assert!(shot.width.max(shot.height) <= 1280);
        let dir = std::env::temp_dir().join("perch-wgc-test");
        let _ = std::fs::create_dir_all(&dir);
        std::fs::write(dir.join("shot.png"), &shot.png).unwrap();
        std::fs::write(dir.join("thumb.png"), &shot.thumb_png).unwrap();
        eprintln!("{}x{} -> {}x{} {:?}", w, h, shot.width, shot.height, dir);
    }

    #[test]
    fn scope_parse() {
        assert_eq!(Scope::parse(None), Scope::Window);
        assert_eq!(Scope::parse(Some("screen")), Scope::Screen);
        assert_eq!(Scope::parse(Some("WINDOW")), Scope::Window);
    }

    /// 性能抽样（耗时随机器浮动，默认跳过）：cargo test --release -- --ignored perf_sample
    #[test]
    #[ignore]
    fn perf_sample_downscale() {
        let w = 1920u32;
        let h = 1080u32;
        let rgba = vec![40u8; (w * h * 4) as usize];
        let t0 = std::time::Instant::now();
        let (out, ow, oh) = downscale_area_average(&rgba, w, h, 1280);
        let elapsed = t0.elapsed();
        eprintln!("[perf] downscale 1920x1080→{ow}x{oh} = {elapsed:?} bytes={}", out.len());
        assert_eq!(ow, 1280);
        assert!(elapsed.as_millis() < 500, "downscale too slow: {elapsed:?}");
    }
}
