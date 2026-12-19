use crate::{auth, same, Pool};
use std::{
    env,
    path::{Path, PathBuf},
    process::{Command, Stdio},
};
use tauri::State;

fn uuid(value: &str) -> bool {
    value.len() == 36
        && value.bytes().enumerate().all(|(i, b)| {
            if matches!(i, 8 | 13 | 18 | 23) {
                b == b'-'
            } else {
                b.is_ascii_hexdigit()
            }
        })
}

// Keep the classic launcher's A/B profile layout. Other accounts never
// inherit the default desktop session or share its browser state.
fn web_data(
    local: &Path,
    home: &Path,
    primary: &Path,
    secondary: &Path,
    key: &str,
) -> Result<Option<PathBuf>, String> {
    if same(home, primary) {
        return Ok(None);
    }
    let profiles = local.join("CodexProfiles");
    if same(home, secondary) {
        return Ok(Some(profiles.join("Second").join("web-data")));
    }
    if !uuid(key) {
        return Err("账号目录无法确认，请重新连接。".into());
    }
    Ok(Some(profiles.join("Hub3").join(key).join("web-data")))
}

fn desktop_command(
    local: &Path,
    home: &Path,
    web: Option<&Path>,
    thread: Option<&str>,
) -> Result<Command, String> {
    // Only start the registered desktop executable. Never pass a secondary
    // account's thread to the system-wide URL handler.
    let alias = local.join(r"Microsoft\WindowsApps\OpenAI.Codex_2p2nqsd0c76g0\chatgpt-desktop.exe");
    let mut cmd = Command::new(alias);
    cmd.env("CODEX_HOME", home)
        .env_remove("CODEX_ELECTRON_USER_DATA_PATH")
        .current_dir(env::var_os("USERPROFILE").ok_or("缺少 Windows 用户目录")?)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    for name in [
        "CODEX_THREAD_ID",
        "CODEX_SESSION_ID",
        "OPENAI_API_KEY",
        "CODEX_API_KEY",
        "OPENAI_BASE_URL",
        "CODEX_INTERNAL_ORIGINATOR_OVERRIDE",
    ] {
        cmd.env_remove(name);
    }
    if let Some(web) = web {
        let mut arg = std::ffi::OsString::from("--user-data-dir=");
        arg.push(web);
        cmd.env("CODEX_ELECTRON_USER_DATA_PATH", web).arg(arg);
    }
    if let Some(id) = thread {
        if !uuid(id) {
            return Err("当前会话标识无效，请先刷新历史。".into());
        }
        cmd.arg(format!("codex://threads/{id}"));
    }
    Ok(cmd)
}

#[tauri::command]
pub fn open_native(
    pool: State<Pool>,
    key: String,
    epoch: String,
    thread_id: Option<String>,
) -> Result<(), String> {
    let home = pool
        .0
        .lock()
        .unwrap()
        .active
        .get(&key)
        .filter(|entry| entry.epoch == epoch && !entry.tx.is_closed())
        .map(|entry| entry.home.clone())
        .ok_or("请先连接当前账号。")?;
    let local = PathBuf::from(env::var_os("LOCALAPPDATA").ok_or("无法识别 Windows 应用目录。")?);
    if !home.is_dir() || !local.is_absolute() {
        return Err("当前账号目录不可用。".into());
    }
    let web = web_data(
        &local,
        &home,
        &auth::resolve("~/.codex")?,
        &auth::resolve("~/.codex-second")?,
        &key,
    )?;
    let mut cmd = desktop_command(&local, &home, web.as_deref(), thread_id.as_deref())?;
    if let Some(dir) = web {
        std::fs::create_dir_all(dir).map_err(|_| "无法创建原生窗口的独立数据目录。")?;
    }
    cmd.spawn().map_err(|_| {
        "无法打开原生窗口，请检查官方桌面版安装及 Windows 应用执行别名 chatgpt-desktop.exe。"
    })?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    const ID: &str = "018efac1-c7ce-7b19-8c26-b39516180001";
    #[test]
    fn isolated_profiles_and_classic_aliases() {
        let a = env::current_dir().unwrap();
        let b = a.join("src");
        let third = env::temp_dir();
        assert_eq!(web_data(&a, &b.join(".."), &a, &b, "a").unwrap(), None);
        assert_eq!(
            web_data(&a, &b, &a, &b, "b").unwrap().unwrap(),
            a.join("CodexProfiles/Second/web-data")
        );
        assert_eq!(
            web_data(&a, &third, &a, &b, ID).unwrap().unwrap(),
            a.join("CodexProfiles/Hub3").join(ID).join("web-data")
        );
        assert!(web_data(&a, &third, &a, &b, "../../anything").is_err());
    }
    #[test]
    fn launch_arguments_only_include_profile_and_valid_thread() {
        let root = env::current_dir().unwrap();
        let web = root.join("test profile");
        let cmd = desktop_command(&root, &root, Some(&web), Some(ID)).unwrap();
        let args: Vec<_> = cmd
            .get_args()
            .map(|v| v.to_string_lossy().into_owned())
            .collect();
        assert_eq!(
            args,
            vec![
                format!("--user-data-dir={}", web.display()),
                format!("codex://threads/{ID}")
            ]
        );
        assert_eq!(
            desktop_command(&root, &root, None, None)
                .unwrap()
                .get_args()
                .count(),
            0
        );
        for invalid in [
            "new",
            "bad/../id",
            "--flag",
            "https://example.test",
            "id?prompt=hi",
        ] {
            assert!(desktop_command(&root, &root, None, Some(invalid)).is_err());
        }
    }
}
