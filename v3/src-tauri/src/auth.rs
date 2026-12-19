use crate::{same, server, Pool};
use serde_json::{json, Value};
use std::{
    env,
    path::{Path, PathBuf},
};
use tauri::State;
use tokio::{
    io::{AsyncBufRead, AsyncBufReadExt, AsyncWrite, AsyncWriteExt, BufReader, Lines},
    sync::oneshot,
    time::{timeout, Duration},
};

pub struct Pending {
    pub home: PathBuf,
    ticket: String,
    cancel: Option<oneshot::Sender<()>>,
}

impl crate::Registry {
    fn cancel_login(&mut self, ticket: String) {
        if let Some(login) = self.login.as_mut() {
            if login.ticket == ticket {
                if let Some(sender) = login.cancel.take() {
                    let _ = sender.send(());
                }
            }
        } else {
            // A synchronous cancel may arrive before Tauri polls sign_in.
            self.cancelled_ticket = Some(ticket);
        }
    }

    fn begin_login(&mut self, pending: Pending) -> Result<(), String> {
        if self.cancelled_ticket.take().as_ref() == Some(&pending.ticket) {
            return Err("已取消登录".into());
        }
        if self.login.is_some() {
            return Err("另一个账号正在登录，请先完成或取消。".into());
        }
        if self.in_use(&pending.home) {
            return Err("该账号目录正在使用，请先断开对应标签。".into());
        }
        self.login = Some(pending);
        Ok(())
    }
}

fn managed(home: &str) -> bool {
    matches!(home, "~/.codex" | "~/.codex-second")
        || home
            .strip_prefix("~/.codex-hub/accounts/")
            .is_some_and(|id| {
                id.len() == 36
                    && id.bytes().enumerate().all(|(i, b)| {
                        if matches!(i, 8 | 13 | 18 | 23) {
                            b == b'-'
                        } else {
                            b.is_ascii_hexdigit()
                        }
                    })
            })
}

pub fn resolve(home: &str) -> Result<PathBuf, String> {
    if managed(home) {
        let profile = env::var_os("USERPROFILE").ok_or("无法识别 Windows 用户目录")?;
        Ok(PathBuf::from(profile).join(&home[2..]))
    } else if Path::new(home).is_absolute() {
        Ok(PathBuf::from(home))
    } else {
        Err("请选择有效的账号目录".into())
    }
}

#[tauri::command]
pub fn home_missing(home: String) -> bool {
    managed(&home) && resolve(&home).is_ok_and(|p| matches!(p.try_exists(), Ok(false)))
}

#[tauri::command]
pub fn check_import(home: String, existing: Vec<String>) -> Result<(), String> {
    let path = resolve(&home)?;
    if !path.is_dir() {
        return Err("所选目录不存在".into());
    }
    for saved in existing {
        if let Ok(previous) = resolve(&saved) {
            if same(&path, &previous) {
                return Err("此目录已有账号标签，请从账号列表直接连接。".into());
            }
        }
    }
    Ok(())
}

fn trusted_url(raw: &str) -> Result<tauri::Url, String> {
    let url = tauri::Url::parse(raw).map_err(|_| "登录链接格式异常")?;
    if url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
        || !matches!(
            url.host_str(),
            Some("auth.openai.com" | "chatgpt.com" | "auth0.openai.com")
        )
    {
        return Err("登录地址并非受支持的 OpenAI 官方授权页，已停止。".into());
    }
    Ok(url)
}

#[cfg(windows)]
fn open_browser(url: &tauri::Url) -> Result<(), String> {
    #[link(name = "shell32")]
    extern "system" {
        fn ShellExecuteW(
            hwnd: isize,
            verb: *const u16,
            file: *const u16,
            args: *const u16,
            dir: *const u16,
            show: i32,
        ) -> isize;
    }
    let verb: Vec<_> = "open\0".encode_utf16().collect();
    let link: Vec<_> = url.as_str().encode_utf16().chain([0]).collect();
    // SAFETY: both UTF-16 strings are NUL-terminated for this synchronous call.
    // Pass the validated URL directly, never through a shell command string.
    let code = unsafe {
        ShellExecuteW(
            0,
            verb.as_ptr(),
            link.as_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            1,
        )
    };
    if code > 32 {
        Ok(())
    } else {
        Err("无法打开默认浏览器，请检查 Windows 默认浏览器设置。".into())
    }
}

#[cfg(not(windows))]
fn open_browser(_: &tauri::Url) -> Result<(), String> {
    Err("当前版本仅支持 Windows。".into())
}

async fn send(input: &mut (impl AsyncWrite + Unpin), msg: Value) -> Result<(), String> {
    let mut bytes = msg.to_string().into_bytes();
    bytes.push(b'\n');
    input
        .write_all(&bytes)
        .await
        .map_err(|_| "无法写入登录服务".into())
}

async fn read(output: &mut Lines<impl AsyncBufRead + Unpin>) -> Result<Value, String> {
    let line = output
        .next_line()
        .await
        .map_err(|_| "无法读取登录结果")?
        .ok_or("登录服务已退出，请重试")?;
    serde_json::from_str(&line).map_err(|_| "登录服务响应无效，请检查 Codex 版本".into())
}

async fn reply(output: &mut Lines<impl AsyncBufRead + Unpin>, id: u32) -> Result<Value, String> {
    loop {
        let mut m = read(output).await?;
        if m["id"] == id && m.get("method").is_none() {
            if m.get("error").is_some() {
                return Err("无法发起 ChatGPT 登录，请检查 Codex 版本和登录策略，或关闭其他登录窗口后重试。".into());
            }
            return Ok(m["result"].take());
        }
    }
}

fn verified_email(result: &Value) -> Result<String, String> {
    let account = &result["account"];
    account["email"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty() && account["type"] == "chatgpt")
        .map(str::to_owned)
        .ok_or_else(|| "授权后未能确认 ChatGPT 邮箱，请重新登录。".into())
}

// Only this short-lived app-server handles OAuth. Login URLs and credentials
// never cross the Tauri event bus or enter the profile store.
async fn authorize(
    home: &Path,
    input: &mut (impl AsyncWrite + Unpin),
    output: &mut Lines<impl AsyncBufRead + Unpin>,
    cancel: &mut oneshot::Receiver<()>,
    open: impl FnOnce(&tauri::Url) -> Result<(), String>,
) -> Result<String, String> {
    let start = async {
        send(input,json!({"id":0,"method":"initialize","params":{"clientInfo":{"name":"codex_hub","title":"Codex Hub","version":env!("CARGO_PKG_VERSION")}}})).await?;
        let init = reply(output, 0).await?;
        if !init["codexHome"]
            .as_str()
            .is_some_and(|s| same(home, Path::new(s)))
        {
            return Err("登录目录与所选账号不一致，已停止。".to_owned());
        }
        send(input, json!({"method":"initialized","params":{}})).await?;
        send(
            input,
            json!({"id":1,"method":"account/login/start","params":{"type":"chatgpt"}}),
        )
        .await?;
        reply(output, 1).await
    };
    let response = tokio::select! {
        biased;
        _ = &mut *cancel => return Err("已取消登录".into()),
        result = timeout(Duration::from_secs(35),start) => result.map_err(|_|"启动登录超时，请重试。")??,
    };
    let id = response["loginId"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or("缺少登录标识")?;
    if response["type"] != "chatgpt" {
        return Err("登录方式不匹配".into());
    }
    let url = trusted_url(response["authUrl"].as_str().unwrap_or_default())?;
    open(&url)?;
    let complete = async {
        loop {
            let event = read(output).await?;
            if event["method"] != "account/login/completed" || event["params"]["loginId"] != id {
                continue;
            }
            if event["params"]["success"] != true {
                return Err("授权未完成，请重新登录。".to_owned());
            }
            send(
                input,
                json!({"id":3,"method":"account/read","params":{"refreshToken":false}}),
            )
            .await?;
            let result = timeout(Duration::from_secs(15), reply(output, 3))
                .await
                .map_err(|_| "授权后确认邮箱超时，请重试。")??;
            return verified_email(&result);
        }
    };
    let reason = tokio::select! {
        biased;
        _=cancel=>"已取消登录",
        result=timeout(Duration::from_secs(300),complete)=>match result {
            Ok(status)=>return status,
            Err(_)=>"登录等待超过 5 分钟，请重新登录。",
        }
    };
    let _ = timeout(
        Duration::from_secs(1),
        send(
            input,
            json!({"id":2,"method":"account/login/cancel","params":{"loginId":id}}),
        ),
    )
    .await;
    Err(reason.into())
}

#[tauri::command]
pub fn cancel_sign_in(pool: State<Pool>, ticket: String) {
    pool.0.lock().unwrap().cancel_login(ticket);
}

#[tauri::command]
pub async fn sign_in(
    pool: State<'_, Pool>,
    home: String,
    ticket: String,
) -> Result<String, String> {
    let root = resolve(&home)?;
    if !root.is_dir() {
        if !managed(&home) {
            return Err("导入目录不存在，请重新选择。".into());
        }
        std::fs::create_dir_all(&root).map_err(|_| "无法创建独立的账号目录")?;
    }
    let (tx, mut rx) = oneshot::channel();
    {
        let mut state = pool.0.lock().unwrap();
        state.begin_login(Pending {
            home: root.clone(),
            ticket,
            cancel: Some(tx),
        })?;
    }
    let result = async {
        let mut child = server(&root)?
            .spawn()
            .map_err(|_| "无法启动 Codex 登录服务")?;
        let mut input = child.stdin.take().unwrap();
        let mut output = BufReader::new(child.stdout.take().unwrap()).lines();
        let result = authorize(&root, &mut input, &mut output, &mut rx, open_browser).await;
        drop(input);
        // Successful logins have already been persisted by the CLI. Give it
        // time to close the callback server before starting the live session.
        if !matches!(
            timeout(Duration::from_secs(2), child.wait()).await,
            Ok(Ok(_))
        ) {
            let _ = child.kill().await;
        }
        result
    }
    .await;
    pool.0.lock().unwrap().login = None;
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::runtime::Builder;

    #[test]
    fn only_managed_homes_may_be_created() {
        assert!(managed("~/.codex-second"));
        assert!(managed(
            "~/.codex-hub/accounts/57fb1210-aedf-4534-bfa8-a053c0f42d61"
        ));
        for p in [
            "~/.codex-second/../.codex",
            "~/.codex-hub/accounts/../../other",
            r"C:\Other",
            "../profile",
        ] {
            assert!(!managed(p));
        }
        assert!(resolve("~/other").is_err());
    }

    #[test]
    fn accepts_only_official_https_links() {
        assert!(trusted_url("https://auth.openai.com/oauth/authorize?test=1").is_ok());
        assert!(trusted_url("https://chatgpt.com/").is_ok());
        for url in [
            "file:///C:/example",
            "http://auth.openai.com/",
            "https://auth.openai.com.example.test/",
            "https://user@chatgpt.com/",
            "https://localhost/",
            "https://chatgpt.com:444/",
        ] {
            assert!(trusted_url(url).is_err());
        }
    }

    #[test]
    fn registry_recognizes_same_folder_by_alias() {
        let root = std::env::current_dir().unwrap();
        let mut state = crate::Registry::default();
        state.active.insert(
            "a".into(),
            crate::Active {
                epoch: "epoch".into(),
                tx: tokio::sync::mpsc::channel(1).0,
                home: root.clone(),
                stopped: oneshot::channel().1,
            },
        );
        assert!(state.in_use(&root.join("src").join("..")));
        assert!(!state.in_use(&root.join("src")));
    }

    #[test]
    fn cancel_before_start_applies_only_to_one_attempt() {
        let mut state = crate::Registry::default();
        let pending = |ticket: &str| Pending {
            home: std::env::current_dir().unwrap(),
            ticket: ticket.into(),
            cancel: None,
        };
        state.cancel_login("first".into());
        assert!(state.begin_login(pending("first")).is_err());
        assert!(state.login.is_none());
        assert!(state.begin_login(pending("second")).is_ok());
        state.cancel_login("first".into());
        assert_eq!(state.login.unwrap().ticket, "second");
    }

    #[test]
    fn rejects_unconfirmed_login_identity() {
        for account in [
            Value::Null,
            json!({"type":"apikey","email":"a@example.test"}),
            json!({"type":"chatgpt","email":" "}),
        ] {
            assert!(verified_email(&json!({"account":account})).is_err());
        }
    }

    fn simulate(
        wrong_root: bool,
        cancel: bool,
        success: bool,
    ) -> (Result<String, String>, bool, String) {
        let root = std::env::current_dir().unwrap();
        let events = [
            json!({"id":0,"result":{"codexHome":if wrong_root {root.join("src")} else {root.clone()}}}),
            json!({"id":1,"result":{"loginId":"expected","type":"chatgpt","authUrl":"https://auth.openai.com/oauth/authorize"}}),
            json!({"method":"account/updated","params":{"authMode":"chatgpt"}}),
            json!({"method":"account/login/completed","params":{"loginId":"other","success":!success}}),
            json!({"method":"account/login/completed","params":{"loginId":"expected","success":success}}),
            json!({"id":3,"result":{"account":{"type":"chatgpt","email":"b@example.test"}}}),
        ];
        let stream = events
            .iter()
            .map(|e| e.to_string())
            .collect::<Vec<_>>()
            .join("\n");
        let mut lines = BufReader::new(stream.as_bytes()).lines();
        let mut input = Vec::new();
        let (tx, mut rx) = oneshot::channel();
        let mut tx = Some(tx);
        let mut opened = false;
        let result = Builder::new_current_thread()
            .enable_time()
            .build()
            .unwrap()
            .block_on(authorize(&root, &mut input, &mut lines, &mut rx, |_| {
                opened = true;
                if cancel {
                    let _ = tx.take().unwrap().send(());
                }
                Ok(())
            }));
        (result, opened, String::from_utf8(input).unwrap())
    }
    #[test]
    fn different_home_never_opens_browser() {
        let (result, opened, wire) = simulate(true, false, true);
        assert!(result.is_err() && !opened && !wire.contains("account/login/start"));
    }
    #[test]
    fn login_matches_callback_even_after_account_notification() {
        let (result, opened, wire) = simulate(false, false, true);
        assert!(opened && wire.contains("account/login/start") && wire.contains("account/read"));
        assert_eq!(result.unwrap(), "b@example.test");
        assert!(simulate(false, false, false).0.is_err());
    }
    #[test]
    fn cancellation_invalidates_matching_login() {
        let (result, opened, wire) = simulate(false, true, true);
        assert!(
            result.is_err()
                && opened
                && wire.contains("account/login/cancel")
                && wire.contains("expected")
        );
    }
}
