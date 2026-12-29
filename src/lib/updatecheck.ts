// The pure rules of the update check (kept free of imports so scripts/logic.updates.test.mjs can run them).

/** While Kovra runs it asks once an hour (as VS Code does); it often runs for days in the tray. */
export const CHECK_EVERY_MS = 60 * 60 * 1000;
/** How often it is looked whether something is due: also how soon a check or a download that failed is tried again. */
export const TICK_MS = 10 * 60 * 1000;
/** The background check waits this long after start, so it never competes with the window coming up. */
export const BACKGROUND_DELAY_MS = 8000;

/** Whether the background check is due: not made since the start, an hour ago, or "in the future" (the clock was set back). */
export function checkDue(last: number | null, now: number): boolean {
  return last == null || !Number.isFinite(last) || last > now || now - last >= CHECK_EVERY_MS;
}

/** Download progress in whole percent (0 while the size is unknown), never above 100. */
export function percentOf(downloaded: number, total: number | null): number {
  if (!total || total <= 0) return 0;
  return Math.max(0, Math.min(100, Math.floor((downloaded / total) * 100)));
}

/**
 * The notes of a new version in the interface language. The release feed carries the Chinese notes, then a line of
 * `---`, then the English ones (scripts/release-notes.mjs); a feed with one block (or none) gives that block in both.
 */
export function notesFor(notes: string | null | undefined, en: boolean): string {
  const parts = (notes ?? "").split(/^[ \t]*-{3,}[ \t]*$/m).map((p) => p.trim());
  const zh = parts[0] ?? "";
  return (en ? parts[1] || zh : zh || parts[1] || "").trim();
}
