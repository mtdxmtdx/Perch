//! 截图门禁：锁死名单 > 白名单模式 > 用户拦截名单。
//!
//! 门禁只在本地比对标题，拒绝原因和日志都不写标题。

use crate::config::AwarenessParams;

/// 不能只用进程名：同一进程可能同时打开多个工作窗口。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct WindowId {
    pub hwnd: isize,
    pub pid: u32,
}

/// 标题只参与本地匹配和用户授权的提示词，不能写入日志。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WindowInfo {
    pub id: WindowId,
    /// 区分截图期间曾切走、又切回同一个窗口的情况。
    pub foreground_revision: u64,
    pub monitor: isize,
    /// 不带 .exe，小写
    pub process: String,
    /// 本地比对用；不会出现在拒绝原因里
    pub title: String,
    /// Win32 窗口类名，只在本地筛选。
    pub class_name: String,
    /// Win32 样式与扩展样式。
    pub style: u32,
    pub ex_style: u32,
    /// GetWindowDisplayAffinity 返回值；0 表示未声明保护。
    pub display_affinity: u32,
    /// 窗口是否有有效的显示区域。
    pub has_display_area: bool,
}

impl WindowInfo {
    #[cfg(test)]
    pub fn new(hwnd: isize, pid: u32, process: String, title: String) -> Self {
        Self {
            id: WindowId { hwnd, pid },
            foreground_revision: 0,
            monitor: 1,
            process,
            title,
            class_name: String::new(),
            style: 0,
            ex_style: 0,
            display_affinity: 0,
            has_display_area: true,
        }
    }
}

/// 拒绝截图的原因（对外文案不含标题）
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CaptureDeny {
    LockedProcess,
    LockedTitle,
    NotInWhitelist,
    UserBlockedProcess,
    UserBlockedTitle,
    SystemWindow,
    ChildWindow,
    ToolWindow,
    NoActivate,
    DisplayProtected,
    NoDisplayArea,
    Minimized,
    NoTarget,
    Cloaked,
    TargetChanged,
    Disabled,
}

impl CaptureDeny {
    /// 给工具 / 用户看的原因（不含窗口标题）
    pub fn message(&self, process: &str) -> String {
        let p = if process.is_empty() { "未知程序" } else { process };
        match self {
            Self::LockedProcess => format!("目标窗口是 {p}，在锁死名单里（支付/银行/密码管理器），没有截图"),
            Self::LockedTitle => "目标窗口标题命中锁死关键字（支付/银行/密码管理器），没有截图".into(),
            Self::NotInWhitelist => format!("目标窗口是 {p}，不在截图白名单里，没有截图"),
            Self::UserBlockedProcess => format!("目标窗口是 {p}，在拦截名单里，没有截图"),
            Self::UserBlockedTitle => "目标窗口标题命中拦截关键字（如无痕模式），没有截图".into(),
            Self::SystemWindow => "当前窗口是 Windows 桌面、任务栏或系统浮窗，没有截图".into(),
            Self::ChildWindow => "当前窗口是子窗口，不支持单独截图".into(),
            Self::ToolWindow => "当前窗口是工具窗口，没有截图".into(),
            Self::NoActivate => "当前窗口禁止激活，没有截图".into(),
            Self::DisplayProtected => "当前窗口声明禁止截图，没有截图".into(),
            Self::NoDisplayArea => "当前窗口没有有效的显示区域，没有截图".into(),
            Self::Minimized => "目标窗口已最小化或不可见，没有截图".into(),
            Self::NoTarget => "找不到最近在用的窗口（不属于 Perch 的前台窗口），没有截图".into(),
            Self::Cloaked => "目标窗口当前不可见（被系统隐藏），没有截图".into(),
            Self::Disabled => "看屏授权或对应开关已关闭，本次没有看屏".into(),
            Self::TargetChanged => "目标窗口已经变化，本次结果已丢弃".into(),
        }
    }

    pub fn is_unsupported(self) -> bool {
        matches!(
            self,
            Self::SystemWindow
                | Self::ChildWindow
                | Self::ToolWindow
                | Self::NoActivate
                | Self::DisplayProtected
                | Self::NoDisplayArea
                | Self::Minimized
                | Self::NoTarget
                | Self::Cloaked
        )
    }
}

/// 锁死：进程名（不带 .exe，小写）。不可配置、不可清空。
pub const LOCKED_PROCESSES: &[&str] = &[
    "alipay",
    "alipaywindesktop",
    "alipaysecurity",
    "cloudpay",
    "unionpay",
    "uppay",
    "abc",
    "abchina",
    "icbc",
    "icbccmb",
    "cmbchina",
    "cmbmobilebank",
    "ccb",
    "ccbclient",
    "boc",
    "bocpc",
    "psbc",
    "bankcomm",
    "cmb",
    "spdb",
    "cib",
    "ceb",
    "hxb",
    "cmbc",
    "pinganbank",
    "1password",
    "1password8",
    "keepass",
    "keepassxc",
    "bitwarden",
    "bitwarden-app",
    "lastpass",
    "dashlane",
    "enpass",
    "robosoft",
];

/// 锁死：标题关键字（本地匹配，大小写不敏感）
pub const LOCKED_TITLE_KEYWORDS: &[&str] = &[
    "支付宝",
    "收银台",
    "网上银行",
    "网银",
    "手机银行",
    "paypal",
    "1password",
    "bitwarden",
    "keepass",
    "云闪付",
    "支付密码",
    "银行网银",
];

/// 用户拦截名单预置：进程名
pub fn default_blocklist_processes() -> Vec<String> {
    [
        "weixin",
        "wechat",
        "qq",
        "qqnt",
        "tim",
        "dingtalk",
        "feishu",
        "lark",
        "telegram",
        "telegram.exe",
    ]
    .into_iter()
    .map(|s| s.trim_end_matches(".exe").to_string())
    .collect()
}

/// 用户拦截名单预置：标题关键字（无痕等）
pub fn default_blocklist_title_keywords() -> Vec<String> {
    ["InPrivate", "无痕", "隐身", "Private Browsing", "Incognito"]
        .into_iter()
        .map(str::to_string)
        .collect()
}

fn norm_proc(s: &str) -> String {
    s.trim().to_lowercase().trim_end_matches(".exe").to_string()
}

fn title_has_keyword(title: &str, keywords: &[impl AsRef<str>]) -> bool {
    let t = title.to_lowercase();
    keywords.iter().any(|k| {
        let k = k.as_ref().trim();
        !k.is_empty() && t.contains(&k.to_lowercase())
    })
}

/// 整屏时，浮窗即使不能单独截图，也必须接受隐私检查。
pub fn privacy(w: &WindowInfo, p: &AwarenessParams) -> Result<(), CaptureDeny> {
    let proc = norm_proc(&w.process);
    if LOCKED_PROCESSES.iter().any(|x| *x == proc) {
        return Err(CaptureDeny::LockedProcess);
    }
    if title_has_keyword(&w.title, LOCKED_TITLE_KEYWORDS) {
        return Err(CaptureDeny::LockedTitle);
    }
    if w.display_affinity != 0 {
        return Err(CaptureDeny::DisplayProtected);
    }
    if p.capture_whitelist_mode {
        let ok = p.capture_whitelist.iter().any(|x| norm_proc(x) == proc);
        if !ok {
            return Err(CaptureDeny::NotInWhitelist);
        }
    }
    // 用户名单：进程与标题关键字混在同一 Vec 里（设置页可编辑）
    // 约定：不含空格且像进程名的按进程比；否则按标题关键字比。预置里进程与关键字都在这一列表。
    for entry in &p.capture_blocklist_user {
        let e = entry.trim();
        if e.is_empty() {
            continue;
        }
        // 标题关键字：含中文、空格或常见无痕词；或显式以 title: 前缀
        let as_title = e.starts_with("title:")
            || e.contains(' ')
            || !e.is_ascii()
            || matches!(e.to_lowercase().as_str(), "inprivate" | "incognito" | "private browsing");
        if as_title {
            let key = e.strip_prefix("title:").unwrap_or(e);
            if title_has_keyword(&w.title, &[key]) {
                return Err(CaptureDeny::UserBlockedTitle);
            }
        } else if norm_proc(e) == proc {
            return Err(CaptureDeny::UserBlockedProcess);
        }
    }
    Ok(())
}

/// 只对主目标应用窗口类型限制；不按 explorer.exe 一刀切。
pub fn gate(w: &WindowInfo, p: &AwarenessParams) -> Result<(), CaptureDeny> {
    privacy(w, p)?;
    if matches!(
        w.class_name.as_str(),
        "Progman"
            | "WorkerW"
            | "Shell_TrayWnd"
            | "Shell_SecondaryTrayWnd"
            | "#32768"
            | "tooltips_class32"
            | "TaskListThumbnailWnd"
            | "NotifyIconOverflowWindow"
            | "TopLevelWindowForOverflowXamlIsland"
            | "Xaml_WindowedPopupClass"
            | "MultitaskingViewFrame"
            | "ForegroundStaging"
            | "Windows.UI.Input.InputSite.WindowClass"
    ) || matches!(
        norm_proc(&w.process).as_str(),
        "startmenuexperiencehost"
            | "shellexperiencehost"
            | "shellhost"
            | "searchhost"
            | "searchui"
            | "searchapp"
            | "textinputhost"
            | "lockapp"
            | "widgets"
    ) {
        return Err(CaptureDeny::SystemWindow);
    }
    const WS_CHILD: u32 = 0x4000_0000;
    const WS_EX_TOOLWINDOW: u32 = 0x0000_0080;
    const WS_EX_NOACTIVATE: u32 = 0x0800_0000;
    const WS_EX_APPWINDOW: u32 = 0x0004_0000;
    if w.style & WS_CHILD != 0 {
        return Err(CaptureDeny::ChildWindow);
    }
    if w.ex_style & WS_EX_NOACTIVATE != 0 {
        return Err(CaptureDeny::NoActivate);
    }
    // 工具窗口本身不看；同时声明 WS_EX_APPWINDOW 的普通应用例外保留。
    if w.ex_style & WS_EX_TOOLWINDOW != 0 && w.ex_style & WS_EX_APPWINDOW == 0 {
        return Err(CaptureDeny::ToolWindow);
    }
    if !w.has_display_area || w.monitor == 0 {
        return Err(CaptureDeny::NoDisplayArea);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn win(process: &str, title: &str) -> WindowInfo {
        WindowInfo::new(1, 1, process.into(), title.into())
    }

    fn params() -> AwarenessParams {
        AwarenessParams::default()
    }

    #[test]
    fn locked_list_cannot_be_cleared_by_config() {
        let mut p = params();
        p.capture_blocklist_user.clear();
        p.capture_whitelist.clear();
        p.capture_whitelist_mode = false;
        assert_eq!(gate(&win("alipay", "首页"), &p), Err(CaptureDeny::LockedProcess));
        assert_eq!(gate(&win("chrome", "网上银行 - 登录"), &p), Err(CaptureDeny::LockedTitle));
        // 常量仍在
        assert!(LOCKED_PROCESSES.contains(&"keepass"));
        assert!(LOCKED_TITLE_KEYWORDS.contains(&"网上银行"));
    }

    #[test]
    fn whitelist_mode_still_respects_locked() {
        let mut p = params();
        p.capture_whitelist_mode = true;
        p.capture_whitelist = vec!["alipay".into(), "code".into()];
        assert_eq!(gate(&win("alipay", "x"), &p), Err(CaptureDeny::LockedProcess));
        assert!(gate(&win("code", "main.rs"), &p).is_ok());
        assert_eq!(gate(&win("chrome", "doc"), &p), Err(CaptureDeny::NotInWhitelist));
    }

    #[test]
    fn user_can_remove_wechat_preset() {
        let mut p = params();
        assert_eq!(gate(&win("weixin", "聊天"), &p), Err(CaptureDeny::UserBlockedProcess));
        p.capture_blocklist_user.retain(|x| norm_proc(x) != "weixin" && norm_proc(x) != "wechat");
        assert!(gate(&win("weixin", "聊天"), &p).is_ok());
    }

    #[test]
    fn private_browsing_title_blocked() {
        let p = params();
        assert_eq!(
            gate(&win("msedge", "InPrivate - Bing"), &p),
            Err(CaptureDeny::UserBlockedTitle)
        );
        assert_eq!(
            gate(&win("chrome", "无痕模式"), &p),
            Err(CaptureDeny::UserBlockedTitle)
        );
    }

    #[test]
    fn bank_title_in_browser_locked_without_title_upload() {
        // 未开启标题上传也不影响本地门禁
        let p = params();
        assert_eq!(
            gate(&win("chrome", "工商银行网上银行"), &p),
            Err(CaptureDeny::LockedTitle)
        );
    }

    #[test]
    fn deny_messages_omit_window_titles() {
        let m = CaptureDeny::UserBlockedTitle.message("chrome");
        assert!(!m.contains("InPrivate - Bing"));
        assert!(!m.contains("秘密聊天"));
        let m = CaptureDeny::LockedTitle.message("chrome");
        assert!(!m.contains("工商银行网上银行"));
    }

    #[test]
    fn system_and_tool_windows_are_denied_but_appwindow_tool_is_allowed() {
        let p = params();
        let mut w = win("explorer", "桌面");
        w.class_name = "Progman".into();
        assert_eq!(gate(&w, &p), Err(CaptureDeny::SystemWindow));

        let mut w = win("demo", "工具");
        w.ex_style = 0x80;
        assert_eq!(gate(&w, &p), Err(CaptureDeny::ToolWindow));
        w.ex_style |= 0x40000;
        assert!(gate(&w, &p).is_ok());
    }

    #[test]
    fn protected_or_empty_windows_are_denied() {
        let p = params();
        let mut w = win("demo", "受保护");
        w.display_affinity = 17;
        assert_eq!(gate(&w, &p), Err(CaptureDeny::DisplayProtected));
        w.display_affinity = 0;
        w.has_display_area = false;
        assert_eq!(gate(&w, &p), Err(CaptureDeny::NoDisplayArea));
    }

    #[test]
    fn shell_popups_are_not_normal_app_windows() {
        let p = params();
        for (process, class) in [
            ("explorer", "Progman"),
            ("explorer", "WorkerW"),
            ("explorer", "Shell_TrayWnd"),
            ("explorer", "Shell_SecondaryTrayWnd"),
            ("explorer", "NotifyIconOverflowWindow"),
            ("explorer", "#32768"),
            ("StartMenuExperienceHost.exe", "Windows.UI.Core.CoreWindow"),
            ("ShellExperienceHost.exe", "Windows.UI.Core.CoreWindow"),
            ("SearchHost", "Windows.UI.Core.CoreWindow"),
        ] {
            let mut w = win(process, "");
            w.class_name = class.into();
            assert_eq!(gate(&w, &p), Err(CaptureDeny::SystemWindow), "{class}");
        }
        for (process, class) in
            [("explorer.exe", "CabinetWClass"), ("msedge", "Chrome_WidgetWin_1"), ("winword", "OpusApp")]
        {
            let mut w = win(process, "文档");
            w.class_name = class.into();
            assert!(gate(&w, &p).is_ok());
        }
    }

    #[test]
    fn appwindow_does_not_override_other_denials() {
        let mut w = win("code", "");
        w.ex_style = 0x40080;
        w.style = 0x4000_0000;
        assert_eq!(gate(&w, &params()), Err(CaptureDeny::ChildWindow));
        w.style = 0;
        w.ex_style |= 0x0800_0000;
        assert_eq!(gate(&w, &params()), Err(CaptureDeny::NoActivate));
        w.ex_style = 0x80;
        w.title = "InPrivate".into();
        assert_eq!(gate(&w, &params()), Err(CaptureDeny::UserBlockedTitle));
        w.title.clear();
        w.display_affinity = 1;
        assert_eq!(gate(&w, &params()), Err(CaptureDeny::DisplayProtected));
    }
}
