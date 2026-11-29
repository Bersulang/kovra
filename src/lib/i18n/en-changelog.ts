// English: the changelog (src/lib/changelog.ts) and the language setting.
import type { Dict } from "./dict.ts";

export const enChangelog = {
  "改进": "Improved",
  "修复": "Fixed",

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
