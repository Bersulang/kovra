// Behaviour checks of the window with demo data (no backend): the pages are pressed like a user would, and what they show is read.
//   npm run build && npm run check:ui            all blocks
//   npm run check:ui -- ports worktrees          only these
//   SHOT_DIR=<folder>: a picture of every page that failed is written there
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { preview } from "vite";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
if (!existsSync(join(root, "dist", "index.html"))) {
  console.error("dist/ missing: run `npm run build` first");
  process.exit(1);
}
const server = await preview({ root, logLevel: "error", preview: { port: Number(process.env.UI_PORT ?? 4397), open: false, strictPort: false } });
const base = server.resolvedUrls.local[0].replace(/\/$/, "");
const browser = await chromium.launch({ channel: process.env.UI_BROWSER ?? "msedge" });

let failed = 0;
const blocks = {};
/** `fn` gets `open` (a page of its own) and `ok` (a check with its name). */
const block = (name, fn) => (blocks[name] = fn);

async function run(name, fn) {
  const lines = [];
  const pages = [];
  let bad = 0;
  const ok = (c, what) => {
    if (!c) bad++;
    lines.push(`${c ? "PASS" : "FAIL"} ${what}`);
  };
  const open = async (query = "", { width = 1200, height = 760, lang = "zh-CN", dark = false } = {}) => {
    const ctx = await browser.newContext({ viewport: { width, height }, locale: lang, colorScheme: dark ? "dark" : "light", reducedMotion: "reduce" });
    const page = await ctx.newPage();
    page.setDefaultTimeout(9000);
    page.on("pageerror", (e) => ok(false, `script error: ${String(e).slice(0, 300)}`));
    await page.goto(`${base}/?platform=windows&${query}`);
    pages.push(page);
    return page;
  };
  try {
    await fn({ open, ok });
  } catch (e) {
    ok(false, `stopped: ${String(e).split("\n").slice(0, 4).join(" ").slice(0, 500)}`);
  }
  if (bad && process.env.SHOT_DIR) for (const [i, p] of pages.entries()) await p.screenshot({ path: join(process.env.SHOT_DIR, `${name}-${i}.png`) }).catch(() => {});
  await Promise.all(pages.map((p) => p.context().close().catch(() => {})));
  failed += bad;
  console.log(`\n${name}\n${lines.map((l) => `  ${l}`).join("\n")}`);
}

const title = (p) => p.getByTestId("page-title").innerText();
const project = (p, id = "demo") => p.locator(`[data-testid=side-project][data-project=${id}]`);
/** the main directory of the demo project */
const main = async (p) => {
  await project(p).waitFor();
  const copy = project(p).getByTestId("side-copy");
  // (the folder may be open from before)
  if ((await project(p).locator(".folder .item").getAttribute("aria-expanded")) === "true") await copy.click();
  else await project(p).locator(".item").first().click();
  await p.getByTestId("service").first().waitFor();
};
const trees = async (p, id) => {
  if (!(await project(p, id).getByTestId("side-trees").isVisible())) await project(p, id).locator(".item").first().click();
  await project(p, id).getByTestId("side-trees").click();
  await p.getByTestId("tree").first().waitFor();
};
const row = (p, name) => p.getByTestId("service").filter({ has: p.locator(`h3 b:text-is("${name}")`) });
const tree = (p, env) => p.locator(`section[data-env="${env}"]`);
/** a service's settings, by the address of the demo */
const settings = async (open, env, svc, more = "", o) => {
  const p = await open(`env=${env}&svc=${svc}&tab=settings&${more}`, o);
  await p.getByTestId("settings-env").waitFor();
  return p;
};
const port = (p) => p.locator("#set-port");
const address = (p) => p.getByTestId("address").innerText();

block("overview", async ({ open, ok }) => {
  const p = await open();
  await main(p);
  ok((await title(p)) === "主目录", "a project opens at its main directory");
  const names = () => p.locator(".row[data-name] h3 b").allInnerTexts();
  const tall = () => p.locator(".row[data-name]").evaluateAll((l) => l.map((e) => e.dataset.tall != null));
  const up = await tall();
  ok(up.lastIndexOf(true) < up.indexOf(false), "what runs stands above what rests");
  const [first, second] = await names();
  await row(p, first).focus();
  await p.keyboard.press("Alt+ArrowDown");
  await p.waitForTimeout(600);
  ok((await names()).slice(0, 2).join() === [second, first].join(), "Alt+Down moves a row");
  await p.reload();
  await main(p);
  ok((await names())[0] === second, "the order is kept");
  await p.getByTestId("page-more").click();
  await p.locator("[data-menu-id=places]").click();
  await p.waitForTimeout(500);
  ok((await names())[0] === first, "and can be put back");
  await row(p, "web").getByTestId("start").click();
  await row(p, "web").getByTestId("stop").waitFor();
  ok(true, "a service starts from its row");
  await row(p, "web").locator("h3").click();
  await p.getByTestId("service-page").waitFor();
  ok((await title(p)) === "web", "a press on the row opens its output");
  await p.keyboard.press("Escape");
  await p.waitForTimeout(400);
  ok((await title(p)) === "主目录", "Esc goes back");
});

block("worktrees", async ({ open, ok }) => {
  const p = await open();
  await main(p);
  ok((await project(p).locator(".copy").count()) === 2, "a project has two entries: the main directory and the worktrees");
  await trees(p);
  ok((await p.getByTestId("tree").count()) === 4, "every worktree is listed");
  ok((await tree(p, "682-login").getByTestId("service").count()) === 1, "with its own services only");
  await tree(p, "682-login").locator("h3").click();
  await p.getByTestId("tree-title").waitFor();
  ok((await p.getByTestId("tree-title").innerText()) === "682-login", "a service of a worktree says which one it is in");
  await p.keyboard.press("Escape");
  await p.getByTestId("tree").first().waitFor();
  ok((await title(p)) === "工作树", "Esc goes back to the list");
  const refund = tree(p, "684-refund");
  await refund.hover();
  await refund.getByTestId("tree-start").click();
  await refund.getByTestId("stop").nth(1).waitFor();
  ok(true, "all of a worktree starts at once");
  await tree(p, "686-search").hover();
  await tree(p, "686-search").getByTestId("tree-more").click();
  await p.locator("[data-menu-id=hide]").click();
  await p.waitForTimeout(600);
  ok((await p.getByTestId("tree").count()) === 3, "one can be hidden");

  const q = await open();
  await trees(q);
  const auth = row(q, "auth");
  await auth.getByTestId("start").click();
  const ask = q.getByRole("dialog");
  ok(/先停掉主目录的 auth/.test(await ask.innerText()), "a port in the code: the copy that has it is asked for");
  await ask.getByRole("button", { name: "取消" }).click();
  await auth.getByTestId("start").waitFor();
  await auth.getByTestId("start").click();
  await ask.getByRole("button", { name: "停掉并启动" }).click();
  await auth.getByTestId("stop").waitFor();
  await project(q).getByTestId("side-copy").click();
  await row(q, "auth").getByTestId("start").waitFor();
  ok(true, "and makes room");
});

block("settings", async ({ open, ok }) => {
  const p = await settings(open, "main", "web/web");
  const sheet = p.getByTestId("settings-sheet");
  const field = (i) => p.getByTestId("settings-env").locator("input").nth(i);
  await p.waitForTimeout(500);
  await p.locator("#set-way").click();
  const ways = await p.getByRole("option").allInnerTexts();
  ok(ways.length > 2 && ways.at(-1).startsWith("自己写命令"), `the commands that are there, and one of one's own: ${ways.join(" | ")}`);
  await p.getByRole("option").last().click();
  const cmd = p.locator("#set-cmd");
  await cmd.waitFor();
  await p.waitForFunction(() => document.activeElement?.id === "set-cmd");
  ok((await cmd.inputValue()).includes("{{port}}"), "one's own begins as the one that was used");
  await field(0).focus();
  await p.waitForTimeout(400);
  ok((await cmd.count()) === 0, "nothing changed in it: the chosen one again");
  await field(0).fill("DEBUG");
  await p.keyboard.press("Enter");
  await p.keyboard.type("1");
  await p.keyboard.press("Enter");
  await p.waitForTimeout(400);
  ok((await p.getByTestId("settings-env").locator("input").count()) === 4, "a variable is written into the empty line, a new one follows");
  await field(2).fill("1x");
  await port(p).focus();
  await p.waitForTimeout(200);
  ok(/只能包含/.test(await sheet.innerText()), "a wrong name is said");
  await field(2).fill("");
  await port(p).focus();
  await p.keyboard.press("Escape");
  await sheet.waitFor({ state: "detached" });
  await p.getByTestId("service-more").click();
  await p.locator("[data-menu-id=service-settings]").click();
  await p.getByTestId("settings-env").waitFor();
  ok((await field(0).inputValue()) === "DEBUG", "it was saved without a button");
  await p.keyboard.press("Escape");
  await sheet.waitFor({ state: "detached" });
  await p.getByTestId("service-more").click();
  await p.locator("[data-menu-id=remove-service]").click();
  await p.getByTestId("remove-service-dialog").waitFor();
  ok(true, "removing asks first");
});

block("ports", async ({ open, ok }) => {
  const put = async (p, v) => {
    await port(p).fill(String(v));
    await p.keyboard.press("Enter");
    await p.waitForTimeout(500);
  };
  const p = await settings(open, "main", "image-api/api");
  ok((await port(p).inputValue()) === "8001" && /8001/.test(await address(p)), "the field and the address say the same");
  await put(p, 8009);
  ok(/8001/.test(await address(p)), "changed while it runs: it still answers on the old one");
  await p.getByTestId("settings-restart").click();
  await p.waitForTimeout(3500);
  ok((await port(p).inputValue()) === "8009" && /8009/.test(await address(p)), "restarted: both are new");
  await put(p, 3000);
  ok(/使用/.test(await p.getByTestId("port-note").innerText()), "a port of another service is refused");

  const q = await settings(open, "main", "image-api/api", "elsewhere=1");
  await q.waitForTimeout(5500);
  ok((await port(q).inputValue()) === "24101" && /24101/.test(await address(q)), "a program with a port of its own: that one is shown");
  await put(q, 8009);
  await q.getByTestId("settings-restart").click();
  await q.waitForTimeout(8500);
  ok((await port(q).inputValue()) === "24101", "and again after another one was asked for");

  const r = await settings(open, "682-login", "web/web");
  await put(r, 3055);
  await r.getByTestId("settings-restart").click();
  await r.waitForTimeout(3500);
  ok(/3055/.test(await address(r)), "a worktree has a port of its own");
});

block("project", async ({ open, ok }) => {
  const p = await open();
  const menu = async (id) => {
    await project(p).locator(".folder").hover();
    await project(p).locator(".more button").click();
    await p.locator(`[data-menu-id=${id}]`).click();
  };
  await menu("project-settings");
  const files = p.getByTestId("copy-files");
  const file = (n) => files.locator(`[data-file="${n}"] input`);
  await file(".env").waitFor();
  ok(await file(".env").isChecked(), "local configuration comes along into new worktrees");
  await files.locator('[data-file=".env"]').click();
  await p.locator("#more-files").fill("dev.json");
  await p.keyboard.press("Enter");
  await file("dev.json").waitFor();
  await p.locator("#proj-name").fill("Notes");
  await p.keyboard.press("Enter");
  ok(/同名/.test(await p.getByRole("dialog").innerText()), "a name that is taken is refused");
  await p.locator("#proj-name").fill("Shop");
  await p.keyboard.press("Escape");
  await p.getByRole("dialog").waitFor({ state: "detached" });
  await p.waitForTimeout(500);
  ok(/Shop/.test(await project(p).innerText()), "the name is saved on closing");
  await menu("project-settings");
  await file("dev.json").waitFor();
  ok(!(await file(".env").isChecked()), "and so are the files");
  await p.keyboard.press("Escape");
  await p.getByRole("dialog").waitFor({ state: "detached" });
  await menu("remove-project");
  await p.getByRole("button", { name: "移除", exact: true }).click();
  await project(p).waitFor({ state: "detached" });
  ok(true, "a project is removed after a question");
});

block("changes", async ({ open, ok }) => {
  const p = await open("open=git&env=main");
  await p.getByTestId("place-check").first().waitFor();
  const place = p.locator(".hk[data-parts]").first();
  const mark = place.getByTestId("place-check");
  ok((await mark.getAttribute("aria-checked")) === "true", "every change goes into the commit");
  await place.locator("i").first().click();
  ok((await mark.getAttribute("aria-checked")) === "false" && /这次不提交/.test(await place.innerText()), "a press on the line numbers leaves one out");
  ok((await p.locator("[data-testid=changes-left] input[data-state=some]").count()) > 0, "its file says that a part is left out");
  await place.getByText("加回来").click();
  ok((await mark.getAttribute("aria-checked")) === "true", "and it can be put back");
});

block("updates", async ({ open, ok }) => {
  const p = await open("update=available&updatedelay=300");
  const item = p.getByTestId("side-update");
  await item.waitFor();
  ok((await item.getAttribute("data-phase")) === "ready", "a new version is downloaded by itself");
  await item.click();
  const ask = p.getByRole("alertdialog").or(p.getByRole("dialog")).first();
  ok(/会被停止/.test(await ask.innerText()), "restarting asks while services run");
  await ask.getByRole("button", { name: "取消" }).click();
  const q = await open("update=error&updatedelay=300");
  await q.waitForTimeout(1500);
  ok((await q.getByTestId("side-update").count()) === 0, "a check that fails is quiet");
});

block("looks", async ({ open, ok }) => {
  for (const [name, o] of Object.entries({ "dark, English": { dark: true, lang: "en-US" }, narrow: { width: 900 }, low: { height: 480 } })) {
    const p = await open(name.startsWith("dark") ? "lang=en&theme=dark" : "", o);
    const wide = () => p.evaluate(() => document.documentElement.scrollWidth > innerWidth || [...document.querySelectorAll(".body")].some((e) => e.scrollWidth > e.clientWidth + 1));
    await main(p);
    const a = await wide();
    await trees(p);
    ok(!a && !(await wide()), `${name}: nothing sticks out`);
    if (o.lang) ok(!/[\u4e00-\u9fff]/.test(await p.getByTestId("shell").innerText()), `${name}: no Chinese is left`);
  }
});

const only = process.argv.slice(2);
const list = Object.entries(blocks).filter(([n]) => !only.length || only.includes(n));
const next = async () => {
  for (let b = list.shift(); b; b = list.shift()) await run(...b);
};
await Promise.all([next(), next(), next(), next()]);
console.log(failed ? `\n${failed} failed` : "\nall passed");
await browser.close();
await server.close();
process.exit(failed ? 1 : 0);
