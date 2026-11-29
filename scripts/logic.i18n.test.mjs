// The interface language (src/lib/i18n.ts): Chinese by default, English on request, placeholders, plurals, labels that
// follow the language. Run with `node --test scripts/logic.i18n.test.mjs`.
import test from "node:test";
import assert from "node:assert/strict";
import { labels, lang, langOf, list, paren, resolveLang, sentences, setLang, t, tr } from "../src/lib/i18n.ts";
import { en } from "../src/lib/i18n/en.ts";
import { LINK_MODE_LABEL } from "../src/lib/project.ts";
import { SERVICE_STATUS_LABEL } from "../src/lib/status.ts";

test("i18n: Chinese unless told otherwise, English from the dictionary", () => {
  assert.equal(lang(), "zh");
  assert.equal(t("推送"), "推送");
  assert.equal(t("已复制 {hash}", { hash: "abc1234" }), "已复制 abc1234");
  setLang("en");
  try {
    assert.equal(t("推送"), "Push");
    assert.equal(t("已复制 {hash}", { hash: "abc1234" }), "Copied abc1234");
    // plurals are functions of the placeholders
    assert.equal(t("{count} 个服务", { count: 1 }), "1 service");
    assert.equal(t("{count} 个服务", { count: 3 }), "3 services");
    // a § suffix tells two senses of the same Chinese apart; Chinese shows the text before it
    assert.equal(t("删除§状态"), "Deleted");
    assert.equal(t("删除"), "Delete");
    // names that are not given stay as written ({{port}} in a help text)
    assert.match(t("命令"), /^Command$/);
    // module-level tables follow the language
    assert.deepEqual(Object.values(LINK_MODE_LABEL), ["Replace", "Append"]);
    assert.equal(SERVICE_STATUS_LABEL.running, "Running");
    assert.equal(list(["a", "b"]), "a, b");
    assert.equal(paren("x"), " (x)");
    assert.equal(sentences(["A", "B"]), "A. B.");
    assert.equal(tr("已复制 {hash}", { hash: "x" }), "Copied x");
  } finally {
    setLang("zh");
  }
  assert.equal(t("删除§状态"), "删除");
  assert.deepEqual(Object.values(LINK_MODE_LABEL), ["替换", "追加"]);
  assert.equal(list(["a", "b"]), "a、b");
  const l = labels({ a: "推送" });
  assert.equal(l.a, "推送");
});

test("i18n: the setting resolves against the system language", () => {
  assert.equal(langOf("zh-CN"), "zh");
  assert.equal(langOf("zh-Hant-TW"), "zh");
  assert.equal(langOf("en-US"), "en");
  assert.equal(langOf("ja"), "en");
  assert.equal(resolveLang("zh", "en-US"), "zh");
  assert.equal(resolveLang("en", "zh-CN"), "en");
  assert.equal(resolveLang("system", "zh-CN"), "zh");
  assert.equal(resolveLang("system", "fr-FR"), "en");
});

test("i18n: every English entry keeps the placeholders of its Chinese", () => {
  const names = (s) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
  const bad = [];
  for (const [zh, e] of Object.entries(en)) {
    if (typeof e !== "string") continue;
    // `{{port}}` is literal text on both sides
    const z = names(zh.replace(/\{\{\w+\}\}/g, "")).filter((n, i, a) => a.indexOf(n) === i);
    const g = names(e.replace(/\{\{\w+\}\}/g, "")).filter((n, i, a) => a.indexOf(n) === i);
    if (z.join() !== g.join()) bad.push(`${zh} → ${e}`);
  }
  assert.deepEqual(bad, []);
});
