import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { EASE, still } from "../../lib/motion";
import { inOrder, placed } from "../../lib/order";
import { useStore } from "../../lib/store";
import { isUp, type Lane, useLook } from "./data";

export const orderName = (l: Lane) => `${l.s.repo}/${l.s.service}`;
const NONE: string[] = [];
const FAR = 5;

interface Drag {
  name: string;
  /** where in the row it was taken */
  grip: number;
  y: number;
  began: number;
  on: boolean;
  before: string[] | undefined;
}

/**
 * The services one under the other: those that run (or crashed) first, those that rest below. Within each of the two they can be pulled to
 * another place, with the pointer or with Alt and the arrow keys; every copy of the project keeps that order.
 */
export function ServiceList({ project, lanes, head, card }: { project: string; lanes: Lane[]; head: ReactNode; card: (l: Lane, i: number, onMove: (by: 1 | -1) => void) => ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  const put = useLook((s) => s.order[project]) ?? NONE;
  const setOrder = useLook((s) => s.setOrder);
  const pending = useStore((s) => s.pending);
  const awake = (l: Lane) => isUp(l.s) || l.s.status === "crashed" || pending[l.s.key] === "starting" || pending[l.s.key] === "restarting";
  const sorted = inOrder(lanes, orderName, put);
  const groups = [sorted.filter(awake), sorted.filter((l) => !awake(l))];
  const rows = groups.flat();

  // (what the listeners of a pull read: they live longer than one drawing)
  const now = useRef({ put, groups, sorted });
  now.current = { put, groups, sorted };
  const drag = useRef<Drag | null>(null);
  const rowOf = (name: string) => [...(box.current?.querySelectorAll<HTMLElement>("[data-name]") ?? [])].find((el) => el.dataset.name === name);
  const shift = (name: string, by: 1 | -1) => {
    const g = now.current.groups.find((x) => x.some((l) => orderName(l) === name))?.map(orderName);
    const i = g?.indexOf(name) ?? -1;
    if (!g || i + by < 0 || i + by >= g.length) return;
    [g[i], g[i + by]] = [g[i + by], g[i]];
    setOrder(project, placed(now.current.put, now.current.sorted.map(orderName), g));
  };

  /** Lays the pulled row under the pointer, and lets it change places with the one whose middle it has passed. */
  const follow = () => {
    const d = drag.current;
    const el = d?.on ? rowOf(d.name) : undefined;
    const g = d && now.current.groups.find((x) => x.some((l) => orderName(l) === d.name));
    if (!d || !el || !g || !box.current) return;
    const own = g.map((l) => rowOf(orderName(l))!);
    const last = own[own.length - 1];
    const top = Math.max(own[0].offsetTop - 8, Math.min(last.offsetTop + last.offsetHeight - el.offsetHeight + 8, d.y - box.current.getBoundingClientRect().top - d.grip));
    el.style.transform = `translateY(${top - el.offsetTop}px)`;
    const mid = (x: HTMLElement) => x.offsetTop + x.offsetHeight / 2;
    const i = own.indexOf(el);
    if (own[i + 1] && top + el.offsetHeight > mid(own[i + 1])) shift(d.name, 1);
    else if (own[i - 1] && top < mid(own[i - 1])) shift(d.name, -1);
  };

  // what changes its place goes there, wherever it was drawn last
  const places = useRef(new Map<string, { mid: number; tall: boolean }>());
  const going = useRef(new Map<string, Animation>());
  useLayoutEffect(() => {
    let moved = false;
    for (const el of box.current!.querySelectorAll<HTMLElement>("[data-name]")) {
      const name = el.dataset.name!;
      const was = places.current.get(name);
      const is = { mid: el.offsetTop + el.offsetHeight / 2, tall: el.hasAttribute("data-tall") };
      places.current.set(name, is);
      if (!was || still()) continue;
      if (is.tall && !was.tall) for (const u of el.querySelectorAll(".use-of")) u.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 420, delay: 120, easing: "ease-out", fill: "backwards" });
      const by = was.mid - is.mid;
      if (Math.abs(by) < 1 || (drag.current?.on && drag.current.name === name)) continue;
      const old = going.current.get(name);
      const off = old?.playState === "running" ? new DOMMatrix(getComputedStyle(el).transform).m42 : 0;
      old?.cancel();
      going.current.set(name, el.animate([{ transform: `translateY(${by + off}px)` }, { transform: "none" }], { duration: 380, easing: EASE }));
      moved = true;
    }
    // (a second press must not land on the row that has just slid under the pointer)
    if (moved && !drag.current) {
      const el = box.current!;
      el.dataset.moving = "";
      clearTimeout(Number(el.dataset.timer));
      el.dataset.timer = String(setTimeout(() => delete el.dataset.moving, 380));
    }
    follow();
  });

  const [fresh, setFresh] = useState(true);
  useEffect(() => {
    const id = setTimeout(() => setFresh(false), 900);
    return () => clearTimeout(id);
  }, []);

  const stop = useRef<(() => void) | null>(null);
  useEffect(() => () => stop.current?.(), []);
  const take = (e: React.PointerEvent) => {
    const el = (e.target as Element).closest<HTMLElement>("[data-name]");
    if (e.button || !el || (e.target as Element).closest("button, a, input") || stop.current) return;
    drag.current = { name: el.dataset.name!, grip: e.clientY - el.getBoundingClientRect().top, y: e.clientY, began: e.clientY, on: false, before: undefined };
    const move = (m: PointerEvent) => {
      const d = drag.current;
      if (!d) return;
      d.y = m.clientY;
      if (!d.on) {
        if (Math.abs(d.y - d.began) < FAR) return;
        d.on = true;
        d.before = now.current.put;
        going.current.get(d.name)?.cancel();
        rowOf(d.name)?.setAttribute("data-pulled", "");
        box.current?.setAttribute("data-pulling", "");
      }
      follow();
    };
    const end = (back: boolean) => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", cancel);
      window.removeEventListener("keydown", key, true);
      stop.current = null;
      const d = drag.current;
      drag.current = null;
      if (!d?.on) return;
      const row = rowOf(d.name);
      box.current?.removeAttribute("data-pulling");
      if (row) {
        const from = row.style.transform;
        row.style.transform = "";
        row.removeAttribute("data-pulled");
        if (!still()) going.current.set(d.name, row.animate([{ transform: from }, { transform: "none" }], { duration: 260, easing: EASE }));
      }
      if (back) setOrder(project, d.before ?? []);
      // (letting go is not a press on the row)
      const eat = (c: MouseEvent) => (c.stopPropagation(), c.preventDefault());
      window.addEventListener("click", eat, { capture: true, once: true });
      setTimeout(() => window.removeEventListener("click", eat, true), 0);
    };
    const up = () => end(false);
    const cancel = () => end(true);
    const key = (k: KeyboardEvent) => {
      if (k.key !== "Escape" || !drag.current?.on) return;
      k.preventDefault();
      k.stopPropagation();
      end(true);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cancel);
    window.addEventListener("keydown", key, true);
    stop.current = cancel;
  };

  return (
    <div className="svc-list" data-testid="services" ref={box} data-fresh={fresh || undefined} onPointerDown={take}>
      {head}
      {rows.map((l, i) =>
        card(l, i, (by) => {
          shift(orderName(l), by);
          // (a row that is moved in the page loses the keyboard)
          requestAnimationFrame(() => rowOf(orderName(l))?.focus());
        }),
      )}
    </div>
  );
}
