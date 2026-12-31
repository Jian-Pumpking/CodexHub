#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
mod auth;
mod desktop;
#[cfg(windows)]
mod draft_crypto;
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
struct Active {
    epoch: String,
    tx: Tx,
    home: PathBuf,
    stopped: oneshot::Receiver<()>,
}
#[derive(Default)]
struct Pool(Mutex<Registry>);
#[derive(Default)]
struct Registry {
    active: HashMap<String, Active>,
    login: Option<auth::Pending>,
    cancelled_ticket: Option<String>,
}
impl Registry {
    fn in_use(&self, path: &Path) -> bool {
        self.active.values().any(|entry| same(&entry.home, path))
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

// Resolve directory junctions as well as lexical aliases before allowing
// both workers to request write access. Never return local paths to the UI.
fn distinct_workspaces(first: &Path, second: &Path) -> bool {
    if !first.is_absolute() || !second.is_absolute() || !first.is_dir() || !second.is_dir() {
        return false;
    }
    let (Ok(a), Ok(b)) = (first.canonicalize(), second.canonicalize()) else {
        return false;
    };
    !a.ancestors().any(|p| same(p, &b)) && !b.ancestors().any(|p| same(p, &a))
}

#[tauri::command]
async fn separate_projects(first: PathBuf, second: PathBuf) -> bool {
    tokio::task::spawn_blocking(move || distinct_workspaces(&first, &second))
        .await
        .unwrap_or(false)
}

#[test]
fn collaboration_rejects_shared_nested_and_unknown_write_roots() {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let src = root.join("src");
    let icons = root.join("icons");
    assert!(distinct_workspaces(&src, &icons));
    assert!(!distinct_workspaces(&src, &root));
    assert!(!distinct_workspaces(&root, &src));
    assert!(!distinct_workspaces(&src, &icons.join("../src")));
    assert!(!distinct_workspaces(&root.join("missing-project"), &icons));
    assert!(!distinct_workspaces(Path::new("src"), &icons));
    assert!(!distinct_workspaces(&src.join("main.rs"), &icons));
}

#[tauri::command]
async fn folder() -> Option<String> {
    rfd::AsyncFileDialog::new()
        .pick_folder()
        .await
        .map(|p| p.path().to_string_lossy().into_owned())
}

#[tauri::command]
async fn disconnect(pool: State<'_, Pool>, key: String, epoch: String) -> Result<(), String> {
    let active = {
        let mut state = pool.0.lock().unwrap();
        if state
            .active
            .get(&key)
            .is_none_or(|entry| entry.epoch != epoch)
        {
            return Ok(());
        }
        state.active.remove(&key)
    };
    if let Some(active) = active {
        // An idle app-server retains its writer locks even after unsubscribe.
        // Wait until it exits before another process opens the same thread.
        drop(active.tx);
        if !matches!(
            timeout(Duration::from_secs(20), active.stopped).await,
            Ok(Ok(()))
        ) {
            return Err("等待原会话释放超时，请稍后重新连接。".into());
        }
    }
    Ok(())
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
    let (finished, stopped) = oneshot::channel();
    let mut child = {
        let mut state = pool.0.lock().unwrap();
        if state.in_use(&root) || state.active.contains_key(&key) {
            return Err("该账号目录正在使用，请检查其他标签。".into());
        }
        let child = server(&root)?
            .spawn()
            .map_err(|_| "无法启动 Codex 服务，请检查客户端安装。")?;
        state.active.insert(
            key.clone(),
            Active {
                epoch: epoch.clone(),
                tx,
                home: root.clone(),
                stopped,
            },
        );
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
        drop(input);
        if !matches!(
            timeout(Duration::from_millis(700), child.wait()).await,
            Ok(Ok(_))
        ) {
            let _ = child.kill().await;
        }
        let _ = finished.send(());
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

fn valid_options(params: &Value, fields: &[&str]) -> bool {
    params
        .as_object()
        .is_some_and(|p| p.keys().all(|k| fields.contains(&k.as_str())))
        && ["model", "effort"].iter().all(|name| {
            params.get(*name).is_none_or(|v| {
                v.as_str().is_some_and(|s| {
                    !s.trim().is_empty() && s.len() <= 256 && !s.contains(char::is_control)
                })
            })
        })
}

fn allowed_request(data: &Value) -> bool {
    let params = &data["params"];
    match data["method"].as_str() {
        Some(
            "initialize"
            | "initialized"
            | "account/read"
            | "account/rateLimits/read"
            | "thread/read"
            | "turn/interrupt",
        ) => true,
        Some("thread/list") => params["currentAccountOnly"] == true,
        Some("thread/unsubscribe") => {
            valid_options(params, &["threadId"]) && params["threadId"].is_string()
        }
        Some("windowsSandbox/readiness" | "account/usage/read") => valid_options(params, &[]),
        Some("model/list") => {
            valid_options(params, &["includeHidden", "cursor", "limit"])
                && params["includeHidden"] == false
        }
        Some("thread/start" | "thread/fork" | "thread/resume") => {
            if params.get("ephemeral").is_some()
                && (data["method"] != "thread/start"
                    || params["ephemeral"] != true
                    || params.get("threadId").is_some())
            {
                return false;
            }
            valid_options(
                params,
                &[
                    "threadId",
                    "ephemeral",
                    "cwd",
                    "sandbox",
                    "approvalPolicy",
                    "approvalsReviewer",
                    "model",
                ],
            ) && matches!(
                params["sandbox"].as_str(),
                Some("read-only" | "workspace-write")
            ) && params["approvalPolicy"] == "on-request"
                && params["approvalsReviewer"] == "user"
        }
        Some("turn/start") => {
            valid_options(params, &["threadId", "input", "model", "effort"])
                && params["threadId"].is_string()
                && params["input"].is_array()
        }
        None => {
            data.get("id").is_some()
                && (data.get("result").is_some() || data.get("error").is_some())
        }
        _ => false,
    }
}

#[cfg(test)]
mod request_tests {
    use super::*;
    #[test]
    fn transient_work_never_forks_or_resumes_a_stored_thread() {
        let mut req = json!({"method":"thread/start","params":{"ephemeral":true,"cwd":"D:/work","sandbox":"read-only","approvalPolicy":"on-request","approvalsReviewer":"user"}});
        assert!(allowed_request(&req));
        req["params"]["ephemeral"] = json!(false);
        assert!(!allowed_request(&req));
        req["params"]["ephemeral"] = json!(true);
        req["params"]["threadId"] = json!("stored");
        assert!(!allowed_request(&req));
        for method in ["thread/resume", "thread/fork"] {
            req["method"] = json!(method);
            assert!(!allowed_request(&req));
        }
    }
    #[test]
    fn only_account_wide_usage_is_accepted() {
        assert!(allowed_request(
            &json!({"method":"account/usage/read","params":{}})
        ));
        for params in [
            json!({"threadId":"other"}),
            json!({"accountId":"other"}),
            json!({"cwd":"elsewhere"}),
            Value::Null,
        ] {
            assert!(!allowed_request(
                &json!({"method":"account/usage/read","params":params})
            ));
        }
    }
    #[test]
    fn selection_keeps_sandbox_and_identity_guards() {
        assert!(allowed_request(
            &json!({"method":"model/list","params":{"limit":80,"includeHidden":false,"cursor":"next"}})
        ));
        assert!(!allowed_request(
            &json!({"method":"model/list","params":{"includeHidden":true}})
        ));
        assert!(!allowed_request(
            &json!({"method":"thread/list","params":{"currentAccountOnly":false}})
        ));
        let mut resume = json!({"method":"thread/resume","params":{"threadId":"same","model":"example","cwd":"D:/work","sandbox":"read-only","approvalPolicy":"on-request","approvalsReviewer":"user"}});
        assert!(allowed_request(&resume));
        resume["params"]["config"] = json!({});
        assert!(!allowed_request(&resume));
    }
    #[test]
    fn only_turn_model_and_effort_can_override_defaults() {
        let start = json!({"method":"turn/start","params":{"threadId":"same","input":[],"model":"test","effort":"high"}});
        assert!(allowed_request(&start));
        for (key, value) in [
            ("sandboxPolicy", json!("dangerFullAccess")),
            ("approvalPolicy", json!("never")),
            ("cwd", json!("C:/")),
            ("model", json!(null)),
            ("effort", json!({})),
        ] {
            let mut invalid = start.clone();
            invalid["params"][key] = value;
            assert!(!allowed_request(&invalid));
        }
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
        .filter(|entry| entry.epoch == epoch)
        .map(|entry| entry.tx.clone())
        .ok_or("连接已失效")?;
    if !allowed_request(&data) {
        return Err("不支持该请求".into());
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

fn save_trace(path: &Path, data: &str) -> Result<(), String> {
    use std::io::Write;
    if !path
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("json"))
    {
        return Err("请选择 .json 文件名".into());
    }
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .map_err(|_| "无法创建日志，请选择新文件名和可写目录")?;
    file.write_all(data.as_bytes())
        .and_then(|_| file.sync_all())
        .map_err(|_| "写入日志失败，请检查磁盘空间并重试".into())
}

#[tauri::command]
async fn export_trace(data: String) -> Result<bool, String> {
    if data.len() > 1_048_576
        || !serde_json::from_str::<Value>(&data).is_ok_and(|v| v["events"].is_array())
    {
        return Err("日志内容无效或超过大小限制".into());
    }
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    let Some(file) = rfd::AsyncFileDialog::new()
        .set_title("导出续聊日志")
        .add_filter("JSON", &["json"])
        .set_file_name(format!("CodexHub-session-{stamp}.json"))
        .save_file()
        .await
    else {
        return Ok(false);
    };
    let path = file.path().to_owned();
    tokio::task::spawn_blocking(move || save_trace(&path, &data))
        .await
        .map_err(|_| "导出日志失败".to_string())??;
    Ok(true)
}

#[test]
fn trace_export_preserves_utf8_and_never_replaces_existing_files() {
    let name = format!("hub-trace-{}", std::process::id());
    let path = std::env::temp_dir().join(name).with_extension("json");
    assert!(save_trace(&path.with_extension("exe"), "x").is_err());
    save_trace(&path, "续聊").unwrap();
    assert!(save_trace(&path, "overwrite").is_err());
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "续聊");
    std::fs::remove_file(path).unwrap();
}

fn main() {
    tauri::Builder::default()
        .manage(Pool::default())
        .manage(desktop::Instances::default())
        .invoke_handler(tauri::generate_handler![
            connect,
            disconnect,
            folder,
            separate_projects,
            packet,
            memory_mode,
            #[cfg(windows)]
            draft_crypto::protect_draft,
            #[cfg(windows)]
            draft_crypto::restore_draft,
            #[cfg(windows)]
            draft_crypto::protect_relay,
            #[cfg(windows)]
            draft_crypto::restore_relay,
            export_trace,
            desktop::open_native,
            desktop::open_skydive,
            desktop::native_status,
            desktop::control_native,
            auth::sign_in,
            auth::cancel_sign_in,
            auth::check_import,
            auth::home_missing
        ])
        .run(tauri::generate_context!())
        .expect("无法启动 Codex Hub");
}
