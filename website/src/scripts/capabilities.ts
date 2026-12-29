// The little lives inside the app replicas of the Capabilities section.
// Each one is "armed" (hidden parts) and revealed when it scrolls in; what moves in it runs only while it is on screen.
const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
const $ = <T extends Element = HTMLElement>(s: string, r: ParentNode) => r.querySelector<T>(s)!;
const $$ = <T extends Element = HTMLElement>(s: string, r: ParentNode) => [...r.querySelectorAll<T>(s)];

type Stop = () => void;
const later = () => {
  const ids: number[] = [];
  return { at: (ms: number, f: () => void) => void ids.push(window.setTimeout(f, ms)), each: (ms: number, f: () => void) => void ids.push(window.setInterval(f, ms)), stop: () => ids.forEach((t) => (clearInterval(t), clearTimeout(t))) };
};

/** Starts what moves in a replica; the returned function stops it and puts everything back. */
const kinds: Record<string, (w: HTMLElement) => Stop> = {
  // the numbers breathe
  processes(w) {
    const l = later();
    const mbs = $$("[data-mb]", w);
    const pct = $("[data-pct]", w);
    l.each(2000, () => {
      mbs.forEach((el) => (el.textContent = `${Math.round(Number(el.dataset.mb) + (Math.random() - 0.5) * 8)} MB`));
      pct.textContent = `${Math.round(14 + (Math.random() - 0.5) * 6)}%`;
    });
    return () => (l.stop(), mbs.forEach((el) => (el.textContent = `${el.dataset.mb} MB`)), (pct.textContent = "14%"));
  },
  // the name is typed, and what will be created follows it
  newtree(w) {
    const l = later();
    const typed = $("[data-typed]", w);
    const full = typed.textContent!;
    const names = $$("[data-en]", w);
    const set = (s: string) => ((typed.textContent = s), names.forEach((n) => (n.textContent = s || "…")));
    set("");
    for (let i = 1; i <= full.length; i++) l.at(700 + i * 90, () => set(full.slice(0, i)));
    return () => (l.stop(), set(full));
  },
  // the program on image-api's port is taken over: the service has its port again
  ports(w) {
    const l = later();
    l.at(2400, () => w.classList.add("press"));
    l.at(2650, () => (w.classList.remove("press"), w.classList.add("took")));
    return () => (l.stop(), w.classList.remove("press", "took"));
  },
  // the switch goes on, a file changes, the service restarts by itself
  settings(w) {
    const l = later();
    const sw = $("[data-switch]", w);
    const dot = $("[data-dot]", w);
    const late = $$("[data-late]", w);
    l.at(1500, () => (sw.classList.add("on"), w.classList.add("on")));
    l.at(3200, () => (late[0].classList.add("show"), dot.classList.add("boot")));
    l.at(4600, () => (late[1].classList.add("show"), dot.classList.remove("boot")));
    return () => (l.stop(), sw.classList.remove("on"), w.classList.remove("on"), dot.classList.remove("boot"), late.forEach((x) => x.classList.remove("show")));
  },
};

if (!reduced) {
  const stops = new Map<HTMLElement, Stop>();
  const wins = $$("[data-win]", document).filter((w) => w.dataset.win! in kinds);
  // a replica may have a card beside it (.nt): arm and reveal both together
  const host = (w: HTMLElement) => w.closest<HTMLElement>(".nt") ?? w;
  wins.forEach((w) => host(w).setAttribute("data-armed", ""));
  const io = new IntersectionObserver(
    (es) =>
      es.forEach((e) => {
        const w = e.target as HTMLElement;
        if (e.isIntersecting && e.intersectionRatio >= 0.3) {
          if (stops.has(w)) return;
          host(w).setAttribute("data-in", "");
          stops.set(w, kinds[w.dataset.win!](w));
        } else if (!e.isIntersecting && stops.has(w)) {
          stops.get(w)!();
          stops.delete(w);
          host(w).removeAttribute("data-in");
        }
      }),
    { threshold: [0, 0.3] },
  );
  wins.forEach((w) => io.observe(w));
}
