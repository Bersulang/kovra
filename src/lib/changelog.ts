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

/**
 * A version newer than the last one seen has arrived (the 「新」 dot). The very first run has seen everything (a new
 * user is not told what changed). Never throws: no storage means nothing to show.
 */
export function changelogUnseen(): boolean {
  try {
    const seen = localStorage.getItem(SEEN_KEY);
    if (seen === null) {
      localStorage.setItem(SEEN_KEY, LATEST_CHANGE);
      return false;
    }
    return seen !== LATEST_CHANGE;
  } catch {
    return false;
  }
}

export function markChangelogSeen() {
  try {
    localStorage.setItem(SEEN_KEY, LATEST_CHANGE);
  } catch {
    /* no storage: the dot just stays */
  }
}
