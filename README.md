# Codex Hub

**[Codex Hub 3.0 Alpha 27 开发版](v3/README.md)** 在独立的 `v3/` 目录使用 Rust、Tauri 2 和 React 开发。关联两个账号后，统一工作台可自动分发新任务、排队和按原账号续聊。确认跨号接力后，由另一账号临时执行，答复加密保存在本机原会话下。保留双账号分工与汇总、单双栏、Skydive、任务中心、用量统计和续聊日志。本次修复接力断线、跨窗口取消关联、排队误暂停及同目录重选等问题。下方仍为原有版本的使用和下载说明。

在 Windows 上使用两个 Codex 账号。**Next** 在一个窗口内切换主副账号，**经典版** 管理两个独立的官方桌面窗口。两个版本可以并存。

| 版本 | 适合的用法 | 下载 |
| --- | --- | --- |
| **Next 2.0.3 预览版** | 用 A、B 标签同时处理两项文本任务，查看历史、额度和本轮改动 | [Windows x64 免安装包](https://github.com/Jian-Pumpking/CodexHub/releases/download/v2.0.3-preview/CodexHubNext-2.0.3-preview-x64.zip) · [版本说明和校验值](https://github.com/Jian-Pumpking/CodexHub/releases/tag/v2.0.3-preview) |
| **经典版 1.0.0** | 需要官方桌面客户端的图片附件、插件或资料空间 | [安装版](https://github.com/Jian-Pumpking/CodexHub/releases/download/v1.0.0/CodexHub-Setup-1.0.0-x64.exe) · [免安装版](https://github.com/Jian-Pumpking/CodexHub/releases/download/v1.0.0/CodexHub-Portable-1.0.0-x64.zip) |

## Next 2.0.3

![Next 工作台示例，展示返回按钮和跨项目会话列表](next/workbench.png)

### 开始使用

1. 准备 Windows x64、.NET Framework 4.8 和支持 `app-server` 的 `codex.exe`。A 读取 `%USERPROFILE%\.codex`，B 读取 `%USERPROFILE%\.codex-second`。使用双账号前，需要在两个目录下分别完成 ChatGPT 登录。已有经典版双账号配置的用户可以直接复用。
2. 完整解压 Next 的 ZIP，打开 `CodexHubNext.exe`。程序未签名，可用 PowerShell 的 `Get-FileHash` 与发布页上的 SHA-256 对照。无需同时运行经典版。
3. 按 **Ctrl + O** 选择工作文件夹，默认只读。确实需要编辑时，在输入框下方选择“项目可写”。按 **Ctrl + Tab** 切换账号，按 **Ctrl + 3** 并排显示。
4. 点击会话只改变右侧内容。点 **← 返回** 或按 **Alt + ←** 回到列表，项目和搜索条件会保留。点“全部项目”可清除项目筛选。
5. 项目菜单保留指向同一文件夹的不同项目名，按目录显示会话。旧目录可通过“显示历史目录”或搜索找回。在侧栏搜索“连接测试”可以查看默认收起的测试会话。

[项目菜单预览](next/projects.png) · [Next 使用说明](next/使用说明.md) · [Next 源码](next/)

### 数据和兼容性

- 两个账号使用独立登录目录，共用 Windows 用户的文件访问权限。请避免在两个客户端同时编辑同一份文件。首次接着其他客户端创建的会话发送时，Next 会创建会话副本，项目文件仍指向原目录。
- 切换标签不会停止正在运行的任务。任务运行期间关闭窗口会收进托盘。彻底退出时草稿不会写入磁盘。工作台重连或电脑重启可能中断任务。
- 项目菜单会尝试只读加载当前账号的本地项目索引，索引不可用时仍可从近期会话或本地文件夹选择项目。预览版支持文本会话，Codex 协议更新可能影响兼容性。

### 构建

在仓库根目录执行 `.\next\build.ps1` 生成 `next\CodexHubNext.exe`。执行 `.\next\CodexHubNext.exe --ui-test` 可用演示数据验证界面。根目录的 `.\build.ps1` 用于构建经典版。请勿提交登录目录、聊天、真实项目配置或测试日志。

## 设计参考与技术依赖

| 来源 | 借鉴或使用的内容 |
| --- | --- |
| [Orca · stablyai/orca](https://github.com/stablyai/orca) | 参考[多账号管理](https://orca.dev/docs/agents/codex-hot-swap)、[分屏布局](https://orca.dev/docs/model/tabs-panes-splits)和[闲置休眠](https://orca.dev/docs/agents/hibernation)的设计。Next 将账号固定到 A、B 两个标签，只断开空闲的后台连接。 |
| [T3 Code · pingdotgg/t3code](https://github.com/pingdotgg/t3code) · [官网](https://t3.codes/) | 参考项目与会话侧栏、在同一工作区发起任务和查看文件差异的交互，以及界面与执行服务分离的思路。 |
| [OpenAI · Codex App Server](https://developers.openai.com/codex/app-server/) | Next 实际使用的本地通信接口。通过标准输入输出连接 Codex，读取会话和额度、发送消息、接收流式回复与审批请求。 |

本项目以 C# 和 WPF 独立实现 Next 界面。运行 Next 无需安装 Orca 或 T3 Code。本项目与上述团队无隶属关系，也不代表其官方立场。

## 经典版 1.0.0


![深色标签栏](tabs0.png)
![浅色标签栏](tabs1.png)

### 下载与使用

[下载 Windows x64 安装版](https://github.com/Jian-Pumpking/CodexHub/releases/download/v1.0.0/CodexHub-Setup-1.0.0-x64.exe) · [下载免安装版](https://github.com/Jian-Pumpking/CodexHub/releases/download/v1.0.0/CodexHub-Portable-1.0.0-x64.zip) · [版本和 SHA-256 校验值](https://github.com/Jian-Pumpking/CodexHub/releases/tag/v1.0.0)

1. 需要 64 位 Windows 10 或 11、.NET Framework 4.8 和兼容的 Microsoft Store 版 Codex 桌面应用。先确认官方客户端能正常启动。此工具在 Windows 10 x64 上开发。
2. 运行安装包，或将免安装包完整解压后启动 `CodexHub.exe`。安装包只为当前用户安装，不需要管理员权限。文件未做数字签名，下载后可使用 PowerShell 的 `Get-FileHash` 核对 SHA-256。
3. 工作台优先连接已打开的窗口。首次点击 B 时会创建独立目录，请在官方客户端登录副账号。先确认两个窗口各自的账号，再开始工作。
4. 右侧齿轮打开管理面板，可切换深色、浅色、跟随系统，或关闭快捷键。右键标签栏或托盘图标可以退出管理器并还原窗口。

| 快捷键 | 操作 |
| --- | --- |
| Ctrl + Alt + 1 | 切换到 A 主账号 |
| Ctrl + Alt + 2 | 切换到 B 副账号 |
| Ctrl + Alt + 3 | 单窗和分屏之间切换 |

### 工作原理与限制

这是独立开发的非官方窗口管理工具，与 OpenAI 无隶属关系。下载包仅包含工作台、图标和使用说明。它使用 Windows 窗口接口排列两个独立客户端。任务栏仍会显示两个客户端预览，手动最大化后可重新打开工作台恢复标签栏。

- 支持的包族为 `OpenAI.Codex_2p2nqsd0c76g0`，副账号使用 `chatgpt-desktop.exe` 执行别名、`CODEX_HOME` 和独立用户数据目录。客户端更新可能改变启动方式。若两个窗口显示同一账号，请停止在副窗口操作并确认客户端兼容性。
- A 沿用默认配置。B 使用 `%USERPROFILE%\.codex-second` 和 `%LOCALAPPDATA%\CodexProfiles\Second\web-data`。工作台偏好存放于 `%LOCALAPPDATA%\CodexProfiles\Hub`。
- 工作台用进程参数区分窗口，无法核实当前登录身份。它会只读检查本机项目索引和技能目录，显示两边匹配项的数量。不会自动同步项目、聊天或登录信息。
- 两个窗口使用同一个 Windows 用户，拥有相同的本地文件访问权限。请避免同时改写同一份文件。分屏受屏幕宽度和客户端最小尺寸限制。

### 从源码构建

在项目目录使用 Windows PowerShell 运行 `.\build.ps1`。脚本调用系统自带的 .NET Framework 64 位 C# 编译器，在 `dist` 下生成安装程序、免安装 ZIP 和 SHA256SUMS.txt。无需下载第三方依赖。

- [Hub.cs](Hub.cs) 包含窗口识别、标签栏、分屏、主题、快捷键和托盘菜单。
- [Setup.cs](Setup.cs) 将嵌入的三个文件解压到当前用户的程序目录，已有的同名桌面快捷方式会保留。
- [使用说明](使用说明.txt) 包含日常操作和卸载方法。卸载工作台无需删除账号目录。
