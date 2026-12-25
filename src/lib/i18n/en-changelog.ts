// English: the changelog (src/lib/changelog.ts) and the language setting.
import type { Dict } from "./dict.ts";

export const enChangelog = {
  "改进": "Improved",
  "修复": "Fixed",

  // 1.3.0
  "自动重启和请求去向": "Automatic restarts and where requests go",
  "配置文件变动时自动重启服务：在服务设置里打开，.env 等文件的内容真的变了才会重启": "Restart a service when its configuration files change: turn it on in the service's settings; it restarts only when the content of .env and the like really changed",
  "显示每个服务的请求实际发到了哪里，发到别的环境的同名服务时给出警告，并指出是哪个文件的哪一行": "See where each service's requests really go, with a warning when they reach another environment's copy of a service, naming the file and line",
  "设置 → AI 工具：kovra 不在 PATH 里时，可以一键加入": "Settings → AI tools: add kovra to the PATH with one click when it isn't there",
  "搁置、储藏、更新和撤销不再丢失未提交的改动；GBK 等编码的文件能原样搁置和恢复": "Shelving, stashing, updating and undoing never lose uncommitted work; files in GBK and other encodings are shelved and restored exactly",
  "合并编辑器不再删掉冲突旁边的行；没保存的编辑和设置，离开或退出前都会先问": "The merge editor keeps the lines next to a conflict; leaving or quitting with unsaved edits or settings asks first",
  "从 Kovra 打开的 VS Code、终端窗口和浏览器，不再随 Kovra 退出或更新一起关闭": "VS Code, terminal windows and browsers opened from Kovra no longer close when Kovra quits or updates",
  "首次安装依赖不再被 60 秒超时打断；启动失败的服务可以再次启动；点了停止就一定会停": "Installing dependencies is no longer cut off after 60 seconds; a service that failed to start can be started again; Stop always wins",
  "新建和删除环境更可靠：中途失败会说明还剩什么，可以重试；中文名的环境可以建多个；一个项目文件写坏不影响其他项目": "Creating and deleting environments is more reliable: a failure half way says what is left and can be retried, several environments can have Chinese names, and one damaged project file doesn't affect the others",
  "单个服务的日志恢复实时更新，和终端一样宽的行不再丢失或连在一起；终端里 Ctrl+V 可以粘贴，终端搜索不再让窗口变空白": "The log of a single service updates live again, and lines as wide as the terminal are no longer lost or joined; Ctrl+V pastes in every terminal, and the terminal search no longer blanks the window",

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
