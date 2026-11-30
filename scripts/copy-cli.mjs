// `npm run build:cli` (after `cargo build --release -p kovra-cli`): copy the release `kovra-cli` binary to
// src-tauri/cli-bin/kovra(.exe), the file the Windows installer ships as bin\kovra.exe (tauri.windows.conf.json).
// `tauri build` runs this as beforeBundleCommand. src-tauri/build.rs leaves an EMPTY placeholder there so that plain
// `cargo build` works; this script must replace it, so it fails on a missing or empty source instead of copying it.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tauriDir = path.join(root, "src-tauri");
const targetDir = process.env.CARGO_TARGET_DIR ? path.resolve(root, process.env.CARGO_TARGET_DIR) : path.join(tauriDir, "target");
const ext = process.platform === "win32" ? ".exe" : "";
const src = path.join(targetDir, "release", `kovra-cli${ext}`);
const dest = path.join(tauriDir, "cli-bin", `kovra${ext}`);

const fail = (msg) => {
  console.error(`[copy-cli] ${msg}`);
  process.exit(1);
};

let size;
try {
  size = fs.statSync(src).size;
} catch {
  fail(`${src} does not exist; build it first: cargo build --release -p kovra-cli --manifest-path src-tauri/Cargo.toml`);
}
if (!size) fail(`${src} is empty`);

fs.mkdirSync(path.dirname(dest), { recursive: true });
fs.copyFileSync(src, dest);
if (fs.statSync(dest).size !== size) fail(`copying ${src} to ${dest} gave a different size`);
console.log(`[copy-cli] ${src} -> ${dest} (${size} bytes)`);
