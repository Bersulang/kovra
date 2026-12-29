/**
 * The changelog shown in 设置 → 更新日志 (newest first), by version: each version says what it is about in a few
 * core changes (新增 / 改进 / 修复), not every small fix. The app shows the latest [SHOWN_RELEASES]; the full history and the details
 * of each version belong on the website ([SITE_URL]) once it exists. The newest version is what the 「新」 dot on 设置 compares with.
 * The texts are keys of the interface language (src/lib/i18n.ts): the English is in src/lib/i18n/en-changelog.ts, and the
 * page shows them with t().
 */
import { labels, type Key } from "./i18n.ts";

export type ChangeKind = "new" | "improved" | "fixed";

export const CHANGE_KIND_LABEL: Record<ChangeKind, string> = labels({ new: "新增", improved: "改进", fixed: "修复" });

export interface Release {
  /** without the "v" */
  version: string;
  /** yyyy-mm-dd */
  date: string;
  /** what the version is about, a few words (optional) */
  title?: Key;
  changes: { kind: ChangeKind; text: Key }[];
}

/** The website: the 「详情」 of a version and 「查看完整更新内容」 point there. */
export const SITE_URL: string | null = "https://kovra.link";

/** How many versions the app lists. */
export const SHOWN_RELEASES = 3;

export const RELEASES: Release[] = [
  {
    version: "2.0.0",
    date: "2026-12-29",
    title: "全新的窗口",
    changes: [
      { kind: "new", text: "全新的窗口：左侧是项目，每个项目下面是「主目录」和「工作树」；每个服务一行，写着端口、运行了多久，并画出内存和 CPU 的走势" },
      { kind: "new", text: "「工作树」一页列出每一个工作树里的服务，点一下就启动；Claude Code、Codex 建的工作树也会自动出现" },
      { kind: "new", text: "「进程」一页：所有项目里正在跑的服务，每个一块，块越大占的内存或 CPU 越多，点开看曲线" },
      { kind: "new", text: "点一个服务就看到输出：请求、报错和警告可以分开看，报错能展开堆栈；旁边是终端，还能运行 package.json 里的脚本" },
      { kind: "new", text: "新版本自动在后台下载，下载好后左下角出现「重启更新」，点了才会安装" },
      { kind: "improved", text: "端口只在一个地方设置，显示的就是服务真正在用的端口，不管它写在代码里还是由 Kovra 分配" },
      { kind: "improved", text: "端口写死在代码里的服务也能在工作树里启动；另一份正在运行时，会先问要不要停掉它" },
      { kind: "improved", text: "服务设置和项目设置重做：启动命令、端口、环境变量、要带上的本地文件，改完自动保存" },
      { kind: "improved", text: "不是 Kovra 启动的服务照常列在原来的位置，写明是谁启动的，可以停掉，或者换成由 Kovra 运行" },
      { kind: "improved", text: "Git 页面重新排版：左边选要提交的文件，右边是全部改动，点改动旁边的竖条就能把它留下不提交" },
    ],
  },
  {
    version: "1.3.0",
    date: "2026-12-25",
    title: "自动重启和请求去向",
    changes: [
      { kind: "new", text: "配置文件变动时自动重启服务：在服务设置里打开，.env 等文件的内容真的变了才会重启" },
      { kind: "new", text: "显示每个服务的请求实际发到了哪里，发到别的环境的同名服务时给出警告，并指出是哪个文件的哪一行" },
      { kind: "new", text: "设置 → AI 工具：kovra 不在 PATH 里时，可以一键加入" },
      { kind: "fixed", text: "搁置、储藏、更新和撤销不再丢失未提交的改动；GBK 等编码的文件能原样搁置和恢复" },
      { kind: "fixed", text: "合并编辑器不再删掉冲突旁边的行；没保存的编辑和设置，离开或退出前都会先问" },
      { kind: "fixed", text: "从 Kovra 打开的 VS Code、终端窗口和浏览器，不再随 Kovra 退出或更新一起关闭" },
      { kind: "fixed", text: "首次安装依赖不再被 60 秒超时打断；启动失败的服务可以再次启动；点了停止就一定会停" },
      { kind: "fixed", text: "新建和删除环境更可靠：中途失败会说明还剩什么，可以重试；中文名的环境可以建多个；一个项目文件写坏不影响其他项目" },
      { kind: "fixed", text: "单个服务的日志恢复实时更新，和终端一样宽的行不再丢失或连在一起；终端里 Ctrl+V 可以粘贴，终端搜索不再让窗口变空白" },
    ],
  },
  {
    version: "1.2.0",
    date: "2026-12-01",
    title: "AI 编程工具",
    changes: [
      { kind: "new", text: "kovra 命令行：在工作树目录里查看和启停服务、读日志和环境变量，--json 输出给 AI 编程工具读" },
      { kind: "new", text: "MCP 服务器（kovra mcp）：Claude Code、Codex、Cursor 可以直接查看、重启 Kovra 运行的服务，读它们的报错" },
      { kind: "new", text: "设置 → AI 工具：命令行状态、MCP 接入命令和给 AGENTS.md 的说明；Windows 安装时把 kovra 加入 PATH" },
      { kind: "fixed", text: "取消 git 操作时偶尔会一直卡住" },
    ],
  },
  {
    version: "1.1.1",
    date: "2026-11-30",
    changes: [
      { kind: "fixed", text: "Windows 上点击更新后 Kovra 被卸载的问题：更新现在会装好新版本并重新打开" },
      { kind: "fixed", text: "macOS 上更新装好后 Kovra 会自动重启到新版本" },
      { kind: "improved", text: "关于页的新版本卡片显示这一版的更新内容，不再出现空白条" },
    ],
  },
  {
    version: "1.1.0",
    date: "2026-11-30",
    title: "macOS 版",
    changes: [
      { kind: "new", text: "macOS 版：原生毛玻璃窗口、菜单栏和红绿灯，同时支持 Apple 芯片和 Intel" },
      { kind: "new", text: "macOS 上同样有外部进程、端口、CPU / 内存和开机自启，Kovra 退出或崩溃时也不留下进程" },
      { kind: "improved", text: "zsh 终端集成：识别每条命令的开始、结束和退出码" },
    ],
  },
  {
    version: "1.0.0",
    date: "2026-11-28",
    changes: [
      { kind: "new", text: "为每份 git 工作树开一套环境：端口自动错开，服务自动连通" },
      { kind: "new", text: "进程总览、集中日志、外部进程管理和接近 IDEA 的 Git 工具" },
    ],
  },
];

export const LATEST_CHANGE = RELEASES[0].version;
const SEEN_KEY = "kovra.changelog.seen";

export function markChangelogSeen() {
  try {
    localStorage.setItem(SEEN_KEY, LATEST_CHANGE);
  } catch {
    /* no storage: the dot just stays */
  }
}
