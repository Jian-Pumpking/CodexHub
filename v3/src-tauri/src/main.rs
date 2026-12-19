#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
mod auth;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    env,
    path::{Path, PathBuf},
    process::Stdio,
    sync::Mutex,
};
use tauri::{AppHandle, Emitter, State};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::Command,
    sync::{mpsc, oneshot},
    time::{timeout, Duration},
};

type Outbound = (Value, oneshot::Sender<()>);
type Tx = mpsc::Sender<Outbound>;
#[derive(Default)]
struct Pool(Mutex<Registry>);
#[derive(Default)]
struct Registry {
    active: HashMap<String, (String, Tx, PathBuf)>,
    login: Option<auth::Pending>,
    cancelled_ticket: Option<String>,
}
impl Registry {
    fn in_use(&self, path: &Path) -> bool {
        self.active.values().any(|(_, _, home)| same(home, path))
            || self
                .login
                .as_ref()
                .is_some_and(|login| same(&login.home, path))
    }
}

fn locate() -> Result<PathBuf, String> {
    let installed = env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .and_then(|root| std::fs::read_dir(root.join(r"OpenAI\Codex\bin")).ok())
        .into_iter()
        .flatten()
        .flatten()
        .map(|d| d.path().join("codex.exe"))
        .filter(|p| p.is_file())
        .max_by_key(|p| p.metadata().and_then(|m| m.modified()).ok());
    installed
        .or_else(|| {
            env::split_paths(&env::var_os("PATH").unwrap_or_default())
                .filter(|p| p.is_absolute())
                .map(|p| p.join("codex.exe"))
                .find(|p| p.is_file())
        })
        .ok_or("未找到 codex.exe，请安装 Codex CLI 并检查 PATH".into())
}
fn same(a: &Path, b: &Path) -> bool {
    matches!((a.canonicalize(),b.canonicalize()),(Ok(x),Ok(y)) if x==y || (cfg!(windows) && x.to_string_lossy().eq_ignore_ascii_case(&y.to_string_lossy())))
}

#[tauri::command]
async fn folder() -> Option<String> {
    rfd::AsyncFileDialog::new()
        .pick_folder()
        .await
        .map(|p| p.path().to_string_lossy().into_owned())
}

#[tauri::command]
fn disconnect(pool: State<Pool>, key: String, epoch: String) {
    let mut state = pool.0.lock().unwrap();
    if state.active.get(&key).is_some_and(|(e, _, _)| e == &epoch) {
        state.active.remove(&key);
    }
}
fn server(root: &Path) -> Result<Command, String> {
    let mut cmd = Command::new(locate()?);
    cmd.args(["app-server", "--listen", "stdio://"])
        .env("CODEX_HOME", root)
        .current_dir(env::var_os("USERPROFILE").ok_or("缺少 USERPROFILE")?)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    #[cfg(windows)]
    cmd.creation_flags(0x08000000);
    for name in [
        "CODEX_THREAD_ID",
        "CODEX_ELECTRON_USER_DATA_PATH",
        "CODEX_SESSION_ID",
        "OPENAI_API_KEY",
        "CODEX_API_KEY",
        "OPENAI_BASE_URL",
        "CODEX_INTERNAL_ORIGINATOR_OVERRIDE",
    ] {
        cmd.env_remove(name);
    }
    Ok(cmd)
}
#[tauri::command]
async fn connect(
    app: AppHandle,
    pool: State<'_, Pool>,
    key: String,
    epoch: String,
    home: String,
) -> Result<bool, String> {
    let root = auth::resolve(&home)?;
    if !root.is_dir() {
        return Ok(false);
    }
    let (tx, mut rx) = mpsc::channel::<Outbound>(64);
    let mut child = {
        let mut state = pool.0.lock().unwrap();
        if state.in_use(&root) || state.active.contains_key(&key) {
            return Err("该账号目录正在使用，请检查其他标签。".into());
        }
        let child = server(&root)?
            .spawn()
            .map_err(|_| "无法启动 Codex 服务，请检查客户端安装。")?;
        state
            .active
            .insert(key.clone(), (epoch.clone(), tx, root.clone()));
        child
    };
    let mut input = child.stdin.take().unwrap();
    let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
    tauri::async_runtime::spawn(async move {
        let emit = |msg: Value| {
            let _ = app.emit("codex", json!({"key":key,"epoch":epoch,"msg":msg}));
        };
        let mut reason = "连接已断开，请重新连接并核对历史";
        let mut initialized = false;
        loop {
            tokio::select! {
                packet = rx.recv() => {
                    let Some((packet, written)) = packet else { break };
                    if !initialized && (packet["method"] != "initialize" || packet["id"] != 0) {
                        break;
                    }
                    let mut bytes = packet.to_string().into_bytes();
                    bytes.push(b'\n');
                    if !matches!(timeout(Duration::from_secs(15), input.write_all(&bytes)).await, Ok(Ok(()))) {
                        reason = "写入 Codex 失败，请重新连接并核对任务状态";
                        break;
                    }
                    // Only acknowledge a decision after the full JSON line reaches stdin.
                    let _ = written.send(());
                },
                line = lines.next_line() => {
                    let Ok(Some(line)) = line else { break };
                    let Ok(msg) = serde_json::from_str::<Value>(&line) else { continue };
                    if msg["id"] == 0 && msg.get("method").is_none() {
                        if !msg["result"]["codexHome"].as_str().is_some_and(|s| same(&root, Path::new(s))) {
                            reason = "Codex 未确认账号目录，请检查 CLI 版本与配置";
                            break;
                        }
                        initialized = true;
                    }
                    if requires_reconnect(initialized, &msg) {
                        reason = "登录状态已变化，请重连以确认身份";
                        break;
                    }
                    emit(msg);
                }
            }
        }
        let _ = child.kill().await;
        emit(json!({"method":"hub/disconnected","params":{"reason":reason}}));
    });
    Ok(true)
}

// The CLI reports routing discovery for the same authenticated owner.
// Never use a timing window: a real logout can race the handshake.
fn requires_reconnect(initialized: bool, msg: &Value) -> bool {
    if !initialized || msg["method"] != "account/updated" {
        return false;
    }
    let params = &msg["params"];
    let same_owner = params["reason"] == "workspaceRoutingReady"
        && params.get("authMode").is_none_or(|mode| mode == "chatgpt");
    !same_owner
}

#[cfg(test)]
mod tests {
    use super::*;

    fn update(params: Value) -> Value {
        json!({"method":"account/updated", "params":params})
    }

    #[test]
    fn routing_ready_does_not_disconnect_either_account() {
        let ready = update(
            json!({"reason":"workspaceRoutingReady","authMode":"chatgpt","planType":"plus"}),
        );
        let mut connected = [true, true];
        for index in [0, 1, 0] {
            connected[index] &= !requires_reconnect(true, &ready);
        }
        assert_eq!(connected, [true, true]);
        assert!(!requires_reconnect(
            true,
            &update(json!({"reason":"workspaceRoutingReady"}))
        ));
        connected[1] &= !requires_reconnect(true, &update(json!({"authMode":null})));
        assert_eq!(connected, [true, false]);
    }

    #[test]
    fn unknown_or_missing_reason_cannot_bypass_identity_check() {
        for params in [
            json!({}),
            json!({"authMode":"chatgpt","reason":null}),
            json!({"authMode":"chatgpt","reason":"identityChanged"}),
            json!({"reason":"workspaceRoutingReady","authMode":null}),
            json!({"reason":"workspaceRoutingReady","authMode":"apikey"}),
        ] {
            assert!(requires_reconnect(true, &update(params)));
        }
    }

    #[test]
    fn other_events_and_pre_handshake_behavior_are_unchanged() {
        assert!(!requires_reconnect(false, &update(json!({}))));
        assert!(!requires_reconnect(
            true,
            &json!({"method":"account/rateLimits/updated"})
        ));
    }
}

#[tauri::command]
async fn packet(
    pool: State<'_, Pool>,
    key: String,
    epoch: String,
    data: Value,
) -> Result<(), String> {
    let tx = pool
        .0
        .lock()
        .unwrap()
        .active
        .get(&key)
        .filter(|(e, _, _)| e == &epoch)
        .map(|(_, tx, _)| tx.clone())
        .ok_or("连接已失效")?;
    match data["method"].as_str() {
        Some(
            "initialize"
            | "initialized"
            | "account/read"
            | "account/rateLimits/read"
            | "thread/list"
            | "thread/read"
            | "turn/interrupt",
        ) => {}
        Some("thread/start" | "thread/fork" | "thread/resume")
            if matches!(
                data["params"]["sandbox"].as_str(),
                Some("read-only" | "workspace-write")
            ) && data["params"]["approvalPolicy"] == "on-request"
                && data["params"]["approvalsReviewer"] == "user" => {}
        Some("turn/start")
            if data["params"]
                .as_object()
                .is_some_and(|p| p.keys().all(|k| k == "input" || k == "threadId")) => {}
        None if data.get("id").is_some()
            && (data.get("result").is_some() || data.get("error").is_some()) => {}
        _ => return Err("不支持该请求".into()),
    }
    let (written, receipt) = oneshot::channel();
    tx.try_send((data, written))
        .map_err(|_| "连接不可用或繁忙")?;
    receipt.await.map_err(|_| "写入 Codex 失败".into())
}

// The WebView must stay responsive to session events; never suspend it.
#[tauri::command]
fn memory_mode(window: tauri::WebviewWindow, low: bool) -> Result<(), String> {
    #[cfg(windows)]
    {
        use webview2_com::Microsoft::Web::WebView2::Win32::{
            ICoreWebView2_19, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW,
            COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL,
        };
        use windows_core::Interface;
        window
            .with_webview(move |webview| {
                // SAFETY: with_webview runs on the owning UI thread. The COM
                // references stay inside the callback. Older runtimes may lack v19.
                unsafe {
                    let Ok(core) = webview.controller().CoreWebView2() else {
                        return;
                    };
                    let Ok(view) = core.cast::<ICoreWebView2_19>() else {
                        return;
                    };
                    let level = if low {
                        COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW
                    } else {
                        COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL
                    };
                    let _ = view.SetMemoryUsageTargetLevel(level);
                }
            })
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn main() {
    tauri::Builder::default()
        .manage(Pool::default())
        .invoke_handler(tauri::generate_handler![
            connect,
            disconnect,
            folder,
            packet,
            memory_mode,
            auth::sign_in,
            auth::cancel_sign_in,
            auth::check_import,
            auth::home_missing
        ])
        .run(tauri::generate_context!())
        .expect("无法启动 Codex Hub");
}
