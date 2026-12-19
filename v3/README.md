# Codex Hub 3.0 Alpha 3

Windows x64 桌面工作台。此目录独立于经典版和 `next/`，无需迁移 2.0.3 配置。Rust 管理每个账号的 Codex app-server 子进程，Tauri 2 提供本机窗口和目录选择，React 负责会话视图。

## 在另一台 Windows 主机启动

准备 Node.js 22.12+ 或 24、Rust stable MSVC、Visual Studio 2022 Build Tools 的“使用 C++ 的桌面开发”工作负载及 Windows SDK、WebView2 Runtime，以及支持 app-server 的 codex.exe。可使用官方桌面版的本地二进制或把 codex.exe 所在目录加入 PATH。仅有 codex.cmd 的环境需要另外提供 exe。

在仓库根目录执行以下命令。

```powershell
git pull --ff-only origin main
Set-Location v3
npm.cmd ci
npm.cmd run desktop
```

开发启动使用本机 1420 端口。单独运行 Vite 无法访问账号和文件夹。运行 `npm.cmd run installer` 可生成当前用户安装的简体中文 NSIS 安装包，默认输出在 `src-tauri/target/release/bundle/nsis/`。安装包未签名，测试机仍需 Codex CLI 和各账号的登录配置。

## Alpha 3 回归检查

在 `v3/` 目录运行 `npm.cmd test` 和 `cargo test --locked --manifest-path src-tauri/Cargo.toml`。前端测试用模拟消息校验会话状态，无需登录。请在 Windows 测试机重点验证以下行为。

- 账号断开后，当前和缓存的会话都恢复只读，其他账号不受影响。
- 审批回复发送失败时，若连接仍有效，可对原请求重试。等待回复写入期间会禁用审批按钮。
- 未选项目时按 Ctrl+N 保留原草稿。所选项目已有草稿时，侧栏可找回未选项目的草稿。
- 发送消息或发送失败后恢复草稿时，保留原有缩进和空行。

## 账号与工作目录

- A 和 B 默认指向用户目录中的 `.codex` 和 `.codex-second`。首次点击连接才启动服务。可用左侧加号选择更多已登录的 CODEX_HOME 目录。账号管理支持改名、断开和移除，移除不删除目录。
- 使用 Codex CLI 在各自的 CODEX_HOME 下事先完成 ChatGPT 登录。工作台不要求粘贴令牌。账号名、目录和主题保存在 WebView 本地存储，草稿仅在内存中。历史记录由 Codex 自行管理。
- 不同账号共享当前 Windows 用户的文件权限。请避免同时编辑相同的文件。新会话和重新打开的历史默认只读，确需修改才切到“项目可写”。审批前核对账号、命令和目录。
- Ctrl+O 选择项目，Ctrl+N 进入当前目录的新会话，Ctrl+Tab 切换账号。每账号同时处理一项任务。切换标签不停止后台任务。搜索覆盖已加载记录，可继续加载更早历史。
- 外部会话首次发送会创建副本，项目文件仍指向原目录。本次启动中创建的会话可继续使用。退出重开后再次续聊会按外部会话处理。网络或进程中断后先查看历史再决定是否重发。

## 验收建议

1. 连接 A 和 B，验证身份、套餐、主额度窗口剩余百分比及项目历史。重复连接同一 ChatGPT 邮箱应被拦截。移除额外标签后确认原目录仍存在。
2. 用临时项目在 A 输入草稿，打开旧会话，返回同项目的新会话。切换 B 再切回 A，确认草稿和搜索条件独立。
3. 在只读模式发送文本任务，检查流式输出、Markdown、复制、停止、后台完成标记及错误提示。检查外部会话的原始记录未被追加。
4. 在独立测试目录验证项目可写、审批拒绝和本轮改动。关闭窗口时有草稿或正在运行的任务应出现确认提示。
5. 检查浅色与深色、窄窗口、长代码块和中文输入法回车。

## 范围

当前支持文本会话。暂未实现内置登录、自动换号、分屏、托盘驻留、图片附件或跨设备同步。历史列表按 Codex 返回的 cwd 分组。账号登录状态改变后需重连，身份不一致时需重启。客户端协议变动可能影响兼容性。

交互参考 [Orca 的账号切换](https://github.com/stablyai/orca/blob/main/docs/site/content/docs/agents/codex-hot-swap.mdx) 和 [T3 Code](https://github.com/pingdotgg/t3code) 的项目会话组织。图标复用本仓库 Next 资源。
