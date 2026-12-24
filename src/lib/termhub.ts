// The terminals of the environment page: one xterm.js instance per backend terminal, which is either the shell of a service or
// an extra terminal the user opened. Both are real pseudo terminals; what the window adds is drawing them, searching, marking
// error lines and `file:line` links. Instances are kept alive while the app runs, so scrollback, selection and the typed line
// survive switching between them. A terminal that did not exist in the window when its output began (a service started by
// "全部启动", a page that was reloaded) is shown from the backend's copy of its output.

import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { WebglAddon } from "@xterm/addon-webgl";
import { Terminal, type IBufferLine, type IDecoration, type IDisposable, type ILink, type IMarker, type ITerminalOptions } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { api } from "./api";
import { copyText } from "./clipboard";
import { platformInfo } from "./format";
import { linkify, resolveFile } from "./linkify";
import { classify, LOG_CAP, type Level } from "./logmodel";
import { runLabel, runState } from "./runs";
import { newPart } from "./termjoin";
import { t } from "./i18n.ts";

export type TermKind = "service" | "shell";

const ESC = "\x1b";
const RESET = `${ESC}[0m`;

/** One run of a command in a terminal: from OSC 633 `C` (the command starts) to `D` (it ended). */
export interface Run {
  /** the row of the command line */
  marker: IMarker;
  /** the command line (OSC 633 `E`); null when the shell does not say */
  cmd: string | null;
  /** when it started / ended (ms); null for a run that was already in the terminal's history and whose time is not known */
  at: number | null;
  end: { code: number | null; at: number | null } | null;
  /** the service was stopped by the user or Kovra while this run ended (see runs.ts) */
  stopped?: boolean;
  deco: IDecoration | null;
  el: HTMLElement | null;
  /** counted while the history is replayed: which `C` / `D` of the replayed text these are (for the times the events carried) */
  cNo: number;
  dNo: number;
}

export interface Handle {
  id: string;
  kind: TermKind;
  term: Terminal;
  fit: FitAddon;
  search: SearchAddon;
  el: HTMLDivElement;
  /** directory `file:line` links of a service are resolved against */
  cwd: string;
  /** id of its shell (`pwsh`, `git-bash`, ...), once it is known */
  shell: string | null;
  errors: IMarker[];
  /** the whole-line red background of each error line (redrawn when the theme changes) */
  errDecos: Map<IMarker, IDecoration>;
  /** wrapped row count covered by each error marker */
  errRows: Map<IMarker, number>;
  errIdx: number;
  /** runs of commands, oldest first (only shells that report them: PowerShell and bash) */
  runs: Run[];
  /** the command line the shell announced, waiting for its `C` */
  pendingCmd: string | null;
  /** the backend's history is being replayed: runs found in it have no time of their own */
  replaying: boolean;
  cCount: number;
  dCount: number;
  /** when Kovra last told that the service was stopped (a run that ends around then is a stop, whatever its exit code) */
  stoppedAt: number;
  /** when the service's current run began (the time of the last run of a replayed history, which no event dated) */
  startHint: number | null;
  /** level of the last finished line (a stack trace's lines belong together) */
  prevLevel: Level | null;
  opened: boolean;
  webgl: boolean;
  disposables: IDisposable[];
  /** a notification that something visible changed (error count, ...) */
  onChange: Set<() => void>;
  /** the backend's copy of the output has been drawn; output that arrives before that waits in `queue` */
  synced: boolean;
  queue: { data: string; end: number }[];
  /** the terminal answers what it is sent while replaying history (cursor position queries): that must not reach the shell */
  muted: boolean;
}

export const hub = {
  fontSize: 13,
  /** the terminal on screen */
  current: null as Handle | null,
  /** size of the last terminal that was fitted to its area: where a terminal the backend creates starts */
  size: { cols: 120, rows: 30 },
  /** called when a terminal wants the search bar (Ctrl+F) */
  onSearchKey: null as null | ((h: Handle) => void),
  /** called for `file:line` links */
  onOpenFile: null as null | ((file: string, line: number, col: number | undefined) => void),
  /** called when Enter is pressed in a service's terminal whose shell has ended: it wants a new one */
  onReopen: null as null | ((id: string) => void),
  /** the next terminal that is shown takes the focus (it replaces one that had it) */
  focusNext: false,
};

const { isMac, label: OS } = platformInfo();

/**
 * What xterm.js has to know about the pseudo terminal on Windows. Before build 21376 ConPTY wraps long lines itself and paints
 * the screen again after a resize: xterm must then not reflow (it would do the same work twice and leave duplicated or torn
 * lines) and has to guess which rows are wrapped. It only does so when it is told the build. Elsewhere nothing is set: with a
 * `backend` it would also keep the scrollback from coming back when the terminal grows.
 */
let ptyInfo: ITerminalOptions["windowsPty"] = OS === "Windows" ? { backend: "conpty" } : undefined;

/** The build number of this Windows (from the backend, a moment after the start). */
export function setWindowsBuild(build: number | null | undefined) {
  if (OS !== "Windows" || !build) return;
  ptyInfo = { backend: "conpty", buildNumber: build };
  for (const h of handles.values()) h.term.options.windowsPty = ptyInfo;
}

/** Terminals whose shell has ended (a service gets a new one when its terminal is opened again). */
const ended = new Set<string>();
export const hasEnded = (id: string) => ended.has(id);

const handles = new Map<string, Handle>();

export const TERM_FONT = '"JetBrains Mono", "SF Mono", Menlo, Consolas, "PingFang SC", "Microsoft YaHei UI", monospace, "Segoe UI Emoji", "Apple Color Emoji", "Noto Color Emoji"';

/** The 16 colours, tuned once for the light page and once for the dark one. */
const ANSI = {
  light: {
    black: "#2c2b27",
    red: "#c23a30",
    green: "#2f7d4a",
    yellow: "#9a6b00",
    blue: "#2b62b0",
    magenta: "#8e4bb0",
    cyan: "#1b7f86",
    white: "#6b6860",
    brightBlack: "#8a877f",
    brightRed: "#d4483f",
    brightGreen: "#3b9a5c",
    brightYellow: "#b07d12",
    brightBlue: "#3b78cf",
    brightMagenta: "#a560c8",
    brightCyan: "#2a9aa3",
    brightWhite: "#45433e",
    selection: "rgba(47, 107, 79, 0.22)",
  },
  dark: {
    black: "#4a4944",
    red: "#f07068",
    green: "#5cbf7f",
    yellow: "#e2a93d",
    blue: "#7aa8e6",
    magenta: "#c39be0",
    cyan: "#5fc2c2",
    white: "#d8d6d0",
    brightBlack: "#76746e",
    brightRed: "#ff8a82",
    brightGreen: "#7dd89a",
    brightYellow: "#f0c25f",
    brightBlue: "#9bc0f2",
    brightMagenta: "#d6b6ec",
    brightCyan: "#80d6d6",
    brightWhite: "#f4f3ef",
    selection: "rgba(124, 195, 155, 0.28)",
  },
};

const cssVar = (n: string, d: string) => getComputedStyle(document.documentElement).getPropertyValue(n).trim() || d;
const isDark = () => document.documentElement.dataset.theme === "dark";

function palette() {
  const { selection: sel0, ...fallback } = ANSI[isDark() ? "dark" : "light"];
  // the 16 colours come from the theme tokens (--ansi-0 .. --ansi-15 in index.css); the table above is only the fallback
  const names = ["black", "red", "green", "yellow", "blue", "magenta", "cyan", "white", "brightBlack", "brightRed", "brightGreen", "brightYellow", "brightBlue", "brightMagenta", "brightCyan", "brightWhite"] as const;
  const ansi = Object.fromEntries(names.map((n, i) => [n, cssVar(`--ansi-${i}`, fallback[n])])) as typeof fallback;
  // the accent at 28 % (xterm cannot parse color-mix())
  const hex = /^#([0-9a-f]{6})$/i.exec(cssVar("--accent", ""));
  const selection = hex ? `rgba(${parseInt(hex[1].slice(0, 2), 16)}, ${parseInt(hex[1].slice(2, 4), 16)}, ${parseInt(hex[1].slice(4, 6), 16)}, 0.28)` : sel0;
  const bg = cssVar("--term", "#ffffff");
  return {
    ...ansi,
    background: bg,
    foreground: cssVar("--term-text", "#2c2b27"),
    cursor: cssVar("--term-text", "#2c2b27"),
    cursorAccent: bg,
    selectionBackground: selection,
    selectionInactiveBackground: selection,
  };
}

/** A prompt line (`PS C:\dir>`, `C:\dir>`, `user@host dir $`, Git Bash / MSYS2 two-line prompt): not part of whatever printed above it. */
const PROMPT_RE = /^(PS )?[A-Za-z]:\\[^>]*>|^\S+@\S+ .*[$#] ?$|^\S+@\S+\s+\S+\s+[~/]|^\$\s/;

function create(id: string, kind: TermKind, cols: number, rows: number): Handle {
  const term = new Terminal({
    scrollback: LOG_CAP,
    fontFamily: TERM_FONT,
    fontSize: hub.fontSize,
    lineHeight: 1.25,
    cursorBlink: true,
    cursorStyle: "bar",
    cursorInactiveStyle: "none",
    convertEol: false,
    allowProposedApi: true,
    allowTransparency: false,
    theme: palette(),
    overviewRulerWidth: 10,
    macOptionIsMeta: false,
    cols: Math.max(20, cols),
    rows: Math.max(4, rows),
    windowsPty: ptyInfo,
  });
  const fit = new FitAddon();
  const search = new SearchAddon();
  term.loadAddon(fit);
  term.loadAddon(search);
  term.loadAddon(new Unicode11Addon());
  term.unicode.activeVersion = "11";
  term.loadAddon(new WebLinksAddon((_e, uri) => void api.openUrl(uri)));
  const el = document.createElement("div");
  el.className = "xterm-host";
  el.dataset.term = id;
  const h: Handle = { id, kind, term, fit, search, el, cwd: "", shell: null, errors: [], errDecos: new Map(), errRows: new Map(), errIdx: -1, runs: [], pendingCmd: null, replaying: false, cCount: 0, dCount: 0, startHint: null, stoppedAt: 0, prevLevel: null, opened: false, webgl: false, disposables: [], onChange: new Set(), synced: false, queue: [], muted: false };

  // `file:line[:col]` of stack traces and compiler messages (addresses are the web links addon's). A long line that
  // the terminal wrapped is one logical line: the link may start on one row and end on the next.
  h.disposables.push(
    term.registerLinkProvider({
      provideLinks(y, cb) {
        const buf = term.buffer.active;
        let first = y - 1;
        while (first > 0 && buf.getLine(first)?.isWrapped) first--;
        let text = "";
        const cells: { row: number; col: number }[] = [];
        for (let r = first; r < buf.length; r++) {
          const line = buf.getLine(r);
          if (!line || (r > first && !line.isWrapped)) break;
          const part = lineText(line, r < buf.length - 1 && !!buf.getLine(r + 1)?.isWrapped);
          for (const c of part.cols) cells.push({ row: r, col: c });
          text += part.text;
        }
        const links: ILink[] = [];
        let at = 0;
        for (const p of linkify(text)) {
          const start = at;
          at += p.text.length;
          if (!p.file) continue;
          const s0 = cells[start];
          const s1 = cells[at - 1];
          if (!s0 || !s1) continue;
          // the rows are 1-based in ranges; only the rows this link touches are asked
          if (y - 1 < s0.row || y - 1 > s1.row) continue;
          links.push({
            range: { start: { x: s0.col + 1, y: s0.row + 1 }, end: { x: s1.col + 1, y: s1.row + 1 } },
            text: p.text,
            decorations: { underline: true, pointerCursor: true },
            activate: () => hub.onOpenFile?.(resolveFile(p.file!, h.cwd), p.line ?? 1, p.col),
          });
        }
        cb(links.length ? links : undefined);
      },
    }),
  );

  term.attachCustomKeyEventHandler((ev) => {
    if (ev.type !== "keydown") return true;
    const ctrl = ev.ctrlKey || ev.metaKey;
    const k = ev.key.toLowerCase();
    if (ctrl && !ev.shiftKey && !ev.altKey && k === "f") {
      hub.onSearchKey?.(h);
      return false;
    }
    // with the focus in a terminal the terminal comes first (Ctrl+C, Ctrl+K, ...): only Ctrl+Shift+<key> and Ctrl+1..9 are the app's
    if (ctrl && !ev.altKey && (ev.shiftKey || /^[1-9]$/.test(k))) return false;
    // Ctrl+C with a selection copies; without one it is the interrupt, like in any terminal
    if (ctrl && k === "c" && !ev.altKey && term.hasSelection()) {
      void copyText(term.getSelection());
      term.clearSelection();
      return false;
    }
    // Ctrl+V (Windows, Linux): left to the browser, which answers with a `paste` event on xterm's text area (see pasteEvent). xterm
    // itself would send ^V and cancel the event. macOS pastes with Cmd+V, which xterm leaves alone; Ctrl+V is the shell's there
    if (!isMac && ev.ctrlKey && !ev.metaKey && !ev.altKey && k === "v") return false;
    return true;
  });
  const onPaste = (ev: ClipboardEvent) => pasteEvent(h, ev);
  el.addEventListener("paste", onPaste, true);
  h.disposables.push({ dispose: () => el.removeEventListener("paste", onPaste, true) });

  h.disposables.push(
    term.onData((d) => {
      if (h.muted) return;
      if (!ended.has(id)) void api.writeTerminal(id, d).catch(() => undefined);
      else if (d === "\r") hub.onReopen?.(id);
    }),
  );
  h.disposables.push(term.onResize(({ cols, rows }) => void api.resizeTerminal(id, cols, rows).catch(() => undefined)));
  // a line that was just finished: an error (or its continuation) gets a mark on the scroll bar and a red background
  h.disposables.push(term.onLineFeed(() => markLine(h)));
  // prune stale error decorations when the shell / ConPTY clears the screen, scrollback, or current line
  h.disposables.push(
    term.parser.registerCsiHandler({ final: "J" }, (params) => {
      const b = term.buffer.active;
      if (b.type !== "normal") return false;
      const mode = Number(params[0] ?? 0);
      if (mode === 2) {
        clearErrorsInRange(h, b.baseY, b.length - 1);
        h.prevLevel = null;
      } else if (mode === 3) {
        if (b.baseY > 0) clearErrorsInRange(h, 0, b.baseY - 1);
      } else if (mode === 0) {
        clearErrorsInRange(h, b.baseY + b.cursorY, b.length - 1);
      } else if (mode === 1) {
        clearErrorsInRange(h, b.baseY, b.baseY + b.cursorY);
      }
      return false;
    }),
  );
  h.disposables.push(
    term.parser.registerCsiHandler({ final: "K" }, (params) => {
      const b = term.buffer.active;
      if (b.type !== "normal") return false;
      if (Number(params[0] ?? 0) === 2) {
        const row = b.baseY + b.cursorY;
        clearErrorsInRange(h, row, row);
      }
      return false;
    }),
  );
  h.disposables.push(
    term.parser.registerEscHandler({ final: "c" }, () => {
      clearErrors(h);
      return false;
    }),
  );
  // the shell reports commands as they start and end (VS Code's OSC 633): the runs
  h.disposables.push(
    term.parser.registerOscHandler(633, (data) => {
      shellEvent(h, data);
      return true;
    }),
  );
  return h;
}

/**
 * A paste (Ctrl+V, Ctrl+Shift+V, Cmd+V). The browser fires it on xterm's text area, where xterm sends the text to the shell, with
 * the brackets of the bracketed paste mode when the shell asked for them: that is what every program gets, and nothing is done
 * here. PowerShell on Windows never asks: at its prompt every line of the text would run as soon as it arrives. Its line
 * editor has a paste of its own (^V) that puts the text on the command line as one block, so there it gets the key instead.
 */
function pasteEvent(h: Handle, ev: ClipboardEvent) {
  if (OS !== "Windows" || (h.shell !== "pwsh" && h.shell !== "powershell") || h.term.modes.bracketedPasteMode) return;
  if (h.runs.some((r) => !r.end) || h.term.buffer.active.type !== "normal") return;
  const text = ev.clipboardData?.getData("text/plain") ?? "";
  if (!/[\r\n]/.test(text)) return;
  ev.preventDefault();
  ev.stopPropagation();
  h.term.input("\x16", true);
}

/** Text of a buffer line and the first cell of every character in it (`keepTail`: the row goes on, so spaces at its end count). */
function lineText(line: IBufferLine, keepTail = false): { text: string; cols: number[] } {
  let text = "";
  const cols: number[] = [];
  for (let x = 0; x < line.length; x++) {
    const c = line.getCell(x);
    if (!c) break;
    const w = c.getWidth();
    if (w === 0) continue;
    const chars = c.getChars() || " ";
    for (let i = 0; i < chars.length; i++) cols.push(x);
    text += chars;
  }
  if (keepTail) return { text, cols };
  const trimmed = text.replace(/\s+$/, "");
  return { text: trimmed, cols: cols.slice(0, trimmed.length) };
}

function disposeError(h: Handle, m: IMarker) {
  const d = h.errDecos.get(m);
  if (d) {
    h.errDecos.delete(m);
    d.dispose();
  }
  h.errRows.delete(m);
  if (!m.isDisposed) m.dispose();
}

function clearErrorsInRange(h: Handle, from: number, to: number) {
  if (!h.errors.length) return;
  const keep: IMarker[] = [];
  const drop: IMarker[] = [];
  for (const m of h.errors) {
    if (m.isDisposed || m.line < 0) {
      drop.push(m);
      continue;
    }
    const span = h.errRows.get(m) ?? 1;
    const end = m.line + span - 1;
    if (m.line <= to && end >= from) drop.push(m);
    else keep.push(m);
  }
  if (!drop.length) return;
  h.errors = keep;
  for (const m of drop) disposeError(h, m);
  for (const f of h.onChange) f();
}

function clearErrors(h: Handle) {
  const had = h.errors.length > 0 || h.errDecos.size > 0;
  const drop = h.errors;
  h.errors = [];
  for (const m of drop) disposeError(h, m);
  for (const d of h.errDecos.values()) d.dispose();
  h.errDecos.clear();
  h.errRows.clear();
  h.errIdx = -1;
  h.prevLevel = null;
  if (had) for (const f of h.onChange) f();
}

/** The cursor has just moved down: the row above it is finished. Classify the logical line it ends. */
function markLine(h: Handle) {
  const b = h.term.buffer.active;
  if (b.type !== "normal") return;
  const y = b.baseY + b.cursorY - 1;
  if (y < 0) return;
  let first = y;
  while (first > 0 && b.getLine(first)?.isWrapped) first--;
  // Remove any stale or duplicate error overlay covering these rows (e.g. ConPTY redraw / cursor overwrite)
  clearErrorsInRange(h, first, y);
  let text = "";
  for (let r = first; r <= y; r++) text += b.getLine(r)?.translateToString(true) ?? "";
  text = text.replace(/\s+$/, "");
  // An empty line always ends a multi-line error/warn block (matches logmodel.classify)
  if (!text) {
    h.prevLevel = null;
    return;
  }
  if (PROMPT_RE.test(text)) {
    h.prevLevel = null;
    return;
  }
  const level = classify(text, h.prevLevel);
  h.prevLevel = level;
  if (level !== "error") return;
  // the whole logical line, however many rows the terminal wrapped it into
  const rows = y - first + 1;
  const m = h.term.registerMarker(first - (b.baseY + b.cursorY));
  if (!m) return;
  h.errRows.set(m, rows);
  decorateError(h, m, rows);
  h.errors.push(m);
  m.onDispose(() => {
    const d = h.errDecos.get(m);
    if (d) {
      h.errDecos.delete(m);
      d.dispose();
    }
    h.errRows.delete(m);
    const prev = h.errors.length;
    if (prev) {
      h.errors = h.errors.filter((x) => x !== m);
      if (h.errors.length !== prev) for (const f of h.onChange) f();
    }
  });
  for (const f of h.onChange) f();
}

/** The whole row of an error line gets the page's light red (a layer over the row: the same in every renderer) and a mark on the scroll bar. */
function decorateError(h: Handle, m: IMarker, rows: number) {
  const bad = cssVar("--bad", "#d4483f");
  const d = h.term.registerDecoration({ marker: m, overviewRulerOptions: { color: bad, position: "full" }, x: 0, width: 1, height: rows, layer: "bottom" });
  d?.onRender((el) => el.classList.add("err-deco"));
  if (d) h.errDecos.set(m, d);
}

// ---------------------------------------------------------------------------------------------
// runs of commands (OSC 633 from the shell integration)
// ---------------------------------------------------------------------------------------------

const b64 = (s: string) => {
  try {
    return new TextDecoder().decode(Uint8Array.from(atob(s), (c) => c.charCodeAt(0)));
  } catch {
    return null;
  }
};

/** `E;<command line, base64>` · `C` the command starts · `D;<exit code>` it ended; `A` / `B` (the prompt) reset any carried-over error state. */
function shellEvent(h: Handle, data: string) {
  const [kind, ...rest] = data.split(";");
  if (kind === "A" || kind === "B") h.prevLevel = null;
  else if (kind === "E") h.pendingCmd = b64(rest.join(";")) ?? null;
  else if (kind === "C") {
    h.prevLevel = null;
    startRun(h);
  } else if (kind === "D") {
    h.prevLevel = null;
    endRun(h, rest[0] != null && rest[0] !== "" && Number.isFinite(Number(rest[0])) ? Number(rest[0]) : null);
  }
}

function startRun(h: Handle) {
  h.cCount++;
  h.stoppedAt = 0;
  const marker = h.term.registerMarker(0);
  if (!marker) return;
  const run: Run = { marker, cmd: h.pendingCmd, at: h.replaying ? null : Date.now(), end: null, deco: null, el: null, cNo: h.cCount, dNo: 0 };
  h.pendingCmd = null;
  h.runs.push(run);
  const deco = h.term.registerDecoration({ marker, x: 0, width: 1, height: 1, layer: "top" });
  deco?.onRender((el) => {
    run.el = el;
    el.classList.add("run-deco");
    paintRun(run, h);
  });
  run.deco = deco ?? null;
  marker.onDispose(() => {
    h.runs = h.runs.filter((r) => r !== run);
    run.deco?.dispose();
    for (const f of h.onChange) f();
  });
  for (const f of h.onChange) f();
}

function endRun(h: Handle, code: number | null) {
  h.dCount++;
  const run = [...h.runs].reverse().find((r) => !r.end);
  if (!run) return;
  run.end = { code, at: h.replaying ? null : Date.now() };
  run.dNo = h.dCount;
  if (!h.replaying && Date.now() - h.stoppedAt < 4000) run.stopped = true;
  paintRun(run, h);
  for (const f of h.onChange) f();
}

/** The service of this terminal was stopped: the run that ended (or ends in a moment) was a stop, not a failure. */
export function markStopped(h: Handle) {
  h.stoppedAt = Date.now();
  const last = h.runs[h.runs.length - 1];
  if (last?.end && Date.now() - (last.end.at ?? 0) < 4000 && !last.stopped) {
    last.stopped = true;
    paintRun(last, h);
    for (const f of h.onChange) f();
  }
}

/** Draw a run's decoration: the line over its row, the dot in front of the command line, the label on the right. */
function paintRun(run: Run, h: Handle) {
  const el = run.el;
  if (!el) return;
  const state = runState(run);
  el.dataset.state = state;
  el.replaceChildren();
  const dot = document.createElement("span");
  dot.className = "run-dot";
  el.append(dot);
  const label = runLabel(run, h.kind);
  if (label.start || label.end) {
    const l = document.createElement("span");
    l.className = "run-label";
    l.dataset.testid = "run-label";
    l.title = [run.cmd, label.start, label.end].filter(Boolean).join("  ");
    if (label.start) l.append(label.start);
    if (label.end) {
      if (label.start) l.append(" · ");
      const e = document.createElement("span");
      e.className = "run-end";
      e.textContent = label.end;
      l.append(e);
    }
    el.append(l);
  }
}

// What the terminals printed, seen by the window whether or not a terminal instance exists: the times of the runs (the history a
// terminal replays carries none).
interface Mark {
  at: number;
  end: number;
}
const trackers = new Map<string, { c: Mark[]; d: Mark[] }>();
// eslint-disable-next-line no-control-regex
const OSC_CD = /\x1b\]633;([CD])(?:;[^\x07\x1b]*)?(?:\x07|\x1b\\)/g;

function track(id: string, data: string, end: number) {
  if (!data.includes("\x1b]633;")) return;
  let tracker = trackers.get(id);
  if (!tracker) trackers.set(id, (tracker = { c: [], d: [] }));
  const now = Date.now();
  for (const m of data.matchAll(OSC_CD)) {
    const list = m[1] === "C" ? tracker.c : tracker.d;
    list.push({ at: now, end });
    if (list.length > 500) list.shift();
  }
}

/** The replay of the history is over: runs that were in it get the times the events carried (matched from the end), the last one the service's start. */
function datedRuns(h: Handle, snapEnd: number) {
  const tracker = trackers.get(h.id);
  const cs = (tracker?.c ?? []).filter((m) => m.end <= snapEnd);
  const ds = (tracker?.d ?? []).filter((m) => m.end <= snapEnd);
  for (const r of h.runs) {
    const c = cs[cs.length - h.cCount + r.cNo - 1];
    if (r.at == null && c) r.at = c.at;
    const d = ds[ds.length - h.dCount + r.dNo - 1];
    if (r.end && r.end.at == null && d && r.dNo) r.end.at = d.at;
  }
  const last = h.runs[h.runs.length - 1];
  if (last && last.at == null && h.startHint != null && !last.end) last.at = h.startHint;
  for (const r of h.runs) paintRun(r, h);
}

// ---------------------------------------------------------------------------------------------
// attaching to the page
// ---------------------------------------------------------------------------------------------

/** Show a terminal in `container` (the one that was there is taken out, not destroyed). */
export function attach(h: Handle, container: HTMLElement) {
  hub.current = h;
  for (const other of [...container.children]) if (other !== h.el) container.removeChild(other);
  if (h.el.parentElement !== container) container.appendChild(h.el);
  if (!h.opened) {
    h.term.open(h.el);
    h.opened = true;
    // ?renderer=dom (checks and screenshots of the demo): software GL of a headless browser is slow, the default renderer is enough there
    const domOnly = new URLSearchParams(window.location.search).get("renderer") === "dom";
    if (!domOnly)
      try {
        const gl = new WebglAddon();
        gl.onContextLoss(() => {
          gl.dispose();
          h.webgl = false;
        });
        h.term.loadAddon(gl);
        h.webgl = true;
      } catch {
        h.webgl = false; // the default renderer
      }
  }
  refit(h);
  if (hub.focusNext) {
    hub.focusNext = false;
    h.term.focus();
  }
}

export function detachAll(container: HTMLElement) {
  for (const c of [...container.children]) container.removeChild(c);
}

export function refit(h: Handle) {
  try {
    if (h.el.clientWidth > 0 && h.el.clientHeight > 0) {
      h.fit.fit();
      hub.size = { cols: h.term.cols, rows: h.term.rows };
    }
  } catch {
    /* hidden */
  }
  h.el.dataset.cols = String(h.term.cols);
  h.el.dataset.rows = String(h.term.rows);
}

export function setFontSize(px: number) {
  hub.fontSize = px;
  for (const h of handles.values()) {
    h.term.options.fontSize = px;
    refit(h);
  }
}

export function retheme() {
  const p = palette();
  for (const h of handles.values()) {
    h.term.options.theme = p;
  }
}

// the fonts are part of the app, but they load when first used: once they are there the terminals measure their cells again
let fontTick = false;
if (typeof document !== "undefined" && document.fonts)
  void document.fonts.load('13px "JetBrains Mono"').then(() => {
    fontTick = true;
    for (const h of handles.values()) {
      h.term.options.fontFamily = `${TERM_FONT},monospace`;
      refit(h);
    }
  });

// ---------------------------------------------------------------------------------------------
// the terminal of a backend terminal id
// ---------------------------------------------------------------------------------------------

/**
 * The terminal for backend terminal `id` (created on first use). It starts at the size the backend gave the shell, shows the
 * backend's copy of the output so far and then goes on with the live events (joined by their end offsets).
 */
export function termFor(id: string, kind: TermKind, cwd: string, size?: { cols: number; rows: number }): Handle {
  let h = handles.get(id);
  if (!h) {
    h = create(id, kind, size?.cols ?? hub.size.cols, size?.rows ?? hub.size.rows);
    if (fontTick) h.term.options.fontFamily = `${TERM_FONT},monospace`;
    handles.set(id, h);
    void sync(h);
  }
  h.cwd = cwd;
  return h;
}

async function sync(h: Handle) {
  let snap = { data: "", end: 0 };
  try {
    snap = await api.termSnapshot(h.id);
  } catch {
    /* a terminal that is gone has no history */
  }
  if (handles.get(h.id) !== h) return;
  h.muted = true;
  h.replaying = true;
  const done = () => {
    h.muted = false;
    h.replaying = false;
    datedRuns(h, snap.end);
    for (const f of h.onChange) f();
  };
  if (snap.data) h.term.write(snap.data, done);
  else done();
  // what arrived while the snapshot was on its way, from where the snapshot ends
  for (const q of h.queue) writeFrom(h, q.data, q.end, snap.end);
  h.queue = [];
  h.synced = true;
}

function writeFrom(h: Handle, data: string, end: number, have: number) {
  const part = newPart(data, end, have);
  if (part) h.term.write(part);
}

/** Output of a terminal (the `term-output` event). Terminals that are not shown in the window have no instance: the backend keeps their output. */
export function feed(id: string, data: string, end: number) {
  track(id, data, end);
  const h = handles.get(id);
  if (!h) return;
  if (!h.synced) h.queue.push({ data, end });
  else h.term.write(data);
}

/** The shell of a terminal ended. */
export function exited(id: string, code: number | null) {
  ended.add(id);
  const h = handles.get(id);
  if (!h) return;
  const msg = t("\r\n{ESC}[2m[进程已退出{p1}]{RESET}\r\n", { ESC, p1: code != null ? t("，退出码 {code}", { code }) : "", RESET });
  // an extra terminal goes away by itself; the one of a service stays with what it printed
  const hint = h.kind === "service" ? `${ESC}[2m${t("按 Enter 打开新的终端")}${RESET}\r\n` : "";
  if (h.synced) h.term.write(msg + hint);
  else h.queue.push({ data: msg + hint, end: Number.MAX_SAFE_INTEGER });
}

/** Lines of the errors still in the scrollback, top to bottom. */
export function errorLines(h: Handle): number[] {
  return [...new Set(h.errors.filter((m) => !m.isDisposed && m.line >= 0).map((m) => m.line))].sort((a, b) => a - b);
}

/** Scroll to the previous (-1) or next (1) error; wraps around. Returns false when there is none. */
export function jumpError(h: Handle, dir: 1 | -1): boolean {
  const lines = errorLines(h);
  if (!lines.length) return false;
  const top = h.term.buffer.active.viewportY;
  // from where the view is: the first error below / above it (the one just jumped to counts as "here")
  let idx: number;
  if (dir > 0) {
    idx = lines.findIndex((l) => l > top + Math.floor(h.term.rows / 2));
    if (idx < 0) idx = 0;
  } else {
    idx = -1;
    for (let i = lines.length - 1; i >= 0; i--) {
      if (lines[i] < top + Math.floor(h.term.rows / 2)) {
        idx = i;
        break;
      }
    }
    if (idx < 0) idx = lines.length - 1;
  }
  h.errIdx = idx;
  h.term.scrollToLine(Math.max(0, lines[idx] - Math.floor(h.term.rows / 2)));
  return true;
}

export function clearTerm(h: Handle) {
  h.term.clear();
  clearErrors(h);
}

export function disposeTerm(id: string) {
  const h = handles.get(id);
  if (!h) return;
  h.disposables.forEach((d) => d.dispose());
  h.term.dispose();
  h.el.remove();
  handles.delete(id);
  trackers.delete(id);
}

export function getHandle(id: string) {
  return handles.get(id);
}

/** Whether the search can use a regular expression (it is asked while one is being typed). The add-on compiles it in lower case when the case does not matter, which breaks some valid ones (`[Z-a]`). */
export function validSearch(expr: string, caseSensitive: boolean): boolean {
  try {
    new RegExp(caseSensitive ? expr : expr.toLowerCase(), "g");
    return true;
  } catch {
    return false;
  }
}

/** Everything the terminal shows as text (for "复制全部输出"). */
export function allText(h: Handle): string {
  const b = h.term.buffer.active;
  const out: string[] = [];
  for (let i = 0; i < b.length; i++) {
    const l = b.getLine(i);
    if (!l) continue;
    const text = l.translateToString(true);
    if (l.isWrapped && out.length) out[out.length - 1] += text;
    else out.push(text);
  }
  while (out.length && !out[out.length - 1]) out.pop();
  return out.join("\n");
}

/** For the checks (ui-check, e2e): what the terminal on screen holds, as plain data (the renderer draws on a canvas). */
(window as unknown as { __kovraTerm: unknown }).__kovraTerm = {
  text: () => (hub.current ? allText(hub.current) : ""),
  id: () => hub.current?.id ?? null,
  font: () => hub.current?.term.options.fontFamily ?? "",
  scrollToLine: (n: number) => hub.current?.term.scrollToLine(n),
  windowsPty: () => hub.current?.term.options.windowsPty ?? null,
  size: () => (hub.current ? { cols: hub.current.term.cols, rows: hub.current.term.rows } : null),
  /** scroll position: `top` is the first visible line, `base` the first line of the bottom page */
  scroll: () => (hub.current ? { top: hub.current.term.buffer.active.viewportY, base: hub.current.term.buffer.active.baseY, length: hub.current.term.buffer.active.length } : null),
  errorLines: () => (hub.current ? errorLines(hub.current) : []),
  /** the runs of commands: the row of the command line, its text, the command the shell announced, state and label */
  runs: () =>
    (hub.current?.runs ?? []).map((r) => ({
      line: r.marker.line,
      text: hub.current!.term.buffer.active.getLine(r.marker.line)?.translateToString(true) ?? "",
      cmd: r.cmd,
      state: runState(r),
      code: r.end?.code ?? null,
      label: runLabel(r, hub.current!.kind),
      hasTime: r.at != null,
    })),
  /** the colours the terminal draws with (background, text, the 16 colours) */
  theme: () => {
    const theme = hub.current?.term.options.theme ?? {};
    const names = ["black", "red", "green", "yellow", "blue", "magenta", "cyan", "white", "brightBlack", "brightRed", "brightGreen", "brightYellow", "brightBlue", "brightMagenta", "brightCyan", "brightWhite"] as const;
    return { background: theme.background ?? "", foreground: theme.foreground ?? "", palette: names.map((n) => theme[n] ?? "") };
  },
  /** the page's own marks on the scroll back: red rows */
  errorDecorations: () => (hub.current ? [...hub.current.errDecos.keys()].filter((m) => !m.isDisposed).length : 0),
  /** type into the terminal on screen as if the keys were pressed (Ctrl+C is "\x03") */
  type: (s: string) => hub.current?.term.input(s, true),
  /** colour and weight of the first character of the first line (the row it starts on) that contains `needle` */
  styleOf: (needle: string) => {
    const term = hub.current?.term;
    if (!term) return null;
    const b = term.buffer.active;
    for (let y = 0; y < b.length; y++) {
      const line = b.getLine(y);
      const at = line?.translateToString(true).indexOf(needle) ?? -1;
      if (line && at >= 0) {
        const c = line.getCell(at);
        if (!c) return null;
        return { fg: c.getFgColor(), palette: c.isFgPalette(), rgb: c.isFgRGB(), bold: !!c.isBold(), dim: !!c.isDim(), italic: !!c.isItalic(), y };
      }
    }
    return null;
  },
  /** the links the providers give for rows `y` .. `y + span` (1-based): `file:line` links are checked through this */
  links: async (y: number, span = 2) => {
    const term = hub.current?.term;
    if (!term) return [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const providers = (term as any)._core?._linkProviderService?.linkProviders ?? [];
    const out: string[] = [];
    for (let r = y; r <= y + span; r++) for (const p of providers) await new Promise<void>((res) => p.provideLinks(r, (ls: { text: string }[] | undefined) => (ls?.forEach((l) => !out.includes(l.text) && out.push(l.text)), res())));
    return out;
  },
  /** activate the first file link of a buffer line */
  clickFile: async (y: number, span = 2) => {
    const term = hub.current?.term;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const providers = (term as any)?._core?._linkProviderService?.linkProviders ?? [];
    let done = false;
    for (let r = y; r <= y + span && !done; r++) for (const p of providers) await new Promise<void>((res) => p.provideLinks(r, (ls: { text: string; activate: (e: unknown, text: string) => void }[] | undefined) => (ls?.[0] && !done && (done = true, ls[0].activate(new MouseEvent("click"), ls[0].text)), res())));
  },
};
