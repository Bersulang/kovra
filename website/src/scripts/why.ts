// "为什么需要 Kovra": three pains, played by the scroll itself. On a wide screen the section (heading + stage, or just
// the stage when the viewport is short) pins, and one scrubbed timeline runs across it: per chapter the failure types
// itself into the terminal, then Kovra's card rises over it while the failure dims; between chapters the copy, the
// window and the card cross over. The stepper's tracks fill with the scroll, so every pixel of wheel moves something.
// The first chapter's failure types in while the section approaches, so the terminal is never empty on arrival.
// Narrow screens and reduced motion: no pin, every state is static and the chapter links switch directly.
import gsap from "gsap";
import { ScrollTrigger } from "gsap/ScrollTrigger";
import type Lenis from "lenis";

gsap.registerPlugin(ScrollTrigger);

export function initWhy(lenis?: Lenis) {
  const root = document.querySelector<HTMLElement>("[data-why]");
  if (!root) return;
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const $$ = <T extends Element = HTMLElement>(s: string, r: ParentNode = root) => [...r.querySelectorAll<T>(s)];

  const stage = root.querySelector<HTMLElement>("[data-why-stage]")!;
  const grid = root.querySelector<HTMLElement>("[data-why-grid]")!;
  const list = root.querySelector<HTMLElement>("[data-why-list]")!;
  const title = root.querySelector<HTMLElement>("[data-why-title]")!;
  const tabs = $$<HTMLButtonElement>("[data-why-tab]");
  const fills = $$("[data-why-fill]");
  const stories = $$("[data-why-story]");
  const panes = $$("[data-why-pane]");
  const cards = $$("[data-why-card]");
  const glows = $$("[data-why-glow]");
  const N = tabs.length;

  let cur = 0;
  let scrubbing = false;
  let pinST: ScrollTrigger | null = null;

  /** Chapter chrome: tabs, glow, window title, a11y. Stories/panes/cards are shown by class only when static. */
  const setChapter = (idx: number, focus = false) => {
    idx = Math.max(0, Math.min(N - 1, idx));
    if (idx === cur) return;
    cur = idx;
    tabs.forEach((b, i) => {
      const on = i === cur;
      b.classList.toggle("on", on);
      b.setAttribute("aria-selected", on ? "true" : "false");
      b.tabIndex = on ? 0 : -1;
    });
    glows.forEach((g, i) => g.classList.toggle("on", i === cur));
    [stories, panes, cards].forEach((set) =>
      set.forEach((el, i) => {
        el.classList.toggle("on", i === cur);
        if (el.hasAttribute("aria-hidden") && set !== cards) el.setAttribute("aria-hidden", i === cur ? "false" : "true");
      }),
    );
    if (focus) tabs[cur].focus({ preventScroll: true });
    const next = panes[cur].dataset.title || "";
    if (title.textContent === next) return;
    if (reduced || !scrubbing) title.textContent = next;
    else
      gsap
        .timeline()
        .to(title, { autoAlpha: 0, y: -4, duration: 0.16, ease: "power2.in" })
        .add(() => (title.textContent = next))
        .fromTo(title, { autoAlpha: 0, y: 4 }, { autoAlpha: 1, y: 0, duration: 0.4, ease: "expo.out" });
  };

  /** Every animated piece back to "nothing played yet". */
  const resetAll = () => {
    gsap.set(stories, { autoAlpha: 0 });
    gsap.set(stories[0], { autoAlpha: 1 });
    gsap.set(panes, { autoAlpha: 0 });
    gsap.set(panes[0], { autoAlpha: 1 });
    gsap.set($$("[data-l]"), { autoAlpha: 0, y: 6 });
    $$("[data-cmd]").forEach((c) => (c.textContent = ""));
    gsap.set($$("[data-hl]"), { scaleX: 0 });
    gsap.set($$("[data-why-pre]"), { opacity: 1 });
    gsap.set(cards, { autoAlpha: 0, y: 28, scale: 0.96 });
    gsap.set($$("[data-row]"), { autoAlpha: 0, x: -8 });
    gsap.set($$(".c-ok"), { scale: 0 });
    gsap.set(fills, { scaleX: 0 });
  };

  /** Squeezes a sub-timeline into `span` units of its parent. */
  const fit = (tl: gsap.core.Timeline, span: number) => tl.timeScale(tl.duration() / span);

  /** The failure types itself in, line by line (reversible: the typed text follows the playhead both ways). */
  const failure = (i: number) => {
    const tl = gsap.timeline();
    let t = 0;
    $$("[data-l]", panes[i]).forEach((l) => {
      const cmd = l.querySelector<HTMLElement>("[data-cmd]");
      if (cmd) {
        const full = cmd.dataset.cmd || "";
        const o = { n: 0 };
        const dur = Math.min(0.9, full.length * 0.026);
        tl.to(l, { autoAlpha: 1, y: 0, duration: 0.12, ease: "none" }, t);
        tl.to(
          o,
          {
            n: full.length,
            duration: dur,
            ease: "none",
            onUpdate: () => {
              const k = Math.round(o.n);
              cmd.textContent = full.slice(0, k);
              cmd.classList.toggle("typing", k > 0 && k < full.length);
            },
          },
          t + 0.06,
        );
        t += 0.06 + dur + 0.2;
      } else {
        tl.to(l, { autoAlpha: 1, y: 0, duration: 0.4, ease: "power3.out" }, t);
        const hl = l.querySelector("[data-hl]");
        if (hl) {
          tl.to(hl, { scaleX: 1, duration: 0.5, ease: "power2.out" }, t + 0.04);
          t += 0.2;
        }
        t += l.classList.contains("s") ? 0.08 : 0.16;
      }
    });
    return tl;
  };

  /** Kovra's card rises over the corner while the failure behind it recedes. */
  const fix = (i: number) => {
    const card = cards[i];
    const tl = gsap.timeline();
    tl.to(panes[i].querySelector("[data-why-pre]"), { opacity: 0.4, duration: 0.8, ease: "power1.inOut" }, 0);
    tl.to(card, { autoAlpha: 1, y: 0, scale: 1, duration: 0.9, ease: "power3.out" }, 0);
    tl.to($$("[data-row]", card), { autoAlpha: 1, x: 0, duration: 0.5, stagger: 0.1, ease: "power3.out" }, 0.25);
    tl.to(card.querySelector(".c-ok"), { scale: 1, duration: 0.45, ease: "back.out(2.6)" }, 0.4);
    return tl;
  };

  /** The pinned run: chapter i occupies [i, i+1]. */
  const main = () => {
    const tl = gsap.timeline({ defaults: { ease: "none" } });
    fills.forEach((f, i) => tl.to(f, { scaleX: 1, duration: 1 }, i));
    tl.add(fit(fix(0), 0.28), 0.1);
    for (let i = 1; i < N; i++) {
      const p = i - 1;
      // out: the previous chapter clears
      tl.to(cards[p], { autoAlpha: 0, y: -12, scale: 0.98, duration: 0.1, ease: "power1.in" }, i - 0.12);
      tl.to(panes[p], { autoAlpha: 0, duration: 0.08 }, i - 0.06);
      tl.to(stories[p], { autoAlpha: 0, y: -22, duration: 0.12, ease: "power1.in" }, i - 0.12);
      // in: copy, then the new failure, then the fix
      tl.set(stories[i], { autoAlpha: 1 }, i - 0.02);
      tl.fromTo(
        $$("[data-s-part]", stories[i]),
        { autoAlpha: 0, y: 26 },
        { autoAlpha: 1, y: 0, duration: 0.2, stagger: 0.035, ease: "power3.out", immediateRender: false },
        i - 0.02,
      );
      const ck = stories[i].querySelector("[data-s-ck]");
      if (ck) tl.fromTo(ck, { scale: 0 }, { scale: 1, duration: 0.1, ease: "back.out(2.4)", immediateRender: false }, i + 0.12);
      tl.set(panes[i], { autoAlpha: 1 }, i);
      tl.add(fit(failure(i), 0.36), i + 0.04);
      tl.add(fit(fix(i), 0.28), i + 0.46);
    }
    tl.set({}, {}, N);
    tl.eventCallback("onUpdate", () => setChapter(Math.floor(tl.time() + 0.06)));
    return tl;
  };

  /** Click / keyboard: when pinned, scroll to the moment that chapter's fix has landed; otherwise switch directly. */
  const go = (i: number, focus = false) => {
    i = Math.max(0, Math.min(N - 1, i));
    if (pinST && pinST.end > pinST.start) {
      const y = pinST.start + ((i + 0.82) / N) * (pinST.end - pinST.start);
      if (lenis) lenis.scrollTo(y, { duration: 1.2 });
      else window.scrollTo({ top: y, behavior: "smooth" });
      if (focus) tabs[i].focus({ preventScroll: true });
    } else {
      setChapter(i, focus);
    }
  };

  tabs.forEach((b, i) => b.addEventListener("click", () => go(i)));
  list.addEventListener("keydown", (e) => {
    const k = e.key;
    if (k === "ArrowDown" || k === "ArrowRight") (e.preventDefault(), go(cur + 1, true));
    else if (k === "ArrowUp" || k === "ArrowLeft") (e.preventDefault(), go(cur - 1, true));
    else if (k === "Home") (e.preventDefault(), go(0, true));
    else if (k === "End") (e.preventDefault(), go(N - 1, true));
  });

  if (reduced) return;

  const mm = gsap.matchMedia();
  mm.add("(min-width: 1000px)", () => {
    let kill: (() => void) | null = null;
    let fitsNow = false;

    const build = () => {
      // pin the heading with the stage when both fit under the nav, so the question stays on screen
      fitsNow = stage.offsetHeight < window.innerHeight - 120;
      const target = fitsNow ? stage : grid;
      scrubbing = true;
      root.classList.add("scrub");
      resetAll();
      cur = -1;
      setChapter(0);

      const run = main();
      const intro = fit(failure(0), 1);
      pinST = ScrollTrigger.create({
        trigger: target,
        start: fitsNow ? "center center+=24" : "top 96px",
        end: () => `+=${Math.round(window.innerHeight * 0.85 * N)}`,
        pin: true,
        anticipatePin: 1,
        invalidateOnRefresh: true,
        animation: run,
        scrub: 0.7,
      });
      const introST = ScrollTrigger.create({
        trigger: grid,
        start: "top 88%",
        end: (self) => Math.max(pinST!.start - 40, self.start + 80),
        invalidateOnRefresh: true,
        animation: intro,
        scrub: 0.6,
      });
      return () => {
        introST.kill();
        pinST?.kill(true);
        pinST = null;
        run.kill();
        intro.kill();
      };
    };

    kill = build();
    let t = 0;
    const onResize = () => {
      clearTimeout(t);
      t = window.setTimeout(() => {
        if (stage.offsetHeight < window.innerHeight - 120 === fitsNow) return;
        kill?.();
        kill = build();
        ScrollTrigger.refresh();
      }, 200);
    };
    window.addEventListener("resize", onResize);

    return () => {
      window.removeEventListener("resize", onResize);
      clearTimeout(t);
      kill?.();
      kill = null;
      scrubbing = false;
      root.classList.remove("scrub");
      // back to the static, fully drawn markup
      gsap.set([...stories, ...panes, ...cards, ...$$("[data-l]"), ...$$("[data-hl]"), ...$$("[data-why-pre]"), ...$$("[data-row]"), ...$$(".c-ok"), ...fills, ...$$("[data-s-part]"), ...$$("[data-s-ck]")], {
        clearProps: "all",
      });
      $$("[data-cmd]").forEach((c) => {
        c.textContent = c.dataset.cmd || "";
        c.classList.remove("typing");
      });
    };
  });
}
