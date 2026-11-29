// The pure rules of the update check (kept free of imports so scripts/logic.updates.test.mjs can run them).

/** At most one background check a day. */
export const CHECK_EVERY_MS = 24 * 60 * 60 * 1000;
/** The background check waits this long after start, so it never competes with the window coming up. */
export const BACKGROUND_DELAY_MS = 8000;

/** Whether the background check is due: never made, a day ago, or "in the future" (the clock was set back). */
export function checkDue(last: number | null, now: number): boolean {
  return last == null || !Number.isFinite(last) || last > now || now - last >= CHECK_EVERY_MS;
}

/** Download progress in whole percent (0 while the size is unknown), never above 100. */
export function percentOf(downloaded: number, total: number | null): number {
  if (!total || total <= 0) return 0;
  return Math.max(0, Math.min(100, Math.floor((downloaded / total) * 100)));
}
