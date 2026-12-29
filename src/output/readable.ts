/**
 * Output, set for reading. Nothing is reworded: the known parts of a line get their place, the rest stays as it is. No DOM (the logic tests
 * read it).
 */
import { linkify } from "../lib/linkify.ts";
import type { Entry } from "../lib/logmodel.ts";

export interface Line {
  kind: "line";
  ts: number;
  id: number;
  text: string;
  /** the rest of a structured line */
  more: [string, string][];
  /** laid out with spaces (a table, a banner): keeps its shape */
  shaped: boolean;
  warn: boolean;
  /** how often it came in a row */
  n: number;
  /** one command that runs several programs puts the name of the program in front */
  src: string;
}
export interface Request {
  kind: "request";
  ts: number;
  id: number;
  method: string;
  path: string;
  status: number;
  /** how long it took, when the line says so */
  ms: number | null;
  more: [string, string][];
  n: number;
  src: string;
}
export interface Broken {
  kind: "error";
  ts: number;
  id: number;
  head: string;
  /** what it says further, in one line */
  sub: string;
  /** the place in the code: number, text, whether it is the line meant */
  code: [number, string, boolean][];
  at: { file: string; line: number; col?: number } | null;
  raw: string[];
  lines: Entry[];
  n: number;
  src: string;
}
export type Item = Line | Request | Broken;

const REQUEST = /(?:^|["\s])(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+(\/[^\s"]*|https?:\/\/[^\s"]+)(?:\s+HTTP\/[\d.]+)?"?[\s:|-]+(\d{3})\b/;
const STAMP = /^\s*(?:\[?\d{4}[-/]\d{2}[-/]\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?\]?|\[?\d{1,2}:\d{2}:\d{2}(?:[.,]\d+)?(?: ?[AP]M)?\]?)\s*[-|]?\s*/;
const LEVEL = /^(?:\[?(?:INFO|DEBUG|TRACE|ERROR|WARN(?:ING)?|FATAL|info|debug|error|warn|dbug|trce|fail)\]?)(?::|\s|$)\s*/;
const RUNNER = /^([\w.@/-]+?)(?:-\d+)?\s+\|\s/;
/** what stands between the clock and the message in Spring, Celery, nginx and Postgres */
const SPRING = /^\d+ --- (?:\[[^\]]*\] )?\[\s*([^\]]+?)\s*\] (\S+)\s*: /;
const CELERY = /^\[\d{4}-\d{2}-\d{2} [\d:,.]+: (?:[A-Z]+)\/([\w-]+)\] /;
const LEFTOVER = /^(?:UTC |[A-Z]{3,4} )?(?:\[\d+\] |\d+#\d+: (?:\*\d+ )?)/;
const DOTNET = /^(?:info|dbug|trce|warn): ([\w.]+)\[\d+\]$/;
const GIN = /^\[GIN\][^|]*\|\s*(\d{3})\s*\|\s*([\d.]+)(ns|µs|us|ms|s)\s*\|[^|]*\|\s*([A-Z]+)\s+"([^"]+)"/;
const STARTED = /^Started ([A-Z]+) "([^"]+)" for /;
const COMPLETED = /^Completed (\d{3}) .*? in (\d+)ms/;
const TOOK = /\b\d{3}\s+(?:in\s+)?([\d.]+)\s?(µs|us|ms|s)\b/;
const inMs = (n: string, unit: string) => Number(n) * ({ s: 1000, ms: 1, ns: 1e-6 }[unit] ?? 1e-3);
const FRAME = /^\s*(>?)\s*(\d{1,6})\s*[|│](?:\s?)(.*)$/;
const OUTSIDE = /node_modules|site-packages|[\\/]lib[\\/]python|dist-packages|node:internal|\.cargo[\\/]registry|[\\/]rustc[\\/]|[\\/]go[\\/]src[\\/]|[\\/]gems[\\/]|<frozen/;
const HEADLINE = /(Exception\b|\w*Error\b|EADDRINUSE|ECONNREFUSED|ENOTFOUND|already in use|panicked|panic:|FATAL|ERR!|failed to )/i;

const words = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v));

/** `{"level":"info","msg":"…","user":7}` → what it says, and the rest. */
function structured(text: string): { msg: string; more: [string, string][] } | null {
  if (text[0] !== "{" || !text.endsWith("}")) return null;
  try {
    const o = JSON.parse(text) as Record<string, unknown>;
    const msg = o.msg ?? o.message ?? o.event ?? "";
    const skip = new Set(["msg", "message", "event", "level", "severity", "lvl", "levelname", "time", "ts", "timestamp", "@timestamp", "pid", "hostname", "v", "stacktrace", "stack"]);
    const more = Object.entries(o)
      .filter(([k]) => !skip.has(k))
      .map(([k, v]) => [k, words(v)] as [string, string]);
    if (typeof msg !== "string" || (!msg && !more.length)) return null;
    return { msg, more };
  } catch {
    return null;
  }
}

/** `level=info msg="order placed" order=9120` → what it says, and the rest. */
function logfmt(text: string): { msg: string; more: [string, string][] } | null {
  if (!/^(?:time|ts|t|level|lvl)=/.test(text)) return null;
  const all = [...text.matchAll(/([\w.@-]+)=("(?:[^"\\]|\\.)*"|\S*)/g)].map(([, k, v]): [string, string] => [k, v[0] === '"' ? v.slice(1, -1).replace(/\\(.)/g, "$1") : v]);
  const msg = all.find(([k]) => k === "msg" || k === "message")?.[1];
  return msg == null ? null : { msg, more: all.filter(([k]) => !/^(?:msg|message|time|ts|t|level|lvl)$/.test(k)) };
}
/** a request that was logged as an object (pino-http, winston, …) */
/** A line that only says how a request was answered. */
function answered(text: string): boolean {
  const own = text.replace(RUNNER, "").trim();
  return GIN.test(own) || (REQUEST.test(own) && !/error|exception|fail|panic/i.test(bare(own).replace(LEVEL, "").replace(REQUEST, "")));
}
function loggedRequest(text: string): { method: string; path: string; status: number; ms: number | null } | null {
  if (text[0] !== "{") return null;
  try {
    const o = JSON.parse(text) as { req?: { method?: string; url?: string }; res?: { statusCode?: number }; method?: string; url?: string; path?: string; status?: number; statusCode?: number; responseTime?: number; duration_ms?: number };
    const [method, path, status] = [o.req?.method ?? o.method, o.req?.url ?? o.url ?? o.path, o.res?.statusCode ?? o.statusCode ?? o.status];
    return method && path && typeof status === "number" ? { method, path, status, ms: o.responseTime ?? o.duration_ms ?? null } : null;
  } catch {
    return null;
  }
}

/** a line without the clock and the level in front of it: the clock has its own place, the level is seen */
function bare(text: string): string {
  const own = text.replace(RUNNER, "").replace(CELERY, "");
  const a = own.replace(STAMP, "");
  if (a === own) return own.replace(/^(?:INFO|DEBUG):\s+/, "");
  return a.replace(LEFTOVER, "").replace(LEVEL, "").replace(SPRING, "").replace(LEFTOVER, "").replace(LEVEL, "");
}

function errorOf(lines: Entry[]): Broken {
  const src = RUNNER.exec(lines[0].text)?.[1] ?? "";
  const raw = lines.map((l) => l.text.trimEnd());
  const texts = raw.map((x) => x.trim()).filter((x) => x && !/^[-=~_*#^\s]+$/.test(x));
  const first = structured(texts[0] ?? "") ?? logfmt(texts[0] ?? "");
  let head = "";
  if (first) head = first.msg;
  else {
    // the last one that names an error, not a frame of the stack: in Python it stands at the end, elsewhere in front
    const named = texts.filter((x) => HEADLINE.test(x) && !/^(at\s|File\s+"|Traceback|\.\.\. \d+ more)/.test(x) && !FRAME.test(x));
    head = (/^Traceback/.test(texts[0] ?? "") ? named[named.length - 1] : named[0]) ?? texts[0] ?? "";
    head = bare(head).replace(LEVEL, "").trim() || texts[0] || "";
  }
  const code: Broken["code"] = [];
  let frame = -1;
  raw.forEach((x, i) => {
    const m = FRAME.exec(x);
    if (!m || (frame >= 0 && i > frame + 2)) return;
    frame = i;
    if (code.length < 9) code.push([Number(m[2]), m[3], m[1] === ">"]);
  });
  // rustc and friends put the marks under the line
  if (code.length && !code.some((c) => c[2])) {
    const k = raw.findIndex((x) => /^\s*[|│]?\s*[|│]\s*[-^~]*\^/.test(x) || /^\s*\^+\s*$/.test(x));
    const m = k > 0 ? FRAME.exec(raw[k - 1]) : null;
    const hit = m && code.find((c) => c[0] === Number(m[2]));
    if (hit) hit[2] = true;
  }
  const places = raw.flatMap((x) => linkify(x)).filter((p) => p.file && p.line);
  // in Python the innermost frame comes last
  const own = places.filter((p) => !OUTSIDE.test(p.file!));
  const at = (/^Traceback/.test(texts[0] ?? "") ? own[own.length - 1] : own[0]) ?? null;
  const cause = texts.filter((x) => /^(Caused by:|caused by|\[cause\]:)/.test(x)).pop();
  const sub = cause && !cause.includes(head) ? cause : first ? first.more.map(([k, v]) => `${k} ${v}`).join("  ") : (texts.find((x) => bare(x).replace(LEVEL, "").trim() !== head && !/^(at\s|File\s+"|Traceback|-->|\.\.\.)/.test(x) && !FRAME.test(x) && !linkify(x).some((p) => p.file) && x.length < 200) ?? "");
  return { kind: "error", ts: lines[0].ts, id: lines[0].id, head, sub, code: code.length > 1 ? code : [], at: at ? { file: at.file!, line: at.line!, col: at.col } : null, raw, lines, n: 1, src };
}

const PROMPT = /^(?:PS |\([^)]*\) ?)?[^\s{<]*[\\/~@:](?:|[^{<]*?[^\s{<])>\s+(\S.*)$|^(?:\([^)]*\) ?)?[^\s{<]*[\\/~@:][^{<]*?[$%#❯]\s+(\S.*)$|^[$%❯➜]\s+(\S.*)$/;

/**
 * The lines of the run that `cmd` began. It starts with the line that was typed (the prompt, the command, and what the shell proposed behind
 * it): what stands before is another run, and the view says the command itself.
 */
export function currentRun(lines: Entry[], cmd: string): Entry[] {
  const word = cmd.trim().split(/\s+/).slice(0, 2).join(" ");
  if (!word) return lines;
  for (let i = lines.length - 1; i >= 0; i--) {
    const { text } = lines[i];
    if (!text.includes(word)) continue;
    const m = PROMPT.exec(text);
    if (m && (m[1] ?? m[2] ?? m[3]).startsWith(word)) return lines.slice(i + 1);
  }
  return lines;
}

/** Adds lines to what is already there; the last item may change (the same again only counts, an error goes on). */
export class Reader {
  items: Item[] = [];
  private open: Entry[] | null = null;
  /** the first item that is not what it was before the last `add` */
  changed = 0;

  add(entries: Entry[]) {
    this.changed = this.items.length;
    for (const e of entries) this.one(e);
  }

  /** Rails says a request in two lines, .NET its category in a line before */
  private asked: { method: string; path: string } | null = null;
  private category = "";

  private touch(i: number) {
    if (i < this.changed) this.changed = i;
  }

  private one(e: Entry) {
    // (the request that failed right after its error is a line of its own, not one more of the error)
    if (e.level === "error" && !answered(e.text)) {
      const last = this.open?.[this.open.length - 1];
      if (this.open && last && e.ts - last.ts <= 2500) {
        this.open.push(e);
        this.items[this.items.length - 1] = errorOf(this.open);
        this.touch(this.items.length - 1);
        return;
      }
      if (!e.text.trim()) return;
      // Go leaves a line free between the panic and where it was
      const before = this.items[this.items.length - 1];
      if (/^goroutine \d+ \[/.test(e.text) && before?.kind === "error" && /^panic:/.test(before.raw[0]) && e.ts - before.ts <= 2500) {
        this.open = [...before.lines, e];
        this.items[this.items.length - 1] = errorOf(this.open);
        this.touch(this.items.length - 1);
        return;
      }
      this.fold();
      this.open = [e];
      this.items.push(errorOf(this.open));
      return;
    }
    if (this.open) this.fold();
    this.open = null;
    const text = e.text.trimEnd();
    if (!text.trim()) return;
    const src = RUNNER.exec(text)?.[1] ?? "";
    const own = text.replace(RUNNER, "").trim();
    const request = (method: string, path: string, status: number, ms: number | null, more: [string, string][] = []) => {
      const prev = this.items[this.items.length - 1];
      if (prev?.kind === "request" && prev.method === method && prev.path === path && prev.status === status && prev.src === src) {
        prev.n++;
        prev.ms = ms ?? prev.ms;
        this.touch(this.items.length - 1);
        return;
      }
      this.items.push({ kind: "request", ts: e.ts, id: e.id, method, path, status, ms, more, n: 1, src });
    };
    const gin = GIN.exec(own);
    if (gin) return request(gin[4], gin[5], Number(gin[1]), inMs(gin[2], gin[3]));
    const asked = STARTED.exec(own);
    if (asked) return void (this.asked = { method: asked[1], path: asked[2] });
    const done = this.asked && COMPLETED.exec(own);
    if (done) {
      const { method, path } = this.asked!;
      this.asked = null;
      return request(method, path, Number(done[1]), Number(done[2]));
    }
    const m = REQUEST.exec(text);
    if (m) {
      const took = TOOK.exec(text.slice(m.index + m[0].length - 3));
      return request(m[1], m[2], Number(m[3]), took ? inMs(took[1], took[2]) : null);
    }
    const logged = loggedRequest(own);
    if (logged) return request(logged.method, logged.path, logged.status, logged.ms);
    const dotnet = DOTNET.exec(own);
    if (dotnet) return void (this.category = dotnet[1]);
    const prev = this.items[this.items.length - 1];
    const s = structured(own) ?? logfmt(own);
    const said = s ? s.msg : bare(text).trim();
    const more = s?.more ?? [];
    const spring = s ? null : SPRING.exec(own.replace(STAMP, "").replace(LEVEL, ""));
    if (spring) more.push(["logger", spring[2]], ["thread", spring[1]]);
    if (this.category) more.push(["logger", this.category]);
    this.category = "";
    if (!said && !more.length) return;
    if (prev?.kind === "line" && prev.text === said && prev.src === src && prev.more.join() === more.join()) {
      prev.n++;
      this.touch(this.items.length - 1);
      return;
    }
    this.items.push({ kind: "line", ts: e.ts, id: e.id, text: said, more, shaped: !s && /\S\s{3,}\S|[│┃║▀█]/.test(said), warn: e.level === "warn", n: 1, src });
  }

  /** the same error right after itself only counts */
  private fold() {
    const n = this.items.length;
    const a = this.items[n - 2];
    const b = this.items[n - 1];
    if (a?.kind !== "error" || b?.kind !== "error" || a.head !== b.head || a.src !== b.src) return;
    b.n = a.n + 1;
    this.items.splice(n - 2, 1);
    this.touch(n - 2);
  }
}
