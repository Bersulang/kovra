import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { CARD, layNet, ways } from "../../lib/net";
import { useStore } from "../../lib/store";
import type { Lane } from "./data";
import { isUp } from "./data";

// Who was seen to use whom, for a month: a service that stops must not turn the picture into a list. { "a\nb": when }
const SEEN = "kovra.net.seen";
const MONTH = 30 * 86_400_000;
let seen: Record<string, number> | null = null;
const seenLinks = () => {
  if (seen) return seen;
  try {
    seen = JSON.parse(localStorage.getItem(SEEN) || "{}") as Record<string, number>;
  } catch {
    seen = {};
  }
  return seen;
};
/** Keeps the links that requests are seen on now (written once a day at most for each). */
export function keepSeen(edges: { a: string; b: string; live: boolean }[]) {
  const now = Date.now();
  const all = seenLinks();
  const fresh = edges.filter((e) => e.live && now - (all[`${e.a}\n${e.b}`] ?? 0) > MONTH / 30);
  if (!fresh.length) return;
  seen = { ...Object.fromEntries(Object.entries(all).filter(([, at]) => now - at < MONTH)), ...Object.fromEntries(fresh.map((e) => [`${e.a}\n${e.b}`, now])) };
  try {
    localStorage.setItem(SEEN, JSON.stringify(seen));
  } catch {
    // (no room: then only until the window closes)
  }
}

/** Who uses whom among these services: what the project says, what was seen, and whether requests are seen right now. */
export function edgesOf(lanes: Lane[], projectId: string): { a: string; b: string; live: boolean }[] {
  const project = useStore.getState().projects.find((p) => p.id === projectId);
  const out: { a: string; b: string; live: boolean }[] = [];
  const add = (a: string, b: string, live: boolean) => {
    const had = out.find((e) => e.a === a && e.b === b);
    if (had) had.live ||= live;
    else if (a !== b) out.push({ a, b, live });
  };
  for (const l of lanes) {
    // (a list is who may call it, not whom it calls)
    for (const link of project?.repos.find((r) => r.name === l.s.repo)?.services[l.s.service]?.links ?? []) {
      const to = link.mode !== "append" && lanes.find((x) => `${x.s.repo}/${x.s.service}` === link.service);
      if (to) add(l.s.key, to.s.key, false);
    }
    for (const o of l.s.outbound ?? []) {
      const to = lanes.find((x) => x.s.key === o.target_key);
      if (to) add(l.s.key, to.s.key, true);
    }
    for (const [pair, when] of Object.entries(seenLinks())) {
      const [a, b] = pair.split("\n");
      if (a === l.s.key && Date.now() - when < MONTH && lanes.some((x) => x.s.key === b)) add(a, b, false);
    }
  }
  return out;
}

type Moved = Record<string, [number, number]>;
const saved = (id: string): Moved => {
  try {
    return JSON.parse(localStorage.getItem(`kovra.map.${id}`) || "{}") as Moved;
  } catch {
    return {};
  }
};
export const forgetPlaces = (id: string) => localStorage.removeItem(`kovra.map.${id}`);
export const hasPlaces = (id: string) => Object.keys(saved(id)).length > 0;

// the cards and what is between them; a narrow window takes from the gap first
const [WIDE, LEAST, GAP, TIGHT] = [260, 168, 104, 48];
/**
 * The services as cards that say what a line of the list says, the ones that are used at the right of the ones that use them. A line is darker
 * while both ends run; light runs along it while requests are seen. A card can be pulled to another place.
 */
export function Net({ id, lanes, card, onOpen }: { id: string; lanes: Lane[]; card: (l: Lane) => React.ReactNode; onOpen: (l: Lane) => void }) {
  const box = useRef<HTMLDivElement>(null);
  const projects = useStore((s) => s.projects);
  const [size, setSize] = useState<number | null>(null);
  const [moved, setMoved] = useState<Moved>(() => saved(id));
  const [hot, setHot] = useState<string | null>(null);
  const edges = useMemo(() => edgesOf(lanes, id.split("/")[0]), [lanes, id, projects]);
  const shape = lanes.map((l) => l.s.key).join() + edges.map((e) => `${e.a}>${e.b}`).join();
  const net = useMemo(
    () => layNet(lanes.map((l) => l.s.key), edges.map((e) => [e.a, e.b])),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [shape],
  );
  useLayoutEffect(() => {
    const el = box.current!;
    const look = () => setSize(el.clientWidth);
    look();
    const o = new ResizeObserver(look);
    o.observe(el.parentElement!);
    return () => o.disconnect();
  }, []);
  // the lines come after the cards
  const [drawn, setDrawn] = useState(false);
  useEffect(() => {
    const h = setTimeout(() => setDrawn(true), 260);
    return () => clearTimeout(h);
  }, []);

  // (the ones that are connected with nothing stand below, in the same columns)
  const cols = Math.max(net.cols, 1);
  const need = cols * LEAST + (cols - 1) * TIGHT;
  const w = Math.max(need, size ?? 0);
  const gap = cols === 1 ? 24 : Math.min(GAP, Math.max(TIGHT, (w - cols * WIDE) / (cols - 1)));
  const cw = Math.min(WIDE, (w - (cols - 1) * gap) / cols);
  const span = cols * cw + (cols - 1) * gap;
  const left = (col: number) => (w - span) / 2 + col * (cw + gap);
  const place = (key: string): [number, number] => {
    const spot = net.at.get(key);
    const [dx, dy] = moved[key] ?? [0, 0];
    if (spot) return [left(spot.col) + dx, spot.y + dy];
    const i = net.alone.indexOf(key);
    return [left(i % cols) + dx, net.height + (net.cols ? 44 : 0) + Math.floor(i / cols) * (CARD + 28) + CARD / 2 + dy];
  };
  const tall = net.height + (net.alone.length ? (net.cols ? 44 : 0) + Math.ceil(net.alone.length / cols) * (CARD + 28) - 28 : 0);
  const lines = ways(net, edges.map((e) => [e.a, e.b]), place, cw, (k) => !!moved[k]);
  const pull = (e: React.PointerEvent, l: Lane) => {
    if (e.button || (e.target as Element).closest("button, a")) return;
    const [x0, y0, from] = [e.clientX, e.clientY, moved[l.s.key] ?? [0, 0]];
    const el = e.currentTarget as HTMLElement;
    let last: Moved | null = null;
    const move = (ev: PointerEvent) => {
      const [dx, dy] = [ev.clientX - x0, ev.clientY - y0];
      if (!last && Math.hypot(dx, dy) < 5) return;
      el.dataset.pulled = "";
      last = { ...saved(id), [l.s.key]: [from[0] + dx, from[1] + dy] };
      setMoved(last);
    };
    const up = (ev: PointerEvent) => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      delete el.dataset.pulled;
      if (last) localStorage.setItem(`kovra.map.${id}`, JSON.stringify(last));
      else if (ev.type === "pointerup") onOpen(l);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  };
  const lit = (key: string) => !hot || key === hot || edges.some((e) => (e.a === hot && e.b === key) || (e.b === hot && e.a === key));
  const laneOf = (key: string) => lanes.find((l) => l.s.key === key)!;
  return (
    <div className="net" ref={box} data-testid="net" style={{ height: tall, minWidth: need }} data-hot={hot ? "" : undefined}>
      {size != null && (
        <>
          <svg aria-hidden="true">
            {edges.map((e, i) => {
              const d = lines[i];
              const [bx, by] = d.slice(d.lastIndexOf("L") + 1).split(" ").map(Number);
              const [from, to] = [laneOf(e.a).s, laneOf(e.b).s];
              const on = drawn && isUp(from) && isUp(to) && from.status !== "starting" && to.status !== "starting";
              return (
                <g key={`${e.a}>${e.b}`} data-on={on || undefined} data-dim={(hot && e.a !== hot && e.b !== hot) || undefined}>
                  <path className="base" d={d} />
                  <path className="live" d={d} pathLength={1} />
                  {on && e.live && <path className="spark-run" d={d} pathLength={1} style={{ animationDelay: `${(i * 0.65) % 2.6}s` }} />}
                  <path className="end" d={`M${bx - 6.5} ${by - 4}L${bx - 1.5} ${by}L${bx - 6.5} ${by + 4}`} />
                </g>
              );
            })}
          </svg>
          {lanes.map((l, i) => {
            const [x, y] = place(l.s.key);
            return (
              <div
                key={l.s.key}
                className="net-at"
                style={{ left: x, top: y - CARD / 2, width: cw, height: CARD, "--i": `${(net.at.get(l.s.key)?.col ?? cols) * 90 + (i % 5) * 20}ms` } as React.CSSProperties}
                data-dim={!lit(l.s.key) || undefined}
                onPointerDown={(e) => pull(e, l)}
                onPointerEnter={(e) => e.pointerType === "mouse" && !e.buttons && setHot(l.s.key)}
                onPointerLeave={(e) => !e.buttons && setHot(null)}
              >
                {card(l)}
              </div>
            );
          })}
        </>
      )}
    </div>
  );
}
