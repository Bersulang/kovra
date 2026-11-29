// Renders src/assets/logo.svg to a 1024x1024 PNG (transparent corners) for `npm run tauri icon`.
//   node scripts/render-icon.mjs && npm run tauri icon src/assets/logo-1024.png
// then delete what the bundle does not use: src-tauri/icons/Square*Logo.png, StoreLogo.png, 64x64.png and icon.png.
import { chromium } from "playwright-core";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const svg = readFileSync(join(root, "src/assets/logo.svg"), "utf8").replace(/width="512" height="512"/, 'width="1024" height="1024"');
const browser = await chromium.launch({ channel: "msedge" });
try {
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
