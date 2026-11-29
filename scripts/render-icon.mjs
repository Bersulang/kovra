// Renders src/assets/logo.svg to a 1024x1024 PNG (transparent corners) for `npm run tauri icon`.
//   node scripts/render-icon.mjs && npm run tauri icon src/assets/logo-1024.png
// then delete what the bundle does not use: src-tauri/icons/Square*Logo.png, StoreLogo.png, 64x64.png and icon.png.
//
// macOS (on a Mac, with Google Chrome): node scripts/render-icon.mjs --mac
// The Dock wants the artwork on Apple's icon grid: an 824 px rounded square centred on the 1024 px canvas with a soft shadow
// below it. A full-bleed square (what `tauri icon` makes from logo-1024.png) looks a size too big next to every other app.
// This writes src/assets/logo-macos-1024.png and src-tauri/icons/icon.icns (used by the macOS bundle and the Dock of
// `tauri dev`); the Windows icons are left as they are.
import { chromium } from "playwright-core";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const logo = readFileSync(join(root, "src/assets/logo.svg"), "utf8");
const svg = logo.replace(/width="512" height="512"/, 'width="1024" height="1024"');
const mac = process.argv.includes("--mac");
const browser = await chromium.launch({ channel: process.platform === "darwin" ? "chrome" : "msedge" });
try {
  if (mac) {
    await renderMac(browser);
    process.exit(0);
  }
  const page = await (await browser.newContext({ viewport: { width: 1024, height: 1024 } })).newPage();
  await page.setContent(`<body style="margin:0;background:transparent">${svg}</body>`);
  await page.screenshot({ path: join(root, "src/assets/logo-1024.png"), omitBackground: true });
  console.log("wrote src/assets/logo-1024.png");
  // system tray glyphs (single colour, 64px): neutral tone for Windows, black template for macOS
  const mono = readFileSync(join(root, "src/assets/logo-mono.svg"), "utf8").replace(/width="512" height="512"/, `width="64" height="64"`);
  const tp = await (await browser.newContext({ viewport: { width: 64, height: 64 } })).newPage();
  for (const [file, color] of [["tray.png", "#34D399"], ["tray-template.png", "#000000"]]) {
    await tp.setContent(`<body style="margin:0;background:transparent">${mono.replace(/#000/g, color)}</body>`);
    await tp.screenshot({ path: join(root, "src-tauri/icons", file), omitBackground: true });
    console.log("wrote src-tauri/icons/" + file);
  }
} finally {
  await browser.close();
}

/** The macOS app icon: the logo on Apple's grid (824 px body, 100 px margin, a shadow 10 px down), then the .icns from it. */
async function renderMac(browser) {
  const inner = logo.replace(/^\s*<svg[^>]*>/, "").replace(/<\/svg>\s*$/, "");
  const doc = `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">
    <defs><filter id="mac-shadow" x="-20%" y="-20%" width="140%" height="140%">
      <feDropShadow dx="0" dy="10" stdDeviation="12" flood-color="#000" flood-opacity="0.3"/>
    </filter></defs>
    <g filter="url(#mac-shadow)"><svg x="100" y="100" width="824" height="824" viewBox="0 0 512 512">${inner}</svg></g>
  </svg>`;
  const page = await (await browser.newContext({ viewport: { width: 1024, height: 1024 } })).newPage();
  await page.setContent(`<body style="margin:0;background:transparent">${doc}</body>`);
  const png = join(root, "src/assets/logo-macos-1024.png");
  await page.screenshot({ path: png, omitBackground: true });
  console.log("wrote src/assets/logo-macos-1024.png");
  // every size the .icns holds, scaled down by the system's own tools
  const set = join(mkdtempSync(join(tmpdir(), "kovra-icon-")), "icon.iconset");
  execFileSync("mkdir", ["-p", set]);
  for (const size of [16, 32, 128, 256, 512]) {
    for (const [scale, suffix] of [[1, ""], [2, "@2x"]]) {
      execFileSync("sips", ["-z", String(size * scale), String(size * scale), png, "--out", join(set, `icon_${size}x${size}${suffix}.png`)], { stdio: "ignore" });
    }
  }
  execFileSync("iconutil", ["-c", "icns", set, "-o", join(root, "src-tauri/icons/icon.icns")]);
  rmSync(dirname(set), { recursive: true, force: true });
  console.log("wrote src-tauri/icons/icon.icns");
}
