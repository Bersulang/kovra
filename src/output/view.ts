import { formatClock } from "../lib/format";
import { t } from "../lib/i18n";
import { linkify } from "../lib/linkify";
import type { Entry } from "../lib/logmodel";
import type { OutLook } from "../lib/look";
import { still } from "../lib/motion";
import { Reader, type Broken, type Item, type Request } from "./readable";

export interface OutputHost {
  url(u: string): void;
  file(file: string, line: number, col?: number): void;
  /** copies an error with what is known around it; resolves when it is in the clipboard */
  copy(e: Broken): Promise<boolean>;
  /** the same request as a command; null: its address is not known */
  curl(r: Request): (() => Promise<boolean>) | null;
  mend(): void;
  /** what the button on the last error does, when the service is down */
  fix(): string | null;
  /** the output as it came, in the terminal */
  raw(): void;
}
export type Kind = "all" | "req" | "err" | "warn";
export interface Counts {
  req: number;
  err: number;
  warn: number;
  srcs: string[];
  /** nothing in it is known: it is best read as it came */
  plain: boolean;
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
const clock = (ts: number) => (ts ? formatClock(ts) : "");
const linked = (s: string) =>
  linkify(s)
    .map((p) => (p.url ? `<a data-url="${esc(p.url)}">${esc(p.text || p.url)}</a>` : p.file && p.line ? `<a data-file="${esc(p.file)}" data-line="${p.line}" data-col="${p.col ?? ""}">${esc(p.text)}</a>` : esc(p.text)))
    .join("");
const icon = (d: string, cls = "") => `<svg class="lucide ${cls}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
const CHEVRON = icon('<path d="m9 6 6 6-6 6"/>', "cv");
export const took = (ms: number) => (ms >= 1000 ? t("{n} 秒", { n: (ms / 1000).toFixed(1) }) : t("{n} 毫秒", { n: ms >= 10 || Number.isInteger(ms) ? Math.round(ms) : ms.toFixed(1) }));
const isErr = (x: Item) => x.kind === "error" || (x.kind === "request" && x.status >= 500);
const kindOf = (x: Item): Kind => (isErr(x) ? "err" : x.kind === "request" ? "req" : x.kind === "line" && x.warn ? "warn" : "all");
const textOf = (x: Item) => (x.kind === "request" ? `${x.method} ${x.path}` : x.kind === "error" ? x.head : x.text);
/** items on the page; older ones come when they are asked for */
const PAGE = 1200;
/** the line that says what was started */
const CMD = -1;

/**
 * The output of a service, one thing in a line: when, what, how long. What has more to say opens: in the flat look below its line, in the table
 * beside it. What the program printed is not reworded; what is not known stays as it is.
 */
export class Output {
  private reader = new Reader();
  private from = 0;
  private lastId = -1;
  private pan: HTMLElement;
  private flow: HTMLElement;
  private side: HTMLElement;
  /** at the end of the lines: a place for what is not a line */
  readonly slot = document.createElement("div");
  /** it stays at the end while the user is there */
  follow = true;
  /** called when that changes */
  onFollow: (on: boolean) => void = () => undefined;
  onCounts: (c: Counts) => void = () => undefined;
  private at = -1;
  private cmd = "";
  private fixSaid = "";
  private last = "";
  private open = new Set<number>();
  private known = new Set<number>();
  private look: OutLook = "flat";
  private kind: Kind = "all";
  private src = "";
  private size: ResizeObserver;

  constructor(
    box: HTMLElement,
    private host: OutputHost,
  ) {
    box.innerHTML = `<div class="pan"><div class="flow" tabindex="-1" role="log"></div><div class="dt" data-testid="detail"></div></div>`;
    this.pan = box.querySelector(".pan")!;
    this.flow = box.querySelector(".flow")!;
    this.side = box.querySelector(".dt")!;
    this.flow.setAttribute("aria-label", t("输出"));
    this.flow.onscroll = () => this.stay(this.flow.scrollTop + this.flow.clientHeight > this.flow.scrollHeight - 30);
    this.pan.onclick = this.press;
    this.pan.onkeydown = this.key;
    this.size = new ResizeObserver(() => this.follow && this.end());
    this.size.observe(this.flow);
    this.size.observe(this.slot);
  }

  destroy() {
    this.size.disconnect();
    this.pan.remove();
  }
  private stay(on: boolean) {
    if (on !== this.follow) this.onFollow((this.follow = on));
  }

  setLook(look: OutLook) {
    if (look === this.look) return;
    this.look = look;
    // beside the table there is room for one
    if (look === "table") this.open = new Set([...this.open].slice(-1));
    if (this.lastId >= 0) this.build();
  }
  /** Only these, and only of this program. */
  filter(kind: Kind, src: string) {
    if (kind === this.kind && src === this.src) return;
    [this.kind, this.src] = [kind, src];
    this.build();
    this.stay(true);
    this.end();
  }
  private shown = (x: Item) => (this.kind === "all" || (this.kind === "req" ? x.kind === "request" : kindOf(x) === this.kind)) && (!this.src || x.src === this.src);

  /** `entries`: everything of this run so far. `cmd`: what was started. `fix`: what the button on the last error says (it is asked for again). */
  show(entries: Entry[], cmd: string, fix = "", last = "") {
    const other = fix !== this.fixSaid || last !== this.last;
    this.fixSaid = fix;
    this.last = last;
    const first = this.lastId < 0;
    const start = entries[0]?.id ?? -1;
    if (!first && cmd === this.cmd && start <= this.lastId && entries.length) {
      // only what is new: ids go up
      let i = entries.length;
      while (i > 0 && entries[i - 1].id > this.lastId) i--;
      const fresh = entries.slice(i);
      if (!fresh.length) {
        if (other) this.build();
        return;
      }
      this.reader.add(fresh);
      this.read(false);
      if (other) this.build();
      else this.patch();
    } else {
      this.reader = new Reader();
      this.cmd = cmd;
      this.open.clear();
      this.known.clear();
      this.reader.add(entries);
      this.read(true);
      this.from = Math.max(0, this.reader.items.length - PAGE);
      this.build();
    }
    this.lastId = entries[entries.length - 1]?.id ?? 0;
    this.count();
    if (first || this.follow) this.end();
  }

  /** The newest error stands open. */
  private read(all: boolean) {
    const { items, changed } = this.reader;
    for (let i = all ? Math.max(0, items.length - 60) : changed; i < items.length; i++) {
      const x = items[i];
      if (x.kind !== "error" || this.known.has(x.id)) continue;
      this.known.add(x.id);
      if (this.look === "table") continue;
      if (all) this.open.clear();
      this.open.add(x.id);
    }
  }

  private counted = "";
  private count() {
    const c: Counts = { req: 0, err: 0, warn: 0, srcs: [], plain: false };
    let shaped = 0;
    for (const x of this.reader.items) {
      if (x.kind === "request") c.req++;
      if (isErr(x)) c.err++;
      if (x.kind === "line" && x.warn) c.warn++;
      if (x.kind === "line" && x.shaped) shaped++;
      if (x.src && !c.srcs.includes(x.src)) c.srcs.push(x.src);
    }
    c.plain = !c.req && !c.err && !c.warn && shaped > this.reader.items.length / 2;
    const now = JSON.stringify(c);
    if (now !== this.counted) {
      this.counted = now;
      this.onCounts(c);
    }
  }

  private get first() {
    return this.from;
  }
  private build() {
    const { items } = this.reader;
    const older = this.from > 0 ? `<button class="pill older" data-do="older">${esc(t("前面还有 {n} 行", { n: this.from }))}</button>` : "";
    const start = items[0]?.ts ?? 0;
    const boot = this.from > 0 || this.kind !== "all" || this.src || !this.cmd ? "" : this.row({ id: CMD, time: clock(start), text: esc(this.cmd), mono: true, more: false });
    const head = this.look === "table" ? `<div class="l th" aria-hidden="true"><span>${esc(t("时间"))}</span>${this.srcs() ? `<span class="tc">${esc(t("来源"))}</span>` : ""}<span class="tc">${esc(items.some((x) => x.kind === "request") ? t("状态") : t("级别"))}</span><span>${esc(t("内容"))}</span><span class="d">${esc(t("耗时"))}</span></div>` : "";
    this.pan.dataset.look = this.look;
    this.pan.toggleAttribute("data-srcs", this.srcs());
    this.flow.innerHTML = `${head}${older}${boot}<div class="rows">${items.slice(this.first).map((_, i) => this.html(this.first + i)).join("")}</div>${this.last ? `<p class="last">${esc(this.last)}</p>` : ""}`;
    this.flow.append(this.slot);
    this.beside();
  }
  private srcs = () => this.reader.items.some((x) => x.src);

  /** what changed since the last look, at the end */
  private patch() {
    const rows = this.flow.querySelector(".rows")!;
    const from = Math.max(this.first, Math.max(0, this.reader.changed - 1));
    while (rows.children.length > from - this.first) rows.lastElementChild!.remove();
    const { items } = this.reader;
    const box = document.createElement("template");
    box.innerHTML = items.slice(from).map((_, i) => this.html(from + i)).join("");
    if (this.follow && !still() && items.length - this.reader.changed < 4) for (const el of box.content.children) if (Number((el as HTMLElement).dataset.id) > this.lastId) el.classList.add("new");
    rows.append(box.content);
    // a page that is never closed does not grow without end
    if (items.length - this.from > PAGE * 2) {
      this.from = items.length - PAGE;
      this.build();
    }
  }

  private row(r: { id: number; time: string; text: string; own?: boolean; mono?: boolean; more: boolean; side?: string; src?: string; state?: string; tone?: string; lead?: string; n?: number; cls?: string; hidden?: boolean }): string {
    const on = r.more && this.open.has(r.id);
    const table = this.look === "table";
    return `<div class="w ${r.cls ?? ""}${on ? " open" : ""}" data-id="${r.id}"${r.hidden ? " hidden" : ""}><div class="l"${r.more ? ` role="button" tabindex="0" aria-expanded="${on}"` : ""}>${table ? "" : r.more ? CHEVRON : "<i></i>"}<time>${r.time}</time>${
      table ? `${this.srcs() ? `<span class="tc">${esc(r.src ?? "")}</span>` : ""}<span class="tc st" data-tone="${r.tone ?? ""}">${esc(r.state ?? "")}</span>` : ""
    }<span class="x${r.mono ? " m" : ""}">${!table && r.src ? `<i class="sr">${esc(r.src)}</i>` : ""}${!table ? (r.lead ?? "") : ""}<span class="tx">${r.text}</span>${r.n && r.n > 1 ? `<small>${esc(t("{n} 次", { n: r.n.toLocaleString() }))}</small>` : ""}</span><span class="d">${esc(r.side ?? "")}</span></div>${r.more && !table ? `<div class="more"><div>${on ? this.detail(r.id) : ""}</div></div>` : ""}</div>`;
  }

  private html(i: number): string {
    const e = this.reader.items[i];
    const base = { id: e.id, time: clock(e.ts), src: e.src, n: e.n, hidden: !this.shown(e) };
    if (e.kind === "error") return this.row({ ...base, text: linked(e.head), more: true, cls: "bd", state: t("错误"), tone: "bad" });
    if (e.kind === "request") {
      const tone = e.status >= 500 ? "bad" : e.status >= 400 ? "off" : "ok";
      return this.row({ ...base, text: (this.look === "table" ? `<span class="me">${e.method}</span> ` : "") + esc(e.path), more: true, state: String(e.status), tone, lead: `<i class="st" data-tone="${tone}">${e.status}</i><i class="me">${e.method}</i>`, side: e.ms == null ? "" : took(e.ms) });
    }
    return this.row({ ...base, text: linked(e.text), mono: e.shaped, more: e.more.length > 0, state: e.warn ? t("警告") : "", tone: "warn", lead: e.warn ? `<i class="wn" role="img" aria-label="${esc(t("警告"))}"></i>` : "" });
  }

  private find_ = (id: number) => this.reader.items.find((x) => x.id === id);
  private detail(id: number): string {
    const { items } = this.reader;
    const e = this.find_(id);
    if (!e) return "";
    const pill = (what: string, text: string, main = false) => `<button type="button" class="pill" data-do="${what}"${main ? " data-main" : ""}>${esc(text)}</button>`;
    if (e.kind === "line") return `<div class="det">${this.fields(e.more)}</div>`;
    if (e.kind === "request") {
      const fact = (k: string, v: string, tone = "") => `<div>${esc(k)}<b data-tone="${tone}">${esc(v)}</b></div>`;
      return `<div class="det"><div class="fx">${fact(t("状态"), String(e.status), e.status >= 500 ? "bad" : "")}${e.ms == null ? "" : fact(t("耗时"), took(e.ms))}${fact(t("时间"), clock(e.ts))}${e.n > 1 ? fact(t("连续"), t("{n} 次", { n: e.n.toLocaleString() })) : ""}</div>${this.fields(e.more)}<div class="dg">${this.host.curl(e) ? pill("curl", t("复制为 cURL")) : ""}${pill("raw", t("看原文"))}</div></div>`;
    }
    const last = items[items.length - 1] === e;
    const fix = last ? this.host.fix() : null;
    const place = e.at ? `${e.at.file.split(/[\\/]/).slice(-3).join("/")}:${e.at.line}` : "";
    const box = e.at || e.code.length ? `<div class="bx">${place ? `<h6><span>${esc(place)}</span><button type="button" data-do="src">${esc(t("打开文件"))}</button></h6>` : ""}${e.code.length ? `<pre>${e.code.map((c) => `<p${c[2] ? ' class="hit"' : ""}><i>${c[0]}</i>${esc(c[1])}</p>`).join("")}</pre>` : ""}</div>` : "";
    const rest = e.raw.length > 1 ? `<div class="raw" data-raw hidden>${linked(e.raw.join("\n"))}</div>` : "";
    return `<div class="det">${e.sub ? `<p class="sub">${linked(e.sub)}</p>` : ""}${box}${rest}<div class="dg">${fix ? pill("fix", fix, true) : ""}${pill("copy", t("复制报错"))}${rest ? pill("fold", t("看全部 {n} 行", { n: e.raw.length })) : ""}</div></div>`;
  }
  private fields = (more: [string, string][]) => (more.length ? `<div class="kvs">${more.map(([k, v]) => `<span>${esc(k)}</span><div>${linked(v)}</div>`).join("")}</div>` : "");

  /** the details beside the table */
  private beside() {
    const id = this.look === "table" ? [...this.open][0] : undefined;
    const e = id == null ? undefined : this.find_(id);
    const on = !!e;
    this.pan.toggleAttribute("data-side", on);
    if (on) this.side.innerHTML = `<header><b>${esc(textOf(e))}</b><button type="button" class="ib" data-do="close" aria-label="${esc(t("关闭"))}">${icon('<path d="m6 6 12 12M18 6 6 18"/>')}</button></header>${this.detail(id!)}`;
  }

  private toggle(id: number, row: HTMLElement | null) {
    const on = !this.open.has(id);
    if (this.look === "table") {
      this.open = new Set(on ? [id] : []);
      this.flow.querySelectorAll<HTMLElement>(".w").forEach((w) => {
        const now = this.open.has(Number(w.dataset.id));
        w.classList.toggle("open", now);
        w.querySelector("[aria-expanded]")?.setAttribute("aria-expanded", String(now));
      });
      return this.beside();
    }
    if (on) this.open.add(id);
    else this.open.delete(id);
    if (!row) return;
    const more = row.querySelector<HTMLElement>(".more > div");
    if (on && more && !more.innerHTML) more.innerHTML = this.detail(id);
    // it is read as it was before, then it opens
    void row.offsetHeight;
    row.classList.toggle("open", on);
    row.querySelector("[aria-expanded]")?.setAttribute("aria-expanded", String(on));
    if (!on) setTimeout(() => !row.classList.contains("open") && more?.replaceChildren(), 260);
  }

  private key = (ev: KeyboardEvent) => {
    const l = (ev.target as Element).closest<HTMLElement>(".l[role=button]");
    if (ev.key === "Escape" && this.pan.hasAttribute("data-side")) {
      ev.preventDefault();
      ev.stopPropagation();
      return this.toggle([...this.open][0], null);
    }
    if (!l) return;
    if (ev.key === "Enter" || ev.key === " ") {
      ev.preventDefault();
      this.toggle(Number(l.parentElement!.dataset.id), l.parentElement);
    } else if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
      ev.preventDefault();
      const all = [...this.flow.querySelectorAll<HTMLElement>(".w:not([hidden]) > .l[role=button]")];
      all[all.indexOf(l) + (ev.key === "ArrowDown" ? 1 : -1)]?.focus();
    }
  };

  private press = (ev: MouseEvent) => {
    const a = (ev.target as Element).closest<HTMLElement>("[data-url],[data-file],[data-do],.l[role=button]");
    if (!a || (window.getSelection()?.toString() && !a.dataset.do)) return;
    if (a.dataset.url) return this.host.url(a.dataset.url);
    if (a.dataset.file) return this.host.file(a.dataset.file, Number(a.dataset.line), a.dataset.col ? Number(a.dataset.col) : undefined);
    const row = a.closest<HTMLElement>(".w");
    const id = row ? Number(row.dataset.id) : [...this.open][0];
    if (!a.dataset.do) return this.toggle(id, row);
    if (a.dataset.do === "older") {
      const h = this.flow.scrollHeight - this.flow.scrollTop;
      this.from = Math.max(0, this.from - PAGE);
      this.build();
      this.flow.scrollTop = this.flow.scrollHeight - h;
      return;
    }
    if (a.dataset.do === "close") return this.toggle(id, null);
    if (a.dataset.do === "raw") return this.host.raw();
    if (a.dataset.do === "fix") return this.host.mend();
    const e = this.find_(id);
    const said = (what: Promise<boolean>) =>
      void what.then((ok) => {
        if (!ok) return;
        const text = a.textContent;
        a.textContent = t("已复制");
        setTimeout(() => (a.textContent = text), 1600);
      });
    if (e?.kind === "request" && a.dataset.do === "curl") said(this.host.curl(e)?.() ?? Promise.resolve(false));
    if (e?.kind !== "error") return;
    if (a.dataset.do === "src" && e.at) this.host.file(e.at.file, e.at.line, e.at.col);
    if (a.dataset.do === "copy") said(this.host.copy(e));
    if (a.dataset.do === "fold") {
      const raw = a.closest(".det")!.querySelector<HTMLElement>("[data-raw]")!;
      raw.hidden = !raw.hidden;
      a.textContent = raw.hidden ? t("看全部 {n} 行", { n: e.raw.length }) : t("收起");
    }
  };

  /** Goes to what was printed around `ts`. */
  toTime(ts: number) {
    const { items } = this.reader;
    if (!items.length) return;
    let k = 0;
    items.forEach((x, i) => Math.abs(x.ts - ts) < Math.abs(items[k].ts - ts) && (k = i));
    if (k < this.from) {
      this.from = Math.max(0, k - 40);
      this.build();
    }
    const el = this.flow.querySelector(".rows")!.children[k - this.first] as HTMLElement | null;
    if (!el) return;
    this.stay(false);
    this.glide(el.offsetTop - this.flow.clientHeight / 2.5);
    if (!still()) el.animate([{ background: "var(--sel-active)" }, { background: "var(--sel-active)", offset: 0.6 }, {}], { duration: 1600 });
  }

  private glide(y: number) {
    this.flow.scrollTo({ top: y, behavior: still() ? "auto" : "smooth" });
  }
  end() {
    this.flow.scrollTop = this.flow.scrollHeight;
    this.stay(true);
  }
  /** F8 / Shift+F8: to the next / the last place where it broke */
  step(d: number): boolean {
    const all = [...this.flow.querySelectorAll<HTMLElement>(".w.bd:not([hidden])")];
    if (!all.length) return false;
    this.at = this.at < 0 || this.at >= all.length ? (d > 0 ? 0 : all.length - 1) : (this.at + d + all.length) % all.length;
    const b = all[this.at];
    if (!b.classList.contains("open")) this.toggle(Number(b.dataset.id), b);
    this.glide(b.offsetTop - Math.max(40, (this.flow.clientHeight - b.offsetHeight) / 2.6));
    if (!still()) b.animate([{ opacity: 0.35 }, { opacity: 1 }], { duration: 500 });
    return true;
  }

  // ---- finding ---------------------------------------------------------------------------------------------

  private found: Range[] = [];
  private foundAt = -1;
  /** Marks every place where `q` stands; returns how many. */
  find(q: string): number {
    const reg = (CSS as unknown as { highlights?: Map<string, unknown> }).highlights;
    const H = (window as unknown as { Highlight?: new (...r: Range[]) => unknown }).Highlight;
    this.found = [];
    this.foundAt = -1;
    reg?.delete("found");
    reg?.delete("found-now");
    const s = q.trim().toLowerCase();
    if (!s || !reg || !H) return 0;
    const walk = document.createTreeWalker(this.flow, NodeFilter.SHOW_TEXT);
    for (let n = walk.nextNode(); n && this.found.length < 5000; n = walk.nextNode()) {
      if (n.parentElement?.closest(".dg, time, [hidden], .th")) continue;
      const text = n.nodeValue!.toLowerCase();
      for (let i = text.indexOf(s); i >= 0; i = text.indexOf(s, i + s.length)) {
        const r = document.createRange();
        r.setStart(n, i);
        r.setEnd(n, i + s.length);
        this.found.push(r);
      }
    }
    reg.set("found", new H(...this.found));
    if (this.found.length) this.next(-1);
    return this.found.length;
  }
  next(d: number): number {
    const n = this.found.length;
    if (!n) return 0;
    this.foundAt = this.foundAt < 0 ? (d > 0 ? 0 : n - 1) : (this.foundAt + d + n) % n;
    const r = this.found[this.foundAt];
    const reg = (CSS as unknown as { highlights?: Map<string, unknown> }).highlights;
    const H = (window as unknown as { Highlight?: new (...r: Range[]) => unknown }).Highlight;
    if (reg && H) reg.set("found-now", new H(r));
    const y = r.getBoundingClientRect().top - this.flow.getBoundingClientRect().top + this.flow.scrollTop;
    this.stay(false);
    this.glide(y - this.flow.clientHeight / 2);
    return this.foundAt + 1;
  }
}
