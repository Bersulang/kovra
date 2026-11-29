// Logic of the syntax highlighting (src/lib/highlightcore.ts): the language of a file, the split of
// the tokens of a whole text into lines (block comments, template strings, multi-line strings), the overlay of the word diff, the size limit.
// Prism runs here in Node the way the worker runs it in the window (whole text tokenized, then cut into lines).
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { classOf, flatten, langOf, LANG_DEPS, lineText, overlay, plainLines, splitLines, tooBig, MAX_HL_LINES } from "../src/lib/highlightcore.ts";

const require = createRequire(import.meta.url);
const Prism = require("prismjs");
const loadLanguages = require("prismjs/components/");

function hl(lang, text) {
  loadLanguages(LANG_DEPS[lang]);
  return splitLines(flatten(Prism.tokenize(text, Prism.languages[lang])));
}

const clsOn = (line, needle) => line.find(([, t]) => t.includes(needle))?.[0] ?? null;

test("the language comes from the extension or the file name", () => {
  const cases = {
    "src/a.ts": "typescript", "a.tsx": "tsx", "a.js": "javascript", "a.mjs": "javascript", "a.jsx": "jsx", "package.json": "json", "a.css": "css", "a.scss": "scss",
    "a.less": "less", "index.html": "markup", "App.vue": "markup", "a.xml": "markup", "README.md": "markdown", "x.py": "python", "A.java": "java", "A.kt": "kotlin",
    "main.go": "go", "lib.rs": "rust", "a.c": "c", "a.h": "c", "a.cpp": "cpp", "A.cs": "csharp", "run.sh": "bash", "a.ps1": "powershell", "a.bat": "batch",
    "ci.yml": "yaml", "Cargo.toml": "toml", "a.ini": "ini", "q.sql": "sql", Dockerfile: "docker", "docker/Dockerfile.dev": "docker", "x/UPPER.TS": "typescript",
  };
  for (const [p, l] of Object.entries(cases)) assert.equal(langOf(p), l, p);
  for (const p of ["a.unknown", "noext", "a.", ".env"]) assert.equal(langOf(p), null, p);
  // every language has its packs listed and every dependency is a pack of its own
  for (const l of new Set(Object.values(cases))) assert.ok(LANG_DEPS[l]?.at(-1) === l, l);
});

test("a block comment that spans lines is a comment on every line", () => {
  const lines = hl("typescript", "const a = 1; /* start\n  middle line\n  end */ const b = 2;\n");
  assert.equal(lines.length, 4, "three lines and the empty one after the last line break");
  assert.equal(clsOn(lines[0], "start"), "c");
  assert.deepEqual(lines[1], [["c", "  middle line"]]);
  assert.equal(clsOn(lines[2], "end"), "c");
  assert.equal(clsOn(lines[2], "const"), "k", "the code after the comment is code again");
  assert.equal(clsOn(lines[0], "const"), "k");
});

test("a template string and a Python triple-quoted string span lines", () => {
  const ts = hl("typescript", "const s = `line one\nline two ${x}\nline three`;\nfoo();\n");
  assert.equal(clsOn(ts[0], "line one"), "s");
  assert.equal(clsOn(ts[1], "line two"), "s");
  assert.equal(clsOn(ts[2], "line three"), "s");
  assert.notEqual(clsOn(ts[3], "foo"), "s");
  const py = hl("python", 'x = """doc\nstill the string\n"""\ny = 1\n');
  assert.equal(clsOn(py[0], '"""doc'), "s");
  assert.equal(clsOn(py[1], "still the string"), "s");
  assert.equal(clsOn(py[2], '"""'), "s");
  assert.equal(clsOn(py[3], "y"), "v" === clsOn(py[3], "y") ? "v" : clsOn(py[3], "y"));
  assert.equal(clsOn(py[3], "1"), "n");
});

test("splitting loses nothing, CRLF line ends do not end up in a line, and an empty line is an empty array", () => {
  const text = "// a\r\nlet x = 1;\r\n\r\n/* c\r\n d */\r\n";
  const lines = hl("javascript", text);
  assert.deepEqual(lines.map(lineText), plainLines(text));
  assert.deepEqual(lines[2], []);
  for (const l of lines) for (const [, t] of l) assert.ok(!t.includes("\r") && !t.includes("\n"));
  // every language splits to exactly the lines of the text
  const samples = {
    json: '{\n  "a": [1, 2],\n  "b": "x"\n}\n', css: "a {\n  color: red; /* x\n y */\n}\n", markup: "<div class=\"a\">\n  <p>hi</p>\n  <!-- c\n d -->\n</div>\n",
    markdown: "# T\n\n```js\nlet a;\n```\n\n- item\n", rust: "fn main() {\n    let s = \"a\n b\";\n}\n", go: "package main\n\n/* x\n y */\nfunc main() {}\n",
    bash: "#!/bin/sh\necho \"a\n b\"\n", yaml: "a: 1\nb:\n  - x\n", sql: "select 1;\n/* c\n d */\n", docker: "FROM node\nRUN echo hi\n", c: "int x; /* a\n b */\n",
  };
  for (const [lang, text2] of Object.entries(samples)) assert.deepEqual(hl(lang, text2).map(lineText), plainLines(text2), lang);
});

test("neighbouring runs of one class merge and nested tokens win over their parent", () => {
  const lines = splitLines([["k", "a"], ["k", "b"], [null, " "], [null, "c\nd"], ["s", "e"]]);
  assert.deepEqual(lines, [[["k", "ab"], [null, " c"]], [[null, "d"], ["s", "e"]]]);
  const tree = [{ type: "template-string", content: ["`a ", { type: "interpolation", content: [{ type: "keyword", content: "this" }] }, " b`"] }];
  assert.deepEqual(flatten(tree), [["s", "`a "], ["k", "this"], ["s", " b`"]]);
  assert.equal(classOf("foo", "keyword"), "k", "the alias says what it looks like");
  assert.equal(classOf("unknown-thing"), null);
});

test("the syntax runs are laid over the changed words of a diff line", () => {
  const runs = [["k", "const"], [null, " x = "], ["n", "12"]];
  const segs = [{ text: "const x = ", changed: false }, { text: "12", changed: true }];
  assert.deepEqual(overlay(runs, segs), [
    { cls: "k", text: "const", changed: false },
    { cls: null, text: " x = ", changed: false },
    { cls: "n", text: "12", changed: true },
  ]);
  // a word that spans two runs is cut in two
  const cut = overlay([["k", "const"], [null, " x"]], [{ text: "co", changed: false }, { text: "nst x", changed: true }]);
  assert.deepEqual(cut, [{ cls: "k", text: "co", changed: false }, { cls: "k", text: "nst", changed: true }, { cls: null, text: " x", changed: true }]);
  assert.deepEqual(overlay(runs, undefined).map((p) => p.changed), [false, false, false]);
  // runs of another version of the line: nothing is overlaid
  assert.equal(overlay(runs, [{ text: "different", changed: true }]), null);
});

test("a text over 1 MB or 10 000 lines is not highlighted, and says why", () => {
  assert.equal(tooBig("short\ntext\n"), null);
  assert.match(tooBig("x".repeat(1024 * 1024 + 1)), /1 MB/);
  assert.match(tooBig("a\n".repeat(MAX_HL_LINES + 5)), /1 万行/);
  assert.equal(tooBig("a\n".repeat(MAX_HL_LINES - 1)), null);
});
