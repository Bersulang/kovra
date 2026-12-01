// English: the changelog (src/lib/changelog.ts) and the language setting.
import type { Dict } from "./dict.ts";

export const enChangelog = {
  "改进": "Improved",
  "修复": "Fixed",

  // 1.2.0
  "AI 编程工具": "AI coding tools",
  "kovra 命令行：在工作树目录里查看和启停服务、读日志和环境变量，--json 输出给 AI 编程工具读": "The kovra command line: see, start and stop the services of a worktree, read their logs and variables, with --json output for AI coding tools",
  "MCP 服务器（kovra mcp）：Claude Code、Codex、Cursor 可以直接查看、重启 Kovra 运行的服务，读它们的报错": "An MCP server (kovra mcp): Claude Code, Codex and Cursor can see and restart the services Kovra runs, and read their errors",
  "设置 → AI 工具：命令行状态、MCP 接入命令和给 AGENTS.md 的说明；Windows 安装时把 kovra 加入 PATH": "Settings → AI tools: the command line's state, the MCP setup and a text for AGENTS.md; on Windows the installer puts kovra on the PATH",
  "取消 git 操作时偶尔会一直卡住": "Cancelling a git operation no longer hangs now and then",

  // 1.1.1
  "Windows 上点击更新后 Kovra 被卸载的问题：更新现在会装好新版本并重新打开": "Updating on Windows no longer uninstalls Kovra: the update installs the new version and opens it again",
  "macOS 上更新装好后 Kovra 会自动重启到新版本": "On macOS, Kovra restarts into the new version once the update is installed",
  "关于页的新版本卡片显示这一版的更新内容，不再出现空白条": "The new-version card on About shows what is in the version, instead of an empty box",

  // 1.1.0
  "macOS 版": "macOS",
  "macOS 版：原生毛玻璃窗口、菜单栏和红绿灯，同时支持 Apple 芯片和 Intel": "Kovra for macOS: a native glass window, the menu bar and traffic lights, for Apple silicon and Intel",
  "macOS 上同样有外部进程、端口、CPU / 内存和开机自启，Kovra 退出或崩溃时也不留下进程": "External processes, ports, CPU / memory and start at login on macOS too, and no processes left behind when Kovra exits or crashes",
  "zsh 终端集成：识别每条命令的开始、结束和退出码": "zsh shell integration: where each command starts and ends, and its exit code",

  // 1.0.0
  "为每份 git 工作树开一套环境：端口自动错开，服务自动连通": "An environment for every git worktree: ports kept apart, services wired to each other",
  "进程总览、集中日志、外部进程管理和接近 IDEA 的 Git 工具": "A process overview, logs in one place, external process handling and an IDEA-like Git tool",

  // one word, two senses: the § suffix picks the one (src/lib/i18n.ts)
  "分支§种类": "Branch",
  "远程分支§种类": "Remote branch",
  "标签§种类": "Tag",
  "提交§种类": "Commit",
  "版本§储藏": "Version",
  "仓库§单个": "Repository",

  // the language setting (SettingsDialog)
  "启动§设置": "Startup",
  "语言": "Language",
} satisfies Dict;
