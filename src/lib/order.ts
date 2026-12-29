/** The order that the user has put things into. Plain lists of names, no DOM (the logic tests read it). */

/** As they were put; what was not there then comes after them, in its own order. */
export function inOrder<T>(list: T[], name: (x: T) => string, put: string[]): T[] {
  const at = new Map(put.map((n, i) => [n, i]));
  return list.map((x, i) => ({ x, i, p: at.get(name(x)) ?? Infinity })).sort((a, b) => (a.p === b.p ? a.i - b.i : a.p - b.p)).map((e) => e.x);
}

/**
 * The new order after some of them were moved among themselves. `all`: every name that is there, as it is shown now; `group`: the ones that
 * were moved, in their new order. They share the places they had; all others, also ones of another copy that are not here, keep theirs.
 */
export function placed(put: string[], all: string[], group: string[]): string[] {
  const whole = [...put, ...all.filter((n) => !put.includes(n))];
  const moved = new Set(group);
  let i = 0;
  return whole.map((n) => (moved.has(n) ? group[i++] : n));
}
