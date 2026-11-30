// The notes of one version for the update feed (latest.json) and the GitHub release: the Chinese lines of
// src/lib/changelog.ts, a line of ---, and the same lines in English from src/lib/i18n/en-changelog.ts. The app shows the
// half in its interface language (notesFor in src/lib/updatecheck.ts); a version without English shows Chinese in both.
//   node scripts/release-notes.mjs [version]     (default: the version in src-tauri/tauri.conf.json)
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

/** The Chinese change texts of version `v`, in order. Throws when the changelog has no such version or it is empty. */
export function changesOf(v, src = readFileSync(join(root, "src/lib/changelog.ts"), "utf8")) {
  const at = src.indexOf(`version: "${v}"`);
  if (at < 0) throw new Error(`src/lib/changelog.ts has no entry for ${v}`);
  const rest = src.slice(at + 1);
  const next = rest.indexOf('version: "');
  const block = next < 0 ? rest : rest.slice(0, next);
  const lines = [...block.matchAll(/text:\s*("(?:[^"\\]|\\.)*")/g)].map((m) => JSON.parse(m[1]));
  if (!lines.length) throw new Error(`the changelog entry for ${v} has no changes`);
  return lines;
}

/** The English of one Chinese text in the dictionary source, or null. */
export function englishOf(zh, dict = readFileSync(join(root, "src/lib/i18n/en-changelog.ts"), "utf8")) {
  const at = dict.indexOf(`${JSON.stringify(zh)}:`);
  if (at < 0) return null;
  const m = /^\s*("(?:[^"\\]|\\.)*")/.exec(dict.slice(at + JSON.stringify(zh).length + 1));
  return m ? JSON.parse(m[1]) : null;
}

/** The feed's notes for version `v`. */
export function releaseNotes(v, src, dict) {
  const zh = changesOf(v, src);
  const en = zh.map((z) => englishOf(z, dict));
  const zhBlock = zh.map((l) => `- ${l}`).join("\n");
  // all or nothing: a half-translated English block would mix languages
  if (en.some((l) => !l)) return zhBlock;
  return `${zhBlock}\n\n---\n\n${en.map((l) => `- ${l}`).join("\n")}`;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const v = process.argv[2] ?? JSON.parse(readFileSync(join(root, "src-tauri/tauri.conf.json"), "utf8")).version;
  try {
    process.stdout.write(releaseNotes(v.replace(/^v/, "")) + "\n");
  } catch (e) {
    console.error(`release-notes: ${e.message}`);
    process.exit(1);
  }
}
