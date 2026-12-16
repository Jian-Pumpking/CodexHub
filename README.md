# Codex Hub

Windows 双账号标签工作台。用蓝色 **A 主账号** 和绿色 **B 副账号** 区分两个桌面窗口，点击标签切换，或把两个窗口左右并排。

![深色标签栏](tabs0.png)
![浅色标签栏](tabs1.png)

## 下载与使用

[下载 Windows x64 安装版](https://github.com/Jian-Pumpking/CodexHub/releases/download/v1.0.0/CodexHub-Setup-1.0.0-x64.exe) · [下载免安装版](https://github.com/Jian-Pumpking/CodexHub/releases/download/v1.0.0/CodexHub-Portable-1.0.0-x64.zip) · [版本和 SHA-256 校验值](https://github.com/Jian-Pumpking/CodexHub/releases/latest)

1. 需要 64 位 Windows 10 或 11、.NET Framework 4.8 和兼容的 Microsoft Store 版 Codex 桌面应用。先确认官方客户端能正常启动。此工具在 Windows 10 x64 上开发。
2. 运行安装包，或将免安装包完整解压后启动 `CodexHub.exe`。安装包只为当前用户安装，不需要管理员权限。文件未做数字签名，下载后可使用 PowerShell 的 `Get-FileHash` 核对 SHA-256。
3. 工作台优先连接已打开的窗口。首次点击 B 时会创建独立目录，请在官方客户端登录副账号。先确认两个窗口各自的账号，再开始工作。
4. 右侧齿轮打开管理面板，可切换深色、浅色、跟随系统，或关闭快捷键。右键标签栏或托盘图标可以退出管理器并还原窗口。

| 快捷键 | 操作 |
| --- | --- |
| Ctrl + Alt + 1 | 切换到 A 主账号 |
| Ctrl + Alt + 2 | 切换到 B 副账号 |
| Ctrl + Alt + 3 | 单窗和分屏之间切换 |

## 工作原理与限制

这是独立开发的非官方窗口管理工具，与 OpenAI 无隶属关系。下载包仅包含工作台、图标和使用说明。它使用 Windows 窗口接口排列两个独立客户端。任务栏仍会显示两个客户端预览，手动最大化后可重新打开工作台恢复标签栏。

- 支持的包族为 `OpenAI.Codex_2p2nqsd0c76g0`，副账号使用 `chatgpt-desktop.exe` 执行别名、`CODEX_HOME` 和独立用户数据目录。客户端更新可能改变启动方式。若两个窗口显示同一账号，请停止在副窗口操作并确认客户端兼容性。
- A 沿用默认配置。B 使用 `%USERPROFILE%\.codex-second` 和 `%LOCALAPPDATA%\CodexProfiles\Second\web-data`。工作台偏好存放于 `%LOCALAPPDATA%\CodexProfiles\Hub`。
- 工作台用进程参数区分窗口，无法核实当前登录身份。它会只读检查本机项目索引和技能目录，显示两边匹配项的数量。不会自动同步项目、聊天或登录信息。
- 两个窗口使用同一个 Windows 用户，拥有相同的本地文件访问权限。请避免同时改写同一份文件。分屏受屏幕宽度和客户端最小尺寸限制。

## 从源码构建

在项目目录使用 Windows PowerShell 运行 `.\build.ps1`。脚本调用系统自带的 .NET Framework 64 位 C# 编译器，在 `dist` 下生成安装程序、免安装 ZIP 和 SHA256SUMS.txt。无需下载第三方依赖。

- [Hub.cs](Hub.cs) 包含窗口识别、标签栏、分屏、主题、快捷键和托盘菜单。
- [Setup.cs](Setup.cs) 将嵌入的三个文件解压到当前用户的程序目录，已有的同名桌面快捷方式会保留。
- [使用说明](使用说明.txt) 包含日常操作和卸载方法。卸载工作台无需删除账号目录。

