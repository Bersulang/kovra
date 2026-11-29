// The motion of the "Parallel" page: Lenis for the scroll itself, GSAP ScrollTrigger for the scenes.
import gsap from "gsap";
import { ScrollTrigger } from "gsap/ScrollTrigger";
import Lenis from "lenis";
// the nav and the opening scene live in their own files; they run first, so their triggers come before the rest
import "./nav";
import "./hero";
import { polish } from "./polish";
import { initWhy } from "./why";

gsap.registerPlugin(ScrollTrigger);
const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
const $ = <T extends Element = HTMLElement>(s: string, r: ParentNode = document) => r.querySelector<T>(s);
const $$ = <T extends Element = HTMLElement>(s: string, r: ParentNode = document) => [...r.querySelectorAll<T>(s)];

// ---- scrolling ----
let lenis: Lenis | undefined;
if (!reduced) {
  lenis = new Lenis({ lerp: 0.085 });
  const l = lenis;
  l.on("scroll", ScrollTrigger.update);
  gsap.ticker.add((t) => l.raf(t * 1000));
  gsap.ticker.lagSmoothing(0);
  $$<HTMLAnchorElement>('a[href^="#"]').forEach((a) =>
    a.addEventListener("click", (e) => {
      const el = $(a.getAttribute("href") || "");
      if (!el) return;
      e.preventDefault();
      l.scrollTo(el as HTMLElement, { offset: 0, duration: 1.6 });
    }),
  );
}

// ---- fade-up on entry ----
const io = new IntersectionObserver(
  (es) =>
    es.forEach((e) => {
      if (e.isIntersecting) {
        e.target.classList.add("in");
        io.unobserve(e.target);
      }
    }),
  { rootMargin: "0px 0px -10% 0px" },
);
$$("[data-reveal]").forEach((el) => io.observe(el));
// ---- ports: the odometer ----
const ports = $("[data-ports]");
if (ports) {
  const reel = $("[data-reel='2']", ports)!;
  const steps = $$("[data-step-env]", ports);
  // dwell on each number, roll between them
  const roll = (x: number) => {
    const i = Math.floor(x);
    const f = x - i;
    const k = gsap.parseEase("power3.inOut")(gsap.utils.clamp(0, 1, (f - 0.55) / 0.45));
    return Math.min(3, i + k);
  };
  const show = (p: number) => {
    const v = roll(p * 3.6);
    gsap.set(reel, { yPercent: -(v / 4) * 100 });
    const cur = Math.round(v);
    steps.forEach((st, i) => {
      st.classList.toggle("on", i === cur);
      st.style.setProperty("--p", String(gsap.utils.clamp(0, 1, v - i + 1)));
    });
  };
  show(0);
  if (!reduced) ScrollTrigger.create({ trigger: ports, start: "top top", end: "bottom bottom", scrub: true, onUpdate: (s) => show(s.progress) });
  else show(1);
}

// ---- features: the branch grows; a feature lights up when the bar reaches its middle ----
const spine = $("[data-spine]");
if (spine) {
  const fill = $("[data-spine-fill]", spine)!;
  const track = fill.parentElement!.parentElement!;
  if (!reduced) gsap.fromTo(fill, { scaleY: 0 }, { scaleY: 1, ease: "none", scrollTrigger: { trigger: track, start: "top 60%", end: "bottom 60%", scrub: true } });
  else gsap.set(fill, { scaleY: 1 });
  $$("[data-item]", spine).forEach((it) =>
    ScrollTrigger.create({ trigger: it, start: "center 60%", onEnter: () => it.classList.add("lit"), onLeaveBack: () => it.classList.remove("lit") }),
  );
}

initWhy(lenis);
polish("top");

// ---- Git: from one commit, close up, to the whole log ----
const git = $("[data-git]");
if (git) {
  const panel = $("[data-git-panel]", git)!;
  const copy = $("[data-git-copy]", git)!;
  const lines = $$("[data-git-line]", git);
  if (reduced) {
    lines.forEach((l) => (l.style.strokeDashoffset = "0"));
  } else {
    const tl = gsap.timeline({ defaults: { ease: "none" }, scrollTrigger: { trigger: git, start: "top top", end: "bottom bottom", scrub: 0.7 } });
    tl.fromTo(panel, { scale: 2.4, x: () => -window.innerWidth * 0.18 }, { scale: 1, x: 0, duration: 0.55, ease: "power2.inOut" }, 0)
      .fromTo(lines, { strokeDashoffset: 1 }, { strokeDashoffset: 0, duration: 0.5, stagger: 0.06 }, 0.15)
      .fromTo(copy, { opacity: 0, x: -60 }, { opacity: 1, x: 0, duration: 0.25, ease: "power2.out" }, 0.5)
      .fromTo($$(".caps li", git), { opacity: 0, y: 14 }, { opacity: 1, y: 0, duration: 0.2, stagger: 0.02 }, 0.62)
      .to({}, { duration: 0.12 });
  }
}

polish("bottom");

// ---- footer: the giant name rises into its band (返回顶部 is an ordinary #top link) ----
const giant = $("[data-giant] span");
if (giant && !reduced)
  gsap.fromTo(giant, { yPercent: 60 }, { yPercent: 0, ease: "none", scrollTrigger: { trigger: "[data-giant]", start: "top bottom", end: "bottom bottom", scrub: true } });

window.addEventListener("load", () => ScrollTrigger.refresh());
