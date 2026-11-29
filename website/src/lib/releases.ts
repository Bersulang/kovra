// The app's changelog, read at build time from the app's own source so the website and the app never disagree.
// The file is read as text and parsed: it is never imported, because it pulls in the app's i18n code.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

export type ChangeKind = "new" | "improved" | "fixed";

export interface Change {
  kind: ChangeKind;
  text: string;
}

export interface Release {
  /** without the "v" */
  version: string;
  /** yyyy-mm-dd */
  date: string;
  title?: string;
  changes: Change[];
}

export const KIND_LABEL: Record<ChangeKind, string> = { new: "新增", improved: "改进", fixed: "修复" };
export const KIND_LABEL_EN: Record<ChangeKind, string> = { new: "New", improved: "Improved", fixed: "Fixed" };
const KINDS = Object.keys(KIND_LABEL) as ChangeKind[];

/** The app's changelog, relative to the website folder (the build runs there). */
export const CHANGELOG_SOURCE = resolve(process.cwd(), "../src/lib/changelog.ts");
export const CHANGELOG_EN_SOURCE = resolve(process.cwd(), "../src/lib/i18n/en-changelog.ts");

type Json = string | boolean | null | Json[] | { [key: string]: Json };

/**
 * A small parser for the literal shape of `RELEASES`: arrays, objects, double-quoted strings (with the usual escapes),
 * true / false / null, comments and trailing commas. Anything else is an error that says where it is.
 */
class Literal {
  private readonly src: string;
  private readonly file: string;
  private i: number;

  constructor(src: string, file: string, start: number) {
    this.src = src;
    this.file = file;
    this.i = start;
  }

  pos(): number {
    return this.i;
  }

  fail(msg: string): never {
    const line = this.src.slice(0, this.i).split("\n").length;
    throw new Error(`[releases] ${this.file}:${line}: ${msg}`);
  }

  /** whitespace and comments */
  skip() {
    const s = this.src;
    for (;;) {
      while (this.i < s.length && /\s/.test(s[this.i])) this.i++;
      if (s.startsWith("//", this.i)) {
        const nl = s.indexOf("\n", this.i);
        this.i = nl === -1 ? s.length : nl + 1;
      } else if (s.startsWith("/*", this.i)) {
        const end = s.indexOf("*/", this.i + 2);
        if (end === -1) this.fail("unterminated comment");
        this.i = end + 2;
      } else return;
    }
  }

  value(): Json {
    this.skip();
    const c = this.src[this.i];
    if (c === '"') return this.string();
    if (c === "[") return this.array();
    if (c === "{") return this.object();
    const word = /^[A-Za-z_$][\w$]*/.exec(this.src.slice(this.i, this.i + 40));
    if (word) {
      this.i += word[0].length;
      if (word[0] === "true") return true;
      if (word[0] === "false") return false;
      if (word[0] === "null") return null;
      this.fail(`"${word[0]}" is not a literal this parser understands (use a plain string)`);
    }
    this.fail(c === undefined ? "unexpected end of file" : `unexpected "${c}"`);
  }

  string(): string {
    const s = this.src;
    this.i++; // opening quote
    let out = "";
    for (;;) {
      const c = s[this.i];
      if (c === undefined || c === "\n") this.fail("unterminated string");
      if (c === '"') {
        this.i++;
        return out;
      }
      if (c === "\\") {
        const e = s[this.i + 1];
        const map: Record<string, string> = { n: "\n", t: "\t", r: "\r", '"': '"', "\\": "\\", "'": "'" };
        if (e === "u") {
          const hex = s.slice(this.i + 2, this.i + 6);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) this.fail("bad \\u escape");
          out += String.fromCharCode(parseInt(hex, 16));
          this.i += 6;
        } else if (e in map) {
          out += map[e];
          this.i += 2;
        } else this.fail(`unsupported escape "\\${e}"`);
        continue;
      }
      out += c;
      this.i++;
    }
  }

  array(): Json[] {
    this.i++; // [
    const items: Json[] = [];
    for (;;) {
      this.skip();
      if (this.src[this.i] === "]") {
        this.i++;
        return items;
      }
      items.push(this.value());
      this.skip();
      if (this.src[this.i] === ",") this.i++;
      else if (this.src[this.i] === "]") {
        this.i++;
        return items;
      } else this.fail('expected "," or "]"');
    }
  }

  object(): { [key: string]: Json } {
    this.i++; // {
    const obj: { [key: string]: Json } = {};
    for (;;) {
      this.skip();
      if (this.src[this.i] === "}") {
        this.i++;
        return obj;
      }
      let key: string;
      if (this.src[this.i] === '"') key = this.string();
      else {
        const word = /^[A-Za-z_$][\w$]*/.exec(this.src.slice(this.i, this.i + 40));
        if (!word) this.fail("expected a field name");
        key = word[0];
        this.i += key.length;
      }
      this.skip();
      if (this.src[this.i] !== ":") this.fail(`expected ":" after "${key}"`);
      this.i++;
      obj[key] = this.value();
      this.skip();
      if (this.src[this.i] === ",") this.i++;
      else if (this.src[this.i] === "}") {
        this.i++;
        return obj;
      } else this.fail('expected "," or "}"');
    }
  }
}

function fail(file: string, msg: string): never {
  throw new Error(`[releases] ${file}: ${msg}`);
}

function asObject(v: Json, file: string, what: string): { [key: string]: Json } {
  if (v === null || typeof v !== "object" || Array.isArray(v)) fail(file, `${what} must be an object`);
  return v;
}

/** Parses the `RELEASES` array out of the app's changelog source. Newest first. Throws with a clear message. */
export function parseReleases(source: string, file = "changelog.ts"): Release[] {
  const head = /export\s+const\s+RELEASES\b[^=]*=/.exec(source);
  if (!head) fail(file, "could not find `export const RELEASES`");
  const parser = new Literal(source, file, head.index + head[0].length);
  parser.skip();
  if (source[parser.pos()] !== "[") fail(file, "`RELEASES` is not an array literal");
  const raw = parser.value();
  if (!Array.isArray(raw)) fail(file, "`RELEASES` is not an array");

  const releases: Release[] = raw.map((r, n) => {
    const where = `RELEASES[${n}]`;
    const o = asObject(r, file, where);
    const { version, date, title, changes } = o;
    if (typeof version !== "string" || !/^\d+(\.\d+)*([-+][0-9A-Za-z.-]+)?$/.test(version))
      fail(file, `${where}.version must be a version like "1.0.0" (no "v")`);
    if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date + "T00:00:00Z")))
      fail(file, `${where}.date must be yyyy-mm-dd`);
    if (title !== undefined && typeof title !== "string") fail(file, `${where}.title must be a string`);
    if (!Array.isArray(changes)) fail(file, `${where}.changes must be an array`);
    const list: Change[] = changes.map((c, k) => {
      const co = asObject(c, file, `${where}.changes[${k}]`);
      if (typeof co.kind !== "string" || !(KINDS as string[]).includes(co.kind))
        fail(file, `${where}.changes[${k}].kind must be one of ${KINDS.join(", ")}`);
      if (typeof co.text !== "string" || co.text.trim() === "") fail(file, `${where}.changes[${k}].text must be a non-empty string`);
      return { kind: co.kind as ChangeKind, text: co.text };
    });
    const rel: Release = { version, date, changes: list };
    if (title !== undefined) rel.title = title as string;
    return rel;
  });

  // newest first; the sort is stable, so the file order is kept within one day
  return releases.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
}

/** Reads the English changelog dictionary from the app's i18n source. */
function getEnMap(): Record<string, string> {
  try {
    const src = readFileSync(CHANGELOG_EN_SOURCE, "utf8");
    const head = /export\s+const\s+enChangelog\s*=/.exec(src);
    if (!head) return {};
    const parser = new Literal(src, CHANGELOG_EN_SOURCE, head.index + head[0].length);
    const raw = parser.value();
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw)) {
      if (typeof v === "string") out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

/** Reads and parses the app's changelog at build time. Fails the build if the file is missing or cannot be parsed. */
export function getReleases(locale: "zh" | "en" = "zh"): Release[] {
  let source: string;
  try {
    source = readFileSync(CHANGELOG_SOURCE, "utf8");
  } catch (e) {
    throw new Error(`[releases] cannot read the app changelog at ${CHANGELOG_SOURCE}: ${(e as Error).message}`);
  }
  const list = parseReleases(source, CHANGELOG_SOURCE);
  if (locale !== "en") return list;
  const dict = getEnMap();
  return list.map((r) => ({
    ...r,
    title: r.title ? (dict[r.title] ?? r.title) : undefined,
    changes: r.changes.map((c) => ({ ...c, text: dict[c.text] ?? c.text })),
  }));
}
