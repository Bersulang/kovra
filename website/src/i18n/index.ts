export type Locale = "zh" | "en";

export const DEFAULT_LOCALE: Locale = "zh";

export function getLocale(url: URL): Locale {
  return url.pathname === "/en" || url.pathname.startsWith("/en/") ? "en" : "zh";
}

/** Prefixes internal site paths with `/en` when locale is `"en"`. Preserves hashes and external URLs. */
export function localePath(path: string, locale: Locale): string {
  if (/^(https?:|mailto:|#)/.test(path)) return path;
  const norm = path.startsWith("/") ? path : `/${path}`;
  if (locale === "zh") return norm;
  if (norm === "/") return "/en/";
  if (norm === "/en" || norm.startsWith("/en/")) return norm;
  return `/en${norm}`;
}

/** Switches the current pathname between Chinese (`/`) and English (`/en/`). */
export function switchLocalePath(pathname: string, target: Locale): string {
  const clean = pathname.replace(/^\/en(?=\/|$)/, "") || "/";
  return localePath(clean, target);
}
