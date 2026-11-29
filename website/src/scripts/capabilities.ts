// The little lives inside the app replicas of the Capabilities section.
// Each crop is "armed" (hidden parts) and revealed when it scrolls in; its live bits run only while it is on screen.
const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
const $ = <T extends Element = HTMLElement>(s: string, r: ParentNode) => r.querySelector<T>(s);
const $$ = <T extends Element = HTMLElement>(s: string, r: ParentNode) => [...r.querySelectorAll<T>(s)];

type Stop = () => void;
const clock = (s: number) => `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
const secs = (t: string) => {
  const [m, s] = t.split(":").map(Number);
  return m * 60 + s;
};

/** Starts a crop's live behaviour; the returned function stops it and puts everything back. */
const kinds: Record<string, (w: HTMLElement) => Stop> = {
  overview(w) {
    const timers: number[] = [];
    // uptimes tick, CPU numbers breathe
    const ups = $$("[data-up]", w).map((el) => ({ el, base: secs(el.dataset.up!), t0: Date.now() }));
    timers.push(window.setInterval(() => ups.forEach((u) => (u.el.textContent = clock(u.base + Math.round((Date.now() - u.t0) / 1000)))), 1000));
    const uses = $$("[data-use]", w).filter((e) => /%/.test(e.textContent || "")).map((el) => ({ el, txt: el.textContent!, v: parseFloat(el.textContent!) }));
    timers.push(window.setInterval(() => uses.forEach((u) => (u.el.textContent = u.txt.replace(/[\d.]+%/, `${Math.max(0.3, u.v + (Math.random() - 0.5) * 1.2).toFixed(1)}%`))), 2400));
    // the process that was starting comes up
    const row = $("[data-row='boot']", w);
    const dot = row && $("[data-dot]", row), label = row && $("[data-label]", row);
    const upEl = row && $$("span", row).find((s) => s.textContent === "—");
    const run = $("[data-c='run']", w)!, ok = $("[data-c='ok']", w)!;
    const wait = window.setTimeout(() => {
      if (!dot || !label) return;
      dot.className = "k-dot";
      label.textContent = "运行中";
      run.textContent = "0";
      ok.textContent = "6";
      if (upEl) {
        const t0 = Date.now();
        upEl.textContent = "00:00";
        timers.push(window.setInterval(() => (upEl.textContent = clock(Math.round((Date.now() - t0) / 1000))), 1000));
      }
    }, 2600);
    timers.push(wait);
    return () => {
      timers.forEach((t) => (clearInterval(t), clearTimeout(t)));
      ups.forEach((u) => (u.el.textContent = clock(u.base)));
      uses.forEach((u) => (u.el.textContent = u.txt));
      if (dot && label) {
        dot.className = "k-dot run";
        label.textContent = "启动中";
        run.textContent = "1";
        ok.textContent = "5";
        if (upEl) upEl.textContent = "—";
      }
    };
  },
  isolation(w) {
    const timers: number[] = [];
    const typed = $("[data-typed]", w)!;
    const full = typed.textContent || "";
    const names = $$("[data-en]", w);
    const set = (s: string) => ((typed.textContent = s), names.forEach((n) => (n.textContent = s || "…")));
    set("");
    let i = 0;
    timers.push(
      window.setTimeout(() => {
        timers.push(
          window.setInterval(() => {
            set(full.slice(0, ++i));
            if (i >= full.length) timers.forEach(clearInterval);
          }, 90),
        );
      }, 700),
    );
    return () => {
      timers.forEach((t) => (clearInterval(t), clearTimeout(t)));
      set(full);
    };
  },
  external(w) {
    const det = $("[data-det]", w)!;
    const t = window.setTimeout(() => det.classList.add("open"), 1500);
    return () => (clearTimeout(t), det.classList.remove("open"));
  },
  logs(w) {
    const late = $$("[data-late]", w);
    const pill = $("[data-errp]", w)!, cnt = $("[data-errc]", w)!;
    const timers: number[] = [];
    late.forEach((l, i) =>
      timers.push(
        window.setTimeout(() => {
          l.classList.add("show");
          if (i === 0) {
            cnt.textContent = "2";
            pill.textContent = "错误 2 / 2";
            pill.classList.remove("bump");
            void pill.offsetWidth;
            pill.classList.add("bump");
          }
        }, 1800 + i * (i > 1 ? 1300 : 160)),
      ),
    );
    return () => {
      timers.forEach(clearTimeout);
      late.forEach((l) => l.classList.remove("show"));
      cnt.textContent = "1";
      pill.textContent = "错误 1 / 1";
      pill.classList.remove("bump");
    };
  },
};

if (!reduced) {
  const stops = new Map<HTMLElement, Stop>();
  const wins = $$("[data-win]", document);
  // a crop may have a satellite card beside it (inside .iso / .ext): arm and reveal the whole stage together
  const host = (w: HTMLElement) => (w.closest(".iso, .ext") as HTMLElement) || w;
  wins.forEach((w) => host(w).setAttribute("data-armed", ""));
  const io = new IntersectionObserver(
    (es) =>
      es.forEach((e) => {
        const w = e.target as HTMLElement;
        const h = host(w);
        if (e.isIntersecting && e.intersectionRatio >= 0.2) {
          if (stops.has(w)) return;
          h.setAttribute("data-in", "");
          h.setAttribute("data-live", "");
          stops.set(w, kinds[w.dataset.win!]?.(w) ?? (() => {}));
        } else if (!e.isIntersecting && stops.has(w)) {
          stops.get(w)!();
          stops.delete(w);
          h.removeAttribute("data-live");
          h.removeAttribute("data-in");
        }
      }),
    { threshold: [0, 0.2] },
  );
  wins.forEach((w) => io.observe(w));
}
