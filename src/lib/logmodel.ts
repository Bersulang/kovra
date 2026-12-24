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

const ERR_RE = /\b(ERROR|FATAL|SEVERE)\b|\bERR!/;
// the lower-case ways tools say it: "[vite] ws proxy error:", "[error]", "error TS2304:", "Failed to compile."
const ERR_WORD_RE = /\berror(:|\]|\s+[A-Z]+\d+:)|\[error\]|\bfailed to (compile|start|load|connect|resolve|bind|listen)\b/i;
const WARN_RE = /\b(WARN|WARNING)\b/;
const WARN_WORD_RE = /\bwarn(ing)?(:|\])|\[warn(ing)?\]/i;
// "Error: connect ECONNREFUSED", "TypeError: x is undefined", "java.io.IOException: ..."
const EXC_RE = /^\s*(Uncaught\s+)?[\w$.]*(Exception|Error)\b(:|$)/;
const TRACE_RE = /^Traceback \(most recent call last\)/;
const START_RE = /^\s*(\d{4}-\d{2}-\d{2}[ T]|\d{2}:\d{2}:\d{2}|\[[^\]]{1,40}\]|(INFO|DEBUG|TRACE)\b)/;
// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

export function stripAnsi(s: string): string {
  return s.includes("\x1b") ? s.replace(ANSI_RE, "") : s;
}

// keep in step with src-tauri/src/agentapi/logclass.rs classify
/** Level of a line given the level of the previous line of the same service. */
export function classify(plain: string, prev: Level | null): Level | null {
  const head = plain.slice(0, 90);
  if (ERR_RE.test(head) || ERR_WORD_RE.test(head) || EXC_RE.test(plain) || TRACE_RE.test(plain)) return "error";
  if (WARN_RE.test(head) || WARN_WORD_RE.test(head)) return "warn";
  // an empty line ends a block: what follows it is not part of the stack trace above
  if (!plain.trim() || START_RE.test(plain)) return null;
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
