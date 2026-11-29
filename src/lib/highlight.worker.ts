// Tokenizes in a Web Worker: Prism's core and the language packs the text asks for, loaded on demand.
/// <reference lib="webworker" />
import { flatten, splitLines, LANG_DEPS, type PrismTok } from "./highlightcore";

interface PrismApi {
  languages: Record<string, unknown>;
  tokenize: (text: string, grammar: unknown) => (string | PrismTok)[];
}

const g = self as unknown as { Prism?: unknown };
g.Prism = { disableWorkerMessageHandler: true };

let core: Promise<PrismApi> | null = null;
const loaded = new Set<string>();

const PACKS: Record<string, () => Promise<unknown>> = {
  clike: () => import("prismjs/components/prism-clike"),
  javascript: () => import("prismjs/components/prism-javascript"),
  typescript: () => import("prismjs/components/prism-typescript"),
  jsx: () => import("prismjs/components/prism-jsx"),
  tsx: () => import("prismjs/components/prism-tsx"),
  json: () => import("prismjs/components/prism-json"),
  css: () => import("prismjs/components/prism-css"),
  scss: () => import("prismjs/components/prism-scss"),
  less: () => import("prismjs/components/prism-less"),
  markup: () => import("prismjs/components/prism-markup"),
  markdown: () => import("prismjs/components/prism-markdown"),
  python: () => import("prismjs/components/prism-python"),
  java: () => import("prismjs/components/prism-java"),
  kotlin: () => import("prismjs/components/prism-kotlin"),
  go: () => import("prismjs/components/prism-go"),
  rust: () => import("prismjs/components/prism-rust"),
  c: () => import("prismjs/components/prism-c"),
  cpp: () => import("prismjs/components/prism-cpp"),
  csharp: () => import("prismjs/components/prism-csharp"),
  bash: () => import("prismjs/components/prism-bash"),
  powershell: () => import("prismjs/components/prism-powershell"),
  batch: () => import("prismjs/components/prism-batch"),
  yaml: () => import("prismjs/components/prism-yaml"),
  toml: () => import("prismjs/components/prism-toml"),
  ini: () => import("prismjs/components/prism-ini"),
  sql: () => import("prismjs/components/prism-sql"),
  docker: () => import("prismjs/components/prism-docker"),
};

async function prism(lang: string): Promise<PrismApi | null> {
  core ??= import("prismjs/components/prism-core").then(() => (self as unknown as { Prism: PrismApi }).Prism);
  const p = await core;
  for (const dep of LANG_DEPS[lang] ?? []) {
    if (loaded.has(dep)) continue;
    await PACKS[dep]?.();
    loaded.add(dep);
  }
  return p.languages[lang] ? p : null;
}

self.onmessage = async (e: MessageEvent<{ id: number; lang: string; text: string }>) => {
  const { id, lang, text } = e.data;
  try {
    const p = await prism(lang);
    if (!p) return void self.postMessage({ id, lines: null });
    const lines = splitLines(flatten(p.tokenize(text, p.languages[lang])));
    self.postMessage({ id, lines });
  } catch {
    self.postMessage({ id, lines: null });
  }
};
