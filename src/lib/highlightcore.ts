// The pure part of the syntax highlighting: which language a file is, what Prism's token tree becomes
// (runs with a one-letter class), and the split of the runs of the whole text into lines (a block comment, a template string or a multi-line
// string spans lines: the text is tokenized whole and cut afterwards). No runtime imports, so `node --test` can run it.

/** One run of text with its class (`null`: plain). */
export type Run = [cls: string | null, text: string];
export type HlLine = Run[];

export const MAX_HL_BYTES = 1024 * 1024;
export const MAX_HL_LINES = 10_000;

/** Languages by extension (and a few file names). */
const BY_EXT: Record<string, string> = {
  ts: "typescript", mts: "typescript", cts: "typescript", tsx: "tsx", js: "javascript", mjs: "javascript", cjs: "javascript", jsx: "jsx",
  json: "json", jsonc: "json", json5: "json", css: "css", scss: "scss", less: "less", html: "markup", htm: "markup", vue: "markup", svelte: "markup",
  xml: "markup", svg: "markup", xaml: "markup", csproj: "markup", md: "markdown", markdown: "markdown", py: "python", pyw: "python",
  java: "java", kt: "kotlin", kts: "kotlin", go: "go", rs: "rust", c: "c", h: "c", cc: "cpp", cpp: "cpp", cxx: "cpp", hpp: "cpp", hh: "cpp",
  cs: "csharp", sh: "bash", bash: "bash", zsh: "bash", ps1: "powershell", psm1: "powershell", bat: "batch", cmd: "batch",
  yml: "yaml", yaml: "yaml", toml: "toml", ini: "ini", cfg: "ini", conf: "ini", properties: "ini", sql: "sql", dockerfile: "docker",
};

const BY_NAME: Record<string, string> = { dockerfile: "docker", ".gitignore": "ini", ".gitattributes": "ini", ".editorconfig": "ini" };

/** The Prism language of a path, `null` when it is not known (the text stays plain). */
export function langOf(path: string): string | null {
  const name = (path.split("/").pop() ?? path).toLowerCase();
  if (BY_NAME[name]) return BY_NAME[name];
  if (name.startsWith("dockerfile.")) return "docker";
  const dot = name.lastIndexOf(".");
  if (dot < 0) return null;
  return BY_EXT[name.slice(dot + 1)] ?? null;
}

/** The languages a language needs loaded first (Prism's `require`s), in order. */
export const LANG_DEPS: Record<string, string[]> = {
  javascript: ["clike", "javascript"],
  typescript: ["clike", "javascript", "typescript"],
  jsx: ["markup", "clike", "javascript", "jsx"],
  tsx: ["markup", "clike", "javascript", "jsx", "typescript", "tsx"],
  json: ["json"],
  css: ["css"],
  scss: ["css", "scss"],
  less: ["css", "less"],
  markup: ["markup"],
  markdown: ["markup", "markdown"],
  python: ["python"],
  java: ["clike", "java"],
  kotlin: ["clike", "kotlin"],
  go: ["clike", "go"],
  rust: ["rust"],
  c: ["clike", "c"],
  cpp: ["clike", "c", "cpp"],
  csharp: ["clike", "csharp"],
  bash: ["bash"],
  powershell: ["powershell"],
  batch: ["batch"],
  yaml: ["yaml"],
  toml: ["toml"],
  ini: ["ini"],
  sql: ["sql"],
  docker: ["docker"],
};

/** Prism token types to the one-letter classes of `.syn-*` (index.css). */
const CLASS_OF: Record<string, string> = {
  keyword: "k", builtin: "k", "control-flow": "k", "important": "k", boolean: "n", constant: "n", number: "n", symbol: "n",
  string: "s", char: "s", "template-string": "s", regex: "s", "attr-value": "s", url: "s", "triple-quoted-string": "s", "heredoc-string": "s", "string-interpolation": "s",
  comment: "c", prolog: "c", doctype: "c", cdata: "c", "block-comment": "c", "doc-comment": "c",
  "class-name": "t", namespace: "t", "maybe-class-name": "t", type: "t",
  function: "f", "function-variable": "f", method: "f",
  variable: "v", property: "v", parameter: "v", "literal-property": "v", entity: "v", "interpolation-punctuation": "p",
  punctuation: "p", operator: "p", delimiter: "p",
  tag: "g", "attr-name": "a", selector: "g",
  atrule: "m", directive: "m", decorator: "m", annotation: "m", "at-rule": "m", macro: "m", shebang: "m", "front-matter": "m", title: "m", bold: "m", italic: "m", "code-snippet": "s", list: "m", hr: "m", blockquote: "c", table: "p",
};

/** The class of a Prism token: its alias first (`alias` says what it is shown as), then its type. */
export function classOf(type: string, alias?: string | string[]): string | null {
  const names = [...(Array.isArray(alias) ? alias : alias ? [alias] : []), type];
  for (const n of names) if (CLASS_OF[n]) return CLASS_OF[n];
  return null;
}

/** A Prism token as `Prism.tokenize` returns it (strings and tokens, tokens nested). */
export interface PrismTok {
  type: string;
  content: string | (string | PrismTok)[] | PrismTok;
  alias?: string | string[];
}

/** The flat runs of a token tree; a nested token wins over its parent's class, plain text inherits the parent's. */
export function flatten(tokens: (string | PrismTok)[], inherit: string | null = null, out: Run[] = []): Run[] {
  for (const tok of tokens) {
    if (typeof tok === "string") {
      if (tok) out.push([inherit, tok]);
    } else {
      const cls = classOf(tok.type, tok.alias) ?? inherit;
      const c = tok.content;
      if (typeof c === "string") {
        if (c) out.push([cls, c]);
      } else flatten(Array.isArray(c) ? c : [c], cls, out);
    }
  }
  return out;
}

/** Cut runs into lines at `\n` (a `\r` before it goes with the line break: it is not part of the line), neighbouring runs of one class merge. */
export function splitLines(runs: Run[]): HlLine[] {
  const lines: HlLine[] = [[]];
  const push = (cls: string | null, text: string) => {
    if (!text) return;
    const cur = lines[lines.length - 1];
    const last = cur[cur.length - 1];
    if (last && last[0] === cls) last[1] += text;
    else cur.push([cls, text]);
  };
  for (const [cls, text] of runs) {
    const parts = text.split("\n");
    parts.forEach((p, i) => {
      if (i > 0) lines.push([]);
      push(cls, i < parts.length - 1 ? p.replace(/\r$/, "") : p);
    });
  }
  return lines;
}

/** The text of a line's runs (for checking that nothing was lost). */
export const lineText = (l: HlLine) => l.map((r) => r[1]).join("");

/**
 * Is the text too big to highlight (`null`: no)? The message goes under the viewer's toolbar. It is the Chinese key: the
 * caller translates it (this module also runs in the highlighting worker, which does not load the dictionaries).
 */
export function tooBig(text: string): "文件超过 1 MB，不做语法高亮" | "文件超过 1 万行，不做语法高亮" | null {
  if (text.length > MAX_HL_BYTES) return "文件超过 1 MB，不做语法高亮";
  let n = 1;
  for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) if (++n > MAX_HL_LINES) return "文件超过 1 万行，不做语法高亮";
  return null;
}

/** A line of the text split like the highlighter splits it: the lines as the viewers show them (`\r` of CRLF dropped, last empty line kept). */
export function plainLines(text: string): string[] {
  return text.split("\n").map((l) => l.replace(/\r$/, ""));
}

/** A piece of a line: its syntax class and whether the word diff marks it as changed. */
export interface Piece {
  cls: string | null;
  text: string;
  changed: boolean;
}

/**
 * The runs of a line (syntax) laid over the segments of the word diff (changed or not): the line is cut where either changes class.
 * `segs` absent: nothing is marked. Both cover the same text; if they do not (the runs are of another version of the line), `null`.
 */
export function overlay(runs: HlLine, segs: { text: string; changed: boolean }[] | undefined): Piece[] | null {
  const total = lineText(runs);
  if (segs && segs.map((s) => s.text).join("") !== total) return null;
  if (!segs) return runs.map(([cls, text]) => ({ cls, text, changed: false }));
  const out: Piece[] = [];
  let ri = 0;
  let ro = 0;
  for (const s of segs) {
    let left = s.text.length;
    while (left > 0 && ri < runs.length) {
      const [cls, text] = runs[ri];
      const take = Math.min(left, text.length - ro);
      out.push({ cls, text: text.slice(ro, ro + take), changed: s.changed });
      left -= take;
      ro += take;
      if (ro >= text.length) {
        ri++;
        ro = 0;
      }
    }
  }
  return out;
}
