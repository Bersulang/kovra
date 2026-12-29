import type { LogLine } from "./types";

export type Level = "error" | "warn";

/**
 * A line of a service's terminal as plain text. The terminals draw the real output; this is the record that the crash banner
 * (the last error line) and the cards of the overview and the crash toast read.
 */
export interface Entry {
  id: number;
  key: string;
  seq: number;
  ts: number;
  text: string;
  /** error / warn, inherited by continuation lines (stack traces, banners) */
  level: Level | null;
}

/** Lines kept per service (the terminal scrollback has the same size); the log file on disk has everything. */
export const LOG_CAP = 10_000;

// ---- what a structured line says about itself wins over any word in its message
// {"level":"error",…} (zap, winston, slog), {"level":50,…} (pino, bunyan), {"severity":"ERROR",…}, level=error (logfmt)
const JSON_RE = /^\s*\{.*"(?:level|severity|lvl|levelname|log\.level|@l)"\s*:\s*"?(\w+)/i;
const FMT_RE = /(?:^|\s)(?:level|lvl|severity)="?(\w+)/i;
const BAD_LEVEL = /^(err|eror|error|fatal|critical|crit|panic|dpanic|severe|emerg|alert|50|60)$/i;
const WARN_LEVEL = /^(warn|warning|40)$/i;
// ---- words that say nothing: a test that passed, "0 errors", the address of a request, the name a runner puts in front ("api-1  | ")
const PASSED_RE = /^\s*[✓✔√]/;
const NOTHING_RE = /\b0 (errors?|failed|failures?|warnings?)\b/gi;
const REQUEST_RE = /\b(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS) \S+/g;
const RUNNER_RE = /^[\w.@/-]+\s+\|\s/;
// ---- errors, in the ways the tools of different languages write them
const ERR_RE = /\b(ERROR|FATAL|SEVERE|CRITICAL|FAILED)\b|\bERR!|^FAILURE:|^\s*FAIL\s|^npm error\b|\[错误\]/;
// the lower-case ways: "[vite] ws proxy error:", "[error]", "error TS2304:", "error[E0382]:", "Failed to compile."
const ERR_WORD_RE = /\berror(:|\]|\[E\d+\]|\s+[A-Z]+\d+:)|\[error\]|\bfailed to (compile|start|load|connect|resolve|bind|listen)\b|\bapp crashed\b|is not recognized as (an internal|the name of)|\bcommand not found\b|不是内部或外部命令|\bunhandled ?(promise ?)?rejection\b/i;
const WARN_RE = /\b(WARN|WARNING)\b/;
const WARN_WORD_RE = /\bwarn(ing)?(:|\])|\[warn(ing)?\]/i;
// "Error: connect ECONNREFUSED", "Error [ERR_X]: …", "java.io.IOException: …", "NoMethodError (undefined method …)"
const EXC_RE = /^\s*(Uncaught\s+)?[\w$.:]*(Exception|Error)\b(:|$|\s+\[[A-Z0-9_]+\]:|\s+\()/;
// a Python traceback, Java, .NET, a Go and a Rust panic, Elixir, make, klog, a failed Go test, what pytest marks with E
const START_BAD_RE =
  /^(Traceback \(most recent call last\)|Exception in thread |Unhandled exception|panic: |goroutine \d+ \[|thread '.*' (\(\d+\) )?panicked at |\s*\*\* \([\w.]+\) |make(\[\d+\])?: \*\*\* |[EF]\d{4} \d{2}:\d{2}:\d{2}\.\d+\s|\s*(fail|crit): \S|\s*--- FAIL: |E {3,}\S)/;
// Ruby ends with the class: "app.rb:12:in 'call': undefined method … (NoMethodError)"
const RUBY_RE = /\([\w:]*(Error|Exception)\)\s*$/;
const START_RE = /^\s*(PS [A-Za-z]:[^>]*> ?|\d{4}-\d{2}-\d{2}[ T]|\d{2}:\d{2}:\d{2}|\[[^\]]{1,40}\]|(INFO|DEBUG|TRACE)\b|(info|dbug|trce|debug|trace): )/;
// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

export function stripAnsi(s: string): string {
  return s.includes("\x1b") ? s.replace(ANSI_RE, "") : s;
}

// keep in step with src-tauri/src/agentapi/logclass.rs classify
/** Level of a line given the level of the previous line of the same service. */
export function classify(plain: string, prev: Level | null): Level | null {
  const said = JSON_RE.exec(plain) ?? FMT_RE.exec(plain);
  if (said) return BAD_LEVEL.test(said[1]) ? "error" : WARN_LEVEL.test(said[1]) ? "warn" : null;
  if (PASSED_RE.test(plain)) return null;
  const body = plain.replace(RUNNER_RE, "");
  const head = body.slice(0, 90).replace(REQUEST_RE, "$1").replace(NOTHING_RE, "");
  if (ERR_RE.test(head) || ERR_WORD_RE.test(head) || EXC_RE.test(body) || START_BAD_RE.test(body) || RUBY_RE.test(body)) return "error";
  if (WARN_RE.test(head) || WARN_WORD_RE.test(head)) return "warn";
  // an empty line ends a block: what follows it is not part of the stack trace above
  if (!body.trim() || START_RE.test(body)) return null;
  return prev; // continuation line: banner text, "at ...", "Caused by", "... 24 more"
}

let nextId = 1;

/** Keeps every service's lines (for the last error line and the tail shown on a card). */
export class LogStore {
  private byKey = new Map<string, Entry[]>();
  /** what `lines` handed out last, per key, until that key changes */
  private snaps = new Map<string, Entry[]>();
  private lastSeq = new Map<string, number>();
  private loaded = new Set<string>();
  /** sequence number from which the current run's lines count (the terminal keeps older output above) */
  private runFrom = new Map<string, number>();
  private listeners = new Set<() => void>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  version = 0;
  cap = LOG_CAP;

  /** Re-render signal for React (throttled). */
  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  getVersion = () => this.version;

  private notify() {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.version++;
      this.listeners.forEach((l) => l());
    }, 60);
  }

  private notifyNow() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.version++;
    this.listeners.forEach((l) => l());
  }

  private build(key: string, l: LogLine, prev: Entry | undefined): Entry {
    const text = stripAnsi(l.text);
    // a new run does not go on with the error the last one ended with
    const from = this.runFrom.get(key) ?? 0;
    if (prev && prev.seq < from && l.seq >= from) prev = undefined;
    return { id: nextId++, key, seq: l.seq, ts: l.ts_ms, text, level: classify(text, prev?.level ?? null) };
  }

  /**
   * All buffered lines of one service (oldest first): a new array after every change and the same one until then, so that React
   * sees whether there is something new. The copy is made when it is asked for (at most once per re-render signal, shared by
   * every view), not per batch that arrives.
   */
  lines(key: string): Entry[] {
    let snap = this.snaps.get(key);
    if (!snap) this.snaps.set(key, (snap = (this.byKey.get(key) ?? []).slice()));
    return snap;
  }

  isLoaded(key: string) {
    return this.loaded.has(key);
  }

  count(key: string) {
    return this.byKey.get(key)?.length ?? 0;
  }

  /** Replace the buffer of a key with the backend's current content. */
  load(key: string, lines: LogLine[]) {
    const arr: Entry[] = [];
    for (const l of lines) {
      const e = this.build(key, l, arr[arr.length - 1]);
      arr.push(e);
    }
    this.byKey.set(key, arr);
    this.snaps.delete(key);
    this.lastSeq.set(key, lines.length ? lines[lines.length - 1].seq : (this.lastSeq.get(key) ?? 0));
    this.loaded.add(key);
    this.notifyNow();
  }

  /** Append a live batch. */
  append(key: string, lines: LogLine[]) {
    const last = this.lastSeq.get(key) ?? 0;
    const fresh = lines.filter((l) => l.seq > last);
    if (!fresh.length) return;
    const arr = this.byKey.get(key) ?? [];
    for (const l of fresh) {
      const prev = arr[arr.length - 1];
      const e = this.build(key, l, prev);
      arr.push(e);
    }
    if (arr.length > this.cap) arr.splice(0, arr.length - this.cap);
    this.byKey.set(key, arr);
    this.snaps.delete(key);
    this.lastSeq.set(key, fresh[fresh.length - 1].seq);
    this.notify();
  }

  /** A new run begins: what was printed before is the terminal's history, errors from before are old news. */
  startRun(key: string) {
    this.runFrom.set(key, (this.lastSeq.get(key) ?? 0) + 1);
    this.notifyNow();
  }

  /** A run whose first line is known. */
  startRunAt(key: string, seq: number) {
    this.runFrom.set(key, seq);
    this.notifyNow();
  }

  /** The first line of the current run (its sequence number). */
  runStart = (key: string) => this.runFrom.get(key) ?? 0;

  /** Forget a key's lines (the user cleared the terminal). */
  clear(key: string) {
    this.byKey.set(key, []);
    this.snaps.delete(key);
    this.notifyNow();
  }

  /** The last non-empty line of a service (the "last output" column of the process table). */
  lastLine(key: string): Entry | undefined {
    const a = this.byKey.get(key);
    if (!a) return undefined;
    for (let i = a.length - 1; i >= 0 && i >= a.length - 40; i--) if (a[i].text.trim()) return a[i];
    return undefined;
  }

  /** Number of error lines of the current run. */
  errorCount(key: string): number {
    const a = this.byKey.get(key) ?? [];
    const from = this.runFrom.get(key) ?? 0;
    let n = 0;
    for (let i = a.length - 1; i >= 0 && a[i].seq >= from; i--) if (a[i].level === "error" && a[i].text.trim()) n++;
    return n;
  }

  /** Last error line of the current run (for the crash banner). */
  lastError(key: string): Entry | undefined {
    const a = this.byKey.get(key);
    if (!a) return undefined;
    const from = this.runFrom.get(key) ?? 0;
    for (let i = a.length - 1; i >= 0 && a[i].seq >= from; i--) {
      if (a[i].level === "error" && a[i].text.trim() && !/^\W+$/.test(a[i].text.trim())) {
        // prefer a head line over banners / stack frames: walk back to the first real message
        let j = i;
        while (j > 0 && a[j - 1].level === "error" && a[j - 1].seq >= from) j--;
        const pick = /(\w+Exception:?\s|already in use|EADDRINUSE|refused|Caused by:|\bError:)/;
        for (let k = j; k <= i; k++) {
          const t = a[k].text.trim();
          if (pick.test(t) && !/^at\s/.test(t)) return a[k];
        }
        return a[i];
      }
    }
    return undefined;
  }
}

export const logStore = new LogStore();
