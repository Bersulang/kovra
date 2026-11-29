// The command palette's matching and its list of recent commands. No runtime imports, so that
// `node --test` can run it directly.

/**
 * How well `query` matches `text`, or null when it does not. The query is split at spaces and every word has to occur in the
 * text as a run of characters, or at least as characters in order; a run near the start scores higher. Case does not matter.
 * (Pinyin initials are not supported.)
 */
export function matchScore(query: string, text: string): number | null {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const t = text.toLowerCase();
  let score = 0;
  for (const w of words) {
    const at = t.indexOf(w);
    if (at >= 0) {
      score += 200 - Math.min(at, 150) + w.length;
      continue;
    }
    // in order, not together
    let from = 0;
    let first = -1;
    let last = -1;
    for (const ch of w) {
      const i = t.indexOf(ch, from);
      if (i < 0) return null;
      if (first < 0) first = i;
      last = i;
      from = i + 1;
    }
    score += Math.max(1, 80 - (last - first));
  }
  return score;
}

export interface Rankable {
  id: string;
  label: string;
}

/** The items that match, best first; what was used recently comes before what merely matches better. */
export function rank<T extends Rankable>(items: T[], query: string, recent: string[]): T[] {
  const out: { item: T; score: number }[] = [];
  for (const item of items) {
    const base = query.trim() ? matchScore(query, item.label) : 0;
    if (base == null) continue;
    const r = recent.indexOf(item.id);
    out.push({ item, score: base + (r >= 0 ? 1000 - r * 10 : 0) });
  }
  // a stable sort: equal scores keep the order the items were listed in
  return out
    .map((o, i) => ({ ...o, i }))
    .sort((a, b) => b.score - a.score || a.i - b.i)
    .map((o) => o.item);
}

export const RECENT_MAX = 20;
export const RECENT_KEY = "kovra.palette.recent";

/** `id` goes to the front of the recent list (once), which keeps `RECENT_MAX` entries. */
export function pushRecent(list: string[], id: string): string[] {
  return [id, ...list.filter((x) => x !== id)].slice(0, RECENT_MAX);
}

export function loadRecent(storage: Pick<Storage, "getItem"> | null): string[] {
  try {
    const v = JSON.parse(storage?.getItem(RECENT_KEY) ?? "[]");
    return Array.isArray(v) ? v.filter((x) => typeof x === "string").slice(0, RECENT_MAX) : [];
  } catch {
    return [];
  }
}

export function saveRecent(storage: Pick<Storage, "setItem"> | null, list: string[]) {
  try {
    storage?.setItem(RECENT_KEY, JSON.stringify(list.slice(0, RECENT_MAX)));
  } catch {
    /* no storage: the list lives until the window closes */
  }
}
