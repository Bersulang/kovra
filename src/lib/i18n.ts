// The interface language (中文 / English). Chinese is the source language: the Chinese text itself is the key, and
// `src/lib/i18n/*.ts` hold the English. A key that has no English is a type error, so adding a text means adding it to one
// of those files (see `src/lib/i18n/README.md`).
//
// `t()` is a plain function that reads the current language, so it works in components, in the stores and in the
// logic the Node tests import (which is why the imports here carry `.ts`). The app root sets the language before the
// tree renders (`useLanguage` in App.tsx), and re-renders the whole tree when it changes.
import { createElement, Fragment, type ReactNode } from "react";
import { en } from "./i18n/en.ts";

export type Lang = "zh" | "en";
/** what the settings say: follow the system, or one language */
export type LangPref = "system" | "zh" | "en";

/** every Chinese text that has an English translation */
export type Key = keyof typeof en;
type Vars = Record<string, unknown>;
type Entry = string | ((v: Vars) => string);

const DICT: Record<string, Entry> = en;

/** `zh*` is Chinese, everything else English. */
export function langOf(tag: string | null | undefined): Lang {
  return (tag ?? "").toLowerCase().startsWith("zh") ? "zh" : "en";
}

function urlLang(): Lang | null {
  if (typeof window === "undefined" || typeof location === "undefined") return null;
  const q = new URLSearchParams(location.search).get("lang");
  return q === "en" || q === "zh" ? q : null;
}

function navigatorLang(): Lang {
  return typeof navigator === "undefined" ? "zh" : langOf(navigator.languages?.[0] ?? navigator.language);
}

const inTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

/**
 * The first guess, before the settings are read: the app follows the system; the browser demo (and every test that
 * drives it) is Chinese unless the page asks for `?lang=en`.
 */
let current: Lang = urlLang() ?? (inTauri ? navigatorLang() : "zh");
const tagOf = (l: Lang) => (l === "zh" ? "zh-CN" : "en");
if (typeof document !== "undefined") document.documentElement.lang = tagOf(current);

export const lang = (): Lang => current;
export const isEn = (): boolean => current === "en";

/** Switch the language. Whoever calls it re-renders what shows text (the app root does: `useLanguage` in App.tsx). */
export function setLang(l: Lang) {
  if (l === current) return;
  current = l;
  if (typeof document !== "undefined") document.documentElement.lang = tagOf(l);
}

/**
 * The language a preference means: `system` follows `systemTag` (the backend's reading of the OS language in the app,
 * the browser's in the demo), and the browser's own language until that is known.
 */
export function resolveLang(pref: LangPref | null | undefined, systemTag?: string | null): Lang {
  if (pref === "zh" || pref === "en") return pref;
  return systemTag ? langOf(systemTag) : navigatorLang();
}

/** `{name}` → `vars.name` (names that are not in `vars` stay as they are: some texts show `{repo}` literally) */
function fill(s: string, vars?: Vars): string {
  if (!vars) return s;
  return s.replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? String(vars[k]) : m));
}

/** the Chinese text of a key: a `§context` suffix tells two uses of the same Chinese apart */
const zhOf = (k: string) => {
  const i = k.indexOf("§");
  return i < 0 ? k : k.slice(0, i);
};

function pick(k: string, vars?: Vars): string {
  if (current === "en") {
    const e = DICT[k];
    if (typeof e === "function") return e(vars ?? {});
    if (e != null) return fill(e, vars);
  }
  return fill(zhOf(k), vars);
}

const onMac = typeof navigator !== "undefined" && (() => {
  const q = typeof window !== "undefined" ? new URLSearchParams(window.location.search).get("platform") : null;
  return q ? q === "mac" || q === "macos" : /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent);
})();

/** `Ctrl+Shift+K` → `⇧⌘K` (the app's Ctrl is ⌘ on the Mac; modifiers in the system's order ⌥ ⇧ ⌘). */
export function macKbd(k: string): string {
  return k.replace(/\b((?:(?:Ctrl|Alt|Shift)\+)+)(Enter|[^\s+）)，,]+)/g, (_m, mods: string, key: string) => {
    const has = (m: string) => mods.includes(m + "+");
    return (has("Alt") ? "⌥" : "") + (has("Shift") ? "⇧" : "") + (has("Ctrl") ? "⌘" : "") + (key === "Enter" ? "↩" : key);
  });
}

/** A key label as the Mac writes it (unchanged elsewhere). */
export const macKbdIf = (k: string) => (onMac ? macKbd(k) : k);

/** The Mac's names for the Windows things the texts mention, and its key glyphs. */
const MAC_WORDS: [RegExp, string][] = [
  [/资源管理器/g, "访达"],
  [/回收站/g, "废纸篓"],
  [/托盘/g, "菜单栏"],
  [/File Explorer/g, "Finder"],
  [/\bExplorer\b/g, "Finder"],
  [/Recycle Bin/g, "Trash"],
  [/\btray\b/g, "menu bar"],
  [/\bTray\b/g, "Menu bar"],
];
function macWords(s: string): string {
  let out = s;
  for (const [re, to] of MAC_WORDS) out = out.replace(re, to);
  return macKbd(out);
}

/** The text of `key` in the current language, with `{name}` filled from `vars`. */
export function t(key: Key, vars?: Vars): string {
  const s = pick(key, vars);
  return onMac ? macWords(s) : s;
}

/**
 * The same for text that holds elements (`将 {name} 删除` with `name: <b>…</b>`): the pieces, ready to render. Plain
 * values are joined into one string.
 */
export function tr(key: Key, vars: Record<string, ReactNode>): ReactNode {
  const s = current === "en" && typeof DICT[key] === "function" ? (DICT[key] as (v: Vars) => string)(vars) : current === "en" && DICT[key] != null ? (DICT[key] as string) : zhOf(key);
  const parts: ReactNode[] = [];
  let plain = true;
  let last = 0;
  s.replace(/\{(\w+)\}/g, (m, k: string, at: number) => {
    if (!(k in vars)) return m;
    if (at > last) parts.push(s.slice(last, at));
    const v = vars[k];
    if (v != null && typeof v === "object") plain = false;
    parts.push(v);
    last = at + m.length;
    return m;
  });
  if (last < s.length) parts.push(s.slice(last));
  if (plain) return parts.map((p) => (p == null || p === false ? "" : String(p))).join("");
  // children passed one by one: no keys needed
  return createElement(Fragment, null, ...parts);
}

/**
 * A table of labels that stays in the current language: every property reads its text when it is used (module-level
 * tables are built once, before the language is known).
 */
export function labels<T extends Record<string, Key>>(m: T): { readonly [K in keyof T]: string } {
  const out = {} as { [K in keyof T]: string };
  for (const k of Object.keys(m) as (keyof T)[]) Object.defineProperty(out, k, { enumerable: true, get: () => t(m[k]) });
  return out;
}

// ---- small helpers for the English side ----

/** `1 commit`, `3 commits` */
export const plural = (n: unknown, one: string, many = `${one}s`): string => `${n} ${Number(n) === 1 ? one : many}`;

/** a list in the current language: `a、b、c` / `a, b, c` */
export const list = (items: readonly string[]): string => items.join(current === "en" ? ", " : "、");

/** the locale dates and numbers are written in */
export const locale = (): string => (current === "en" ? "en-US" : "zh-CN");

/** the separator of a list: `、` / `, ` */
export const sep = (): string => (current === "en" ? ", " : "、");

/** the clauses of one sentence: `甲，乙` / `a, b` */
export const clauses = (parts: readonly string[]): string => parts.join(current === "en" ? ", " : "，");

/** `（…）` / ` (…)` (`spaced: false`: `(…)`, where the layout already leaves a gap) */
export const paren = (s: string, spaced = true): string => (current === "en" ? `${spaced ? " " : ""}(${s})` : `（${s}）`);

/** sentences one after the other: `甲。乙。` / `A. B.` */
export const sentences = (parts: readonly string[]): string => (current === "en" ? parts.map((p) => `${p}.`).join(" ") : parts.map((p) => `${p}。`).join(""));

/** `：` / `: ` */
export const colon = (): string => (current === "en" ? ": " : "：");
