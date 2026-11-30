<div align="center">

<img src="src-tauri/icons/128x128.png" width="96" alt="Kovra" />

# Kovra

**为并行开发准备的本地进程管理器**

一份 git 工作树，一套环境：端口自动错开，服务自动连通，进程与日志都在一个窗口里。

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Platform: Windows | macOS](https://img.shields.io/badge/platform-Windows%20%7C%20macOS-0078D4.svg)](https://github.com/Bersulang/kovra/releases)
[![Version](https://img.shields.io/badge/version-1.0.0-green.svg)](CHANGELOG.md)
[![Built with Tauri](https://img.shields.io/badge/built%20with-Tauri%202-FFC131.svg)](https://tauri.app)

**简体中文** | [English](README.en.md) · [官网](https://kovra.link) · [文档](https://kovra.link/docs/) · [下载](https://kovra.link/download/) · [更新日志](https://kovra.link/changelog/)

</div>

![进程总览](docs/screenshots/overview-all.png)

## 为什么做 Kovra

同时推进几个分支时，你大概经历过：前端、后端各开三个终端，端口互相撞车，哪个窗口对应哪个分支全靠记忆，VS Code 关掉后还有进程在后台占着端口。

Kovra 把「一个分支 = 一份 git 工作树 = 一套环境」做成了一等概念。每个环境里的服务自动分到不冲突的端口，彼此之间的地址由 Kovra 在启动时通过环境变量接好；所有进程、日志放在同一个窗口里，不是 Kovra 启动的“幽灵进程”也能找出来、结束或接管。它直接运行你平时用的开发命令，热更新和调试照常，也不需要写 Dockerfile。

## 功能

- **一个工作树一套环境**：几个分支的服务可以同时跑。环境记住的是“每个仓库用哪个目录”，切换分支不会让环境重组或丢失运行状态。
- **端口自动错开**：主环境用项目默认端口，其它环境从默认端口起、步长 10 找空闲端口，分配后一直沿用；也可以手动指定。
- **服务自动连通**：扫描 `.env*`、`vite.config.*`、`application*.yml` 等文件，找出“哪个环境变量指向哪个服务”，启动时设成同一环境里的实际地址。只设置环境变量，不改你的文件。
- **服务就是终端**：每个服务跑在真正的终端里，颜色、进度条、交互式提示都正常，随时可以自己输命令。
- **进程总览与集中日志**：跨环境的进程表一屏看完状态、端口、CPU / 内存；所有输出按时间合并，可按级别筛选、跳转到错误行，也写到磁盘供回看。
- **外部进程**：找出 Kovra 之外启动的相关进程（比如关掉终端后残留的服务），结束它们或接管。
- **接近 IDEA 的 Git 工具**：部分提交、分支图和日志、对比与三方合并、交互式变基、储藏与搁置、远程管理。
- **新建环境一步到位**：创建工作树和分支，复制 `.env` 等被 git 忽略的本地配置，任何一步失败都会回滚。
- **27 种启动方式、8 个语言生态**：Java、Python、JS / TS、Go、.NET、Ruby、PHP、Rust，只读扫描仓库自动匹配命令和端口；没预置的用自定义命令，在命令里写 `{{port}}`。完整列表见 [文档](https://kovra.link/docs/)。
- **进程不残留**：Kovra 退出、崩溃甚至被强杀，它启动的所有进程都会一并结束（Windows 靠作业对象，macOS 靠一个守护进程按进程组收尾）。
- **原生的 Mac 版**：毛玻璃窗口、红绿灯、系统菜单栏和 ⌘ 快捷键，同时支持 Apple 芯片和 Intel。
- **其它**：中文 / 英文界面、浅色 / 深色主题、开机自启、可最小化到托盘（macOS 上是菜单栏）。

<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/svc-running.png" alt="服务页" /><br/><sub>服务页：状态、分支、端口和启停在页头一行</sub></td>
    <td width="50%"><img src="docs/screenshots/logs-page.png" alt="日志页" /><br/><sub>日志页：所有进程的输出合并，按级别筛选</sub></td>
  </tr>
  <tr>
    <td><img src="docs/screenshots/new-env.png" alt="新建环境" /><br/><sub>新建环境：勾选要改的仓库，其余借用主环境</sub></td>
    <td><img src="docs/screenshots/ext-page.png" alt="外部进程" /><br/><sub>外部进程：找出、结束或接管</sub></td>
  </tr>
  <tr>
    <td><img src="docs/screenshots/palette.png" alt="命令面板" /><br/><sub>命令面板 <code>Ctrl+K</code></sub></td>
    <td><img src="docs/screenshots/svc-running-dark.png" alt="深色主题" /><br/><sub>浅色、深色两套主题，终端跟着换配色</sub></td>
  </tr>
</table>

## 下载与安装

支持 **Windows 10 / 11（x64）** 和 **macOS 12 及以上**（Apple 芯片和 Intel 通用）。安装包在 [Releases](https://github.com/Bersulang/kovra/releases) 或官网[下载页](https://kovra.link/download/)。

**Windows**

1. 下载 `Kovra_<版本>_x64-setup.exe`，双击运行。
2. 安装包没有做代码签名，首次运行时 Windows SmartScreen 可能提示“未知发布者”：点「更多信息」，再点「仍要运行」。
3. 只为当前用户安装，不需要管理员权限。系统里没有 WebView2 时，安装程序会自动下载。
4. 卸载：在「设置 → 应用」里卸载 Kovra。勾选「删除应用程序数据」会一并删除 `~/.kovra`。

**macOS**

1. 下载 `Kovra_<版本>_universal.dmg`，打开后把 Kovra 拖进「应用程序」。
2. 安装包还没有经过 Apple 公证，第一次打开时系统会提示“无法验证开发者”：到「系统设置 → 隐私与安全性」，在页面下方点「仍要打开」。也可以在终端执行一次 `xattr -dr com.apple.quarantine /Applications/Kovra.app`。
3. 卸载：退出 Kovra，把「应用程序」里的 Kovra 移到废纸篓。开过开机自启的话，先在 设置 → 通用 里关掉它（或删除 `~/Library/LaunchAgents/dev.kovra.app.plist`）。数据目录 `~/.kovra` 不会自动删除，不再需要时手动删掉。

Kovra 会检查 GitHub Releases 上的新版本（可在 设置 → 通用 里关闭），并原地更新，数据和设置都会保留。

## 快速开始

1. **添加项目**：`Ctrl+K`（macOS 上是 `⌘K`，下同）打开命令面板，选「添加项目」，选一个或多个仓库文件夹（或一个上级文件夹，勾选其中的仓库）。全部识别成功时这一步就结束了。
2. **认识主环境**：各仓库主目录组成的就是主环境，平时直接用，不用设置。
3. **新建环境**：`Ctrl+N`，填环境名，勾选要改的仓库，选基于哪个分支。
4. **启动**：在服务页点「启动」；或选中环境后按 `Ctrl+Shift+S` 启动整个环境。
5. **看日志**：在服务页看单个服务的终端，或在「日志」页里合并查看。

更详细的说明见 [用户文档](https://kovra.link/docs/)。

## 让 AI 编程工具用上 Kovra

`kovra` 命令行让 agent 查看和控制 Kovra 运行的服务：`kovra status` 看状态、端口和地址，`kovra restart <服务> --wait` 让改动生效并等到就绪，`kovra logs <服务> --errors` 看这次运行的错误。在工作树目录里运行，看到的就是这个环境。

同样的能力也以 MCP 服务器提供，例如 `claude mcp add --scope user kovra -- kovra mcp`。Windows 安装时会把 `kovra` 加入 PATH；macOS 版暂时还没有附带命令行。

接入 Codex、Cursor，以及给 `AGENTS.md` 的说明，见 [AI 编程工具](https://kovra.link/docs/ai-agents/)。

## 常见问题

**Kovra 免费吗？** 免费，MIT 许可证开源。

**会修改我的仓库吗？** 识别服务时只读文件。新建环境时才会用 `git worktree` 建工作树和分支，并按你的勾选复制本地配置文件；端口和服务地址只通过环境变量传入。

**和 Docker Compose 有什么不同？** Kovra 直接在本机运行你的开发命令（`npm run dev`、`uvicorn`、`mvn spring-boot:run` 等），不需要 Dockerfile，解决的是多个分支同时运行的问题。它不管理数据库等基础设施的启停。

**识别不了我的技术栈怎么办？** 在服务设置里选「自定义命令」，在命令中端口号的位置写 `{{port}}`，Kovra 启动时换成该环境自己的端口。

**数据存在哪里？** 默认在 `~/.kovra`（可用环境变量 `KOVRA_HOME` 改变）：设置、项目文件（可直接编辑的 YAML）和服务日志。备份或迁移复制整个目录即可。

**能在 macOS / Linux 上用吗？** Windows 和 macOS 都有正式版本。Linux 版暂未发布。

**端口被占用怎么办？** 启动前会检查端口是否空闲。可以在总览里结束占用它的进程，或者在服务页改用另一个端口。更多问题见 [常见问题与故障排查](https://kovra.link/docs/faq/)。

## 从源码构建

需要 Node.js（LTS）、Rust（stable）、git，以及 Windows 上的 [Tauri 前置依赖](https://tauri.app/start/prerequisites/)（Visual Studio C++ Build Tools、WebView2）。

```bash
npm install
npm run dev:app            # 开发模式：数据放在 ~/.kovra-dev，不碰安装版的 ~/.kovra
npm run tauri build        # 发布版：Windows NSIS 安装包，产物在 src-tauri/target/release/bundle/
```

macOS 上只需要 Xcode 命令行工具（`xcode-select --install`）、Node.js（≥ 22.18，`npm run test:logic` 直接运行 .ts）和 Rust（`brew install rustup && rustup default stable`）。`npm run tauri build` 产出 `Kovra.app` 和 `.dmg`；通用版（Apple 芯片 + Intel）加 `-- --target universal-apple-darwin`。Mac 版的窗口外观（玻璃、红绿灯、菜单栏）在 `src/mac.css`、`src/lib/platform.ts` 和 `src-tauri/src/macos.rs`。

提 PR 前要跑的检查见 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 参与贡献

欢迎 issue 和 PR。开发环境、项目结构、检查清单和提交规范都写在 [CONTRIBUTING.md](CONTRIBUTING.md)；安全问题请按 [SECURITY.md](SECURITY.md) 私下报告。

## 许可证

[MIT](LICENSE) © 2026 Bersulang

## 致谢

Kovra 站在这些项目的肩膀上：[Tauri](https://tauri.app)、[React](https://react.dev)、[xterm.js](https://xtermjs.org)、[Lucide](https://lucide.dev)。
