use crate::{auth, same, Pool};
use std::{collections::HashMap, process::Child, sync::Mutex, time::Duration};
use std::{
    env,
    path::{Path, PathBuf},
    process::{Command, Stdio},
};
use tauri::State;

struct Instance {
    child: Child,
    home: PathBuf,
}

#[derive(Default)]
pub struct Instances(Mutex<HashMap<String, Instance>>);

impl Instance {
    fn running(&mut self) -> bool {
        matches!(self.child.try_wait(), Ok(None))
    }
}

#[tauri::command]
pub fn native_status(instances: State<Instances>) -> Vec<String> {
    let mut entries = instances.0.lock().unwrap();
    entries.retain(|_, instance| instance.running());
    entries.keys().cloned().collect()
}

#[cfg(windows)]
fn window_action(child: &mut Child, close: bool) -> bool {
    use windows_sys::Win32::{
        Foundation::{HWND, LPARAM},
        UI::WindowsAndMessaging::*,
    };
    struct Target {
        pid: u32,
        window: HWND,
    }
    unsafe extern "system" fn visit(hwnd: HWND, data: LPARAM) -> i32 {
        // EnumWindows is synchronous. data points to the local Target below.
        let target = unsafe { &mut *(data as *mut Target) };
        let mut pid = 0;
        unsafe {
            GetWindowThreadProcessId(hwnd, &mut pid);
            if pid == target.pid
                && IsWindowVisible(hwnd) != 0
                && GetWindow(hwnd, GW_OWNER).is_null()
            {
                target.window = hwnd;
                return 0;
            }
        }
        1
    }
    let mut target = Target {
        pid: child.id(),
        window: std::ptr::null_mut(),
    };
    // Only act on a visible window of our still-live process. A launcher
    // handing off to a different process is never authority to close it.
    unsafe {
        EnumWindows(Some(visit), &mut target as *mut Target as LPARAM);
        let hwnd = target.window;
        let mut pid = 0;
        if hwnd.is_null()
            || !matches!(child.try_wait(), Ok(None))
            || GetWindowThreadProcessId(hwnd, &mut pid) == 0
            || pid != target.pid
        {
            return false;
        }
        if close {
            return PostMessageW(hwnd, WM_CLOSE, 0, 0) != 0;
        }
        if IsIconic(hwnd) != 0 {
            ShowWindowAsync(hwnd, SW_RESTORE);
        }
        SetForegroundWindow(hwnd) != 0
    }
}

#[cfg(not(windows))]
fn window_action(_: &mut Child, _: bool) -> bool {
    false
}

#[tauri::command]
pub async fn control_native(
    pool: State<'_, Pool>,
    instances: State<'_, Instances>,
    key: String,
    epoch: String,
    close: bool,
) -> Result<(), String> {
    let home = active_home(&pool, &key, &epoch)?;
    let pid = {
        let mut entries = instances.0.lock().unwrap();
        let item = entries
            .get_mut(&key)
            .filter(|e| same(&e.home, &home))
            .ok_or("未找到当前账号的托管进程。")?;
        if !item.running() || !window_action(&mut item.child, close) {
            return Err("无法确认或操作目标窗口，请在原生客户端中手动操作。".into());
        }
        item.child.id()
    };
    if !close {
        return Ok(());
    }
    for _ in 0..40 {
        tokio::time::sleep(Duration::from_millis(200)).await;
        let mut entries = instances.0.lock().unwrap();
        let Some(item) = entries.get_mut(&key) else {
            return Ok(());
        };
        if item.child.id() != pid {
            return Err("窗口已变更，操作已取消。".into());
        }
        if item
            .child
            .try_wait()
            .map_err(|_| "无法确认原生进程是否退出，已取消重启。")?
            .is_some()
        {
            entries.remove(&key);
            return Ok(());
        }
    }
    Err("已请求关闭，但进程仍在运行。请检查原生窗口或托盘，未强制终止或重启。".into())
}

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

fn active_home(pool: &Pool, key: &str, epoch: &str) -> Result<PathBuf, String> {
    pool.0
        .lock()
        .unwrap()
        .active
        .get(key)
        .filter(|entry| entry.epoch == epoch && !entry.tx.is_closed())
        .map(|entry| entry.home.clone())
        .ok_or_else(|| "请先连接当前账号。".to_string())
}

// The registered Windows application chooses the desktop's current account.
// Never activate that global entry for an isolated CODEX_HOME.
fn skydive_isolated(home: &Path, primary: &Path) -> bool {
    !same(home, primary)
}

#[cfg(windows)]
fn activate_skydive() -> Result<(), String> {
    use windows::core::{w, PCWSTR};
    use windows::Win32::{
        System::Com::{
            CoAllowSetForegroundWindow, CoCreateInstance, CoInitializeEx, CoUninitialize,
            CLSCTX_LOCAL_SERVER, COINIT_MULTITHREADED,
        },
        UI::Shell::{ApplicationActivationManager, IApplicationActivationManager, AO_NONE},
    };
    // COM is initialized and uninitialized on the same blocking worker.
    unsafe {
        CoInitializeEx(None, COINIT_MULTITHREADED)
            .ok()
            .map_err(|_| "Windows 应用激活服务初始化失败。".to_string())?;
        let result = (|| -> windows::core::Result<u32> {
            let manager: IApplicationActivationManager =
                CoCreateInstance(&ApplicationActivationManager, None, CLSCTX_LOCAL_SERVER)?;
            let _ = CoAllowSetForegroundWindow(&manager, None);
            manager.ActivateApplication(
                w!("OpenAI.Codex_2p2nqsd0c76g0!Skydive"),
                PCWSTR::null(),
                AO_NONE,
            )
        })();
        CoUninitialize();
        result.map(|_| ()).map_err(|e| {
            format!(
                "Windows 未能激活 Skydive（0x{:08X}）。请检查官方 ChatGPT 更新，或从侧栏底部打开。",
                e.code().0 as u32
            )
        })
    }
}

#[tauri::command]
pub async fn open_skydive(
    pool: State<'_, Pool>,
    key: String,
    epoch: String,
) -> Result<&'static str, String> {
    let home = active_home(&pool, &key, &epoch)?;
    if !home.is_dir() {
        return Err("当前账号目录不可用。".into());
    }
    if skydive_isolated(&home, &auth::resolve("~/.codex")?) {
        return Ok("isolated");
    }
    #[cfg(windows)]
    {
        // Timing out cannot revoke a request already delivered to Windows.
        let launch = tauri::async_runtime::spawn_blocking(activate_skydive);
        tokio::time::timeout(Duration::from_secs(12), launch)
            .await
            .map_err(|_| "Skydive 启动超时，Windows 仍可能打开窗口。请先查看任务栏。")?
            .map_err(|_| "无法确认 Skydive 启动状态，请查看任务栏。")??;
        Ok("activated")
    }
    #[cfg(not(windows))]
    Err("请在官方桌面端打开 Skydive。".into())
}

#[tauri::command]
pub fn open_native(
    pool: State<Pool>,
    instances: State<Instances>,
    key: String,
    epoch: String,
    thread_id: Option<String>,
) -> Result<&'static str, String> {
    let home = active_home(&pool, &key, &epoch)?;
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
    let mut entries = instances.0.lock().unwrap();
    let existing = entries.get_mut(&key).is_some_and(|item| item.running());
    if existing && thread_id.is_none() {
        let item = entries.get_mut(&key).unwrap();
        if same(&item.home, &home) && window_action(&mut item.child, false) {
            return Ok("focused");
        }
        return Err("原生进程已启动，请在任务栏切换到对应窗口。".into());
    }
    let child = cmd.spawn().map_err(|_| {
        "无法打开原生窗口，请检查官方桌面版安装及 Windows 应用执行别名 chatgpt-desktop.exe。"
    })?;
    if !existing {
        entries.insert(key, Instance { child, home });
    }
    Ok("requested")
}

#[cfg(test)]
mod tests {
    use super::*;
    const ID: &str = "018efac1-c7ce-7b19-8c26-b39516180001";
    #[test]
    fn exited_child_cannot_control_any_window() {
        let child = Command::new(env::current_exe().unwrap())
            .arg("--list")
            .stdout(Stdio::null())
            .spawn()
            .unwrap();
        let mut instance = Instance {
            child,
            home: env::temp_dir(),
        };
        instance.child.wait().unwrap();
        assert!(!instance.running());
        assert!(!window_action(&mut instance.child, true));
    }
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
    fn skydive_never_uses_global_activation_for_an_isolated_home() {
        let primary = env::current_dir().unwrap();
        assert!(!skydive_isolated(&primary.join("src/.."), &primary));
        assert!(skydive_isolated(&primary.join("src"), &primary));
        assert!(skydive_isolated(&env::temp_dir(), &primary));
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
