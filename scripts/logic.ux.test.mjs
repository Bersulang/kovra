// Usability logic: links in log lines, names of table rows, the status shown while
// something is pending. Run with `npm run test:logic` (Node runs the TypeScript directly).
import test from "node:test";
import assert from "node:assert/strict";
import { fileInError, linkify, resolveFile } from "../src/lib/linkify.ts";
import { rowName } from "../src/lib/status.ts";

const links = (t) => linkify(t).filter((p) => p.url || p.file);

test("log links: addresses", () => {
  const u = links("  ➜  Local:   http://localhost:5173/, see https://example.com/docs.");
  assert.deepEqual(
    u.map((p) => p.url),
    ["http://localhost:5173/", "https://example.com/docs"],
    "the comma and the full stop after an address are not part of it",
  );
  assert.equal(linkify("see http://a.test/x now").map((p) => p.text).join(""), "see http://a.test/x now", "the pieces give the text back unchanged");
  assert.equal(linkify("plain text").length, 1);
});

test("log links: file:line[:col] in stack traces and compiler messages", () => {
  const f = links("    at render (C:\\Users\\demo\\web\\src\\views\\Pay.vue:42:7)");
  assert.equal(f.length, 1);
  assert.deepEqual([f[0].file, f[0].line, f[0].col], ["C:\\Users\\demo\\web\\src\\views\\Pay.vue", 42, 7]);
  const r = links("error in ./src/main.ts:12 and src/app.tsx:3:1");
  assert.deepEqual(
    r.map((p) => [p.file, p.line, p.col]),
    [
      ["./src/main.ts", 12, undefined],
      ["src/app.tsx", 3, 1],
    ],
  );
  const py = links('  File "run.py", line 12, in <module>');
  assert.deepEqual([py[0].file, py[0].line], ["run.py", 12]);
});

test("log links: what is not a link", () => {
  assert.equal(links("connected to 127.0.0.1:8001 via example.com:443 (v5.4.2:3)").length, 0, "host:port and versions are not files");
  assert.equal(links("inside an address http://x.test/src/a.ts:12").length, 1, "the address wins over the file inside it");
  assert.equal(linkify("x".repeat(5000) + " http://a.b/c").filter((p) => p.url).length, 0, "very long lines are left alone");
});

test("log links: relative files are relative to the service's directory", () => {
  assert.equal(resolveFile("src\\a.ts", "C:\\work\\web"), "C:\\work\\web\\src\\a.ts");
  assert.equal(resolveFile("./src/a.ts", "C:\\work\\web\\"), "C:\\work\\web\\src\\a.ts");
  assert.equal(resolveFile("../lib/b.ts", "C:\\work\\web"), "C:\\work\\lib\\b.ts");
  assert.equal(resolveFile("D:\\x\\y.ts", "C:\\work\\web"), "D:\\x\\y.ts");
});

test("the data file an error of the backend is about", () => {
  assert.deepEqual(fileInError("解析 C:\\Users\\some one\\.kovra\\projects\\demo.yaml 失败：repos[0]: missing field `path` at line 5 column 3"), { file: "C:\\Users\\some one\\.kovra\\projects\\demo.yaml", line: 5, col: 3 });
  assert.deepEqual(fileInError("Couldn't parse /Users/a/.kovra/settings.json: expected value at line 1 column 2"), { file: "/Users/a/.kovra/settings.json", line: 1, col: 2 });
  assert.deepEqual(fileInError("读取 D:\\k\\projects\\a.b.yaml 失败：拒绝访问。 (os error 5)"), { file: "D:\\k\\projects\\a.b.yaml", line: 1, col: undefined });
  assert.equal(fileInError("读取 C:\\Users\\a\\.kovra\\projects 失败：拒绝访问。"), null, "a folder is not a file to edit");
  assert.equal(fileInError("没有权限"), null);
});

test("service row names: the repository, plus the service only when the repository runs several", () => {
  const s = (repo, service) => ({ repo, service });
  const all = [s("image-api", "api"), s("image-api", "worker"), s("auth", "api")];
  assert.equal(rowName(all[0], all), "image-api · api");
  assert.equal(rowName(all[1], all), "image-api · worker");
  assert.equal(rowName(all[2], all), "auth");
});
