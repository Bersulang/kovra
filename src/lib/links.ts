/** Where Kovra lives on the web: the 关于 and 更新日志 pages link here. */
export const SITE_URL = "https://kovra.link";
export const REPO_URL = "https://github.com/Bersulang/kovra";
export const ISSUES_URL = `${REPO_URL}/issues`;
export const LICENSE_URL = `${REPO_URL}/blob/main/LICENSE`;

/** Builds a website URL in the current interface language (`/` for zh, `/en/` for en). */
export function siteUrl(path = "/", isEn = false): string {
  const norm = path.startsWith("/") ? path : `/${path}`;
  if (!isEn) return `${SITE_URL}${norm === "/" ? "" : norm}`;
  return `${SITE_URL}/en${norm}`;
}
