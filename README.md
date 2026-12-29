<div align="center">

<img src="src-tauri/icons/128x128.png" width="96" alt="Kovra" />

# Kovra

**本地开发服务的管理工具**

主目录和每个 git 工作树里的服务，都在一个窗口里启动、停止、看输出。端口自动错开，几个分支可以同时跑。

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Platform: Windows | macOS](https://img.shields.io/badge/platform-Windows%20%7C%20macOS-0078D4.svg)](https://github.com/Bersulang/kovra/releases)
[![Built with Tauri](https://img.shields.io/badge/built%20with-Tauri%202-FFC131.svg)](https://tauri.app)

**简体中文** | [English](README.en.md) · [官网](https://kovra.link) · [文档](https://kovra.link/docs/) · [下载](https://kovra.link/download/) · [更新日志](https://kovra.link/changelog/)

</div>

![主目录：每个服务的端口、运行时间、内存和 CPU](docs/screenshots/overview.png)

## 为什么做 Kovra

以前同时开两个分支，就要前端、后端各开几个终端，端口互相撞车。现在 AI 编程工具会替你建很多工作树，改完一份，你得把它跑起来看一眼：哪个目录、哪个端口、缺不缺 `.env`、依赖装了没有，每次都要重来一遍。

Kovra 把这些事放在一个窗口里。主目录和工作树各有一页，每个服务一行，点一下就启动；端口、本地配置、依赖和服务之间的地址由它准备好。它直接运行你平时用的开发命令，热更新和调试照常，也不需要写 Dockerfile。

## 功能

- **主目录和工作树各一页**：服务名、端口、运行了多久、内存和 CPU 的走势，一行看完。Codex、Claude Code 建的工作树会自动出现。
- **几个分支同时跑**：每个工作树的服务自动分到空闲端口。端口写死在代码里的服务也能在工作树里跑，启动时会问你要不要先停掉另一份。
- **看到的端口就是真的端口**：程序没有用分给它的端口时，Kovra 会找到它实际监听的那个，并按它显示。
- **点进去就是输出**：请求、报错、警告可以分开看，报错能展开堆栈、打开对应的文件；旁边就是真正的终端，还能运行 `package.json` 里的脚本。
- **服务自动连通**：扫描 `.env*`、`vite.config.*`、`application*.yml` 等文件，找出哪个环境变量指向哪个服务，启动时设成同一个工作树里的实际地址。只设置环境变量，不改你的文件。
- **不是它启动的也认得**：终端、编辑器或 AI 工具启动的服务会照常列出来，写明是谁启动的，可以停掉，或者换成由 Kovra 运行。
- **Git**：按文件或按改动的某一处提交，分支和历史、对比与三方合并、交互式变基、储藏与搁置。
- **新建工作树一步到位**：建好工作树和分支，带上你勾选的本地配置，启动前自动安装缺少的依赖；中途失败会全部还原。
- **27 种启动方式、8 个语言生态**：Java、Python、JS / TS、Go、.NET、Ruby、PHP、Rust，只读扫描仓库，自动找到命令和端口；也可以自己写命令，端口的位置写 `{{port}}`。完整列表见 [文档](https://kovra.link/docs/)。
- **不留残余进程**：Kovra 退出、崩溃甚至被强杀，它启动的所有进程都会一并结束。
- **其它**：中文 / 英文，浅色 / 深色，新版本自动下载，Windows 和 macOS（Apple 芯片与 Intel）。

<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/worktrees.png" alt="工作树" /><br/><sub>工作树：每个工作树里的服务，点一下就启动</sub></td>
    <td width="50%"><img src="docs/screenshots/output.png" alt="输出" /><br/><sub>输出：请求、报错和警告分开看</sub></td>
  </tr>
  <tr>
    <td><img src="docs/screenshots/changes.png" alt="代码更改" /><br/><sub>代码更改：左边的竖条表示会提交，点一下就留下</sub></td>
    <td><img src="docs/screenshots/settings.png" alt="服务设置" /><br/><sub>服务设置：启动命令、端口、环境变量，改完自动保存</sub></td>
  </tr>
</table>

<img src="docs/screenshots/overview-dark.png" alt="深色主题" />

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

Kovra 会检查 GitHub Releases 上的新版本（可在 设置 → 通用 里关闭），有新版本时在后台下载好，左下角出现「重启更新」，点了才会装。数据和设置都会保留。

## 快速开始

1. **添加项目**：点左侧「项目」旁边的「＋」，选一个或多个仓库文件夹（或一个上级文件夹，勾选其中的仓库）。
2. **启动**：打开「主目录」，点一行右边的 ▷；或者点右上角「全部启动」。
3. **看输出**：点那一行。`Esc` 回到列表。
4. **试一份工作树**：打开「工作树」，在要看的那一行点 ▷。还没有的话点「新建工作树」（`Ctrl+N`，macOS 上是 `⌘N`）。
5. **找东西**：`Ctrl+K`（`⌘K`）搜索服务、工作树和操作。

更详细的说明见 [用户文档](https://kovra.link/docs/)。

## 让 AI 编程工具用上 Kovra

`kovra` 命令行让 AI 工具查看和控制 Kovra 运行的服务：`kovra status` 看状态、端口和地址，`kovra restart <服务> --wait` 让改动生效并等到就绪，`kovra logs <服务> --errors` 看这次运行的错误。在工作树目录里运行，看到的就是这个工作树。

同样的能力也以 MCP 服务器提供，例如 `claude mcp add --scope user kovra -- kovra mcp`。Windows 安装时会把 `kovra` 加入 PATH；macOS 版暂时还没有附带命令行。

接入 Codex、Cursor，以及给 `AGENTS.md` 的说明，见 [AI 编程工具](https://kovra.link/docs/ai-agents/)。

## 常见问题

**Kovra 免费吗？** 免费，MIT 许可证开源。

**会修改我的仓库吗？** 识别服务时只读文件。新建工作树时才会用 `git worktree` 建目录和分支，并按你的勾选复制本地配置文件；端口和服务地址只通过环境变量传入。

**和 Docker Compose 有什么不同？** Kovra 直接在本机运行你的开发命令（`npm run dev`、`uvicorn`、`mvn spring-boot:run` 等），不需要 Dockerfile，解决的是多个分支同时运行的问题。它不管理数据库等基础设施的启停。

**识别不了我的技术栈怎么办？** 在服务设置的「启动命令」里选「自己写命令」，端口的位置写 `{{port}}`，启动时会换成这个工作树自己的端口。

**数据存在哪里？** 默认在 `~/.kovra`（可用环境变量 `KOVRA_HOME` 改变）：设置、项目文件（可直接编辑的 YAML）和服务日志。备份或迁移复制整个目录即可。

**能在 macOS / Linux 上用吗？** Windows 和 macOS 都有正式版本。Linux 版暂未发布。

**端口被占用怎么办？** 启动前会检查端口是否空闲。被占用时会告诉你是谁，可以结束它再启动，或者换个端口启动。更多问题见 [常见问题与故障排查](https://kovra.link/docs/faq/)。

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
