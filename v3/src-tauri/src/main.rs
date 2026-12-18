#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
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
    sync::mpsc,
};

type Tx = mpsc::Sender<Value>;
#[derive(Default)]
struct Pool(Mutex<HashMap<String, (String, Tx)>>);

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
    matches!((a.canonicalize(),b.canonicalize()),(Ok(x),Ok(y)) if x==y)
}

#[tauri::command]
async fn folder() -> Option<String> {
    rfd::AsyncFileDialog::new()
        .pick_folder()
        .await
        .map(|p| p.path().to_string_lossy().into_owned())
}

#[tauri::command]
fn disconnect(pool: State<Pool>, key: String) {
    pool.0.lock().unwrap().remove(&key);
}

#[tauri::command]
async fn connect(
    app: AppHandle,
    pool: State<'_, Pool>,
    key: String,
    epoch: String,
    home: String,
) -> Result<(), String> {
    let profile = PathBuf::from(env::var_os("USERPROFILE").ok_or("缺少 USERPROFILE")?);
    let root = if home.starts_with("~/") {
        profile.join(&home[2..])
    } else {
        PathBuf::from(home)
    };
    if !root.is_absolute() || !root.is_dir() {
        return Err("账号目录不存在，请先使用 Codex CLI 在该目录登录".into());
    }
    let mut cmd = Command::new(locate()?);
    cmd.args(["app-server", "--listen", "stdio://"])
        .env("CODEX_HOME", &root)
        .current_dir(profile)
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
    let mut child = cmd.spawn().map_err(|e| e.to_string())?;
    let mut input = child.stdin.take().unwrap();
    let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
    let (tx, mut rx) = mpsc::channel::<Value>(64);
    pool.0
        .lock()
        .unwrap()
        .insert(key.clone(), (epoch.clone(), tx));
    tauri::async_runtime::spawn(async move {
        let emit = |msg: Value| {
            let _ = app.emit("codex", json!({"key":key,"epoch":epoch,"msg":msg}));
        };
        let mut reason = "连接已断开，请重新连接并核对历史";
        let mut initialized = false;
        loop {
            tokio::select! {
                packet = rx.recv() => {
                    let Some(packet) = packet else { break };
                    if !initialized && (packet["method"] != "initialize" || packet["id"] != 0) {
                        break;
                    }
                    let mut bytes = packet.to_string().into_bytes();
                    bytes.push(b'\n');
                    if input.write_all(&bytes).await.is_err() { break }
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
                    if msg["method"] == "account/updated" && initialized {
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
    Ok(())
}

#[tauri::command]
fn packet(pool: State<Pool>, key: String, epoch: String, data: Value) -> Result<(), String> {
    let guard = pool.0.lock().unwrap();
    let (_, tx) = guard
        .get(&key)
        .filter(|(e, _)| e == &epoch)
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
    tx.try_send(data).map_err(|_| "连接不可用或繁忙".into())
}

fn main() {
    tauri::Builder::default()
        .manage(Pool::default())
        .invoke_handler(tauri::generate_handler![
            connect, disconnect, folder, packet
        ])
        .run(tauri::generate_context!())
        .expect("无法启动 Codex Hub");
}
