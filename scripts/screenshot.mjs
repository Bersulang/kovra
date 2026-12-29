// The pictures of the README (and of a pull request): the window with demo data, in Chinese and in English.
//   npm run build && npm run screenshot [-- name ...]
//   SHOT_DIR=<folder>: write them there instead of docs/screenshots
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { preview } from "vite";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = process.env.SHOT_DIR || join(root, "docs", "screenshots");
mkdirSync(outDir, { recursive: true });
if (!existsSync(join(root, "dist", "index.html"))) {
  console.error("dist/ missing: run `npm run build` first");
  process.exit(1);
}

const main = async (page) => {
  await page.locator("[data-project=demo] .item").first().click();
  await page.getByTestId("service").first().waitFor();
};
/** the pointer away from everything, and the last toast gone */
const rest = async (page, ms = 1200) => {
  await page.mouse.move(100, 620);
  await page.waitForTimeout(ms);
};

const SHOTS = [
  { name: "overview", run: async (page) => (await main(page), await rest(page)) },
  { name: "overview-dark", query: "theme=dark", dark: true, run: async (page) => (await main(page), await rest(page)) },
  { name: "worktrees", run: async (page) => (await main(page), await page.getByTestId("side-trees").first().click(), await rest(page, 2000)) },
  { name: "output", query: "env=pay-page&svc=image-api/api", run: async (page) => (await page.getByRole("button", { name: /^(输出|Output)$/ }).click(), await rest(page, 1500)) },
  { name: "settings", query: "env=main&svc=image-api/api&tab=settings", run: async (page) => (await page.getByTestId("settings-env").waitFor(), await rest(page)) },
  { name: "changes", query: "open=git&env=pay-page&ggrepo=web", run: async (page) => (await page.getByTestId("place-check").first().waitFor(), await rest(page)) },
];

const only = process.argv.slice(2);
const server = await preview({ root, logLevel: "error", preview: { port: 4399, strictPort: false, open: false } });
const base = server.resolvedUrls.local[0].replace(/\/$/, "");
const browser = await chromium.launch({ channel: "msedge" });
const failed = [];
const jobs = SHOTS.filter((s) => !only.length || only.includes(s.name)).flatMap((s) => [
  { ...s, file: s.name, lang: "zh" },
  { ...s, file: `${s.name}-en`, lang: "en" },
]);
await Promise.all(
  jobs.map(async (s) => {
    const ctx = await browser.newContext({ viewport: { width: 1200, height: 760 }, deviceScaleFactor: 2, locale: s.lang === "en" ? "en-US" : "zh-CN", colorScheme: s.dark ? "dark" : "light" });
    const page = await ctx.newPage();
    page.setDefaultTimeout(9000);
    page.on("pageerror", (e) => failed.push(`${s.file}: ${e.message}`));
    try {
      await page.goto(`${base}/?platform=windows&scene=tour&lang=${s.lang}&${s.query ?? ""}`);
      await page.locator("[data-project=demo]").waitFor();
      await s.run(page);
      await page.screenshot({ path: join(outDir, `${s.file}.png`) });
      console.log("wrote", `${s.file}.png`);
    } catch (e) {
      failed.push(`${s.file}: ${String(e.message).split("\n")[0]}`);
    }
    await ctx.close();
  }),
);
await browser.close();
await server.close();
if (failed.length) console.error(`\nnot taken:\n  ${failed.join("\n  ")}`);
process.exit(failed.length ? 1 : 0);
