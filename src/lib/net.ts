/** How the services of a copy are laid out by who uses whom: columns from the ones nobody uses to the ones that use nothing. No DOM (the logic tests read it). */

export interface Spot {
  col: number;
  /** its place among the places of the column, in px from the top (the middle of the card) */
  y: number;
}
export interface Net {
  cols: number;
  height: number;
  at: Map<string, Spot>;
  /** for every edge the places it goes by in the columns between its ends */
  via: Spot[][];
  /** the ones that are connected with nothing */
  alone: string[];
}

/** Every card is as high as the others, so that what belongs together stands in one line. */
export const CARD = 104;
const ROW = CARD + 28;
const LANE = 40;

/** `edges`: [who uses, who is used]; one that would close a circle does not decide about the columns. */
export function layNet(ids: string[], edges: [string, string][]): Net {
  const known = edges.filter(([a, b]) => a !== b && ids.includes(a) && ids.includes(b));
  const used = new Set(known.flat());
  const inside = ids.filter((id) => used.has(id));
  const out = new Map<string, string[]>(inside.map((id) => [id, []]));
  for (const [a, b] of known) out.get(a)!.push(b);

  // the circle is cut where it closes
  const mark = new Map<string, 1 | 2>();
  const cut = new Set<string>();
  const walk = (id: string) => {
    mark.set(id, 1);
    for (const b of out.get(id)!) {
      if (mark.get(b) === 1) cut.add(`${id}\n${b}`);
      else if (!mark.has(b)) walk(b);
    }
    mark.set(id, 2);
  };
  const called = new Set(known.map((e) => e[1]));
  for (const id of [...inside.filter((x) => !called.has(x)), ...inside]) if (!mark.has(id)) walk(id);

  const col = new Map<string, number>(inside.map((id) => [id, 0]));
  const straight = known.filter(([a, b]) => !cut.has(`${a}\n${b}`));
  for (let i = 0; i < inside.length; i++) {
    let moved = false;
    for (const [a, b] of straight)
      if (col.get(b)! <= col.get(a)!) {
        col.set(b, col.get(a)! + 1);
        moved = true;
      }
    if (!moved) break;
  }
  const cols = inside.length ? Math.max(...col.values()) + 1 : 0;

  // a line that goes past a column has a place of its own there, so that it does not run under a card
  type Cell = { id: string; size: number };
  const rows: Cell[][] = Array.from({ length: cols }, () => []);
  for (const id of inside) rows[col.get(id)!].push({ id, size: ROW });
  const ways = known.map(([a, b], i) => {
    const [from, to] = [col.get(a)!, col.get(b)!].sort((x, y) => x - y);
    const ids: string[] = [];
    for (let c = from + 1; c < to; c++) {
      const id = `\t${i}\t${c}`;
      rows[c].push({ id, size: LANE });
      ids.push(id);
    }
    const chain = [a, ...(col.get(a)! < col.get(b)! ? ids : [...ids].reverse()), b];
    return { ids, chain };
  });
  const near = new Map<string, string[]>();
  const link = (a: string, b: string) => (near.set(a, [...(near.get(a) ?? []), b]), near.set(b, [...(near.get(b) ?? []), a]));
  for (const w of ways) w.chain.slice(1).forEach((b, i) => link(w.chain[i], b));

  // the order in each column: beside what it is connected with; a line that only goes by stands below the cards
  const rank = new Map<string, number>();
  const count = () => rows.forEach((r) => r.forEach((c, i) => rank.set(c.id, i)));
  count();
  for (let round = 0; round < 6; round++) {
    const back = round % 2 === 1;
    for (const c of back ? [...rows.keys()].reverse() : [...rows.keys()]) {
      const beside = new Set(rows[c + (back ? 1 : -1)]?.map((x) => x.id));
      const wish = new Map(
        rows[c].map((cell) => {
          const l = (near.get(cell.id) ?? []).filter((n) => beside.has(n));
          return [cell.id, (l.length ? l.reduce((n, b) => n + rank.get(b)!, 0) / l.length : rank.get(cell.id)!) + (cell.size === LANE ? 1000 : 0)];
        }),
      );
      rows[c].sort((p, q) => wish.get(p.id)! - wish.get(q.id)!);
      count();
    }
  }
  // from the top; level with the first one that uses it where there is room, so that most lines are straight
  const y = new Map<string, number>();
  let height = 0;
  rows.forEach((r, c) => {
    const before = new Set(rows[c - 1]?.map((x) => x.id));
    let top = 0;
    for (const cell of r) {
      const users = (near.get(cell.id) ?? []).filter((n) => before.has(n)).map((n) => y.get(n)!);
      const mid = Math.max(top + (cell.size === LANE ? LANE / 2 : CARD / 2), users.length && cell.size !== LANE ? Math.min(...users) : 0);
      y.set(cell.id, mid);
      top = mid + (cell.size === LANE ? LANE / 2 : CARD / 2 + ROW - CARD);
      height = Math.max(height, mid + (cell.size === LANE ? 8 : CARD / 2));
    }
  });
  const at = new Map(inside.map((id) => [id, { col: col.get(id)!, y: y.get(id)! }]));
  const where = (id: string): Spot => ({ col: Number(id.split("\t")[2]), y: y.get(id)! });
  // (one answer for every edge that was given, known or not)
  let k = 0;
  const via = edges.map((e) => (known.includes(e) ? ways[k++].ids.map(where) : []));
  return { cols, height, at, via, alone: ids.filter((id) => !used.has(id)) };
}

/** A line that only goes straight on, up or down, with round corners. */
function bent(p: [number, number][]): string {
  const q = p.filter((x, i) => !i || Math.hypot(x[0] - p[i - 1][0], x[1] - p[i - 1][1]) > 0.5);
  const at = (x: number, y: number) => `${x.toFixed(1)} ${y.toFixed(1)}`;
  let d = `M${at(...q[0])}`;
  for (let i = 1; i < q.length; i++) {
    const [[ax, ay], [bx, by]] = [q[i - 1], q[i]];
    const c = q[i + 1];
    if (!c) return `${d}L${at(bx, by)}`;
    const [l1, l2] = [Math.hypot(bx - ax, by - ay), Math.hypot(c[0] - bx, c[1] - by)];
    const r = Math.min(12, l1 / 2, l2 / 2);
    d += `L${at(bx - ((bx - ax) / l1) * r, by - ((by - ay) / l1) * r)}Q${at(bx, by)} ${at(bx + ((c[0] - bx) / l2) * r, by + ((c[1] - by) / l2) * r)}`;
  }
  return d;
}

/**
 * The lines between the cards. `left`: where a column begins; `w`: how wide a card is. The lines of one card leave (and arrive) one below the
 * other, and each turns at a place of its own between two columns, so that no two lie on each other.
 */
export function ways(net: Net, edges: [string, string][], place: (id: string) => [number, number], w: number, moved: (id: string) => boolean): string[] {
  const known = edges.map((e) => net.at.has(e[0]) && net.at.has(e[1]) && e[0] !== e[1]);
  const mid = (id: string) => place(id)[1];
  // which slot of its card a line has: the upper ones for what lies higher
  const slot = (side: 0 | 1, i: number) => {
    const id = edges[i][side];
    const all = edges.map((_, k) => k).filter((k) => known[k] && edges[k][side] === id);
    const other = (k: number) => (net.via[k].length ? net.via[k][side ? net.via[k].length - 1 : 0].y : mid(edges[k][side ? 0 : 1]));
    all.sort((p, q) => other(p) - other(q) || p - q);
    const step = Math.min(18, (CARD - 32) / Math.max(1, all.length - 1));
    return { n: all.length, y: mid(id) + (all.indexOf(i) - (all.length - 1) / 2) * step };
  };
  const lines = edges.map(([a, b], i) => {
    if (!known[i]) return null;
    const free = !moved(a) && !moved(b);
    const via = free ? net.via[i] : [];
    const [from, to] = [slot(0, i), slot(1, i)];
    // nearly level: then it is level, where one end has no other line
    if (!via.length && Math.abs(from.y - to.y) <= 28 && Math.abs(mid(a) - mid(b)) < 1) {
      if (to.n === 1) to.y = from.y;
      else if (from.n === 1) from.y = to.y;
    }
    const at = (c: number) => place([...net.at.keys()].find((id) => net.at.get(id)!.col === c && !moved(id)) ?? a)[0];
    const points: [number, number][] = [[place(a)[0] + w, from.y], ...via.flatMap((v): [number, number][] => [[at(v.col), v.y], [at(v.col) + w, v.y]]), [place(b)[0], to.y]];
    return { points, free };
  });
  // between two columns each has its own place to turn; the longest way turns first
  const turns = new Map<string, { i: number; k: number; far: number }[]>();
  lines.forEach((l, i) => {
    for (let k = 0; l && k < l.points.length; k += 2) {
      const [p, q] = [l.points[k], l.points[k + 1]];
      if (Math.abs(p[1] - q[1]) < 1) continue;
      const key = l.free ? String(Math.round(p[0])) : `own ${i}`;
      turns.set(key, [...(turns.get(key) ?? []), { i, k, far: Math.abs(p[1] - q[1]) }]);
    }
  });
  const x = new Map<string, number>();
  for (const all of turns.values()) {
    all.sort((p, q) => q.far - p.far || p.i - q.i);
    all.forEach((t, n) => {
      const [p, q] = [lines[t.i]!.points[t.k], lines[t.i]!.points[t.k + 1]];
      x.set(`${t.i} ${t.k}`, p[0] + ((q[0] - p[0]) * (n + 1)) / (all.length + 1));
    });
  }
  return lines.map((l, i) => {
    if (!l) return "";
    const p = l.points;
    // (a card that was pulled to the left of what uses it: around)
    if (p[p.length - 1][0] < p[0][0] + 24) {
      const [[ax, ay], [bx, by]] = [p[0], p[p.length - 1]];
      const y = Math.abs(ay - by) > CARD ? (ay + by) / 2 : Math.max(ay, by) + CARD * 0.75;
      return bent([[ax, ay], [ax + 20, ay], [ax + 20, y], [bx - 20, y], [bx - 20, by], [bx, by]]);
    }
    const out: [number, number][] = [];
    for (let k = 0; k < p.length; k += 2) {
      const t = x.get(`${i} ${k}`);
      out.push(p[k], ...(t == null ? [] : ([[t, p[k][1]], [t, p[k + 1][1]]] as [number, number][])), p[k + 1]);
    }
    return bent(out);
  });
}
