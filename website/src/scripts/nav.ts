// The top bar (src/components/Nav.astro): condensing into the floating island, the glide highlight + scroll-spy, dark glass
// over the Git stage, the magnetic download button, and the dropdown panels.
import gsap from "gsap";
import { ScrollTrigger } from "gsap/ScrollTrigger";

gsap.registerPlugin(ScrollTrigger);
const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
const $ = <T extends Element = HTMLElement>(s: string, r: ParentNode = document) => r.querySelector<T>(s);
const $$ = <T extends Element = HTMLElement>(s: string, r: ParentNode = document) => [...r.querySelectorAll<T>(s)];
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const clamp = (v: number, a = 0, b = 1) => Math.min(b, Math.max(a, v));

const nav = $("[data-nav]");
const bar = $("[data-bar]");
const cap = $("[data-cap]");
const right = $("[data-right]");
const mark = $("[data-mark]");
const word = $("[data-word]");
const ind = $("[data-ind]");

// ---- condensing: the bar (full width, no background) <-> the island (shrink-wrapped, glass) ----
const TOP_Y = 16;
const ISL_Y = 12;
const ISL_PAD_X = 8;
const ISL_PAD_Y = 6;
const ISL_GAP = 18;
const st = { p: 0 };
let m = { capW: 0, rightW: 0, wordW: 0, markIsl: 26 };
let wantP = 0;

const measure = () => {
  if (!bar || !cap || !right || !mark || !word) return;
  word.style.width = "";
  word.style.marginLeft = "";
  m = {
    capW: cap.offsetWidth,
    rightW: right.offsetWidth,
    wordW: word.offsetWidth,
    markIsl: mark.querySelector("img")!.offsetWidth,
  };
  apply();
};
const apply = () => {
  if (!bar || !cap || !right || !mark || !word) return;
  const p = st.p;
  const topW = Math.min(window.innerWidth - 64, 1440);
  const islW = Math.min(
    m.capW + m.rightW + m.markIsl + ISL_GAP * 2 + ISL_PAD_X * 2,
    window.innerWidth - 24,
  );
  bar.style.width = `${lerp(topW, islW, p)}px`;
  bar.style.top = `${lerp(TOP_Y, ISL_Y, p)}px`;
  bar.style.padding = `${lerp(0, ISL_PAD_Y, p)}px ${lerp(0, ISL_PAD_X, p)}px`;
  bar.style.setProperty("--isl-o", String(p));
  bar.style.setProperty("--cap-o", String(1 - p));
  // the logo stays centred on the page while the sides differ in width; once it is an island it just sits between them
  // (on a phone there is nothing on its left, and it stands there itself)
  mark.style.transform = m.capW ? `translateX(${lerp((m.rightW - m.capW) / 2, 0, p)}px)` : "";
  word.style.width = `${lerp(m.wordW, 0, p)}px`;
  word.style.marginLeft = `${lerp(9, 0, p)}px`;
  word.style.opacity = String(clamp(1 - p * 1.6));
};
const setP = (target: number, instant = false) => {
  if (instant || reduced) {
    gsap.killTweensOf(st);
    st.p = target;
    apply();
    return;
  }
  gsap.to(st, { p: target, duration: 0.75, ease: "power3.inOut", overwrite: true, onUpdate: apply });
};

// ---- the glide highlight: rests on the current page, follows the hovered item ----
const tints: Record<string, string> = {
  home: "var(--e0)",
  docs: "var(--e1)",
  changelog: "var(--e2)",
};
const page = (() => {
  const p = location.pathname.replace(/^\/en(?=\/|$)/, "") || "/";
  if (p.startsWith("/docs")) return "docs";
  if (p.startsWith("/changelog")) return "changelog";
  if (p.startsWith("/download")) return "download";
  return "home";
})();
document.querySelector("[data-spy-cta]")?.classList.toggle("on", page === "download");
const items = $$("[data-spy]", cap ?? document);
let active = page;
let hover: HTMLElement | null = null;
let shown = false;
const itemFor = (id: string) => items.find((i) => i.dataset.spy === id) ?? null;
const offsetX = (el: HTMLElement) => {
  const dd = el.closest<HTMLElement>("[data-dd]");
  return el.offsetLeft + (dd && dd !== el ? dd.offsetLeft : 0);
};
const place = (instant = false) => {
  if (!ind) return;
  const el = hover ?? itemFor(active);
  items.forEach((i) => i.classList.toggle("on", i === itemFor(active)));
  if (!el) {
    shown = false;
    gsap.to(ind, { opacity: 0, duration: reduced ? 0 : 0.25, overwrite: "auto" });
    return;
  }
  ind.style.setProperty("--tint", tints[el.dataset.spy ?? ""] ?? "var(--ink)");
  const vars = { x: offsetX(el), width: el.offsetWidth };
  if (!shown || instant || reduced) {
    gsap.set(ind, vars);
    gsap.to(ind, { opacity: 1, duration: reduced ? 0 : 0.3, overwrite: "auto" });
    shown = true;
  } else {
    gsap.to(ind, { ...vars, opacity: 1, duration: 0.55, ease: "power3.out", overwrite: "auto" });
  }
};
items.forEach((i) => {
  i.addEventListener("pointerenter", () => ((hover = i), place()));
  i.addEventListener("focus", () => ((hover = i), place()));
});
cap?.addEventListener("pointerleave", () => ((hover = null), place()));
cap?.addEventListener("focusout", (e) => {
  if (!cap.contains((e as FocusEvent).relatedTarget as Node)) ((hover = null), place());
});

// ---- scroll: condense, dark glass over the Git stage (home page) ----
let dark = false;
const check = () => {
  const y = window.scrollY;
  const next = y > (wantP ? 24 : 40) ? 1 : 0;
  if (next !== wantP) {
    wantP = next;
    nav?.classList.toggle("scrolled", !!next);
    setP(next);
  }
  // dark glass while the island is over the pinned stage (its rect is read live: the stage is sticky inside [data-git])
  const stage = $("[data-git] .stage") ?? $("[data-git]");
  const r = stage?.getBoundingClientRect();
  const d = !!r && wantP === 1 && r.top < 54 && r.bottom > 30;
  if (d !== dark) {
    dark = d;
    nav?.classList.toggle("dark", d);
  }
};
window.addEventListener("scroll", check, { passive: true });
if ($("[data-git]")) ScrollTrigger.create({ trigger: "[data-git]", start: "top bottom", end: "bottom top", onUpdate: check });

wantP = window.scrollY > 40 ? 1 : 0;
nav?.classList.toggle("scrolled", !!wantP);
st.p = wantP;
measure();
check();
place(true);
window.addEventListener("resize", () => (measure(), place(true)));
document.fonts?.ready.then(() => (measure(), place(true)));

// ---- the download button follows the pointer a few px ----
if (!reduced && window.matchMedia("(hover: hover)").matches) {
  $$("[data-magnet]").forEach((btn) => {
    const zone = btn.parentElement!;
    const qx = gsap.quickTo(btn, "x", { duration: 0.45, ease: "power3.out" });
    const qy = gsap.quickTo(btn, "y", { duration: 0.45, ease: "power3.out" });
    zone.addEventListener("pointermove", (e) => {
      if ((e as PointerEvent).pointerType !== "mouse") return;
      const r = zone.getBoundingClientRect();
      qx(clamp(((e as PointerEvent).clientX - (r.left + r.width / 2)) * 0.2, -5, 5));
      qy(clamp(((e as PointerEvent).clientY - (r.top + r.height / 2)) * 0.3, -4, 4));
    });
    zone.addEventListener("pointerleave", () => (qx(0), qy(0)));
  });
}

// ---- dropdowns: open on hover (with a short grace period) or click; Esc, a click outside or following a link closes them ----
const dds = $$("[data-dd]");
const closeAll = (except?: Element) =>
  dds.forEach((d) => {
    if (d === except) return;
    d.classList.remove("open");
    $("[data-dd-btn]", d)?.setAttribute("aria-expanded", "false");
  });
dds.forEach((d) => {
  const btn = $("[data-dd-btn]", d)!;
  let timer = 0;
  const open = () => {
    clearTimeout(timer);
    closeAll(d);
    d.classList.add("open");
    btn.setAttribute("aria-expanded", "true");
  };
  const close = () => {
    timer = window.setTimeout(() => {
      d.classList.remove("open");
      btn.setAttribute("aria-expanded", "false");
    }, 160);
  };
  d.addEventListener("pointerenter", (e) => (e as PointerEvent).pointerType === "mouse" && open());
  d.addEventListener("pointerleave", (e) => (e as PointerEvent).pointerType === "mouse" && close());
  btn.addEventListener("click", () => (d.classList.contains("open") ? closeAll() : open()));
  $$("a", d).forEach((a) => a.addEventListener("click", () => closeAll()));
});
document.addEventListener("click", (e) => {
  if (!(e.target as Element).closest("[data-dd]")) closeAll();
});
document.addEventListener("keydown", (e) => e.key === "Escape" && closeAll());
