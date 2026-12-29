// The opening scene (src/components/Hero.astro): a replica of Kovra's main window that rises on scroll, then a camera tour.
// Everything is driven by one number, the scroll progress of the pinned hero (0 .. 1); the camera is a transform on a wrapper.
import gsap from "gsap";
import { ScrollTrigger } from "gsap/ScrollTrigger";

gsap.registerPlugin(ScrollTrigger);

const root = document.querySelector<HTMLElement>("[data-hero]");
if (root) init(root);

type Rect = { x: number; y: number; w: number; h: number };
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
  // ---------------------------------------------------------------- the window is alive while it is on screen
  let live = false;
  new IntersectionObserver((es) => es.forEach((e) => (live = e.isIntersecting)), { threshold: 0 }).observe(root);
  const clamp = (n: number, a: number, b: number) => Math.min(b, Math.max(a, n));

  // the numbers breathe around their value; the charts show twenty minutes, so they stand still like in the app
  const nums = qa(".w-m").map((el) => {
    const isCpu = el.dataset.cpu !== undefined;
    return { out: q("b", el), isCpu, base: Number(isCpu ? el.dataset.cpu : el.dataset.mem) };
  });
  const tick = () => {
    for (const n of nums) {
      const v = n.isCpu ? Math.max(0.2, n.base + (Math.random() - 0.5) * 1.6) : n.base + (Math.random() - 0.5) * 6;
      n.out.textContent = n.isCpu ? `${v.toFixed(1)}%` : `${Math.round(v)} MB`;
    }
  };

  // requests come in on the output page
  const linesEl = q("[data-lines]");
  const reqsEl = q("[data-reqs]");
  const reqs = qa(".ol b", linesEl)[0].closest<HTMLElement>(".ol")!;
  const paths: [string, string][] = [
    ["GET", "/api/images?page=2"],
    ["POST", "/api/images/thumbnail"],
    ["GET", "/api/images/9932"],
    ["GET", "/api/images/9940/meta"],
    ["PUT", "/api/images/9932/tags"],
  ];
  let count = 3;
  let clock = 11 * 3600 + 7 * 60 + 30;
  const two = (n: number) => String(n).padStart(2, "0");
  const addLine = () => {
    const [verb, path] = paths[count % paths.length];
    const row = reqs.cloneNode(true) as HTMLElement;
    row.classList.add("new");
    q(".tm", row).textContent = `${two(Math.floor(clock / 3600))}:${two(Math.floor(clock / 60) % 60)}:${two(clock % 60)}`;
    q(".vb", row).textContent = verb;
    q(".tx", row).textContent = path;
    clock += 2 + Math.floor(Math.random() * 9);
    linesEl.append(row);
    if (linesEl.children.length > 18) linesEl.firstElementChild!.remove();
    reqsEl.textContent = String(++count);
  };
  const turn = (page: string) => {
    if (win.dataset.page !== page) win.dataset.page = page;
  };
  if (!window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
    window.setInterval(() => live && !document.hidden && tick(), 2000);
    window.setInterval(() => live && !document.hidden && win.dataset.page === "out" && addLine(), 1500);
  }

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

      const stop = (r: Rect): Cam => {
        const s = clamp(Math.min((vw - 144) / r.w, (regionH - 8) / r.h), fitS, 1.7);
        return { px: r.x + r.w / 2, py: r.y + r.h / 2, cx: vw / 2, cy: cyR, s, rot: 0 };
      };
      // A: the services of the main directory; B: the side bar and the worktrees beside it; C: the output
      const side = 260;
      const A = stop({ x: side, y: 72, w: W - side, h: 400 });
      const B = stop({ x: 0, y: 0, w: 860, h: 500 });
      const C = stop({ x: side, y: 0, w: 700, h: 470 });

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

      turn(p < 0.415 ? "main" : p < 0.62 || p > 0.83 ? "trees" : "out");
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
    render(0);
    ready(true);
    document.fonts?.ready.then(() => {
      ScrollTrigger.refresh();
    });
    (window as unknown as { __hx: unknown }).__hx = { span: () => st.end - st.start, start: () => st.start };

    return () => {
      gsap.ticker.remove(loop);
      st.kill();
      gsap.set([cam, tilt, win, head, ...caps], { clearProps: "all" });
      turn("main");
    };
  });

  // reduced motion or a narrow screen: no pin, a still window scaled to fit
  mm.add("(max-width: 899px), (prefers-reduced-motion: reduce)", () => {
    const fit = () => {
      const vw = root.clientWidth;
      const margin = vw < 900 ? 32 : 120;
      root.style.setProperty("--k", String(Math.min(1, (vw - margin) / win.offsetWidth)));
    };
    fit();
    ready();
    window.addEventListener("resize", fit);
    return () => window.removeEventListener("resize", fit);
  });
}
