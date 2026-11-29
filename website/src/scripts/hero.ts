// The opening scene (src/components/Hero.astro): a replica of Kovra's main window that rises on scroll, then a camera tour.
// Everything is driven by one number, the scroll progress of the pinned hero (0 .. 1); the camera is a transform on a wrapper.
import gsap from "gsap";
import { ScrollTrigger } from "gsap/ScrollTrigger";

gsap.registerPlugin(ScrollTrigger);

const root = document.querySelector<HTMLElement>("[data-hero]");
if (root) init(root);

type Pt = { x: number; y: number; w: number; h: number };
type Cam = { px: number; py: number; cx: number; cy: number; s: number; rot: number };

function init(root: HTMLElement) {
  const q = <T extends Element = HTMLElement>(s: string, r: ParentNode = root) => r.querySelector<T>(s)!;
  const qa = <T extends Element = HTMLElement>(s: string, r: ParentNode = root) => [...r.querySelectorAll<T>(s)];
  const W = Number(root.dataset.w);
  const H = Number(root.dataset.h);
  const pin = q(".hx-pin");
  const head = q("[data-head]");
  const cam = q("[data-cam]");
  const tilt = q("[data-tilt]");
  const win = q("[data-win]");
  const caps = qa("[data-cap]");
  const leads = q<SVGSVGElement>("[data-leads]");
  const cos = qa("[data-co]");
  const warn = q("[data-t='warn']");

  /** position of an element inside the window, in the window's own (design) pixels, independent of any transform */
  const rel = (el: HTMLElement): Pt => {
    let x = 0;
    let y = 0;
    let e: HTMLElement | null = el;
    while (e && e !== win) {
      x += e.offsetLeft;
      y += e.offsetTop;
      e = e.offsetParent as HTMLElement | null;
    }
    return { x, y, w: el.offsetWidth, h: el.offsetHeight };
  };
  const t = (name: string) => q(`[data-t='${name}']`);

  // ---------------------------------------------------------------- callouts: chips with a leader line to a point of the UI
  const NS = "http://www.w3.org/2000/svg";
  const layoutCallouts = () => {
    leads.replaceChildren();
    const gap = 14;
    cos.forEach((co) => {
      const target = rel(t(co.dataset.co!));
      const cw = co.offsetWidth;
      const ch = co.offsetHeight;
      let cx: number;
      let cy: number;
      let tx: number;
      let ty: number;
      if (co.dataset.from === "r") {
        // on the paper to the left of the window, leader to the left edge of the target
        tx = target.x + 3;
        ty = target.y + target.h / 2;
        co.style.left = `${-gap - cw}px`;
        co.style.top = `${ty - ch / 2 - 16}px`;
        cx = -gap;
        cy = ty - 16;
      } else {
        // on the paper to the right of the window, leader to the right end of the target
        tx = target.x + target.w + 1;
        ty = target.y + target.h / 2;
        co.style.left = `${W + gap}px`;
        co.style.top = `${ty - ch / 2 - 14}px`;
        cx = W + gap;
        cy = ty - 14;
      }
      const d = `M${cx} ${cy}L${tx} ${ty}`;
      for (const cls of ["under", "over"]) {
        const p = document.createElementNS(NS, "path");
        p.setAttribute("class", cls);
        p.setAttribute("d", d);
        leads.append(p);
      }
      const ring = document.createElementNS(NS, "circle");
      ring.setAttribute("class", "ring");
      ring.setAttribute("cx", String(tx));
      ring.setAttribute("cy", String(ty));
      ring.setAttribute("r", "4");
      const dot = document.createElementNS(NS, "circle");
      dot.setAttribute("class", "dot0");
      dot.setAttribute("cx", String(tx));
      dot.setAttribute("cy", String(ty));
      dot.setAttribute("r", "3.5");
      leads.append(ring, dot);
      void cw;
    });
  };

  // ---------------------------------------------------------------- the live replica (sparklines, uptimes, log), only while on screen
  let live = false;
  new IntersectionObserver((es) => es.forEach((e) => (live = e.isIntersecting)), { threshold: 0 }).observe(root);

  const rows = qa("[data-svc]").map((el) => {
    const use = q(".use", el);
    const sp = q<SVGSVGElement>(".spark", el);
    return {
      up: q(".up", el),
      upS: Number(q(".up", el).dataset.up),
      txt: q(".tx", el),
      cpu: Number(use.dataset.cpu),
      mem: Number(use.dataset.mem),
      base: Number(use.dataset.cpu),
      line: q<SVGPathElement>(".ln", sp),
      area: q<SVGPathElement>(".fa", sp),
      v: sp.dataset.v!.split(",").map(Number),
    };
  });
  const clamp = (n: number, a: number, b: number) => Math.min(b, Math.max(a, n));
  const fmtUp = (s: number) => (s >= 3600 ? `${Math.floor(s / 3600)}:${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}` : `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`);
  const tick = () => {
    for (const r of rows) {
      r.upS++;
      r.up.textContent = fmtUp(r.upS);
      r.cpu = clamp(r.cpu + (Math.random() - 0.5) * 1.3 + (r.base - r.cpu) * 0.15, 0.1, r.base * 2.4 + 1);
      r.mem = clamp(r.mem + (Math.random() - 0.45) * 2.2, 90, 900);
      r.txt.textContent = `${r.cpu.toFixed(1)}% · ${Math.round(r.mem)} MB`;
      r.v.push(clamp(0.12 + r.cpu / (r.base * 2.4 + 1) * 0.8, 0.06, 0.95));
      r.v.shift();
      const pts = r.v.map((y, i) => `${((i / (r.v.length - 1)) * 56).toFixed(1)},${(15 - y * 13).toFixed(1)}`);
      r.line.setAttribute("d", `M${pts.join("L")}`);
      r.area.setAttribute("d", `M${pts.join("L")}L56,16L0,16Z`);
    }
  };

  // the merged log: new lines stream in, now and then a red one
  const linesEl = q("[data-lines]");
  const errsEl = q("[data-errs]");
  const names = ["主环境", "682-login", "pay-page", "686-search"];
  const colors = ["var(--lane-0)", "var(--lane-3)", "var(--lane-1)", "var(--lane-2)"];
  const lvText: Record<string, string> = { info: "信息", warn: "警告", error: "错误" };
  type L = [number, string, string, string];
  const okPool: L[] = [
    [0, "web", "info", "[vite] hmr update /src/views/Orders.vue"],
    [0, "api", "info", 'INFO:     127.0.0.1:52114 - "GET /api/orders?page=2 HTTP/1.1" 200 OK'],
    [0, "worker", "info", "[worker] job sync_inventory finished in 0.42s"],
    [0, "api", "info", 'INFO:     127.0.0.1:52130 - "GET /api/health HTTP/1.1" 200 OK'],
    [1, "api", "info", 'INFO:     127.0.0.1:51236 - "POST /auth/session HTTP/1.1" 200 OK'],
    [1, "worker", "info", "[worker] token cleanup: 12 expired sessions removed"],
    [1, "api", "info", 'INFO:     127.0.0.1:51260 - "GET /auth/me HTTP/1.1" 200 OK'],
    [2, "web", "info", "[vite] page reload src/pages/Checkout.vue"],
    [2, "api", "info", "INFO  PayController - POST /api/pay/intent 200 (48 ms)"],
    [2, "worker", "info", "[worker] settled 3 payments, queue depth 0"],
    [2, "api", "warn", "WARN  HikariPool-1 - connection pool at 80% (16/20)"],
    [3, "web", "info", "[vite] waiting for api :8030 …  (attempt 3/10)"],
    [3, "api", "warn", "WARN  elasticsearch: slow query 812 ms /products/_search"],
    [0, "web", "info", "[vite] hmr update /src/components/Header.vue"],
  ];
  const errPool: L[] = [
    [3, "api", "error", "ERROR    elasticsearch: connection refused 127.0.0.1:9200 (retry 3/5)"],
    [2, "api", "error", "ERROR PayController - POST /api/pay/refund 502 upstream timeout"],
    [1, "web", "error", "Error: listen EADDRINUSE: address already in use :::3010"],
  ];
  let clock = (14 * 3600 + 32 * 60 + 7) * 1000 + 240;
  let errs = 1;
  let lastErr = false;
  const fmtClock = (ms: number) => {
    const d = Math.floor(ms / 1000);
    return `${String(Math.floor(d / 3600) % 24).padStart(2, "0")}:${String(Math.floor(d / 60) % 60).padStart(2, "0")}:${String(d % 60).padStart(2, "0")}.${String(Math.floor(ms % 1000)).padStart(3, "0")}`;
  };
  const pick = <T>(a: T[]) => a[Math.floor(Math.random() * a.length)];
  const addLine = () => {
    const isErr = !lastErr && Math.random() < 0.2;
    lastErr = isErr;
    const [e, s, lv, m] = isErr ? pick(errPool) : pick(okPool);
    clock += 400 + Math.random() * 900;
    const row = document.createElement("div");
    row.className = `ln ${lv} new`;
    const ts = document.createElement("span");
    ts.className = "ts";
    ts.textContent = fmtClock(clock);
    const lvl = document.createElement("span");
    lvl.className = "lvl";
    lvl.textContent = lvText[lv];
    const tag = document.createElement("span");
    tag.className = "tag";
    const dot = document.createElement("i");
    dot.style.background = colors[e];
    tag.append(dot, `${names[e]}·${s}`);
    const ms = document.createElement("span");
    ms.className = "ms";
    ms.textContent = m;
    row.append(ts, lvl, tag, ms);
    linesEl.append(row);
    while (linesEl.children.length > 7) linesEl.firstElementChild!.remove();
    if (isErr) errsEl.textContent = String(++errs);
  };
  let logTimer = 0;
  const logLoop = () => {
    if (live && !document.hidden) addLine();
    logTimer = window.setTimeout(logLoop, 900 + Math.random() * 1100);
  };
  logLoop();
  window.setInterval(() => live && !document.hidden && tick(), 1000);

  const ready = (animate = false) => {
    if (animate && window.scrollY < 40) {
      gsap.set(cam, { opacity: 0 });
      gsap.set(win, { y: 52, scale: 0.96, filter: "blur(6px)" });
      root.dataset.ready = "";
      gsap.to(cam, { opacity: 1, duration: 0.75, ease: "power2.out", clearProps: "opacity" });
      gsap.to(win, {
        y: 0,
        scale: 1,
        filter: "blur(0px)",
        duration: 1.1,
        ease: "expo.out",
        clearProps: "transform,filter",
      });
    } else {
      root.dataset.ready = "";
    }
  };

  // ---------------------------------------------------------------- one camera, animated or static
  const mm = gsap.matchMedia();

  mm.add("(min-width: 900px) and (prefers-reduced-motion: no-preference)", () => {
    let vw = 0;
    let vh = 0;
    let wps: { p: number; c: Cam }[] = [];
    let cur = 0;
    let target = 0;
    let st: ScrollTrigger;

    const measure = () => {
      vw = pin.clientWidth;
      vh = pin.clientHeight;
      const top = 216;
      const regionH = Math.max(320, vh - top - 28);
      const cyR = top + regionH / 2;
      const fitS = clamp(Math.min((vw - 96) / W, regionH / H), 0.3, 1.04);
      const full: Cam = { px: W / 2, py: H / 2, cx: vw / 2, cy: cyR, s: fitS, rot: 0 };

      const stop = (r: Pt, maxW?: number): Cam => {
        const w = maxW ?? r.w;
        const s = clamp(Math.min((vw - 144) / w, (regionH - 16) / r.h), fitS, 1.55);
        return { px: r.x + w / 2, py: r.y + r.h / 2, cx: vw / 2, cy: cyR, s, rot: 0 };
      };
      // A: the process table
      const tbl = rel(t("table"));
      const A = stop(tbl);
      // B: the group header, the crashed row and the external-process warning
      const grp = rel(qa("[data-t='grp']")[1]);
      const wr = rel(warn);
      const bRect: Pt = { x: grp.x, y: grp.y - 4, w: 700, h: wr.y + wr.h - grp.y + 12 };
      const B = stop(bRect, 700);
      // C: the log panel
      const lg = rel(t("log"));
      const C0 = stop({ x: lg.x, y: lg.y - 6, w: lg.w, h: lg.h + 6 });
      // the log sits low in the window: keep its bottom edge near the bottom of the screen, with the table above it for context
      const C: Cam = { ...C0, cy: vh - 22 - 16 - (C0.s * (lg.h + 6)) / 2 };

      // first paint: the window peeks in under the headline, tilted
      const s0 = clamp((vw - 352) / W, 0.4, 1.08);
      const headBottom = head.offsetTop + head.offsetHeight;
      const top0 = headBottom + 40;
      const intro: Cam = { px: W / 2, py: H / 2, cx: vw / 2, cy: top0 + (s0 * H) / 2, s: s0, rot: 16 };

      wps = [
        { p: 0, c: intro },
        { p: 0.16, c: full },
        { p: 0.2, c: full },
        { p: 0.3, c: A },
        { p: 0.4, c: A },
        { p: 0.48, c: B },
        { p: 0.58, c: B },
        { p: 0.66, c: C },
        { p: 0.78, c: C },
        { p: 0.88, c: full },
        { p: 1, c: full },
      ];
    };

    const ease = gsap.parseEase("power2.inOut");
    const lerp = (a: number, b: number, k: number) => a + (b - a) * k;
    const win01 = (p: number, a: number, b: number) => clamp((p - a) / (b - a), 0, 1);
    const smooth = (x: number) => x * x * (3 - 2 * x);

    const camAt = (p: number): Cam => {
      let i = 0;
      while (i < wps.length - 2 && p > wps[i + 1].p) i++;
      const a = wps[i];
      const b = wps[i + 1];
      const k = ease(clamp((p - a.p) / (b.p - a.p), 0, 1));
      return {
        px: lerp(a.c.px, b.c.px, k),
        py: lerp(a.c.py, b.c.py, k),
        cx: lerp(a.c.cx, b.c.cx, k),
        cy: lerp(a.c.cy, b.c.cy, k),
        s: Math.exp(lerp(Math.log(a.c.s), Math.log(b.c.s), k)),
        rot: lerp(a.c.rot, b.c.rot, k),
      };
    };

    const capWin = [
      [0.19, 0.245, 0.385, 0.43],
      [0.43, 0.48, 0.565, 0.61],
      [0.61, 0.66, 0.765, 0.81],
      [0.86, 0.91, 9, 10],
    ];

    const render = (p: number) => {
      const c = camAt(p);
      const x = c.cx - vw / 2 - c.s * (c.px - W / 2);
      const y = c.cy - vh / 2 - c.s * (c.py - H / 2);
      gsap.set(cam, { x, y, scale: c.s });
      gsap.set(tilt, { rotationX: c.rot });

      // the headline leaves
      const hp = smooth(win01(p, 0, 0.11));
      gsap.set(head, { opacity: 1 - hp, y: -hp * 70, scale: 1 - hp * 0.03 });
      head.style.pointerEvents = hp > 0.5 ? "none" : "";

      // captions
      caps.forEach((el, i) => {
        const [a, b, c2, d] = capWin[i];
        const o = smooth(win01(p, a, b)) * (1 - smooth(win01(p, c2, d)));
        const dy = p < (c2 + d) / 2 ? (1 - smooth(win01(p, a, b))) * 16 : -smooth(win01(p, c2, d)) * 12;
        gsap.set(el, { opacity: o, y: dy });
      });

      // callouts: here at the start and at the end, out of the way during the tour
      // not at first paint (the tilted window is wider than the screen there and the chips would be cut off): once it has settled
      const co = smooth(win01(p, 0.07, 0.13)) * (1 - smooth(win01(p, 0.18, 0.25))) + smooth(win01(p, 0.9, 0.97));
      const coV = clamp(co, 0, 1);
      cos.forEach((el, i) => {
        // a short stagger when they first appear
        const k = clamp(coV * 1.4 - i * 0.12, 0, 1);
        el.style.opacity = String(k);
        el.style.transform = `translateY(${(1 - k) * 8}px)`;
      });
      leads.style.opacity = String(coV);

      warn.classList.toggle("hx-focus", p > 0.42 && p < 0.62);
    };

    st = ScrollTrigger.create({
      trigger: root,
      start: "top top",
      end: () => `+=${Math.round(window.innerHeight * 5.4)}`,
      pin: pin,
      pinSpacing: true,
      anticipatePin: 1,
      invalidateOnRefresh: true,
      onRefresh: (self) => {
        measure();
        target = cur = self.progress;
        render(cur);
      },
      onUpdate: (self) => {
        target = self.progress;
      },
    });

    const loop = (_: number, dt: number) => {
      if (Math.abs(target - cur) < 0.00005) return;
      cur += (target - cur) * (1 - Math.exp(-dt / 1000 * 11));
      render(cur);
    };
    gsap.ticker.add(loop);

    measure();
    layoutCallouts();
    render(0);
    ready(true);
    document.fonts?.ready.then(() => {
      layoutCallouts();
      ScrollTrigger.refresh();
    });
    (window as unknown as { __hx: unknown }).__hx = { span: () => st.end - st.start, start: () => st.start };

    return () => {
      gsap.ticker.remove(loop);
      st.kill();
      gsap.set([cam, tilt, win, head, ...caps], { clearProps: "all" });
      cos.forEach((el) => {
        el.style.opacity = "";
        el.style.transform = "";
      });
      leads.style.opacity = "";
      warn.classList.remove("hx-focus");
    };
  });

  // reduced motion or a narrow screen: no pin, a still window scaled to fit
  mm.add("(max-width: 899px), (prefers-reduced-motion: reduce)", () => {
    const fit = () => {
      const vw = root.clientWidth;
      const margin = vw < 900 ? 32 : 380;
      root.style.setProperty("--k", String(Math.min(1, (vw - margin) / W)));
    };
    fit();
    layoutCallouts();
    ready();
    window.addEventListener("resize", fit);
    document.fonts?.ready.then(layoutCallouts);
    return () => window.removeEventListener("resize", fit);
  });

  void logTimer;
}
