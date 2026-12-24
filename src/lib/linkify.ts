// Links inside a log line: addresses (http / https) and `file:line[:col]` of stack traces and compiler messages.

export type Piece = { text: string; url?: string; file?: string; line?: number; col?: number };

const EXTS = "ts|tsx|js|jsx|mjs|cjs|vue|svelte|py|java|kt|go|rs|rb|php|cs|cpp|cc|c|h|hpp|swift|dart|scala|json|yml|yaml|toml|ini|md|xml|html|css|scss|less|sql|sh|ps1|bat";
// a drive path (`C:\x\a.ts:1`), POSIX absolute path (`/x/a.ts:1`), `./a.ts:1`, `../a.ts:1` or a relative path (`src/a.ts:1`)
const FILE = new RegExp(String.raw`(?:[A-Za-z]:[\\/]|\.{1,2}[\\/]|\/)?(?:[\w@.+\-]+[\\/])*[\w@+\-]+(?:\.[\w@+\-]+)*\.(?:${EXTS}):\d+(?::\d+)?`, "g");
const MAY_FILE = new RegExp(String.raw`\.(?:${EXTS}):\d`);
const URLS = /https?:\/\/[^\s<>"'`]+/g;
const PY = /File "([^"]+)", line (\d+)/g;

interface Hit extends Piece {
  start: number;
  end: number;
}

/** Cut `text` into plain pieces and link pieces. Overlaps go to the earlier / longer match. */
export function linkify(text: string): Piece[] {
  // long lines (minified output, dumps) are left alone: matching them could be slow and the links would be noise
  if (text.length < 5 || text.length > 4000 || !/[:/"]/.test(text)) return [{ text }];
  const hits: Hit[] = [];
  for (const m of text.matchAll(URLS)) {
    // sentence punctuation right after an address is not part of it
    const url = m[0].replace(/[.,;:!?)\]}>]+$/, "");
    hits.push({ start: m.index!, end: m.index! + url.length, text: url, url });
  }
  for (const m of text.matchAll(PY)) hits.push({ start: m.index!, end: m.index! + m[0].length, text: m[0], file: m[1], line: Number(m[2]) });
  for (const m of MAY_FILE.test(text) ? text.matchAll(FILE) : []) {
    const parsed = /^(.*?):(\d+)(?::(\d+))?$/.exec(m[0]);
    if (!parsed) continue;
    hits.push({ start: m.index!, end: m.index! + m[0].length, text: m[0], file: parsed[1], line: Number(parsed[2]), col: parsed[3] ? Number(parsed[3]) : undefined });
  }
  hits.sort((a, b) => a.start - b.start || b.end - a.end);
  const out: Piece[] = [];
  let at = 0;
  for (const h of hits) {
    if (h.start < at) continue;
    if (h.start > at) out.push({ text: text.slice(at, h.start) });
    const { start: _s, end: _e, ...piece } = h;
    void _s;
    void _e;
    out.push(piece);
    at = h.end;
  }
  if (at < text.length) out.push({ text: text.slice(at) });
  return out.length ? out : [{ text }];
}

/**
 * The data file (YAML, JSON) that an error of the backend is about, with the line and column the parser gives:
 * `解析 C:\x\projects\demo.yaml 失败：… at line 5 column 3`.
 */
export function fileInError(text: string): { file: string; line: number; col?: number } | null {
  const file = /(?:[A-Za-z]:\\|\/)[^\r\n"“”<>|*?]*?\.(?:ya?ml|json)(?![\w.])/.exec(text)?.[0];
  if (!file) return null;
  const at = /\bline (\d+)(?:,? column (\d+))?/.exec(text);
  return { file, line: at ? Number(at[1]) : 1, col: at?.[2] ? Number(at[2]) : undefined };
}

const isAbsolute = (p: string) => /^[A-Za-z]:[\\/]/.test(p) || p.startsWith("\\\\") || p.startsWith("/");

/** Absolute path of a file named in a log line (relative ones are relative to the service's directory). */
export function resolveFile(file: string, cwd: string): string {
  const absPosix = file.startsWith("/") && !file.startsWith("//");
  const posix = absPosix || (!isAbsolute(file) && cwd.startsWith("/"));
  const sep = posix ? "/" : "\\";
  const joined = isAbsolute(file) ? file : `${cwd.replace(/[\\/]+$/, "")}${sep}${file.replace(/^\.[\\/]/, "")}`;
  // normalise `..` and `.` and preserve platform separator
  const parts: string[] = [];
  for (const part of joined.split(/[\\/]+/)) {
    if (part === "." || part === "") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  if (posix) return "/" + parts.join("/");
  const drive = /^[A-Za-z]:$/.test(parts[0] ?? "");
  return (joined.startsWith("\\\\") ? "\\\\" : "") + parts.join("\\") + (drive && parts.length === 1 ? "\\" : "");
}
