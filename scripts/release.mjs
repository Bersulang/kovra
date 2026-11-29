// Manual fallback for the release workflow (.github/workflows/release.yml does the same in CI):
// builds the signed NSIS installer and writes release/latest.json, the feed the app checks.
//   TAURI_SIGNING_PRIVATE_KEY=... (or TAURI_SIGNING_PRIVATE_KEY_PATH=...) npm run release
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const die = (m) => {
  console.error(`release: ${m}`);
  process.exit(1);
};

if (!process.env.TAURI_SIGNING_PRIVATE_KEY && !process.env.TAURI_SIGNING_PRIVATE_KEY_PATH) die("set TAURI_SIGNING_PRIVATE_KEY (or TAURI_SIGNING_PRIVATE_KEY_PATH) to the updater signing key first");
const conf = JSON.parse(readFileSync(join(root, "src-tauri/tauri.conf.json"), "utf8"));
const pubkey = conf.plugins?.updater?.pubkey;
if (!pubkey || pubkey === "KOVRA_UPDATER_PUBKEY_PLACEHOLDER") die("plugins.updater.pubkey in src-tauri/tauri.conf.json is still the placeholder");
const version = conf.version;

/** The zh lines of this version in src/lib/changelog.ts, as a bullet list. */
function notesFor(v) {
  const src = readFileSync(join(root, "src/lib/changelog.ts"), "utf8");
  const at = src.indexOf(`version: "${v}"`);
  if (at < 0) die(`src/lib/changelog.ts has no entry for ${v}`);
  const rest = src.slice(at + 1);
  const next = rest.indexOf('version: "');
  const block = next < 0 ? rest : rest.slice(0, next);
  const lines = [...block.matchAll(/text:\s*("(?:[^"\\]|\\.)*")/g)].map((m) => `- ${JSON.parse(m[1])}`);
  if (!lines.length) die(`the changelog entry for ${v} has no changes`);
  return lines.join("\n");
}
const notes = notesFor(version);

const run = spawnSync("npx", ["tauri", "build"], { cwd: root, stdio: "inherit", shell: true });
if (run.status !== 0) die("tauri build failed");

const dir = join(root, "src-tauri/target/release/bundle/nsis");
const files = existsSync(dir) ? readdirSync(dir) : [];
const exe = files.find((f) => f.endsWith("-setup.exe") && f.includes(version));
if (!exe) die(`no setup .exe for ${version} in ${dir}`);
if (!files.includes(`${exe}.sig`)) die(`${exe}.sig is missing (is bundle.createUpdaterArtifacts on?)`);

const out = join(root, "release");
mkdirSync(out, { recursive: true });
const asset = exe.replace(/ /g, ".");
const feed = {
  version,
  notes,
  pub_date: new Date().toISOString(),
  platforms: {
    "windows-x86_64": {
      signature: readFileSync(join(dir, `${exe}.sig`), "utf8").trim(),
      url: `https://github.com/Bersulang/kovra/releases/download/v${version}/${asset}`,
    },
  },
};
writeFileSync(join(out, "latest.json"), JSON.stringify(feed, null, 2) + "\n");
copyFileSync(join(dir, exe), join(out, asset));
copyFileSync(join(dir, `${exe}.sig`), join(out, `${asset}.sig`));
console.log(`\nUpload these to the GitHub release v${version}:\n${["latest.json", asset, `${asset}.sig`].map((f) => `  release/${f}`).join("\n")}`);
