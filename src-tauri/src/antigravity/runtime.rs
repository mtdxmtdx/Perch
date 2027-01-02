//! Only the official local CLI is launched. No server attachment or credential import.
use crate::config::Provider;
use std::os::windows::{
    fs::{MetadataExt, OpenOptionsExt},
    io::{AsRawHandle, FromRawHandle, OwnedHandle},
};
use std::{
    env, fs, io,
    path::{Path, PathBuf},
    process::Stdio,
};
use tokio::process::{Child, Command};
use windows_sys::Win32::System::JobObjects::*;

pub fn root() -> Result<PathBuf, String> {
    dirs::data_local_dir()
        .map(|p| p.join("Perch/Antigravity"))
        .ok_or_else(|| "找不到本地应用目录".into())
}

pub fn executable(provider: &Provider) -> Result<PathBuf, String> {
    let path = if provider.cli_path.trim().is_empty() {
        dirs::data_local_dir()
            .ok_or("找不到应用目录")?
            .join("agy/bin/agy.exe")
    } else {
        PathBuf::from(&provider.cli_path)
    };
    if !path.is_absolute()
        || path
            .file_name()
            .is_none_or(|n| !n.eq_ignore_ascii_case("agy.exe"))
    {
        return Err("请选择本机 agy.exe 的绝对路径".into());
    }
    Ok(path)
}

pub struct VerifiedCli {
    path: PathBuf,
    // Deny replacement between signature verification and worker startup.
    _file: fs::File,
}

impl VerifiedCli {
    pub async fn verify(provider: &Provider) -> Result<Self, String> {
        let path = executable(provider)?;
        tokio::task::spawn_blocking(move || Self::check(path))
            .await
            .map_err(|_| "检查 CLI 失败")?
    }

    fn check(path: PathBuf) -> Result<Self, String> {
        let file = fs::OpenOptions::new()
            .read(true)
            .share_mode(1)
            .open(&path)
            .map_err(|_| "未找到或无法打开 agy.exe")?;
        super::signature::verify_google(&path, &file)?;
        Ok(Self { path, _file: file })
    }
}

// Refuse directory junctions, including ones below the private root.
fn check_tree(path: &Path) -> io::Result<()> {
    let meta = fs::symlink_metadata(path)?;
    if meta.file_attributes() & 0x400 != 0 {
        return Err(io::Error::other("专属目录中存在重解析点"));
    }
    if meta.is_dir() {
        for entry in fs::read_dir(path)? {
            check_tree(&entry?.path())?;
        }
    }
    Ok(())
}

pub fn validate_root(root: &Path) -> Result<(), String> {
    let parent = root.parent().ok_or("专属目录无效")?;
    if parent.exists()
        && fs::symlink_metadata(parent)
            .map_err(|e| e.to_string())?
            .file_attributes()
            & 0x400
            != 0
    {
        return Err("Perch 目录为链接，已停止".into());
    }
    if root.try_exists().map_err(|e| e.to_string())? {
        check_tree(root).map_err(|e| e.to_string())?;
    }
    Ok(())
}

// Check the ID on both sides before resuming or sending text. Do not open
// ordinary conversations or import any of their settings.
pub fn verify_session(root: &Path, id: &str) -> Result<(), String> {
    let home = dirs::home_dir().ok_or("找不到用户目录，无法检查会话隔离")?;
    check_session(root, &home.join(".gemini"), id)
}

fn check_session(root: &Path, daily: &Path, id: &str) -> Result<(), String> {
    if !uuid::Uuid::parse_str(id).is_ok_and(|uid| uid.to_string() == id) {
        return Err("CLI 返回的会话编号无效".into());
    }
    let name = format!("{id}.db");
    let private = root.join("data/conversations").join(&name);
    let meta = fs::symlink_metadata(private).map_err(|_| "找不到 Perch 专属会话，已停止连接")?;
    if !meta.is_file() || meta.file_attributes() & 0x400 != 0 {
        return Err("专属会话文件异常，已停止连接".into());
    }
    for profile in ["antigravity", "antigravity-cli"] {
        let directory = daily.join(profile);
        let database = directory.join("conversations").join(&name);
        let cache = directory.join("cache/last_conversations.json");
        let recent = match fs::read_to_string(cache) {
            Ok(content) => content,
            Err(error) if error.kind() == io::ErrorKind::NotFound => String::new(),
            Err(_) => return Err("无法核对日常最近会话，已停止连接".into()),
        };
        if database.try_exists().map_err(|_| "无法核对日常会话")?
            || recent.to_ascii_lowercase().contains(id)
        {
            return Err("日常 Antigravity 中发现同一会话，已停止连接".into());
        }
    }
    Ok(())
}

fn prepare(root: &Path) -> Result<(), String> {
    validate_root(root)?;
    for entry in [
        "data",
        "config",
        "logs",
        "workspace",
        "profile/Local",
        "profile/Roaming",
    ] {
        fs::create_dir_all(root.join(entry)).map_err(|e| e.to_string())?;
    }
    for entry in [
        "workspace",
        "config/plugins",
        "config/skills",
        "config/agents",
        "config/rules",
    ] {
        let dir = root.join(entry);
        if dir.exists()
            && fs::read_dir(dir)
                .map_err(|e| e.to_string())?
                .next()
                .is_some()
        {
            return Err("专属环境包含外部工作文件或自定义配置，已停止".into());
        }
    }
    for file in ["hooks.json", "AGENTS.md", "GEMINI.md", "mcp_config.json"] {
        let path = root.join("config").join(file);
        if path.exists() && fs::metadata(path).map_err(|e| e.to_string())?.len() > 0 {
            return Err("专属环境中发现自定义配置，已停止".into());
        }
    }
    Ok(())
}

pub fn launch(cli: &VerifiedCli, root: &Path) -> Result<(Child, OwnedHandle), String> {
    prepare(root)?;
    let home = root.parent().ok_or("专属目录无效")?;
    let mut cmd = Command::new(&cli.path);
    cmd.env_clear();
    for key in [
        "SYSTEMROOT",
        "WINDIR",
        "PATH",
        "PATHEXT",
        "COMSPEC",
        "TEMP",
        "TMP",
        "COMPUTERNAME",
        "PROGRAMFILES",
        "PROGRAMFILES(X86)",
        "PROGRAMDATA",
        "USERNAME",
        "PROCESSOR_ARCHITECTURE",
        "NUMBER_OF_PROCESSORS",
        "HTTPS_PROXY",
        "HTTP_PROXY",
        "NO_PROXY",
        "ALL_PROXY",
    ] {
        if let Some(value) = env::var_os(key) {
            cmd.env(key, value);
        }
    }
    let home_text = home
        .to_str()
        .filter(|s| s.as_bytes().get(1) == Some(&b':'))
        .ok_or("需要本地磁盘目录")?;
    cmd.env("USERPROFILE", home)
        .env("HOME", home)
        .env("HOMEDRIVE", &home_text[..2])
        .env("HOMEPATH", &home_text[2..])
        .env("LOCALAPPDATA", root.join("profile/Local"))
        .env("APPDATA", root.join("profile/Roaming"))
        .current_dir(root.join("workspace"))
        .args([
            "acp",
            "--stdio",
            "--process-per-session",
            "--gemini-dir=Antigravity",
            "--app-data-dir=data",
            "--cli_dir_name=cli",
            "--include-default-customizations=false",
            "--disable-telemetry",
            "--log-file",
        ])
        .arg(root.join("logs/acp.log"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .creation_flags(0x08000000)
        .kill_on_drop(true);
    let child = cmd
        .spawn()
        .map_err(|e| format!("启动 Antigravity 失败：{e}"))?;
    let job = assign_job(&child).map_err(|e| format!("无法隔离 CLI 进程：{e}"))?;
    Ok((child, job))
}

// The handle is owned only by Perch. Exiting also closes this job's workers, not other agy processes.
fn assign_job(child: &Child) -> io::Result<OwnedHandle> {
    let process = child
        .raw_handle()
        .ok_or_else(|| io::Error::other("进程已结束"))?;
    // SAFETY: both handles stay alive through assignment. The job is unnamed and not inheritable.
    unsafe {
        let raw = CreateJobObjectW(std::ptr::null(), std::ptr::null());
        if raw.is_null() {
            return Err(io::Error::last_os_error());
        }
        let job = OwnedHandle::from_raw_handle(raw);
        let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if SetInformationJobObject(
            job.as_raw_handle(),
            JobObjectExtendedLimitInformation,
            (&info as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
            std::mem::size_of_val(&info) as u32,
        ) == 0
            || AssignProcessToJobObject(job.as_raw_handle(), process) == 0
        {
            return Err(io::Error::last_os_error());
        }
        Ok(job)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn unknown_binary_is_not_started() {
        let binary = std::env::current_exe().unwrap();
        assert!(VerifiedCli::check(binary).is_err());
    }

    #[test]
    fn requires_a_private_session_absent_from_both_daily_profiles() {
        let folder = env::temp_dir().join(format!("perch-test-{}", uuid::Uuid::new_v4()));
        let root = folder.join("Antigravity");
        let daily = folder.join(".gemini");
        let id = uuid::Uuid::new_v4().to_string();
        let name = format!("{id}.db");
        fs::create_dir_all(root.join("data/conversations")).unwrap();
        assert!(check_session(&root, &daily, &id).is_err());
        assert!(check_session(&root, &daily, "../other").is_err());
        fs::write(root.join("data/conversations").join(&name), []).unwrap();
        assert!(check_session(&root, &daily, &id).is_ok());
        for surface in ["antigravity", "antigravity-cli"] {
            let profile = daily.join(surface);
            fs::create_dir_all(profile.join("conversations")).unwrap();
            let duplicate = profile.join("conversations").join(&name);
            fs::write(&duplicate, []).unwrap();
            assert!(check_session(&root, &daily, &id).is_err());
            fs::remove_file(duplicate).unwrap();
            fs::create_dir_all(profile.join("cache")).unwrap();
            let recent = profile.join("cache/last_conversations.json");
            fs::write(&recent, format!(r#"["{id}"]"#)).unwrap();
            assert!(check_session(&root, &daily, &id).is_err());
            fs::remove_file(recent).unwrap();
        }
        assert!(folder
            .canonicalize()
            .unwrap()
            .starts_with(env::temp_dir().canonicalize().unwrap()));
        fs::remove_dir_all(folder).unwrap();
    }

    #[test]
    fn refuses_nonempty_workspaces() {
        let folder = std::env::temp_dir().join(format!("perch-test-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&folder).unwrap();
        prepare(&folder).unwrap();
        fs::write(folder.join("workspace/AGENTS.md"), "ignored").unwrap();
        assert!(prepare(&folder).is_err());
        assert!(folder
            .canonicalize()
            .unwrap()
            .starts_with(std::env::temp_dir().canonicalize().unwrap()));
        fs::remove_dir_all(folder).unwrap();
    }
}
