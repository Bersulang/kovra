// The choreography of everything below the hero: headings that rise out of a mask, scrubbed 3D settles,
// drawn rules, rolling numbers, an expanding download card. One rhythm throughout:
// expo / power3 out for entrances, 0.8 to 1.2s, staggers of 0.06 to 0.1s. Only transform, opacity and filter move.
//
// Safety: everything is hidden by script (never by CSS), nothing is hidden at all under prefers-reduced-motion,
// and a sweep finishes any entrance whose trigger was jumped over (anchor links, a reload in mid-page).
import gsap from "gsap";
import { ScrollTrigger } from "gsap/ScrollTrigger";
import { SplitText } from "gsap/SplitText";

gsap.registerPlugin(ScrollTrigger, SplitText);

const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
const fine = window.matchMedia("(hover: hover) and (pointer: fine)").matches;
const $ = <T extends Element = HTMLElement>(s: string, r: ParentNode = document) => r.querySelector<T>(s);
const $$ = <T extends Element = HTMLElement>(s: string, r: ParentNode = document) => [...r.querySelectorAll<T>(s)];

// ---- one-shot entrances, with a sweep that guarantees the end state ----
type Item = { el: Element; finish: () => void };
const items: Item[] = [];

/** Hides now, plays once when `trigger` crosses `start`. `run` builds the entrance; `extra` completes anything it does not return. */
function arm(trigger: Element, start: string, hide: () => void, run: () => gsap.core.Animation | void, extra?: () => void) {
  hide();
  let fired = false;
  let anim: gsap.core.Animation | void;
  const fire = () => {
    if (fired) return;
    fired = true;
    anim = run();
  };
  ScrollTrigger.create({ trigger, start, once: true, onEnter: fire });
  items.push({
    el: trigger,
    finish: () => {
      fire();
      if (anim) anim.progress(1);
      extra?.();
    },
  });
}

const sweep = () => items.forEach((it) => it.el.getBoundingClientRect().bottom < 0 && it.finish());

/** Fades a block up. */
function rise(el: Element, opts: { start?: string; delay?: number; y?: number; trigger?: Element } = {}) {
  const { start = "top 88%", delay = 0, y = 36, trigger = el } = opts;
  arm(
    trigger,
    start,
    () => gsap.set(el, { opacity: 0, y }),
    () => gsap.to(el, { opacity: 1, y: 0, duration: 1, delay, ease: "expo.out", clearProps: "transform,opacity" }),
  );
}

/** A heading: its kicker bar draws in, then the lines rise out of their masks. Re-splits on resize. */
function head(el: HTMLElement, opts: { start?: string; delay?: number; trigger?: Element } = {}) {
  const { start = "top 86%", delay = 0, trigger = el } = opts;
  const kick = $(".kicker", el.parentElement!) as HTMLElement | null;
  let tw: gsap.core.Tween | undefined;
  let played = false;
  SplitText.create(el, {
    type: "lines",
    mask: "lines",
    autoSplit: true,
    onSplit(self) {
      // the mask clips at the line box: give descenders and blur some room without moving the layout
      (self.masks as HTMLElement[]).forEach((m) => {
        m.style.paddingBlock = "0.1em";
        m.style.marginBlock = "-0.1em";
      });
      tw = gsap.fromTo(
        self.lines,
        { yPercent: 108, filter: "blur(7px)" },
        { yPercent: 0, filter: "blur(0px)", duration: 1.15, delay: delay + 0.12, ease: "expo.out", stagger: 0.09, paused: !played, clearProps: "filter" },
      );
      if (played) tw.progress(1);
    },
  });
  arm(
    trigger,
    start,
    () => kick && gsap.set(kick, { "--kb": 0 }),
    () => {
      played = true;
      tw?.play();
      return kick ? gsap.to(kick, { "--kb": 1, duration: 0.8, delay, ease: "power3.out" }) : undefined;
    },
    () => {
      played = true;
      tw?.progress(1);
    },
  );
}

const wide = "(min-width: 900px)";

// =====================================================================================
// above the pinned Git stage
// =====================================================================================
function top() {
  // ---- Why ----
  const why = $("#why");
  if (why) {
    head($(".title", why)!);
    const body = $(".body-lg", why);
    if (body) rise(body, { delay: 0.14, start: "top 90%" });
    // the editorial stage: chapter bar + first story parts rise cleanly
    const ed = $(".editorial", why);
    if (ed) {
      const chBar = $(".ch-bar", ed);
      const first = $(".story.on", ed);
      const parts = first ? $$("[data-s-part]", first) : [];
      const bar = first?.querySelector("[data-s-bar]");
      const ck = first?.querySelector("[data-s-ck]");
      const targets = [chBar, ...parts].filter(Boolean) as Element[];
      arm(
        ed,
        "top 82%",
        () => {
          gsap.set(targets, { opacity: 0, y: 26 });
          if (bar) gsap.set(bar, { scaleX: 0 });
          if (ck) gsap.set(ck, { scale: 0 });
        },
        () => {
          const tl = gsap.timeline({ defaults: { ease: "expo.out" } });
          tl.to(targets, { opacity: 1, y: 0, duration: 0.95, stagger: 0.07, clearProps: "transform,opacity" }, 0);
          if (bar) tl.to(bar, { scaleX: 1, duration: 0.7, ease: "power3.out" }, 0.08);
          if (ck) tl.to(ck, { scale: 1, duration: 0.6, ease: "back.out(2.4)" }, 0.35);
          return tl;
        },
      );
    }
    // the terminal settles out of perspective, like the Capabilities crops
    const scene = $(".scene", why);
    if (scene) {
      const mm = gsap.matchMedia();
      mm.add({ desk: `${wide} and (prefers-reduced-motion: no-preference)`, mob: "(max-width: 899px)" }, (ctx) => {
        if (ctx.conditions!.desk) {
          gsap.fromTo(
            scene,
            { rotationX: 10, rotationY: 8, scale: 0.92, y: 60, opacity: 0.25, transformPerspective: 1300, transformOrigin: "50% 60%" },
            { rotationX: 0, rotationY: 0, scale: 1, y: 0, opacity: 1, ease: "none", scrollTrigger: { trigger: scene, start: "top 98%", end: "top 64%", scrub: 0.6 } },
          );
        } else {
          rise(scene, { start: "top 92%", y: 40 });
        }
      });
    }
  }

  // ---- Capabilities ----
  const cap = $("#features");
  if (cap) {
    head($(".title", cap)!);
    const mm = gsap.matchMedia();
    $$(".blk", cap).forEach((blk, i) => {
      const txt = $(".txt", blk)!;
      const ui = $(".ui", blk)!;
      const flip = blk.classList.contains("flip");
      const parts = $$(".num, h3, .head, .copy", txt);
      const bullets = $$("li", txt);
      const checks = $$(".ck", txt);
      const bar = $(".num i", txt)!;

      // the copy: parts, then the bullets one by one
      arm(
        txt,
        "top 80%",
        () => {
          gsap.set(parts, { opacity: 0, y: 30 });
          gsap.set(bullets, { opacity: 0, y: 22 });
          gsap.set(checks, { scale: 0 });
          gsap.set(bar, { scaleX: 0, transformOrigin: "0 50%" });
        },
        () =>
          gsap
            .timeline({ defaults: { ease: "expo.out" } })
            .to(bar, { scaleX: 1, duration: 0.8, ease: "power3.out" }, 0)
            .to(parts, { opacity: 1, y: 0, duration: 1, stagger: 0.08 }, 0.05)
            .to(bullets, { opacity: 1, y: 0, duration: 0.9, stagger: 0.09 }, 0.45)
            .to(checks, { scale: 1, duration: 0.7, stagger: 0.09, ease: "back.out(2.4)" }, 0.55),
      );

      mm.add({ desk: `${wide} and (prefers-reduced-motion: no-preference)`, mob: "(max-width: 899px)" }, (ctx) => {
        if (ctx.conditions!.desk) {
          // the crop settles out of perspective as it scrolls in (light scrub), the text drifts at its own speed
          gsap.fromTo(
            ui,
            { rotationX: 10, rotationY: flip ? -8 : 8, scale: 0.92, y: 60, opacity: 0.25, transformPerspective: 1300, transformOrigin: "50% 60%" },
            { rotationX: 0, rotationY: 0, scale: 1, y: 0, opacity: 1, ease: "none", scrollTrigger: { trigger: ui, start: "top 98%", end: "top 38%", scrub: 0.6 } },
          );
          gsap.fromTo(txt, { yPercent: 7 }, { yPercent: -5, ease: "none", scrollTrigger: { trigger: blk, start: "top bottom", end: "bottom top", scrub: 0.8 } });
        } else {
          rise(ui, { start: "top 92%", y: 40 });
        }
      });
      void i;
    });
  }
}

// =====================================================================================
// below the pinned Git stage
// =====================================================================================
function bottom() {
  // ---- Stacks ----
  const stacks = $("#stacks");
  if (stacks) {
    head($(".title", stacks)!);
    const body = $(".body-lg", stacks);
    if (body) rise(body, { delay: 0.14, start: "top 90%" });
    const wall = $(".wall", stacks);
    if (wall) {
      arm(
        wall,
        "top 92%",
        () => gsap.set(wall, { opacity: 0, y: 28 }),
        () => gsap.to(wall, { opacity: 1, y: 0, duration: 1.2, ease: "expo.out", clearProps: "transform,opacity" }),
      );
    }
  }

  // ---- FAQ ----
  const faq = $("#faq");
  if (faq) {
    head($(".title", faq)!);
    $$("details", faq).forEach((d, i) =>
      arm(
        d,
        "top 94%",
        () => gsap.set(d, { opacity: 0, y: 34 }),
        () => gsap.to(d, { opacity: 1, y: 0, duration: 0.95, delay: (i % 2) * 0.08, ease: "power3.out", clearProps: "transform,opacity" }),
      ),
    );
  }

  // ---- Download ----
  const dl = $("#download");
  const box = dl && $(".box", dl);
  if (dl && box) {
    const inner = $(".inner", box)!;
    const logo = $("img", inner)!;
    const h2 = $("h2", inner) as HTMLElement;
    const rest = [$(".ctas", inner), $(".meta", inner)].filter(Boolean) as HTMLElement[];
    const mesh = $(".mesh", box)!;

    head(h2, { trigger: box, start: "top 62%", delay: 0.15 });
    // (h2 has no kicker; head() tolerates that)
    arm(
      box,
      "top 62%",
      () => (gsap.set(logo, { opacity: 0, y: 56, scale: 0.7, rotation: -8 }), gsap.set(rest, { opacity: 0, y: 26 })),
      () =>
        gsap
          .timeline()
          .to(logo, { opacity: 1, y: 0, scale: 1, rotation: 0, duration: 1.3, ease: "back.out(1.5)" }, 0)
          .to(rest, { opacity: 1, y: 0, duration: 1, stagger: 0.1, ease: "expo.out" }, 0.55),
      () => undefined,
    );

    const mm = gsap.matchMedia();
    mm.add("(prefers-reduced-motion: no-preference)", () => {
      const small = window.innerWidth < 900;
      // the expanding card
      gsap.fromTo(
        box,
        { scale: small ? 0.94 : 0.88, borderRadius: small ? 56 : 88, transformOrigin: "50% 40%" },
        { scale: 1, borderRadius: 40, ease: "none", scrollTrigger: { trigger: box, start: "top 96%", end: "top 32%", scrub: 0.6 } },
      );
      if (fine) {
        // the colour mesh drifts with the pointer (scaled up so its edges never show)
        gsap.set(mesh, { scale: 1.14 });
        const mx = gsap.quickTo(mesh, "x", { duration: 1.4, ease: "power3.out" });
        const my = gsap.quickTo(mesh, "y", { duration: 1.4, ease: "power3.out" });
        const move = (e: PointerEvent) => {
          const r = box.getBoundingClientRect();
          mx(((e.clientX - r.left) / r.width - 0.5) * -70);
          my(((e.clientY - r.top) / r.height - 0.5) * -50);
        };
        const reset = () => (mx(0), my(0));
        box.addEventListener("pointermove", move);
        box.addEventListener("pointerleave", reset);
        return () => {
          box.removeEventListener("pointermove", move);
          box.removeEventListener("pointerleave", reset);
        };
      }
    });
  }
}

export function polish(phase: "top" | "bottom") {
  if (reduced) return;
  if (phase === "top") top();
  else {
    bottom();
    // finish whatever a jump or reload skipped over
    ScrollTrigger.addEventListener("scrollEnd", sweep);
    window.addEventListener("load", () => {
      sweep();
      window.setTimeout(sweep, 600);
    });
  }
}
