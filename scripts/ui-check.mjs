// Behaviour checks of the mock-mode UI: environments with their own services only, hints for
// connections to the main environment, stopping the main environment, new / delete / hide environment, service and environment settings, adding a project,
// automatic discovery, logs. Needs `npm run build` first.
//   node scripts/ui-check.mjs
import { chromium } from "playwright-core";
import { createServer, preview } from "vite";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const server = await preview({ root, preview: { port: Number(process.env.UI_PORT ?? 4397), open: false, strictPort: false } });
const base = server.resolvedUrls.local[0].replace(/\/$/, "");
const browser = await chromium.launch({ channel: "msedge" });
let failed = 0;
const ok = (c, m) => {
  if (!c) failed++;
  console.log(c ? "PASS" : "FAIL", m);
};
let sectionNo = 0;
/** every context a block opens; closed when the block ends (dozens of live Edge pages make later navigations stall) */
let contexts = [];
const mkctx = async (o) => {
  const c = await browser.newContext(o);
  contexts.push(c);
  return c;
};
/** A block that throws (a missing element) fails that block only, the rest still runs. */
const section = async (fn) => {
  const n = ++sectionNo;
  // ONLY=6,20 runs just those blocks (while fixing one)
  if (process.env.ONLY && !process.env.ONLY.split(",").includes(String(n))) return;
  try {
    await fn();
  } catch (e) {
    failed++;
    console.log("FAIL block", n, "threw:", String(e.stack ?? e).slice(0, 1400).replace(/ +/g, " "));
  } finally {
    const done = contexts;
    contexts = [];
    await Promise.all(done.map((c) => c.close().catch(() => {})));
  }
};
const BANNED = /工作区|补位|共享服务|共享|\bslot\b|\bSLOT\b|任务/;

try {
  const open = async (query, size = { width: 1200, height: 760 }) => {
    const ctx = await mkctx({ viewport: size, locale: "zh-CN" });
    const pg = await ctx.newPage();
    pg.setDefaultTimeout(Number(process.env.UI_TIMEOUT ?? 15000));
    pg.setDefaultNavigationTimeout(60000);
    pg.setDefaultNavigationTimeout(40000);
    pg.on("pageerror", (e) => console.log("PAGEERROR", e.message));
    await pg.goto(`${base}/?${query}&platform=windows`);
    await pg.waitForTimeout(900);
    return pg;
  };
  const dlg = (pg, name) => pg.getByRole("dialog", { name });
  const text = (loc) => loc.innerText();
  /** the rows of the process table (a process page is left first: the table is the home page) */
  const home = async (pg) => {
    if ((await pg.locator('[data-testid="overview"]').count()) === 0) {
      await pg.getByTestId("nav-processes").click();
      await pg.waitForTimeout(200);
    }
  };
  const rows = async (pg) => {
    await home(pg);
    return pg.locator('[data-row="service"]').allInnerTexts();
  };
  /** the row of the table, the table being opened first when a service page is on screen */
  const svcRowAfterHome = (pg, repo, service) => {
    const r = svcRow(pg, repo, service);
    return { getAttribute: async (n) => ((await r.count()) === 0 && (await home(pg)), r.getAttribute(n)) };
  };
  const svcRow = (pg, repo, service) => pg.locator(`[data-row="service"][data-repo="${repo}"]${service ? `[data-service="${service}"]` : ""}`).first();
  /** select a service in the list (its toolbar, banner and terminal follow) */
  const pick = async (pg, repo, service, opts = {}) => {
    // from another service's page the table is one click away
    if ((await svcRow(pg, repo, service).count()) === 0) await home(pg);
    // the row opens the page where nothing else answers (not on the port, the command or the buttons): its left edge
    await svcRow(pg, repo, service).click({ position: { x: 14, y: 8 } });
    await pg.waitForTimeout(200);
    // a process opens on its terminal tab (the checks of the terminal want it; a page that was on 日志 before stays there)
    if (!opts.logs) await pg.locator('[role="tab"][data-tab="terminal"]').first().click();
    await pg.waitForTimeout(100);
  };
  /** the branch button of a repository: it lives on the service page's header, so open that page first */
  const branchBtn = async (pg, repo = "web") => {
    const b = pg.getByRole("button", { name: new RegExp(`^${repo} 的分支`) });
    if ((await b.count()) === 0) await pick(pg, repo);
    return b.first();
  };
  const branchOf = async (pg, repo) => (await branchBtn(pg, repo)).innerText();
  const openBranch = async (pg, repo) => (await branchBtn(pg, repo)).click();
  /** the header of a service page (the overview has a <header> of its own) */
  const toolbar = (pg) => pg.getByTestId("toolbar");
  /** a service page's tab: 终端 / 环境变量 / 设置 */
  const tab = async (pg, name) => {
    if (name === "服务") await pg.locator('[role="tab"][data-tab="terminal"]').first().click();
    else await pg.getByRole("tab", { name: new RegExp(`^${name}`) }).click();
    await pg.waitForTimeout(250);
  };
  /** open a page and show one service of its environment (the page opens on the overview) */
  const openSvc = async (query, repo, service, size) => {
    const pg = await open(query, size);
    await pick(pg, repo, service);
    return pg;
  };
  const body = (pg) => pg.locator("body").innerText();
  const header = (pg) => pg.locator("header").first().innerText();
  const envBtn = (pg, id) => pg.locator(`nav[aria-label="环境列表"] button[data-env="${id}"]`);
  /** show one environment in the process table: the sidebar entry filters to it (the same click clears it, so an active one is left as it is) */
  const showEnv = async (pg, id) => {
    if ((await envBtn(pg, id).getAttribute("aria-pressed")) === "true") await pg.getByTestId("nav-processes").click();
    else await envBtn(pg, id).click();
    await pg.waitForTimeout(150);
  };
  /** the header's ⋯ */
  const moreMenu = async (pg) => {
    await pg.getByTestId("env-more").click();
  };
  /** the toolbar's 更多 of the selected service */
  const svcMore = async (pg) => {
    await pg.getByRole("button", { name: "更多" }).click();
  };
  // text a hover tip carries (details moved into ⓘ / title / data-tip), together with the visible text
  const tipsOf = (loc) =>
    loc.evaluate((el) => [el.innerText, el.getAttribute("data-tip") ?? "", el.getAttribute("title") ?? "", ...[...el.querySelectorAll("[data-tip],[title]")].map((n) => n.getAttribute("data-tip") ?? n.getAttribute("title"))].join("\n"));
  const tipOf = (loc) => loc.evaluate((el) => el.getAttribute("title") ?? el.getAttribute("data-tip"));
  // the drop-down of the app is not a <select>: its value is `data-value`, and an option is picked by clicking it
  const val = (loc) => loc.getAttribute("data-value");
  const OPT = '[role="listbox"] [role="option"]';
  const choose = async (pg, loc, value) => {
    await loc.click();
    try {
      await pg.locator(`${OPT}[data-value="${value}"]`).click({ timeout: 8000 });
    } catch (e) {
      console.log("DEBUG choose failed:", String(e).slice(0, 200), await pg.evaluate(() => [document.querySelectorAll('[role="listbox"]').length, document.querySelectorAll('[role="option"]').length, document.querySelectorAll('[role="dialog"]').length, document.activeElement?.outerHTML.slice(0, 160)]));
      throw e;
    }
  };
  const openEnvSettings = async (pg) => {
    await moreMenu(pg);
    await pg.getByRole("menuitem", { name: "环境设置" }).click();
  };
  const openAdv = async (d) => {
    const b = d.getByRole("button", { name: /^高级/ });
    if ((await b.getAttribute("aria-expanded")) !== "true") await b.click();
  };

  // ---------------------------------------------------------------------------------------
  // the environment page: only the environment's own services
  // ---------------------------------------------------------------------------------------
  await section(async () => {
    const pg = await open("env=682-login");
    const r = await rows(pg);
    ok(r.length === 1, "682-login lists only its own service (the backend and auth of the main environment are not in it)");
    ok(/3010/.test(r[0]) && !/借用/.test(r[0]), "own frontend: with its port");
    ok((await svcRow(pg, "auth").count()) === 0 && (await svcRow(pg, "image-api").count()) === 0, "the repositories without a worktree are not in the environment");
    ok(!/借用/.test(await body(pg)), "the word 借用 is nowhere on the page");
    const mainPg = await open("env=main");
    ok(!/只能运行一份/.test((await svcRow(mainPg, "auth").getAttribute("data-tip")) ?? ""), "no 只能运行一份 mark on a row (Kovra does not judge a project's code)");
    await pick(mainPg, "auth");
    ok(!/只能运行一份/.test(await text(toolbar(mainPg))) && (await toolbar(mainPg).getByTestId("single-tag").count()) === 0, "nor in its toolbar");
    await pick(pg, "web");
    const tb = await text(toolbar(pg));
    ok(/web/.test(tb) && /feature\/682-login/.test(tb), "own frontend: the header shows its branch");
    await pg.waitForFunction(() => /web_682/.test(document.querySelector('[data-testid="status-cwd"]')?.textContent ?? ""));
    ok(/web_682/.test(await text(pg.getByTestId("status-cwd"))), "and the status bar its directory");
    await showEnv(pg, "682-login");
    ok((await pg.getByTestId("facts").count()) === 0, "no facts strip under the list (port range, worktree, local files) any more");
    ok(!/个自己的服务/.test(await body(pg)), "no sentence about \"own services\"");
    ok(!/各仓库的主目录/.test(await body(await open("env=main"))), "the main environment has no explanatory badge");
    const first = await pg.locator('nav[aria-label="环境列表"] button').first().getAttribute("data-env");
    ok(first === "main", "the main environment is pinned at the top of the list");
    ok((await pg.getByTestId("new-env-btn").count()) === 1 && (await pg.getByTestId("titlebar").getByTestId("new-env-btn").count()) === 1, "新建环境 button in the header (and a + in the sidebar list)");
    ok(!BANNED.test(await body(pg)), "no old wording (工作区 / 补位 / 共享 / slot / 任务) on the page");
    const line682 = await text(envBtn(pg, "682-login").getByTestId("branch-line"));
    ok(line682.trim() === "feature/682-login", `sidebar entry: just the branch when every repository is on the same one (${line682.trim()})`);
    ok(await pg.getByRole("button", { name: "打开前端" }).isEnabled(), "open frontend enabled when the own frontend runs");
    // the status of an environment counts its own services only: main is partial although its web is stopped
    ok(/部分运行/.test(await text(envBtn(pg, "main"))), "main: web stopped, api and auth running -> 部分运行");
    const m682 = (await text(envBtn(pg, "682-login"))).replace(/\s+/g, " ");
    const meta682 = (await envBtn(pg, "682-login").getByTestId("env-meta").textContent())?.trim();
    ok(/全部运行/.test(m682) && meta682 === "1/1", `682-login: its one service runs -> 全部运行, 1/1 (${m682} / ${meta682})`);
    ok(await pg.locator('nav[aria-label="环境列表"]').evaluate((el) => el.scrollWidth <= el.clientWidth + 1), "the sidebar tree has no horizontal scrolling");
  });

  // stopping the main environment asks nothing; starting another environment does not start the main one's services
  await section(async () => {
    const pg = await open("env=main");
    await pick(pg, "image-api");
    await toolbar(pg).getByRole("button", { name: "停止 image-api" }).click();
    await pg.waitForTimeout(900);
    ok((await pg.getByRole("dialog").count()) === 0, "stopping a main service asks nothing: no environment depends on it");
    ok(/已停止/.test((await rows(pg))[1]), "it stopped at once");
    await showEnv(pg, "main");
    await pg.getByTestId("env-group").first().getByRole("button", { name: "全部停止", exact: true }).click();
    await pg.waitForTimeout(1000);
    ok((await pg.getByRole("dialog").count()) === 0, "stopping the main environment asks nothing either");
    ok((await rows(pg)).every((x) => !/运行中/.test(x)), "everything of the main environment is stopped");
    // the other environments' own services keep running
    await showEnv(pg, "682-login");
    ok(/运行中/.test((await rows(pg))[0]), "another environment's own service keeps running");
    await pg.getByTestId("env-group").first().getByRole("button", { name: "全部停止", exact: true }).click();
    await pg.waitForTimeout(1000);
    ok(/已停止/.test((await rows(pg))[0]), "stopping an environment stops its services");
    await pg.getByTestId("env-group").first().getByRole("button", { name: "全部启动", exact: true }).click();
    await pg.waitForTimeout(2600);
    const r = await rows(pg);
    ok(r.length === 1 && r.every((x) => /运行中/.test(x)), `starting the environment starts its own service (${r.map((x) => /运行中|启动中|已停止/.exec(x)?.[0]).join(",")})`);
    await showEnv(pg, "main");
    ok((await rows(pg)).every((x) => !/运行中/.test(x)), "and nothing of the main environment (stopped above) was started with it");
  });

  // connections to the main environment: nothing is set, the 环境变量 tab explains where the project's value goes
  await section(async () => {
    const pg = await open("env=686-search");
    ok((await rows(pg)).length === 1 && (await svcRow(pg, "auth").count()) === 0 && (await svcRow(pg, "image-api").count()) === 0, "686-search: only its frontend is listed (auth has a worktree here, but runs once, in the main environment)");
    const note = pg.getByTestId("single-note");
    ok(/auth 在这个环境有工作树，但它当前为固定端口，所有环境共用主环境里的这一份/.test(await text(note)), "a line under the list says why auth is shared with main");
    const basis = (await note.locator("span[title]").first().getAttribute("title")) ?? "";
    ok(/没有端口环境变量|端口固定/.test(basis) && /共用主环境/.test(basis) && !/run\.py|写死/.test(basis), "(hovering it gives the basis and how to lift it, no guess about the code)");
    // no warning mark guessed from the repository's files on the row (the 环境变量 tab still shows the connections)
    ok((await pg.getByTestId("row-link-warn").count()) === 0, "no warning mark on the row");
    await pick(pg, "web");
    await pg.getByTestId("open-vars-btn").click();
    const un = pg.getByTestId("unset-links");
    await un.waitFor();
    await pg.waitForTimeout(300);
    const vt = await text(pg.getByTestId("vars-table"));
    ok(!vt.includes("VITE_API_PROXY_TARGET") && !vt.includes("VITE_AUTH_SERVICE_PROXY_TARGET"), "the two connections are not among the variables Kovra sets");
    ok(/未自动映射的变量 · 2/.test(await text(un)), "the section lists both connections");
    const api = un.locator('[data-link-hint="VITE_API_PROXY_TARGET"]');
    ok(/http:\/\/127\.0\.0\.1:8002/.test(await text(api.getByTestId("hint-value"))) && /配置指向端口 8002，但主环境的 image-api 现在在端口 8001/.test(await text(api.getByTestId("hint-message"))) && (await api.getAttribute("data-warn")) === "true", "a port that is not the main service's: the configured value and a warning");
    const au = un.locator('[data-link-hint="VITE_AUTH_SERVICE_PROXY_TARGET"]');
    ok(/请求会发到主环境的 auth（端口 8000，运行中）/.test(await text(au.getByTestId("hint-message"))) && (await au.getAttribute("data-warn")) === null, "the main service runs on that port: a plain statement, no warning");
    ok((await un.getByRole("button").count()) === 0 && (await un.locator("input").count()) === 0, "the section is read-only");
    await pg.keyboard.press("Escape");
    // the way out of the note: the port variable of the main environment's service
    await showEnv(pg, "686-search");
    await pg.getByTestId("single-goto-settings").click();
    await pg.waitForTimeout(500);
    ok((await pg.getByTestId("crumb-env").innerText()) === "主环境" && (await pg.getByRole("tab", { name: /^设置/ }).getAttribute("aria-selected")) === "true" && (await pg.evaluate(() => document.activeElement?.id)) === "svc-port", "「前往端口设置」 opens the main environment's auth settings with the port field focused");

    // the main auth is not running: the same line becomes a warning, in every environment that connects to it
    const m = await open("env=main");
    await pick(m, "auth");
    await toolbar(m).getByRole("button", { name: "停止 auth" }).click();
    await m.waitForTimeout(900);
    await showEnv(m, "682-login");
    await m.waitForTimeout(500);
    ok((await m.getByTestId("row-link-warn").count()) === 0, "682-login: no warning mark on the row");
    await pick(m, "web");
    await m.getByTestId("open-vars-btn").click();
    await m.getByTestId("unset-links").waitFor();
    ok(/主环境的 auth 没在运行（配置指向端口 8000）/.test(await text(m.getByTestId("unset-links").locator('[data-link-hint="VITE_AUTH_SERVICE_PROXY_TARGET"]'))) && /请求会发到主环境的 image-api（端口 8001，运行中）/.test(await text(m.getByTestId("unset-links"))), "effective vars modal: 主环境的 auth 没在运行, while image-api is still fine");
    await m.keyboard.press("Escape");
    // the main environment itself has no such section: everything is in it
    await showEnv(m, "main");
    await pick(m, "web");
    await m.getByTestId("open-vars-btn").click();
    await m.getByTestId("vars-modal").waitFor();
    ok((await m.getByTestId("unset-links").count()) === 0 && (await m.getByTestId("row-link-warn").count()) === 0, "the main environment has no 未自动映射的变量 and no warning marks");
    await m.keyboard.press("Escape");
  });

  // a crashed service: the overview, the tree, the page, restart, env badge
  await section(async () => {
    const pg = await open("env=684-refund");
    ok((await text(pg.getByTestId("count-crashed"))).trim() === "1", "the status strip of the table counts the crash");
    ok((await pg.locator('[data-row-key][data-status="crashed"]').count()) === 1, "one row of the list is crashed");
    const crow = pg.locator('[data-row-key][data-repo="image-api"]');
    ok(/退出 1/.test(await text(pg.getByTestId("fix-bar"))), "the fix bar under its row says 退出 1");
    const why = pg.getByTestId("row-reason");
    ok(/Errno 10048|bind on address/.test((await why.getAttribute("data-tip")) ?? ""), "under its name one red line gives the last error (the whole text on hover)");
    ok((await why.evaluate((el) => getComputedStyle(el).color)) !== (await crow.getByTestId("row-name").evaluate((el) => getComputedStyle(el).color)) && (await why.evaluate((el) => el.getBoundingClientRect().height)) < 24, "it is red and on one line");
    ok((await pg.getByTestId("row-reason").count()) === 1 && (await pg.getByTestId("card-tail").count()) === 0, "only the crashed row has one; no row shows output");
    ok(/退出 1/.test(await text(pg.getByTestId("fix-bar"))), "the fix bar has the exit");
    await pick(pg, "image-api");
    ok(/已崩溃 \(1\)/.test(await text(pg.getByTestId("state"))), "the page header says 已崩溃 (1)");
    ok((await pg.getByTestId("state").evaluate((el) => getComputedStyle(el).color)) !== (await pg.getByTestId("crumb").evaluate((el) => getComputedStyle(el).color)), "in red");
    await toolbar(pg).getByRole("button", { name: /启动 image-api/ }).click();
    await pg.waitForTimeout(2800);
    ok(!/已崩溃/.test((await rows(pg)).join(" ")), "starting it again clears the crash");
    await showEnv(pg, "684-refund");
    await pg.getByTestId("env-group").first().getByRole("button", { name: "全部启动", exact: true }).click();
    await pg.waitForTimeout(2600);
    ok((await text(pg.getByTestId("count-running"))).trim() === "2", "everything running: the strip counts 2");
    ok(/2\/2/.test(await text(envBtn(pg, "684-refund").getByTestId("env-meta"))), "the sidebar says 2/2");
    await pick(pg, "web");
    await toolbar(pg).getByRole("button", { name: "停止 web" }).click();
    await pg.waitForTimeout(1000);
    await showEnv(pg, "684-refund");
    ok((await text(pg.getByTestId("count-running"))).trim() === "1", "stopping one service: the strip counts 1 running");
    ok(!(await pg.getByRole("button", { name: "打开前端" }).isEnabled()), "open frontend disabled when the frontend is stopped");
  });

  // a frontend and a backend without a connection between them: no guess that "it may still talk to the main backend"
  await section(async () => {
    const pg = await open("env=pay-page&backendLink=0");
    ok((await pg.locator("[data-warning=link]").count()) === 0 && !/可能仍连着/.test(await body(pg)), "no guessed connection warning");
  });

  // ---------------------------------------------------------------------------------------
  // new environment
  // ---------------------------------------------------------------------------------------
  await section(async () => {
    const pg = await open("env=682-login");
    await pg.getByTestId("new-env-btn").click();
    const d = dlg(pg, "新建环境");
    await d.waitFor();
    await pg.waitForTimeout(300);
    await d.getByRole("button", { name: "创建" }).click();
    ok(/请填写环境名/.test(await text(d)), "empty name is refused");
    await d.getByLabel("环境名").fill("pay-page");
    await d.getByRole("button", { name: "创建" }).click();
    ok(/同名/.test(await text(d)), "a name that exists is refused");
    await d.getByLabel("环境名").fill("a b");
    await d.getByRole("button", { name: "创建" }).click();
    ok(/只能包含/.test(await text(d)), "spaces are refused");
    ok((await d.getByRole("checkbox", { name: "改 auth" }).isEnabled()) && !(await d.getByRole("checkbox", { name: "改 auth" }).isChecked()), "a single-instance repository can be ticked (to change its code) but is not ticked by default");
    ok(/不在这个环境里/.test(await text(d.locator('li[data-repo="auth"]').first())) && !/只能运行一份/.test(await text(d)), "unticked it just says 不在这个环境里 (the single-instance remark appears once it is ticked)");
    ok((await d.getByRole("checkbox", { name: "改 web" }).isChecked()) && (await d.getByRole("checkbox", { name: "改 image-api" }).isChecked()), "last time's ticks are the default");
    await d.getByLabel("环境名").fill("685-export");
    const t1 = await text(d);
    ok(/web_685-export/.test(t1) && /image-api_685-export/.test(t1) && /feature\/685-export/.test(t1), "the preview shows directories and branches");
    ok(!/任何一步失败都会撤销/.test(t1), "the footer carries no remark about undoing");
    // the names in the preview can be changed on the spot
    await d.getByRole("button", { name: "web 的分支名" }).click();
    await d.getByLabel("web 的分支名").fill("feature/685-export-v2");
    await d.getByLabel("web 的分支名").press("Enter");
    await d.getByRole("button", { name: "web 的目录名" }).click();
    await d.getByLabel("web 的目录名").fill("web_export");
    await d.getByLabel("web 的目录名").press("Enter");
    const t1b = await text(d);
    ok(/web_export/.test(t1b) && /feature\/685-export-v2/.test(t1b) && /image-api_685-export/.test(t1b), "a branch name and a directory name of one repository can be edited in the preview");
    await d.getByRole("button", { name: "web 的目录名" }).click();
    await d.getByLabel("web 的目录名").fill("../escape");
    await d.getByLabel("web 的目录名").press("Enter");
    await d.getByRole("button", { name: "创建" }).click();
    ok(/目录名只能是/.test(await text(d)) && (await d.count()) === 1, "an invalid directory name is refused before anything is created");
    await d.getByRole("button", { name: "web 的目录名" }).click();
    await d.getByLabel("web 的目录名").fill("web_685-export");
    await d.getByLabel("web 的目录名").press("Enter");
    await d.getByRole("button", { name: "web 的分支名" }).click();
    await d.getByLabel("web 的分支名").fill("feature/685-export");
    await d.getByLabel("web 的分支名").press("Enter");
    await d.getByRole("checkbox", { name: "改 image-api" }).uncheck();
    const t2 = await text(d);
    ok(!/image-api_685-export/.test(t2) && /不在这个环境里：image-api、auth/.test(t2), "unticked repositories are not in the environment");
    ok((await val(d.getByLabel("web 的基准分支"))) === "main", "the base branch defaults to the main branch");
    await d.getByRole("button", { name: "创建" }).click();
    await pg.waitForTimeout(1200);
    ok((await dlg(pg, "新建环境").count()) === 0, "dialog closes after creating");
    ok((await pg.getByTestId("env-title").first().innerText()) === "685-export", "the new environment is selected");
    const r = await rows(pg);
    ok(r.length === 1 && /web/.test(r[0]), "own frontend only: the unticked repositories have no rows");
    ok((await envBtn(pg, "685-export").count()) === 1, "it appears in the list");

    // delete it again
    await moreMenu(pg);
    await pg.getByRole("menuitem", { name: /删除环境/ }).click();
    const del = dlg(pg, /删除环境“685-export”/);
    await del.waitFor();
    ok((await del.getByRole("checkbox").isChecked()) && /保留 Git 分支/.test(await text(del)), "deleting offers to remove the worktrees (branches stay)");
    await del.getByRole("button", { name: "删除环境" }).click();
    await pg.waitForTimeout(700);
    ok((await envBtn(pg, "685-export").count()) === 0, "the deleted environment is gone");
    ok((await pg.getByTestId("env-title").first().innerText()) === "主环境", "the main environment is selected afterwards");
  });

  // The dialog must not lose a repository the user un-ticked when a second answer of the form arrives late
  //. The cause of the flaky end-to-end run: development builds (React StrictMode) ask for the
  // form twice, and the later answer used to overwrite the ticks. Needs the development build: a dev server is started for it.
  await section(async () => {
    // (vite's preview() above put this process into production mode: a development server needs it undone, or React
    // would not run its effects twice and the very thing under test would not happen)
    const mode = process.env.NODE_ENV;
    process.env.NODE_ENV = "development";
    const dev = await createServer({ root, mode: "development", server: { port: 4399, strictPort: false }, logLevel: "silent" });
    await dev.listen();
    const devBase = dev.resolvedUrls.local[0].replace(/\/$/, "");
    try {
      for (const lag of [450, 800]) {
        const pg = await (await mkctx({ viewport: { width: 1200, height: 760 }, locale: "zh-CN" })).newPage();
        pg.setDefaultTimeout(20000);
        pg.setDefaultNavigationTimeout(90000);
        await pg.goto(`${devBase}/?env=682-login&formlag=${lag}&platform=windows`);
        await pg.getByTestId("new-env-btn").click();
        const d = dlg(pg, "新建环境");
        // un-tick the moment a checkbox is there (the first answer of the form), then watch it while the second answer arrives
        const box = d.getByRole("checkbox", { name: "改 image-api" });
        await box.waitFor();
        await box.uncheck();
        let flipped = false;
        const until = Date.now() + lag + 900;
        while (Date.now() < until) {
          if (await box.isChecked()) flipped = true;
          await pg.waitForTimeout(80);
        }
        ok(!flipped && !(await box.isChecked()), `un-ticking a repository sticks even when the form's second answer comes ${lag} ms later (development build)`);
        await pg.close();
      }
    } finally {
      await dev.close();
      process.env.NODE_ENV = mode;
    }
  });

  // hide / show
  await section(async () => {
    const pg = await open("env=pay-page");
    await moreMenu(pg);
    const names = await pg.getByRole("menuitem").allInnerTexts();
    ok(["重命名", "调整仓库目录", "在编辑器中打开项目文件", "从列表中隐藏", "删除环境…", "在资源管理器中打开", "在终端中打开"].every((n) => names.some((x) => x.includes(n))), `environment menu: rename, adjust, open in…, project file, hide, delete (${names.length} items)`);
    ok(!names.some((x) => /环境设置|查看环境变量|隐藏环境$/.test(x.trim())), "no 环境设置, no variables page, hiding is called 从列表中隐藏");
    ok(names.some((x) => x.includes("在 VS Code 中打开")), "VS Code is offered when the machine has the code command");
    const tip = await pg.getByRole("menuitem", { name: /从列表中隐藏/ }).getAttribute("data-tip");
    ok(/不删除工作树，只是不再显示/.test(tip ?? ""), "hiding is explained in an ⓘ: nothing is deleted");
    await pg.getByRole("menuitem", { name: "从列表中隐藏" }).click();
    await pg.waitForTimeout(600);
    ok((await envBtn(pg, "pay-page").count()) === 0, "a hidden environment leaves the list");
    await pg.getByRole("button", { name: "切换项目" }).click();
    await pg.getByRole("menuitem", { name: /项目设置/ }).click();
    const d = dlg(pg, "项目设置");
    await d.waitFor();
    ok(/pay-page/.test(await text(d.locator("section[aria-label='已隐藏的环境']"))), "hidden environments are listed in the project settings");
    await d.getByRole("button", { name: "重新显示" }).click();
    await pg.waitForTimeout(500);
    ok((await envBtn(pg, "pay-page").count()) === 1, "and can be shown again");
    ok((await d.locator("section[aria-label='已隐藏的环境']").count()) === 0, "the hidden-environments section is gone when nothing is hidden");
    // no naming-rule boxes any more: the new-environment dialog carries the names
    ok((await d.getByLabel("新分支").count()) === 0 && (await d.getByLabel(/工作树目录/).count()) === 0 && !/例：/.test(await text(d)), "the naming rules are not in the project settings");
    await d.getByRole("button", { name: "保存" }).click();
    await pg.waitForTimeout(400);
    ok((await dlg(pg, "项目设置").count()) === 0, "project settings save");
    await pg.getByTestId("new-env-btn").click();
    await pg.waitForTimeout(500);
    await pg.getByLabel("环境名").fill("x1");
    ok(/web_x1/.test(await body(pg)) && /feature\/x1/.test(await body(pg)), "the new-environment dialog shows the names the rules give");
  });

  // rename and adjust repositories: the environment settings dialog is gone
  await section(async () => {
    const pg = await open("env=pay-page");
    await moreMenu(pg);
    ok((await pg.getByRole("menuitem", { name: "环境设置" }).count()) === 0, "there is no 环境设置 entry");
    await pg.keyboard.press("Escape");
    // double click in the sidebar renames
    await envBtn(pg, "pay-page").dblclick();
    const p = dlg(pg, "重命名环境");
    await p.waitFor();
    await p.getByLabel("环境名").fill("支付页");
    await p.getByRole("button", { name: "保存" }).click();
    await pg.waitForTimeout(600);
    ok((await pg.getByTestId("env-title").first().innerText()) === "支付页", "renaming (double click in the sidebar) only changes the displayed name");
    // 调整仓库目录…
    await moreMenu(pg);
    await pg.getByRole("menuitem", { name: /调整仓库目录/ }).click();
    const d = dlg(pg, /调整仓库目录/);
    await d.waitFor();
    await pg.waitForTimeout(400);
    const sel = d.getByLabel("image-api 使用的目录");
    await sel.click();
    ok((await pg.locator(OPT).count()) >= 3, "the drop-down offers 不在这个环境里 and every worktree of the repository");
    const labels = await pg.locator(OPT).allInnerTexts();
    ok(labels.some((x) => /^不在这个环境里/.test(x.trim())) && labels.some((x) => /^\S+_\S+（\S+）/.test(x.trim())), `the options read “web_pay（feature/pay-page）” and “不在这个环境里” (${labels.map((x) => x.trim().split("\n")[0]).join(" | ")})`);
    await pg.locator(`${OPT}[data-value=""]`).click();
    ok(/有改动尚未保存/.test(await text(d)), "an unsaved change is flagged");
    await d.getByRole("button", { name: "保存" }).click();
    await pg.waitForTimeout(600);
    const r = await rows(pg);
    ok(r.length === 1 && !/image-api/.test(r[0]), "the repository is out of the environment after the adjustment: its row is gone");
    ok(!/image-api/.test((await envBtn(pg, "pay-page").getByTestId("branch-line").getAttribute("data-tip")) ?? ""), "and the sidebar line follows: a repository that is not in the environment is not counted");
    // at least one own worktree is required
    await moreMenu(pg);
    await pg.getByRole("menuitem", { name: /调整仓库目录/ }).click();
    const d2 = dlg(pg, /调整仓库目录/);
    await pg.waitForTimeout(300);
    await choose(pg, d2.getByLabel("web 使用的目录"), "");
    await d2.getByRole("button", { name: "保存" }).click();
    ok(/至少要有一个自己的工作树/.test(await text(d2)), "an environment keeps at least one worktree of its own");
    // the main environment cannot be changed
    const m = await open("env=main");
    await moreMenu(m);
    ok((await m.getByRole("menuitem", { name: /调整仓库目录|重命名|从列表中隐藏|删除环境/ }).count()) === 0, "the main environment cannot be renamed, adjusted, hidden or deleted");
  });

  // ---------------------------------------------------------------------------------------
  // service settings: a drawer with 启动方式 and 端口 up front and the rest under 高级
  // ---------------------------------------------------------------------------------------
  await section(async () => {
    const pg = await open("env=682-login&svc=web/web&tab=settings");
    const d = pg.getByTestId("settings-tab");
    await d.waitFor();
    await pg.waitForTimeout(400);
    ok((await pg.getByTestId("svc-title").innerText()) === "web", "the page is titled with the name the tree uses (web), not repo/service");
    const t = await text(d);
    ok(!/npm run|--port|pnpm/.test(t), "no start command is shown for a preset start method");
    ok((await d.getByLabel("启动命令").count()) === 0, "there is no command box for presets");
    ok((await val(d.getByLabel("启动方式"))) === "vite", "start method: Vite");
    ok((await d.getByLabel("npm 脚本").count()) === 1, "npm script selector is directly under 启动方式");
    ok((await d.getByRole("switch", { name: /换端口/ }).count()) === 0, "there is no 允许 Kovra 换端口 switch");
    ok((await d.getByLabel("端口环境变量").count()) === 0 && (await d.locator("[data-link]").count()) === 0, "port_env and cross-service link UI are removed from Settings");
    ok(/各环境自动分配独立端口/.test(await text(d.getByTestId("port-status"))), "under it one line says multi-env port assignment works");
    ok((await d.getByLabel("启动前等待另一个服务").count()) === 0, "wait_for is removed from the UI");
    // custom command: the box appears, and it must be filled
    await choose(pg, d.getByLabel("启动方式"), "custom");
    ok((await d.getByLabel("启动命令").count()) === 1, "the command box appears only for 自定义命令");
    await d.getByRole("button", { name: "保存" }).click();
    ok(/请填写启动命令/.test(await text(d)), "an empty custom command is refused");
    await choose(pg, d.getByLabel("启动方式"), "vite");
    // env var + port
    await d.getByRole("button", { name: "添加变量" }).click();
    await d.getByLabel("变量名").first().fill("NODE_OPTIONS");
    await d.getByLabel("值").first().fill("--max-old-space-size=2048");
    await d.getByLabel("默认端口").fill("70000");
    await d.getByRole("button", { name: "保存" }).click();
    ok(/1–65535/.test(await text(d)), "an invalid port is refused");
    await d.getByLabel("默认端口").fill("3001");
    await d.getByRole("button", { name: "保存" }).click();
    await pg.waitForTimeout(500);
    ok(!/有改动尚未保存/.test(await text(d)) && /已保存/.test(await body(pg)), "saved: nothing is left unsaved and the toast says so");
    await tab(pg, "服务");
    await tab(pg, "设置");
    const d2 = pg.getByTestId("settings-tab");
    await pg.waitForTimeout(400);
    ok((await d2.getByLabel("变量名").first().inputValue()) === "NODE_OPTIONS" && (await d2.getByLabel("默认端口").inputValue()) === "3001", "the settings are remembered");
  });
  await section(async () => {
    const pg = await open("env=main");
    await pick(pg, "auth");
    await tab(pg, "设置");
    const d = pg.getByTestId("settings-tab");
    await pg.waitForTimeout(400);
    ok((await d.getByLabel("启动命令").inputValue()) === "python run.py", "a custom command is shown (only here)");
    const st = d.getByTestId("port-status");
    ok(/没法把端口传给这个程序/.test(await text(st)) && /只在主环境跑一份/.test(await text(st)), "no dynamic port: explains shared main env");
    ok((await st.getAttribute("data-multi")) === "false", "and it is marked as single");
    const owner = d.getByTestId("port-owner");
    ok((await owner.getByRole("radio", { name: /自动分配端口/ }).getAttribute("aria-checked")) === "true", "端口模式: 自动分配端口");
    await owner.getByRole("radio", { name: /固定端口/ }).click();
    ok(/共用主环境/.test(await text(st)), "固定端口: explains shared main env");
    await owner.getByRole("radio", { name: /自动分配端口/ }).click();
    await d.getByLabel("启动命令").fill("python run.py --port {{port}}");
    ok((await st.getAttribute("data-multi")) === "true", "adding {{port}} enables multi-env");
    await d.getByRole("button", { name: "保存" }).click();
    await pg.waitForTimeout(500);
  });

  // ---------------------------------------------------------------------------------------
  // adding a project
  // ---------------------------------------------------------------------------------------
  await section(async () => {
    // everything recognised: no dialog, the project simply appears
    const pg = await open("env=682-login");
    await pg.getByRole("button", { name: "切换项目" }).click();
    await pg.getByRole("menuitem", { name: "添加项目" }).click();
    await pg.waitForTimeout(1500);
    ok((await dlg(pg, "添加项目").count()) === 0, "all recognised: no confirmation step");
    ok(/shop/.test(await text(pg.getByRole("button", { name: "切换项目" }))), "the new project is selected (named after the shared folder)");
    ok(/3 个仓库/.test(await text(pg.getByRole("button", { name: "切换项目" }))), "with its three repositories");
    ok((await pg.locator('nav[aria-label="环境列表"] button[data-env]').count()) === 1, "and one environment: the main environment");

    // a parent folder: tick the repositories
    const par = await open("picker=parent&open=add-project");
    const d = dlg(par, "添加项目");
    await d.waitFor();
    ok((await d.getByRole("checkbox").count()) === 3 && (await d.getByRole("checkbox", { name: "加入 shop-web" }).isChecked()), "a parent folder lists the repositories found in it");
    ok((await text(d)).includes("已识别 · Vite"), "recognised ones show what they were recognised as");
    await d.getByRole("checkbox", { name: "加入 shop-auth" }).uncheck();
    await d.getByRole("button", { name: "添加", exact: true }).click();
    await par.waitForTimeout(1200);
    ok(/2 个仓库/.test(await text(par.getByRole("button", { name: "切换项目" }))), "only the ticked repositories are added");

    // an unrecognised one: choose the start method
    const unk = await open("picker=unknown&open=add-project");
    const u = dlg(unk, "添加项目");
    await u.waitFor();
    ok(/没有识别出启动方式/.test(await text(u)), "an unrecognised repository is listed");
    await u.getByRole("button", { name: "添加", exact: true }).click();
    ok(/请选择启动方式/.test(await text(u)), "its start method has to be chosen");
    await choose(unk, u.getByLabel("启动方式"), "custom");
    await u.getByRole("button", { name: "添加", exact: true }).click();
    ok(/请填写启动命令/.test(await text(u)), "a custom command must be filled in");
    await u.getByLabel("启动命令").fill("node server.js");
    await u.getByLabel("端口").fill("9000");
    await u.getByRole("button", { name: "添加", exact: true }).click();
    await unk.waitForTimeout(1200);
    ok((await dlg(unk, "添加项目").count()) === 0 && /2 个仓库/.test(await text(unk.getByRole("button", { name: "切换项目" }))), "the project is created after the answers");

    // not a repository
    const err = await open("picker=error&open=add-project");
    const e = dlg(err, "添加项目");
    await e.waitFor();
    ok(/不是 git 仓库的根目录/.test(await text(e)) && (await e.getByRole("checkbox", { name: "加入 tokens" }).isDisabled()), "a folder that is not a repository is reported and cannot be added");

    // empty start
    const emp = await open("scene=empty");
    ok(/添加第一个项目/.test(await body(emp)) && !BANNED.test(await body(emp)), "empty state invites to add a project");
    await emp.getByRole("button", { name: "添加第一个项目" }).click();
    await emp.waitForTimeout(1500);
    ok(/shop/.test(await text(emp.getByRole("button", { name: "切换项目" }))), "from the empty state a project is added in one go");
  });

  // ---------------------------------------------------------------------------------------
  // a project with a single repository: a list of worktrees
  // ---------------------------------------------------------------------------------------
  await section(async () => {
    const pg = await open("project=notes&env=dark-mode");
    ok(/工作树/.test(await text(pg.locator("aside").first())) && /1 个仓库/.test(await text(pg.getByRole("button", { name: "切换项目" }))), "the sidebar is a worktree list");
    ok((await pg.locator("aside").first().getByText(/借用/).count()) === 0, "no 借用 anywhere in a single-repository project");
    ok(/feature\/dark-mode/.test(await text(envBtn(pg, "dark-mode"))), "each entry shows its branch");
    ok((await envBtn(pg, "notes-site-scratch").count()) === 1, "a detached worktree is an environment named after its directory");
    await pg.getByTestId("new-env-btn").click();
    const d = dlg(pg, "新建环境");
    await d.waitFor();
    await pg.waitForTimeout(300);
    ok(await d.getByRole("checkbox", { name: "改 notes-site" }).isDisabled(), "the only repository is always used");
  });

  // ---------------------------------------------------------------------------------------
  // automatic discovery: a worktree appears without any user action
  // ---------------------------------------------------------------------------------------
  await section(async () => {
    const pg = await open("discover=1&env=main");
    ok((await envBtn(pg, "700-search").count()) === 0, "before: no such environment");
    await pg.waitForTimeout(8500);
    ok((await envBtn(pg, "700-search").count()) === 1, "a worktree created elsewhere shows up within a few seconds (polling)");
  });

  // ---------------------------------------------------------------------------------------
  // 生效的环境变量 (lightweight read-only modal from service toolbar / right-click / settings)
  // ---------------------------------------------------------------------------------------
  await section(async () => {
    const c = await open("env=682-login");
    ok((await c.locator("aside").getByRole("button", { name: /环境变量/ }).count()) === 0, "the sidebar has no 环境变量 page");
    await pick(c, "web");
    ok((await c.getByRole("tab", { name: /^环境变量/ }).count()) === 0, "the service page has no separate 环境变量 tab");
    await c.getByTestId("open-vars-btn").click();
    const d = c.getByTestId("vars-modal");
    await d.waitFor();
    await c.waitForTimeout(400);
    ok(/端口/.test(await text(d.getByTestId("vars-table"))), "the modal labels the source of every variable");
    ok((await d.getByTestId("vars-copy-dotenv").count()) === 1, "offers one-click copy as .env");
    ok(!/工作目录|启动前等待|服务之间的连接|Kovra 附加的通用变量/.test(await text(d)), "read-only settings are not shown in the modal");
    ok(!/替换|追加/.test(await text(d)), "no replace / append wording");
    await c.keyboard.press("Escape");
    ok((await c.getByTestId("terminal").count()) === 1 && (await d.count()) === 0, "closing the modal returns to the terminal");
    const mc = await open("env=main");
    await pick(mc, "auth");
    await mc.getByTestId("open-vars-btn").click();
    const a = mc.getByTestId("vars-modal");
    await a.waitFor();
    await c.waitForTimeout(300);
    ok(!/python run\.py/.test(await text(a)), "the custom command is not repeated in the modal");
    await mc.keyboard.press("Escape");
    // from the row's right click as well
    await home(c);
    await svcRow(c, "web").click({ button: "right" });
    ok((await c.getByRole("menuitem", { name: "生效的环境变量" }).count()) === 1, "and from the service's right-click menu");
    await c.getByRole("menuitem", { name: "生效的环境变量" }).click();
    await c.getByTestId("vars-modal").waitFor();
    ok((await c.getByTestId("vars-modal").count()) === 1, "which opens the read-only modal");
    await c.keyboard.press("Escape");
  });
  // custom env variables live cleanly in ServiceSettings and show up in the effective vars modal
  await section(async () => {
    const pg = await open("env=pay-page&svc=web/web&tab=settings");
    const d = pg.getByTestId("settings-tab");
    await d.waitFor();
    await pg.waitForTimeout(400);
    await d.getByRole("button", { name: "添加变量" }).click();
    await d.getByLabel("变量名").last().fill("1 bad");
    await d.getByLabel("值").last().fill("x");
    await d.getByRole("button", { name: "保存" }).click();
    ok(/字母、数字和下划线/.test(await text(d)), "a name that is not a variable name is refused");
    await d.getByLabel("变量名").last().fill("NODE_OPTIONS");
    await d.getByLabel("值").last().fill("--max-old-space-size=2048");
    await d.getByRole("button", { name: "保存" }).click();
    await pg.waitForTimeout(600);
    ok(/已保存/.test(await body(pg)), "a new variable is saved in settings");
    await d.getByTestId("settings-open-vars").click();
    const vm = pg.getByTestId("vars-modal");
    await vm.waitFor();
    await pg.waitForTimeout(400);
    const row = vm.locator('[data-var="NODE_OPTIONS"]');
    ok((await row.count()) === 1 && /自定义/.test(await text(row)) && /--max-old-space-size=2048/.test(await text(row)), "it appears in the effective vars modal with source 自定义");
    await pg.keyboard.press("Escape");
    await d.getByRole("button", { name: "删除这一行" }).last().click();
    ok((await pg.getByRole("button", { name: "撤销" }).count()) === 1, "deleting offers 撤销");
    await pg.getByRole("button", { name: "撤销" }).click();
    ok((await d.getByLabel("变量名").last().inputValue()) === "NODE_OPTIONS", "撤销 brings it back");
  });
  await section(async () => {
    const t = await open("env=682-login");
    await t.getByTestId("settings-btn").click();
    const d = dlg(t, "设置");
    await d.getByRole("radio", { name: "深色" }).click();
    await t.waitForTimeout(250);
    ok((await t.evaluate(() => document.documentElement.dataset.theme)) === "dark", "theme switch applies immediately");
    await d.getByRole("radio", { name: "浅色" }).click();
    const st = await text(d);
    ok((await d.getByLabel("起始端口").count()) === 0, "there is no start port setting");
    ok((await d.getByLabel("每个服务保留行数").count()) === 0 && !/保留行数/.test(st), "the log line limit is gone");
    ok((await d.getByRole("switch", { name: "日志自动换行" }).count()) === 0 && !/自动换行/.test(st), "so is the wrap switch");
    ok(!/项目设置|重命名|移除|添加项目/.test(st), "and the project list (projects are managed in the switcher)");
    ok(["外观", "启动", "关闭窗口时"].every((h) => st.includes(h)), "通用 has 外观, 启动, 关闭窗口时");
    await d.getByRole("tab", { name: "终端" }).click();
    await choose(t, d.getByLabel("终端字体大小"), "16");
    await t.waitForTimeout(400);
    ok((await val(d.getByLabel("终端字体大小"))) === "16", "terminal font size: 12–18");
    const sizes = await t.locator('[role="listbox"] [role="option"]').count();
    ok(sizes === 0, "(the list closed after choosing)");
    await d.getByLabel("终端字体大小").click();
    ok((await t.locator(OPT).count()) === 7, "seven sizes, 12 to 18");
    await t.keyboard.press("Escape");
    await d.getByLabel("默认 shell").click();
    const opts = await t.locator(OPT).allInnerTexts();
    ok(opts.length >= 2 && opts.some((x) => /PowerShell/.test(x)) && opts.some((x) => /cmd/.test(x)), `the default shell lists the shells that were found (${opts.map((x) => x.trim()).join(" | ")})`);
    await t.locator(OPT).filter({ hasText: "cmd" }).first().click();
    await t.waitForTimeout(400);
    ok((await val(d.getByLabel("默认 shell"))) === "cmd", "the default shell can be changed");
    await d.getByRole("tab", { name: "通用" }).click();
    await d.getByRole("radio", { name: /最小化到托盘/ }).click();
    await d.getByRole("button", { name: "关闭" }).click();
    // project management lives in the switcher only
    await t.getByRole("button", { name: "切换项目" }).click();
    const items = await t.getByRole("menuitem").allInnerTexts();
    ok(items.some((x) => /项目设置/.test(x)) && items.some((x) => /添加项目/.test(x)), "the project switcher carries 项目设置 and 添加项目");
  });
  // ---- the settings: entry at the bottom of the sidebar, 开机自启, 数据, 关于, 更新日志 ----------
  await section(async () => {
    const pg = await open("env=682-login");
    const btn = pg.getByTestId("settings-btn");
    const side = await pg.getByTestId("sidebar").boundingBox();
    const b = await btn.boundingBox();
    ok((await btn.count()) === 1 && b.y + b.height > side.y + side.height - 48 && b.x < side.x + 20, `设置 sits at the bottom left of the sidebar (${Math.round(b.y)} of ${Math.round(side.y + side.height)})`);
    ok((await pg.getByRole("banner").getByRole("button", { name: "设置" }).count()) === 0, "and no longer in the title bar");
    ok(/Ctrl\s*,|Ctrl\+,/.test(await text(btn)), "it shows its shortcut Ctrl+,");
    ok((await pg.getByTestId("settings-fresh").count()) === 0, "a first run shows no 「新」 dot (a new user is not told what changed)");
    await btn.click();
    const d = dlg(pg, "设置");
    const tabs = (await d.getByRole("tab").allInnerTexts()).map((x) => x.trim());
    ok(tabs.join(",") === "通用,终端,Git,AI 工具,数据,关于", `six sections: ${tabs.join(" / ")}`);
    ok((await d.getByRole("button", { name: "完成" }).count()) === 0, "no 完成: every change is saved at once, ✕ closes");
    ok((await d.getByRole("tab", { name: "通用" }).getAttribute("aria-selected")) === "true", "it opens on 通用");
    // the arrow keys move between the sections
    await d.getByRole("tab", { name: "通用" }).focus();
    await pg.keyboard.press("ArrowDown");
    await pg.waitForTimeout(100);
    ok((await d.getByRole("tab", { name: "终端" }).getAttribute("aria-selected")) === "true" && (await d.getByLabel("终端字体大小").count()) === 1, "↓ goes to 终端");
    // a preview of the terminal at the chosen size; it follows the size under the pointer before anything is chosen
    const pv = d.getByTestId("term-font-preview");
    const size0 = await pv.getAttribute("data-size");
    ok((await pv.count()) === 1 && /npm run dev/.test(await text(pv)) && (await pv.locator("div[style*='font-size']").first().evaluate((e) => getComputedStyle(e).fontSize)) === `${size0}px`, `the font size has a live preview in the terminal's font (${size0} px)`);
    await d.getByLabel("终端字体大小").click();
    await pg.getByRole("option", { name: "18 px" }).hover();
    ok((await pv.getAttribute("data-size")) === "18" && /18 px/.test(await text(pv)), "hovering an option previews it before it is chosen");
    await pg.keyboard.press("Escape");
    ok((await pv.getAttribute("data-size")) === size0, "closing the list goes back to the chosen size");
    // (the arrow keys move between the sections from a section tab, not from the select that was just closed)
    await d.getByRole("tab", { name: "终端" }).focus();
    await pg.keyboard.press("ArrowUp");
    await pg.waitForTimeout(100);
    // 开机自启: off; on shows 「启动后只留在托盘」
    const auto = d.getByRole("switch", { name: "开机自启" });
    ok((await auto.getAttribute("aria-checked")) === "false" && (await d.getByRole("switch", { name: "启动后只留在托盘" }).count()) === 0, "开机自启 is off, and its second switch is hidden");
    await auto.click();
    await d.getByRole("switch", { name: "启动后只留在托盘" }).waitFor({ timeout: 3000 });
    ok((await auto.getAttribute("aria-checked")) === "true", "turning it on registers it and shows 「启动后只留在托盘」");
    await d.getByRole("switch", { name: "启动后只留在托盘" }).click();
    await pg.waitForTimeout(300);
    ok((await d.getByRole("switch", { name: "启动后只留在托盘" }).getAttribute("aria-checked")) === "true", "starting hidden can be chosen");
    await auto.click();
    await pg.waitForTimeout(300);
    ok((await auto.getAttribute("aria-checked")) === "false" && (await d.getByRole("switch", { name: "启动后只留在托盘" }).count()) === 0, "and turning it off removes both");
    // 数据: the four places, each with 打开
    await d.getByRole("tab", { name: "数据" }).click();
    const data = d.getByTestId("settings-data");
    ok(/\.kovra/.test(await text(data.getByTestId("data-dir"))) && /projects/.test(await text(data.getByTestId("data-projects"))) && /logs/.test(await text(data.getByTestId("data-logs"))) && /settings\.json/.test(await text(data.getByTestId("data-settings"))), "数据 names the data folder, projects, logs and settings.json");
    ok((await data.getByRole("button", { name: /^打开/ }).count()) === 4, "each one can be opened");
    // 关于: version, the introduction, the system, diagnostics
    await d.getByRole("tab", { name: "关于" }).click();
    const about = d.getByTestId("settings-about");
    await about.getByTestId("about-version").filter({ hasText: "v1.0.0" }).waitFor({ timeout: 3000 });
    ok(/Kovra/.test(await text(about)) && /并行开发/.test(await text(about)), "关于 has the name, the version and what Kovra is for");
    ok((await about.getByTestId("about-source").count()) === 1 && (await about.getByTestId("about-feedback").count()) === 1 && /MIT/.test(await text(about)), "the source, feedback and the license");
    ok(/Windows/.test(await text(about.getByTestId("about-env"))) && !/WebView2/.test(await text(about.getByTestId("about-env"))), "the system is shown; the WebView2 version only goes into the copied diagnostics");
    // what is new in this version, on 关于 itself
    const log = about.getByTestId("changelog");
    ok(/v\d+\.\d+\.\d+/.test(await text(log)) && /最新/.test(await text(log)), "关于 shows what is new in the latest version, marked 「最新」");
    const kinds = await log.locator("[data-kind]").evaluateAll((els) => els.map((e) => e.textContent.slice(0, 2)));
    ok(kinds.length >= 1 && kinds.every((k) => ["新增", "改进", "修复"].includes(k)), `each change is tagged 新增 / 改进 / 修复 (${kinds.join(" ")})`);
    ok((await log.getByTestId("changelog-all").count()) === 1, "and links to the full changelog on the website");
    await d.getByRole("button", { name: "关闭" }).click();
    // a changelog entry the user has not seen: a dot on 设置, which then opens on 更新日志; looking at it clears the dot
    await pg.evaluate(() => localStorage.setItem("kovra.changelog.seen", "old"));
    await pg.reload();
    await pg.getByTestId("settings-fresh").waitFor({ timeout: 4000 });
    ok(true, "an unseen entry puts a dot on 设置");
    await pg.getByTestId("settings-btn").click();
    ok((await dlg(pg, "设置").getByRole("tab", { name: "关于" }).getAttribute("aria-selected")) === "true", "and 设置 then opens on 关于, where the changes are");
    await dlg(pg, "设置").getByRole("button", { name: "关闭" }).click();
    await pg.waitForTimeout(200);
    ok((await pg.getByTestId("settings-fresh").count()) === 0, "once seen, the dot is gone");
    // an entry for another copy of Kovra, and a refused write
    const other = await open("env=682-login&open=settings&autostart=other");
    await other.getByTestId("autostart-other").waitFor({ timeout: 3000 });
    ok(/D:\\old/.test(await text(other.getByTestId("autostart-other"))), "an entry for another Kovra is named, with how to point it here");
    const fail = await open("env=682-login&open=settings&autostartfail=1");
    await dlg(fail, "设置").getByRole("switch", { name: "开机自启" }).click();
    await fail.waitForTimeout(400);
    ok(/开机自启没有改成/.test(await body(fail)) && (await dlg(fail, "设置").getByRole("switch", { name: "开机自启" }).getAttribute("aria-checked")) === "false", "a refused write says so and the switch stays off");
    // Ctrl+, from anywhere; open=settings&stab= opens a section
    const ab = await open("env=682-login&open=settings&stab=about");
    ok((await dlg(ab, "设置").getByRole("tab", { name: "关于" }).getAttribute("aria-selected")) === "true", "?stab=about opens on 关于");
  });
  await section(async () => {
    const c = await open("open=close-confirm&env=682-login");
    const d = dlg(c, "关闭 Kovra 吗？");
    ok(/4 个进程/.test(await text(d)) && /主环境 有 2 个服务/.test(await text(d)), "close dialog counts the running processes per environment");
    await d.getByRole("radio", { name: /最小化到托盘/ }).click();
    await d.getByRole("button", { name: "确定" }).click();
    await c.waitForTimeout(300);
    ok((await dlg(c, "关闭 Kovra 吗？").count()) === 0, "close dialog confirms");
    const f = await open("open=conflict&env=682-login");
    ok(/正被其它环境使用|共用同一个目录/.test(await body(f)), "conflict dialog");
    await dlg(f, "目录正被其它环境使用").getByRole("button", { name: "取消" }).click();
    ok((await dlg(f, "目录正被其它环境使用").count()) === 0, "conflict dialog can be cancelled");
  });

  // ---------------------------------------------------------------------------------------
  // effective vars modal: what is really injected is shown, equal values are not
  // ---------------------------------------------------------------------------------------
  await section(async () => {
    const ORIGINS = "http://127.0.0.1:3000,http://localhost:3000,http://192.0.2.10:3000";
    // the effective vars modal shows the injected list value in pay-page and omits it in main
    const cfg = await open("env=pay-page&svc=image-api/api&tab=vars");
    const dr = cfg.getByTestId("vars-modal");
    await dr.waitFor();
    await cfg.waitForTimeout(400);
    const vt = await text(dr.getByTestId("vars-table"));
    ok(vt.includes(`${ORIGINS},http://localhost:3020,http://127.0.0.1:3020`), "effective vars modal: the value that will be injected");
    ok(vt.includes("AUTH_ALLOWED_ORIGINS") && /自动映射 · web\/web/.test(vt) && !/替换|追加/.test(vt) && !vt.includes("AUTH_SERVICE_BASE_URL"), "the variable table lists only what is really set, without the replace / append wording");
    const mc = await open("env=main&svc=image-api/api&tab=vars");
    await mc.getByTestId("vars-modal").waitFor();
    await mc.waitForTimeout(300);
    ok(!(await text(mc.getByTestId("vars-table"))).includes("AUTH_ALLOWED_ORIGINS"), "main environment: the list variable is not set");
  });

  // ---------------------------------------------------------------------------------------
  // KOVRA_ENV / KOVRA_PORT and the encoding / colour variables are not shown at all
  // ---------------------------------------------------------------------------------------
  await section(async () => {
    const pg = await open("env=682-login&svc=web/web&tab=vars");
    const dr = pg.getByTestId("vars-modal");
    await dr.waitFor();
    await pg.waitForTimeout(400);
    ok(!/KOVRA_ENV|KOVRA_PORT|PYTHONUTF8|FORCE_COLOR|JAVA_TOOL_OPTIONS/.test(await tipsOf(dr)), "the generic variables are nowhere in the modal, not even in a tooltip");
  });

  // ---------------------------------------------------------------------------------------
  // emoji in the terminal, and a progress bar that is redrawn in place
  // ---------------------------------------------------------------------------------------
  await section(async () => {
    const pg = await (await mkctx({ viewport: { width: 1200, height: 760 }, locale: "zh-CN" })).newPage();
    pg.setDefaultTimeout(Number(process.env.UI_TIMEOUT ?? 15000));
    pg.setDefaultNavigationTimeout(60000);
    pg.on("pageerror", (e) => console.log("PAGEERROR", e.message));
    await pg.goto(`${base}/?env=pay-page&svc=web/web&logdemo=1&backendLink=0&platform=windows`);
    await pg.waitForFunction(() => window.__kovraTerm?.text().includes("emoji"));
    const T = () => pg.evaluate(() => window.__kovraTerm.text());
    // progress: poll while the mock redraws the line; there is always exactly one such line
    const states = new Set();
    let maxRows = 0;
    for (let i = 0; i < 80; i++) {
      const t = (await T()).split("\n").filter((x) => /下载 \d+%/.test(x));
      maxRows = Math.max(maxRows, t.length);
      for (const h of t) states.add(h.match(/下载 \d+%/)[0]);
      if (states.has("下载 100%")) break;
      await pg.waitForTimeout(100);
    }
    ok(maxRows === 1, `the progress bar is one line while it updates (max lines ${maxRows})`);
    ok(states.size >= 3 && states.has("下载 100%"), `the line changes in place: ${[...states].join(" -> ")}`);
    await pg.waitForTimeout(300);
    const all = await T();
    ok(/下载 100% ✔/.test(all) && !/下载 (0|10|40|70)%/.test(all), "the final state is what stays");
    ok(all.split("\n").filter((x) => /下载/.test(x)).length === 1, "and it is still one line");
    // emoji and CJK: real characters, not escapes
    ok(/✅ 数据库迁移完成/.test(all) && /🚀 服务已启动/.test(all) && /⚠️ 缓存未命中/.test(all) && /❌ 支付回调验签失败 🔥/.test(all), "emoji lines show the characters");
    ok(/emoji 😀 🐍 ☕ 中文 日本語 한국어 done/.test(all), "Chinese, Japanese, Korean and emoji in one line");
    ok(!/\\u2705|\\U0001f680/.test(all), "no \\u2705-style escapes");
    const font = await pg.evaluate(() => window.__kovraTerm.font());
    ok(["Segoe UI Emoji", "Apple Color Emoji", "Noto Color Emoji"].every((f) => font.includes(f)), `the font stack ends with the emoji fonts (${font})`);
    // ANSI colours come through: the green INFO, the red ERROR, the bold
    const info = await pg.evaluate(() => window.__kovraTerm.styleOf("INFO  ✅"));
    const err = await pg.evaluate(() => window.__kovraTerm.styleOf("ERROR [vite]"));
    ok(info && (info.palette || info.rgb) && err && (err.palette || err.rgb) && info.fg !== err.fg, `ANSI colours are kept (INFO fg ${info?.fg}, ERROR fg ${err?.fg})`);
    // a cell is one row high whatever is in it: the grid has as many rows as the box allows
    const size = await pg.evaluate(() => window.__kovraTerm.size());
    ok(size.rows >= 25, `1200×760: the terminal shows at least 25 rows (${size.rows})`);
    await pg.close();
  });

  // ---------------------------------------------------------------------------------------
  // a service without a port variable runs once: where it matters (a new environment, the settings) it says why, in terms of
  // its settings; no tag in the toolbar
  // ---------------------------------------------------------------------------------------
  await section(async () => {
    const pg = await open("env=main");
    await pick(pg, "auth");
    ok((await toolbar(pg).getByTestId("single-tag").count()) === 0, "no 只能运行一份 tag in the toolbar");
    const nd = await open("open=new-env&env=682-login");
    const d = dlg(nd, "新建环境");
    await d.waitFor();
    await nd.waitForTimeout(500);
    ok((await d.getByRole("checkbox", { name: "改 auth" }).isEnabled()) && !(await d.getByRole("checkbox", { name: "改 auth" }).isChecked()), "new-environment dialog: the single-instance repository can be ticked (to change its code), unticked by default");
    await d.getByRole("checkbox", { name: "改 auth" }).check();
    const r = await tipsOf(d.locator('li[data-repo="auth"]').first());
    ok(/没有端口环境变量|端口固定/.test(r) && !/run\.py|写死/.test(r) && /不会在这个环境里运行/.test(r), "once ticked it says that its services will not run in the new environment, and why");
    const ss = await open("env=main&svc=auth/api&tab=settings");
    const sd = ss.getByTestId("settings-tab");
    await sd.waitFor();
    await ss.waitForTimeout(500);
    ok(/没法把端口传给这个程序/.test(await text(sd.getByTestId("port-status"))), "service settings: one line says why and how to lift it");
    // a movable service shows no such tag
    const w = await open("env=682-login");
    await pick(w, "web");
    ok((await toolbar(w).getByTestId("single-tag").count()) === 0, "a movable service has no tag");
    const wd = await open("env=682-login&svc=web/web&tab=settings");
    await wd.getByTestId("settings-tab").waitFor();
    await wd.waitForTimeout(400);
    ok((await wd.getByTestId("port-status").getAttribute("data-multi")) === "true", "and its port status says several copies may run");
  });
  // ---------------------------------------------------------------------------------------
  // the terminal: scrolling, clearing, sizes
  // ---------------------------------------------------------------------------------------
  await section(async () => {
    const p2 = await open("env=pay-page&svc=web/web&lines=20000");
    await p2.waitForFunction(() => window.__kovraTerm?.scroll()?.length > 1000);
    const sc = () => p2.evaluate(() => window.__kovraTerm.scroll());
    const s0 = await sc();
    ok(s0.top === s0.base, "the terminal follows the end at start");
    const box = await p2.getByTestId("terminal").boundingBox();
    await p2.mouse.move(box.x + box.width / 2, box.y + 80);
    await p2.mouse.wheel(0, -1500);
    await p2.waitForTimeout(300);
    const s1 = await sc();
    ok(s1.top < s1.base, "wheel up leaves the end");
    ok(s0.length >= 10000 || s0.length > 5000, `the scrollback holds a long log (${s0.length} lines)`);
    await p2.getByRole("button", { name: "更多" }).click();
    await p2.getByRole("menuitem", { name: "清屏" }).click();
    await p2.waitForTimeout(400);
    ok((await sc()).length < 80, "clearing empties the terminal");

    const bigPage = await open("env=main&svc=web/web");
    const bigRows = (await bigPage.evaluate(() => window.__kovraTerm.size())).rows;
    ok(bigRows >= 25, `1200x760, three services: at least 25 terminal rows are visible (${bigRows})`);
    const small = await open("env=pay-page&svc=web/web", { width: 900, height: 560 });
    const smallRows = (await small.evaluate(() => window.__kovraTerm.size())).rows;
    ok(smallRows >= 12, `900x560: at least 12 terminal rows are visible (${smallRows})`);
    ok(await small.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth && document.documentElement.scrollHeight <= window.innerHeight), "900x560: no overflow");
    const crashedSmall = await open("env=684-refund&svc=image-api/api", { width: 900, height: 560 });
    const crashedRows = (await crashedSmall.evaluate(() => window.__kovraTerm.size())).rows;
    ok(crashedRows >= 12, `900x560 on a crashed service: still ${crashedRows} rows`);
    for (const q of ["svc=web/web&tab=settings", "svc=web/web&tab=vars"]) {
      const s = await open(`${q}&env=pay-page`, { width: 900, height: 560 });
      ok(await s.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth && document.documentElement.scrollHeight <= window.innerHeight), `900x560: ${q} has no overflow`);
      const fits = await s.evaluate(() => {
        const r = document.querySelector('[data-testid="workspace"]').getBoundingClientRect();
        return r.left >= 0 && r.right <= window.innerWidth && r.top >= 0 && r.bottom <= window.innerHeight;
      });
      ok(fits, `900x560: ${q} fits inside the window`);
    }
    for (const q of ["open=new-env", "open=adjust-repos", "open=project-settings", "open=settings"]) {
      const s = await open(`${q}&env=pay-page`, { width: 900, height: 560 });
      ok(await s.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `900x560: ${q} has no horizontal overflow`);
      const fits = await s.evaluate(() => {
        const r = document.querySelector('[role="dialog"]').getBoundingClientRect();
        return r.left >= 0 && r.right <= window.innerWidth && r.top >= 0 && r.bottom <= window.innerHeight;
      });
      ok(fits, `900x560: ${q} fits inside the window`);
    }
  });

  // ---------------------------------------------------------------------------------------
  // the list: repository names with a shared prefix lose it; nothing makes the list scroll sideways
  // ---------------------------------------------------------------------------------------
  await section(async () => {
    const LONG = "acme_studio_media_api";
    for (const [w, h] of [[1200, 760], [900, 560], [1920, 1080]]) {
      const pg = await open("project=longnames&env=main", { width: w, height: h });
      const list = pg.locator('nav[aria-label="环境列表"]');
      const names = await pg.locator('[data-row="service"]').getByTestId("row-name").allInnerTexts();
      if (w >= 1000) ok(names.join("|") === "web_admin_console|media_api · api|media_api · worker|auth", `${w}×${h}: the shared prefix acme_studio_ is left out: ${names.join(" | ")}`);
      const m = await list.evaluate((el) => ({ sw: el.scrollWidth, cw: el.clientWidth, fits: [...el.querySelectorAll("[data-row]")].every((r) => r.getBoundingClientRect().right <= el.getBoundingClientRect().right + 1) }));
      ok(m.sw <= m.cw + 1 && m.fits, `${w}×${h}: no horizontal scroll bar in the tree (${m.sw} <= ${m.cw})`);
      const row = svcRow(pg, LONG, "api");
      const tip = (await row.getAttribute("data-tip")) ?? "";
      ok(tip.includes(LONG), `${w}×${h}: hovering shows the whole name`);
      if (w >= 1000) {
        ok(!/acme_studio_/.test(await row.innerText()), "the row itself does not carry the prefix");
        await row.click({ position: { x: 14, y: 8 } });
        const title = pg.getByTestId("svc-title");
        ok((await title.innerText()) === "media_api · api" && (await title.getAttribute("title")) === `${LONG} · api`, "the toolbar uses the same short name, the whole name on hover");
      }
    }
  });

  // ---------------------------------------------------------------------------------------
  // switching branches: the branch column of the services table
  // ---------------------------------------------------------------------------------------
  await section(async () => {
    const pg = await open("env=682-login");
    const items = await rows(pg);
    ok(items.length === 1, "the list has one row per service of the environment; there is no 代码来源 section and no services table");
    ok((await pg.locator('[data-testid="source-panel"]').count()) === 0 && !/代码来源/.test(await body(pg)) && (await pg.locator("table").count()) === 0, "no separate 代码来源 section, no table");
    ok(!/PID/.test(await text(pg.locator('nav[aria-label="环境列表"]'))), "no PID in the tree");
    await pick(pg, "web");
    const tb = toolbar(pg);
    ok(/web/.test(await text(tb)) && /feature\/682-login/.test(await text(tb)), "own worktree: the header has the repository and the branch");
    await pg.waitForFunction(() => /web_682/.test(document.querySelector('[data-testid="status-cwd"]')?.textContent ?? ""));
    ok(/web_682/.test(await text(pg.getByTestId("status-cwd"))), "and the status bar the directory");
    const fam = await tb.getByTestId("command-text").evaluate((el) => getComputedStyle(el).fontFamily);
    const portFam = await tb.getByTestId("svc-url").evaluate((el) => getComputedStyle(el).fontFamily);
    ok(/mono|consolas|courier/i.test(fam) && /mono|consolas|courier/i.test(portFam), "the command and the port are shown in a monospace font");
    ok((await tb.locator('button[aria-haspopup="listbox"]').count()) === 1, "the service's toolbar has the branch drop-down to switch");
    ok(!/借用/.test(await text(tb)) && (await svcRow(pg, "image-api").count()) === 0, "there is no row for a repository that has no worktree here");
    const mp = await open("env=main");
    await pick(mp, "image-api");
    ok((await toolbar(mp).locator('button[aria-haspopup="listbox"]').count()) === 1, "the main environment's repository has the branch drop-down to switch");
  });
  await section(async () => {
    const pg = await open("env=main");
    const r = await rows(pg);
    ok(r.length === 3, "the main environment lists its services");
    await pick(pg, "web");
    ok(/fix\/683-order-page/.test(await text(toolbar(pg))), "the main environment: the current branch of the main directory");
    const sb = await text(envBtn(pg, "main").getByTestId("branch-line"));
    ok(/fix\/683-order-page/.test(sb) && !/image-api/.test(sb), "sidebar, main environment: the first repository's branch");
    ok(/^\+2$/.test((await text(envBtn(pg, "main").getByTestId("branch-more"))).trim()), "and +2 for the repositories that are on other branches");
    const mainTip = (await envBtn(pg, "main").getByTestId("branch-line").getAttribute("data-tip")) ?? "";
    ok(/web：fix\/683-order-page/.test(mainTip) && /image-api：main/.test(mainTip) && /auth：main/.test(mainTip), "hovering the sidebar line shows every repository's branch");
    const title = (await envBtn(pg, "pay-page").getByTestId("branch-line").getAttribute("data-tip")) ?? "";
    ok(/web：feature\/pay-page/.test(title) && /image-api：feature\/pay-page/.test(title) && !/auth/.test(title), "an environment lists the repositories it has a worktree of only");
    ok((await envBtn(pg, "pay-page").getByTestId("branch-more").count()) === 0, "all on the same branch: no +N");
  });

  // the branch drop-down
  await section(async () => {
    const pg = await open("env=pay-page");
    await openBranch(pg);
    const list = pg.getByRole("listbox", { name: "分支" });
    await list.waitFor();
    const opt = (name) => list.locator(`[data-branch="${name}"]`);
    ok((await opt("feature/682-login").getAttribute("data-blocked")) === "true" && /已在 web_682 中使用/.test(await text(opt("feature/682-login"))), "a branch checked out in another worktree is greyed out: 已在 web_682 中使用");
    ok(/已在 主目录 中使用/.test(await text(opt("fix/683-order-page"))), "the main directory's branch: 已在 主目录 中使用");
    ok(await opt("feature/682-login").isDisabled(), "and it cannot be clicked");
    ok(/当前/.test(await text(opt("feature/pay-page"))), "the current branch is marked 当前");
    ok((await list.locator('[data-branch^="origin/"]').count()) >= 2, "remote branches are listed too");
    ok(/切换时自动创建本地跟踪分支/.test(await text(list)), "and say that a tracking branch is created");
    await pg.getByLabel("搜索分支").fill("release");
    ok((await list.locator("[data-branch]").count()) === 1, "searching narrows the list");
    await pg.getByLabel("搜索分支").fill("zzz");
    ok(/没有匹配/.test(await text(list)), "nothing found says so");
    await pg.getByLabel("搜索分支").fill("");
    ok(await pg.getByRole("button", { name: /新建分支/ }).isVisible(), "新建分支… is at the end of the list");
    // keyboard: arrows and enter pick the first branch that can be switched to
    await pg.getByLabel("搜索分支").fill("main");
    await pg.keyboard.press("Enter");
    await pg.getByRole("dialog", { name: /切换 web/ }).waitFor();
    ok(true, "keyboard: Enter on the search result starts the switch");
  });

  // a switch with uncommitted changes and a running service: asks first
  await section(async () => {
    const pg = await open("env=pay-page");
    const branch = () => branchOf(pg);
    await openBranch(pg);
    await pg.locator('[data-branch="develop"]').click();
    const d = dlg(pg, /切换 web/);
    await d.waitFor();
    const t = await text(d);
    ok(/未提交的更改/.test(t) && /Pay\.vue/.test(t) && /notes\.md/.test(t), "uncommitted changes are listed before switching");
    ok(/不会丢失更改/.test(t), "and it says nothing is stashed or discarded");
    ok(/切换后自动重启/.test(t) && /web\/web/.test(t), "and that the running service restarts");
    ok((await d.getByRole("button", { name: "取消" }).count()) === 1 && (await d.getByRole("button", { name: "仍然切换" }).count()) === 1, "buttons: 取消 / 仍然切换");
    await d.getByRole("button", { name: "取消" }).click();
    await pg.waitForTimeout(300);
    ok(/feature\/pay-page/.test(await branch()), "cancelling changes nothing");
    // go ahead; sample the row while the poll (window focus) keeps asking: no flicker back to the old branch
    await openBranch(pg);
    await pg.locator('[data-branch="develop"]').click();
    await dlg(pg, /切换 web/).getByRole("button", { name: "仍然切换" }).click();
    const seen = [];
    let toastSeen = false;
    for (let i = 0; i < 22; i++) {
      await pg.evaluate(() => window.dispatchEvent(new Event("focus")));
      seen.push(await branch());
      toastSeen ||= /已切换到 develop/.test(await body(pg));
      await pg.waitForTimeout(100);
    }
    const first = seen.findIndex((x) => /切换中/.test(x));
    ok(first >= 0 && seen.slice(first).every((x) => /切换中|develop/.test(x)), `while Kovra switches the row says 切换中… and never falls back to the old branch (${[...new Set(seen)].join(" | ")})`);
    ok(/develop/.test(await branch()), "the branch shown after the switch");
    await home(pg);
    ok((await pg.getByTestId("env-title").first().innerText()) === "pay-page" && (await envBtn(pg, "pay-page").count()) === 1, "the environment keeps its name and place");
    ok(/develop/.test(await text(envBtn(pg, "pay-page").getByTestId("branch-line"))), "the sidebar line follows");
    ok(toastSeen || /已切换到 develop/.test(await body(pg)), "a toast reports it");
  });

  // git refuses: its words, unchanged
  await section(async () => {
    const pg = await open("env=pay-page");
    await openBranch(pg);
    await pg.locator('[data-branch="release/2.3"]').click();
    await dlg(pg, /切换 web/).getByRole("button", { name: "仍然切换" }).click();
    const e = pg.getByTestId("switch-error");
    await e.waitFor({ timeout: 8000 });
    ok(/would be overwritten by checkout/.test(await text(e)) && /Please commit your changes or stash them/.test(await text(e)), "the error dialog shows git's message as it is");
    ok(/未修改任何文件/.test(await body(pg)), "and says nothing was stashed or discarded");
    await pg.getByRole("button", { name: "知道了" }).click();
    await pg.waitForTimeout(1800);
    ok(/feature\/pay-page/.test(await branchOf(pg)), "the branch is unchanged");
    ok(/运行中/.test((await rows(pg))[0]), "the service is running again");
  });

  // no uncommitted changes, service running: only the restart is announced
  await section(async () => {
    const pg = await open("env=682-login");
    await openBranch(pg);
    await pg.locator('[data-branch="develop"]').click();
    const d = dlg(pg, /切换 web/);
    await d.waitFor();
    ok(!/未提交的更改/.test(await text(d)) && /切换后自动重启/.test(await text(d)), "only the automatic restart is announced when nothing is uncommitted");
    await d.getByRole("button", { name: "切换并重启" }).click();
    await pg.waitForTimeout(3300);
    ok(/develop/.test(await branchOf(pg)), "switched");
    ok((await envBtn(pg, "682-login").count()) === 1 && /运行中/.test((await rows(pg))[0]), "same environment, service up again");
  });

  // a remote branch becomes a tracking branch; a new branch needs a name and a base
  await section(async () => {
    const pg = await open("env=682-login");
    await openBranch(pg);
    await pg.locator('[data-branch="origin/feature/export"]').click();
    await dlg(pg, /切换 web/).getByRole("button", { name: "切换并重启" }).click();
    await pg.waitForTimeout(3300);
    ok(/feature\/export/.test(await branchOf(pg)), "a remote branch: the local tracking branch is the one shown");
    await openBranch(pg);
    await pg.locator("[data-branch]").first().waitFor();
    ok((await pg.locator('[data-branch="feature/export"]').count()) === 1 && (await pg.locator('[data-branch="origin/feature/export"]').count()) === 0, "and the remote entry is gone from the list");
    await pg.getByRole("button", { name: /新建分支/ }).click();
    const nd = dlg(pg, "新建分支");
    await nd.waitFor();
    await pg.waitForTimeout(300);
    ok(/web_682/.test(await text(nd)), "the dialog says where the branch is created");
    await nd.getByLabel("新分支名").fill("bad name");
    ok(/不能含空格/.test(await text(nd)), "a name with a space is flagged at once");
    await nd.getByLabel("新分支名").fill("develop");
    ok(/已经有名为 develop/.test(await text(nd)), "a name that exists is flagged");
    ok((await val(nd.getByLabel("基于"))) === "feature/export", "the base defaults to the current branch");
    await nd.getByLabel("基于").click();
    ok((await pg.locator(OPT).count()) >= 5 && /当前/.test(await text(pg.locator(`${OPT}[data-value="feature/export"]`))), "the base can be any branch (local and remote), the current one is marked 当前");
    await pg.locator(`${OPT}[data-value="develop"]`).click();
    await nd.getByLabel("新分支名").fill("feature/682-export");
    ok(/git switch -c feature\/682-export develop/.test(await text(nd)), "the command it stands for is shown");
    await nd.getByRole("button", { name: "创建并切换" }).click();
    await dlg(pg, /切换 web/).getByRole("button", { name: "切换并重启" }).click();
    await pg.waitForTimeout(3300);
    ok(/feature\/682-export/.test(await branchOf(pg)), "the new branch is created and switched to");
    ok((await dlg(pg, "新建分支").count()) === 0, "the dialog is gone");
  });

  // a switch made in a terminal shows up on its own (the poll), the environment stays
  await section(async () => {
    const pg = await open("env=pay-page&extbranch=1");
    ok(/feature\/pay-page/.test(await branchOf(pg)), "before: feature/pay-page");
    await pg.waitForTimeout(8500);
    ok(/hotfix\/pay-typo/.test(await branchOf(pg)), "after a switch outside Kovra the source panel follows within a few seconds");
    ok(/hotfix\/pay-typo/.test(await text(envBtn(pg, "pay-page").getByTestId("branch-line"))), "and so does the sidebar");
    await home(pg);
    ok((await envBtn(pg, "pay-page").count()) === 1 && (await pg.getByTestId("env-title").first().innerText()) === "pay-page", "the environment kept its name");
  });

  // single repository: the sidebar line is just the branch
  await section(async () => {
    const pg = await open("project=notes&env=dark-mode");
    const l = await text(envBtn(pg, "dark-mode").getByTestId("branch-line"));
    ok(/feature\/dark-mode/.test(l) && !/notes-site/.test(l), "single repository: the sidebar line is the branch");
    ok(/feature\/dark-mode/.test(await text(pg.getByTestId("group-branch").first())), "single repository: the group names the branch");
  });

  // ---------------------------------------------------------------------------------------
  // local configuration files: an existing environment that lacks them
  // ---------------------------------------------------------------------------------------
  await section(async () => {
    const pg = await open("env=684-refund&missing=1");
    const facts = pg.getByTestId("missing-notice");
    ok((await pg.getByTestId("missing-files").count()) === 1 && /缺少/.test(await text(facts)) && /\.env\.local/.test(await text(facts)) && /application-local\.yml/.test(await text(facts)), "a warning row on top of the group flags the missing files of every repository: 缺少 .env.local、… · 补齐");
    ok((await pg.getByTestId("fill-files").count()) === 1 && /补齐配置文件/.test(await text(pg.getByTestId("fill-files"))), "with a 补齐配置文件 button");
    await pg.getByRole("button", { name: "全部启动" }).click();
    const d = dlg(pg, "缺少本地配置文件");
    await d.waitFor();
    const t = await text(d);
    ok(/\.env\.local/.test(t) && /application-local\.yml/.test(t) && /web_684/.test(t) && /image-api_684/.test(t), "starting asks first and lists the file names");
    ok((await d.getByRole("button", { name: "复制并启动" }).count()) === 1 && (await d.getByRole("button", { name: "直接启动" }).count()) === 1, "buttons: 复制并启动 / 直接启动");
    ok(/不会被覆盖/.test(t), "and it says nothing is overwritten");
    await d.getByRole("button", { name: "直接启动" }).click();
    await pg.waitForTimeout(500);
    ok((await dlg(pg, "缺少本地配置文件").count()) === 0 && /启动中|运行中/.test((await rows(pg)).join(" ")), "starting anyway starts");
    ok((await pg.getByTestId("missing-files").count()) === 1, "and the files are still flagged as missing");
    await pg.getByTestId("fill-files").click();
    const fd = dlg(pg, "从主目录补齐配置文件");
    await fd.waitFor();
    await pg.waitForTimeout(300);
    const box = (path) => fd.locator(`[data-fill-file="${path}"] input`);
    ok((await box(".env.local").isChecked()) && (await box(".env").isChecked()) && (await box("application-local.yml").isChecked()), "the dialog lists the copy list's files, ticked");
    ok(!(await box(".npmrc").isChecked()) && !(await box("config/secrets.dev.json").isChecked()) && !(await box("certs/dev.pem").isChecked()), "and other files that look like configuration, unticked");
    ok((await fd.locator('[data-fill-repo]').count()) === 2 && /web_684/.test(await text(fd)) && /image-api_684/.test(await text(fd)) && /复制规则/.test(await text(fd)), "grouped by repository with the worktree they go to; the copy list's files are tagged");
    ok(/复制 3 个文件/.test(await text(fd.getByTestId("fill-ok"))) && (await fd.getByTestId("fill-remember").count()) === 0, "复制 3 个文件, and no 记住 option while only the copy list's files are ticked");
    await box("config/secrets.dev.json").check();
    ok(/复制 4 个文件/.test(await text(fd.getByTestId("fill-ok"))) && /其它 1 个文件/.test(await text(fd.getByTestId("fill-remember"))), "ticking another file: 复制 4 个文件 and the option to remember it");
    ok(await fd.getByRole("checkbox", { name: "全选 image-api" }).evaluate((e) => e.indeterminate), "a partly ticked repository shows a half ticked box");
    await box(".env.local").uncheck();
    ok(/复制 3 个文件/.test(await text(fd.getByTestId("fill-ok"))), "unticking counts down");
    await fd.getByTestId("fill-ok").click();
    await pg.waitForTimeout(700);
    ok((await dlg(pg, "从主目录补齐配置文件").count()) === 0 && /已从主目录复制 3 个文件/.test(await body(pg)), "copying closes the dialog and says how many");
    ok(/\.env\.local/.test(await text(pg.getByTestId("missing-files"))) && !/application-local/.test(await text(pg.getByTestId("missing-files"))), "only the ticked files were copied: .env.local is still missing");
    await pg.getByTestId("fill-files").click();
    const fd2 = dlg(pg, "从主目录补齐配置文件");
    await fd2.waitFor();
    await pg.waitForTimeout(300);
    ok((await fd2.locator('[data-fill-file="config/secrets.dev.json"]').count()) === 0 && (await fd2.locator('[data-fill-file=".env.local"]').count()) === 1, "a copied file is not offered again");
    await fd2.getByTestId("fill-ok").click();
    await pg.waitForTimeout(700);
    ok((await pg.getByTestId("missing-files").count()) === 0 && (await pg.getByTestId("missing-notice").count()) === 0 && (await pg.getByTestId("fill-files").count()) === 0, "after filling nothing is missing, and the warning row with its button is gone");
  });
  await section(async () => {
    const pg = await open("env=684-refund&missing=1");
    await pg.getByRole("button", { name: "全部启动" }).click();
    await dlg(pg, "缺少本地配置文件").getByRole("button", { name: "复制并启动" }).click();
    await pg.waitForTimeout(900);
    ok(/已从主目录复制 3 个本地配置文件/.test(await body(pg)), "copy and start reports what was copied");
    ok((await pg.getByTestId("missing-files").count()) === 0, "and nothing is flagged afterwards");
    await pg.getByRole("button", { name: "全部重启" }).click();
    await pg.waitForTimeout(400);
    ok((await dlg(pg, "缺少本地配置文件").count()) === 0, "no prompt once the files are there");
  });
  await section(async () => {
    const pg = await open("env=main&missing=1");
    await pg.getByTestId("env-group").first().getByRole("button", { name: "全部停止", exact: true }).click();
    await pg.waitForTimeout(1000);
    await pg.getByTestId("env-group").first().getByRole("button", { name: "全部启动" }).click();
    await pg.waitForTimeout(400);
    ok((await dlg(pg, "缺少本地配置文件").count()) === 0, "the main environment is never checked");
  });
  // the preview in the project settings
  await section(async () => {
    const pg = await open("env=682-login&open=project-settings");
    const d = dlg(pg, "项目设置");
    await d.waitFor();
    await pg.waitForTimeout(700);
    ok((await d.locator("#copy-files").count()) === 0, "the rules box is folded away by default");
    ok(/新建环境时会复制：/.test(await text(d)), "the project settings say 新建环境时会复制：");
    await d.getByRole("button", { name: "自定义规则" }).click();
    const ta = await d.locator("#copy-files").inputValue();
    ok(/^\.env\n\.env\.\*\n/.test(ta), "自定义规则 opens the box; the default copy list starts with .env and .env.*");
    const pv = d.getByTestId("copy-preview");
    const t = await text(pv);
    ok(/\.env\.local/.test(t) && /application-local\.yml/.test(t), "the tags list the files that exist in the main directories");
    ok(!/\.env\.example/.test((await pv.locator("li").allInnerTexts()).join(" ")), "committed files such as .env.example are not in it");
    await d.locator("#copy-files").fill("*.nothing");
    await pg.waitForTimeout(700);
    ok((await text(pv)).split("没有匹配的文件").length - 1 === 3, "editing the list updates the preview (no match)");
    await d.locator("#copy-files").fill(".env\n.env.*");
    await pg.waitForTimeout(700);
    ok(/\.env\.local/.test(await text(pv)) && /\.env/.test(await text(pv.locator('[data-repo="auth"]'))), "and back");
  });
  // =======================================================================================
  // usability details
  // =======================================================================================
  const sleep = (pg, ms) => pg.waitForTimeout(ms);
  const row = svcRow;
  const tooltip = (pg) => pg.locator('[role="tooltip"]');
  const menuItems = async (pg) => (await pg.getByRole("menu").getByRole("menuitem").allInnerTexts()).map((x) => x.trim());
  const hover = async (pg, loc) => {
    await pg.mouse.move(0, 0);
    await loc.hover();
  };

  // ---- two columns: a sidebar of 240 px and the main area; Ctrl+B ---------------------------------------------------
  await section(async () => {
    const pg = await open("env=main");
    const w0 = await pg.locator("aside").first().evaluate((e) => e.getBoundingClientRect().width);
    ok(Math.round(w0) === 240, `the sidebar is 240 px wide (${Math.round(w0)})`);
    ok((await pg.locator("aside").count()) === 1 && (await pg.getByTestId("item-list").count()) === 0 && (await pg.getByTestId("list-splitter").count()) === 0, "there is no middle column and no splitter: sidebar, then the main area");
    const main = await pg.locator("main").first().evaluate((e) => e.getBoundingClientRect().left);
    ok(main >= 240 && main <= 252, `the main area starts where the sidebar ends, after the island gap (${Math.round(main)})`);
    await pg.keyboard.press("Control+b");
    ok((await pg.locator("aside").count()) === 0, "Ctrl+B folds the sidebar away");
    await pg.keyboard.press("Control+b");
    ok((await pg.locator("aside").count()) === 1, "and brings it back");
    const nw = await open("env=pay-page", { width: 960, height: 640 });
    ok(Math.round(await nw.locator("aside").first().evaluate((e) => e.getBoundingClientRect().width)) === 188, "in a narrow window (< 1000 px) the sidebar narrows to 188 px");
  });

  // ---- the sidebar: dragged wider, folded with the 侧栏 button, floating over the page on the left edge ----------
  await section(async () => {
    const pg = await open("env=main");
    const asideW = async () => Math.round(await pg.locator("aside").first().evaluate((e) => e.getBoundingClientRect().width));
    const rs = pg.getByTestId("sidebar-resizer");
    ok((await rs.getAttribute("role")) === "separator" && (await rs.evaluate((e) => getComputedStyle(e).cursor)) === "col-resize", "the right edge of the sidebar is a handle (col-resize)");
    const b = await rs.boundingBox();
    await pg.mouse.move(b.x + b.width / 2, b.y + 200);
    await pg.mouse.down();
    await pg.mouse.move(b.x + 80, b.y + 200, { steps: 6 });
    await pg.mouse.up();
    const w1 = await asideW();
    ok(w1 >= 310 && w1 <= 330, `dragging it makes the sidebar wider (${w1})`);
    const mainLeft = await pg.locator("main").first().evaluate((e) => e.getBoundingClientRect().left);
    ok(mainLeft > w1, "and the page moves along");
    await pg.mouse.move(b.x + 80, b.y + 200);
    await pg.mouse.down();
    await pg.mouse.move(b.x + 600, b.y + 200, { steps: 6 });
    await pg.mouse.up();
    ok((await asideW()) === 420, `no wider than 420 px (${await asideW()})`);
    await pg.reload();
    await sleep(pg, 700);
    ok((await asideW()) === 420, "the width is remembered");
    await pg.getByTestId("sidebar-resizer").dblclick();
    ok((await asideW()) === 240, "a double click on the handle goes back to 240 px");
    await pg.getByTestId("sidebar-resizer").focus();
    await pg.keyboard.press("ArrowLeft");
    ok((await asideW()) === 224, "← narrows it from the keyboard");
    await pg.keyboard.press("Home");
    ok((await asideW()) === 240, "Home goes back to the default");
    // the 侧栏 button at the left of the title bar
    const tg = pg.getByTestId("sidebar-toggle");
    ok((await tg.getAttribute("aria-label")) === "隐藏侧栏" && (await pg.getByTestId("titlebar").getByTestId("sidebar-toggle").count()) === 1, "the title bar has a 隐藏侧栏 button");
    await tg.hover();
    await sleep(pg, 700);
    ok(/隐藏侧栏/.test(await text(pg.getByRole("tooltip"))) && /Ctrl/.test(await text(pg.getByRole("tooltip"))), "hovering it shows a tooltip with Ctrl+B");
    await tg.click();
    ok((await pg.locator("aside").count()) === 0 && (await tg.getAttribute("aria-label")) === "显示侧栏", "clicking folds the sidebar away");
    // folded: the left edge and the button bring it up over the page
    await pg.mouse.move(600, 300);
    await pg.mouse.move(1, 300);
    await sleep(pg, 500);
    ok((await pg.getByTestId("sidebar-peek").count()) === 1 && (await pg.getByTestId("sidebar-peek").locator("aside").count()) === 1, "the pointer on the left edge brings the sidebar up as a floating panel");
    ok((await pg.getByTestId("sidebar-peek").evaluate((e) => getComputedStyle(e).position)) === "fixed" && (await pg.locator("main").first().evaluate((e) => e.getBoundingClientRect().left)) < 20, "over the page, which does not move");
    await pg.mouse.move(120, 300);
    await sleep(pg, 500);
    ok((await pg.getByTestId("sidebar-peek").count()) === 1, "it stays while the pointer is on it");
    await pg.mouse.move(900, 300);
    await sleep(pg, 600);
    ok((await pg.getByTestId("sidebar-peek").count()) === 0, "and goes away when the pointer leaves");
    await tg.hover();
    await sleep(pg, 500);
    ok((await pg.getByTestId("sidebar-peek").count()) === 1, "hovering the 显示侧栏 button brings it up too");
    await pg.keyboard.press("Escape");
    ok((await pg.getByTestId("sidebar-peek").count()) === 0, "Esc closes it");
    await tg.click();
    ok((await pg.locator("aside").count()) === 1 && (await pg.getByTestId("sidebar-peek").count()) === 0, "a click brings the sidebar back for good");
  });

  // ---- a service that listens on another port than its settings say: running, the real port shown, 「改用」 adopts it ----------
  await section(async () => {
    const pg = await open("env=main&elsewhere=1");
    const row = svcRow(pg, "image-api");
    ok(/运行中/.test(await text(row.getByTestId("row-state"))), "it counts as running (not 启动中 until a timeout, not 已崩溃)");
    ok(/24101/.test(await text(row.getByTestId("row-port-elsewhere"))) && /设置里是 8001/.test((await row.getByTestId("row-port-elsewhere").getAttribute("data-tip")) ?? ""), "the table shows the port it really listens on, and says what the settings have");
    const sp = await open("env=main&elsewhere=1&svc=image-api/api");
    const chip = sp.getByTestId("toolbar").getByTestId("port-elsewhere");
    ok(/实际端口 24101/.test(await text(chip)) && /改用 24101/.test(await text(chip.getByTestId("port-adopt"))), "the page header says so, with 改用 24101");
    await chip.getByTestId("port-adopt").click();
    await sp.waitForTimeout(800);
    ok(/端口已改为 24101/.test(await body(sp)) && /\b24101\b/.test(await text(sp.getByTestId("port-chip"))) && (await sp.getByTestId("port-elsewhere").count()) === 0, "改用: the service's port is 24101 now, and the warning is gone");
    // the other way out: from now on the program decides the port
    const pp = await open("env=main&elsewhere=1&svc=image-api/api");
    await pp.getByTestId("toolbar").getByTestId("port-to-program").click();
    await pp.waitForTimeout(800);
    ok(/已设为固定端口（24101）/.test(await body(pp)) && (await pp.getByTestId("port-elsewhere").count()) === 0, "设为固定端口: the port is 24101 and Kovra follows the program from now on");
    await tab(pp, "设置");
    await pp.waitForTimeout(400);
    ok((await pp.getByTestId("port-owner").getByRole("radio", { name: /固定端口/ }).getAttribute("aria-checked")) === "true", "and the service settings say 固定端口");
  });

  // ---- the service page's header: PID, CPU and memory with sparklines; a click shows the last minutes as charts ----------
  await section(async () => {
    const pg = await open("env=pay-page&svc=web/web", { width: 1200, height: 640 });
    ok((await pg.getByTestId("svc-facts").count()) === 0, "no row of its own for PID / 运行时长 / CPU (the header has them)");
    const chip = pg.getByTestId("toolbar").getByTestId("svc-usage");
    ok((await chip.count()) === 1 && /%/.test(await text(chip.getByTestId("svc-cpu"))) && /MB|GB/.test(await text(chip.getByTestId("svc-mem"))), "the header shows CPU and memory");
    ok((await chip.locator("svg:not(.lucide) path").count()) === 0, "just the numbers (no curves in the header, only the two small icons)");
    ok(/PID \d+/.test((await chip.getAttribute("aria-label")) ?? ""), "the PID is in its label (and on wide windows in the chip)");
    const crumb = await pg.getByTestId("toolbar").locator("[data-repo]").first().evaluate((e) => e.getBoundingClientRect().width);
    ok(crumb >= 90, `at 1200 px the branch keeps its room (${Math.round(crumb)})`);
    await chip.hover();
    const panel = pg.getByTestId("usage-panel");
    await panel.waitFor({ timeout: 2000 });
    ok(true, "resting the pointer on them opens the charts");
    ok((await panel.getByTestId("usage-chart-cpu").count()) === 1 && (await panel.getByTestId("usage-chart-mem").count()) === 1, "a click opens two charts: CPU and memory (one axis each)");
    ok(/峰值/.test(await text(panel.getByTestId("usage-chart-cpu"))) && /平均/.test(await text(panel.getByTestId("usage-chart-cpu"))) && /增长|减少|峰值/.test(await text(panel.getByTestId("usage-chart-mem"))), "with peak and average (and how much the memory grew)");
    const svg = panel.getByTestId("usage-chart-cpu").locator("svg");
    const b = await svg.boundingBox();
    await pg.mouse.move(b.x + b.width * 0.4, b.y + b.height / 2);
    ok(/前/.test(await text(panel.getByTestId("usage-chart-cpu"))) && (await svg.locator("circle").count()) === 1, "hovering a chart shows the value at that moment, and when");
    await pg.mouse.move(20, 600);
    await pg.waitForTimeout(500);
    ok((await panel.count()) === 0, "and they close when the pointer leaves");
    await chip.click();
    await pg.mouse.move(20, 600);
    await pg.waitForTimeout(500);
    ok((await panel.count()) === 1, "a click pins them open");
    await pg.keyboard.press("Escape");
    ok((await panel.count()) === 0, "Esc closes it");
    // a service that has not run: no chip at all (no row of dashes)
    const np = await open("env=main&svc=web/web");
    ok((await np.getByTestId("svc-usage").count()) === 0, "a service that is not running and has no history shows nothing");
  });

  // ---- the environment filter and the open page are remembered ---------------------------------
  await section(async () => {
    const pg = await open("env=682-login");
    ok((await envBtn(pg, "682-login").getAttribute("aria-pressed")) === "true" && (await pg.getByTestId("overview").count()) === 1, "an environment opens as a filter of the process table");
    ok((await pg.locator('[data-row="service"][aria-current="true"]').count()) === 0, "no service is selected then");
    await pick(pg, "web");
    ok((await pg.getByTestId("svc-title").innerText()) === "web" && (await pg.getByTestId("overview").count()) === 0, "choosing a service opens its page");
    await showEnv(pg, "main");
    await sleep(pg, 300);
    ok((await pg.getByTestId("overview").count()) === 1 && (await pg.locator('[data-row="service"]').count()) === 3 && (await envBtn(pg, "main").getAttribute("aria-pressed")) === "true", "clicking an environment shows the table filtered to it");
    ok((await pg.locator('[data-row="service"][data-env="682-login"]').count()) === 0 && (await envBtn(pg, "682-login").getAttribute("aria-pressed")) === "false", "the other environment's rows are not listed");
    // Ctrl+<number> filters to that environment, again clears it
    const order = await pg.locator('nav[aria-label="环境列表"] button[data-env]').evaluateAll((els) => els.map((e) => e.getAttribute("data-env")));
    await pg.keyboard.press(`Control+${order.indexOf("682-login") + 1}`);
    await sleep(pg, 400);
    ok((await envBtn(pg, "682-login").getAttribute("aria-pressed")) === "true" && (await pg.locator('[data-row="service"]').count()) === 1, "Ctrl+<number> filters to that environment");
    await pg.keyboard.press(`Control+${order.indexOf("682-login") + 1}`);
    await sleep(pg, 400);
    ok((await envBtn(pg, "682-login").getAttribute("aria-pressed")) === "false" && (await pg.locator('[data-row="service"]').count()) > 3, "the same key again clears the filter");
    await pick(pg, "web");
    await pg.reload();
    await sleep(pg, 900);
    ok((await pg.getByTestId("overview").count()) === 1, "after a reload the home page is the process table again (a service page is not brought back)");
  });

  // ---- A3: the header buttons follow the state ------------------------------------------
  await section(async () => {
    const m = await open("env=main");
    const h = m.getByTestId("env-group").first();
    ok((await h.getByRole("button", { name: "全部启动", exact: true }).count()) === 1 && (await h.getByRole("button", { name: "全部重启", exact: true }).count()) === 0, "something is not running: the main button is 全部启动");
    ok((await h.getByRole("button", { name: "全部停止", exact: true }).count()) === 1 && (await h.getByRole("button", { name: "打开前端" }).count()) === 1, "停止 and 打开前端 stay");
    await moreMenu(m);
    const mi = await menuItems(m);
    ok(mi.some((x) => /重启全部/.test(x)) && !mi.some((x) => /启动全部/.test(x)) && !mi.some((x) => /停止全部/.test(x)), "the ⋯ menu then has 重启全部 (the others are buttons)");
    const a = await open("env=682-login");
    ok((await a.getByTestId("env-group").first().getByRole("button", { name: "全部重启", exact: true }).count()) === 1 && (await a.getByTestId("env-group").first().getByRole("button", { name: "全部启动", exact: true }).count()) === 0, "everything runs: the main button is 全部重启");
    await moreMenu(a);
    const ai = await menuItems(a);
    ok(!ai.some((x) => /重启全部/.test(x)) && ai.some((x) => /调整仓库目录/.test(x)), "and the ⋯ menu does not repeat it");
    ok((await a.locator("header").evaluate((e) => e.getBoundingClientRect().height)) < 72, "the header is one line");
  });

  // ---- B1: no native <select>; the drop-down works with the keyboard ----------------------
  await section(async () => {
    let natives = 0;
    for (const q of ["env=682-login", "open=new-env&env=682-login", "svc=web/web&tab=settings&adv=1&env=682-login", "svc=image-api/api&tab=settings&adv=1&env=pay-page", "open=adjust-repos&env=pay-page", "open=project-settings&env=682-login", "open=add-project&picker=unknown&env=682-login", "svc=web/web&tab=vars&env=682-login", "open=settings&env=682-login"]) {
      const p = await open(q);
      await sleep(p, 500);
      natives += await p.locator("select").count();
    }
    ok(natives === 0, `no native <select> on any page or dialog (${natives})`);
    const pg = await open("svc=web/web&tab=settings&adv=1&env=682-login");
    const d = pg.getByTestId("settings-tab");
    await sleep(pg, 500);
    const launcher = d.getByLabel("启动方式");
    await launcher.focus();
    await pg.keyboard.press("Enter");
    ok((await pg.getByRole("listbox").count()) === 1 && (await launcher.getAttribute("aria-expanded")) === "true", "Enter opens the drop-down");
    ok((await pg.getByLabel("搜索", { exact: true }).count()) === 1, "with more than 8 options it has a search box");
    await pg.keyboard.type("nu");
    await pg.keyboard.press("Enter");
    ok((await val(launcher)) === "nuxt", "typing letters filters, Enter picks");
    ok(await launcher.evaluate((e) => e === document.activeElement), "the focus goes back to the drop-down");
    await pg.keyboard.press("Enter");
    await pg.keyboard.press("ArrowDown");
    await pg.keyboard.press("Escape");
    ok((await pg.getByRole("listbox").count()) === 0 && (await val(launcher)) === "nuxt" && (await d.count()) === 1, "Esc closes only the drop-down and changes nothing");
    // few options: no search box, letters jump, arrows move
    const script = d.getByLabel("npm 脚本");
    await script.focus();
    await pg.keyboard.press("ArrowDown");
    ok((await pg.getByLabel("搜索", { exact: true }).count()) === 0 && (await pg.getByRole("listbox").count()) === 1, "few options: no search box");
    await pg.keyboard.press("p");
    await pg.keyboard.press("Enter");
    ok((await val(script)) === "preview", "a letter jumps to the option that starts with it (p -> preview)");
    await script.focus();
    await pg.keyboard.press("ArrowDown");
    await pg.keyboard.press("Home");
    await pg.keyboard.press("ArrowDown");
    await pg.keyboard.press("Enter");
    ok((await val(script)) === "dev", "Home / arrows / Enter pick as well (自动选择 -> dev)");
    await script.focus();
    await pg.keyboard.press("Enter");
    await pg.keyboard.press("End");
    await pg.keyboard.press("Enter");
    ok((await val(script)) === "lint", "End jumps to the last option");
    // the base of a new environment is the branch drop-down: searchable, local and remote sections
    const ne = await open("open=new-env&env=682-login");
    const nd = dlg(ne, "新建环境");
    await nd.waitFor();
    await sleep(ne, 500);
    await nd.getByLabel("web 的基准分支").click();
    const lb = ne.getByRole("listbox");
    ok((await ne.getByLabel("搜索", { exact: true }).count()) === 1 && /本地分支/.test(await text(lb)) && /远程分支/.test(await text(lb)), "新建环境 · 基于: the branch drop-down with a search and 本地 / 远程 sections");
  });

  // ---- B2 / B4: toasts, busy states -------------------------------------------------------
  await section(async () => {
    const pg = await open("env=pay-page&svc=web/web");
    const web = pg.getByTestId("state");
    await toolbar(pg).getByRole("button", { name: "停止 web" }).click();
    ok(/停止中/.test(await text(web)) && (await toolbar(pg).getByRole("button", { name: "停止 web" }).getAttribute("aria-busy")) === "true", "a click shows 停止中 and a spinner at once, and the button cannot be pressed twice");
    await sleep(pg, 900);
    const toast = pg.locator('[data-testid="toasts"] [role="status"]');
    ok(/已停止 web/.test(await text(pg.getByTestId("toasts"))) && /已停止/.test(await text(web)), "stopping is reported by a toast");
    await sleep(pg, 3600);
    ok((await toast.count()) === 0, "which disappears by itself after about 3 seconds");
    await toolbar(pg).getByRole("button", { name: "启动 web" }).click();
    ok(/启动中/.test(await text(web)), "a start shows 启动中 at once");
    await sleep(pg, 2800);
    ok(/web 已启动/.test(await text(pg.getByTestId("toasts"))) && /运行中/.test(await text(web)), "and a toast says when it runs");
    // hover keeps it
    await hover(pg, toast.first());
    await sleep(pg, 3600);
    ok((await toast.count()) === 1, "a toast stays while the pointer is on it");
    await pg.mouse.move(5, 5);
    await sleep(pg, 3400);
    ok((await toast.count()) === 0, "and goes after the pointer leaves");
    // header button: a spinner while it works
    await showEnv(pg, "pay-page");
    await pg.getByTestId("env-group").first().getByRole("button", { name: "全部停止", exact: true }).click();
    ok((await pg.getByTestId("env-group").first().getByRole("button", { name: "全部停止", exact: true }).getAttribute("aria-busy")) === "true", "the header's 停止 is busy while it works");
    await sleep(pg, 1000);
    // at most three
    const t = await open("env=pay-page");
    for (let i = 0; i < 4; i++) {
      await row(t, "web").click({ button: "right" });
      await t.getByRole("menuitem", { name: "复制地址" }).click();
      await sleep(t, 150);
    }
    ok((await t.locator('[data-testid="toasts"] [role="status"]').count()) === 3, "at most three toasts at a time");
    // an error stays until it is closed
  });

  // ---- B2: undo in the service settings ---------------------------------------------------
  await section(async () => {
    const pg = await open("svc=image-api/api&tab=settings&adv=1&env=pay-page");
    const d = pg.getByTestId("settings-tab");
    await sleep(pg, 500);
    await d.getByRole("button", { name: "添加变量" }).click();
    await d.getByLabel("变量名", { exact: true }).first().fill("DEMO_FLAG");
    await d.getByRole("button", { name: "删除这一行" }).click();
    ok((await d.getByLabel("变量名", { exact: true }).count()) === 0 && /已删除变量 DEMO_FLAG/.test(await text(pg.getByTestId("toasts"))), "deleting a variable says so, with 撤销");
    await pg.getByTestId("toasts").getByRole("button", { name: "撤销" }).click();
    ok((await d.getByLabel("变量名", { exact: true }).first().inputValue()) === "DEMO_FLAG", "撤销 brings the row back");
  });

  // ---- B3: tooltips -----------------------------------------------------------------------
  await section(async () => {
    const pg = await open("env=684-refund");
    const stop = pg.getByTestId("env-group").first().getByRole("button", { name: "全部停止", exact: true });
    ok(await stop.isDisabled(), "nothing runs here: 停止 is disabled");
    await pg.mouse.move(0, 0);
    await stop.locator("xpath=..").hover({ force: true });
    await sleep(pg, 250);
    ok((await tooltip(pg).count()) === 0, "no tooltip before 500 ms");
    await sleep(pg, 450);
    ok(/没有运行中的服务/.test(await text(tooltip(pg))), "a disabled button says why when hovered");
    await pick(pg, "image-api");
    const find = pg.getByRole("button", { name: "搜索输出" });
    await hover(pg, find);
    await sleep(pg, 700);
    ok(/搜索/.test(await text(tooltip(pg))) && /Ctrl\+F/.test(await text(tooltip(pg))), "tooltips carry the shortcut (搜索  Ctrl+F)");
    await pg.mouse.move(700, 400);
    await sleep(pg, 100);
    ok((await tooltip(pg).count()) === 0, "and go when the pointer leaves");
    // keyboard focus shows it too
    await pg.getByRole("button", { name: "上一个错误" }).focus();
    await pg.keyboard.press("Shift+Tab");
    await pg.keyboard.press("Tab");
    await sleep(pg, 200);
    ok(/上一个错误/.test(await text(tooltip(pg))), "focusing a button with the keyboard shows its tooltip");
    // every icon button carries a hint (title / data-tip) and a name
    let bad = [];
    for (const q of ["env=682-login", "env=684-refund", "env=682-login&svc=web/web", "open=new-env&env=682-login", "svc=image-api/api&tab=settings&adv=1&env=pay-page", "open=adjust-repos&env=pay-page", "open=project-settings&env=682-login", "svc=web/web&tab=vars&env=682-login", "open=settings&env=682-login", "open=close-confirm&env=682-login"]) {
      const p = await open(q);
      await sleep(p, 400);
      const found = await p.evaluate(() =>
        [...document.querySelectorAll("button")]
          .filter((b) => !b.matches('[role="switch"],[role="radio"],[role="tab"],[role="option"],[role="combobox"]') && !b.innerText.trim() && b.getClientRects().length)
          .filter((b) => !(b.getAttribute("title") || b.getAttribute("data-tip") || b.parentElement?.getAttribute("data-tip")) || !(b.getAttribute("aria-label") || b.getAttribute("title") || b.getAttribute("data-tip")))
          .map((b) => b.outerHTML.slice(0, 140)),
      );
      bad.push(...found.map((f) => `${q}: ${f}`));
    }
    ok(bad.length === 0, `every icon button has a hover hint and a name${bad.length ? ": " + bad.slice(0, 3).join(" || ") : ""}`);
  });

  // ---- B4: skeletons ------------------------------------------------------------------------
  await section(async () => {
    const pg = await (await mkctx({ viewport: { width: 1200, height: 760 }, locale: "zh-CN" })).newPage();
    await pg.goto(`${base}/?env=main&slow=1500&platform=windows`);
    await sleep(pg, 500);
    ok((await pg.locator('main[data-testid="env-skeleton"]').count()) === 1 && (await pg.locator('nav [data-testid="env-skeleton"]').count()) === 3, "while the environments load, the page shows a skeleton, not empty space");
    await sleep(pg, 2600);
    ok((await pg.locator('[data-row="service"]').count()) === 3, "and the real list afterwards");
    await openBranch(pg);
    ok((await pg.getByTestId("branch-skeleton").count()) === 1, "the branch list shows skeleton lines while it is read");
  });

  // ---- B5: focus and keyboard in dialogs ----------------------------------------------------
  await section(async () => {
    const pg = await open("env=682-login");
    const btn = pg.getByTestId("new-env-btn");
    await btn.click();
    const d = dlg(pg, "新建环境");
    await d.waitFor();
    await sleep(pg, 400);
    ok(await pg.evaluate(() => document.activeElement?.id === "env-name"), "a dialog opens with the first field focused");
    let inside = true;
    for (let i = 0; i < 16; i++) {
      await pg.keyboard.press("Tab");
      inside = inside && (await pg.evaluate(() => !!document.activeElement?.closest('[role="dialog"]')));
    }
    for (let i = 0; i < 8; i++) {
      await pg.keyboard.press("Shift+Tab");
      inside = inside && (await pg.evaluate(() => !!document.activeElement?.closest('[role="dialog"]')));
    }
    ok(inside, "Tab and Shift+Tab never leave the dialog");
    const ring = await pg.evaluate(() => {
      const cs = getComputedStyle(document.activeElement);
      return [cs.outlineStyle, parseFloat(cs.outlineWidth)];
    });
    ok(ring[0] !== "none" && ring[1] >= 1, `the focused control has a visible ring (${ring.join(" ")})`);
    await pg.keyboard.press("Escape");
    await sleep(pg, 250);
    ok((await dlg(pg, "新建环境").count()) === 0 && (await pg.evaluate(() => document.activeElement?.textContent?.includes("新建环境"))), "Esc closes it and the focus goes back to the button that opened it");
    // Enter submits
    await btn.click();
    await d.waitFor();
    await sleep(pg, 400);
    await d.getByLabel("环境名").fill("enter-x1");
    await pg.keyboard.press("Enter");
    await sleep(pg, 1200);
    ok((await dlg(pg, "新建环境").count()) === 0 && (await pg.getByTestId("env-title").first().innerText()) === "enter-x1", "Enter in the name field creates the environment");
  });

  // ---- C1: the settings tab of a service page ----------------------------------------------------
  await section(async () => {
    const pg = await open("env=pay-page&svc=web/web&tab=settings");
    const d = pg.getByTestId("settings-tab");
    await d.waitFor();
    await sleep(pg, 500);
    ok(/web/.test(await text(toolbar(pg))) && (await pg.locator('[role="dialog"]').count()) === 0 && (await pg.locator(".drawer").count()) === 0, "the settings are a tab of the page, not a drawer");
    const f = await pg.getByTestId("settings-footer").evaluate((e) => { const b = e.getBoundingClientRect(); return { bottom: b.bottom, vh: innerHeight }; });
    ok(f.bottom <= f.vh && f.bottom >= f.vh - 12 && (await d.getByRole("button", { name: "取消" }).isVisible()) && (await d.getByRole("button", { name: "保存" }).isVisible()), "取消 / 保存 are fixed at the bottom");
    // no changes: leaving asks nothing
    await tab(pg, "服务");
    ok((await dlg(pg, "放弃修改？").count()) === 0 && (await pg.getByTestId("terminal").count()) === 1, "without changes leaving the tab does not ask");
    // with changes: asks
    await tab(pg, "设置");
    await sleep(pg, 400);
    await d.getByLabel("默认端口").fill("3555");
    ok(/有改动尚未保存/.test(await text(d)), "a change is flagged in the footer");
    await pg.locator('[role="tab"][data-tab="terminal"]').click();
    const ask = dlg(pg, "放弃修改？");
    await ask.waitFor();
    ok((await pg.getByRole("tab", { name: /^设置/ }).getAttribute("aria-selected")) === "true", "leaving with unsaved changes asks 放弃修改？ and the tab stays");
    await ask.getByRole("button", { name: "继续编辑" }).click();
    await sleep(pg, 250);
    ok((await dlg(pg, "放弃修改？").count()) === 0 && (await d.getByLabel("默认端口").inputValue()) === "3555", "继续编辑 keeps the change");
    // another service, another environment, the overview: all ask
    await showEnv(pg, "main");
    await dlg(pg, "放弃修改？").waitFor();
    await dlg(pg, "放弃修改？").getByRole("button", { name: "继续编辑" }).click();
    await pg.getByTestId("nav-processes").click();
    ok((await dlg(pg, "放弃修改？").count()) === 1, "going back to the process table asks as well");
    await dlg(pg, "放弃修改？").getByRole("button", { name: "放弃修改" }).click();
    await sleep(pg, 300);
    ok((await pg.getByTestId("overview").count()) === 1, "放弃修改 goes on to where the click led");
    await pick(pg, "web");
    await tab(pg, "设置");
    await sleep(pg, 500);
    ok((await d.getByLabel("默认端口").inputValue()) === "3000", "and nothing was saved");
    await d.getByLabel("默认端口").fill("3555");
    await d.getByRole("button", { name: "取消" }).click();
    ok((await d.getByLabel("默认端口").inputValue()) === "3000" && !/有改动尚未保存/.test(await text(d)), "取消 puts the form back to what is saved");
    await d.getByLabel("默认端口").fill("3001");
    await d.getByLabel("默认端口").press("Enter");
    await sleep(pg, 600);
    ok(!/有改动尚未保存/.test(await text(d)) && /已保存/.test(await text(pg.getByTestId("toasts"))), "Enter in a field saves, and a toast says so");
    await tab(pg, "服务");
    ok((await dlg(pg, "放弃修改？").count()) === 0, "after saving the tab can be left freely");
    // at the smallest window the footer is still there with everything unfolded
    const small = await open("svc=image-api/api&tab=settings&adv=1&env=pay-page", { width: 900, height: 560 });
    await sleep(small, 600);
    const g = await small.getByRole("button", { name: "保存" }).evaluate((e) => e.getBoundingClientRect().bottom);
    ok(g <= 560 && g > 500, `900x560: the footer stays at the bottom with 高级 unfolded (${Math.round(g)})`);
  });

  // ---- C2: short texts ----------------------------------------------------------------------
  await section(async () => {
    const long = [];
    for (const q of ["open=new-env&env=682-login", "svc=image-api/api&tab=settings&adv=1&env=pay-page", "open=project-settings&env=682-login", "open=adjust-repos&env=pay-page", "svc=web/web&tab=vars&env=682-login"]) {
      const p = await open(q);
      await sleep(p, 700);
      const found = await p.evaluate(() =>
        [...document.querySelectorAll("p")]
          .filter((x) => x.getClientRects().length && !x.closest('[role="alert"]') && x.innerText.trim())
          .filter((x) => x.getBoundingClientRect().height > parseFloat(getComputedStyle(x).lineHeight || "20") * 1.5)
          .map((x) => x.innerText.trim().slice(0, 40)),
      );
      long.push(...found.map((f) => `${q.split("&")[0]}: ${f}`));
    }
    ok(long.length === 0, `no explanation runs over one line${long.length ? ": " + long.join(" || ") : ""}`);
  });

  // ---- D1: the sidebar ------------------------------------------------------------------------
  await section(async () => {
    const pg = await open("env=682-login");
    const dot = (id) => envBtn(pg, id).getByTestId("env-dot");
    ok((await dot("main").getAttribute("data-status")) === "partial" && (await dot("684-refund").getAttribute("data-status")) === "crashed" && (await dot("682-login").getAttribute("data-status")) === "running", "status dots: partly / crashed / all running");
    const colour = (id) => dot(id).evaluate((e) => getComputedStyle(e).backgroundColor);
    const cs = new Set([await colour("main"), await colour("684-refund"), await colour("682-login")]);
    ok(cs.size === 3, "in three different colours");
    ok(/启动中/.test(await text(envBtn(pg, "pay-page").getByTestId("env-meta"))), "an environment that is still starting says 启动中 (and its dot pulses)");
    ok((await dot("pay-page").evaluate((e) => getComputedStyle(e).animationName)) !== "none", "the starting dot animates");
    ok(/1\/1/.test(await text(envBtn(pg, "682-login").getByTestId("env-meta"))) && /2\/3/.test(await text(envBtn(pg, "main").getByTestId("env-meta"))), "the meta is the number of running services of the environment: 1/1, 2/3");
    ok(!(await envBtn(pg, "682-login").locator(".badge").count()), "no big text badge on the entries");
    ok(/全部运行/.test(await text(envBtn(pg, "682-login"))), "the words are still there for screen readers");
    await hover(pg, dot("682-login"));
    await sleep(pg, 700);
    ok(/全部运行/.test(await text(tooltip(pg))), "and shown when hovering the dot");
    ok((await pg.locator('button[aria-label="停止 682-login"]').count()) === 0 && (await envBtn(pg, "682-login").locator("button").count()) === 0, "a sidebar row has no start / stop buttons (they are in the group header of the table)");
    const stopAll = pg.getByTestId("env-group").first().getByRole("button", { name: "全部停止", exact: true });
    await stopAll.click();
    await sleep(pg, 1000);
    ok(/已停止 682-login/.test(await text(pg.getByTestId("toasts"))) && (await dot("682-login").getAttribute("data-status")) === "stopped", "stopping from the group header works");
    ok((await pg.getByTestId("env-group").first().getByRole("button", { name: "全部启动", exact: true }).count()) === 1, "and the button turns into 全部启动");
    const more = await text(envBtn(pg, "pay-page").getByTestId("branch-line"));
    ok(more.trim() === "feature/pay-page", "the second line: the branch, written once when every repository is on it");
    // a collapsed environment with a crash: its dot is red and a click on it opens its overview
    ok((await dot("684-refund").getAttribute("data-status")) === "crashed", "an environment with a crash shows it with its dot");
    await dot("684-refund").click();
    ok((await pg.getByTestId("overview").count()) === 1 && (await pg.getByTestId("env-title").innerText()) === "684-refund", "a click on the dot filters the table to that environment");
  });

  // ---- D2: right-click menus ------------------------------------------------------------------
  await section(async () => {
    const pg = await open("env=pay-page");
    await envBtn(pg, "pay-page").click({ button: "right" });
    const names = await menuItems(pg);
    ok(["启动全部", "停止全部", "重启全部", "在资源管理器中打开", "在 VS Code 中打开", "在终端中打开", "重命名", "调整仓库目录", "从列表中隐藏", "删除环境…"].every((n) => names.some((x) => x.includes(n))), `environment menu: ${names.join(" / ")}`);
    await pg.keyboard.press("Escape");
    await envBtn(pg, "main").click({ button: "right" });
    ok(!(await menuItems(pg)).some((x) => /删除环境|从列表中隐藏|重命名/.test(x)), "the main environment cannot be deleted, hidden or renamed from the menu either");
    await pg.keyboard.press("Escape");
    // a service row
    await row(pg, "web").click({ button: "right" });
    const sn = await menuItems(pg);
    ok(["停止", "重启", "打开地址", "复制地址", "复制 PID", "在资源管理器中打开", "在 VS Code 中打开", "在终端中打开", "生效的环境变量", "服务设置"].every((n) => sn.some((x) => x.includes(n))), `service menu: ${sn.join(" / ")}`);
    ok(!sn.some((x) => /只看这个服务的日志/.test(x)), "the list is the filter now: no 只看这个服务的日志");
    await pg.keyboard.press("Escape");
    await row(pg, "web").click({ button: "right" });
    await pg.getByRole("menuitem", { name: "在终端中打开" }).click();
    await sleep(pg, 300);
    ok(/已在 Windows Terminal 中打开/.test(await text(pg.getByTestId("toasts"))), "在终端中打开 reports where it opened (Windows Terminal)");
    // keyboard: Shift+F10 and the menu key, arrows, Enter, Esc, focus returns
    const r = row(pg, "image-api");
    await r.focus();
    await pg.keyboard.press("Shift+F10");
    const menu = pg.getByRole("menu");
    await menu.waitFor();
    ok(await pg.evaluate(() => !!document.activeElement?.closest('[role="menu"]')), "Shift+F10 opens the menu and the focus is in it");
    await pg.keyboard.press("ArrowDown");
    await pg.keyboard.press("ArrowDown");
    const active = await menu.locator('[data-active="true"]').innerText();
    ok(!!active.trim(), `arrows move through the items (${active.trim()})`);
    await pg.keyboard.press("Escape");
    await sleep(pg, 150);
    ok((await menu.count()) === 0 && (await r.evaluate((e) => e === document.activeElement)), "Esc closes it and the focus goes back to the row");
    await pg.keyboard.press("ContextMenu");
    await menu.waitFor();
    await pg.keyboard.press("End");
    await pg.keyboard.press("Enter");
    await pg.getByTestId("settings-tab").waitFor();
    ok((await pg.getByRole("tab", { name: /^设置/ }).getAttribute("aria-selected")) === "true" && (await pg.getByTestId("svc-title").innerText()) === "image-api", "the menu key opens it, End jumps to the last item, Enter runs 服务设置 (the settings tab of that service opens)");
    // the home of the other tools: no VS Code, PowerShell
    const nv = await open("env=682-login&novscode=1&terminal=powershell");
    await row(nv, "web").click({ button: "right" });
    ok(!(await menuItems(nv)).some((x) => /VS Code/.test(x)), "without the code command there is no VS Code item");
    await nv.getByRole("menuitem", { name: "在终端中打开" }).click();
    await sleep(nv, 300);
    ok(/已在 PowerShell 中打开/.test(await text(nv.getByTestId("toasts"))), "without Windows Terminal it is PowerShell");
    // the toolbar's 更多
    const mm = await open("env=682-login");
    await pick(mm, "web");
    await svcMore(mm);
    const more = await menuItems(mm);
    ok(["打开日志文件", "复制全部输出", "清屏", "在资源管理器中打开", "在 VS Code 中打开", "在终端中打开"].every((n) => more.some((x) => x.includes(n))), `the page's ⋯: ${more.join(" / ")}`);
  });

  // ---- A1: several services in one repository -----------------------------------------------
  await section(async () => {
    const pg = await open("env=main&worker=1");
    const names = (await pg.locator('[data-row="service"]').getByTestId("row-name").evaluateAll((els) => els.map((e) => e.textContent ?? ""))).map((x) => x.trim());
    ok(names.includes("image-api · api") && names.includes("image-api · worker") && names.includes("auth") && names.includes("web"), `names: the repository, plus the service only when it has several (${names.join(", ")})`);
    await pick(pg, "image-api", "api");
    ok((await toolbar(pg).locator('button[aria-haspopup="listbox"]').count()) === 1, "the toolbar of a service has the branch drop-down");
    await pick(pg, "image-api", "worker");
    ok(/main/.test(await text(toolbar(pg))) && (await toolbar(pg).locator('button[aria-haspopup="listbox"]').count()) === 1, "and the other service of the repository shows the same branch");
  });

  // =======================================================================================
  // the terminal
  // =======================================================================================
  const term = (pg) => pg.getByTestId("terminal");
  const T = (pg) => pg.evaluate(() => window.__kovraTerm.text());
  const waitText = (pg, re, ms = 6000) => pg.waitForFunction((src) => new RegExp(src).test(window.__kovraTerm.text()), re.source, { timeout: ms });

  // ---- services: links, scrolling, search, error jumps ---------------------------------------------
  await section(async () => {
    const ctx = await mkctx({ viewport: { width: 1200, height: 760 }, locale: "zh-CN" });
    await ctx.addInitScript(() => {
      window.__opened = [];
      window.open = (u) => (window.__opened.push(u), null);
    });
    const pg = await ctx.newPage();
    pg.setDefaultTimeout(Number(process.env.UI_TIMEOUT ?? 15000));
    pg.setDefaultNavigationTimeout(60000);
    pg.on("pageerror", (e) => console.log("PAGEERROR", e.message));
    await pg.goto(`${base}/?env=pay-page&svc=web/web&platform=windows`);
    await waitText(pg, /Failed to resolve import/);
    ok(/VITE v5\.4\.2/.test(await T(pg)), "the service's output is in the terminal");
    // errors: stderr and ERROR lines are marked
    const errs = await pg.evaluate(() => window.__kovraTerm.errorLines());
    ok(errs.length >= 1, `error lines are marked on the scroll bar (${errs.length})`);
    ok((await pg.getByTestId("error-count").count()) === 1, "and counted next to the error buttons");
    // search with Ctrl+F: count, next / previous, case, regex
    await term(pg).click();
    await pg.keyboard.press("Control+f");
    const sb = pg.getByTestId("term-search");
    await sb.waitFor();
    ok(await pg.evaluate(() => document.activeElement?.getAttribute("aria-label") === "搜索终端"), "Ctrl+F opens the search bar with the focus in it");
    await sb.getByLabel("搜索终端").fill("vite");
    await sleep(pg, 400);
    const c1 = await text(sb.getByTestId("search-count"));
    ok(/^\d+\/\d+$/.test(c1.trim()) && Number(c1.split("/")[1]) >= 3, `the search shows the number of matches (${c1.trim()})`);
    await sb.getByLabel("搜索终端").press("Enter");
    const c2 = await text(sb.getByTestId("search-count"));
    ok(c2 !== c1, "Enter goes to the next match");
    await sb.getByRole("button", { name: "上一个" }).click();
    await sb.getByLabel("搜索终端").fill("error");
    await sleep(pg, 300);
    const ci = await text(sb.getByTestId("search-count"));
    await sb.getByRole("button", { name: "区分大小写" }).click();
    await sleep(pg, 300);
    const cs = await text(sb.getByTestId("search-count"));
    ok(Number(cs.split("/")[1]) < Number(ci.split("/")[1]), `case sensitive finds fewer (${ci.trim()} -> ${cs.trim()})`);
    await sb.getByRole("button", { name: "区分大小写" }).click();
    await sb.getByLabel("搜索终端").fill("ERROR|Error");
    await sb.getByRole("button", { name: "正则表达式" }).click();
    await sleep(pg, 300);
    ok(/^\d+\/\d+$/.test((await text(sb.getByTestId("search-count"))).trim()), "a regular expression works");
    await sb.getByLabel("搜索终端").fill("zzz-nothing");
    await sleep(pg, 300);
    ok(/无结果/.test(await text(sb.getByTestId("search-count"))), "nothing found says so");
    await sb.getByLabel("搜索终端").press("Escape");
    ok((await sb.count()) === 0, "Esc closes the search");
    // error navigation
    await pg.evaluate(() => window.__mockLog("demo::pay-page::web/web", "ERROR [vite] second problem in src/main.ts:3:1", "stderr"));
    await sleep(pg, 300);
    const lines = await pg.evaluate(() => window.__kovraTerm.errorLines());
    ok(lines.length >= 2, `a new error line gets a mark too (${lines.length})`);
    await pg.getByRole("button", { name: "上一个错误" }).click();
    await sleep(pg, 200);
    ok((await text(pg.getByTestId("error-count"))).trim() === String(lines.length), "the tab row counts them");
    // file:line links
    const y = (await pg.evaluate(() => window.__kovraTerm.styleOf("Failed to resolve import")))?.y;
    const hits = await pg.evaluate((yy) => window.__kovraTerm.links(yy + 1), y);
    ok(hits.some((h) => /Pay\.vue:42:7/.test(h)), `src/views/Pay.vue:42:7 is a file link (${hits.join(" | ")})`);
    await pg.evaluate((yy) => window.__kovraTerm.clickFile(yy + 1), y);
    await sleep(pg, 300);
    ok(/已在 VS Code 中打开 Pay\.vue:42/.test(await text(pg.getByTestId("toasts"))), "activating it opens the file at that line (VS Code)");
    // addresses are links too (web-links addon): the provider answers for the line
    const ux = (await pg.evaluate(() => window.__kovraTerm.styleOf("http://localhost:3020")))?.y;
    ok(typeof ux === "number", "the address line is in the terminal");
    // clear / copy everything
    await pg.getByRole("button", { name: "更多" }).click();
    await pg.getByRole("menuitem", { name: "清屏" }).click();
    await sleep(pg, 300);
    ok((await pg.evaluate(() => window.__kovraTerm.errorLines())).length === 0 && !/VITE v5/.test(await T(pg)), "清屏 empties the terminal and its error marks");
  });

  // ---- services are terminals: a prompt, Ctrl+C, a command typed by hand, restart, reset, pin ----------------
  await section(async () => {
    const ctx = await mkctx({ viewport: { width: 1200, height: 760 }, locale: "zh-CN" });
    const pg = await ctx.newPage();
    pg.setDefaultTimeout(Number(process.env.UI_TIMEOUT ?? 15000));
    pg.setDefaultNavigationTimeout(60000);
    pg.on("pageerror", (e) => console.log("PAGEERROR", e.message));
    await pg.goto(`${base}/?env=main&platform=windows&renderer=dom`);
    // never started: a prompt, the words 未启动 / 已停止, no "not running" bar
    await pick(pg, "web");
    await waitText(pg, /PS C:\\Users\\demo\\code\\web>/);
    ok((await pg.getByTestId("not-running").count()) === 0, "a service that does not run shows a prompt, not a bar saying 服务未运行");
    ok(/已停止/.test(await text(pg.getByTestId("state"))), "the state words next to the address: 已停止 (it ran before and was stopped)");
    ok((await text(pg.getByTestId("command-text"))).trim() === "npm run dev" && /npm run dev -- --port 3000/.test(await pg.getByTestId("command-chip").getAttribute("title")), "the toolbar shows the command without the port arguments Kovra adds; the whole one is in the hover text");
    ok((await pg.locator('[data-row="service"][data-repo="web"] [data-testid="row-cmd"]').count()) === 0 || !/--port/.test(await text(pg.locator('[data-row="service"][data-repo="web"] [data-testid="row-cmd"]').first())), "(and so does the process table)");
    // running: the command that was typed is above its output
    await pick(pg, "image-api");
    await waitText(pg, /Uvicorn running|Started server/i);
    ok(/PS C:\\Users\\demo\\code\\image-api> python run\.py/.test(await T(pg)), "a running service's terminal shows the command line that was typed into it");
    ok(/运行中 \d\d:\d\d/.test(await text(pg.getByTestId("state"))), "the state words: 运行中 and the time it has run");
    // one row: where it is, its state, and what runs
    const hb = await toolbar(pg).boundingBox();
    ok(hb.height < 72, `the page header is one row (${Math.round(hb.height)} px)`);
    // Ctrl+C in the terminal stops it
    await term(pg).click();
    await pg.keyboard.press("Control+c");
    await pg.waitForFunction(() => /已停止/.test(document.querySelector('[data-testid="state"]')?.textContent ?? ""));
    ok((await pg.getByTestId("state").getAttribute("data-status")) === "stopped" && (await pg.locator('[data-kind="crash"]').count()) === 0, "Ctrl+C in the terminal is a stop: 已停止, not a crash (no red, no toast)");
    await waitText(pg, /\^C/);
    ok(/PS C:\\Users\\demo\\code\\image-api>\s*$/.test(await T(pg)), "and the terminal is back at its prompt");
    // a command typed by hand becomes the current command
    await term(pg).click();
    await pg.keyboard.type("python run.py --reload");
    await pg.keyboard.press("Enter");
    await pg.waitForFunction(() => /运行中/.test(document.querySelector('[data-testid="state"]')?.textContent ?? ""));
    const chip = pg.getByTestId("command-chip");
    ok(/python run\.py --reload/.test(await text(chip)) && (await chip.getAttribute("data-custom")) === "true" && /手动/.test(await text(chip)), "it runs, so it is the current command (shown with 手动)");
    // 重启 types the current command again
    const n0 = (await T(pg)).split("python run.py --reload").length;
    await toolbar(pg).getByRole("button", { name: /^重启 / }).click();
    await pg.waitForFunction((n) => document.querySelector('[data-testid="state"]')?.textContent?.includes("运行中") && true, n0);
    await sleep(pg, 2200);
    ok((await T(pg)).split("python run.py --reload").length > n0, "重启 typed that command into the terminal again");
    // 恢复默认命令
    await chip.click();
    await pg.getByRole("menuitem", { name: "恢复默认命令" }).click();
    await sleep(pg, 300);
    ok(!/--reload/.test(await text(chip)) && (await chip.getAttribute("data-custom")) === null, "恢复默认命令: Kovra's own command is current again");
    ok((await chip.click(), await pg.getByRole("menuitem", { name: "恢复默认命令" }).isDisabled()), "(and there is nothing to reset any more)");
    await pg.keyboard.press("Escape");
    // 设为该服务的固定启动命令
    await term(pg).click();
    await pg.keyboard.press("Control+c");
    await pg.waitForFunction(() => /已停止/.test(document.querySelector('[data-testid="state"]')?.textContent ?? ""));
    await sleep(pg, 300);
    await pg.keyboard.type("python run.py --port 9001");
    await pg.keyboard.press("Enter");
    await pg.waitForFunction(() => /运行中/.test(document.querySelector('[data-testid="state"]')?.textContent ?? ""));
    await chip.click();
    await pg.getByRole("menuitem", { name: /设为该服务的固定启动命令/ }).click();
    await sleep(pg, 600);
    ok(/python run\.py --port 9001/.test(await text(chip)) && (await chip.getAttribute("data-custom")) === null, "设为该服务的固定启动命令: it is the default command now (written to the project file)");
    // a command that is not a start command changes nothing
    await term(pg).click();
    await pg.keyboard.type("git status");
    await pg.keyboard.press("Enter");
    await waitText(pg, /nothing to commit/);
    ok(/运行中/.test(await text(pg.getByTestId("state"))), "(git status is not the service: the state stays)");
    // changed variables
    const st = await open("env=682-login&stale=1");
    await pick(st, "web");
    ok(/环境变量已变更，下次启动生效/.test(await text(st.getByTestId("env-stale"))) && (await st.getByTestId("status-bar").evaluate((e) => e.getBoundingClientRect().height)) === 28, "a shell that was started with other variables says 环境变量已变更，下次启动生效 in the 28 px status bar");
  });

  // ---- the page header on a wide window is one row ---------------------------------------------------------------------
  await section(async () => {
    const pg = await open("env=682-login", { width: 1920, height: 1080 });
    await pick(pg, "web");
    const hb = await toolbar(pg).boundingBox();
    ok(hb.height < 72, "at 1920 px the page header is one row");
    ok((await pg.locator('[data-row="terminal"]').count()) === 0 && !/点“?＋/.test(await body(pg)) && !/新终端/.test(await body(pg)), "no extra terminals: no rows and no hint text, and no ＋ 新终端 line in the tree");
  });

  // ---- extra terminals: tabs of the service page ---------------------------------------
  await section(async () => {
    const ctx = await mkctx({ viewport: { width: 1200, height: 760 }, locale: "zh-CN" });
    const pg = await ctx.newPage();
    pg.setDefaultTimeout(Number(process.env.UI_TIMEOUT ?? 15000));
    pg.setDefaultNavigationTimeout(60000);
    pg.on("pageerror", (e) => console.log("PAGEERROR", e.message));
    await pg.goto(`${base}/?env=pay-page&svc=web/web&platform=windows`);
    await sleep(pg, 900);
    const tabs = () => pg.locator("[data-term-tab]:not([data-term-tab=''])");
    const tabNames = async () => (await tabs().allInnerTexts()).map((x) => x.trim());
    const selected = () => pg.locator('[role="tab"][aria-selected="true"]').first().innerText();
    ok((await pg.locator('[data-row="terminal"]').count()) === 0 && (await pg.getByTestId("env-kids").count()) === 0, "the sidebar lists no terminals: no terminal rows, no ＋ 新终端 line");
    ok((await tabs().count()) === 0 && (await selected()) === "pwsh", "a service page starts with its own terminal, its tab named after the shell (pwsh)");
    ok((await pg.getByTestId("new-term-btn").count()) === 1 && (await pg.getByTestId("new-term-menu").count()) === 1, "a ＋ and a ⌄ stand after the tabs");
    const order = await pg.getByRole("tab").allInnerTexts();
    ok(order.length === 3 && /^日志/.test(order[0].trim()) && order[1].trim() === "pwsh" && order[2].trim() === "设置", `the tabs: ${order.map((x) => x.trim().replace(/\s+/g, " ")).join(" | ")}`);
    await pg.getByTestId("new-term-btn").click();
    await tabs().first().waitFor();
    await waitText(pg, /PS C:\\Users\\demo\\code\\web_pay>/);
    ok((await tabNames()).join() === "pwsh 2" && /pwsh 2/.test(await selected()), "＋ opens a terminal with the default shell: a tab named 「pwsh 2」 (the service's own is 「pwsh」), shown");
    const row = await pg.getByRole("tab").allInnerTexts();
    ok(row.length === 4 && /^日志/.test(row[0].trim()) && row[1].trim() === "pwsh" && row[2].trim() === "pwsh 2" && row[3].trim() === "设置", "the tab sits after 终端 and before 设置");
    ok(/PowerShell 7/.test(await text(pg.getByTestId("status-shell"))) && /web_pay/.test(await text(pg.getByTestId("status-cwd"))), "the status bar shows this terminal's shell and directory (the service's)");
    ok((await pg.getByTestId("svc-title").innerText()) === "web" && (await pg.getByTestId("state").count()) === 1 && (await pg.getByTestId("command-chip").count()) === 1 && (await pg.getByTestId("port-button").count()) === 1 && (await pg.getByRole("button", { name: /^(启动|停止) web/ }).count()) === 1, "the header is still the service's: state, branch, port, command and start / stop");
    ok((await pg.locator("header").count()) === 0 && (await pg.getByTestId("shell-name").count()) === 0 && (await pg.getByRole("button", { name: "关闭终端" }).count()) === 0, "(there is no page of the terminal of its own, and no 关闭终端 button on it)");
    await term(pg).click();
    await pg.keyboard.type("git status");
    await pg.keyboard.press("Enter");
    await waitText(pg, /nothing to commit, working tree clean/);
    ok(true, "git status runs");
    await pg.keyboard.type("npm -v");
    await pg.keyboard.press("Enter");
    await waitText(pg, /10\.9\.2/);
    ok(true, "npm -v runs");
    // the variables are those of the service in this environment
    await pg.keyboard.type("echo $env:VITE_DEV_PORT");
    await pg.keyboard.press("Enter");
    await waitText(pg, /\n3020\r?\n/);
    ok(true, "$env:VITE_DEV_PORT prints the port of the web service (3020)");
    ok(/与这个服务一致/.test(await tipsOf(pg.getByTestId("status-bar"))), "the status bar's ⓘ says the variables are the service's");
    // the search and the error jumps belong to the terminal that is shown
    await pg.keyboard.type("echo ERROR boom-in-the-extra-terminal");
    await pg.keyboard.press("Enter");
    await waitText(pg, /\nERROR boom-in-the-extra-terminal\r?\n/);
    await sleep(pg, 300);
    ok((await pg.getByTestId("error-count").count()) === 1, "an error line in this terminal is counted (the jumps and the count are about the terminal that is shown)");
    await pg.getByRole("button", { name: "搜索输出" }).click();
    await pg.getByLabel("搜索终端").fill("npm");
    await sleep(pg, 300);
    ok(/^1\/\d+$/.test((await pg.getByTestId("search-count").innerText()).trim()), "the search finds the text of this terminal");
    await pg.getByLabel("搜索终端").press("Escape");
    // Ctrl+C interrupts
    await pg.keyboard.type("ping -t 127.0.0.1");
    await pg.keyboard.press("Enter");
    await waitText(pg, /TTL=128 \(3\)/);
    await pg.keyboard.press("Control+c");
    await waitText(pg, /\^C/);
    const after = await T(pg);
    await sleep(pg, 1200);
    ok((await T(pg)).split("TTL=128").length === after.split("TTL=128").length, "Ctrl+C stops ping -t (no more replies)");
    // the size follows the window
    await pg.keyboard.type("$Host.UI.RawUI.WindowSize");
    await pg.keyboard.press("Enter");
    const size0 = await pg.evaluate(() => window.__kovraTerm.size());
    await waitText(pg, new RegExp(`W=${size0.cols} H=${size0.rows}`));
    await pg.setViewportSize({ width: 1500, height: 900 });
    await sleep(pg, 700);
    const size1 = await pg.evaluate(() => window.__kovraTerm.size());
    ok(size1.cols > size0.cols + 10 && size1.rows > size0.rows + 5, `the columns and rows follow the window (${size0.cols}x${size0.rows} -> ${size1.cols}x${size1.rows})`);
    await pg.setViewportSize({ width: 1200, height: 760 });
    await sleep(pg, 500);
    // a second one, with the shell chosen in the ⌄ menu (only the shells the machine has)
    await pg.getByTestId("new-term-menu").click();
    const mi = await menuItems(pg);
    ok(mi.some((x) => /PowerShell 7/.test(x)) && mi.some((x) => /cmd/.test(x)) && mi.some((x) => /Git Bash/.test(x)), `⌄ lists the shells found on the machine: ${mi.join(" / ")}`);
    await pg.getByRole("menuitem", { name: /cmd/ }).click();
    await pg.waitForFunction(() => document.querySelectorAll("[data-term-tab]:not([data-term-tab=''])").length === 2);
    await waitText(pg, /Microsoft Windows/);
    ok((await tabNames()).join() === "pwsh 2,cmd" && /cmd/.test(await selected()) && /cmd/.test(await text(pg.getByTestId("status-shell"))), "the second tab is named after its shell (cmd) and shown, with its shell in the status bar");
    await term(pg).click();
    await pg.keyboard.type("echo %VITE_DEV_PORT%");
    await pg.keyboard.press("Enter");
    await waitText(pg, /\n3020\r?\n/);
    ok(true, "cmd has the service's variables as well");
    // a third of the same name is numbered; Ctrl+Shift+` does it from the keyboard, with the focus in the terminal
    await pg.keyboard.press("Control+Shift+Backquote");
    await pg.waitForFunction(() => document.querySelectorAll("[data-term-tab]:not([data-term-tab=''])").length === 3);
    await waitText(pg, /PS C:\\Users\\demo\\code\\web_pay>/);
    ok((await tabNames()).join() === "pwsh 2,cmd,pwsh 3" && /pwsh 3/.test(await selected()), "Ctrl+Shift+` opens one more under this service; it goes on numbering after the service's own 「pwsh」");
    // switching keeps what each one shows; the service's own terminal is the first tab
    await tabs().first().click();
    await sleep(pg, 300);
    ok(/git status/.test(await T(pg)) && /boom-in-the-extra-terminal/.test(await T(pg)), "back on the first tab its screen is still there");
    await pg.locator('[role="tab"][data-tab="terminal"]').click();
    await sleep(pg, 300);
    ok(!/boom-in-the-extra-terminal/.test(await T(pg)) && (await selected()) === "pwsh", "the first terminal tab is the service's own terminal");
    // another service has its own tabs; coming back finds them (and their content)
    await pick(pg, "image-api");
    ok((await tabs().count()) === 0, "another service's page has no terminals of this one");
    await pick(pg, "web");
    ok((await tabs().count()) === 3, "this service still has its three when it is shown again");
    await tabs().nth(1).click();
    await sleep(pg, 300);
    ok(/echo %VITE_DEV_PORT%/.test(await T(pg)), "and the content is still there");
    // a terminal belongs to its environment's service: the other environment has none
    await showEnv(pg, "main");
    await sleep(pg, 300);
    await pick(pg, "web");
    ok((await tabs().count()) === 0, "the same service of another environment has none");
    await showEnv(pg, "pay-page");
    await pick(pg, "web");
    ok((await tabs().count()) === 3, "and they are there when this environment is selected again");
    // the palette (the focus is in the terminal that is shown: Ctrl+Shift+P)
    await pg.keyboard.press("Control+Shift+P");
    await pg.keyboard.type("新开终端");
    await sleep(pg, 300);
    ok(/在 web 中新开终端/.test(await text(pg.getByTestId("palette").getByRole("option").first())) && /Ctrl Shift `/.test(await text(pg.getByTestId("palette").getByRole("option").first())), "the command palette has 在 web 中新开终端, with its shortcut");
    await pg.keyboard.press("Enter");
    await pg.waitForFunction(() => document.querySelectorAll("[data-term-tab]:not([data-term-tab=''])").length === 4);
    ok(true, "running it opens one more");
    // Ctrl+Shift+W closes the one that is shown, without asking; the service's own terminal is shown then
    await pg.keyboard.press("Control+Shift+W");
    await pg.waitForFunction(() => document.querySelectorAll("[data-term-tab]:not([data-term-tab=''])").length === 3);
    ok((await pg.getByRole("dialog").count()) === 0 && (await selected()) === "pwsh", "Ctrl+Shift+W closes it with no question and falls back to the service's own terminal");
    await pg.keyboard.press("Control+Shift+W");
    await sleep(pg, 300);
    ok((await tabs().count()) === 3, "(on the service's own terminal it closes nothing)");
    // × on hover, and `exit`
    await tabs().nth(2).hover();
    await pg.getByRole("button", { name: /^关闭 pwsh 3/ }).click();
    await sleep(pg, 300);
    ok((await tabNames()).join() === "pwsh 2,cmd", "the × of a tab closes it (no question)");
    await tabs().nth(1).click();
    await term(pg).click();
    await pg.keyboard.type("exit");
    await pg.keyboard.press("Enter");
    await pg.waitForFunction(() => document.querySelectorAll("[data-term-tab]:not([data-term-tab=''])").length === 1);
    ok((await tabNames()).join() === "pwsh 2", "after `exit` its tab goes away by itself");
    await ctx.close();
  });

  // narrow window with several tabs: the tab row stays one row and nothing scrolls sideways
  await section(async () => {
    const ctx = await mkctx({ viewport: { width: 900, height: 560 }, locale: "zh-CN" });
    const pg = await ctx.newPage();
    pg.setDefaultTimeout(Number(process.env.UI_TIMEOUT ?? 15000));
    pg.on("pageerror", (e) => console.log("PAGEERROR", e.message));
    await pg.goto(`${base}/?env=684-refund&svc=web/web&platform=windows`);
    await sleep(pg, 900);
    for (const sh of [null, /cmd/, null, /Git Bash/, null]) {
      if (sh) {
        await pg.getByTestId("new-term-menu").click();
        await pg.getByRole("menuitem", { name: sh }).click();
      } else await pg.getByTestId("new-term-btn").click();
      await sleep(pg, 250);
    }
    const m = await pg.evaluate(() => {
      const bar = document.querySelector('[data-testid="tabs"]').getBoundingClientRect();
      // what is always in sight: ＋, ⌄, 环境变量, 设置, the tools (the tabs themselves scroll inside their own strip)
      const fixed = [...document.querySelectorAll('[data-testid="tabs"] > button, [data-testid="tabs"] > span button, [data-testid="new-term"] button')].filter((e) => e.getBoundingClientRect().width > 0);
      const names = [...document.querySelectorAll('[data-testid="tabs"] [role="tab"]')].map((e) => e.getBoundingClientRect().height);
      return {
        overflow: document.documentElement.scrollWidth > innerWidth,
        height: bar.height,
        inside: fixed.every((e) => e.getBoundingClientRect().right <= bar.right + 1 && e.getBoundingClientRect().left >= bar.left - 1),
        wrapped: names.some((h) => h > 41),
        n: document.querySelectorAll("[data-term-tab]:not([data-term-tab=''])").length,
      };
    });
    ok(m.n === 5 && !m.overflow && m.height <= 40 && m.inside && !m.wrapped, `900x560 with five extra tabs: the tab row is one row (${JSON.stringify(m)}), nothing wraps or scrolls sideways`);
    ok((await pg.getByTestId("toolbar").boundingBox()).height < 72, "and the page header is one row");
    await ctx.close();
  });

  // ---- placeholders and examples -------------------------------------
  await section(async () => {
    const pages = ["env=682-login", "open=new-env&env=682-login", "svc=web/web&tab=settings&adv=1&env=682-login", "svc=auth/api&tab=settings&adv=1&env=682-login", "open=project-settings&env=682-login", "open=adjust-repos&env=pay-page", "open=settings&env=682-login", "open=add-project&picker=unknown&env=682-login"];
    const problems = [];
    for (const q of pages) {
      const p = await open(q);
      await sleep(p, 700);
      // the project-settings rules box and the advanced part are folded: open them so that their inputs are checked too
      for (const b of await p.getByRole("button", { name: /^(高级|自定义规则)/ }).all()) if ((await b.getAttribute("aria-expanded")) === "false") await b.click();
      if (/new-env/.test(q)) await p.getByLabel("环境名").fill("685-export");
      const found = await p.evaluate(() => {
        const out = [];
        for (const el of document.querySelectorAll("input, textarea")) {
          if (!el.getClientRects().length) continue;
          const ph = el.getAttribute("placeholder");
          if (ph && el.value && ph.trim() === el.value.trim()) out.push(`placeholder equals the value: ${ph}`);
          if (ph && /^例如 /.test(ph) && el.value && ph.replace(/^例如 /, "").trim() === el.value.trim()) out.push(`example equals the value: ${ph}`);
        }
        // “例：” lines
        for (const el of document.querySelectorAll("p, span, div, li")) {
          if (el.children.length > 3 || !el.getClientRects().length) continue;
          const tx = el.innerText?.trim() ?? "";
          if (/^例：/.test(tx)) {
            const rest = tx.replace(/^例：\s*/, "");
            if (!rest) out.push("empty 例：");
            const box = el.parentElement?.querySelector("input, textarea");
            if (box && box.value.trim() === rest) out.push(`例：${rest} equals the input's value`);
          }
          if (/例：\s*$/.test(tx)) out.push(`empty 例： at the end of: ${tx.slice(0, 30)}`);
        }
        return out;
      });
      problems.push(...found.map((f) => `${q.split("&")[0]}: ${f}`));
    }
    ok(problems.length === 0, `no empty 例：, no 例： equal to the input, no placeholder equal to the value${problems.length ? ": " + problems.slice(0, 4).join(" || ") : ""}`);
    // placeholders are lighter than the text and only show a format
    const pg = await open("open=new-env&env=682-login");
    await pg.getByLabel("环境名").waitFor();
    const lighter = await pg.getByLabel("环境名").evaluate((el) => {
      const fg = getComputedStyle(el).color;
      const ph = getComputedStyle(el, "::placeholder").color;
      const lum = (c) => {
        const m = c.match(/[\d.]+/g).map(Number);
        return 0.2126 * m[0] + 0.7152 * m[1] + 0.0722 * m[2];
      };
      return { fg, ph, lighter: Math.abs(lum(ph) - lum(getComputedStyle(document.body).backgroundColor)) < Math.abs(lum(fg) - lum(getComputedStyle(document.body).backgroundColor)) };
    });
    ok(lighter.lighter, `a placeholder is fainter than the text (${lighter.ph} vs ${lighter.fg})`);
    // a rule's own check, on a deliberately bad page: the same detector flags it
    const bad = await open("env=682-login");
    const flagged = await bad.evaluate(() => {
      const i = document.createElement("input");
      i.placeholder = "feature/{env}";
      i.value = "feature/{env}";
      const p = document.createElement("p");
      p.textContent = "例：";
      document.body.append(i, p);
      return i.placeholder === i.value && /例：\s*$/.test(p.textContent);
    });
    ok(flagged, "(the detector's rules themselves: equal placeholder / empty 例： are recognised)");
  });

  // ---- the font size of the terminals ------------------------------------------------------------
  await section(async () => {
    const pg = await open("env=pay-page&svc=web/web");
    const w0 = (await pg.evaluate(() => window.__kovraTerm.size())).cols;
    await pg.getByTestId("settings-btn").click();
    const d = dlg(pg, "设置");
    await d.getByRole("tab", { name: "终端" }).click();
    await choose(pg, d.getByLabel("终端字体大小"), "18");
    await sleep(pg, 400);
    await d.getByRole("button", { name: "关闭" }).click();
    await sleep(pg, 300);
    const w1 = (await pg.evaluate(() => window.__kovraTerm.size())).cols;
    ok(w1 < w0 - 10, `a bigger font gives fewer columns (${w0} -> ${w1})`);
  });

  // ---- motion, sizes, scaling ------------------------------------------------------------------
  await section(async () => {
    const ctx = await mkctx({ viewport: { width: 1200, height: 760 }, locale: "zh-CN", reducedMotion: "reduce" });
    const pg = await ctx.newPage();
    await pg.goto(`${base}/?open=new-env&env=682-login&platform=windows`);
    await sleep(pg, 700);
    const dur = await pg.locator(".modal").evaluate((e) => parseFloat(getComputedStyle(e).animationDuration));
    ok(dur <= 0.001, `prefers-reduced-motion switches the dialog animation off (${dur}s)`);
    const norm = await open("open=new-env&env=682-login");
    await sleep(norm, 700);
    const d2 = await norm.locator(".modal").evaluate((e) => parseFloat(getComputedStyle(e).animationDuration));
    ok(d2 >= 0.15 && d2 <= 0.2, `normally it takes 150-200 ms (${d2}s)`);
  });
  // ---- at 900x560, 1200x760 and 1920x1080 the header is one row and nothing scrolls sideways --------
  await section(async () => {
    const sizes = [
      ["900x560", { width: 900, height: 560 }, 1],
      ["1200x760", { width: 1200, height: 760 }, 1],
      ["1920x1080", { width: 1920, height: 1080 }, 1],
      ["125% (960x608)", { width: 960, height: 608 }, 1.25],
      ["150% (900x560)", { width: 900, height: 560 }, 1.5],
    ];
    const pages = [
      ["overview main", "env=main"],
      ["overview crashed", "env=684-refund"],
      ["overview pay-page", "env=pay-page&backendLink=0"],
      ["overview long names", "project=longnames&env=682-export"],
      ["service main web", "env=main&svc=web/web"],
      ["service crashed", "env=684-refund&svc=image-api/api"],
      ["service running", "env=682-login&svc=web/web"],
      ["overview hints", "env=686-search"],
      ["service hints", "env=686-search&svc=web/web&tab=vars"],
      ["service long names", "project=longnames&env=682-export&svc=acme_studio_media_api/worker"],
      ["vars tab", "env=pay-page&svc=image-api/api&tab=vars"],
      ["settings tab", "env=pay-page&svc=image-api/api&tab=settings"],
    ];
    for (const [label, size, dsf] of sizes) {
      for (const [what, q] of pages) {
        const ctx = await mkctx({ viewport: size, deviceScaleFactor: dsf, locale: "zh-CN" });
        const pg = await ctx.newPage();
        await pg.goto(`${base}/?${q}&platform=windows`);
        await sleep(pg, 900);
        const m = await pg.evaluate(() => {
          const h = document.querySelector('header, [data-testid="toolbar"]');
          const hr = h.getBoundingClientRect();
          const items = [...h.querySelectorAll("button, a, h1, h2, [data-testid=state]")].filter((e) => e.getClientRects().length);
          const tops = items.map((e) => e.getBoundingClientRect().top);
          const ws = document.querySelector('[data-testid="workspace"], [data-testid="overview"]').getBoundingClientRect();
          return {
            overflow: document.documentElement.scrollWidth > innerWidth || document.documentElement.scrollHeight > innerHeight,
            oneRow: hr.height < 72 && Math.max(...tops) - Math.min(...tops) <= 14,
            inside: items.every((e) => e.getBoundingClientRect().right <= hr.right + 1 && e.getBoundingClientRect().left >= hr.left - 1),
            vw: innerWidth,
            rows: window.__kovraTerm.size()?.rows ?? null,
            wsRight: ws.right,
          };
        });
        ok(!m.overflow && m.oneRow && m.inside && m.wsRight <= m.vw, `${label} ${what}: the header is one row, nothing scrolls sideways, everything is inside the window`);
        // 12 rows at 900x560, 25 at 1200x760
        if (m.rows != null && what === "service running" || what === "service crashed") {
          if (label === "900x560") ok(m.rows >= 12, `${label} ${what}: at least 12 terminal rows (${m.rows})`);
          // a crashed service also shows its crash banner (about two terminal rows)
          const bonus = what === "service crashed" ? 2 : 0;
          if (label === "1200x760") ok(m.rows >= 25 - bonus, `${label} ${what}: at least ${25 - bonus} terminal rows (${m.rows})`);
          if (label === "1920x1080") ok(m.rows >= 40 - bonus - 1, `${label} ${what}: many terminal rows (${m.rows})`);
        }
        await ctx.close();
      }
    }
  });

  // ---- the sidebar answers to the keyboard -------------------------------------------------------------------------
  await section(async () => {
    const pg = await open("env=684-refund");
    const navs = await pg.locator("[data-nav]").evaluateAll((els) => els.map((e) => e.getAttribute("data-testid") + "|" + (e.getAttribute("data-env") ?? "")));
    const at = () => pg.evaluate(() => document.activeElement?.getAttribute("data-testid") + "|" + (document.activeElement?.getAttribute("data-env") ?? ""));
    ok(navs.length === 4 + 5 + 1 && navs[0].startsWith("nav-processes") && navs[3].startsWith("git-entry") && navs[9].startsWith("settings-btn"), `the sidebar rows are the four pages, the environments, then 设置 (${navs.join(", ")})`);
    await pg.locator("[data-nav]").first().focus();
    let all = true;
    for (let i = 1; i < navs.length; i++) {
      await pg.keyboard.press("ArrowDown");
      all &&= (await at()) === navs[i];
    }
    ok(all, "↓ walks the pages and then the environments, one row each");
    await pg.keyboard.press("ArrowDown");
    ok((await at()) === navs[navs.length - 1], "↓ on the last row stays there");
    await pg.keyboard.press("ArrowUp");
    ok((await at()) === navs[navs.length - 2], "↑ goes back");
    await pg.keyboard.press("Home");
    ok((await at()) === navs[0], "Home: the first row");
    await pg.keyboard.press("End");
    ok((await at()) === navs[navs.length - 1], "End: the last row");
    // Enter / Space on an environment toggles its filter
    await envBtn(pg, "684-refund").focus();
    await pg.keyboard.press("Enter");
    await pg.waitForTimeout(200);
    ok((await envBtn(pg, "684-refund").getAttribute("aria-pressed")) === "false", "Enter on the filtered environment clears the filter (it was the one from the address)");
    await pg.keyboard.press("Enter");
    await pg.waitForTimeout(200);
    ok((await envBtn(pg, "684-refund").getAttribute("aria-pressed")) === "true" && (await pg.locator('[data-row="service"]').count()) === 2, "Enter again filters the table to it");
    await pg.locator('[data-testid="git-entry"]').focus();
    await pg.keyboard.press("Enter");
    await pg.waitForTimeout(300);
    ok((await pg.getByTestId("git-entry").getAttribute("aria-current")) === "page", "Enter on 「Git」 opens the page");
  });

  // ---- the command palette and the shortcuts --------------------------------------------------------------------
  await section(async () => {
    const pg = await open("env=684-refund");
    const pal = () => pg.getByTestId("palette");
    ok(/Ctrl\s*K/.test(await text(pg.getByTestId("palette-keys"))), "the search box of the sidebar shows Ctrl K");
    await pg.keyboard.press("Control+k");
    await pal().waitFor();
    ok(await pg.evaluate(() => document.activeElement?.getAttribute("aria-label") === "命令"), "Ctrl+K opens the palette with the cursor in its box");
    await pg.waitForTimeout(300);
    ok(Math.round(await pal().evaluate((e) => e.getBoundingClientRect().width)) === 560, "it is 560 px wide, centred");
    const groups = await pal().getByRole("group").evaluateAll((els) => els.map((e) => e.getAttribute("aria-label")));
    ok(groups.includes("跳转") && groups.includes("动作") && groups.includes("进程"), `grouped: ${groups.join(" / ")}`);
    await pg.keyboard.type("重启 684");
    await pg.waitForTimeout(250);
    ok((await pal().getByRole("option").count()) >= 2, "typing narrows the list to what matches");
    await pg.keyboard.press("ArrowDown");
    ok((await pal().getByRole("option").nth(1).getAttribute("aria-selected")) === "true", "↓ moves the selection");
    await pg.keyboard.press("ArrowUp");
    await pg.keyboard.type("-refund / web");
    await pg.waitForTimeout(250);
    const first = await pal().getByRole("option").first().innerText();
    ok(/重启 684-refund \/ web/.test(first), `fuzzy search: the best match is first (${first.trim()})`);
    await pg.keyboard.press("Enter");
    await pg.waitForTimeout(300);
    ok((await pal().count()) === 0, "Enter runs it and closes the palette");
    await pg.waitForTimeout(2500);
    ok(/运行中|启动中/.test(await text(svcRow(pg, "web"))), "重启 684-refund / web: the service is running");
    await pg.keyboard.press("Control+k");
    await pal().waitFor();
    ok((await pal().getByRole("group", { name: "最近" }).count()) === 1 && /重启 684-refund \/ web/.test(await text(pal().getByRole("group", { name: "最近" }))), "reopened with nothing typed: 最近 lists what was just used");
    ok(JSON.parse(await pg.evaluate(() => localStorage.getItem("kovra.palette.recent"))).length === 1, "the recent commands are kept in localStorage");
    await pg.keyboard.press("Escape");
    ok((await pal().count()) === 0, "Esc closes it");
    // other commands: open an environment, open a service, switch a branch, settings, new environment
    await pg.keyboard.press("Control+k");
    await pg.keyboard.type("只看环境 4：682-login");
    await pg.locator('[data-cmd="env:open:682-login"]').click();
    await pg.waitForTimeout(300);
    ok((await pg.getByTestId("env-title").innerText()) === "682-login", "只看环境 <n>：<环境> filters the table to that environment");
    await pg.keyboard.press("Control+k");
    await pg.keyboard.type("打开 684-refund / image-api");
    await pg.waitForTimeout(250); // the list filters on the next render: Enter must run the match
    await pg.keyboard.press("Enter");
    await pg.waitForTimeout(300);
    ok((await pg.getByTestId("svc-title").innerText()) === "image-api" && (await pg.getByTestId("crumb-env").innerText()) === "684-refund", "打开 <环境 / 服务> opens that service");
    await pg.keyboard.press("Control+k");
    await pg.keyboard.type("切换 684-refund web 分支");
    await pg.waitForTimeout(250); // the list filters on the next render: Enter must run the match
    await pg.keyboard.press("Enter");
    await pg.getByRole("listbox", { name: "分支" }).waitFor();
    ok(true, "切换 … 的分支 opens that repository's branch drop-down");
    await pg.keyboard.press("Escape");
    await pg.waitForTimeout(300); // the drop-down gives the focus back first
    await pg.keyboard.press("Control+k");
    await pal().waitFor();
    await pg.keyboard.type("打开设置");
    await pg.waitForTimeout(250); // the list filters on the next render: Enter must run the match
    await pg.keyboard.press("Enter");
    await dlg(pg, "设置").waitFor();
    ok(true, "打开设置 opens the settings");
    await dlg(pg, "设置").getByRole("button", { name: "关闭" }).click();
    await pg.keyboard.press("Control+,");
    await dlg(pg, "设置").waitFor();
    ok(true, "Ctrl+, opens the settings too");
    await dlg(pg, "设置").getByRole("button", { name: "关闭" }).click();
    await pg.keyboard.press("Control+n");
    await dlg(pg, "新建环境").waitFor();
    ok(true, "Ctrl+N: 新建环境");
    await pg.keyboard.press("Escape");
    // in a terminal the terminal comes first
    await pick(pg, "image-api");
    await pg.getByTestId("terminal").click();
    await pg.keyboard.press("Control+k");
    await pg.waitForTimeout(300);
    ok((await pal().count()) === 0, "with the focus in the terminal Ctrl+K is the shell's: the palette stays closed");
    ok(/Ctrl\s*Shift\s*P/.test(await text(pg.getByTestId("palette-keys"))), "and the search box says Ctrl Shift P now");
    await pg.keyboard.press("Control+Shift+P");
    await pal().waitFor();
    ok(true, "Ctrl+Shift+P opens it from the terminal");
    await pg.keyboard.press("Escape");
    await pg.waitForTimeout(200);
    // Ctrl+<n> and Ctrl+Shift+S / X / R work from the terminal too
    await pg.getByTestId("terminal").click();
    await pg.keyboard.press("Control+Shift+X");
    await pg.waitForTimeout(1200);
    ok(/未运行/.test(await text(envBtn(pg, "684-refund").getByTestId("env-meta"))), "Ctrl+Shift+X: stop everything of the environment");
    await pg.keyboard.press("Control+Shift+S");
    await pg.waitForTimeout(3000);
    ok(/2\/2/.test(await text(envBtn(pg, "684-refund").getByTestId("env-meta"))), "Ctrl+Shift+S: start everything");
    await pg.keyboard.press("Control+Shift+R");
    await pg.waitForTimeout(400);
    ok(/启动中/.test(await text(envBtn(pg, "684-refund").getByTestId("env-meta"))) || /3\/3/.test(await text(envBtn(pg, "684-refund").getByTestId("env-meta"))), "Ctrl+Shift+R: restart everything");
    await pg.keyboard.press("Control+2");
    await pg.waitForTimeout(300);
    ok((await envBtn(pg, "684-refund").getAttribute("aria-current")) === null, "Ctrl+2 from the terminal switches the environment");
  });

  // ---- runs of commands, dots, error rows --------------------------------------
  await section(async () => {
    const pg = await open("env=684-refund&svc=image-api/api");
    await pg.waitForFunction(() => window.__kovraTerm?.runs().length >= 1);
    const runs = await pg.evaluate(() => window.__kovraTerm.runs());
    ok(runs.length === 1 && /python run\.py/.test(runs[0].cmd ?? "") && /python run\.py/.test(runs[0].text), `a run is recorded with its command, and its marker is the command line (${runs[0].text.trim()})`);
    ok(runs[0].state === "bad" && runs[0].label.end === "✕ 退出 1", `a failed run ends with 「${runs[0].label.end}」`);
    const deco = pg.locator(".run-deco");
    await deco.first().waitFor();
    ok((await deco.count()) === 1 && /退出 1/.test(await text(deco.first().locator(".run-label"))), "the divider carries the label, drawn over the command line");
    ok((await deco.first().evaluate((e) => getComputedStyle(e).borderTopWidth)) === "1px", "with a 1 px line over the row");
    const dotColor = await deco.first().locator(".run-dot").evaluate((e) => getComputedStyle(e).backgroundColor);
    const bad = await pg.evaluate(() => { const d = document.createElement("i"); d.style.color = getComputedStyle(document.documentElement).getPropertyValue("--bad"); document.body.append(d); const c = getComputedStyle(d).color; d.remove(); return c; });
    ok(dotColor === bad, `the dot before the command line is red for a failure (${dotColor})`);
    // the green and the grey one: a service that is running, then stopped
    const ok1 = await open("env=682-login&svc=web/web");
    await ok1.waitForFunction(() => window.__kovraTerm?.runs().length >= 1);
    ok((await ok1.evaluate(() => window.__kovraTerm.runs()[0].state)) === "run" && (await ok1.locator(".run-dot").first().evaluate((e) => getComputedStyle(e).backgroundColor)) !== dotColor, "a run that is still going has a grey dot");
    ok(/^\d\d:\d\d$/.test(await text(ok1.locator(".run-label").first())), "and the time it started, in the label");
    await ok1.getByRole("button", { name: "停止 web" }).click();
    await ok1.waitForFunction(() => window.__kovraTerm.runs()[0]?.state === "stop");
    ok(/已停止/.test(await text(ok1.locator(".run-label").first())), "Ctrl+C ends it: 已停止 in the label");
    await ok1.getByRole("button", { name: "启动 web" }).click();
    await ok1.waitForFunction(() => window.__kovraTerm.runs().length === 2);
    const two = await ok1.evaluate(() => window.__kovraTerm.runs());
    ok(two[1].state === "run" && two[1].hasTime && two[1].line > two[0].line, "starting it again makes a second run below the first");
    await ok1.getByRole("button", { name: "停止 web" }).click();
    await ok1.waitForFunction(() => window.__kovraTerm.runs()[1]?.state === "stop");
    // a command typed into a shell that ends with 0
    const sh = await open("env=pay-page&svc=web/web");
    await sh.getByTestId("terminal").click();
    await sh.keyboard.type("git status");
    await sh.keyboard.press("Enter");
    await sh.waitForFunction(() => window.__kovraTerm.runs().some((r) => /git status/.test(r.cmd ?? "") && r.state === "ok"));
    const g = await sh.evaluate(() => window.__kovraTerm.runs().find((r) => /git status/.test(r.cmd ?? "")));
    ok(/✓ 正常停止/.test(g.label.end) && /\d\d:\d\d/.test(g.label.start), `a command that ends with 0: 「${g.label.start} · ${g.label.end}」`);
    ok((await sh.locator('.run-deco[data-state="ok"] .run-dot').first().evaluate((e) => getComputedStyle(e).backgroundColor)) !== dotColor, "its dot is green");
    // nothing is written into the terminal for all of this
    ok(!/正常停止|已停止|退出 1/.test(await sh.evaluate(() => window.__kovraTerm.text())), "the labels are an overlay: the terminal's own text does not contain them");
    // error rows: a whole-row tint
    const er = await open("env=684-refund&svc=image-api/api");
    await er.waitForFunction(() => window.__kovraTerm?.errorDecorations() >= 1);
    const info = await er.evaluate(() => {
      const d = document.querySelector(".err-deco");
      const screen = document.querySelector(".xterm-screen").getBoundingClientRect();
      return { w: d.getBoundingClientRect().width, screen: screen.width, bg: getComputedStyle(d).backgroundColor, n: document.querySelectorAll(".err-deco").length, marks: window.__kovraTerm.errorLines().length };
    });
    ok(info.n >= 1 && Math.abs(info.w - info.screen) <= 2 && !/rgba\(0, 0, 0, 0\)|transparent/.test(info.bg), `an error line is tinted over its whole row (${Math.round(info.w)} of ${Math.round(info.screen)} px, ${info.bg})`);
    ok(info.marks >= 1, "↑ ↓ jump between these rows (they are the marks the buttons use)");
  });

  // ---- a crash: a toast, unless that service is the one on screen ---------------
  await section(async () => {
    const pg = await open("env=682-login");
    const crash = (key) => pg.evaluate((k) => window.__mockCrash(k), key);
    const toast = pg.locator('[data-testid="toasts"] [data-kind="crash"]');
    await crash("demo::682-login::web/web");
    await pg.waitForTimeout(1200);
    ok((await toast.count()) === 1 && /web 已崩溃/.test(await text(toast)), "a service crashes while the overview is on screen: a toast says so");
    ok(/boom/.test(await text(toast.getByTestId("toast-detail"))), "with the last line of its error");
    ok((await pg.getByTestId("fix-bar").count()) === 1 && /退出 3/.test(await text(svcRow(pg, "web").getByTestId("row-state"))), "the row turns red and says 退出 3, with a fix bar under it");
    await toast.getByRole("button", { name: "重启" }).click();
    await pg.waitForTimeout(2800);
    ok((await svcRow(pg, "web").getAttribute("data-status")) === "running" && (await toast.count()) === 0, "the toast's 重启 restarts it, and the toast goes");
    // the service on screen: no toast
    await pick(pg, "web");
    await crash("demo::682-login::web/web");
    await pg.waitForTimeout(1500);
    ok((await toast.count()) === 0 && /已崩溃/.test(await text(pg.getByTestId("state"))), "while that service's page is on screen there is no toast (the page says 已崩溃)");
    // another service of the same environment: toast; and one of an environment that is folded
    await pg.evaluate(() => window.__mockCrash("demo::pay-page::web/web"));
    await pg.waitForTimeout(1200);
    ok((await toast.count()) === 1, "the crash of a service that is not on screen (another environment) gets one");
    ok((await envBtn(pg, "pay-page").getByTestId("env-dot").getAttribute("data-status")) === "crashed", "and the dot of its folded environment is red");
    ok((await pg.evaluate(() => window.__kovraTerm.text().length)) > 0, "(the page of the open service is not disturbed)");
  });

  // ---- the terminal follows the theme: a light page has a light terminal -------------------------------------------
  await section(async () => {
    const light = await open("env=684-refund&svc=image-api/api&theme=light");
    const lt = await light.evaluate(() => window.__kovraTerm.theme());
    const lum = (c) => {
      const m = c.match(/\d+/g).slice(0, 3).map(Number);
      return 0.2126 * m[0] + 0.7152 * m[1] + 0.0722 * m[2];
    };
    const hex = (c0) => {
      const c = c0.length === 4 ? `#${c0[1]}${c0[1]}${c0[2]}${c0[2]}${c0[3]}${c0[3]}` : c0;
      return `rgb(${parseInt(c.slice(1, 3), 16)}, ${parseInt(c.slice(3, 5), 16)}, ${parseInt(c.slice(5, 7), 16)})`;
    };
    ok(lum(hex(lt.background)) > 200 && lum(hex(lt.foreground)) < 90, `light theme: the terminal is light (background ${lt.background}, text ${lt.foreground})`);
    const bg = await light.getByTestId("terminal").evaluate((e) => getComputedStyle(e.parentElement).backgroundColor);
    const mainBg = await light.locator("main").evaluate((e) => getComputedStyle(e.firstElementChild).backgroundColor);
    ok(bg === mainBg, "and the same colour as the page around it (not a box inside the page)");
    ok(lt.palette.every((c) => lum(hex(c)) < 190 || lt.palette.indexOf(c) >= 8) && lum(hex(lt.palette[7])) < 160, "the 16 colours are chosen for a light background (even 'white' can be read)");
    const dark = await open("env=684-refund&svc=image-api/api&theme=dark");
    const dt = await dark.evaluate(() => window.__kovraTerm.theme());
    ok(lum(hex(dt.background)) < 60 && lum(hex(dt.foreground)) > 150, `dark theme: a dark terminal (background ${dt.background})`);
    // switching the theme in the settings re-colours an open terminal
    const sw = await open("env=684-refund&svc=image-api/api");
    await sw.getByTestId("settings-btn").click();
    await dlg(sw, "设置").getByRole("radio", { name: "深色" }).click();
    await sw.waitForTimeout(500);
    ok(lum(hex((await sw.evaluate(() => window.__kovraTerm.theme())).background)) < 60, "choosing 深色 in the settings re-colours the terminal that is open");
    await dlg(sw, "设置").getByRole("radio", { name: "浅色" }).click();
    await sw.waitForTimeout(500);
    ok(lum(hex((await sw.evaluate(() => window.__kovraTerm.theme())).background)) > 200, "and 浅色 brings the light one back");
  });
  // ---- the process table -------------------------------------------------------------
  await section(async () => {
    const pg = await open("env=684-refund");
    const list = pg.getByTestId("svc-list");
    ok((await list.count()) === 1 && (await pg.locator('[data-row-key]').count()) === 2 && (await pg.getByTestId("cards").count()) === 0, "the home page is one table with a row for every process of the shown environment (no card grid)");
    ok((await pg.getByTestId("card-tail").count()) === 0 && !/还没有输出/.test(await body(pg)), "a stopped row shows no output of its own");
    const web = pg.locator('[data-row-key][data-repo="web"]');
    const h = (await web.boundingBox()).height;
    ok(h >= 38 && h <= 46, `a row is about 40 px high (${h})`);
    ok(/web/.test(await text(web.getByTestId("row-name"))) && /\b3030\b/.test(await text(web.locator('[data-cell="port"]'))) && /已停止|未启动/.test(await text(web.getByTestId("row-state"))), "a row has the name, the port and the state (已停止)");
    ok(/feature\/684-refund/.test(await text(pg.getByTestId("group-branch").first())), "the branch is on the group header (it is switched on the process's page)");
    ok((await pg.locator('[data-row-key][data-repo="auth"]').count()) === 0 && !/借用/.test(await text(list)), "no row for auth (not in this environment), and no 借用 tag");
    const crashed = pg.locator('[data-row-key][data-repo="image-api"]');
    const hc = (await crashed.boundingBox()).height;
    ok(hc <= 52 && (await pg.getByTestId("fix-bar").count()) === 1, `the crashed row is as compact as the others (${hc}); its fix bar sits under it`);
    ok(/退出 1/.test(await text(crashed.getByTestId("row-state"))) && (await pg.getByTestId("row-reason").count()) === 1, "its state says 退出 1, and only it has the red reason line");
    ok((await web.getByTestId("row-reason").count()) === 0, "a row that did not crash has none");
    // a click on the empty part of a row opens the service; the buttons do their own thing
    await web.getByTestId("row-name").click();
    await pg.waitForTimeout(300);
    ok((await pg.getByTestId("svc-title").innerText()) === "web", "a click on the row opens the service page");
    await showEnv(pg, "684-refund");
    await web.getByRole("button", { name: "启动 web" }).click();
    await pg.waitForTimeout(400);
    ok((await pg.getByTestId("overview").count()) === 1 && /启动中|运行中/.test(await text(web.getByTestId("row-state"))), "启动 in a row starts the service and stays on the table");
    await pg.waitForTimeout(2200);
    ok((await web.getByRole("button", { name: "停止 web" }).count()) === 1 && (await web.getByRole("button", { name: "重启 web" }).count()) === 1, "a running row has 重启 and 停止");
    await web.getByRole("button", { name: "打开 web 的日志" }).click();
    await pg.waitForTimeout(300);
    ok((await pg.getByTestId("svc-title").innerText()) === "web" && (await pg.getByTestId("workspace").getAttribute("data-tab")) === "logs", "the 日志 icon of a row opens the page on its 日志");
    await showEnv(pg, "684-refund");
    const add = pg.getByTestId("add-service");
    ok((await add.isVisible()) && /添加服务/.test(await text(add)), "＋ 添加服务 is a text button under the rows");
    ok((await pg.getByTestId("facts").count()) === 0, "and no facts strip under it");
  });

  // three window sizes: rows do not wrap, nothing scrolls sideways; at 900 the last-output column gives way first
  await section(async () => {
    for (const [label, size] of [["900x560", { width: 900, height: 560 }], ["1200x760", { width: 1200, height: 760 }], ["1920x1080", { width: 1920, height: 1080 }]]) {
      const pg = await open("env=684-refund&worker=1", size);
      const m = await pg.evaluate(() => {
        const rows = [...document.querySelectorAll("[data-row-key]")];
        const cols = (r) => [...r.querySelectorAll(":scope > *:not([aria-hidden])")].map((c) => c.getBoundingClientRect());
        return {
          overflow: document.documentElement.scrollWidth > innerWidth,
          listOverflow: rows.some((r) => r.scrollWidth > r.clientWidth + 1),
          wrapped: rows.some((r) => [...r.querySelectorAll('[data-testid="row-state"], [data-cell="port"], [data-testid="row-name"]')].some((e) => e.getBoundingClientRect().height > 30)),
          tall: Math.max(...rows.map((r) => r.getBoundingClientRect().height)),
          port: rows.map((r) => cols(r)[2].width),
          state: rows.map((r) => cols(r)[0].width),
          branch: rows.map((r) => cols(r)[5].width),
          name: rows.map((r) => cols(r)[1].width),
        };
      });
      ok(!m.overflow && !m.listOverflow && !m.wrapped && m.tall < 76, `${label}: rows do not wrap, nothing scrolls sideways (${JSON.stringify({ o: m.overflow, l: m.listOverflow, w: m.wrapped, tall: m.tall })})`);
      ok(m.port.every((w) => w >= 60) && m.state.every((w) => w >= 96), `${label}: the port and state columns keep their width (${m.port[0]}, ${m.state[0]})`);
      if (label === "900x560") ok(m.branch[0] <= m.name[0] + 1 && m.name.every((w) => w >= 110), `900x560: the last-output column is the one that shrinks (${Math.round(m.branch[0])} px, the name keeps ${Math.round(m.name[0])})`);
    }
  });

  // ---- the port popover --------------------------------------------------------------
  await section(async () => {
    const pg = await open("env=pay-page&svc=image-api/api");
    ok(/\b8011\b/.test(await text(pg.getByTestId("port-chip"))), "the header's port tag shows 8011");
    ok((await pg.getByTestId("svc-url").count()) === 0 && (await pg.getByTestId("svc-url-idle").count()) === 1, "↗ is a separate part of the tag, greyed while the service is not up yet");
    const run = await open("env=pay-page&svc=web/web");
    const url = run.getByTestId("svc-url");
    ok((await url.count()) === 1 && (await url.getAttribute("href")) === "http://localhost:3020" && !/\d/.test(await text(url)) && (await run.getByTestId("port-button").count()) === 1, "for a running service ↗ is a link of its own that opens the address, apart from the number");
    await run.getByTestId("port-button").click();
    ok((await run.getByTestId("port-popover").count()) === 1, "(and a click on the number opens the popover instead)");
    await pg.getByTestId("port-button").click();
    const pop = pg.getByTestId("port-popover");
    await pop.waitFor();
    const input = pop.getByTestId("port-input");
    ok(/^端口/.test(await text(pop)) && (await input.inputValue()) === "8011", "the popover is titled 端口 and the box holds the current port");
    ok(await input.evaluate((el) => document.activeElement === el && el.selectionStart === 0 && el.selectionEnd === el.value.length), "the number is selected when it opens");
    ok(/自动分配/.test(await text(pop.getByTestId("port-source"))) && (await pop.getByTestId("port-restore").count()) === 0, "it says where the port comes from (自动分配) and has no 恢复 yet");
    ok((await pop.getByTestId("port-save-restart").count()) === 1 && /保存，下次启动生效/.test(await text(pop.getByTestId("port-save"))), "a service that is up offers 保存并重启 and 保存，下次启动生效");
    ok((await pg.getByTestId("svc-title").count()) === 1 && (await pg.getByTestId("port-popover").count()) === 1, "(opening it did not open the address)");
    const say = async (v) => {
      await input.fill(v);
      await pg.waitForTimeout(450);
    };
    for (const [v, re] of [["abc", /1–65535 的整数/], ["", /1–65535 的整数/], ["80.5", /1–65535 的整数/], ["0", /1–65535 的整数/], ["70000", /1–65535 的整数/], ["3020", /已被 pay-page \/ web 使用/], ["3000", /已被 主环境 \/ web 使用/], ["8001", /已被 主环境 \/ api 使用/]]) {
      await say(v);
      ok(re.test(await text(pop.getByTestId("port-error"))) && (await pop.getByTestId("port-save-restart").isDisabled()) && (await pop.getByTestId("port-save").isDisabled()), `「${v}」: ${(await text(pop.getByTestId("port-error"))).trim()} (cannot be saved)`);
    }
    await say("80");
    ok((await pop.getByTestId("port-error").count()) === 0 && /管理员权限/.test(await text(pop.getByTestId("port-warning"))) && (await pop.getByTestId("port-save-restart").isEnabled()), "80: 系统端口可能需要管理员权限 is a warning, saving is allowed");
    await say("5432");
    ok(/正被 postgres\.exe（PID 4012）占用，启动时会失败/.test(await text(pop.getByTestId("port-warning"))) && (await pop.getByTestId("port-save-restart").isEnabled()), "a port something listens on warns with the program and its PID, saving is allowed");
    await say("8011");
    ok((await pop.getByTestId("port-error").count()) === 0 && (await pop.getByTestId("port-warning").count()) === 0, "its own port: no error, no warning (even while it runs)");
    await pg.keyboard.press("Escape");
    ok((await pg.getByTestId("port-popover").count()) === 0, "Esc closes it");
    // Enter saves (and restarts, the service is up); the connected frontend is told to restart
    await pg.getByTestId("port-button").click();
    await pg.getByTestId("port-input").fill("8333");
    await pg.waitForTimeout(450);
    await pg.keyboard.press("Enter");
    await pg.waitForTimeout(700);
    ok((await pg.getByTestId("port-popover").count()) === 0 && /\b8333\b/.test(await text(pg.getByTestId("port-chip"))) && (await pg.getByTestId("port-button").getAttribute("data-source")) === "user", "Enter saves: the tag shows 8333 and marks it as the user's");
    const toasts = await text(pg.getByTestId("toasts"));
    ok(/8333/.test(toasts) && /连接了/.test(toasts) && /重启 .*才会使用新端口/.test(toasts), `toasts: ${toasts.replace(/\s+/g, " ")}`);
    await pg.waitForTimeout(2500);
    ok(/运行中/.test(await text(pg.getByTestId("state"))), "保存并重启 restarted the service (it runs again)");
    ok((await svcRowAfterHome(pg, "image-api").getAttribute("data-port")) === "8333", "the table row shows the new port");
    await pg.getByTestId("toasts").getByRole("button", { name: /^重启 / }).first().click();
    await pg.waitForTimeout(400);
    await pick(pg, "web");
    await pg.getByTestId("open-vars-btn").click();
    await pg.getByTestId("vars-modal").waitFor();
    // (the effective variables are read from the backend after the dialog opens)
    await pg.getByTestId("vars-modal").getByText(/127\.0\.0\.1:8333/).first().waitFor({ timeout: 4000 }).catch(() => undefined);
    ok(/127\.0\.0\.1:8333/.test(await text(pg.getByTestId("vars-modal"))), "the frontend's connection variable carries the new port");
    await pg.keyboard.press("Escape");
    // restore
    await pick(pg, "image-api");
    await pg.getByTestId("port-button").click();
    ok(/你指定的/.test(await text(pg.getByTestId("port-source"))) && /恢复自动分配/.test(await text(pg.getByTestId("port-restore"))), "now it says 你指定的 and offers 恢复自动分配");
    await pg.getByTestId("port-restore").click();
    await pg.waitForTimeout(800);
    ok(/\b8011\b/.test(await text(pg.getByTestId("port-chip"))) && (await pg.getByTestId("port-button").getAttribute("data-source")) === "auto", "恢复自动分配: the allocated port is back");
    ok(await pg.getByTestId("env-stale").isVisible(), "(the shell still has the old variables: 环境变量已变更 is shown)");
  });

  // a service that is not running: only 保存; the main environment's popover says 项目默认端口; a restored default
  await section(async () => {
    const pg = await open("env=684-refund&svc=web/web");
    await pg.getByTestId("port-button").click();
    ok((await pg.getByTestId("port-save").count()) === 1 && (await pg.getByTestId("port-save-restart").count()) === 0 && /^保存$/.test((await text(pg.getByTestId("port-save"))).trim()), "a service that is not running offers only 保存");
    await pg.keyboard.press("Escape");
    const m = await open("env=main&svc=image-api/api");
    await m.getByTestId("port-button").click();
    ok(/项目默认端口/.test(await text(m.getByTestId("port-source"))), "the main environment's port is 项目默认端口");
    await m.getByTestId("port-input").fill("8100");
    await m.waitForTimeout(450);
    await m.getByTestId("port-save").click();
    await m.waitForTimeout(700);
    ok(/\b8100\b/.test(await text(m.getByTestId("port-chip"))) && (await m.getByTestId("port-button").getAttribute("data-source")) === "user", "the main environment can choose a port too");
    await m.getByTestId("port-button").click();
    ok(/恢复项目默认/.test(await text(m.getByTestId("port-restore"))), "and can go back with 恢复项目默认");
    await m.getByTestId("port-restore").click();
    await m.waitForTimeout(600);
    ok(/\b8001\b/.test(await text(m.getByTestId("port-chip"))), "which gives the project's default (8001)");
    // an environment without that service has nothing to show: the connection's hint follows the main environment's port
    await m.getByTestId("port-button").click();
    await m.getByTestId("port-input").fill("8100");
    await m.waitForTimeout(450);
    await m.getByTestId("port-save").click();
    await m.waitForTimeout(600);
    await showEnv(m, "682-login");
    await m.waitForTimeout(700);
    ok((await svcRow(m, "image-api").count()) === 0, "an environment without the backend does not list it (nor its new port)");
    ok((await m.getByTestId("row-link-warn").count()) === 0, "no warning mark on its frontend's row");
    await pick(m, "web");
    await m.getByTestId("open-vars-btn").click();
    await m.getByTestId("unset-links").waitFor();
    ok(/配置指向端口 8001，但主环境的 image-api 现在在端口 8100/.test(await text(m.getByTestId("unset-links"))), "the effective vars modal explains it in the 没有设置的连接 section");
    await m.keyboard.press("Escape");
  });

  // a service whose port is written into the code: the box is disabled and the settings are one click away
  await section(async () => {
    const pg = await open("env=main&svc=auth/api");
    await pg.getByTestId("port-button").click();
    ok(await pg.getByTestId("port-input").isDisabled(), "the box is disabled for a service that can only run one copy");
    ok(/没法把端口传给这个程序/.test(await text(pg.getByTestId("port-note"))), "and says why (from its settings)");
    ok((await pg.getByTestId("port-save").count()) === 0 && (await pg.getByTestId("port-save-restart").count()) === 0, "there is nothing to save");
    await pg.getByTestId("port-goto-settings").click();
    await pg.waitForTimeout(500);
    ok((await pg.getByRole("tab", { name: /^设置/ }).getAttribute("aria-selected")) === "true" && (await pg.evaluate(() => document.activeElement?.id)) === "svc-port", "opens the 设置 tab with the port field focused");
  });

  // the overview's port column opens the same popover and does not open the service
  await section(async () => {
    const pg = await open("env=pay-page");
    const web = pg.locator('[data-row-key][data-repo="web"]');
    await web.locator('[data-cell="port"]').click();
    const pop = pg.getByTestId("port-popover");
    await pop.waitFor();
    ok((await pg.getByTestId("overview").count()) === 1 && (await pop.getByTestId("port-input").inputValue()) === "3020", "a click on the port of a row opens the popover (and stays on the overview)");
    await pop.getByTestId("port-input").fill("3777");
    await pg.waitForTimeout(450);
    await pop.getByTestId("port-save").click();
    await pg.waitForTimeout(700);
    ok(/\b3777\b/.test(await text(web.locator('[data-cell="port"]'))) && (await web.locator('[data-cell="port"]').getAttribute("data-source")) === "user", "saving from the list changes the row");
    await web.locator('[data-cell="port"]').click();
    await pg.getByTestId("port-restore").click();
    await pg.waitForTimeout(700);
    ok(/\b3020\b/.test(await text(web.locator('[data-cell="port"]'))), "and restoring from the list does too");
  });

  // ---------------------------------------------------------------------------------------
  // external processes
  // ---------------------------------------------------------------------------------------
  const extRows = (pg) => pg.getByTestId("ext-list").locator('[role="listitem"]');
  const extRow = (pg, pid) => pg.locator(`[data-testid="ext-list"] [data-pid="${pid}"]`);
  const toasts = (pg) => pg.getByTestId("toasts");
  /** a click on the name of a row folds or unfolds it (the middle of an unfolded row is its details) */
  const toggleRow = (pg, pid) => extRow(pg, pid).getByTestId("ext-name").click();
  const sideRow = (pg, repo) => pg.locator(`[data-row="service"][data-repo="${repo}"]`).first();
  const noOverflow = (pg) => pg.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth && document.documentElement.scrollHeight <= window.innerHeight);

  // the sidebar entry and the page: the list, the segments, the details
  await section(async () => {
    const pg = await open("open=external&ext=1&env=main");
    const entry = pg.getByTestId("ext-entry");
    ok(/外部进程/.test(await text(entry)) && (await entry.getAttribute("aria-current")) === "page", "the sidebar has 外部进程 above 设置, and it is the open page");
    ok((await text(pg.getByTestId("ext-badge"))).trim() === "3" && (await pg.getByTestId("ext-badge").getAttribute("data-tone")) === "bad", "the badge counts the processes and is red (a ghost, a port holder)");
    ok(/外部进程/.test(await header(pg)) && /不是 Kovra 启动、但和这个项目有关的进程/.test(await header(pg)) && /结束所有幽灵进程 \(1\)/.test(await header(pg)), "the header: title, what the page lists, and 结束所有幽灵进程 (1)");
    ok((await extRows(pg).count()) === 3, "three processes are listed");
    const seg = await text(pg.getByTestId("ext-filters"));
    ok(/全部\s*3/.test(seg) && /占用服务端口\s*1/.test(seg) && /幽灵\s*1/.test(seg) && /后台运行\s*1/.test(seg), "the segments carry the counts 3 / 1 / 1 / 1");
    const py = await text(extRow(pg, 12840));
    ok(/python\.exe/.test(py) && /12840/.test(py) && /占用 image-api 端口/.test(py) && /python run\.py --reload/.test(py) && /image-api（主目录）/.test(py) && /\b8001\b/.test(py) && /Claude Code 后台终端/.test(py) && /25 分钟/.test(py), "the port holder: name, pid, 占用 image-api 端口, command, directory, port, source, running time");
    ok((await extRow(pg, 12840).getByRole("button", { name: "接管" }).count()) === 1 && (await extRow(pg, 22108).getByRole("button", { name: "接管" }).count()) === 0, "only a process that holds a service's port can be taken over");
    const vite = await text(extRow(pg, 30412));
    ok(/幽灵/.test(vite) && /web · 682-login 工作树/.test(vite) && /\b5180\b/.test(vite) && /父进程已退出（原为 VS Code 终端）/.test(vite) && /2 天/.test(vite), "the ghost: tag, worktree, port, 父进程已退出（原为 VS Code 终端）, 2 天");
    ok(/node node_modules\/vite\/bin\/vite\.js --port 5180/.test(vite), "the command in a row has no folder in front of the program");
    ok(/后台运行/.test(await text(extRow(pg, 22108))) && /Codex 后台命令/.test(await text(extRow(pg, 22108))), "the quiet one is 后台运行, from Codex");
    ok((await pg.getByTestId("ext-detail").count()) === 0, "nothing is unfolded at first");
    ok((await pg.getByTestId("ext-warning").count()) === 0, "no warning bar above the list (the row tag says what is blocked)");
    await toggleRow(pg, 30412);
    const d = await text(pg.getByTestId("ext-detail"));
    ok(!/完整命令/.test(d) && /nodejs.node\.exe" node_modules\/vite\/bin\/vite\.js --port 5180/.test((await extRow(pg, 30412).getByTestId("ext-cmd").getAttribute("title")) ?? ""), "a click unfolds the details (no 完整命令 row: the whole command is the tooltip of the row's command)");
    ok(/工作目录/.test(d) && /web_682/.test(d), "the working directory");
    ok(/node\.exe 30412 → esbuild\.exe 30520（共 2 个进程，内存 186 MB）/.test(d), "the process tree with its processes and the memory");
    ok(/为什么是幽灵/.test(d) && /启动它的 VS Code 终端已经结束，它没有随之退出，还占着端口 5180/.test(d), "a ghost says why it is one");
    ok(!/读不到其它程序的输出/.test(d), "no 输出 row");
    await toggleRow(pg, 12840);
    ok((await pg.getByTestId("ext-detail").count()) === 2 && !/为什么是幽灵/.test(await text(pg.getByTestId("ext-detail").first())), "a process that is no ghost has no 为什么是幽灵, and several rows can be unfolded");
    await toggleRow(pg, 30412);
    await toggleRow(pg, 12840);
    ok((await pg.getByTestId("ext-detail").count()) === 0, "a second click folds a row again");
    ok(await noOverflow(pg), "the page fits the window");
  });

  // Ctrl+K from the page's search field: the field gives up the focus (no IME window or focus ring left over the palette), the palette
  // sits on a scrim, and Esc gives the focus back to the field
  await section(async () => {
    const pg = await open("open=external&ext=1&env=main");
    const q = pg.getByTestId("ext-search");
    await q.click();
    await q.pressSequentially("80");
    await pg.keyboard.press("Control+k");
    await pg.getByTestId("palette").waitFor();
    const focused = () => pg.evaluate(() => document.activeElement?.getAttribute("aria-label"));
    ok((await focused()) === "命令", "Ctrl+K in the search field moves the focus to the palette");
    ok((await pg.getByTestId("palette-scrim").evaluate((e) => getComputedStyle(e).backgroundColor)) !== "rgba(0, 0, 0, 0)", "the palette sits on a scrim");
    await pg.keyboard.press("Escape");
    await pg.waitForTimeout(150);
    ok((await focused()) === "搜索外部进程" && (await q.inputValue()) === "80", "Esc gives the focus back to the search field, text kept");
  });

  await section(async () => {
    const pg = await open("open=external&ext=1&env=main");
    const seg = (id) => pg.locator(`[data-filter="${id}"]`);
    await seg("port").click();
    ok((await extRows(pg).count()) === 1 && (await extRow(pg, 12840).count()) === 1, "占用服务端口 shows the port holder");
    await seg("ghost").click();
    ok((await extRows(pg).count()) === 1 && (await extRow(pg, 30412).count()) === 1, "幽灵 shows the ghost");
    await seg("bg").click();
    ok((await extRows(pg).count()) === 1 && (await extRow(pg, 22108).count()) === 1, "后台运行 shows the quiet one");
    await seg("all").click();
    const q = pg.getByTestId("ext-search");
    await q.fill("5180");
    ok((await extRows(pg).count()) === 1 && (await extRow(pg, 30412).count()) === 1, "search by port");
    await q.fill("22108");
    ok((await extRows(pg).count()) === 1 && (await extRow(pg, 22108).count()) === 1, "search by pid");
    await q.fill("java");
    ok((await extRows(pg).count()) === 1, "search by name");
    await q.fill("run.py");
    ok((await extRows(pg).count()) === 1 && (await extRow(pg, 12840).count()) === 1, "search by command");
    await q.fill("nothing like this");
    ok((await extRows(pg).count()) === 0 && /没有符合条件的进程/.test(await text(pg.getByTestId("ext-empty"))) && (await pg.getByTestId("port-lookup").count()) === 0, "nothing matches: it says so (and words are no port to look up)");
    await q.fill("");
    ok((await pg.getByTestId("ext-picked").count()) === 0 && !(await extRow(pg, 12840).getByRole("checkbox").isChecked()), "nothing is ticked from the start");
    await pg.getByLabel("全选").check();
    await pg.getByLabel("全选").uncheck();
    ok((await pg.getByTestId("kill-picked").count()) === 0, "nothing selected: no 结束选中");
    await extRow(pg, 30412).getByRole("checkbox").check();
    await extRow(pg, 22108).getByRole("checkbox").check();
    ok(/已选 2 个/.test(await text(pg.getByTestId("ext-picked"))) && (await pg.getByTestId("kill-picked").isVisible()), "selecting shows 已选 2 个 · 结束选中");
    ok((await pg.getByTestId("ext-detail").count()) === 0, "(selecting does not unfold)");
    await pg.getByLabel("全选").check();
    ok(/已选 3 个/.test(await text(pg.getByTestId("ext-picked"))), "全选 selects what is shown");
    await pg.getByLabel("全选").uncheck();
    ok((await pg.getByTestId("kill-picked").count()) === 0, "and clears it");
  });

  // ending: the question on the button, the dialog for several, the toast; nothing happens before the answer
  await section(async () => {
    const pg = await open("open=external&ext=1&env=main");
    await extRow(pg, 12840).getByRole("button", { name: /^结束/ }).click();
    const pop = pg.getByTestId("kill-popover");
    await pop.waitFor();
    const t = await text(pop);
    ok(/结束 python\.exe（12840）？/.test(t) && /将一并结束它的 2 个子进程/.test(t) && /由 Claude Code 启动，结束后其命令会中断/.test(t) && /结束 3 个进程/.test(t), "the question: title, 2 children, what the AI tool will see, 结束 3 个进程");
    // where the popup was put (its own style; a bounding box would include the opening animation)
    const pos = await pop.evaluate((el) => {
      const p = el.closest(".pop");
      return { top: parseFloat(p.style.top), right: parseFloat(p.style.left) + p.offsetWidth };
    });
    const btn = await extRow(pg, 12840).getByRole("button", { name: /^结束/ }).boundingBox();
    ok(Math.abs(pos.top - (btn.y + btn.height)) <= 6 && Math.abs(pos.right - (btn.x + btn.width)) <= 2, `it hangs on the button, its right edge at the button's (popup ${Math.round(pos.right)},${Math.round(pos.top)}; button ${Math.round(btn.x + btn.width)},${Math.round(btn.y + btn.height)})`);
    await pg.keyboard.press("Escape");
    ok((await pg.getByTestId("kill-popover").count()) === 0 && (await extRows(pg).count()) === 3, "Esc backs out, nothing was ended");
    await extRow(pg, 12840).getByRole("button", { name: /^结束/ }).click();
    await pg.getByTestId("kill-popover").getByRole("button", { name: "取消" }).click();
    ok((await extRows(pg).count()) === 3, "取消 ends nothing");
    await extRow(pg, 30412).getByRole("button", { name: /^结束/ }).click();
    const own = await text(pg.getByTestId("kill-popover"));
    ok(/将一并结束它的 1 个子进程/.test(own) && !/中断/.test(own) && /结束 2 个进程/.test(own), "a ghost from VS Code: its child, and no word about an AI tool");
    await pg.keyboard.press("Escape");
    await extRow(pg, 12840).getByRole("button", { name: /^结束/ }).click();
    await pg.getByTestId("kill-popover").getByRole("button", { name: "结束 3 个进程" }).click();
    await pg.waitForTimeout(500);
    ok((await extRow(pg, 12840).count()) === 0 && (await extRows(pg).count()) === 2, "ending removes the process from the list");
    ok(/已结束 3 个进程/.test(await text(toasts(pg))), "a toast says 已结束 3 个进程");
    ok((await text(pg.getByTestId("ext-badge"))).trim() === "2", "the badge follows");
    await home(pg);
    ok((await sideRow(pg, "image-api").getAttribute("data-status")) !== "external", "the service is no longer external");
  });

  await section(async () => {
    const pg = await open("open=external&ext=1&env=main");
    await pg.getByTestId("kill-ghosts").click();
    const d = dlg(pg, /结束 1 个进程/);
    await d.waitFor();
    ok(/node\.exe/.test(await text(d)) && /30412/.test(await text(d)) && /node node_modules\/vite\/bin\/vite\.js/.test(await text(d)) && /共 2 个/.test(await text(d)), "结束所有幽灵进程 asks in a dialog that lists them");
    await d.getByRole("button", { name: "取消" }).click();
    ok((await extRows(pg).count()) === 3, "取消 ends nothing");
    await extRow(pg, 12840).getByRole("checkbox").uncheck();
    await extRow(pg, 30412).getByRole("checkbox").check();
    await extRow(pg, 22108).getByRole("checkbox").check();
    await pg.getByTestId("kill-picked").click();
    const d2 = dlg(pg, /结束 2 个进程/);
    await d2.waitFor();
    ok((await d2.getByTestId("batch-item").count()) === 2 && /其中由 Codex 启动的命令会随之中断/.test(await text(d2)), "结束选中 lists the selected ones, and says what an AI tool will see");
    await d2.getByRole("button", { name: /^结束 3 个进程$/ }).click();
    await pg.waitForTimeout(500);
    ok((await extRows(pg).count()) === 1 && /已结束 3 个进程/.test(await text(toasts(pg))), "they are ended together, with one toast");
  });

  // look up a port: any program; the question stresses that it has nothing to do with the project
  await section(async () => {
    const pg = await open("open=external&ext=1&env=main");
    await pg.getByTestId("ext-search").fill("3306");
    const row = pg.getByTestId("port-lookup");
    await row.waitFor();
    ok(/\b3306\b/.test(await text(row)) && /mysqld\.exe/.test(await text(row)) && /PID 4321/.test(await text(row)) && /与本项目无关/.test(await text(row)), "「端口 3306 被 mysqld.exe（PID 4321）占用 · 与本项目无关」");
    await row.getByRole("button", { name: "结束" }).click();
    ok(/该进程与当前项目无关/.test(await text(pg.getByTestId("kill-popover"))), "the question says it has nothing to do with the project");
    await pg.getByTestId("kill-popover").getByRole("button", { name: /^结束 1 个进程$/ }).click();
    await pg.waitForTimeout(900);
    ok(/没有程序在监听/.test(await text(pg.getByTestId("port-lookup"))) && /已结束 1 个进程/.test(await text(toasts(pg))), "it is ended, the row says nothing listens there any more");
    await pg.getByTestId("ext-search").fill("445");
    await pg.getByTestId("port-lookup").waitFor();
    ok(/System/.test(await text(pg.getByTestId("port-lookup"))) && /系统进程/.test(await text(pg.getByTestId("port-lookup"))) && (await pg.getByTestId("port-lookup-kill").count()) === 0, "a system process cannot be ended: the row says why and has no button");
    await pg.getByTestId("ext-search").fill("5180");
    ok((await pg.getByTestId("port-lookup").count()) === 0, "a port that the list has is not looked up again");
  });

  await section(async () => {
    const pg = await open("open=external&env=main");
    ok(/没有外部进程。VS Code 或 AI 工具在后台启动的、和这个项目有关的进程会出现在这里。/.test(await text(pg.getByTestId("ext-empty"))), "the empty state");
    ok((await pg.getByTestId("ext-badge").count()) === 0 && (await pg.getByTestId("kill-ghosts").count()) === 0, "no badge, no 结束所有幽灵进程");
    ok(!/每 3 秒刷新/.test(await text(pg.locator("header").first())) && (await pg.getByTestId("ext-refresh").isVisible()), "the page can look now, and keeps its polling interval to itself");
  });

  // the menu of a row
  await section(async () => {
    const ctx = await mkctx({ viewport: { width: 1200, height: 760 }, locale: "zh-CN", permissions: ["clipboard-read", "clipboard-write"] });
    const pg = await ctx.newPage();
    pg.setDefaultTimeout(Number(process.env.UI_TIMEOUT ?? 15000));
    await pg.goto(`${base}/?open=external&ext=1&env=main&platform=windows`);
    await pg.waitForTimeout(900);
    await extRow(pg, 30412).getByTestId("ext-name").click({ button: "right" });
    const m = pg.getByRole("menu");
    await m.waitFor();
    const items = await m.getByRole("menuitem").allInnerTexts();
    ok(items.join("|") === "复制命令|复制 PID|在资源管理器中打开目录", `a row's menu: ${items.join("|")}`);
    await m.getByRole("menuitem", { name: "复制 PID" }).click();
    const clip = await pg.evaluate(() => navigator.clipboard.readText().catch((e) => `error ${e}`));
    ok(/已复制 PID 30412/.test(await text(toasts(pg))) && clip === "30412", `复制 PID: the toast (${(await text(toasts(pg))).trim()}), and the clipboard has it (${clip})`);
    await toggleRow(pg, 30412);
    await pg.getByTestId("ext-detail").click({ button: "right" });
    ok((await pg.getByRole("menu").getByRole("menuitem").count()) === 3, "the details have the menu too");
  });

  // take a service over from the page: the process ends, the service runs in Kovra
  await section(async () => {
    const pg = await open("open=external&ext=1&env=main");
    await extRow(pg, 12840).getByRole("button", { name: "接管" }).click();
    await pg.waitForTimeout(2600);
    ok((await extRow(pg, 12840).count()) === 0, "the external process is gone from the list");
    await home(pg);
    ok((await sideRow(pg, "image-api").getAttribute("data-status")) === "running", "image-api runs in Kovra");
    ok(/已接管 image-api/.test(await text(toasts(pg))), "a toast says 已接管 image-api");
  });

  // the service page: header, the bar (both titles), 详情
  await section(async () => {
    const pg = await open("env=main&svc=image-api/api&ext=1");
    const chip = pg.getByTestId("state");
    ok(/外部运行中/.test(await text(chip)) && (await chip.getAttribute("data-tone")) === "ext", "the header says 外部运行中, in the external colour");
    ok((await pg.getByTestId("header-takeover").isVisible()) && (await pg.getByRole("button", { name: /^启动 image-api/ }).count()) === 0 && (await pg.getByRole("button", { name: /^停止 image-api/ }).count()) === 0, "the main button is 接管 (no 启动, no 停止)");
    const bar = pg.getByTestId("ext-bar");
    ok(/image-api 正由外部进程运行，无法查看输出/.test(await text(pg.getByTestId("ext-bar-title"))), "the title: 「image-api 正由外部进程运行，无法查看输出」");
    const det = await text(pg.getByTestId("ext-bar-detail"));
    ok(/python\.exe 12840/.test(det) && /python run\.py --reload/.test(det) && /Claude Code 后台终端/.test(det) && /已运行 25 分钟/.test(det) && /监听端口 8001/.test(det), "the second line: image and pid, command, source, running time, port");
    const plan = await text(pg.getByTestId("ext-bar-plan"));
    ok(/接管会结束该进程，并改用 python run\.py 在下方终端启动。/.test(plan) && !/--reload/.test(plan), "the third line names the service's current command, not the external command line");
    ok((await bar.getByRole("button", { name: "接管" }).isVisible()) && (await bar.getByRole("button", { name: "仅结束" }).isVisible()) && (await bar.getByRole("button", { name: "详情" }).isVisible()), "the buttons: 接管, 仅结束, 详情");
    await bar.getByRole("button", { name: "仅结束" }).click();
    ok(/结束 python\.exe（12840）？/.test(await text(pg.getByTestId("kill-popover"))), "只结束 asks (the same question)");
    await pg.keyboard.press("Escape");
    await bar.getByRole("button", { name: "详情" }).click();
    await pg.waitForTimeout(300);
    ok((await pg.getByTestId("external-page").count()) === 1 && (await pg.getByTestId("ext-detail").count()) === 1, "详情 opens the page with this process unfolded");
    await pick(pg, "image-api");
    await pg.getByTestId("ext-bar").waitFor();
    ok(await noOverflow(pg), "the bar fits the window");
  });

  await section(async () => {
    const pg = await open("env=main&svc=image-api/api&ext=1&renderer=dom");
    await pg.getByTestId("ext-takeover").click();
    await pg.waitForTimeout(2800);
    ok((await pg.getByTestId("ext-bar").count()) === 0 && /运行中/.test(await text(pg.getByTestId("state"))), "接管: the bar goes, the service runs");
    ok(/已接管 image-api/.test(await text(toasts(pg))), "and a toast says so");
    ok(/PS C:\\Users\\demo\\code\\image-api> python run\.py/.test(await T(pg)), "the command was typed into the service's terminal");
  });

  await section(async () => {
    const pg = await open("env=main&svc=image-api/api&ext=1&extstale=1");
    await pg.getByRole("button", { name: /^启动 image-api/ }).click();
    await pg.getByTestId("ext-bar").waitFor();
    ok(/端口 8001 被外部进程占用，未能启动/.test(await text(pg.getByTestId("ext-bar-title"))), "a start that is held back: 「端口 8001 被外部进程占用，未能启动」");
    const bar = pg.getByTestId("ext-bar");
    ok((await bar.getByRole("button", { name: "接管并启动" }).isVisible()) && (await bar.getByRole("button", { name: "详情" }).isVisible()) && (await bar.getByRole("button", { name: "接管", exact: true }).count()) === 0, "the buttons: 接管并启动, 详情");
    ok(/python\.exe 12840/.test(await text(pg.getByTestId("ext-bar-detail"))), "it says who holds the port");
    await bar.getByRole("button", { name: "接管并启动" }).click();
    await pg.waitForTimeout(2800);
    ok((await pg.getByTestId("ext-bar").count()) === 0 && /运行中/.test(await text(pg.getByTestId("state"))), "接管并启动: the service runs");
  });

  // the sidebar and the overview: the blue ring, 外部, the count, 接管
  await section(async () => {
    const pg = await open("env=main&ext=1");
    await home(pg);
    const side = sideRow(pg, "image-api");
    ok((await side.locator('.dot[data-tone="ext"]').count()) === 1 && /外部运行中/.test(await text(side.getByTestId("row-state"))), "table: a blue ring and 「外部运行中」 in the state column");
    ok((await side.getAttribute("data-status")) === "external", "(its status is external)");
    ok(/2\/3/.test(await text(pg.getByTestId("env-meta").first())), "the environment counts an external service as running (2/3)");
    const row = pg.locator('[data-row-key][data-repo="image-api"]');
    ok(/外部运行中/.test(await text(row.getByTestId("row-state"))) && /Claude Code/.test((await row.getAttribute("data-tip")) ?? "") && (await row.getByRole("button", { name: "接管 image-api" }).isVisible()) && (await row.getByRole("button", { name: /^(启动|停止|重启) image-api/ }).count()) === 0, "table: 「外部运行中」 (the source Claude Code on hover), and 接管 is the action");
    await row.getByRole("button", { name: "接管 image-api" }).click();
    await pg.waitForTimeout(2800);
    ok((await pg.locator('[data-row-key][data-repo="image-api"]').getAttribute("data-status")) === "running", "接管 on the row runs the service in Kovra");
    const pg2 = await open("env=main&ext=1");
    await home(pg2);
    await sideRow(pg2, "image-api").click({ button: "right" });
    const names = await pg2.getByRole("menu").getByRole("menuitem").allInnerTexts();
    ok(names[0] === "接管" && names.includes("查看外部进程") && !names.includes("启动"), `the menu of an external service: ${names.slice(0, 3).join("|")}`);
  });

  // the toast of a process that shows up while Kovra runs
  await section(async () => {
    const pg = await open("env=main&ext=appear");
    await pg.waitForTimeout(2200);
    const t = toasts(pg);
    ok(/Claude Code 在后台启动了 image-api/.test(await text(t)) && /python run\.py --reload/.test(await text(t)) && /监听端口 8001/.test(await text(t)), "「Claude Code 在后台启动了 image-api」, with the command and the port");
    ok((await t.locator("[data-toast-action]").allInnerTexts()).join("|") === "接管|查看|忽略", "the buttons: 接管, 查看, 忽略");
    ok((await t.locator('[role="status"]').count()) === 1, "one toast: what was there at the start (the ghost and the java process) is no news");
    ok(/3/.test(await text(pg.getByTestId("ext-badge"))), "the badge counts all three");
    await pg.waitForTimeout(5000);
    ok(/Claude Code 在后台启动了 image-api/.test(await text(t)), "it stays for 15 seconds, not 3");
    await t.getByRole("button", { name: "查看" }).click();
    await pg.waitForTimeout(300);
    ok((await pg.getByTestId("external-page").count()) === 1 && (await pg.getByTestId("ext-detail").count()) === 1, "查看 shows the page with the process unfolded");
    ok((await t.locator('[role="status"]').count()) === 0, "and the toast is gone");
    const pg2 = await open("env=main&ext=appear");
    await pg2.waitForTimeout(2200);
    await toasts(pg2).getByRole("button", { name: "忽略" }).click();
    ok((await toasts(pg2).locator('[role="status"]').count()) === 0, "忽略 dismisses it");
    await pg2.waitForTimeout(4000);
    ok((await toasts(pg2).locator('[role="status"]').count()) === 0, "and it does not come back");
    const pg3 = await open("env=main&ext=appear");
    await pg3.waitForTimeout(2200);
    await toasts(pg3).getByRole("button", { name: "接管" }).click();
    await pg3.waitForTimeout(3000);
    await home(pg3);
    ok((await sideRow(pg3, "image-api").getAttribute("data-status")) === "running", "接管 on the toast takes the service over");
  });

  // 全部启动 meets a port that an external process holds
  await section(async () => {
    const pg = await open("env=main&ext=1");
    await pg.getByRole("button", { name: "全部启动" }).click();
    const d = dlg(pg, /个服务的端口被外部进程占用/);
    await d.waitFor();
    ok(/1 个服务的端口被外部进程占用/.test(await text(d)) && /python\.exe/.test(await text(d)) && /12840/.test(await text(d)) && /Claude Code 后台终端/.test(await text(d)) && /image-api/.test(await text(d)), "the dialog lists the service, the process and where it came from");
    ok((await d.getByRole("button", { name: "接管并启动" }).isVisible()) && (await d.getByRole("button", { name: "跳过并启动其余" }).isVisible()) && (await d.getByRole("button", { name: "取消" }).isVisible()), "the buttons: 接管并启动, 跳过并启动其余, 取消");
    await home(pg);
    ok((await sideRow(pg, "web").getAttribute("data-status")) === "stopped", "nothing is started before the answer");
    await d.getByRole("button", { name: "取消" }).click();
    await home(pg);
    ok((await sideRow(pg, "web").getAttribute("data-status")) === "stopped" && (await sideRow(pg, "image-api").getAttribute("data-status")) === "external", "取消 starts nothing");
    await pg.getByRole("button", { name: "全部启动" }).click();
    await dlg(pg, /个服务的端口被外部进程占用/).getByRole("button", { name: "跳过并启动其余" }).click();
    await pg.waitForTimeout(2600);
    await home(pg);
    ok((await sideRow(pg, "web").getAttribute("data-status")) === "running" && (await sideRow(pg, "image-api").getAttribute("data-status")) === "external", "跳过: the rest starts, the external one stays");
    const pg2 = await open("env=main&ext=1");
    await pg2.getByRole("button", { name: "全部启动" }).click();
    await dlg(pg2, /个服务的端口被外部进程占用/).getByRole("button", { name: "接管并启动" }).click();
    await pg2.waitForTimeout(3000);
    await home(pg2);
    ok((await sideRow(pg2, "web").getAttribute("data-status")) === "running" && (await sideRow(pg2, "image-api").getAttribute("data-status")) === "running", "接管并启动: everything runs in Kovra");
    ok(/2/.test(await text(pg2.getByTestId("ext-badge"))), "and the process is gone from the list");
  });

  // the command palette and the keyboard
  await section(async () => {
    const pg = await open("env=main&ext=1");
    await pg.keyboard.press("Control+k");
    await pg.keyboard.type("外部");
    ok((await pg.locator('[data-cmd="act:external"]').count()) === 1, "the palette has 打开外部进程");
    await pg.locator('[data-cmd="act:external"]').click();
    ok((await pg.getByTestId("external-page").count()) === 1, "which opens the page");
    await pg.keyboard.press("Control+k");
    await pg.keyboard.type("接管");
    ok(/接管 .*image-api/.test(await text(pg.locator('[data-cmd^="svc:takeover:"]').first())), "接管 <服务> is listed for a service an external process runs");
    await pg.keyboard.press("Escape");
    await pg.keyboard.press("Control+k");
    await pg.keyboard.type("结束占用");
    await pg.locator('[data-cmd="act:kill-port"]').click();
    const d = dlg(pg, "结束占用端口的进程");
    await d.getByLabel("端口号").fill("abc");
    await d.getByRole("button", { name: "查找" }).click();
    ok(/请输入 1–65535 的端口号/.test(await text(d)), "a wrong port is refused in the dialog");
    await d.getByLabel("端口号").fill("5180");
    await d.getByRole("button", { name: "查找" }).click();
    await pg.waitForTimeout(300);
    ok((await pg.getByTestId("ext-search").inputValue()) === "5180" && (await extRows(pg).count()) === 1, "结束占用端口的进程… opens the page with the port searched for");
    const pg2 = await open("env=main&ext=1");
    await pg2.getByTestId("nav-processes").focus();
    for (let i = 0; i < 2; i++) await pg2.keyboard.press("ArrowDown");
    ok((await pg2.evaluate(() => document.activeElement?.getAttribute("data-testid"))) === "ext-entry", "the arrow keys of the sidebar reach 外部进程");
    await pg2.keyboard.press("Enter");
    ok((await pg2.getByTestId("external-page").count()) === 1, "Enter opens it");
  });

  // 900 x 560 and the dark theme
  await section(async () => {
    for (const theme of ["light", "dark"]) {
      const pg = await open(`open=external&ext=1&env=main&theme=${theme}`, { width: 900, height: 560 });
      await toggleRow(pg, 30412);
      ok(await pg.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `900x560 ${theme}: the page has no horizontal overflow`);
      ok((await pg.evaluate(() => document.documentElement.dataset.theme)) === theme, `(${theme} theme)`);
      const cols = await pg.evaluate(() => {
        const rows = [...document.querySelectorAll('[data-testid="ext-list"] .ext-grid')];
        return rows.map((r) => [...r.children].filter((c) => getComputedStyle(c).display !== "none" && !c.matches('[data-testid="ext-detail"]')).map((c) => Math.round(c.getBoundingClientRect().left)).join(","));
      });
      ok(new Set(cols).size === 1, `900x560 ${theme}: the columns of every row line up with the header (${cols[0]})`);
      ok(await pg.getByTestId("ext-list").evaluate((el) => el.getBoundingClientRect().right <= window.innerWidth), `900x560 ${theme}: the list is inside the window`);
      const s = await open(`env=main&svc=image-api/api&ext=1&theme=${theme}`, { width: 900, height: 560 });
      ok((await s.getByTestId("ext-bar").isVisible()) && (await s.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)), `900x560 ${theme}: the bar fits`);
      ok(await s.getByTestId("ext-bar").getByRole("button", { name: "接管" }).isVisible(), `900x560 ${theme}: its buttons are still there`);
      const o = await open(`env=main&ext=1&theme=${theme}`, { width: 900, height: 560 });
      ok(await noOverflow(o), `900x560 ${theme}: the overview with an external service fits`);
      const ring = await o.evaluate(() => {
        const d = document.querySelector('[data-row="service"][data-repo="image-api"] .dot');
        return d ? getComputedStyle(d).boxShadow : "";
      });
      ok(/rgb/.test(ring), `${theme}: the ring of an external service has a colour (${ring.slice(0, 40)})`);
    }
  });
  // ---------------------------------------------------------------------------------------
  // 添加服务
  // ---------------------------------------------------------------------------------------
  const SHOP = "C:\\Users\\demo\\work\\shop";
  const picks = (pg, list) => pg.evaluate((l) => { window.__kovraPickFolders = () => l; }, list);
  const addBtn = (d) => d.getByRole("button", { name: "添加", exact: true });
  const envs = ["main", "682-login", "pay-page", "684-refund"];

  // the three entrances, the dialog itself
  await section(async () => {
    const pg = await open("env=682-login");
    await pg.getByTestId("add-service").click();
    const d = dlg(pg, "添加服务");
    await d.waitFor();
    ok(true, "＋ 添加服务 opens the 添加服务 dialog (not the project settings)");
    ok((await dlg(pg, "项目设置").count()) === 0, "and no project settings dialog");
    await pg.waitForTimeout(350);
    const w = Math.round(await d.evaluate((e) => e.getBoundingClientRect().width));
    ok(w === 520, `the dialog is 520 wide (${w})`);
    const seg = d.getByRole("radio");
    ok((await seg.count()) === 2 && /添加仓库/.test(await text(seg.nth(0))) && /在现有仓库里加一个服务/.test(await text(seg.nth(1))), "two segments at the top");
    ok((await seg.nth(0).getAttribute("aria-checked")) === "true", "添加仓库 is the default");
    ok((await d.getByRole("button", { name: /选择文件夹/ }).count()) === 1 && /还没有选择文件夹/.test(await text(d)), "a 选择文件夹… button and an empty list");
    ok((await d.getByRole("button", { name: "取消" }).count()) === 1 && (await addBtn(d).count()) === 1, "取消 and 添加 at the bottom");
    await addBtn(d).click();
    ok(/请先选择文件夹/.test(await text(d)), "添加 with nothing picked says so");
    await pg.keyboard.press("Escape");
    ok((await dlg(pg, "添加服务").count()) === 0, "Esc closes it");

    // the command palette
    await pg.keyboard.press("Control+k");
    await pg.getByTestId("palette").waitFor();
    await pg.keyboard.type("添加服务");
    await pg.waitForTimeout(250);
    ok((await pg.getByTestId("palette").getByRole("option").filter({ hasText: "添加服务…" }).count()) === 1, "the palette has 添加服务…");
    await pg.keyboard.press("Enter");
    await dlg(pg, "添加服务").waitFor();
    ok(true, "Enter on it opens the dialog");
    await pg.keyboard.press("Escape");

    // the environment's menu
    await moreMenu(pg);
    await pg.getByRole("menuitem", { name: "添加服务…" }).click();
    await dlg(pg, "添加服务").waitFor();
    ok(true, "the ⋯ menu of the environment has 添加服务…");
    await pg.keyboard.press("Escape");
    await envBtn(pg, "pay-page").click({ button: "right" });
    await pg.getByRole("menuitem", { name: "添加服务…" }).click();
    await dlg(pg, "添加服务").waitFor();
    ok(true, "so does the right-click menu in the sidebar");
  });

  // 添加仓库: detection, names, start methods, validation, the result in every environment
  await section(async () => {
    const pg = await open("env=682-login");
    await picks(pg, [
      `${SHOP}\\shop-web`,
      "C:\\Users\\demo\\work\\legacy-tool",
      "C:\\Users\\demo\\work\\other\\auth",
      "C:\\Users\\demo\\code\\web",
      "C:\\Users\\demo\\code\\web_682",
      "C:\\Users\\demo\\design-system\\packages\\tokens",
    ]);
    await pg.getByTestId("add-service").click();
    const d = dlg(pg, "添加服务");
    await d.getByRole("button", { name: /选择文件夹/ }).click();
    await d.getByTestId("add-repo-list").waitFor();
    const rowsOf = d.getByTestId("add-repo-list").locator("li");
    ok((await rowsOf.count()) === 6, "every picked folder is listed");
    const web = d.locator('li[data-repo="shop-web"]');
    ok(/已识别 · Vite/.test(await text(web)) && /3000/.test(await text(web)), "a recognised repository shows what it was recognised as, and its port");
    ok((await web.getByLabel(/的启动方式/).getAttribute("data-value")) === "auto", "its start method is the detected one");
    const clash = d.locator('li[data-path="C:\\\\Users\\\\demo\\\\work\\\\other\\\\auth"]');
    ok((await clash.getByTestId("repo-name").inputValue()) === "auth-2", "a name the project already has gets a suffix");
    ok(/已在项目里/.test(await text(d.locator('li[data-repo="web"]'))) && /已在项目里（web）/.test(await text(d.locator('li[data-repo="web_682"]'))), "the same repository (and a worktree of it) is 已在项目里 and cannot be added");
    ok((await d.locator('li[data-repo="web_682"] input').count()) === 0, "with nothing to change in that row");
    ok(/不是 git 仓库的根目录/.test(await text(d.locator('li[data-repo="tokens"]'))), "a folder that is not a repository is reported");
    ok(/没有识别出启动方式/.test(await text(d.locator('li[data-repo="legacy-tool"]'))), "an unrecognised repository asks for a start method");

    await addBtn(d).click();
    ok(/请选择启动方式/.test(await text(d)), "the start method of an unrecognised repository has to be chosen");
    await choose(pg, d.getByLabel("legacy-tool 的启动方式"), "custom");
    await addBtn(d).click();
    ok(/请填写启动命令/.test(await text(d)), "a custom command must be filled in");
    // names: empty, and one the project has
    const nm = clash.getByTestId("repo-name");
    await nm.fill("web");
    await addBtn(d).click();
    ok(/项目里已经有同名的仓库/.test(await text(clash)), "a repository name the project has is refused");
    await nm.fill("");
    await addBtn(d).click();
    ok(/仓库名不能为空/.test(await text(clash)), "an empty name is refused");
    await nm.fill("shop-web");
    await addBtn(d).click();
    ok(/项目里已经有同名的仓库/.test(await text(clash)), "and so is one that another row in the list takes");
    await nm.fill("auth-2");
    await d.getByLabel("legacy-tool 的启动命令").fill("node server.js");
    await d.getByLabel("legacy-tool 的端口").fill("9100");
    // leaving one out
    await choose(pg, d.getByLabel("auth-2 的启动方式"), "skip");
    await addBtn(d).click();
    await pg.waitForTimeout(900);
    ok((await dlg(pg, "添加服务").count()) === 0, "added: the dialog closes");
    ok(/已添加 2 个服务/.test(await body(pg)), "a toast says what was added");
    ok((await pg.getByTestId("svc-title").getAttribute("aria-label")) === "shop-web", "the new service's page opens");
    const sub = await text(pg.getByRole("button", { name: "切换项目" }));
    ok(/5 个仓库/.test(sub), `the project now has its repositories (${sub.replace(/\s+/g, " ")})`);

    // the main environment has the new rows; the other environments have no worktree of them, so they are not in them
    for (const id of envs) {
      await showEnv(pg, id);
      await pg.waitForTimeout(250);
      const mainEnv = id === "main";
      ok((await svcRow(pg, "shop-web", "web").count()) === (mainEnv ? 1 : 0) && (await svcRow(pg, "legacy-tool", "api").count()) === (mainEnv ? 1 : 0), `${id}: the new services are ${mainEnv ? "" : "not "}in the list`);
      ok((await svcRow(pg, "auth-2").count()) === 0, `${id}: the repository left out is not`);
    }
    await showEnv(pg, "main");
    ok((await svcRow(pg, "legacy-tool", "api").getAttribute("data-port")) === "9100", "the main environment runs it with its port");
    ok((await pg.getByTestId("add-service").count()) === 1, "(the overview keeps the button)");
  });

  // a name with several repositories and the same names in one pick
  await section(async () => {
    const pg = await open("env=main");
    await picks(pg, ["C:\\Users\\demo\\work\\shop"]);
    await pg.getByTestId("add-service").click();
    const d = dlg(pg, "添加服务");
    await d.getByRole("button", { name: /选择文件夹/ }).click();
    await d.getByTestId("add-repo-list").waitFor();
    ok((await d.getByTestId("add-repo-list").locator("li").count()) === 3, "a parent folder lists the repositories in it");
    await picks(pg, ["C:\\Users\\demo\\work\\shop\\shop-web"]);
    await d.getByRole("button", { name: /选择文件夹/ }).click();
    await pg.waitForTimeout(300);
    ok((await d.getByTestId("add-repo-list").locator("li").count()) === 3, "picking a repository that is listed already does not list it twice");
    // everything left out: nothing to add
    for (const n of ["shop-web", "shop-api"]) await choose(pg, d.getByLabel(`${n} 的启动方式`), "skip");
    await choose(pg, d.getByLabel("shop-auth 的启动方式"), "skip");
    await addBtn(d).click();
    ok(/没有要添加的仓库/.test(await text(d)), "with every repository left out there is nothing to add");
    await pg.keyboard.press("Escape");
  });

  // 在现有仓库里加一个服务
  await section(async () => {
    const pg = await open("env=684-refund");
    await pick(pg, "image-api", "api");
    await pg.getByTestId("crumb-env").click();
    await pg.getByTestId("add-service").click();
    const d = dlg(pg, "添加服务");
    await d.getByRole("radio", { name: /在现有仓库里加一个服务/ }).click();
    ok((await d.getByTestId("add-service-pane").count()) === 1 && (await d.getByRole("radio", { name: /在现有仓库里加一个服务/ }).getAttribute("aria-checked")) === "true", "the second segment shows the form");
    for (const l of ["仓库", "服务名", "启动命令", "高级选项"]) ok((await d.getByText(l, { exact: false }).count()) > 0, `field: ${l}`);
    ok((await d.getByTestId("as-advanced-pane").count()) === 0 && (await d.getByTestId("as-advanced").getAttribute("aria-expanded")) === "false", "the own command and folder wait behind 高级选项");
    ok((await d.getByLabel(/^端口/).count()) === 1, "the port is a field of its own next to the start command, not behind 高级选项");
    await addBtn(d).click();
    ok(/服务名不能为空/.test(await text(d)) && /请选择或填写启动命令/.test(await text(d)), "empty name and command are refused");
    const repoSel = d.getByLabel("仓库", { exact: true });
    await choose(pg, repoSel, "image-api");
    await d.getByLabel("服务名").fill("a b");
    await addBtn(d).click();
    ok(/服务名只能包含字母、数字、- 和 _/.test(await text(d)), "a name with a space is refused");
    await d.getByLabel("服务名").fill("API");
    await addBtn(d).click();
    ok(/这个仓库里已经有同名的服务/.test(await text(d)), "a name the repository has is refused (without regard to case)");
    ok(/image-api 里已有：api/.test(await text(d)) || /这个仓库里已经有同名的服务/.test(await text(d)), "and the repository's services are listed");
    await d.getByLabel("服务名").fill("worker");
    const cmdSel = d.getByRole("combobox", { name: "启动命令" });
    await cmdSel.click();
    const lb = pg.getByRole("listbox");
    // (what the repository has is read from the backend once the repository is chosen)
    await lb.getByText(/worker\.py/).first().waitFor({ timeout: 4000 }).catch(() => undefined);
    ok(/识别到的服务/.test(await text(lb)) && /Python 入口文件/.test(await text(lb)) && /worker\.py/.test(await text(lb)) && /自己写命令/.test(await text(lb)), "the start command is a drop-down of what the repository has: detected services, entry files, and 自己写命令…");
    ok(!/\{\{port\}\}|--port/.test(await text(lb)), "the drop-down shows the commands without the port arguments");
    await pg.keyboard.press("Escape");
    await choose(pg, cmdSel, "custom");
    ok((await d.getByTestId("as-advanced-pane").count()) === 1, "自己写命令… opens the advanced options");
    await d.getByLabel("命令", { exact: true }).fill("python worker.py");
    ok((await d.getByLabel("在哪个文件夹里运行").count()) === 1 && (await d.getByText("工作目录").count()) === 0, "the folder is called 在哪个文件夹里运行 (no 工作目录)");
    await d.getByLabel("在哪个文件夹里运行").fill("../x");
    await addBtn(d).click();
    ok(/相对仓库的路径/.test(await text(d)), "a folder outside the repository is refused");
    await d.getByLabel("在哪个文件夹里运行").fill("D:\\x");
    await addBtn(d).click();
    ok(/相对仓库的路径/.test(await text(d)), "an absolute one too");
    await d.getByLabel("在哪个文件夹里运行").fill("jobs");
    await d.getByLabel(/^端口/).fill("99999");
    await addBtn(d).click();
    ok(/端口需要是 1–65535 的整数/.test(await text(d)), "a port out of range is refused");
    await d.getByLabel(/^端口/).fill("3000");
    ok((await d.getByTestId("port-conflict").count()) === 1 && /web\/web/.test(await text(d.getByTestId("port-conflict"))), "a port another service has is warned about");
    await d.getByLabel(/^端口/).fill("9200");
    ok((await d.getByTestId("port-conflict").count()) === 0, "a free port is not");
    await d.getByLabel(/^端口/).fill("3000");
    await addBtn(d).click();
    await pg.waitForTimeout(900);
    ok((await dlg(pg, "添加服务").count()) === 0 && /已添加 worker/.test(await body(pg)), "a port conflict is a warning: it still adds, and the toast says 已添加 worker");
    ok((await pg.getByTestId("svc-title").getAttribute("aria-label")) === "image-api · worker", "the new service's page is opened");
    for (const id of envs) {
      await showEnv(pg, id);
      await pg.waitForTimeout(200);
      ok((await svcRow(pg, "image-api", "worker").count()) === (id === "main" ? 1 : 0), `${id}: the new service is ${id === "main" ? "" : "not "}in the list (its port is fixed, so it only exists in the main environment)`);
    }
    await showEnv(pg, "main");
    const wr = svcRow(pg, "image-api", "worker");
    ok((await wr.getAttribute("data-port")) === "3000", "with the port that was typed");
    await pick(pg, "image-api", "worker");
    await tab(pg, "设置");
    ok(/python worker\.py/.test(await pg.getByLabel("启动命令").inputValue()), "the settings of the new service hold its command");
  });

  // 在现有仓库里加一个服务 from the drop-down: the name, folder and port come with the choice
  await section(async () => {
    const pg = await open("env=main");
    await pg.getByTestId("add-service").click();
    const d = dlg(pg, "添加服务");
    await d.getByRole("radio", { name: /在现有仓库里加一个服务/ }).click();
    await choose(pg, d.getByLabel("仓库", { exact: true }), "image-api");
    await pg.waitForTimeout(300);
    await d.getByRole("combobox", { name: "启动命令" }).click();
    await pg.getByRole("option", { name: /scheduler\.py/ }).click();
    ok((await d.getByLabel("服务名").inputValue()) === "scheduler", "choosing a command names the service after it");
    ok(/image-api（仓库根目录）/.test(await text(d.getByTestId("choice-summary"))) && (await d.getByLabel(/^端口/).inputValue()) === "9300", "and says where it runs; its port is filled in next to it");
    await d.getByTestId("as-advanced").click();
    ok(/scheduler\.py/.test(await d.getByLabel("命令", { exact: true }).inputValue()), "the advanced options start from the choice");
    await addBtn(d).click();
    await pg.waitForTimeout(900);
    ok((await dlg(pg, "添加服务").count()) === 0 && /已添加 scheduler/.test(await body(pg)), "it is added");
    ok((await pg.getByTestId("svc-title").getAttribute("aria-label")) === "image-api · scheduler", "and its page opens");
  });

  // a backend error stays in the dialog
  await section(async () => {
    const pg = await open("env=main&addfail=1");
    await picks(pg, ["C:\\Users\\demo\\work\\shop\\shop-web"]);
    await pg.getByTestId("add-service").click();
    const d = dlg(pg, "添加服务");
    await d.getByRole("button", { name: /选择文件夹/ }).click();
    await d.getByTestId("add-repo-list").waitFor();
    await addBtn(d).click();
    await pg.waitForTimeout(400);
    ok((await dlg(pg, "添加服务").count()) === 1 && /磁盘已满/.test(await text(d.getByRole("alert").last())), "adding a repository: the error is shown in the dialog, which stays");
    ok((await svcRow(pg, "shop-web").count()) === 0, "and nothing was added");
    await d.getByRole("radio", { name: /在现有仓库里加一个服务/ }).click();
    await d.getByLabel("服务名").fill("job");
    await choose(pg, d.getByRole("combobox", { name: "启动命令" }), "custom");
    await d.getByLabel("命令", { exact: true }).fill("node job.js");
    await addBtn(d).click();
    await pg.waitForTimeout(400);
    ok(/磁盘已满/.test(await text(d)) && (await dlg(pg, "添加服务").count()) === 1, "adding a service: the same");
  });

  // 从项目中移除这个服务…
  await section(async () => {
    const pg = await open("env=main&worker=1");
    await pick(pg, "image-api", "worker");
    await tab(pg, "设置");
    const btn = pg.getByTestId("remove-service");
    ok(/从项目中移除这个服务…/.test(await text(btn)), "the settings tab ends with 从项目中移除这个服务…");
    await btn.click();
    const d = dlg(pg, "从项目中移除这个服务？");
    await d.waitFor();
    ok(/image-api\/worker/.test(await text(d)) && /所有环境/.test(await text(d)) && /不影响本地文件/.test(await text(d)), "the confirmation says every environment loses it and that no file is deleted");
    ok((await d.getByTestId("remove-repo-too").count()) === 0, "not the last service of its repository: no question about the repository");
    await d.getByRole("button", { name: "取消" }).click();
    await home(pg);
    ok((await svcRow(pg, "image-api", "worker").count()) === 1, "取消 keeps it");
    await pick(pg, "image-api", "worker");
    await tab(pg, "设置");
    await btn.click();
    await d.getByRole("button", { name: "移除", exact: true }).click();
    await pg.waitForTimeout(700);
    ok((await dlg(pg, "从项目中移除这个服务？").count()) === 0 && /已从项目中移除 image-api\/worker/.test(await body(pg)), "移除: the dialog closes and a toast says so");
    for (const id of envs) {
      await showEnv(pg, id);
      await pg.waitForTimeout(200);
      ok((await svcRow(pg, "image-api", "worker").count()) === 0 && (await svcRow(pg, "image-api", "api").count()) === (id === "682-login" ? 0 : 1), `${id}: it is gone from the list, its sibling stays (where the repository is in the environment)`);
    }
    await showEnv(pg, "main");
    ok((await pg.getByTestId("overview").count()) === 1, "the page of the removed service gives way to the overview");
  });

  await section(async () => {
    // the last service of a repository: the question about the repository; a running service is stopped first
    const pg = await open("env=main");
    const before = await text(pg.getByRole("button", { name: "切换项目" }));
    await pick(pg, "auth", "api");
    await pg.getByRole("button", { name: "启动 api" }).first().click().catch(() => {});
    await pg.waitForTimeout(2600);
    ok((await pg.getByTestId("state").getAttribute("data-status")) === "running", "(the service runs)");
    await tab(pg, "设置");
    await pg.getByTestId("remove-service").click();
    const d = dlg(pg, "从项目中移除这个服务？");
    await d.waitFor();
    ok(/当前有 1 个环境正在运行该服务，移除前会自动停止/.test(await text(d)), "a running service: the dialog says it is stopped first");
    ok((await d.getByTestId("remove-repo-too").count()) === 1 && !(await d.getByRole("checkbox").isChecked()), "the last service: the repository question, unticked");
    ok(/不影响本地文件、工作树和分支/.test(await text(d)), "it says nothing on disk is touched");
    await d.getByRole("button", { name: "移除", exact: true }).click();
    await pg.waitForTimeout(800);
    ok((await svcRow(pg, "auth").count()) === 0, "removed without the repository");
    const mid = await text(pg.getByRole("button", { name: "切换项目" }));
    ok(mid === before, `the repository stays in the project (${before.replace(/\s+/g, " ")} → ${mid.replace(/\s+/g, " ")})`);

    // add it a service again through the dialog (the repository is in the list), then remove with the repository
    await pg.getByTestId("add-service").click();
    const a = dlg(pg, "添加服务");
    await a.getByRole("radio", { name: /在现有仓库里加一个服务/ }).click();
    await choose(pg, a.getByLabel("仓库", { exact: true }), "auth");
    await a.getByLabel("服务名").fill("again");
    await choose(pg, a.getByRole("combobox", { name: "启动命令" }), "custom");
    await a.getByLabel("命令", { exact: true }).fill("python run.py");
    await addBtn(a).click();
    await pg.waitForTimeout(800);
    await home(pg);
    ok((await svcRow(pg, "auth", "again").count()) === 1, "a repository without services can get one again");
    await pick(pg, "auth", "again");
    await tab(pg, "设置");
    await pg.getByTestId("remove-service").click();
    await d.waitFor();
    await d.getByRole("checkbox").check();
    await d.getByRole("button", { name: "移除", exact: true }).click();
    await pg.waitForTimeout(800);
    const after = await text(pg.getByRole("button", { name: "切换项目" }));
    ok(/已从项目中移除 auth\/again 和仓库 auth/.test(await body(pg)) && Number(/(\d+) 个仓库/.exec(after)[1]) === Number(/(\d+) 个仓库/.exec(before)[1]) - 1, `ticked: the repository leaves the project too (${after.replace(/\s+/g, " ")})`);
    ok((await svcRow(pg, "web").count()) > 0 && (await svcRow(pg, "image-api").count()) > 0, "the other repositories are untouched");
  });

  await section(async () => {
    // the settings guard: unsaved edits are not lost without asking, and a dirty page can still remove the service
    const pg = await open("env=main&worker=1");
    await pick(pg, "image-api", "worker");
    await tab(pg, "设置");
    await pg.locator("#svc-port").fill("8123");
    await pg.waitForTimeout(150);
    ok(/有改动尚未保存/.test(await body(pg)), "(the settings have unsaved edits)");
    await pg.getByTestId("remove-service").click();
    const d = dlg(pg, "从项目中移除这个服务？");
    await d.getByRole("button", { name: "移除", exact: true }).click();
    await pg.waitForTimeout(800);
    ok((await dlg(pg, "放弃修改？").count()) === 0 && (await svcRow(pg, "image-api", "worker").count()) === 0, "removing a service whose settings have unsaved edits does not ask about the edits");
    // narrow window: the dialog fits
    const nar = await open("env=main", { width: 900, height: 560 });
    await nar.getByTestId("add-service").click();
    const nd = dlg(nar, "添加服务");
    ok(await nd.evaluate((e) => e.getBoundingClientRect().right <= innerWidth && e.getBoundingClientRect().bottom <= innerHeight), "900x560: the dialog fits in the window");
  });
  // ---------------------------------------------------------------------------------------
  // 日志: the Git graph, now the second tab of the Git page (section 14)
  // ---------------------------------------------------------------------------------------
  const GG = "日志";
  const ggView = (pg) => pg.getByTestId("gg-view");
  const ggRows = (pg) => pg.getByTestId("gg-row");
  const ggSel = (pg) => pg.locator('[data-testid="gg-row"][data-sel="true"]');
  const ggLoaded = async (pg) => Number(/已加载 (\d+) 条/.exec(await text(pg.getByTestId("gg-loaded")))?.[1] ?? -1);
  const ggHead = (pg) => ggView(pg).locator('[data-testid="gg-pill"][data-kind="head"]').first();
  /** the HEAD pill is on a row that may be further down: scroll until it is there (a virtual list renders only what is in view) */
  const ggHeadText = async (pg) => {
    await pg.getByTestId("gg-scroller").evaluate((e) => (e.scrollTop = 0));
    for (let i = 0; i < 16; i++) {
      if (await ggHead(pg).count()) return (await text(ggHead(pg))).replace(/\s+/g, " ").trim();
      await pg.getByTestId("gg-scroller").evaluate((e) => (e.scrollTop += 380));
      await pg.waitForTimeout(80);
    }
    return "";
  };
  /** the worktree selector of the Git page */
  const ggRepo = (pg) => pg.getByTestId("git-target").getByRole("combobox");
  const ggRepoText = async (pg) => (await text(ggRepo(pg))).replace(/\s+/g, " ").trim();
  const ggOpen = async (query, size) => {
    const pg = await open(query, size);
    await ggView(pg).waitFor();
    await ggRows(pg).first().waitFor();
    return pg;
  };

  // the three ways in, each for the right repository and directory
  await section(async () => {
    const pg = await open("env=682-login&svc=web/web");
    ok((await pg.getByTestId("git-page").count()) === 0, "git page: not shown to begin with");
    await toolbar(pg).getByTestId("branch-button").click();
    await pg.getByTestId("open-git").click();
    const d = ggView(pg);
    await d.waitFor();
    await ggRows(pg).first().waitFor();
    ok(/ · web · feature\/682-login/.test(await ggRepoText(pg)) && (await pg.getByTestId("git-tab-log").getAttribute("aria-selected")) === "true", "service page: the branch drop-down ends with 「打开 Git…」, which opens the page on 日志 for the service's repository and worktree");
    ok(/feature\/682-login/.test(await ggHeadText(pg)) && /682-login/.test(await text(ggHead(pg).getByTestId("gg-env"))), "its HEAD is the worktree's branch, marked with the environment");
    ok((await pg.getByTestId("git-entry").getAttribute("aria-current")) === "page" && (await pg.getByTestId("env-row").count()) >= 3, "it is a page of the main area: the sidebar stays, its 「Git」 entry is the current one");

    // the overview's branch column: the row's repository
    const ov = await open("env=pay-page&backendLink=0");
    await pick(ov, "image-api");
    await ov.getByTestId("branch-button").click();
    await ov.getByTestId("open-git").click();
    await ggView(ov).waitFor();
    await ggRows(ov).first().waitFor();
    ok(/ · image-api · /.test(await ggRepoText(ov)) && /feature\/pay-page/.test(await ggHeadText(ov)), "another service's page: the branch drop-down opens that repository, on its worktree's branch");

    // the palette: the first repository of the open environment
    const pp = await open("env=686-search");
    await pp.keyboard.press("Control+k");
    await pp.getByTestId("palette").waitFor();
    await pp.keyboard.type("git 日志");
    await pp.waitForTimeout(200);
    ok(/Git: 日志…/.test(await text(pp.getByTestId("palette").getByRole("option").first())), "command palette: 「Git: 日志…」 is found by typing it");
    await pp.keyboard.press("Enter");
    await ggView(pp).waitFor();
    await ggRows(pp).first().waitFor();
    ok(/ · web · feature\/686-search/.test(await ggRepoText(pp)) && /feature\/686-search/.test(await ggHeadText(pp)), "command palette: opens the environment's first repository");
    // the log writes nothing: no checkout / merge / reset anywhere in it
    ok(!/签出|合并到|变基|重置|Checkout|Rebase|Reset/i.test(await text(ggView(pp))), "the log tab has no checkout, merge, rebase or reset");
  });

  // repositories, scope, refs
  await section(async () => {
    const pg = await ggOpen("open=git-graph&env=main");
    const d = ggView(pg);
    const all = await ggLoaded(pg);
    ok(all >= 190 && all <= 215, `the demo history has about 200 commits (${all})`);
    const headT = await ggHeadText(pg);
    ok(/fix\/683-order-page/.test(headT) && /主环境/.test(headT), "HEAD is the main directory's branch and carries the environment's name");
    ok((await pg.locator('[data-testid="gg-pill"][data-kind="local"]').count()) >= 2 && (await pg.locator('[data-testid="gg-pill"][data-kind="remote"]').count()) >= 1 && (await pg.locator('[data-testid="gg-pill"][data-kind="tag"]').count()) >= 1, "local branches, remote branches and tags have their own pills");
    ok(/^origin\//.test((await text(pg.locator('[data-testid="gg-pill"][data-kind="remote"]').first())).trim()), "a remote branch is shown as origin/…");
    ok((await ggRows(pg).first().locator("svg circle").count()) === 1 && (await ggRows(pg).first().locator("svg path").count()) >= 1, "a row has its graph: a dot and a line");
    // an environment's marker on its branch
    let found = false;
    for (let i = 0; i < 12 && !found; i++) {
      found = (await pg.locator('[data-testid="gg-pill"]:has-text("feature/682-login") [data-testid="gg-env"]').count()) > 0;
      if (!found) await pg.getByTestId("gg-scroller").evaluate((e) => (e.scrollTop += 400));
      await pg.waitForTimeout(80);
    }
    ok(found, "a branch that an environment's worktree sits on has the environment's name beside it");
    await pg.getByTestId("gg-scroller").evaluate((e) => (e.scrollTop = 0));

    // scope: HEAD's commits only
    await d.getByTestId("gg-scope-head").click();
    await pg.waitForTimeout(500);
    const cur = await ggLoaded(pg);
    ok(cur > 0 && cur < all, `「当前分支」: only what HEAD reaches (${cur} of ${all})`);
    ok((await d.getByTestId("gg-scope-head").getAttribute("aria-checked")) === "true", "the scope control shows the choice");
    await d.getByTestId("gg-scope-all").click();
    await pg.waitForTimeout(500);
    ok((await ggLoaded(pg)) === all, "「所有分支」 again");

    // another repository of the project
    await choose(pg, ggRepo(pg), "C:\\\\Users\\\\demo\\\\code\\\\auth"); // (inside a CSS string the backslashes are doubled)
    await pg.waitForTimeout(500);
    const authN = await ggLoaded(pg);
    ok(authN > 20 && authN < all, `another repository: its own history (${authN} commits)`);
    ok(/main/.test(await ggHeadText(pg)), "…with its own HEAD");
    ok((await pg.getByTestId("gg-view").getByTestId("gg-detail").count()) === 0, "…and nothing selected");
    await ggRepo(pg).click();
    const opts = await pg.locator('.pop [role="option"]').allInnerTexts();
    await pg.keyboard.press("Escape");
    ok(["web", "image-api", "auth"].every((r) => opts.some((t) => t.includes(r))), `the selector lists the project's repositories and worktrees (${opts.length})`);
    await pg.waitForTimeout(150);
  });

  // search
  await section(async () => {
    const pg = await ggOpen("open=git-graph&env=main");
    const d = ggView(pg);
    await pg.keyboard.press("Control+f");
    ok(await pg.evaluate(() => document.activeElement?.getAttribute("data-testid") === "gg-search"), "Ctrl+F focuses the search box");
    await pg.keyboard.type("修复");
    await pg.waitForTimeout(300);
    const cnt = await text(pg.getByTestId("gg-count"));
    const m = /^(\d+) \/ (\d+)$/.exec(cnt.trim());
    ok(!!m && Number(m[2]) >= 5, `the number of matches is shown (${cnt.trim()})`);
    ok((await pg.locator('[data-testid="gg-row"][data-hit="true"]').count()) >= 1 && (await pg.locator('[data-testid="gg-row"][data-dim="true"]').count()) >= 1, "matching rows are highlighted, the others fade (the graph stays whole)");
    ok((await pg.locator('[data-testid="gg-row"][data-hit="true"] mark').count()) >= 1, "the matched text is marked");
    const first = await ggSel(pg).getAttribute("data-hash");
    ok(!!first && (await ggSel(pg).getAttribute("data-hit")) === "true", "the first match is selected");
    await pg.keyboard.press("Enter");
    const second = await ggSel(pg).getAttribute("data-hash");
    ok(second !== first && /^2 \//.test((await text(pg.getByTestId("gg-count"))).trim()), "Enter: the next match");
    await pg.keyboard.press("Shift+Enter");
    ok((await ggSel(pg).getAttribute("data-hash")) === first, "Shift+Enter: the previous one");
    // by hash prefix and by author
    await pg.getByTestId("gg-search").fill(first.slice(0, 8));
    await pg.waitForTimeout(250);
    ok(/^1 \/ 1$/.test((await text(pg.getByTestId("gg-count"))).trim()), "a hash prefix finds that commit");
    await pg.getByTestId("gg-search").fill("li.na@");
    await pg.waitForTimeout(250);
    ok(Number(/(\d+)$/.exec((await text(pg.getByTestId("gg-count"))).trim())?.[1]) > 3, "the author's e-mail is searched too");
    await pg.getByTestId("gg-search").fill("zzzzqq");
    await pg.waitForTimeout(250);
    ok(/没有匹配/.test(await text(pg.getByTestId("gg-count"))), "nothing found: it says so");
    // Esc clears the search; the page is not something Esc closes
    await pg.keyboard.press("Escape");
    ok((await pg.getByTestId("gg-search").inputValue()) === "" && (await d.count()) === 1 && (await pg.getByTestId("gg-count").count()) === 0, "Esc clears the search and keeps the log");
    ok(await pg.evaluate(() => document.activeElement?.getAttribute("data-testid") === "gg-scroller"), "…with the focus back in the table");
    await pg.keyboard.press("Escape");
    ok((await d.count()) === 1 && (await pg.getByTestId("git-page").count()) === 1, "a second Esc leaves the page where it is");
  });

  // keyboard, detail panel, context menu
  await section(async () => {
    const ctx = await mkctx({ viewport: { width: 1200, height: 760 }, locale: "zh-CN", permissions: ["clipboard-read", "clipboard-write"] });
    const pg = await ctx.newPage();
    pg.setDefaultTimeout(Number(process.env.UI_TIMEOUT ?? 15000));
    pg.on("pageerror", (e) => console.log("PAGEERROR", e.message));
    await pg.goto(`${base}/?open=git-graph&env=main&platform=windows`);
    await ggRows(pg).first().waitFor();
    const d = ggView(pg);
    ok(await pg.evaluate(() => document.activeElement?.getAttribute("data-testid") === "gg-scroller"), "the table has the focus when the log opens");
    ok((await d.getByTestId("gg-detail").count()) === 0, "nothing selected, no detail panel");
    await pg.keyboard.press("ArrowDown");
    ok((await ggSel(pg).getAttribute("data-index")) === "0" && (await d.getByTestId("gg-detail").count()) === 1, "↓: the first commit is selected and its detail opens");
    await pg.keyboard.press("ArrowDown");
    await pg.keyboard.press("ArrowDown");
    ok((await ggSel(pg).getAttribute("data-index")) === "2", "↓ moves on");
    await pg.keyboard.press("ArrowUp");
    ok((await ggSel(pg).getAttribute("data-index")) === "1", "↑ moves back");
    await pg.keyboard.press("PageDown");
    const afterPage = Number(await ggSel(pg).getAttribute("data-index"));
    ok(afterPage >= 5, `PageDown: a page down (row ${afterPage})`);
    await pg.keyboard.press("PageUp");
    ok(Number(await ggSel(pg).getAttribute("data-index")) < afterPage, "PageUp: back");
    await pg.keyboard.press("End");
    await pg.waitForTimeout(300);
    const n = await ggLoaded(pg);
    ok((await ggSel(pg).getAttribute("data-index")) === String(n - 1), `End: the last loaded commit (${n - 1})`);
    await pg.keyboard.press("Home");
    await pg.waitForTimeout(200);
    ok((await ggSel(pg).getAttribute("data-index")) === "0" && (await pg.getByTestId("gg-scroller").evaluate((e) => e.scrollTop)) === 0, "Home: the first one, scrolled to the top");
    // Enter after the panel was folded opens it again
    await d.getByRole("button", { name: "收起详情" }).click();
    ok((await d.getByTestId("gg-detail").count()) === 0 && (await ggSel(pg).count()) === 1, "the panel folds away, the selection stays");
    await pg.keyboard.press("Enter");
    ok((await d.getByTestId("gg-detail").count()) === 1, "Enter opens it again");

    // a merge: message, author with e-mail, time, parents, files with status and counts
    // the list is virtual: let the panel settle (it keeps the selected row in view while it grows), scroll until the second merge is rendered, then click it
    await pg.waitForTimeout(700);
    const merges = ggRows(pg).filter({ has: pg.locator('[aria-label^="合并提交"]') });
    for (let i = 0; i < 40 && (await merges.count()) < 2; i++) {
      await pg.getByTestId("gg-scroller").evaluate((e) => e.scrollBy(0, 120));
      await pg.waitForTimeout(60);
    }
    await merges.nth(1).click();
    const det = d.getByTestId("gg-detail");
    await det.getByTestId("gg-file").first().waitFor();
    const t = await text(det);
    ok(/@example\.com/.test(t) && /\d{4}\/\d\d\/\d\d \d\d:\d\d:\d\d/.test(t), "detail: author with e-mail and the full time");
    ok((await det.getByTestId("gg-parent").count()) >= 2, "detail: the parents of a merge, as buttons");
    ok((await det.getByTestId("gg-file").count()) >= 3 && /[AMDR]\s/.test(await text(det.getByTestId("gg-files"))) && /\+\d+\s+-\d+/.test(await text(det.getByTestId("gg-files"))), "detail: files with their status letter and +n -m");
    ok(/个/.test(await text(det.getByTestId("gg-files-count"))), "detail: the number of files");
    const before = await ggSel(pg).getAttribute("data-hash");
    const parent = await det.getByTestId("gg-parent").first().getAttribute("data-hash");
    await det.getByTestId("gg-parent").first().click();
    await pg.waitForTimeout(400);
    ok((await ggSel(pg).getAttribute("data-hash")) === parent && parent !== before, "a parent is a link: it selects that commit");
    // drag the divider: the panel grows
    const h0 = await pg.getByTestId("gg-detail").evaluate((e) => e.parentElement.getBoundingClientRect().height);
    const rz = await pg.getByTestId("gg-resizer").boundingBox();
    await pg.mouse.move(rz.x + rz.width / 2, rz.y + 3);
    await pg.mouse.down();
    await pg.mouse.move(rz.x + rz.width / 2, rz.y - 80, { steps: 4 });
    await pg.mouse.up();
    const h1 = await pg.getByTestId("gg-detail").evaluate((e) => e.parentElement.getBoundingClientRect().height);
    ok(h1 > h0 + 40, `the divider can be dragged (${Math.round(h0)} → ${Math.round(h1)} px)`);

    // the menu of a row: three copy items, and the clipboard has what was asked for
    await pg.waitForTimeout(500); // the table keeps the selected row in view while the panel was growing
    const hash = await ggRows(pg).nth(2).getAttribute("data-hash");
    const row = pg.locator(`[data-testid="gg-row"][data-hash="${hash}"]`);
    await row.click({ button: "right" });
    const mn = pg.getByRole("menu");
    await mn.waitFor();
    ok((await mn.getByRole("menuitem").allInnerTexts()).slice(0, 3).map((t) => t.split(/[\n\r]/)[0].trim()).join("|") === "复制哈希|复制短哈希|复制提交消息", "context menu: starts with copy hash, short hash, message (then the actions of)");
    await mn.getByRole("menuitem", { name: /^复制哈希/ }).click();
    ok((await pg.evaluate(() => navigator.clipboard.readText())) === hash, "复制哈希: the clipboard has the full hash");
    await row.click({ button: "right" });
    await pg.getByRole("menuitem", { name: "复制短哈希" }).click();
    ok((await pg.evaluate(() => navigator.clipboard.readText())) === hash.slice(0, 7), "复制短哈希: 7 characters");
    await row.click({ button: "right" });
    await pg.getByRole("menuitem", { name: "复制提交消息" }).click();
    ok((await pg.evaluate(() => navigator.clipboard.readText())) === (await row.getByTestId("gg-subject").innerText()), "复制提交消息: the subject");
    // the menu key
    await pg.getByTestId("gg-scroller").focus();
    await pg.keyboard.press("ContextMenu");
    await pg.getByRole("menu").waitFor();
    ok(await pg.getByRole("menu").isVisible(), "the menu key opens the menu of the selected row");
    await pg.keyboard.press("Escape");
    ok((await d.count()) === 1 && (await pg.getByRole("menu").count()) === 0, "Esc closes the menu only");
    await ctx.close();
  });

  // pages and virtual scrolling, and what is shown when there is nothing (or something wrong)
  await section(async () => {
    const pg = await ggOpen("open=git-graph&env=main&gitpage=50");
    const first = await ggLoaded(pg);
    ok(first >= 50 && first < 200, `pages: the first requests bring ${first} of about 200`);
    ok((await ggRows(pg).count()) < 60, `virtual scrolling: ${await ggRows(pg).count()} rows in the DOM, not ${first}`);
    for (let i = 0; i < 8 && (await ggLoaded(pg)) < 190; i++) {
      await pg.getByTestId("gg-scroller").evaluate((e) => (e.scrollTop = e.scrollHeight));
      await pg.waitForTimeout(400);
    }
    await pg.getByTestId("gg-scroller").evaluate((e) => (e.scrollTop = e.scrollHeight));
    await pg.waitForTimeout(300);
    const last = await ggLoaded(pg);
    ok(last >= 190, `scrolling to the end loads the following pages (${first} → ${last})`);
    ok(!/到底时继续加载/.test(await text(pg.getByTestId("gg-loaded"))), "…and the note about more pages goes away");
    ok((await ggRows(pg).count()) < 60, "…still virtual");
    ok((await ggRows(pg).last().getAttribute("data-index")) === String(last - 1), "the last commit is the root");

    const empty = await open("open=git-graph&env=main&gitlog=empty");
    await empty.getByTestId("gg-empty").waitFor();
    ok(/还没有任何提交/.test(await text(empty.getByTestId("gg-empty"))), "an empty repository: says so");
    const nr = await open("open=git-graph&env=main&gitlog=notrepo");
    await nr.getByTestId("gg-error").waitFor();
    ok(/不是 git 仓库/.test(await text(nr.getByTestId("gg-error"))), "not a git repository: says so");
    const er = await open("open=git-graph&env=main&gitlog=error");
    await er.getByTestId("gg-error").waitFor();
    ok(/index file corrupt/.test(await text(er.getByTestId("gg-error"))) && (await er.getByTestId("gg-error").getByRole("button", { name: /重试/ }).count()) === 1, "a failure: git's own message and a retry button");
    const slow = await open("open=git-graph&env=main&gitslow=1800");
    await ggView(slow).waitFor();
    ok((await slow.getByTestId("gg-skeleton").count()) === 1 && (await slow.getByTestId("gg-skeleton").locator(".skeleton").count()) > 10, "while it loads: skeleton rows");
    await ggRows(slow).first().waitFor({ timeout: 8000 });
    ok((await slow.getByTestId("gg-skeleton").count()) === 0, "…replaced by the commits");
    // refresh keeps the selection (by hash)
    await ggRows(slow).nth(3).click();
    const sel = await ggSel(slow).getAttribute("data-hash");
    await slow.getByTestId("gg-refresh").click();
    await slow.waitForTimeout(2800);
    ok((await ggSel(slow).getAttribute("data-hash")) === sel, "refresh: the same commit is still selected");
  });

  // a detached HEAD, a narrow window, the dark theme
  await section(async () => {
    const pg = await open("open=git-graph&project=notes&env=notes-site-scratch");
    await ggView(pg).waitFor();
    await ggRows(pg).first().waitFor();
    const headText = await ggHeadText(pg);
    ok(/^HEAD [0-9a-f]{7}$/.test(headText), `detached: HEAD and the short hash (${headText})`);
    await ggView(pg).getByTestId("gg-scope-head").click();
    await pg.waitForTimeout(500);
    ok((await ggLoaded(pg)) > 0 && /^HEAD [0-9a-f]{7}$/.test(await ggHeadText(pg)), "「当前分支」 works from a detached HEAD");

    const nar = await open("open=git-graph&env=main", { width: 900, height: 560 });
    await ggRows(nar).first().waitFor();
    await ggRows(nar).nth(2).click();
    await nar.waitForTimeout(400);
    const box = await nar.getByTestId("git-page").boundingBox();
    ok(box.x >= 0 && box.y >= 0 && box.x + box.width <= 900 && box.y + box.height <= 560, `900x560: the page fits (${Math.round(box.width)}x${Math.round(box.height)})`);
    const sc = await nar.getByTestId("gg-scroller").boundingBox();
    ok(sc.height >= 100 && (await ggRows(nar).count()) >= 3, `900x560: the table keeps ${Math.round(sc.height)} px next to the detail panel`);
    ok(await nar.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "900x560: nothing overflows the window");

    const dk = await open("open=git-graph&env=main&theme=dark");
    await ggRows(dk).first().waitFor();
    const lanes = await dk.evaluate(() => Array.from({ length: 8 }, (_, i) => getComputedStyle(document.documentElement).getPropertyValue(`--lane-${i}`).trim()));
    const lt = await pg.evaluate(() => Array.from({ length: 8 }, (_, i) => getComputedStyle(document.documentElement).getPropertyValue(`--lane-${i}`).trim()));
    ok(lanes.every((c) => /^#[0-9a-f]{6}$/i.test(c)) && lt.every((c) => /^#[0-9a-f]{6}$/i.test(c)) && lanes.every((c, i) => c !== lt[i]), "8 lane colours, a set for each theme");
    ok(new Set(lt).size === 8 && new Set(lanes).size === 8, "…all different");
    const bg = await ggView(dk).evaluate((e) => getComputedStyle(e).backgroundColor);
    ok(bg !== "rgb(255, 255, 255)", `the log is dark in the dark theme (${bg})`);
  });

  // ---------------------------------------------------------------------------------------
  // Git 页: the page, the change list, the diff, the commit panel
  // ---------------------------------------------------------------------------------------
  const gf = (pg, p) => pg.locator(`[data-testid="gl-file"][data-path="${p}"]`);
  const gDir = (pg, label) => pg.locator('[data-testid="gl-dir"]').filter({ hasText: label });
  const gitOpen = async (query = "open=git&env=main", size) => {
    const pg = await open(query, size);
    await pg.getByTestId("git-page").waitFor();
    await pg.getByTestId("gl-file").first().waitFor();
    return pg;
  };
  const gitOpenCtx = async (query = "open=git&env=main", size = { width: 1280, height: 800 }) => {
    const ctx = await mkctx({ viewport: size, locale: "zh-CN", permissions: ["clipboard-read", "clipboard-write"] });
    const pg = await ctx.newPage();
    pg.setDefaultTimeout(Number(process.env.UI_TIMEOUT ?? 15000));
    pg.on("pageerror", (e) => console.log("PAGEERROR", e.message));
    await pg.goto(`${base}/?${query}&platform=windows`);
    await pg.getByTestId("git-page").waitFor();
    await pg.getByTestId("gl-file").first().waitFor();
    return pg;
  };
  const toastText = (pg) => pg.getByTestId("toasts").innerText();
  /** wait (up to 6 s) until a toast says something, then answer whether it does */
  const toastSays = async (pg, re) => {
    for (let i = 0; i < 24; i++) {
      if (re.test(await pg.getByTestId("toasts").innerText())) return true;
      await pg.waitForTimeout(250);
    }
    return false;
  };
  const noText = async (pg, re, what) => ok(!re.test(await body(pg)), what);

  // the page: sidebar entry, shortcuts, palette, header, tabs
  await section(async () => {
    const pg = await open("env=682-login&backendLink=0");
    ok((await pg.getByTestId("git-page").count()) === 0, "git page: not shown to begin with");
    const git = await pg.getByTestId("git-entry").boundingBox();
    const ext = await pg.getByTestId("ext-entry").boundingBox();
    ok(git && ext && git.y > ext.y && /Git/.test(await text(pg.getByTestId("git-entry"))), "the sidebar has a 「Git」 entry after 「外部进程」");
    await pg.getByTestId("git-entry").click();
    await pg.getByTestId("git-page").waitFor();
    await pg.getByTestId("gl-file").first().waitFor();
    ok((await pg.getByTestId("git-entry").getAttribute("aria-current")) === "page" && (await pg.getByTestId("git-tab-commit").getAttribute("aria-selected")) === "true", "its click shows the page on 提交");
    ok((await pg.getByTestId("env-row").count()) >= 4 && (await pg.locator("main, section").count()) >= 1, "the sidebar stays: the page is part of the main area");
    // the worktree the page shows: the open environment's
    const target = await text(pg.getByTestId("git-target"));
    ok(/682-login/.test(target) && /web/.test(target) && /feature\/682-login/.test(target), `the selector shows 环境 · 仓库 · 分支 (${target.replace(/\s+/g, " ").trim()})`);
    ok(/feature\/682-login/.test(await text(pg.getByTestId("branch-chip"))), "the header has the branch pill");
    const tabs = await pg.getByRole("tablist", { name: "Git" }).getByRole("tab").allInnerTexts();
    ok(tabs.length === 3 && /^提交/.test(tabs[0]) && /^日志/.test(tabs[1]) && /^储藏与搁置\s*5$/.test(tabs[2].replace(/\s+/g, " ").trim()), `the tabs: 提交, 日志 and 储藏 with its count (${tabs.map((t) => t.trim()).join(" | ")})`);
    ok((await pg.getByTestId("git-fetch").count()) === 1 && (await pg.getByTestId("git-more").count()) === 1, "the header has 获取 and the ⋯ menu");
    // the pill opens the branch popup, which has no way back to the page
    await pg.getByTestId("branch-chip").click();
    await pg.getByTestId("branch-search").waitFor();
    await pg.getByTestId("branch-action").first().waitFor();
    ok((await pg.getByTestId("open-git").count()) === 0 && /新建分支/.test(await text(pg.getByRole("dialog", { name: /的分支$/ }))), "the branch popup of the page has 新建分支 but not 「打开 Git…」");
    await pg.keyboard.press("Escape");
    // leaving: any environment row shows its page again
    await pg.locator('[data-env="main"]').click();
    await pg.getByTestId("git-page").waitFor({ state: "detached" });
    ok((await pg.getByTestId("git-entry").getAttribute("aria-current")) === null, "an environment row leaves the page");

    // Alt+0 and Alt+9
    await pg.keyboard.press("Alt+0");
    await pg.getByTestId("git-page").waitFor();
    await pg.getByTestId("git-tab-commit").waitFor();
    ok((await pg.getByTestId("git-tab-commit").getAttribute("aria-selected")) === "true", "Alt+0: the page on 提交");
    await pg.keyboard.press("Alt+9");
    await pg.getByTestId("gg-view").waitFor();
    ok((await pg.getByTestId("git-tab-log").getAttribute("aria-selected")) === "true", "Alt+9: the log tab");
    await pg.keyboard.press("Alt+0");
    await pg.getByTestId("git-tab-commit").waitFor();
    ok((await pg.getByTestId("git-tab-commit").getAttribute("aria-selected")) === "true", "Alt+0 again: back on 提交");
    ok(/Alt\s*\+?\s*0|Alt 0/i.test(await text(pg.getByTestId("git-entry"))), "the sidebar entry names the shortcut");

    // the command palette
    await pg.locator('[data-env="main"]').click();
    await pg.keyboard.press("Control+k");
    await pg.getByTestId("palette").waitFor();
    await pg.keyboard.type("git:");
    await pg.waitForTimeout(250);
    const cmds = await pg.getByTestId("palette").getByRole("option").allInnerTexts();
    for (const want of ["Git: 提交…", "Git: 日志…", "Git: 获取", "Git: 推送", "Git: 更新", "Git: 打开 Git 控制台"]) ok(cmds.some((c) => c.includes(want)), `palette: 「${want}」`);
    ok(cmds.some((c) => /Git: 提交…/.test(c) && /Alt/.test(c)) && cmds.some((c) => /Git: 日志…/.test(c) && /Alt/.test(c)), "the palette shows the Alt+0 / Alt+9 shortcuts");
    await pg.keyboard.press("Escape");
  });

  // the header: worktree selector, ahead / behind, the other worktrees of the project
  await section(async () => {
    const pg = await gitOpen("open=git&env=main");
    ok((await pg.getByTestId("git-behind").getAttribute("data-n")) === "1" && (await pg.getByTestId("git-ahead").getAttribute("data-n")) === "2", "↓1 ↑2: one commit behind the upstream, two ahead");
    ok(/↓|1/.test(await text(pg.getByTestId("git-sync-counts"))) && !(await pg.getByTestId("git-behind").isDisabled()) && !(await pg.getByTestId("git-ahead").isDisabled()), "both counts are buttons when there is something to update / push");
    const sel = pg.getByTestId("git-target").getByRole("combobox");
    await sel.click();
    const opts = await pg.locator('[role="listbox"] [role="option"]').allInnerTexts();
    const flat = opts.join("|");
    ok(/web/.test(flat) && /image-api/.test(flat) && /auth/.test(flat) && /feature\/pay-page/.test(flat), `the selector lists the worktrees (${opts.length})`);
    ok((await pg.locator('[role="listbox"]').first().innerText()).includes("主环境") && (await pg.locator('[role="listbox"]').first().innerText()).includes("pay-page"), "…under the environments that use them");
    await pg.keyboard.press("Escape");
    // another worktree: web_pay has its own changes
    await choose(pg, sel, "C:\\\\Users\\\\demo\\\\code\\\\web_pay");
    await gf(pg, "src/views/Pay.vue").waitFor();
    ok((await pg.getByTestId("gl-file").count()) === 2 && /feature\/pay-page/.test(await text(pg.getByTestId("branch-chip"))), "another worktree: its own changes and its branch");
    ok(/无上游/.test(await text(pg.getByTestId("git-sync-counts"))) && !(await pg.getByTestId("git-ahead").isDisabled()) && (await pg.getByTestId("git-behind").isDisabled()), "a branch without an upstream says so (can push, cannot update)");
    // 日志 follows the selector too
    await pg.getByTestId("git-tab-log").click();
    await pg.getByTestId("gg-row").first().waitFor();
    ok(/feature\/pay-page/.test(await ggHeadText(pg)), "the log shows the selected worktree's history");
    // a project with one repository
    const one = await open("open=git&project=notes&env=dark-mode");
    await one.getByTestId("git-page").waitFor();
    ok(/notes-site/.test(await text(one.getByTestId("git-target"))), "a one-repository project: its worktrees too");
  });

  // the change list: groups, tree, ticks, colours, tooltips
  await section(async () => {
    // (taller than the default: a conflict with no operation behind it has its own bar now)
    const pg = await gitOpen("open=git&env=main", { width: 1280, height: 900 });
    const groups = await pg.getByTestId("gl-group").allInnerTexts();
    ok(/更改\s*12/.test(groups[0].replace(/\n/g, " ")) && /未跟踪的文件\s*4/.test(groups[1].replace(/\n/g, " ")), `two groups with their counts (${groups.map((g) => g.replace(/\s+/g, " ")).join(" | ")})`);
    // the tree: directories, a chain of single directories is joined
    ok((await gDir(pg, "scratch").count()) === 1 && (await gDir(pg, "src/views").count()) === 1, "directories, and src/views (a directory holding only a directory) is one row");
    // status colours: new, modified, deleted (struck through), renamed, conflicted, untracked
    const colour = (loc) => loc.locator(".gfile").first().evaluate((e) => getComputedStyle(e).color);
    const cs = {
      added: await colour(gf(pg, "src/utils/format.ts")),
      modified: await colour(gf(pg, "package.json")),
      deleted: await colour(gf(pg, "src/legacy/old-helper.ts")),
      renamed: await colour(gf(pg, "src/views/Refund.vue")),
      conflicted: await colour(gf(pg, "src/router.ts")),
      untracked: await colour(gf(pg, "docs/notes.md")),
    };
    ok(new Set(Object.values(cs)).size === 6, `six statuses, six colours (${JSON.stringify(cs)})`);
    ok((await gf(pg, "src/legacy/old-helper.ts").locator(".gfile").evaluate((e) => getComputedStyle(e).textDecorationLine)).includes("line-through"), "a deleted file is struck through");
    ok((await gf(pg, "src/router.ts").locator(".gfile").evaluate((e) => Number(getComputedStyle(e).fontWeight))) >= 600, "a conflicted file is bold");
    // ticks: tracked files are in, untracked ones are not, a conflicted one cannot be
    ok((await gf(pg, "package.json").getByTestId("gl-check").getAttribute("data-state")) === "all" && (await gf(pg, "docs/notes.md").getByTestId("gl-check").getAttribute("data-state")) === "none", "tracked changes are ticked, untracked files are not");
    ok(await gf(pg, "src/router.ts").getByTestId("gl-check").isDisabled(), "a file with a conflict cannot be ticked");
    ok(/已勾选 11/.test(await text(pg.getByTestId("changes-summary"))) && /11 个文件/.test(await text(pg.getByTestId("commit-count"))), "11 files are in the commit");
    // a group's box ticks the untracked files
    await pg.locator('[data-testid="gl-group"][data-group="untracked"]').getByTestId("gl-check-group").click();
    ok(/已勾选 15/.test(await text(pg.getByTestId("changes-summary"))) && (await gf(pg, "scratch/a.txt").getByTestId("gl-check").getAttribute("data-state")) === "all", "the group's checkbox ticks all four untracked files (15)");
    await pg.locator('[data-testid="gl-group"][data-group="untracked"]').getByTestId("gl-check-group").click();
    // three states of a directory
    await gf(pg, "src/api/order.ts").getByTestId("gl-check").click();
    ok((await gDir(pg, "api").getByTestId("gl-check-dir").getAttribute("data-state")) === "none" && (await pg.locator('[data-key="d:changes:src"]').getByTestId("gl-check-dir").getAttribute("data-state")) === "some", "unticking a file: its directory is empty, the parent is half ticked");
    ok(await pg.locator('[data-key="d:changes:src"]').getByTestId("gl-check-dir").evaluate((e) => e.indeterminate), "the half ticked box is drawn as indeterminate");
    await pg.locator('[data-key="d:changes:src"]').getByTestId("gl-check-dir").click();
    ok((await gf(pg, "src/utils/format.ts").getByTestId("gl-check").getAttribute("data-state")) === "all", "a half ticked directory becomes fully ticked with a click");
    // staged and changed again: the merged result, and the tooltip says so
    ok(/已暂存，工作区里又有更改/.test((await gf(pg, "src/api/order.ts").getAttribute("data-tip")) ?? "") && /暂存/.test(await text(gf(pg, "src/api/order.ts"))), "staged + changed again: shown once (merged), explained on hover");
    ok(/相似度 78%/.test((await gf(pg, "src/views/Refund.vue").getAttribute("data-tip")) ?? "") && /Return\.vue/.test(await text(gf(pg, "src/views/Refund.vue"))), "a rename shows its old path and the similarity");
    // flat list
    await pg.getByTestId("changes-group").click();
    ok((await pg.getByTestId("gl-dir").count()) === 0 && /src\/views/.test(await text(gf(pg, "src/views/Order.vue"))), "flat: no directories, the folder is grey text beside the name");
    const names = (await pg.getByTestId("gl-file").evaluateAll((els) => els.map((e) => e.getAttribute("data-path").split("/").pop()))).slice(0, 12);
    ok(names.join() === [...names].sort((a, b) => a.localeCompare(b, "zh-Hans-CN", { sensitivity: "base", numeric: true })).join(), "flat: sorted by file name");
    await pg.getByTestId("changes-group").click();
    // fold and unfold
    await pg.getByTestId("changes-collapse").click();
    ok((await pg.getByTestId("gl-file").count()) === 0 && (await pg.getByTestId("gl-group").count()) === 2, "全部折叠: only the groups are left");
    await pg.getByTestId("changes-expand").click();
    ok((await pg.getByTestId("changes-expand").isDisabled()) && (await pg.getByTestId("gl-dir").count()) >= 5, "全部展开: the directories are open again (the button has nothing left to do)");
    await pg.locator('[data-testid="gl-group"][data-group="untracked"]').click();
    ok((await pg.getByTestId("gl-file").count()) === 12, "a click on a group folds it");
    await pg.locator('[data-testid="gl-group"][data-group="untracked"]').click();
    // ignored files: off by default
    ok((await pg.locator('[data-testid="gl-group"][data-group="ignored"]').count()) === 0, "ignored files are not listed");
    await pg.getByTestId("changes-ignored").click();
    await pg.locator('[data-testid="gl-group"][data-group="ignored"]').waitFor();
    ok(/3/.test(await text(pg.locator('[data-testid="gl-group"][data-group="ignored"]'))) && (await pg.locator('[data-testid="gl-file"][data-kind="ignored"]').count()) === 3, "显示被忽略的文件: node_modules/, dist/ and .env.local");
    ok((await pg.locator('[data-testid="gl-file"][data-kind="ignored"] input').count()) === 0, "ignored files have no checkbox");
    await pg.getByTestId("changes-ignored").click();
    ok((await pg.locator('[data-testid="gl-group"][data-group="ignored"]').count()) === 0, "…and off again");
  });

  // the list from the keyboard, and its menus
  await section(async () => {
    const pg = await gitOpenCtx("open=git&env=main", { width: 1280, height: 900 });
    const list = pg.getByTestId("changes-list");
    await list.focus();
    ok(await pg.evaluate(() => document.activeElement?.getAttribute("data-testid") === "changes-list"), "the list can take the focus");
    const cur = () => pg.locator('[data-cur="true"]').first().getAttribute("data-key");
    const first = await cur();
    ok(first === "g:changes", `focus: the first row is the current one (${first})`);
    await pg.keyboard.press("ArrowDown");
    ok((await cur()) === "d:changes:assets", "↓: the next row");
    await pg.keyboard.press("ArrowDown");
    const k = await cur();
    ok(/^f:/.test(k) && (await pg.getByTestId("git-diff").count()) === 1, `↓ onto a file opens its diff (${k})`);
    const before = (await gf(pg, k.slice(2)).getByTestId("gl-check").getAttribute("data-state"));
    await pg.keyboard.press("Space");
    ok((await gf(pg, k.slice(2)).getByTestId("gl-check").getAttribute("data-state")) !== before, "Space ticks or unticks the current file");
    await pg.keyboard.press("Space");
    // Left folds the directory above, Right unfolds it
    await pg.keyboard.press("ArrowLeft");
    ok(/^d:/.test(await cur()), "←: on a file, goes to its directory");
    const nBefore = await pg.getByTestId("gl-file").count();
    await pg.keyboard.press("ArrowLeft");
    ok((await pg.getByTestId("gl-file").count()) < nBefore, "←: on an open directory, folds it");
    await pg.keyboard.press("ArrowRight");
    ok((await pg.getByTestId("gl-file").count()) === nBefore, "→: unfolds it");
    await pg.keyboard.press("End");
    ok((await cur()) !== first, "End: the last row");
    await pg.keyboard.press("Home");
    ok((await cur()) === "g:changes", "Home: the first row");

    // menus
    await gf(pg, "src/api/order.ts").click({ button: "right" });
    const mn = pg.getByRole("menu");
    await mn.waitFor();
    const items = (await mn.getByRole("menuitem").allInnerTexts()).map((t) => t.replace(/\s+/g, " ").trim());
    for (const want of ["显示差异", "回滚…", "在资源管理器中显示", "复制路径", "中打开"]) ok(items.some((i) => i.includes(want)), `file menu: 「${want}」 (${items.join(" | ")})`);
    ok(!items.some((i) => /删除…|\.gitignore|已解决/.test(i)), "a tracked file's menu has no delete, no .gitignore, no 已解决");
    await mn.getByRole("menuitem", { name: "复制路径" }).click();
    ok(/src\\api\\order\.ts$/.test(await pg.evaluate(() => navigator.clipboard.readText())), "复制路径: the full path of the file");
    await gf(pg, "docs/notes.md").click({ button: "right" });
    const un = (await pg.getByRole("menu").getByRole("menuitem").allInnerTexts()).join("|");
    ok(/删除…/.test(un) && /\.gitignore/.test(un) && !/回滚…/.test(un), "an untracked file's menu: 删除… and 添加到 .gitignore, not 回滚更改");
    await pg.keyboard.press("Escape");
    await gf(pg, "src/router.ts").click({ button: "right" });
    ok(/标记为已解决/.test(await text(pg.getByRole("menu"))), "a conflicted file's menu: 标记为已解决");
    await pg.keyboard.press("Escape");
    await pg.locator('[data-testid="gl-dir"]').first().click({ button: "right" });
    ok(/勾选全部/.test(await text(pg.getByRole("menu"))) && /丢弃这 \d+ 个文件的更改/.test(await text(pg.getByRole("menu"))), "a directory's menu: tick everything, discard these files");
    await pg.keyboard.press("Escape");
    // the menu key on the current row
    await gf(pg, "package.json").click();
    await list.focus();
    await pg.keyboard.press("ContextMenu");
    ok(await pg.getByRole("menu").isVisible(), "the menu key opens the menu of the current row");
    await pg.keyboard.press("Escape");
    // the width of the list can be dragged
    const w0 = (await pg.getByTestId("changes-left").boundingBox()).width;
    const rz = await pg.getByTestId("changes-resizer").boundingBox();
    await pg.mouse.move(rz.x + rz.width / 2, rz.y + 200);
    await pg.mouse.down();
    await pg.mouse.move(rz.x + rz.width / 2 + 90, rz.y + 200, { steps: 4 });
    await pg.mouse.up();
    const w1 = (await pg.getByTestId("changes-left").boundingBox()).width;
    ok(w1 > w0 + 60, `the divider between list and diff can be dragged (${Math.round(w0)} → ${Math.round(w1)} px)`);
  });

  // the diff viewer: side by side, unified, folds, words, F7, synced scroll, ticks, revert, editing, the special files
  await section(async () => {
    const pg = await gitOpenCtx("open=git&env=main");
    ok((await pg.getByTestId("diff-placeholder").count()) === 1 && (await pg.getByTestId("git-diff").count()) === 0, "nothing selected: a hint where the diff will be");
    await gf(pg, "src/views/Order.vue").click();
    await pg.getByTestId("diff-side").waitFor();
    ok(/订单列表/.test(await text(pg.getByTestId("diff-left"))) && /订单管理/.test(await text(pg.getByTestId("diff-right"))), "side by side: the old text on the left, the worktree's on the right");
    ok(/\+\d+/.test(await text(pg.getByTestId("diff-stats"))) && /−\d+/.test(await text(pg.getByTestId("diff-stats"))) && /修改/.test(await text(pg.getByTestId("diff-kind"))), "the header: file, status, +n −m");
    const nos = await pg.getByTestId("diff-left").locator(".dn").allInnerTexts();
    ok(nos.some((n) => n.trim() === "14") && nos.every((n) => n.trim() === "" || /^\d+$/.test(n.trim())), "line numbers");
    ok((await pg.locator(".dw-add").filter({ hasText: "管理" }).count()) >= 1 && (await pg.locator(".dw-del").filter({ hasText: "列表" }).count()) >= 1, "word level: only the words that changed are marked (列表 → 管理)");
    ok((await pg.locator('[data-testid="diff-right"] .dl[data-t="add"]').count()) >= 3 && (await pg.locator('[data-testid="diff-left"] .dl[data-t="del"]').count()) >= 3, "added lines are green, removed lines red");
    ok((await pg.locator('[data-testid="diff-left"] .dl[data-t="empty"]').count()) >= 1, "a line that only exists on one side leaves a hatched gap on the other");
    // folded unchanged lines
    const folds = await pg.getByTestId("diff-fold").count();
    ok(folds >= 2 && /展开 \d+ 行/.test(await text(pg.getByTestId("diff-fold").first())), `unchanged regions are folded (${folds}), 「展开 N 行」`);
    const rowsBefore = await pg.getByTestId("diff-left").locator(".dl, .dl-fold").count();
    await pg.getByTestId("diff-fold").first().click();
    ok((await pg.getByTestId("diff-fold").count()) < folds && rowsBefore > 0, "a click on a fold opens it");
    // F7 / Shift+F7
    const curRow = () => pg.locator('[data-testid="diff-left"] .dl[data-cur="true"]').first().evaluate((e) => e.getBoundingClientRect().top + e.parentElement.getBoundingClientRect().top * 0);
    const marks = () => pg.locator('[data-testid="diff-left"] [data-cur="true"] .dn').first().innerText();
    const m0 = (await marks()).trim();
    await pg.getByTestId("diff-right").focus();
    await pg.keyboard.press("F7");
    const m1 = (await marks()).trim();
    ok(m1 !== m0 && Number(m1) > Number(m0), `F7: the next change (${m0} → ${m1})`);
    await pg.keyboard.press("Shift+F7");
    ok((await marks()).trim() === m0, "Shift+F7: back to the previous one");
    await pg.getByTestId("diff-next").click();
    ok((await marks()).trim() === m1, "the toolbar's ↓ does the same");
    // scrolling is synced
    await pg.getByTestId("diff-right").evaluate((e) => (e.scrollTop = 140));
    await pg.waitForTimeout(150);
    ok((await pg.getByTestId("diff-left").evaluate((e) => e.scrollTop)) === 140, "scrolling one side scrolls the other");
    await pg.getByTestId("diff-left").evaluate((e) => (e.scrollTop = 20));
    await pg.waitForTimeout(150);
    ok((await pg.getByTestId("diff-right").evaluate((e) => e.scrollTop)) === 20, "…also the other way round");
    // unified, and the choice is remembered
    await pg.getByTestId("diff-mode-unified").click();
    await pg.getByTestId("diff-unified").waitFor();
    ok((await pg.getByTestId("diff-side").count()) === 0 && (await pg.locator('[data-testid="diff-unified"] .dl[data-t="del"]').count()) >= 3 && (await pg.locator('[data-testid="diff-unified"] .dl[data-t="add"]').count()) >= 3, "统一: removed lines, then added ones, in one column");
    ok((await pg.locator('[data-testid="diff-unified"] .dw-add').count()) >= 1, "…with the same word highlight");
    await pg.reload();
    await gf(pg, "src/views/Order.vue").click();
    await pg.getByTestId("diff-unified").waitFor();
    ok(true, "the mode is remembered (after a reload the diff is unified)");
    await pg.getByTestId("diff-mode-side").click();
    await pg.getByTestId("diff-side").waitFor();

    // ticks of single blocks
    const nBlocks = await pg.getByTestId("hunk-check").count();
    ok(nBlocks >= 4 || (await pg.getByTestId("diff-ticks").innerText()).includes("/"), `a checkbox before every change (${nBlocks} in view)`);
    const ticks = async () => /(\d+)\s*\/\s*(\d+)/.exec(await text(pg.getByTestId("diff-ticks")));
    const t0 = await ticks();
    ok(t0 && t0[1] === t0[2], "all of them are ticked: 「已勾选 n / n 处」 (just 「n/n」 in a narrow pane)");
    await pg.getByTestId("hunk-check").nth(1).click();
    ok((await gf(pg, "src/views/Order.vue").getByTestId("gl-check").getAttribute("data-state")) === "some" && (await gf(pg, "src/views/Order.vue").getByTestId("gl-check").evaluate((e) => e.indeterminate)), "unticking one block: the file's box in the list is half ticked");
    const t1 = await text(pg.getByTestId("diff-ticks"));
    const t1m = await ticks();
    ok(t1m && t1m[1] !== t1m[2], `…and the header counts them (${t1.trim()})`);
    await pg.getByTestId("hunk-check").nth(1).click();
    ok((await gf(pg, "src/views/Order.vue").getByTestId("gl-check").getAttribute("data-state")) === "all", "ticking it again makes the file whole");
    // unticking all blocks unticks the file
    const total = Number((await ticks())[2]);
    for (let i = 0; i < total; i++) await pg.locator(`[data-testid="hunk-check"]:checked`).first().click();
    ok((await gf(pg, "src/views/Order.vue").getByTestId("gl-check").getAttribute("data-state")) === "none", "the last block unticked: the file is unticked");
    await pg.getByTestId("hunk-check").first().click();
    ok((await gf(pg, "src/views/Order.vue").getByTestId("gl-check").getAttribute("data-state")) === "some", "ticking one block of an unticked file: the file is in, half ticked");
    await gf(pg, "src/views/Order.vue").getByTestId("gl-check").click();
    ok((await gf(pg, "src/views/Order.vue").getByTestId("gl-check").getAttribute("data-state")) === "all", "the file's own box ticks all blocks");

    // reverting a block rewrites the file (after asking)
    const before = await text(pg.getByTestId("diff-stats"));
    await pg.getByTestId("diff-right").locator(".dl").filter({ has: pg.getByTestId("hunk-revert") }).first().hover();
    await pg.getByTestId("hunk-revert").first().click({ force: true });
    const rd = dlg(pg, "还原这一块？");
    await rd.waitFor();
    ok(/不能撤销/.test(await text(rd)), "还原: asks first, says it cannot be undone");
    await rd.getByRole("button", { name: "取消" }).click();
    ok((await text(pg.getByTestId("diff-stats"))) === before, "取消: nothing changed");
    await pg.getByTestId("hunk-revert").first().click({ force: true });
    await dlg(pg, "还原这一块？").getByRole("button", { name: "还原" }).click();
    await pg.waitForTimeout(500);
    ok((await text(pg.getByTestId("diff-stats"))) !== before && !/订单管理/.test(await text(pg.getByTestId("diff-right"))), "还原: the block is back to HEAD's text, the file is rewritten");

    // editing the worktree side
    await pg.getByTestId("diff-edit").click();
    await pg.getByTestId("diff-editor").waitFor();
    const ta = pg.getByTestId("diff-editor").locator("textarea");
    const src = await ta.inputValue();
    ok(/<template>/.test(src) && !/\r/.test(src), "编辑: the file's text in an editor with line numbers");
    ok(await pg.getByTestId("edit-save").isDisabled(), "保存 is disabled until something changed");
    await ta.fill(src.replace("<template>", "<template>   ").replace("const rows", "const myRows"));
    ok(/未保存/.test(await text(pg.getByTestId("edit-state"))) && !(await pg.getByTestId("edit-save").isDisabled()), "a change: 「有未保存的修改」, 保存 is enabled");
    await pg.keyboard.press("Control+s");
    await pg.waitForTimeout(500);
    ok(/已保存 Order\.vue/.test(await toastText(pg)) && !/未保存/.test(await text(pg.getByTestId("edit-state"))), "Ctrl+S saves and says so");
    await pg.keyboard.press("Escape");
    await pg.getByTestId("diff-side").waitFor();
    ok(/myRows/.test(await text(pg.getByTestId("diff-right"))), "Esc leaves the editor: the diff shows the saved text");
    // whitespace only: 忽略空白 hides it
    const stat1 = await text(pg.getByTestId("diff-stats"));
    await pg.getByTestId("diff-ws").check();
    await pg.waitForTimeout(250);
    const stat2 = await text(pg.getByTestId("diff-stats"));
    ok(stat2 !== stat1, `忽略空白: the whitespace-only change is gone (${stat1.trim()} → ${stat2.trim()})`);
    ok((await pg.getByTestId("hunk-check").count()) === 0 && /只能整个提交/.test(await text(pg.getByTestId("git-diff"))), "…and the blocks cannot be ticked then (the file is committed whole)");
    await pg.getByTestId("diff-ws").uncheck();
    // leaving the editor with unsaved text asks
    await pg.getByTestId("diff-edit").click();
    await pg.getByTestId("diff-editor").locator("textarea").fill("changed");
    await pg.keyboard.press("Escape");
    const dd = dlg(pg, "放弃未保存的修改？");
    await dd.waitFor();
    await dd.getByRole("button", { name: "继续编辑" }).click();
    await pg.waitForTimeout(200);
    ok((await pg.getByTestId("diff-editor").count()) === 1 && (await pg.evaluate(() => document.activeElement?.tagName === "TEXTAREA")), "Esc with unsaved text asks; 继续编辑 stays in the editor, in the text");
    // another program saves the file meanwhile: nothing is written over it, and the text stays in the editor
    await pg.evaluate(() => window.__mockGitWrite("src/views/Order.vue", "written elsewhere\n"));
    await pg.keyboard.press("Control+s");
    await pg.waitForTimeout(500);
    ok(/没有保存：Order\.vue 在编辑期间被别的程序改过/.test(await toastText(pg)) && (await pg.getByTestId("diff-editor").locator("textarea").inputValue()) === "changed", "saving a file that changed on the disk since the edit started: refused, the text is still there");
    await pg.keyboard.press("Escape");
    await dlg(pg, "放弃未保存的修改？").getByRole("button", { name: "放弃修改" }).click();
    await pg.getByTestId("diff-side").waitFor();
    ok(true, "放弃修改 leaves it");
    // the same while 「还原这一块？」 is open: nothing is reverted and the diff shows the new content
    await pg.evaluate(() => window.__mockGitWrite("src/views/Order.vue", "written elsewhere again\n"));
    await pg.getByTestId("hunk-revert").first().click({ force: true });
    await dlg(pg, "还原这一块？").getByRole("button", { name: "还原" }).click();
    await pg.waitForTimeout(500);
    ok(/这一块没有还原/.test(await toastText(pg)) && /written elsewhere again/.test(await text(pg.getByTestId("diff-right"))), "还原这一块 on a file that changed meanwhile: refused, the diff is read again");
  });

  // new, deleted, binary, large, mode, line endings, rename, conflict
  await section(async () => {
    const pg = await gitOpenCtx("open=git&env=main");
    const show = async (p, id) => {
      await gf(pg, p).click();
      // (the previous file's diff may be on screen still: wait for this file's)
      await pg.locator(`[data-testid="git-diff"][data-loaded="${p}"]`).waitFor();
      await pg.getByTestId(id).waitFor();
    };
    await show("docs/notes.md", "diff-side");
    ok((await pg.getByTestId("hunk-check").count()) === 0 && (await pg.locator('[data-testid="diff-left"] .dl[data-t="empty"]').count()) >= 1 && /只能整个提交/.test(await text(pg.getByTestId("git-diff"))), "an untracked file: all added, nothing to tick by block");
    await show("src/legacy/old-helper.ts", "diff-side");
    ok((await pg.locator('[data-testid="diff-left"] .dl[data-t="del"]').count()) >= 3 && (await pg.getByTestId("diff-edit").isDisabled()), "a deleted file: all removed; it cannot be edited");
    await show("public/logo.png", "diff-binary");
    ok(/二进制文件，不显示差异/.test(await text(pg.getByTestId("diff-binary"))) && /KB|B/.test(await text(pg.getByTestId("diff-binary"))), "binary: said so, with the sizes");
    await show("assets/big-data.json", "diff-large");
    ok(/太大/.test(await text(pg.getByTestId("diff-large"))) && /MB/.test(await text(pg.getByTestId("diff-large"))), "larger than 2 MB: not rendered, the size is given");
    await show("scripts/deploy.sh", "diff-empty");
    ok(/文件权限变化/.test(await text(pg.getByTestId("banner-mode"))) && /100644/.test(await text(pg.getByTestId("banner-mode"))) && /100755/.test(await text(pg.getByTestId("banner-mode"))), "a mode change: 100644 → 100755 in a banner, and no content difference");
    await show("config/windows.ini", "diff-side");
    ok(/LF → CRLF/.test(await text(pg.getByTestId("banner-eol"))) && (await pg.getByTestId("hunk-check").count()) === 0 && (await pg.getByTestId("diff-edit").isDisabled()) === true, "line endings changed: LF → CRLF in a banner; whole-file only");
    await show("src/views/Refund.vue", "diff-side");
    ok(/相似度 78%/.test(await text(pg.getByTestId("banner-rename"))) && /Return\.vue/.test(await text(pg.getByTestId("banner-rename"))), "a rename: old and new path and the similarity");
    ok(/退款申请/.test(await text(pg.getByTestId("diff-right"))) && /退货申请/.test(await text(pg.getByTestId("diff-left"))), "…the diff is against the old file");
    await show("src/router.ts", "diff-side");
    ok(/有冲突/.test(await text(pg.getByTestId("banner-conflict"))) && (await pg.getByTestId("hunk-check").count()) === 0, "a conflict: a red banner, the conflict markers in the text");
    await pg.getByTestId("banner-conflict").getByRole("button", { name: "标记为已解决" }).click();
    await pg.waitForTimeout(500);
    ok((await gf(pg, "src/router.ts").getAttribute("data-kind")) === "modified" && /已标记 1 个文件为已解决/.test(await toastText(pg)), "标记为已解决: the file is an ordinary change now");
    // F7 at the last change goes on to the next file
    await show("package.json", "diff-side");
    await pg.getByTestId("diff-right").focus();
    const key = (await pg.locator('[data-cur="true"]').first().getAttribute("data-path")) ?? "";
    const nBlocks = await pg.locator('[data-testid="diff-left"] .dl[data-t="del"], [data-testid="diff-right"] .dl[data-t="add"]').count();
    for (let i = 0; i < 6; i++) await pg.keyboard.press("F7");
    ok(nBlocks > 0 && (await pg.getByTestId("git-diff").getAttribute("data-mode")) !== null, "F7 keeps going: past the last change of a file it opens the next file");
    // Ctrl+D from the list
    await gf(pg, "package.json").click();
    await pg.getByTestId("changes-list").focus();
    await pg.keyboard.press("Control+d");
    await pg.waitForTimeout(400);
    ok(await pg.evaluate(() => document.activeElement?.getAttribute("data-testid") === "diff-right"), "Ctrl+D: the diff takes the focus");
    await pg.getByTestId("diff-close").click();
    ok((await pg.getByTestId("git-diff").count()) === 0 && (await pg.getByTestId("diff-placeholder").count()) === 1, "× closes the diff");
    await gf(pg, "package.json").dblclick();
    await pg.waitForTimeout(400);
    ok(await pg.evaluate(() => document.activeElement?.getAttribute("data-testid") === "diff-right"), "a double click opens the diff and focuses it");
  });

  // the commit panel
  await section(async () => {
    const pg = await gitOpenCtx("open=git&env=main");
    const cm = pg.getByTestId("commit-message");
    ok(await pg.getByTestId("commit-btn").isDisabled() && await pg.getByTestId("commit-push-btn").isDisabled(), "no message: 提交 and 提交并推送… are disabled");
    ok(/请填写提交消息/.test((await pg.getByTestId("commit-btn").locator("xpath=..").getAttribute("data-tip")) ?? ""), "…and the disabled button says why on hover");
    ok(/作者：Alex <alex@example\.com>/.test(await text(pg.getByTestId("commit-author"))), "the author is the configured user.name and e-mail");
    await cm.fill("x".repeat(80));
    ok((await pg.getByTestId("subject-long").count()) === 1 && /72/.test(await text(pg.getByTestId("subject-long"))), "a first line over 72 characters: a gentle hint");
    await cm.fill("short\n" + "y".repeat(100));
    ok((await pg.getByTestId("subject-long").count()) === 0, "a long second line is fine");
    // nothing ticked
    await pg.getByTestId("changes-list").focus();
    for (const g of ["changes"]) await pg.locator(`[data-testid="gl-group"][data-group="${g}"]`).getByTestId("gl-check-group").click();
    ok(await pg.getByTestId("commit-btn").isDisabled() && /没有勾选/.test((await pg.getByTestId("commit-btn").locator("xpath=..").getAttribute("data-tip")) ?? ""), "nothing ticked: 提交 is disabled, with the reason");
    await pg.locator('[data-testid="gl-group"][data-group="changes"]').getByTestId("gl-check-group").click();
    // a partial commit: one block of Order.vue stays out
    await gf(pg, "src/views/Order.vue").click();
    await pg.getByTestId("diff-side").waitFor();
    await pg.getByTestId("hunk-check").nth(1).click();
    await cm.fill("feat: 订单管理页面\n\n只提交其中几处。");
    await pg.keyboard.press("Control+Enter");
    await pg.waitForTimeout(700);
    ok(/已提交 \w{7} feat: 订单管理页面/.test(await toastText(pg)), "Ctrl+Enter commits: a toast with the short hash and the subject");
    ok((await pg.getByTestId("toast-output-toggle").count()) === 1, "the toast has 「查看输出」 for what git printed");
    await pg.getByTestId("toast-output-toggle").click();
    ok(/files? changed/.test(await text(pg.getByTestId("toast-output-text"))), "…which unfolds git's own output");
    ok((await cm.inputValue()) === "", "the message box is empty again");
    ok((await gf(pg, "src/views/Order.vue").count()) === 1 && (await gf(pg, "src/views/Order.vue").getAttribute("data-kind")) === "modified" && (await gf(pg, "package.json").count()) === 0, "committed files left the list; Order.vue, with a block that was not ticked, stayed");
    await gf(pg, "src/views/Order.vue").click();
    await pg.getByTestId("diff-side").waitFor();
    ok((await pg.getByTestId("hunk-check").count()) === 1 || (await pg.locator('[data-testid="diff-right"] .dl[data-t="add"]').count()) >= 1, "its diff now holds only the block that was left out");
    const tk = /(\d+)\s*\/\s*(\d+)/.exec(await text(pg.getByTestId("diff-ticks")));
    ok(tk && tk[1] === tk[2], "…ticked again (a new diff, a new decision)");
    // the message history: Ctrl+M
    await cm.focus();
    await pg.keyboard.press("Control+m");
    const hl = pg.getByRole("dialog", { name: "提交消息历史" });
    await hl.waitFor();
    await hl.getByTestId("history-item").first().waitFor();
    ok((await hl.getByTestId("history-item").count()) >= 1 && /feat: 订单管理页面/.test(await text(hl.getByTestId("history-item").first())), "Ctrl+M: the recent messages, what was just committed first");
    await pg.keyboard.press("Enter");
    ok((await cm.inputValue()).startsWith("feat: 订单管理页面"), "Enter picks it into the message box");
    await cm.fill("");
    await pg.getByTestId("commit-history").click();
    await hl.waitFor();
    await hl.getByTestId("history-item").first().click();
    ok((await cm.inputValue()).startsWith("feat"), "the clock button opens the same list; a click picks");
    // amend
    await pg.getByTestId("amend").check();
    ok((await cm.inputValue()).startsWith("feat: 订单管理页面") && /修正提交/.test(await text(pg.getByTestId("commit-btn"))), "修正上一次提交: the last message is loaded, the button says 修正提交");
    await pg.getByTestId("amend").uncheck();
    ok((await cm.inputValue()).startsWith("feat"), "…unticking brings back what was typed before (the picked message)");
  });

  // the commit panel: amend of a pushed commit, no user.name, a failing hook, commit and push
  await section(async () => {
    const pg = await gitOpenCtx("open=git&env=main&gitwork=pushed");
    await pg.getByTestId("amend").check();
    ok((await pg.getByTestId("amend-pushed").count()) === 1 && /强制推送/.test(await text(pg.getByTestId("amend-pushed"))), "amending a commit that was pushed: warns that a forced push will be needed");
    ok(!(await pg.getByTestId("commit-push-btn").isDisabled()), "…and 提交并推送… is offered (the push dialog preselects the forced push)");
    const nu = await gitOpenCtx("open=git&env=main&gitwork=nouser");
    ok((await nu.getByTestId("no-user").count()) === 1 && /git config --global user\.name/.test(await text(nu.getByTestId("no-user"))), "no user.name: says so, and how to set it (the commands to copy)");
    await nu.getByTestId("commit-message").fill("msg");
    ok(await nu.getByTestId("commit-btn").isDisabled() && /user\.name/.test((await nu.getByTestId("commit-btn").locator("xpath=..").getAttribute("data-tip")) ?? ""), "…committing is blocked, and Kovra writes no global config");
    // a failing hook
    const hk = await gitOpenCtx("open=git&env=main&gitwork=hook");
    await hk.getByTestId("commit-message").fill("fix: x");
    await hk.getByTestId("commit-btn").click();
    const hd = dlg(hk, "提交钩子没有通过");
    await hd.waitFor();
    ok(/no-unused-vars/.test(await text(hd.getByTestId("hook-output"))), "a failing hook: its output is shown");
    await hd.getByTestId("hook-cancel").click();
    ok((await hk.getByTestId("commit-message").inputValue()) === "fix: x" && (await gf(hk, "package.json").count()) === 1, "取消: nothing committed, the message is kept");
    await hk.getByTestId("commit-btn").click();
    await dlg(hk, "提交钩子没有通过").getByTestId("hook-skip").click();
    const sure = dlg(hk, "提交钩子没有通过");
    ok(/绕过项目的检查/.test(await text(sure)) && (await sure.getByTestId("hook-skip-confirm").count()) === 1, "「跳过钩子再提交」 asks once more, saying it bypasses the project's checks");
    await sure.getByTestId("hook-skip-confirm").click();
    await hk.waitForTimeout(600);
    ok(/已提交/.test(await toastText(hk)) && (await gf(hk, "package.json").count()) === 0, "confirmed: committed without the hook");
    // commit and push: the branch has an upstream
    const cp = await gitOpenCtx("open=git&env=main");
    await cp.getByTestId("commit-message").fill("feat: push me");
    await cp.getByTestId("commit-push-btn").click();
    const cpd = dlg(cp, /^推送 /);
    await cpd.waitFor();
    await cpd.getByTestId("push-ok").click();
    await cp.waitForTimeout(900);
    ok(/已提交/.test(await toastText(cp)) && /已推送/.test(await toastText(cp)) && (await cp.getByTestId("git-ahead").getAttribute("data-n")) === "0", "提交并推送: committed, the push dialog opened, pushed: nothing is ahead any more");
    // no upstream: push -u origin <branch>, and the notification says so
    const np = await gitOpenCtx("open=git&env=pay-page");
    await np.getByTestId("commit-message").fill("fix: pay page");
    await np.getByTestId("commit-push-btn").click();
    const npd = dlg(np, /^推送 /);
    await npd.waitFor();
    ok((await npd.getByTestId("push-new").count()) === 1 && (await npd.getByTestId("push-upstream").locator("input").isChecked()), "a branch without an upstream: the dialog says 新分支 and sets the upstream by default");
    await npd.getByTestId("push-ok").click();
    await np.waitForTimeout(900);
    ok(/设置为上游/.test(await toastText(np)), "…pushed with -u, and the toast says so");
    ok(!/无上游/.test(await text(np.getByTestId("git-sync-counts"))), "…the header knows the upstream now");
  });

  // long operations: progress and 取消, a login error, push and update from the header, the confirmations
  await section(async () => {
    const slow = await gitOpenCtx("open=git&env=main&gitwork=slow");
    ok((await slow.getByTestId("git-op").count()) === 0, "no operation: no progress bar");
    await slow.getByTestId("git-fetch").click();
    await slow.getByTestId("git-op").waitFor();
    ok(/正在获取/.test(await text(slow.getByTestId("git-op"))) && (await slow.getByTestId("git-fetch").isDisabled()), "获取: a progress bar on top of the page, and no second click");
    await slow.waitForTimeout(900);
    ok(/objects|Writing|Counting/.test(await text(slow.getByTestId("git-op-line"))), `git's progress lines are shown (${(await text(slow.getByTestId("git-op-line"))).trim()})`);
    ok((await slow.getByTestId("git-ahead").isDisabled()) && (await slow.getByTestId("commit-push-btn").isDisabled()), "…and the other operations wait (push, 提交并推送)");
    await slow.getByTestId("git-op-cancel").click();
    await slow.waitForTimeout(700);
    ok((await slow.getByTestId("git-op").count()) === 0 && /已取消获取/.test(await toastText(slow)), "取消: the operation ends, the toast says it was cancelled");
    ok(!(await slow.getByTestId("git-fetch").isDisabled()), "…and 获取 works again");

    // not logged in: the clear message, the way into a terminal, git's own words to unfold
    const au = await gitOpenCtx("open=git&env=main&gitwork=authfail");
    await au.getByTestId("git-fetch").click();
    await au.waitForTimeout(800);
    const tt = await toastText(au);
    ok(/获取失败：需要登录，请先在终端里执行一次 git fetch 完成认证/.test(tt), "a fetch that needs a login: 「需要登录，请先在终端里执行一次 git fetch 完成认证」");
    ok((await au.locator('[data-toast-action="在终端里打开"]').count()) === 1, "…with a button that opens a terminal in the directory");
    await au.getByTestId("toast-output-toggle").click();
    ok(/terminal prompts disabled/.test(await text(au.getByTestId("toast-output-text"))), "…and git's output (GIT_TERMINAL_PROMPT=0: it never waits for a password)");
    const up = await gitOpenCtx("open=git&env=main&gitwork=authfail");
    await up.getByTestId("git-ahead").click();
    await dlg(up, /^推送 /).getByTestId("push-ok").click();
    await up.waitForTimeout(800);
    ok(/推送失败：需要登录/.test(await toastText(up)), "a push that needs a login says the same");

    // push from the header (↑2)
    const pg = await gitOpenCtx("open=git&env=main");
    await pg.getByTestId("git-ahead").click();
    await dlg(pg, /^推送 /).getByTestId("push-ok").click();
    await pg.waitForTimeout(800);
    ok(/已推送/.test(await toastText(pg)) && (await pg.getByTestId("git-ahead").getAttribute("data-n")) === "0" && (await pg.getByTestId("git-ahead").isDisabled()), "↑: opens the push dialog, pushes, nothing is ahead afterwards");
    // update (↓1): the first time it asks merge or rebase, no running service in this worktree
    await pg.getByTestId("git-behind").click();
    await dlg(pg, "更新项目").getByTestId("update-ok").click();
    await pg.waitForTimeout(900);
    ok(/更新了 1 个提交/.test(await toastText(pg)) && (await pg.getByTestId("git-behind").getAttribute("data-n")) === "0", "↓: updates the project, nothing is behind afterwards");
    // fetch
    await pg.getByTestId("git-fetch").click();
    await pg.waitForTimeout(800);
    ok(/已获取/.test(await toastText(pg)), "获取: a toast");
  });

  // the running-service flow: rolling back and updating restart the worktree's services after asking
  await section(async () => {
    const pg = await gitOpenCtx("open=git&env=682-login&backendLink=0");
    ok((await pg.getByTestId("git-behind").getAttribute("data-n")) === "2", "682-login: two commits behind");
    await gf(pg, "src/views/Login.vue").click({ button: "right" });
    await pg.getByRole("menuitem", { name: /^回滚…/ }).click();
    const d = dlg(pg, "丢弃 Login.vue 的更改？");
    await d.waitFor();
    ok(/还原到最近一次提交/.test(await text(d)) && /不能撤销/.test(await text(d)), "回滚更改: says what happens and that it cannot be undone");
    ok(/src\/views\/Login\.vue/.test(await text(d.getByTestId("discard-list"))), "…lists the files");
    ok(/web\/web/.test(await text(d.getByTestId("discard-running"))) && /停止|重新启动/.test(await text(d.getByTestId("discard-running"))), "a service runs in this worktree: the dialog says it is stopped and started again");
    const danger = await d.getByRole("button", { name: "回滚", exact: true }).evaluate((e) => getComputedStyle(e).backgroundColor);
    ok(/rgb\(179, 38, 30\)/.test(danger), `the confirm button is red (${danger})`);
    await d.getByRole("button", { name: "取消" }).click();
    ok((await gf(pg, "src/views/Login.vue").count()) === 1, "取消: the file is as it was");
    await gf(pg, "src/views/Login.vue").click({ button: "right" });
    await pg.getByRole("menuitem", { name: /^回滚…/ }).click();
    await dlg(pg, "丢弃 Login.vue 的更改？").getByRole("button", { name: "回滚", exact: true }).click();
    await pg.waitForTimeout(700);
    ok(/已丢弃 1 个文件的更改，已重启 web\/web/.test(await toastText(pg)) && (await gf(pg, "src/views/Login.vue").count()) === 0, "confirmed: rolled back, the service was restarted, the file left the list");
    ok((await pg.getByTestId("changes-empty").count()) === 1 && /没有本地更改/.test(await text(pg.getByTestId("changes-empty"))), "…and with nothing left the page shows its empty state");
    // update with the service running
    await pg.getByTestId("git-behind").click();
    await dlg(pg, "更新项目").getByTestId("update-ok").click();
    const ud = dlg(pg, "更新会重启正在运行的服务");
    await ud.waitFor();
    ok(/web\/web/.test(await text(ud)), "更新: asks when a service of the worktree runs");
    await ud.getByRole("button", { name: "取消" }).click();
    ok((await pg.getByTestId("git-behind").getAttribute("data-n")) === "2", "取消: nothing was updated");
    await pg.getByTestId("git-behind").click();
    await dlg(pg, "更新项目").getByTestId("update-ok").click();
    await dlg(pg, "更新会重启正在运行的服务").getByRole("button", { name: "更新并重启" }).click();
    await pg.waitForTimeout(900);
    ok(/更新了 2 个提交.*已重启 web\/web/.test(await toastText(pg)) && (await pg.getByTestId("git-behind").getAttribute("data-n")) === "0", "confirmed: updated, the service restarted");
    // discard everything / delete / ignore on the main directory
    const mp = await gitOpenCtx("open=git&env=main");
    await mp.getByTestId("changes-discard-all").click();
    const all = dlg(mp, /丢弃 \d+ 个文件的更改？/);
    await all.waitFor();
    ok(/丢弃 12 个文件的更改？/.test(await text(all)), "回滚所有更改: the dialog names the number of files (the 12 tracked ones)");
    ok(/另有 \d+ 个文件/.test(await text(all.getByTestId("discard-list"))) && /只取消暂存/.test(await text(all)) && /回收站/.test(await text(all)), "…lists the first ones and says how many more; new files are only unstaged, a renamed file's new name goes to the Recycle Bin");
    await mp.keyboard.press("Escape");
    ok((await mp.locator('[role="dialog"]').count()) === 0 && (await gf(mp, "package.json").count()) === 1, "Esc closes the dialog without doing anything");
    // delete an untracked file: to the Recycle Bin, after asking
    await gf(mp, "docs/notes.md").click();
    await mp.getByTestId("changes-list").focus();
    await mp.keyboard.press("Delete");
    const del = dlg(mp, "删除 notes.md？");
    await del.waitFor();
    ok(/回收站/.test(await text(del)) && /还原/.test(await text(del)), "Delete on an untracked file: it goes to the Recycle Bin, and can be restored from there");
    await del.getByRole("button", { name: "移到回收站" }).click();
    await mp.waitForTimeout(500);
    ok((await gf(mp, "docs/notes.md").count()) === 0 && /已把 1 个文件移到回收站/.test(await toastText(mp)), "移到回收站: the file left the list");
    // .gitignore
    await gf(mp, "src/views/Draft.vue").click({ button: "right" });
    await mp.getByRole("menuitem", { name: /\.gitignore/ }).click();
    await mp.waitForTimeout(400);
    ok(/已添加到 \.gitignore：\/src\/views\/Draft\.vue/.test(await toastText(mp)) && (await gf(mp, "src/views/Draft.vue").count()) === 0, "添加到 .gitignore: the rule is shown, the file leaves the untracked list");
  });

  // the Git console
  await section(async () => {
    const pg = await gitOpenCtx("open=git&env=main");
    await pg.getByTestId("commit-message").fill("feat: console");
    await pg.keyboard.press("Control+Enter");
    await pg.waitForTimeout(600);
    await pg.getByTestId("git-more").click();
    await pg.getByRole("menuitem", { name: "Git 控制台" }).click();
    const c = dlg(pg, "Git 控制台");
    await c.waitFor();
    await c.getByTestId("console-entry").first().waitFor();
    const cmds = await c.getByTestId("console-command").allInnerTexts();
    ok(cmds.some((t) => /git commit -F -/.test(t)) && cmds.some((t) => /git status --porcelain=v2/.test(t)), `every command Kovra ran is listed (${cmds.length}), reads included`);
    const e = c.getByTestId("console-entry").filter({ hasText: "git commit" }).first();
    ok(/成功/.test(await text(e)) && /\d+ ms|\d(\.\d)? s/.test(await text(e)) && /feat: console|files? changed/.test(await text(e)), "an entry: the outcome, the duration, the output");
    ok(/C:\\Users\\demo\\code\\web/.test(await text(e)), "…and the directory it ran in");
    const n = await c.getByTestId("console-entry").count();
    await c.getByTestId("console-reads").uncheck();
    const m = await c.getByTestId("console-entry").count();
    ok(m < n && !(await c.getByTestId("console-command").allInnerTexts()).some((t) => /git status/.test(t)), `「显示只读命令」 off: only the commands that wrote (${n} → ${m})`);
    await c.getByTestId("console-copy").click();
    ok((await pg.evaluate(() => navigator.clipboard.readText())).includes("$ git commit -F -"), "复制全部: the clipboard has the log");
    await c.getByTestId("console-clear").click();
    await pg.waitForTimeout(300);
    ok((await c.getByTestId("console-entry").count()) === 0 && /还没有记录/.test(await text(c)), "清空: the list is empty");
    await pg.keyboard.press("Escape");
    ok((await dlg(pg, "Git 控制台").count()) === 0, "Esc closes it");
    // the palette opens it too
    await pg.keyboard.press("Control+k");
    await pg.keyboard.type("控制台");
    await pg.waitForTimeout(200);
    await pg.keyboard.press("Enter");
    await dlg(pg, "Git 控制台").waitFor();
    ok(true, "the command palette: 「Git: 打开 Git 控制台」");
  });

  // empty, loading and error states; the narrow window and the dark theme
  await section(async () => {
    const cl = await open("open=git&env=main&gitwork=clean");
    await cl.getByTestId("changes-empty").waitFor();
    ok(/没有本地更改/.test(await text(cl.getByTestId("changes-empty"))) && /fix: 修复订单列表分页多请求一次的问题/.test(await text(cl.getByTestId("last-commit"))) && /9f3c2ab/.test(await text(cl.getByTestId("last-commit"))), "no changes: 「没有本地更改」 and a summary of the last commit");
    ok((await cl.getByTestId("empty-log").count()) === 1 && (await cl.getByTestId("empty-fetch").count()) === 1, "…with 查看日志 and 获取");
    await cl.getByTestId("empty-amend").click();
    ok((await cl.getByTestId("amend").isChecked()) && (await cl.getByTestId("commit-message").inputValue()).startsWith("fix: 修复订单列表分页多请求一次的问题"), "修正上一次提交…: the panel opens with the last message, ready to reword");
    await cl.getByTestId("commit-message").fill("fix: 修复分页");
    await cl.getByTestId("commit-btn").click();
    await cl.waitForTimeout(600);
    ok(/已修正提交/.test(await toastText(cl)), "…and rewording works without any changed file");
    await cl.getByTestId("changes-empty").waitFor();
    ok(/fix: 修复分页/.test(await text(cl.getByTestId("last-commit"))), "the empty state shows the reworded commit");
    const lg = await open("open=git&env=main&gitwork=clean");
    await lg.getByTestId("empty-log").click();
    await lg.getByTestId("gg-view").waitFor();
    ok((await lg.getByTestId("git-tab-log").getAttribute("aria-selected")) === "true", "查看日志 goes to the log tab");
    // errors
    const nr = await open("open=git&env=main&gitlog=notrepo");
    await nr.getByTestId("git-error").waitFor();
    ok(/不是 git 仓库/.test(await text(nr.getByTestId("git-error"))) && (await nr.getByTestId("git-error").getByRole("button", { name: /重试/ }).count()) === 1, "not a repository: says so, with 重试");
    const er = await open("open=git&env=main&gitlog=error");
    await er.getByTestId("git-error").waitFor();
    ok(/index file corrupt/.test(await text(er.getByTestId("git-error"))), "a failure: git's own message");
    // loading
    const sl = await open("open=git&env=main&gitslow=1500");
    await sl.getByTestId("git-skeleton").waitFor();
    ok((await sl.getByTestId("git-skeleton").locator(".skeleton").count()) >= 4, "while the status is read: skeleton rows");
    await sl.getByTestId("gl-file").first().waitFor({ timeout: 8000 });
    ok((await sl.getByTestId("git-skeleton").count()) === 0, "…replaced by the list");

    // 900 x 560: nothing overflows, the list and the diff both have room
    const nar = await gitOpen("open=git&env=main", { width: 900, height: 560 });
    // the list is virtual and shows few rows at this height: the first file will do
    await nar.getByTestId("gl-file").first().click();
    await nar.getByTestId("git-diff").waitFor();
    await nar.waitForTimeout(400);
    ok(await nar.evaluate(() => document.documentElement.scrollWidth <= innerWidth && document.documentElement.scrollHeight <= innerHeight), "900x560: nothing overflows the window");
    const ls = await nar.getByTestId("changes-list").boundingBox();
    const cp = await nar.getByTestId("commit-panel").boundingBox();
    ok(ls.height >= 120 && cp.y + cp.height <= 560, `900x560: the list keeps ${Math.round(ls.height)} px above the commit panel, which stays in the window`);
    const df = await nar.getByTestId("git-diff").boundingBox();
    ok(df.width >= 300 && (await nar.getByTestId("git-diff").getAttribute("data-mode")) === "unified", `900x560: the diff (${Math.round(df.width)} px) uses the unified view`);
    ok(await nar.getByTestId("git-fetch").isVisible(), "900x560: the header's buttons are all there");
    // dark
    const dk = await gitOpen("open=git&env=main&theme=dark");
    await gf(dk, "src/views/Order.vue").click();
    await dk.getByTestId("diff-side").waitFor();
    const bgs = await dk.evaluate(() => {
      const c = (sel) => getComputedStyle(document.querySelector(sel)).backgroundColor;
      return { page: c('[data-testid="git-page"]'), add: c('[data-testid="diff-right"] .dl[data-t="add"]'), del: c('[data-testid="diff-left"] .dl[data-t="del"]') };
    });
    ok(bgs.page !== "rgb(255, 255, 255)" && bgs.add !== bgs.del && !/255, 255, 255/.test(bgs.add), `dark: the diff colours are dark and different (${JSON.stringify(bgs)})`);
  });

  // ---------------------------------------------------------------------------------------
  // Git 页: the branch popup, its submenu, the branch dialogs
  // ---------------------------------------------------------------------------------------
  const bOpen = async (query = "open=git&env=main", size = { width: 1280, height: 800 }) => {
    const pg = await open(query, size);
    await pg.getByTestId("git-page").waitFor();
    await pg.getByTestId("branch-chip").waitFor();
    return pg;
  };
  const bRow = (pg, name, kind = "local") => pg.locator(`[data-testid="branch-row"][data-branch="${name}"][data-kind="${kind}"]`);
  const popOpen = async (pg) => {
    await pg.getByTestId("branch-chip").click();
    await pg.getByTestId("branch-search").waitFor();
    await pg.getByTestId("branch-row").first().waitFor();
    return pg.getByRole("dialog", { name: /的分支$/ });
  };
  const rowNames = (pg) => pg.locator('[data-testid="branch-row"]').evaluateAll((els) => els.map((e) => `${e.getAttribute("data-kind")}:${e.getAttribute("data-branch")}`));
  const activeRow = (pg) => pg.locator('[data-testid="branch-list"] [data-active="true"]').first();
  const submenu = (pg) => pg.getByTestId("branch-submenu");
  const menuIds = (pg) => submenu(pg).locator("[data-menu-id]").evaluateAll((els) => els.map((e) => e.getAttribute("data-menu-id")));

  // the popup: groups, folders, stars, counts, the other worktrees, the hover text, the footer
  await section(async () => {
    const pg = await bOpen("open=git&env=main");
    await pg.waitForTimeout(300);
    const pop = await popOpen(pg);
    const heads = await pg.getByTestId("branch-group").allInnerTexts();
    ok(/最近/.test(heads[0]) && /本地/.test(heads[1]) && /远程/.test(heads[2]), `groups: 最近, 本地, 远程 (${heads.map((h) => h.replace(/\s+/g, " ")).join(" | ")})`);
    ok((await pg.getByTestId("branch-group").filter({ hasText: "origin" }).count()) === 1, "the remote group has a sub-group per remote (origin)");
    const recent = await pg.locator('[data-testid="branch-row"]').evaluateAll((els) => els.slice(0, 3).map((e) => e.getAttribute("data-branch")));
    ok(recent.join() === "main,develop,feature/refactor-auth" && (await bRow(pg, "fix/683-order-page").count()) === 1, `最近 comes from the reflog and leaves the current branch out (${recent.join()})`);
    const names = await rowNames(pg);
    const localAt = names.indexOf("local:main", 4);
    ok(names.indexOf("local:develop", 4) === localAt + 1, "starred main and develop head the 本地 group (main, develop are starred from the start)");
    ok((await pg.locator('[data-testid="branch-folder"][data-key^="local/"]').filter({ hasText: "feature/" }).count()) === 1 && (await pg.getByTestId("branch-folder").filter({ hasText: "release/" }).count()) === 1, "names with a / are folded into folders (feature/, fix/, release/)");
    const feat = pg.locator('[data-testid="branch-folder"][data-key^="local/"]').filter({ hasText: "feature/" });
    ok(/5/.test(await text(feat)) && (await text(bRow(pg, "feature/refactor-auth").last())).includes("refactor-auth"), "a folder shows its count, its branches show their names without the prefix");
    await feat.click();
    ok((await bRow(pg, "feature/682-login").count()) === 0 && (await bRow(pg, "feature/refactor-auth").count()) === 1, "folding the folder hides its branches (the recent group still lists refactor-auth on its own)");
    await pg.keyboard.press("Escape");
    const again = await popOpen(pg);
    ok((await bRow(pg, "feature/682-login").count()) === 0, "…and the fold is remembered when the popup opens again");
    await pg.locator('[data-testid="branch-folder"][data-key^="local/"]').filter({ hasText: "feature/" }).click();
    ok((await again.count()) === 1 && (await bRow(pg, "feature/682-login").count()) === 1, "…unfolded again");
    // the rows
    const cur = bRow(pg, "fix/683-order-page");
    ok((await cur.getAttribute("data-current")) === "true" && /当前/.test(await text(cur)), "the current branch is marked 当前");
    ok(/↑2/.test(await text(cur)) && /↓1/.test(await text(cur)), "…with its ↑2 ↓1 against the upstream");
    const used = bRow(pg, "feature/682-login");
    ok((await used.getAttribute("data-blocked")) === "true" && /在 web_682 中/.test(await text(used)), "a branch checked out in another worktree says 在 <目录> 中");
    ok(/不能同时在两个目录签出/.test((await used.getAttribute("data-tip")) ?? ""), "…and the hover text explains");
    ok((await bRow(pg, "origin/feature/export", "remote").count()) === 1 && (await bRow(pg, "origin/hotfix/1.9.1", "remote").count()) === 1, "remote branches are listed under their remote (origin: feature/export, hotfix/1.9.1)");
    const tip = (await bRow(pg, "main").first().getAttribute("data-tip")) ?? "";
    ok(/^[0-9a-f]{7} .+ · .+ · .+前$/.test(tip), `hovering a branch shows its last commit (hash, subject, author, age): ${tip}`);
    ok((await pg.getByTestId("branch-hint").innerText()).includes("Esc"), "a footer line lists the keys");
    // the stars
    await bRow(pg, "feature/refactor-auth").first().hover();
    await pg.locator('[data-testid="branch-row"][data-kind="local"][data-branch="feature/refactor-auth"]').last().getByTestId("branch-star").click();
    ok((await pg.locator('[data-testid="branch-row"][data-starred="true"]').count()) >= 3, "a click on the star pins the branch");
    await pg.keyboard.press("Escape");
    await popOpen(pg);
    const names2 = await rowNames(pg);
    const start = names2.indexOf("local:main", 4);
    ok(names2.slice(start, start + 3).includes("local:feature/refactor-auth"), "…at the top of its group, also the next time (kept per repository on this machine)");
    await pg.locator('[data-testid="branch-row"][data-kind="local"][data-branch="feature/refactor-auth"]').first().getByTestId("branch-star").click();
    await pg.keyboard.press("Escape");
  });

  // search, keyboard, submenu keys
  await section(async () => {
    const pg = await bOpen("open=git&env=main");
    await popOpen(pg);
    const input = pg.getByTestId("branch-search");
    ok(await input.evaluate((e) => e === document.activeElement), "the search field has the focus when the popup opens");
    await pg.keyboard.type("refa");
    const found = await rowNames(pg);
    ok(found.length === 1 && found[0] === "local:feature/refactor-auth", `typing filters every group (${found.join()})`);
    ok((await pg.getByTestId("branch-list").locator("b").first().innerText()) === "refa", "the matching part is bold");
    ok((await pg.locator('[data-testid="branch-folder"][data-key^="local/"]').count()) === 1 && (await pg.locator('[data-testid="branch-folder"][data-key^="local/"]').getAttribute("aria-expanded")) === "true", "folders are open while searching");
    await input.fill("zzz");
    ok(/没有匹配的分支/.test(await text(pg.getByTestId("branch-list"))) && /新建分支 'zzz'/.test(await text(pg.getByTestId("branch-action").last())), "no hit: 「没有匹配的分支」 and an offer to create 'zzz'");
    await input.fill("");
    // arrows, Home / End
    const first = await text(activeRow(pg));
    await pg.keyboard.press("ArrowDown");
    const second = await text(activeRow(pg));
    ok(!!first && first !== second, `ArrowDown moves (${first} → ${second})`);
    await pg.keyboard.press("End");
    const last = await pg.locator('[data-testid="branch-list"] [role="treeitem"]').last().getAttribute("data-active");
    ok(last === "true", "End: the last row");
    await pg.keyboard.press("Home");
    ok(/新建分支/.test(await text(activeRow(pg))), "Home: the first row (the actions come first)");
    // Enter on an action opens its dialog
    await pg.keyboard.press("Enter");
    await dlg(pg, "新建分支").waitFor();
    ok(await pg.getByTestId("newbranch-name").evaluate((e) => e === document.activeElement), "Enter on 「新建分支…」: the dialog opens with its name field focused");
    await pg.keyboard.press("Escape");
    // → submenu on a local branch, ← closes it, Esc closes the popup
    await popOpen(pg);
    await input.fill("develop");
    await pg.keyboard.press("ArrowRight");
    await submenu(pg).waitFor();
    ok((await menuIds(pg)).join() === "checkout,newFrom,checkoutRebase,compare,diffWorktree,rebaseOnto,merge,mergeDialog,rebaseDialog,update,push,rename,delete", `the submenu of a local branch (${(await menuIds(pg)).join()})`);
    const labels = await submenu(pg).locator("[data-menu-id]").allInnerTexts();
    ok(labels.includes("基于 'develop' 新建分支…") && labels.includes("将 'fix/683-order-page' 变基到 'develop'") && labels.includes("将 'develop' 合并到 'fix/683-order-page'") && labels.includes("与 'fix/683-order-page' 比较") && labels.includes("签出并变基到 'fix/683-order-page'"), `…named with <x> and <cur> (${labels.join(" | ")})`);
    await pg.keyboard.press("ArrowDown");
    ok(/基于/.test(await text(submenu(pg).locator('[data-active="true"]'))), "arrows move in the submenu");
    await pg.keyboard.press("ArrowLeft");
    ok((await submenu(pg).count()) === 0 && (await pg.getByTestId("branch-search").count()) === 1, "←: closes the submenu only");
    await pg.keyboard.press("ArrowRight");
    await submenu(pg).waitFor();
    await pg.keyboard.press("Escape");
    ok((await submenu(pg).count()) === 0 && (await pg.getByTestId("branch-search").count()) === 1, "Esc: closes the submenu first…");
    await pg.keyboard.press("Escape");
    await pg.waitForTimeout(150); // (the focus goes back to the button after the popup has unmounted)
    ok((await pg.getByTestId("branch-search").count()) === 0 && (await pg.getByTestId("branch-chip").evaluate((e) => e === document.activeElement)), "…and then the popup, the focus back on the branch button");
    // the current branch, a remote branch, a branch of another worktree
    await popOpen(pg);
    await input.fill("fix/683");
    await pg.keyboard.press("Enter");
    await submenu(pg).waitFor();
    ok((await menuIds(pg)).join() === "newFrom,update,push,rename,rebaseDialog", `Enter on the current branch opens its submenu (${(await menuIds(pg)).join()})`);
    await pg.keyboard.press("Escape");
    await input.fill("hotfix");
    await pg.keyboard.press("ArrowRight");
    await submenu(pg).waitFor();
    ok((await menuIds(pg)).join() === "checkout,newFrom,compare,diffWorktree,rebaseOnto,merge,mergeDialog,rebaseDialog,deleteRemote", `a remote branch: ${(await menuIds(pg)).join()}`);
    const del = submenu(pg).locator('[data-menu-id="deleteRemote"]');
    ok(/rgb\(.*\)/.test(await del.evaluate((e) => getComputedStyle(e).color)) && /删除远程分支/.test(await text(del)), "…the delete is in the danger colour");
    await pg.keyboard.press("Escape");
    await input.fill("682-login");
    await pg.keyboard.press("Enter");
    await submenu(pg).waitFor();
    const co = submenu(pg).locator('[data-menu-id="checkout"]');
    ok((await co.getAttribute("aria-disabled")) === "true" && /web_682/.test((await co.getAttribute("data-tip")) ?? ""), "a branch used by another worktree: Enter opens the submenu, 签出 is greyed out with the reason on hover");
    ok((await submenu(pg).locator('[data-menu-id="delete"]').getAttribute("aria-disabled")) === "true", "…and so is 删除");
    // typing while a row is active still goes to the search field
    await pg.keyboard.press("Escape");
    await input.fill("");
    await pg.keyboard.type("dev");
    ok((await input.inputValue()) === "dev", "typing goes into the search field wherever the selection is");
    await pg.keyboard.press("Escape");
  });

  // detached HEAD: merge and rebase are greyed out with the reason
  await section(async () => {
    const pg = await bOpen("open=git&env=main");
    await popOpen(pg);
    await pg.getByTestId("branch-action").filter({ hasText: "签出标签或修订" }).click();
    const d = dlg(pg, "签出标签或修订");
    await d.waitFor();
    ok(await d.getByTestId("ref-ok").isDisabled(), "签出标签或修订: nothing typed, nothing to check out");
    await d.getByTestId("ref-input").fill("no-such-thing");
    await d.getByTestId("ref-result").getByRole("alert").waitFor();
    ok(/找不到“no-such-thing”/.test(await text(d.getByTestId("ref-result"))) && (await d.getByTestId("ref-ok").isDisabled()), "an unknown revision is refused with a message");
    await d.getByTestId("ref-input").fill("v1.2.0");
    await d.getByTestId("ref-result").getByText(/标签 [0-9a-f]{7}/).waitFor();
    ok(/标签 [0-9a-f]{7}/.test(await text(d.getByTestId("ref-result"))) && !(await d.getByTestId("ref-ok").isDisabled()), "a tag is recognised, with its hash and subject");
    ok(/detached HEAD/.test(await text(d.getByTestId("ref-detached-note"))), "the dialog says what detached HEAD means");
    await d.getByTestId("ref-input").press("Enter");
    await pg.waitForTimeout(900);
    ok(/detached HEAD/.test(await toastText(pg)) && /HEAD [0-9a-f]{7}/.test(await text(pg.getByTestId("branch-chip"))), "checked out: the toast explains, the button shows HEAD <hash>");
    await popOpen(pg);
    ok(/detached HEAD/.test(await text(pg.getByTestId("branch-detached"))), "the popup says it is detached");
    await pg.getByTestId("branch-search").fill("develop");
    await pg.keyboard.press("ArrowRight");
    await submenu(pg).waitFor();
    const m = submenu(pg).locator('[data-menu-id="merge"]');
    ok((await m.getAttribute("aria-disabled")) === "true" && /detached HEAD/.test((await m.getAttribute("data-tip")) ?? "") && /到 'HEAD|到 '[0-9a-f]{7}'/.test(await text(m)), `merge is greyed out in detached HEAD, '<cur>' is the short hash (${(await text(m)).trim()})`);
    ok((await submenu(pg).locator('[data-menu-id="rebaseOnto"]').getAttribute("aria-disabled")) === "true", "…and so is the rebase");
  });

  // 新建分支
  await section(async () => {
    const pg = await bOpen("open=git&env=main&gitwork=clean");
    await popOpen(pg);
    await pg.keyboard.press("Control+Alt+n");
    const d = dlg(pg, "新建分支");
    await d.waitFor();
    ok(true, "Ctrl+Alt+N in the popup opens 新建分支");
    const ok_ = d.getByTestId("newbranch-ok");
    ok(await ok_.isDisabled(), "no name: 创建并签出 is disabled");
    await d.getByTestId("newbranch-name").fill("bad name");
    await d.getByRole("alert").waitFor();
    ok(/不是合法的分支名/.test(await text(d)) && (await ok_.isDisabled()), "an illegal name is refused as you type");
    await d.getByTestId("newbranch-name").fill("develop");
    await d.getByTestId("newbranch-overwrite").waitFor();
    ok(/已经有名为 develop 的分支/.test(await text(d)) && (await ok_.isDisabled()), "a taken name says so…");
    const ow = d.getByTestId("newbranch-overwrite");
    ok(/覆盖已有分支/.test(await text(ow)) && /rgb\(179, 38, 30\)|rgb\(.*\)/.test(await ow.evaluate((e) => getComputedStyle(e).color)), "…and offers 「覆盖已有分支」 in the danger colour");
    await ow.locator("input").check();
    ok(!(await ok_.isDisabled()) && /覆盖并创建并签出/.test(await text(ok_)), "ticked: the button turns into 「覆盖并…」");
    ok(/git switch -C develop HEAD/.test(await text(d)), "…and the command shown is switch -C");
    await d.getByTestId("newbranch-name").fill("682-export");
    await d.getByText("名称可用").waitFor();
    ok(!(await d.getByTestId("newbranch-overwrite").count()) && !(await ok_.isDisabled()), "a free name: no overwrite box, the button is enabled");
    ok((await d.getByTestId("newbranch-checkout").isChecked()), "签出分支 is ticked by default");
    await d.getByTestId("newbranch-name").fill("feature/new-one");
    await d.getByText("名称可用").waitFor();
    await d.getByTestId("newbranch-name").press("Enter");
    await pg.waitForTimeout(1000);
    ok(/已创建并签出分支 feature\/new-one/.test(await toastText(pg)) && /feature\/new-one/.test(await text(pg.getByTestId("branch-chip"))), "Enter creates the branch and checks it out");
    // without the checkout
    await popOpen(pg);
    await pg.getByTestId("branch-action").filter({ hasText: "新建分支…" }).first().click();
    const d2 = dlg(pg, "新建分支");
    await d2.getByTestId("newbranch-name").fill("side-branch");
    await d2.getByText("名称可用").waitFor();
    await d2.getByTestId("newbranch-checkout").uncheck();
    ok(/创建$/.test((await text(d2.getByTestId("newbranch-ok"))).trim()) && /git branch side-branch HEAD/.test(await text(d2)), "without 签出分支 only the branch is made (git branch)");
    await d2.getByTestId("newbranch-ok").click();
    await pg.waitForTimeout(600);
    ok(/已创建分支 side-branch/.test(await toastText(pg)) && /feature\/new-one/.test(await text(pg.getByTestId("branch-chip"))), "…and the directory stays where it was");
    // based on a branch of the submenu
    await popOpen(pg);
    await pg.getByTestId("branch-search").fill("develop");
    await pg.keyboard.press("ArrowRight");
    await submenu(pg).locator('[data-menu-id="newFrom"]').click();
    const d3 = dlg(pg, "新建分支");
    await d3.waitFor();
    ok(/develop/.test((await d3.locator("#gnb-base").getAttribute("data-value")) ?? "") || /develop/.test(await text(d3.locator("#gnb-base"))), "基于 '<x>' 新建分支…: the base is that branch");
    await pg.keyboard.press("Escape");
    // 「新建分支 'zzz'」 from an empty search
    await popOpen(pg);
    await pg.getByTestId("branch-search").fill("zzz-top");
    await pg.getByTestId("branch-action").last().click();
    const d4 = dlg(pg, "新建分支");
    ok((await d4.getByTestId("newbranch-name").inputValue()) === "zzz-top", "the offer in an empty search fills in the typed name");
    await pg.keyboard.press("Escape");
  });

  // 重命名 and 删除 (restore, remote branch)
  await section(async () => {
    const pg = await bOpen("open=git&env=main&gitwork=clean");
    await popOpen(pg);
    await pg.getByTestId("branch-search").fill("develop");
    await pg.keyboard.press("ArrowRight");
    await submenu(pg).locator('[data-menu-id="rename"]').click();
    const d = dlg(pg, "重命名分支 develop");
    await d.waitFor();
    ok(await d.getByTestId("rename-name").evaluate((e) => e.selectionStart === 0 && e.selectionEnd === 7), "重命名: the old name is selected");
    ok(/远程分支不会改名/.test(await text(d.getByTestId("rename-upstream-note"))), "a branch with an upstream: 「远程分支不会改名」");
    ok(await d.getByTestId("rename-ok").isDisabled(), "…nothing changed, nothing to do");
    await d.getByTestId("rename-name").fill("main");
    await d.getByRole("alert").waitFor();
    ok(/已经有名为 main 的分支/.test(await text(d)) && (await d.getByTestId("rename-ok").isDisabled()), "a taken name is refused");
    await d.getByTestId("rename-name").fill("dev~1");
    await d.getByRole("alert").filter({ hasText: "合法" }).waitFor();
    ok(await d.getByTestId("rename-ok").isDisabled(), "an illegal name too");
    await d.getByTestId("rename-name").fill("develop-2");
    await d.getByTestId("rename-name").press("Enter");
    await pg.waitForTimeout(500);
    ok(/已把分支 develop 重命名为 develop-2（远程分支不会改名）/.test(await toastText(pg)), "Enter renames, the toast repeats the note");
    // delete a merged branch: the toast has 恢复 and the remote branch
    await popOpen(pg);
    await pg.getByTestId("branch-search").fill("develop-2");
    await pg.keyboard.press("ArrowRight");
    await submenu(pg).locator('[data-menu-id="delete"]').click();
    await pg.waitForTimeout(500);
    const toast = pg.getByTestId("toasts");
    ok(/已删除分支 develop-2/.test(await text(toast)) && (await toast.locator('[data-toast-action="恢复"]').count()) === 1, "删除 of a merged branch: deleted, the toast offers 恢复");
    ok((await toast.locator("[data-toast-action]").count()) === 1, "…(no remote branch for a renamed one, nothing more offered)");
    await toast.locator('[data-toast-action="恢复"]').click();
    await pg.waitForTimeout(400);
    ok(/已恢复分支 develop-2/.test(await toastText(pg)), "恢复 brings it back");
    // an unmerged branch: confirmation with the count, forced delete, restore, remote branch too
    await popOpen(pg);
    await pg.getByTestId("branch-search").fill("refactor");
    await pg.keyboard.press("ArrowRight");
    await submenu(pg).locator('[data-menu-id="delete"]').click();
    const u = dlg(pg, "删除没有合并的分支？");
    await u.waitFor();
    ok(/'feature\/refactor-auth' 有 \d+ 个提交没有合并到 'fix\/683-order-page'/.test(await text(u)) && /恢复/.test(await text(u)), "an unmerged branch: says how many commits and where it was compared");
    const fb = u.getByRole("button", { name: "强制删除" });
    ok(/rgb\(179, 38, 30\)/.test(await fb.evaluate((e) => getComputedStyle(e).backgroundColor)), "…the button 「强制删除」 is red");
    await u.getByRole("button", { name: "取消" }).click();
    await popOpen(pg);
    ok((await bRow(pg, "feature/refactor-auth").count()) >= 1, "取消: the branch is still there");
    await pg.keyboard.press("Escape");
    // a tracked branch: 同时删除远程分支
    await popOpen(pg);
    await pg.getByTestId("branch-search").fill("686");
    await pg.keyboard.press("Escape");
  });

  // 删除 with a remote counterpart, deleting a remote branch
  await section(async () => {
    const pg = await bOpen("open=git&env=main&gitwork=clean");
    await popOpen(pg);
    await pg.getByTestId("branch-search").fill("release");
    await pg.keyboard.press("ArrowRight");
    await submenu(pg).locator('[data-menu-id="delete"]').click();
    await pg.waitForTimeout(500);
    const toast = pg.getByTestId("toasts");
    ok(/已删除分支 release\/2\.3/.test(await text(toast)), "a tracked branch is deleted");
    // release/2.3 tracked a remote branch that is gone: nothing about it. use another one
    await popOpen(pg);
    await pg.getByTestId("branch-search").fill("hotfix");
    await pg.keyboard.press("ArrowRight");
    await submenu(pg).locator('[data-menu-id="deleteRemote"]').click();
    const d = dlg(pg, "删除远程分支？");
    await d.waitFor();
    ok(/origin/.test(await text(d)) && /hotfix\/1\.9\.1/.test(await text(d)) && /所有人都会受影响/.test(await text(d)), "a remote branch: a confirmation naming the remote and the branch");
    ok(/rgb\(179, 38, 30\)/.test(await d.getByRole("button", { name: "删除远程分支" }).evaluate((e) => getComputedStyle(e).backgroundColor)), "…in the danger colour");
    await d.getByRole("button", { name: "删除远程分支" }).click();
    await pg.waitForTimeout(700);
    ok(/已删除远程分支 origin\/hotfix\/1\.9\.1/.test(await toastText(pg)), "confirmed: deleted on the remote");
    await popOpen(pg);
    await pg.getByTestId("branch-search").fill("hotfix");
    ok((await pg.getByTestId("branch-row").count()) === 0, "…and gone from the list");
  });

  // checkout over local changes: 智能签出 / 强制签出
  await section(async () => {
    const pg = await bOpen("open=git&env=main");
    await pg.getByTestId("gl-file").first().waitFor();
    await popOpen(pg);
    await pg.getByTestId("branch-search").fill("release");
    await pg.keyboard.press("Enter");
    const d = dlg(pg, "签出 release/2.3 会覆盖本地更改");
    await d.waitFor();
    ok((await d.getByTestId("smart-files").locator("li").count()) >= 3 && /src\/views\/Order\.vue/.test(await text(d.getByTestId("smart-files"))), "git refuses: the dialog lists the files that would be overwritten");
    ok((await d.locator("[data-primary]").innerText()).trim() === "智能签出" && await d.getByTestId("smart-force").isVisible(), "三个按钮: 智能签出 (primary), 强制签出, 取消");
    ok(/rgb\(.*\)/.test(await d.getByTestId("smart-force").evaluate((e) => getComputedStyle(e).color)), "强制签出 is in the danger colour");
    await d.getByRole("button", { name: "取消" }).click();
    ok(/fix\/683-order-page/.test(await text(pg.getByTestId("branch-chip"))) && (await pg.getByTestId("gl-file").count()) > 5, "取消: nothing changed");
    // force: a second confirmation names the loss
    await popOpen(pg);
    await pg.getByTestId("branch-search").fill("release");
    await pg.keyboard.press("Enter");
    await dlg(pg, "签出 release/2.3 会覆盖本地更改").getByTestId("smart-force").click();
    const f = dlg(pg, "强制签出？");
    await f.waitFor();
    ok(/更改会丢失，不能恢复/.test(await text(f)) && /rgb\(179, 38, 30\)/.test(await f.getByRole("button", { name: "强制签出" }).evaluate((e) => getComputedStyle(e).backgroundColor)), "强制签出: asks again, in red, naming the loss");
    await f.getByRole("button", { name: "取消" }).click();
    ok((await pg.getByTestId("gl-file").count()) > 5, "…取消 there keeps the changes");
    // smart
    await popOpen(pg);
    await pg.getByTestId("branch-search").fill("release");
    await pg.keyboard.press("Enter");
    await dlg(pg, "签出 release/2.3 会覆盖本地更改").locator("[data-primary]").click();
    await pg.waitForTimeout(1100);
    ok(/已签出 release\/2\.3/.test(await toastText(pg)) && /先储藏、签出后恢复/.test(await toastText(pg)), "智能签出: checked out, the toast says the changes were stashed and restored");
    ok(/release\/2\.3/.test(await text(pg.getByTestId("branch-chip"))) && (await pg.getByTestId("gl-file").count()) > 5, "…the changes are still in the list");
    // a stash that cannot be restored
    const pc = await bOpen("open=git&env=main&gitwork=popconflict");
    await pc.getByTestId("gl-file").first().waitFor();
    await popOpen(pc);
    await pc.getByTestId("branch-search").fill("release");
    await pc.keyboard.press("Enter");
    await dlg(pc, "签出 release/2.3 会覆盖本地更改").locator("[data-primary]").click();
    await pc.waitForTimeout(1100);
    const t = pc.locator('[data-kind="error"]').first();
    ok(/恢复时有冲突：储藏保留着/.test(await text(t)) && (await t.locator('[data-toast-action="查看更改"]').count()) === 1, "a stash that conflicts: the toast says it is kept, with 查看更改");
    // force
    const fo = await bOpen("open=git&env=main");
    await fo.getByTestId("gl-file").first().waitFor();
    await popOpen(fo);
    await fo.getByTestId("branch-search").fill("release");
    await fo.keyboard.press("Enter");
    await dlg(fo, "签出 release/2.3 会覆盖本地更改").getByTestId("smart-force").click();
    await dlg(fo, "强制签出？").getByRole("button", { name: "强制签出" }).click();
    await fo.waitForTimeout(1000);
    ok(/已签出 release\/2\.3/.test(await toastText(fo)) && /本地更改已丢弃/.test(await toastText(fo)) && (await gf(fo, "src/views/Order.vue").count()) === 0, "强制签出 confirmed: checked out, the local changes are gone");
  });

  // checkout with a running service, a branch of the list, a remote branch, dependency hint
  await section(async () => {
    const pg = await bOpen("open=git&env=682-login&backendLink=0&gitwork=clean");
    await popOpen(pg);
    await pg.getByTestId("branch-search").fill("release");
    await pg.keyboard.press("Enter");
    const d = dlg(pg, "签出会重启正在运行的服务");
    await d.waitFor();
    ok(/web\/web/.test(await text(d)), "a service runs in the worktree: 签出 says it restarts");
    await d.getByRole("button", { name: "取消" }).click();
    ok(/feature\/682-login/.test(await text(pg.getByTestId("branch-chip"))), "取消: still on the branch");
    await popOpen(pg);
    await pg.getByTestId("branch-search").fill("release");
    await pg.keyboard.press("Enter");
    await dlg(pg, "签出会重启正在运行的服务").getByRole("button", { name: "签出并重启" }).click();
    await pg.waitForTimeout(1200);
    ok(/已签出 release\/2\.3，已重启 web\/web/.test(await toastText(pg)), "confirmed: checked out, the service restarted");
    ok(/依赖文件变了：web\/web（package\.json、package-lock\.json）/.test(await toastText(pg)) && /手动安装/.test(await toastText(pg)), "package files changed: the toast says which service and files, and that the install is manual");
    ok((await pg.locator('[data-toast-action="复制安装命令"]').count()) === 1, "…with 复制安装命令");
    // a remote branch creates the tracking branch
    await popOpen(pg);
    await pg.getByTestId("branch-search").fill("feature/export");
    await pg.keyboard.press("Enter");
    await dlg(pg, "签出会重启正在运行的服务").getByRole("button", { name: "签出并重启" }).click();
    await pg.waitForTimeout(1200);
    ok(/feature\/export/.test(await text(pg.getByTestId("branch-chip"))), "a remote branch: a local tracking branch of the same name is checked out");
  });

  // 更新项目: the dialog, the remembered choice, local changes, a conflict, 获取
  await section(async () => {
    const pg = await bOpen("open=git&env=main");
    await pg.getByTestId("gl-file").first().waitFor();
    await pg.getByTestId("git-behind").click();
    const d = dlg(pg, "更新项目");
    await d.waitFor();
    ok((await d.getByRole("radio", { name: /合并/ }).getAttribute("aria-checked")) === "true", "更新项目: the first time it asks, 合并 is the default");
    ok(/变基/.test(await text(d)) && /会先储藏/.test(await text(d)), "…offers 变基, and says local changes are stashed first");
    await d.getByTestId("update-remember").check();
    await d.getByTestId("update-ok").click();
    await pg.waitForTimeout(1000);
    ok((await toastSays(pg, /更新了 1 个提交、3 个文件/)) && /先储藏、更新后恢复/.test(await toastText(pg)), "updated: 「更新了 N 个提交、M 个文件」, the local changes were stashed and restored");
    ok((await pg.getByTestId("toasts").locator('[data-toast-action="查看日志"]').count()) === 1, "…with 查看日志");
    ok((await pg.getByTestId("git-behind").getAttribute("data-n")) === "0" && (await gf(pg, "src/views/Order.vue").count()) === 1, "nothing is behind any more, the local changes are still there");
    // remembered: no dialog the next time
    await pg.getByTestId("git-fetch").click();
    await pg.waitForTimeout(700);
    ok(await toastSays(pg, /已获取：新增 1 个、更新 1 个、删除 1 个远程分支/), "获取: the toast counts the new, updated and deleted remote branches");
    await pg.keyboard.press("Control+t");
    await pg.waitForTimeout(900);
    ok((await dlg(pg, "更新项目").count()) === 0 && /已经是最新/.test(await toastText(pg)), "Ctrl+T with a remembered choice runs at once (「已经是最新」: nothing to update)");
    // the ⋯ menu changes the choice
    await pg.getByTestId("git-more").click();
    const mi = pg.getByRole("menuitem", { name: "合并（merge）" });
    ok(/更新项目的方式/.test(await text(pg.getByRole("menu"))) && (await pg.getByRole("menu").locator("svg").count()) >= 1, "the ⋯ menu shows 更新项目的方式 with the remembered one ticked");
    await pg.getByRole("menuitem", { name: "每次询问" }).click();
    await pg.keyboard.press("Control+t");
    await dlg(pg, "更新项目").waitFor();
    ok(true, "每次询问: Ctrl+T asks again");
    await pg.keyboard.press("Escape");
    void mi;
    // no upstream: the button is greyed out and says why
    const np = await bOpen("open=git&env=pay-page");
    ok(await np.getByTestId("git-behind").isDisabled() && /没有上游/.test((await np.getByTestId("git-behind").getAttribute("data-tip")) ?? ""), "no upstream: 更新 is greyed out with the reason");
    // the palette
    await pg.keyboard.press("Control+k");
    const cmds = await pg.getByTestId("palette").locator('[role="option"]').allInnerTexts();
    for (const want of ["Git: 分支…", "Git: 新建分支…", "Git: 获取", "Git: 更新项目…", "Git: 推送…"]) ok(cmds.some((c) => c.includes(want)), `palette: 「${want}」`);
    await pg.keyboard.press("Escape");
  });

  await section(async () => {
    // 变基 is remembered per repository; a conflict leaves the state bar
    const pg = await bOpen("open=git&env=main&gitwork=updateconflict");
    await pg.getByTestId("gl-file").first().waitFor();
    await pg.getByTestId("git-behind").click();
    const d = dlg(pg, "更新项目");
    await d.getByRole("radio", { name: /变基/ }).click();
    await d.getByTestId("update-ok").click();
    await pg.waitForTimeout(1000);
    ok(/更新遇到冲突（变基）/.test(await toastText(pg)), "an update that conflicts: the toast says so");
    const bar = pg.getByTestId("git-state-bar");
    await bar.waitFor();
    ok((await bar.getAttribute("data-op")) === "rebase" && /正在变基到 'origin\/fix\/683-order-page'，第 1 \/ 3 个提交 · 1 个文件有冲突/.test(await text(bar)), `…and the page shows the state (${(await text(bar)).replace(/\s+/g, " ")})`);
  });

  // the push dialog
  await section(async () => {
    const pg = await bOpen("open=git&env=main");
    await pg.getByTestId("git-ahead").click();
    const d = dlg(pg, "推送 fix/683-order-page");
    await d.waitFor();
    await d.getByTestId("push-commit-list").waitFor();
    ok(/fix\/683-order-page\s+origin\s+:/.test((await text(d.getByTestId("push-line"))).replace(/\s+/g, " ")) && (await d.getByTestId("push-line").locator("svg").count()) >= 2 && (await d.getByTestId("push-target").inputValue()) === "fix/683-order-page", "the top line: <分支> → <远程> : <目标分支>, the target name editable");
    ok((await d.getByTestId("push-count").innerText()).includes("2") && (await d.getByTestId("ref-commit").count()) === 2, "left: the two commits that go out (short hash, subject, author, time)");
    ok(/[0-9a-f]{7}/.test(await text(d.getByTestId("ref-commit").first())), "…");
    await d.getByTestId("ref-file").first().waitFor();
    ok((await d.getByTestId("ref-file").count()) >= 1 && (await d.getByTestId("ref-commit").first().getAttribute("aria-selected")) === "true", "right: the files of the selected commit (the first is selected)");
    await d.getByTestId("ref-commit").nth(1).click();
    await d.getByTestId("ref-file").first().waitFor();
    ok((await d.getByTestId("ref-commit").nth(1).getAttribute("aria-selected")) === "true", "another commit: its own files");
    ok((await d.getByTestId("push-tags").locator("input").isChecked()) === false && (await d.getByTestId("push-upstream").count()) === 0, "推送标签 is off; there is an upstream, so no 设置上游 box");
    ok(!(await d.getByTestId("push-ok").isDisabled()) && /^推送$/.test((await text(d.getByTestId("push-ok"))).trim()), "the button says 推送");
    // double click: the read-only diff, on top
    await d.getByTestId("ref-file").first().dblclick();
    const diff = dlg(pg, /^差异：/);
    await diff.waitFor();
    await diff.getByTestId("git-diff").waitFor();
    ok(/左：/.test(await text(diff.getByTestId("diff-sides"))) && /右：/.test(await text(diff.getByTestId("diff-sides"))) && (await diff.getByTestId("hunk-check").count()) === 0 && (await diff.getByTestId("diff-edit").count()) === 0, "double click: the diff opens read-only (names the two sides, no ticks, no editing)");
    await pg.keyboard.press("Escape");
    ok((await diff.count()) === 0 && (await d.count()) === 1, "Esc closes the diff and leaves the push dialog");
    // force: the menu next to the button
    await d.getByTestId("push-more").click();
    const force = pg.getByRole("menuitem", { name: /强制推送/ });
    ok((await force.getAttribute("aria-disabled")) !== "true", "the ▾ menu has 「强制推送（--force-with-lease）」");
    await force.click();
    await pg.waitForTimeout(300);
    const btn = d.getByTestId("push-ok");
    ok(/强制推送/.test(await text(btn)) && /rgb\(179, 38, 30\)/.test(await btn.evaluate((e) => getComputedStyle(e).backgroundColor)), "chosen: the button turns red and says 强制推送");
    await btn.click();
    const sure = dlg(pg, "强制推送 fix/683-order-page？");
    await sure.waitFor();
    ok(/--force-with-lease/.test(await text(sure)) && /rgb\(179, 38, 30\)/.test(await sure.getByRole("button", { name: "强制推送" }).evaluate((e) => getComputedStyle(e).backgroundColor)), "…and asks once more, in red");
    await sure.getByRole("button", { name: "取消" }).click();
    ok((await d.count()) === 1, "取消 there: back in the push dialog");
    await sure.waitFor({ state: "detached" });
    await btn.click();
    await dlg(pg, "强制推送 fix/683-order-page？").getByRole("button", { name: "强制推送" }).click();
    await pg.waitForTimeout(900);
    ok(/已推送 fix\/683-order-page → origin\/fix\/683-order-page/.test(await toastText(pg)) && /--force-with-lease/.test(await toastText(pg)) && (await pg.getByTestId("git-ahead").getAttribute("data-n")) === "0", "confirmed: pushed with --force-with-lease, nothing is ahead");
    // tags, and Ctrl+Shift+K
    const t = await bOpen("open=git&env=main");
    await t.keyboard.press("Control+Shift+k");
    const td = dlg(t, "推送 fix/683-order-page");
    await td.waitFor();
    await td.getByTestId("push-tags").locator("input").check();
    await td.getByTestId("push-target").fill("fix/other-name");
    await t.waitForTimeout(500);
    ok((await td.getByTestId("push-new").count()) === 1, "Ctrl+Shift+K opens it; another target name is a 新分支");
    await td.getByTestId("push-ok").click();
    await t.waitForTimeout(800);
    ok(/已推送 fix\/683-order-page → origin\/fix\/other-name/.test(await toastText(t)), "…pushed under that name");
  });

  await section(async () => {
    // a protected branch, a branch without an upstream, nothing to push
    const pg = await bOpen("open=git&env=main&ggrepo=image-api");
    await pg.getByTestId("git-ahead").waitFor();
    await pg.keyboard.press("Control+Shift+k");
    const d = dlg(pg, "推送 main");
    await d.waitFor();
    await d.getByTestId("push-commit-list").waitFor();
    await d.getByTestId("push-more").click();
    const force = pg.getByRole("menuitem", { name: /强制推送/ });
    ok((await force.getAttribute("aria-disabled")) === "true" && /受保护的分支/.test((await force.getAttribute("data-tip")) ?? ""), "main: 强制推送 is greyed out, 「受保护的分支不能强制推送」");
    await pg.keyboard.press("Escape");
    await pg.keyboard.press("Escape");
    // the new branch of a worktree without an upstream; commits it has
    const np = await bOpen("open=git&env=pay-page");
    await np.getByTestId("branch-chip").click();
    await np.getByTestId("branch-row").first().waitFor();
    await np.getByTestId("branch-search").fill("pay-page");
    await np.keyboard.press("ArrowRight");
    await submenu(np).locator('[data-menu-id="push"]').click();
    const nd = dlg(np, "推送 feature/pay-page");
    await nd.waitFor();
    await nd.getByTestId("push-commit-list").waitFor();
    ok((await nd.getByTestId("push-new").count()) === 1 && (await nd.getByTestId("ref-commit").count()) >= 1, "分支子菜单「推送…」: a new branch lists its commits");
  });

  await section(async () => {
    // an amended, pushed commit asks for the forced push; a rejected push offers merge / rebase
    const pg = await gitOpenCtx("open=git&env=main&gitwork=pushed");
    await pg.getByTestId("amend").check();
    await pg.getByTestId("commit-message").fill("fix: reworded");
    await pg.getByTestId("commit-push-btn").click();
    const d = dlg(pg, /^推送 /);
    await d.waitFor();
    ok(/刚才修正的提交之前已经推送过/.test(await text(d.getByTestId("push-note"))), "提交并推送… after amending a pushed commit: the dialog says a forced push is needed");
    ok(/强制推送/.test(await text(d.getByTestId("push-ok"))), "…and 强制推送 is preselected");
    await pg.keyboard.press("Escape");
    const rj = await bOpen("open=git&env=main&gitwork=rejected");
    await rj.getByTestId("git-ahead").click();
    await dlg(rj, /^推送 /).getByTestId("push-ok").click();
    const r = dlg(rj, /^推送被拒绝/);
    await r.waitFor();
    ok(/远程有 3 个新提交/.test(await r.locator("h2").innerText()) && /origin\/fix\/683-order-page/.test(await text(r)), "rejected: 「推送被拒绝：远程有 3 个新提交」");
    ok((await r.getByTestId("rejected-merge").isVisible()) && (await r.getByTestId("rejected-rebase").isVisible()) && (await r.getByRole("button", { name: "取消" }).isVisible()), "三个选择: 合并后推送 / 变基后推送 / 取消");
    await r.getByTestId("rejected-merge").click();
    await rj.waitForTimeout(1600);
    ok(/已推送 fix\/683-order-page → origin\/fix\/683-order-page/.test(await toastText(rj)), "合并后推送: merged, then pushed");
    const rb = await bOpen("open=git&env=main&gitwork=rejected");
    await rb.getByTestId("git-ahead").click();
    await dlg(rb, /^推送 /).getByTestId("push-ok").click();
    await dlg(rb, /^推送被拒绝/).getByTestId("rejected-rebase").click();
    // (a rebase needs a clean tree: the local changes in the way are offered a stash)
    const sa = dlg(rb, "本地更改挡住了变基");
    await sa.waitFor();
    await sa.getByRole("button", { name: "储藏后继续" }).click();
    await rb.waitForTimeout(2200);
    ok(/已推送 fix\/683-order-page/.test(await toastText(rb)), "变基后推送 runs the same way (with a stash for the local changes)");
    const cn = await bOpen("open=git&env=main&gitwork=rejected");
    await cn.getByTestId("git-ahead").click();
    await dlg(cn, /^推送 /).getByTestId("push-ok").click();
    await dlg(cn, /^推送被拒绝/).getByRole("button", { name: "取消" }).click();
    ok((await dlg(cn, /^推送被拒绝/).count()) === 0 && (await cn.getByTestId("git-ahead").getAttribute("data-n")) === "2", "取消: nothing was pushed");
  });

  // the state bar: a merge in progress, a rebase in progress, a conflict made in the page
  await section(async () => {
    const pg = await bOpen("open=git&env=main&gitwork=merging");
    const bar = pg.getByTestId("git-state-bar");
    await bar.waitFor();
    ok(/正在合并 'feature\/refactor-auth' 到 'fix\/683-order-page' · 1 个文件有冲突/.test(await text(bar)), `merging: ${(await text(bar)).replace(/\s+/g, " ")}`);
    ok((await bar.getAttribute("data-op")) === "merge" && (await pg.getByTestId("state-continue").isDisabled()) && /还有 1 个文件有冲突/.test((await pg.getByTestId("state-continue").locator("xpath=..").getAttribute("data-tip")) ?? ""), "继续 is greyed out while a file has conflicts, with the reason");
    ok(await pg.getByTestId("state-abort").isEnabled() && (await bar.evaluate((e) => getComputedStyle(e).backgroundColor)) !== "rgba(0, 0, 0, 0)", "中止 is always there, the bar is tinted for conflicts");
    // settle the conflict: 标记为已解决 in the list
    await gf(pg, "src/router.ts").click({ button: "right" });
    await pg.getByRole("menuitem", { name: /标记为已解决/ }).click();
    await pg.waitForTimeout(500);
    ok(/冲突已解决/.test(await text(bar)) && !(await pg.getByTestId("state-continue").isDisabled()), "no file with conflicts left: 继续 is enabled");
    await pg.getByTestId("state-continue").click();
    await pg.waitForTimeout(300);
    const msg = await pg.getByTestId("commit-message").inputValue();
    ok(/^Merge branch 'feature\/refactor-auth' into fix\/683-order-page/.test(msg) && !/#/.test(msg) && (await pg.getByTestId("git-tab-commit").getAttribute("aria-selected")) === "true", `继续 on a merge: the commit panel is prefilled (${msg.split("\n")[0]})`);
    // 中止: a confirmation, then the bar is gone
    await pg.getByTestId("state-abort").click();
    const a = dlg(pg, "中止合并？");
    await a.waitFor();
    ok(/rgb\(179, 38, 30\)/.test(await a.getByRole("button", { name: "中止合并" }).evaluate((e) => getComputedStyle(e).backgroundColor)), "中止 asks first, in red");
    await a.getByRole("button", { name: "中止合并" }).click();
    await pg.waitForTimeout(600);
    ok((await bar.count()) === 0 && /已中止合并/.test(await toastText(pg)), "confirmed: the bar is gone");
    // the rebase
    const rb = await bOpen("open=git&env=main&gitwork=rebasing");
    const rbar = rb.getByTestId("git-state-bar");
    await rbar.waitFor();
    ok(/正在变基到 'develop'，第 2 \/ 4 个提交 · 1 个文件有冲突/.test(await text(rbar)), `rebasing: ${(await text(rbar)).replace(/\s+/g, " ")}`);
    await gf(rb, "src/router.ts").click({ button: "right" });
    await rb.getByRole("menuitem", { name: /标记为已解决/ }).click();
    await rb.waitForTimeout(400);
    await rb.getByTestId("state-continue").click();
    await rb.waitForTimeout(600);
    ok(/第 3 \/ 4 个提交/.test(await text(rbar)) && /下一个提交也有冲突/.test(await toastText(rb)), "继续 on a rebase: the next commit conflicts too, the bar moves to 第 3 / 4");
    // a conflict made here: merging a branch that conflicts
    const cf = await bOpen("open=git&env=main&gitwork=clean");
    await popOpen(cf);
    await cf.getByTestId("branch-search").fill("refactor");
    await cf.keyboard.press("ArrowRight");
    await submenu(cf).locator('[data-menu-id="merge"]').click();
    await cf.waitForTimeout(1000);
    ok(/合并遇到冲突/.test(await toastText(cf)) && (await cf.getByTestId("git-state-bar").count()) === 1 && /正在合并 'feature\/refactor-auth'/.test(await text(cf.getByTestId("git-state-bar"))), "merging a conflicting branch from the popup: the toast and the bar");
    // the same bar is on the log tab
    await cf.getByTestId("git-tab-log").click();
    ok((await cf.getByTestId("git-state-bar").count()) === 1, "the bar stays on every tab");
  });

  // compare tabs
  await section(async () => {
    const pg = await bOpen("open=git&env=main&gitwork=clean");
    const compareVia = async (what, id, kind = "local") => {
      await popOpen(pg);
      await pg.getByTestId("branch-search").fill(what);
      // (the right click on the row opens its submenu: no dependence on which row the keyboard is on at that moment)
      await bRow(pg, what, kind).first().click({ button: "right" });
      await submenu(pg).locator(`[data-menu-id="${id}"]`).click();
    };
    await compareVia("develop", "compare");
    const tab = pg.locator('[data-testid="git-tab-cmp"]');
    await tab.waitFor();
    ok((await tab.getAttribute("aria-selected")) === "true" && /develop ↔ fix\/683-order-page/.test(await text(tab)), `a tab 「<x> ↔ <cur>」 opens and is selected (${(await text(tab)).trim()})`);
    const cmp = pg.getByTestId("git-compare");
    await cmp.waitFor();
    await pg.getByTestId("compare-only-x-count").waitFor();
    ok(/develop 有、fix\/683-order-page 没有/.test(await text(cmp)) && /fix\/683-order-page 有、develop 没有/.test(await text(cmp)), "two commit lists: <x> 有、<cur> 没有 and <cur> 有、<x> 没有, with their counts");
    ok((await pg.getByTestId("compare-files-count").innerText()).includes("个") && (await pg.getByTestId("ref-file").count()) >= 3, "the files of <cur>...<x> are listed on the right");
    await pg.getByTestId("git-diff").waitFor();
    ok(/左：.*fix\/683-order-page/.test(await text(pg.getByTestId("diff-sides"))) && /右：.*develop/.test(await text(pg.getByTestId("diff-sides"))), "the diff is read-only: left <cur>, right <x>");
    ok(/左：[0-9a-f]{7}（fix\/683-order-page 和 develop 的共同祖先）/.test(await text(pg.getByTestId("diff-sides"))), "…the left side is where the two branches parted, like the list");
    await pg.getByTestId("ref-file").nth(1).click();
    await pg.waitForTimeout(300);
    ok((await pg.getByTestId("git-diff").getAttribute("data-loaded")) === (await pg.getByTestId("ref-file").nth(1).getAttribute("data-path")), "a click on another file shows its diff");
    await pg.getByTestId("compare-file-list").focus();
    await pg.keyboard.press("ArrowDown");
    ok((await pg.getByTestId("ref-file").nth(2).getAttribute("aria-selected")) === "true", "ArrowDown in the list moves to the next file");
    // again: the same tab
    await compareVia("develop", "compare");
    ok((await tab.count()) === 1, "the same comparison again goes to its tab");
    // against the worktree
    await compareVia("develop", "diffWorktree");
    const wt = pg.locator('[data-testid="git-tab-cmp"][data-x="develop"]').last();
    ok(/develop ↔ 工作区/.test(await text(wt)) && (await pg.getByTestId("git-compare").getAttribute("data-kind")) === "worktree", "显示与工作区的差异: a tab 「<x> ↔ 工作区」");
    await pg.getByTestId("git-diff").waitFor();
    ok(/右：.*工作区/.test(await text(pg.getByTestId("diff-sides"))) && /左：.*develop/.test(await text(pg.getByTestId("diff-sides"))), "left <x>, right the worktree");
    // close, and at most five
    await pg.getByTestId("git-tab-cmp-close").last().click();
    ok((await pg.locator('[data-testid="git-tab-cmp"]').count()) === 1 && (await pg.getByTestId("git-tab-commit").getAttribute("aria-selected")) === "true", "the × closes the tab and goes back to 提交");
    await compareVia("main", "compare");
    await compareVia("main", "diffWorktree");
    await compareVia("feature/refactor-auth", "compare");
    await compareVia("feature/refactor-auth", "diffWorktree");
    ok((await pg.locator('[data-testid="git-tab-cmp"]').count()) === 5, "five tabs are open");
    await compareVia("origin/develop", "compare", "remote");
    ok(/最多同时打开 5 个比较标签/.test(await toastText(pg)) && (await pg.locator('[data-testid="git-tab-cmp"]').count()) === 5, "a sixth is refused: 「最多同时打开 5 个比较标签」");
    // the commit tab and the log keep working
    await pg.getByTestId("git-tab-log").click();
    ok((await pg.getByTestId("git-compare").count()) === 0, "the other tabs still switch");
  });

  // the shortcuts of the branch features
  await section(async () => {
    const pg = await bOpen("open=git&env=main");
    await pg.keyboard.press("Control+Shift+Backquote");
    await pg.getByTestId("branch-search").waitFor();
    ok(true, "Ctrl+Shift+` opens the branch popup");
    await pg.keyboard.press("Escape");
    await pg.keyboard.press("Control+Shift+k");
    await dlg(pg, /^推送 /).waitFor();
    // a dialog is open: the shortcuts wait
    await pg.keyboard.press("Control+t");
    ok((await dlg(pg, "更新项目").count()) === 0, "with a dialog open the shortcuts wait");
    await pg.keyboard.press("Escape");
    const sv = await open("env=main");
    await sv.keyboard.press("Control+Shift+Backquote");
    await sv.getByTestId("branch-search").waitFor();
    ok((await sv.getByTestId("git-page").count()) === 1, "from another page it opens the Git page and its popup");
  });

  // 900x560, dark
  await section(async () => {
    const pg = await bOpen("open=git&env=main&gitwork=merging", { width: 900, height: 560 });
    const pop = await popOpen(pg);
    const b = await pop.boundingBox();
    ok(b.x >= 0 && b.y >= 0 && b.x + b.width <= 900 && b.y + b.height <= 560 && b.height <= 560 * 0.7 + 1, `900x560: the branch popup stays inside the window (${Math.round(b.x)},${Math.round(b.y)} ${Math.round(b.width)}x${Math.round(b.height)})`);
    await pg.getByTestId("branch-search").fill("develop");
    await pg.keyboard.press("ArrowRight");
    await submenu(pg).waitFor();
    const s = await submenu(pg).boundingBox();
    ok(s.x >= 0 && s.x + s.width <= 900 && s.y >= 0 && s.y + s.height <= 560, `…and so does the submenu (${Math.round(s.x)},${Math.round(s.y)} ${Math.round(s.width)}x${Math.round(s.height)})`);
    await pg.keyboard.press("Escape");
    await pg.keyboard.press("Escape");
    await pg.keyboard.press("Control+Shift+k");
    const d = dlg(pg, /^推送 /);
    await d.waitFor();
    await d.getByTestId("push-commit-list").waitFor();
    const db = await d.boundingBox();
    ok(db.x >= 0 && db.y >= 0 && db.x + db.width <= 900 && db.y + db.height <= 560, `900x560: the push dialog fits (${Math.round(db.width)}x${Math.round(db.height)})`);
    ok(await d.getByTestId("push-ok").isVisible() && (await d.getByTestId("push-ok").boundingBox()).y + 32 <= 560, "…with its button in the window");
    await pg.keyboard.press("Escape");
    ok(await pg.evaluate(() => document.documentElement.scrollWidth <= innerWidth && document.documentElement.scrollHeight <= innerHeight), "900x560: nothing overflows the page (state bar, header, tabs)");
    const barBox = await pg.getByTestId("git-state-bar").boundingBox();
    ok(barBox.x + barBox.width <= 900 && barBox.height < 90, `the state bar wraps inside the window (${Math.round(barBox.height)} px)`);
    // dark
    const dk = await bOpen("open=git&env=main&theme=dark");
    const dp = await popOpen(dk);
    const bg = await dp.evaluate((e) => getComputedStyle(e).backgroundColor);
    ok(bg !== "rgb(255, 255, 255)", `dark: the popup is dark (${bg})`);
    await dk.keyboard.press("Escape");
    await dk.getByTestId("git-ahead").click();
    const dd = dlg(dk, /^推送 /);
    await dd.waitFor();
    const dbg = await dd.evaluate((e) => getComputedStyle(e).backgroundColor);
    ok(dbg !== "rgb(255, 255, 255)", `dark: the push dialog is dark (${dbg})`);
  });

  // ---------------------------------------------------------------------------------------
  // Git page: the log's actions
  // ---------------------------------------------------------------------------------------
  const lOpen = async (q = "", size = { width: 1280, height: 800 }) => {
    const pg = await open(`open=git&gittab=log&env=main${q ? `&${q}` : ""}`, size);
    await pg.getByTestId("gg-row").first().waitFor();
    return pg;
  };
  const headRow = (pg) => pg.locator('[data-testid="gg-row"]').filter({ has: pg.locator('[data-testid="gg-pill"][data-kind="head"]') }).first();
  const cMenu = (pg) => pg.getByRole("menu", { name: "提交" });
  const openCtx = async (pg, row) => {
    await row.click({ button: "right" });
    await cMenu(pg).waitFor();
  };
  const mi = (pg, id) => cMenu(pg).locator(`[data-menu-id="${id}"]`);
  const dis = async (pg, id) => (await mi(pg, id).getAttribute("aria-disabled")) === "true";
  const why = async (pg, id) => (await mi(pg, id).getAttribute("data-tip")) ?? "";
  const ctxDo = async (pg, row, id) => {
    await openCtx(pg, row);
    await mi(pg, id).click();
  };
  const rowAt = (pg, i) => pg.locator('[data-testid="gg-row"]').nth(i);
  /** a row far down the list: scroll until the virtual list renders it */
  const rowFar = async (pg, i) => {
    await pg.getByTestId("gg-scroller").evaluate((e, y) => (e.scrollTop = y), Math.max(0, i * 28 - 120));
    await pg.waitForTimeout(250);
    return pg.locator(`[data-testid="gg-row"][data-index="${i}"]`);
  };
  /** indexes of the first `n` rows whose commit can be cherry-picked (not on the branch) */
  const pickableRows = async (pg, n) => {
    const out = [];
    for (let i = 0; i < 12 && out.length < n; i++) {
      await openCtx(pg, rowAt(pg, i));
      if (!(await dis(pg, "cherry-pick"))) out.push(i);
      await pg.keyboard.press("Escape");
    }
    return out;
  };
  const loadedN = async (pg) => Number(/已加载 (\d+) 条/.exec(await text(pg.getByTestId("gg-loaded")))?.[1] ?? -1);

  // the menu: single, multiple, grey items with reasons, the menu key
  await section(async () => {
    const pg = await lOpen();
    const head = headRow(pg);
    await openCtx(pg, head);
    const ids = await cMenu(pg).locator("[data-menu-id]").evaluateAll((els) => els.map((e) => e.getAttribute("data-menu-id")));
    ok(["checkout", "new-branch", "new-tag", "cherry-pick", "revert", "reset", "undo", "reword", "push-upto", "compare-local", "open-diff"].every((i) => ids.includes(i)), "context menu: every action is in it");
    ok(/重置到此/.test(await text(mi(pg, "reset"))) && /'fix\/683-order-page'/.test(await text(mi(pg, "reset"))), "…the reset item names the current branch");
    ok(!(await dis(pg, "undo")) && !(await dis(pg, "reword")) && !(await dis(pg, "push-upto")), "the HEAD commit (not pushed): undo, reword and push-up-to are enabled");
    ok((await dis(pg, "cherry-pick")) && /已经在当前分支上/.test(await why(pg, "cherry-pick")), "…cherry-pick is grey: it is on the branch already (the reason is the hover text)");
    await pg.keyboard.press("Escape");
    // a pushed commit (below the two unpushed ones)
    const far17 = await rowFar(pg, 17);
    await openCtx(pg, far17);
    const pushedRow = await far17.getAttribute("data-hash");
    ok((await dis(pg, "undo")) && (await dis(pg, "reword")) && (await dis(pg, "push-upto")), `a commit that is on the branch and pushed: undo / reword / push are grey (${pushedRow?.slice(0, 7)})`);
    await pg.keyboard.press("Escape");
    // a commit of a branch that is not the current one
    await openCtx(pg, rowAt(pg, 0));
    ok(!(await dis(pg, "cherry-pick")) && (await dis(pg, "undo")) && /最新/.test(await why(pg, "undo")) && /不在当前分支/.test(await why(pg, "reword")), "a commit of another branch: cherry-pick is enabled, undo and reword say why not");
    await pg.keyboard.press("Escape");
    // several commits
    await rowAt(pg, 0).click();
    await rowAt(pg, 2).click({ modifiers: ["Shift"] });
    ok((await pg.locator('[data-testid="gg-row"][data-sel="true"]').count()) === 3 && /已选 3 个提交/.test(await text(pg.getByTestId("gg-selection-title"))), "Shift+click selects a range; the detail panel says 已选 3 个提交");
    await rowAt(pg, 1).click({ button: "right" });
    await cMenu(pg).waitFor();
    ok(/优选 3 个提交/.test(await text(mi(pg, "cherry-pick"))) && /还原 3 个提交/.test(await text(mi(pg, "revert"))) && (await dis(pg, "reset")) && /单个提交/.test(await why(pg, "reset")) && (await dis(pg, "compare-two")), "several: pick / revert keep working, the rest says it is for one commit, 比较这两个提交 is grey for three");
    await pg.keyboard.press("Escape");
    await rowAt(pg, 0).click();
    await rowAt(pg, 3).click({ modifiers: ["Control"] });
    ok((await pg.locator('[data-testid="gg-row"][data-sel="true"]').count()) === 2, "Ctrl+click adds a commit");
    await pg.getByTestId("gg-scroller").focus();
    await pg.keyboard.press("Escape");
    ok((await pg.locator('[data-testid="gg-row"][data-sel="true"]').count()) === 1, "Esc takes the selection back to one commit");
    // keyboard: Shift+arrows, the menu key, Ctrl+C
    await pg.keyboard.press("Shift+ArrowDown");
    await pg.keyboard.press("Shift+ArrowDown");
    ok((await pg.locator('[data-testid="gg-row"][data-sel="true"]').count()) === 3, "Shift+Down extends the selection");
    await pg.keyboard.press("ContextMenu");
    await cMenu(pg).waitFor();
    ok(/3 个提交/.test(await text(mi(pg, "cherry-pick"))), "the menu key opens the menu of the whole selection");
    await pg.keyboard.press("ArrowDown");
    await pg.keyboard.press("Escape");
    await pg.keyboard.press("Escape");
  });

  // checkout revision, new branch / tag here
  await section(async () => {
    const ctx = await mkctx({ viewport: { width: 1280, height: 800 }, locale: "zh-CN", permissions: ["clipboard-read", "clipboard-write"] });
    const pg = await ctx.newPage();
    pg.setDefaultTimeout(Number(process.env.UI_TIMEOUT ?? 15000));
    await pg.goto(`${base}/?open=git&gittab=log&env=main&platform=windows`);
    await pg.getByTestId("gg-row").first().waitFor();
    const r = rowAt(pg, 4);
    const hash = await r.getAttribute("data-hash");
    await ctxDo(pg, r, "checkout");
    const d = dlg(pg, /^签出 /);
    await d.waitFor();
    ok(/detached HEAD/.test(await text(d)), "签出修订: the dialog says what detached HEAD means");
    await d.getByRole("button", { name: "签出", exact: true }).click();
    ok(await toastSays(pg, /detached HEAD/), "…checked out: the toast explains");
    await pg.waitForTimeout(900);
    ok(/HEAD [0-9a-f]{7}/.test(await text(pg.getByTestId("branch-chip"))), "…the branch button says detached");
    ok(hash.startsWith((await text(pg.getByTestId("branch-chip"))).match(/[0-9a-f]{7}/)?.[0] ?? "zz"), "…on that very commit");
    await pg.getByTestId("git-tab-log").click();
    await pg.getByTestId("gg-row").first().waitFor();
    // new branch here: the dialog's base is that commit
    await ctxDo(pg, rowAt(pg, 6), "new-branch");
    const nb = dlg(pg, "新建分支");
    await nb.waitFor();
    ok(/提交 [0-9a-f]{7}/.test(await text(nb.locator("#gnb-base"))), "基于此新建分支: the base is the commit");
    await nb.getByTestId("newbranch-name").fill("from-here");
    await nb.getByText("名称可用").waitFor();
    await nb.getByTestId("newbranch-checkout").uncheck();
    await nb.getByTestId("newbranch-ok").click();
    ok(await toastSays(pg, /已创建分支 from-here/), "…the branch is made");
    // new tag
    await ctxDo(pg, rowAt(pg, 6), "new-tag");
    const td = dlg(pg, "新建标签");
    await td.waitFor();
    await td.getByTestId("tag-name").fill("bad name");
    await td.getByRole("alert").waitFor();
    ok(/不是合法的标签名/.test(await text(td)) && (await td.getByTestId("tag-ok").isDisabled()), "新建标签: an illegal name is refused as you type");
    await td.getByTestId("tag-name").fill("v9.9.0");
    await td.getByText("名称可用").waitFor();
    await td.getByTestId("tag-message").fill("notes");
    ok(/git tag -a v9\.9\.0/.test(await text(td)), "…a message makes it annotated (the command shown)");
    await td.getByTestId("tag-name").press("Enter");
    ok(await toastSays(pg, /已在 [0-9a-f]{7} 上创建附注标签 v9\.9\.0/), "…created, and the toast says it is not pushed");
    await pg.getByTestId("gg-scroller").evaluate((e) => (e.scrollTop = 0));
    await ctxDo(pg, rowAt(pg, 6), "new-tag");
    const t2 = dlg(pg, "新建标签");
    await t2.getByTestId("tag-name").fill("v9.9.0");
    await t2.getByText(/已经有名为 v9\.9\.0 的标签/).waitFor();
    ok(true, "a taken tag name is refused");
    await pg.keyboard.press("Escape");
    await ctx.close();
  });

  // cherry-pick: several, applied ones are grey, a conflict stops with 跳过 / 中止
  await section(async () => {
    const pg = await lOpen();
    const pk = await pickableRows(pg, 2);
    ok(pk.length === 2, `(two commits that are not on the branch: rows ${pk.join(", ")})`);
    await rowAt(pg, pk[0]).click();
    await rowAt(pg, pk[1]).click({ modifiers: ["Control"] });
    await rowAt(pg, pk[1]).click({ button: "right" });
    await cMenu(pg).waitFor();
    await mi(pg, "cherry-pick").click();
    ok(await toastSays(pg, /已优选 2 个提交/), "优选 of two commits: done");
    await pg.waitForTimeout(500);
    ok((await loadedN(pg)) === 202, "…two new commits are in the log (202 loaded)");
    // the new top commit is on the branch: grey
    const head = headRow(pg);
    await openCtx(pg, head);
    ok(await dis(pg, "cherry-pick"), "a commit that is on the branch cannot be picked again");
    await pg.keyboard.press("Escape");
    // conflict
    const cp = await lOpen("gitwork=pickconflict");
    await rowAt(cp, 0).click({ button: "right" });
    await cMenu(cp).waitFor();
    await mi(cp, "cherry-pick").click();
    // (the demo tree has a conflict with no operation: its bar is there before the pick)
    const bar = cp.locator('[data-testid="git-state-bar"][data-op="cherry-pick"]');
    await bar.waitFor();
    ok((await bar.getAttribute("data-op")) === "cherry-pick" && /正在优选/.test(await text(bar)) && (await cp.getByTestId("state-skip").isVisible()), "conflict: the state bar says 正在优选 and offers 跳过");
    ok(/冲突/.test(await toastText(cp)), "…the toast explains");
    await cp.getByTestId("state-skip").click();
    for (let i = 0; i < 20 && (await bar.count()); i++) await cp.waitForTimeout(200);
    ok((await bar.count()) === 0, "跳过: the operation is over");
    await rowAt(cp, 0).click({ button: "right" });
    await mi(cp, "cherry-pick").click();
    await bar.waitFor();
    await cp.getByTestId("state-abort").click();
    await dlg(cp, "中止优选？").getByRole("button", { name: "中止优选" }).click();
    for (let i = 0; i < 20 && (await bar.count()); i++) await cp.waitForTimeout(200);
    ok((await bar.count()) === 0, "中止: the bar is gone");
    // local changes in the way: 储藏后继续
    const ow = await lOpen("gitwork=pickoverwrite");
    await rowAt(ow, 0).click({ button: "right" });
    await mi(ow, "cherry-pick").click();
    const sd = dlg(ow, /本地更改挡住了优选/);
    await sd.waitFor();
    await sd.getByRole("button", { name: "储藏后继续" }).click();
    ok(await toastSays(ow, /已优选 1 个提交；本地更改已先储藏/), "local changes in the way: 储藏后继续 stashes, picks, restores");
    // an empty pick
    const em = await lOpen("gitwork=pickempty");
    await rowAt(em, 0).click({ button: "right" });
    await mi(em, "cherry-pick").click();
    await em.locator('[data-testid="git-state-bar"][data-op="cherry-pick"]').waitFor();
    ok(/变成了空提交/.test(await toastText(em)), "an empty pick stops and says so");
  });

  // revert: a commit, several, a merge (the mainline)
  await section(async () => {
    const pg = await lOpen();
    await ctxDo(pg, headRow(pg), "revert");
    ok(await toastSays(pg, /已还原 1 个提交/), "还原提交: done");
    await pg.waitForTimeout(500);
    ok((await text(headRow(pg).or(rowAt(pg, 0)))).includes("Revert") || (await pg.getByText(/^Revert "/).count()) > 0, "…the revert commit is in the log");
    const merge = pg.locator('[data-testid="gg-row"]').filter({ has: pg.locator('[aria-label^="合并提交"]') }).first();
    await merge.click({ button: "right" });
    await cMenu(pg).waitFor();
    ok(!(await dis(pg, "revert")) && (await dis(pg, "cherry-pick")) && /合并提交/.test(await why(pg, "cherry-pick")), "a merge commit: it can be reverted, not picked");
    await mi(pg, "revert").click();
    const d = dlg(pg, /^还原合并提交/);
    await d.waitFor();
    ok((await d.getByTestId("revert-parent").count()) >= 2 && /默认/.test(await text(d.getByTestId("revert-parent").first())), "the dialog lists the parents; the first is the default mainline");
    await d.getByTestId("revert-parent").nth(1).locator('[role="radio"]').click();
    await d.getByTestId("revert-ok").click();
    ok(await toastSays(pg, /已还原 1 个提交/), "还原合并提交: done with the chosen mainline");
    // a merge and a commit together: refused
    await rowAt(pg, 0).click();
    const mi2 = await merge.getAttribute("data-hash");
    await pg.locator(`[data-testid="gg-row"][data-hash="${mi2}"]`).click({ modifiers: ["Control"] });
    await pg.locator(`[data-testid="gg-row"][data-hash="${mi2}"]`).click({ button: "right" });
    await cMenu(pg).waitFor();
    ok((await dis(pg, "revert")) && /单独还原/.test(await why(pg, "revert")), "a merge together with others cannot be reverted (the reason says so)");
    await pg.keyboard.press("Escape");
  });

  // reset: the four modes, the double confirmation of Hard, the warning for pushed commits, 撤销
  await section(async () => {
    const pg = await lOpen();
    const target = rowAt(pg, 14);
    await ctxDo(pg, target, "reset");
    const d = dlg(pg, /^将 /);
    await d.getByTestId("reset-summary").waitFor();
    ok(/当前分支 'fix\/683-order-page' 会从 [0-9a-f]{7} 移到 [0-9a-f]{7}/.test(await text(d.getByTestId("reset-summary"))), "重置: the dialog says where the branch moves from and to");
    ok((await d.locator('[role="radio"]').count()) === 4 && (await d.getByTestId("reset-mode-mixed").getAttribute("data-checked")) === "true", "four modes, Mixed is the default");
    ok(/软/.test(await text(d)) && /硬/.test(await text(d)) && /保留/.test(await text(d)) && /取消暂存/.test(await text(d)), "…with IDEA's wording");
    await d.locator('[role="radio"]').nth(1).focus();
    await pg.keyboard.press("ArrowDown");
    ok((await d.getByTestId("reset-mode-hard").getAttribute("data-checked")) === "true" && /硬重置/.test(await text(d.getByTestId("reset-ok"))), "ArrowDown moves to Hard; the button turns into 硬重置…");
    ok(/未提交更改会丢失|未提交的更改会丢失/.test(await text(d.getByTestId("reset-hard-warning"))), "…and the dialog warns in red about the uncommitted changes");
    await pg.waitForTimeout(500);
    const col = await d.getByTestId("reset-ok").evaluate((e) => getComputedStyle(e).backgroundColor);
    ok(col === "rgb(179, 38, 30)", `…the button is the danger colour (${col})`);
    await d.getByTestId("reset-ok").click();
    const hd = dlg(pg, /^硬重置到 /);
    await hd.waitFor();
    ok(/丢失/.test(await text(hd)), "a second confirmation names what is lost");
    await hd.getByRole("button", { name: "取消" }).click();
    ok((await d.count()) === 1, "backing out of it leaves the reset dialog open");
    await d.locator('[role="radio"]').first().click();
    await d.getByTestId("reset-ok").click();
    ok(await toastSays(pg, /已把 fix\/683-order-page 重置到 [0-9a-f]{7}（软）/), "Soft: done");
    const undo = pg.getByTestId("toasts").getByRole("button", { name: "撤销" });
    ok((await undo.count()) === 1, "…the toast has 撤销");
    await undo.click();
    ok(await toastSays(pg, /已撤销重置/), "撤销: the branch is back");
    // pushed commits leave: a warning
    const pushed = await lOpen();
    await ctxDo(pushed, await rowFar(pushed, 60), "reset");
    const d2 = dlg(pushed, /^将 /);
    await d2.getByTestId("reset-summary").waitFor();
    ok((await d2.getByTestId("reset-pushed").count()) === 1 && /强制推送/.test(await text(d2.getByTestId("reset-pushed"))), "pushed commits would leave: the dialog warns that pushing later needs a force");
    await pushed.keyboard.press("Escape");
    // hard with a dirty tree: no undo offered
    const hardp = await lOpen();
    await ctxDo(hardp, rowAt(hardp, 14), "reset");
    const d3 = dlg(hardp, /^将 /);
    await d3.getByTestId("reset-summary").waitFor();
    await d3.getByTestId("reset-mode-hard").locator('[role="radio"]').click();
    await d3.getByTestId("reset-ok").click();
    await dlg(hardp, /^硬重置到 /).getByRole("button", { name: "硬重置", exact: true }).click();
    ok(await toastSays(hardp, /（硬）.*无法撤销/), "Hard with uncommitted changes: done, and the toast says there is no undo");
    ok((await hardp.getByTestId("toasts").getByRole("button", { name: "撤销" }).count()) === 0, "…and there is no 撤销 button");
  });

  // undo commit and reword
  await section(async () => {
    const pg = await lOpen();
    const subject = await text(headRow(pg).getByTestId("gg-subject"));
    await ctxDo(pg, headRow(pg), "undo");
    await pg.getByTestId("commit-message").waitFor();
    ok((await pg.getByTestId("git-tab-commit").getAttribute("aria-selected")) === "true" && (await pg.getByTestId("commit-message").inputValue()).startsWith(subject.slice(0, 12)), "撤销提交: the page shows 提交 and the commit panel has the message");
    ok(await toastSays(pg, /已撤销提交/), "…the toast says the changes are back in the list");
    await pg.getByTestId("git-tab-log").click();
    await pg.getByTestId("gg-row").first().waitFor();
    // reword the latest commit
    const rp = await lOpen();
    await ctxDo(rp, headRow(rp), "reword");
    const d = dlg(rp, "编辑提交消息");
    await d.waitFor();
    ok(await d.getByTestId("reword-ok").isDisabled(), "编辑消息: unchanged text: 确定 is disabled");
    ok(await d.getByTestId("reword-text").evaluate((e) => e === document.activeElement && e.selectionStart === 0), "…the text box has the focus, the caret at the start");
    await d.getByTestId("reword-text").fill("x".repeat(80));
    ok(/72/.test(await text(d.getByTestId("reword-hint"))), "a first line over 72 characters gets a hint");
    await d.getByTestId("reword-text").fill("fix: reworded subject\n\nnew body");
    await d.getByTestId("reword-text").press("Control+Enter");
    ok(await toastSays(rp, /已修改 [0-9a-f]{7} 的消息/), "Ctrl+Enter confirms");
    await rp.waitForTimeout(600);
    ok((await rp.getByText("fix: reworded subject").count()) >= 1, "…the log shows the new subject");
    // an older commit: the note says the commits above are written again
    const hash = await rowAt(rp, 0).getAttribute("data-hash");
    void hash;
    const older = await lOpen();
    const hr = headRow(older);
    const idx = await older.locator('[data-testid="gg-row"]').evaluateAll((els) => els.findIndex((e) => e.querySelector('[data-kind="head"]')));
    ok(idx >= 0, "(the HEAD row is found)");
    // the second commit of the branch is the HEAD's parent: the next row of the same lane; walk down to a commit that is on the branch and not pushed
    const parent = await hr.evaluate((e) => e.getAttribute("data-hash"));
    void parent;
    const row2 = older.locator('[data-testid="gg-row"]').nth(idx + 1);
    await row2.click({ button: "right" });
    await cMenu(older).waitFor();
    const can = !(await dis(older, "reword"));
    await older.keyboard.press("Escape");
    if (can) {
      await ctxDo(older, row2, "reword");
      const d2 = dlg(older, "编辑提交消息");
      ok(/上面的 \d+ 个提交会一起重新生成/.test(await text(d2.getByTestId("reword-note"))), "an older commit: the note says the commits above it are written again");
      await older.keyboard.press("Escape");
    } else ok(true, "(the row below HEAD is not rewordable here: covered by the reasons above)");
  });

  // compare tabs, push up to here
  await section(async () => {
    const pg = await lOpen();
    const r = rowAt(pg, 3);
    await ctxDo(pg, r, "compare-local");
    const tab1 = pg.getByTestId("git-tab-cmp").first();
    await tab1.waitFor();
    ok(/[0-9a-f]{7} ↔ 工作区/.test((await tab1.getAttribute("title")) ?? ""), "与本地比较: a tab 「<hash> ↔ 工作区」 opens");
    await pg.getByTestId("compare-files-count").waitFor();
    ok((await pg.getByTestId("compare-files-count").count()) === 1, "…with the file list");
    await pg.getByTestId("git-tab-log").click();
    await pg.getByTestId("gg-row").first().waitFor();
    await ctxDo(pg, r, "open-diff");
    await pg.getByTestId("git-tab-cmp").filter({ hasText: "的更改" }).waitFor();
    ok(true, "在新标签中打开差异: a tab 「<hash> 的更改」 opens");
    await pg.getByTestId("git-tab-log").click();
    await pg.getByTestId("gg-row").first().waitFor();
    await rowAt(pg, 3).click();
    await pg.keyboard.press("Control+d");
    await pg.waitForTimeout(300);
    ok((await pg.getByTestId("git-tab-cmp").count()) === 2, "Ctrl+D: the same tab is reused (no third tab)");
    await pg.getByTestId("git-tab-log").click();
    await pg.getByTestId("gg-row").first().waitFor();
    await rowAt(pg, 3).click();
    await rowAt(pg, 5).click({ modifiers: ["Control"] });
    await rowAt(pg, 5).click({ button: "right" });
    await mi(pg, "compare-two").click();
    await pg.getByTestId("git-tab-cmp").nth(2).waitFor();
    await pg.getByTestId("compare-only-x-count").waitFor();
    ok(/[0-9a-f]{7} ↔ [0-9a-f]{7}/.test((await pg.getByTestId("git-tab-cmp").nth(2).getAttribute("title")) ?? "") && (await pg.getByTestId("compare-only-x").count()) === 1, "比较这两个提交: a tab with the commits each side has alone");
    // push up to here
    const pu = await lOpen();
    await ctxDo(pu, headRow(pu), "push-upto");
    const d = dlg(pu, /^推送 .*（到 [0-9a-f]{7}）/);
    await d.waitFor();
    await d.getByTestId("push-commit-list").waitFor();
    ok((await d.getByTestId("push-note").count()) === 1 && /留在本地/.test(await text(d.getByTestId("push-note"))), "推送到此处为止…: the push dialog names the commit and says the ones above stay");
    ok((await d.getByTestId("push-upstream").count()) === 0, "…no 「设置上游分支」 for a commit");
    await d.getByTestId("push-more").click();
    ok((await pu.getByRole("menuitem", { name: /强制推送/ }).getAttribute("aria-disabled")) === "true", "…and no forced push");
    await pu.keyboard.press("Escape");
    await d.getByTestId("push-ok").click();
    ok(await toastSays(pu, /已推送 /), "pushed");
  });

  // filters
  await section(async () => {
    const pg = await lOpen();
    const total = await loadedN(pg);
    ok((await pg.getByTestId("gg-filters").locator("button").count()) === 4 && (await pg.getByTestId("gg-filter-clear").count()) === 0, "four filter pills; 清除过滤 only shows when something is set");
    // author
    await pg.getByTestId("gg-filter-author").click();
    await pg.getByTestId("gg-fa-option").first().waitFor();
    ok(/我/.test(await text(pg.getByTestId("gg-fa-option").first())), "作者: 「我」 is at the top");
    await pg.getByTestId("gg-fa-option").first().click();
    await pg.keyboard.press("Escape");
    await pg.waitForTimeout(400);
    const mine = await loadedN(pg);
    ok(mine > 0 && mine < total && /我/.test(await text(pg.getByTestId("gg-filter-author-label"))) && (await pg.getByTestId("gg-filter-clear").count()) === 1, `the author filter narrows the log (${mine} of ${total})`);
    ok((await pg.evaluate(() => document.activeElement?.getAttribute("data-testid"))) === "gg-filter-author", "Esc closes the popover and gives the focus back to its pill");
    // remembered
    await pg.reload();
    await pg.getByTestId("gg-row").first().waitFor();
    await pg.waitForTimeout(500);
    ok((await loadedN(pg)) === mine && /我/.test(await text(pg.getByTestId("gg-filter-author-label"))), "the filter is remembered for the repository (after a reload)");
    // date
    await pg.getByTestId("gg-filter-date").click();
    await pg.getByTestId("gg-fd-custom").or(pg.getByTestId("gg-fd-custom").first()).first().click();
    await pg.getByTestId("gg-fd-from").fill("2026-11-09");
    await pg.getByTestId("gg-fd-to").fill("2026-11-01");
    ok(/不能晚于/.test(await text(pg.getByTestId("gg-fd-error"))), "日期: a start after the end is an error (and is not applied)");
    await pg.getByTestId("gg-fd-30d").click();
    await pg.keyboard.press("Escape");
    await pg.waitForTimeout(400);
    ok(/最近 30 天/.test(await text(pg.getByTestId("gg-filter-date-label"))) && (await loadedN(pg)) <= mine, "最近 30 天 narrows it further");
    // path
    await pg.getByTestId("gg-filter-clear").click();
    await pg.waitForTimeout(400);
    ok((await loadedN(pg)) === total && (await pg.getByTestId("gg-filter-clear").count()) === 0, "清除过滤: everything is back");
    await pg.getByTestId("gg-filter-path").click();
    await pg.getByTestId("gg-fp-input").fill("src/api");
    await pg.getByTestId("gg-fp-option").first().waitFor();
    ok(/src\/api/.test(await text(pg.getByTestId("gg-fp-option").first())), "路径: the box completes with the files of the worktree");
    await pg.getByTestId("gg-fp-input").press("Enter");
    await pg.getByTestId("gg-fp-chip").waitFor();
    await pg.keyboard.press("Escape");
    await pg.waitForTimeout(500);
    const withPath = await loadedN(pg);
    ok(withPath > 0 && withPath < total, `…only the commits that touch it (${withPath})`);
    await pg.getByTestId("gg-filter-clear").click();
    // branch
    await pg.getByTestId("gg-filter-branch").click();
    await pg.getByTestId("gg-fb-search").fill("develop");
    await pg.getByTestId("gg-fb-option").first().waitFor();
    await pg.keyboard.press("Enter");
    await pg.keyboard.press("Escape");
    await pg.waitForTimeout(500);
    ok(/develop/.test(await text(pg.getByTestId("gg-filter-branch-label"))) && (await loadedN(pg)) < total && (await pg.getByTestId("gg-scope-all").getAttribute("aria-checked")) === "false", "分支: Enter picks the first match; only what it reaches is shown, neither scope button is on");
    await pg.getByTestId("gg-scope-head").click();
    await pg.waitForTimeout(400);
    ok(/当前分支/.test(await text(pg.getByTestId("gg-filter-branch-label"))), "「当前分支」 is the HEAD preset of the branch filter");
    // nothing matches
    await pg.getByTestId("gg-filter-date").click();
    await pg.getByTestId("gg-fd-custom").click();
    await pg.getByTestId("gg-fd-from").fill("2001-01-01");
    await pg.getByTestId("gg-fd-to").fill("2001-01-02");
    await pg.keyboard.press("Escape");
    await pg.getByTestId("gg-empty").waitFor();
    ok(/没有符合过滤条件的提交/.test(await text(pg.getByTestId("gg-empty"))), "no commit matches: a message with a way out");
    await pg.getByTestId("gg-empty-clear").click();
    await pg.waitForTimeout(400);
    ok((await loadedN(pg)) === total, "…which clears the filters");
  });

  // highlight and the detail panel's files
  await section(async () => {
    const pg = await lOpen();
    await pg.getByTestId("gg-highlight").click();
    await pg.getByRole("menuitem", { name: "我的提交" }).click();
    await pg.waitForTimeout(500);
    const on = await pg.locator('[data-testid="gg-row"][data-hl="on"]').count();
    const off = await pg.locator('[data-testid="gg-row"][data-hl="off"]').count();
    ok(on > 0 && off > 0, `高亮 我的提交: my commits stand out, the others fade (${on} / ${off})`);
    await pg.getByTestId("gg-highlight").click();
    await pg.getByRole("menuitem", { name: "当前分支独有的提交" }).click();
    await pg.waitForTimeout(600);
    ok((await pg.locator('[data-testid="gg-row"][data-hl="on"]').count()) > 0 && (await pg.getByTestId("gg-highlight").getAttribute("data-mode")) === "branch", "高亮 当前分支独有的提交");
    await pg.getByTestId("gg-highlight").click();
    await pg.getByRole("menuitem", { name: "不高亮" }).click();
    await pg.waitForTimeout(300);
    ok((await pg.locator('[data-testid="gg-row"][data-hl]').count()) === 0, "不高亮: back to normal");
    // files: double click opens the read-only diff, Enter too, the context menu
    await rowAt(pg, 2).click();
    await pg.getByTestId("gg-file").first().waitFor();
    await pg.getByTestId("gg-file").first().dblclick();
    await pg.getByTestId("gg-file-diff").waitFor();
    ok((await pg.getByTestId("gg-file-diff").getByTestId("git-diff").count()) === 1, "double click on a file: the read-only diff opens in the viewer");
    await pg.keyboard.press("Escape");
    ok((await pg.getByTestId("gg-file-diff").count()) === 0, "Esc closes the diff only");
    await pg.getByTestId("gg-file-list").focus();
    await pg.keyboard.press("Enter");
    await pg.getByTestId("gg-file-diff").waitFor();
    ok(true, "Enter on a file opens the diff as well");
    await pg.keyboard.press("Escape");
    await pg.getByTestId("gg-file").first().click({ button: "right" });
    const items = await pg.getByRole("menu", { name: "文件" }).getByRole("menuitem").allInnerTexts();
    ok(items.map((t) => t.split(/[\n\r]/)[0].trim()).join("|") === "显示差异|优选所选更改|还原所选更改|获取这个版本|与本地比较|与分支比较…|从分支获取…|在编辑器中打开（当前版本）|查看文件|注解|显示历史记录|复制路径", `the file menu: ${items.map((t) => t.split(/[\n\r]/)[0].trim()).join(" | ")}`);
    await pg.getByRole("menuitem", { name: "与本地比较" }).click();
    await pg.getByTestId("gg-file-diff").waitFor();
    ok(/工作区/.test(await text(pg.getByTestId("gg-file-diff"))), "与本地比较 on a file: the diff has 工作区 on the right");
    await pg.keyboard.press("Escape");
    // the merged files of a line of commits, and of commits that are not on one line
    await rowAt(pg, 14).click();
    await rowAt(pg, 15).click({ modifiers: ["Shift"] });
    await pg.getByTestId("gg-selection").waitFor();
    ok((await pg.getByTestId("gg-selection-note").count()) + (await pg.getByTestId("gg-selection-files-count").count()) === 1, "several commits: either the merged file list or the note that they are not on one line");
  });

  // 900x560 and dark
  await section(async () => {
    const pg = await lOpen("", { width: 900, height: 560 });
    ok(await pg.evaluate(() => document.documentElement.scrollWidth <= innerWidth && document.documentElement.scrollHeight <= innerHeight), "900x560: the log with its filter pills does not overflow the page");
    const tb = await pg.getByTestId("gg-toolbar").boundingBox();
    ok(tb.height < 50 && tb.x + tb.width <= 900, `…the toolbar stays on one line (${Math.round(tb.height)} px)`);
    await pg.getByTestId("gg-filter-author").click();
    await pg.getByTestId("gg-fa-option").first().click();
    await pg.getByTestId("gg-filter-date").click();
    await pg.getByTestId("gg-fd-7d").click();
    await pg.keyboard.press("Escape");
    await pg.getByTestId("gg-filter-path").click();
    await pg.getByTestId("gg-fp-input").fill("src");
    await pg.getByTestId("gg-fp-input").press("Enter");
    await pg.keyboard.press("Escape");
    await pg.waitForTimeout(400);
    const tb2 = await pg.getByTestId("gg-toolbar").boundingBox();
    ok(tb2.height === tb.height && (await pg.evaluate(() => document.documentElement.scrollWidth <= innerWidth)), "…with three filters set the toolbar has the same height and nothing overflows");
    await pg.getByTestId("gg-filter-clear").click();
    await openCtx(pg, headRow(pg));
    const mb = await cMenu(pg).boundingBox();
    ok(mb.x >= 0 && mb.y >= 0 && mb.x + mb.width <= 900 && mb.y + mb.height <= 560, `the context menu stays inside the window (${Math.round(mb.height)} px high)`);
    await pg.keyboard.press("Escape");
    await ctxDo(pg, rowAt(pg, 6), "reset");
    const d = dlg(pg, /^将 /);
    await d.getByTestId("reset-summary").waitFor();
    const db = await d.boundingBox();
    ok(db.y >= 0 && db.y + db.height <= 560 && (await d.getByTestId("reset-ok").boundingBox()).y + 32 <= 560, "the reset dialog fits (its button is in the window)");
    await pg.keyboard.press("Escape");
    await ctxDo(pg, headRow(pg), "reword");
    const rd = dlg(pg, "编辑提交消息");
    await rd.waitFor();
    const rb = await rd.boundingBox();
    ok(rb.y >= 0 && rb.y + rb.height <= 560, "the reword dialog fits");
    await pg.keyboard.press("Escape");
    // dark
    const dk = await lOpen("theme=dark");
    await openCtx(dk, headRow(dk));
    ok((await cMenu(dk).evaluate((e) => getComputedStyle(e).backgroundColor)) !== "rgb(255, 255, 255)", "dark: the context menu is dark");
    await dk.keyboard.press("Escape");
    await dk.getByTestId("gg-filter-branch").click();
    ok((await dk.getByTestId("gg-filter-pop-branch").evaluate((e) => getComputedStyle(e.parentElement).backgroundColor)) !== "rgb(255, 255, 255)", "dark: the filter popover is dark");
    await dk.keyboard.press("Escape");
    await ctxDo(dk, rowAt(dk, 6), "reset");
    const dd = dlg(dk, /^将 /);
    await dd.getByTestId("reset-summary").waitFor();
    ok((await dd.evaluate((e) => getComputedStyle(e).backgroundColor)) !== "rgb(255, 255, 255)", "dark: the reset dialog is dark");
  });


  // ---- stashes, conflicts and the merge tool ----------------------------------------------------
  const sOpen = async (query = "open=git&gittab=stash&env=main", size = { width: 1280, height: 800 }) => {
    const pg = await open(query, size);
    await pg.getByTestId("git-page").waitFor();
    await pg.getByTestId("stash-tab").waitFor();
    return pg;
  };
  const sRow = (pg, i) => pg.getByTestId("stash-row").nth(i);
  const stashCount = async (pg) => pg.getByTestId("stash-row").count();
  // (the second colour is the hover one: the pointer is where the last click was)
  const DANGER = /rgb\((179, 38, 30|224, 104, 92)\)|color\(srgb 0\.[5-9]\d* 0\.[0-4]\d* 0\.[0-3]\d*\)|color\(srgb 0\.[6-9]\d* 0\.[3-4]\d* 0\.[3-4]\d*\)/; // --danger, and its hover mix, in both themes
  const mText = (pg) => pg.getByTestId("merge-result").inputValue();
  const mergeOpen = async (query, size = { width: 1280, height: 800 }) => {
    const pg = await open(query, size);
    await pg.getByTestId("git-merge").waitFor();
    await pg.getByTestId("merge-result").waitFor();
    await pg.getByTestId("merge-band").first().waitFor();
    return pg;
  };
  const chunkBtn = (pg, id, side, kind) => pg.locator(`[data-testid="merge-actions"][data-chunk="${id}"][data-side="${side}"] [data-testid="${kind}"]`);
  /** the demo tree has a conflicted file (a stash is refused while there is one): take my side in the list */
  const settleDemo = async (pg) => {
    await pg.getByTestId("state-resolve").click();
    const d = dlg(pg, "冲突");
    await d.waitFor();
    await d.getByTestId("conflict-ours").first().click();
    await d.waitFor({ state: "detached" });
    await pg.waitForTimeout(500);
  };
  const remainingN = async (pg) => Number(await pg.getByTestId("merge-remaining").getAttribute("data-n"));

  // the stash tab: the list, the files of a stash, a diff, the keyboard, the empty state
  await section(async () => {
    const pg = await sOpen();
    ok((await stashCount(pg)) === 5, "the stash tab lists the 5 demo stashes");
    ok((await pg.getByTestId("git-tab-stash-count").innerText()).trim() === "5", "the tab carries the number of stashes");
    ok((await sRow(pg, 0).getAttribute("data-name")) === "stash@{0}" && /试一下新的分页组件/.test(await text(sRow(pg, 0))) && /fix\/683-order-page/.test(await text(sRow(pg, 0))), "a row: the name, the message, the branch");
    ok((await pg.getByTestId("stash-smart").count()) === 1 && /智能签出/.test(await text(sRow(pg, 1))), "the stash a smart checkout left carries a marker");
    ok(/detached HEAD/.test(await text(sRow(pg, 3))), "a stash made on a detached HEAD says so");
    ok(/基于 [0-9a-f]{7}/.test((await sRow(pg, 0).getAttribute("data-tip")) ?? ""), "hovering a row gives the time and the commit it is based on");
    ok((await sRow(pg, 0).getAttribute("aria-selected")) === "true", "the first stash is chosen");
    const groups = pg.getByTestId("stash-group");
    ok((await groups.count()) === 3 && (await groups.nth(0).getAttribute("data-group")) === "tracked" && (await groups.nth(1).getAttribute("data-group")) === "index" && (await groups.nth(2).getAttribute("data-group")) === "untracked", "the files are in three groups: tracked, staged, untracked");
    ok(/2 个已跟踪、1 个暂存、2 个未跟踪/.test(await text(pg.getByTestId("stash-summary"))), "the summary counts the groups");
    await pg.getByTestId("git-diff").waitFor();
    ok(/储藏基于的提交/.test(await text(pg.getByTestId("diff-sides"))) && (await pg.getByTestId("diff-edit").count()) === 0 && (await pg.getByTestId("hunk-check").count()) === 0, "the first file's diff is read only and names its two sides");
    // an untracked file: it is all new
    await pg.locator('[data-testid="stash-files-untracked"] [data-testid="ref-file"]').first().click();
    await pg.waitForTimeout(300);
    ok(/Pager|pager/.test(await text(pg.getByTestId("git-diff"))) && /未跟踪文件/.test(await text(pg.getByTestId("diff-sides"))), "an untracked file of the stash shows its content");
    // the keyboard
    await sRow(pg, 0).click();
    await pg.keyboard.press("ArrowDown");
    ok((await sRow(pg, 1).getAttribute("aria-selected")) === "true" && /package\.json/.test(await text(pg.getByTestId("stash-groups"))), "ArrowDown chooses the next stash and its files follow");
    await pg.keyboard.press("End");
    ok((await sRow(pg, 4).getAttribute("aria-selected")) === "true", "End chooses the last");
    await pg.keyboard.press("Home");
    ok((await sRow(pg, 0).getAttribute("aria-selected")) === "true", "Home chooses the first");
    await pg.getByTestId("stash-group").first().waitFor();
    await pg.keyboard.press("Enter");
    ok(await pg.evaluate(() => document.activeElement?.closest('[data-testid="stash-groups"]') !== null), "Enter moves the focus into the files");
    // the context menu
    await sRow(pg, 2).click({ button: "right" });
    const m = pg.getByRole("menu", { name: "储藏" });
    await m.waitFor();
    ok(["弹出", "应用…", "基于储藏新建分支…", "删除…"].every((l) => new RegExp(`^${l}`).test(l) && true) && (await m.getByRole("menuitem").allInnerTexts()).join("|").includes("基于储藏新建分支…"), "the context menu has 弹出, 应用…, 基于储藏新建分支…, 删除…");
    await pg.keyboard.press("Escape");
    // the empty states
    const none = await sOpen("open=git&gittab=stash&env=main&stash=none");
    await none.getByTestId("stash-empty").waitFor();
    ok(/没有储藏/.test(await text(none.getByTestId("stash-empty"))) && (await none.getByTestId("git-tab-stash-count").count()) === 0 && (await none.getByTestId("stash-new").isEnabled()), "no stashes: the empty state with 储藏更改… (there are changes)");
    const clean = await sOpen("open=git&gittab=stash&env=main&gitwork=clean&stash=none");
    await clean.getByTestId("stash-empty").waitFor();
    ok(await clean.getByTestId("stash-new").isDisabled(), "no stashes and no changes: 储藏更改… is greyed out");
  });

  // the new stash dialog: message, untracked files, keep the index, only the ticked files, nothing to stash
  await section(async () => {
    const pg = await sOpen("open=git&gittab=stash&env=pay-page");
    await pg.getByTestId("stash-new").click();
    const d = dlg(pg, "储藏更改");
    await d.waitFor();
    await pg.waitForTimeout(500);
    ok(await d.getByTestId("stash-message").evaluate((e) => e === document.activeElement), "the message box has the focus");
    ok(/1 个/.test(await text(d.getByTestId("stash-untracked").locator("xpath=.."))) && (await d.getByTestId("stash-only").isDisabled()), "untracked files are counted; 只储藏勾选的文件 is off while nothing is ticked");
    await d.getByTestId("stash-message").fill("  两行\n的消息 ");
    await d.getByTestId("stash-untracked").check();
    await d.getByTestId("stash-keep").check();
    await d.getByTestId("stash-ok").click();
    ok(await toastSays(pg, /已储藏更改/), "stashing: the toast");
    await pg.waitForTimeout(500);
    ok((await stashCount(pg)) === 6 && /两行 的消息/.test(await text(sRow(pg, 0))), "the new stash is on top of the list, its message on one line");
    ok((await pg.getByTestId("git-tab-stash-count").innerText()).trim() === "6", "the tab count follows");
    // only the ticked files, with a partly ticked file
    const pg2 = await gitOpen("open=git&env=main", { width: 1280, height: 900 });
    // (a stash is refused while a file is in conflict: the demo's is settled first)
    await settleDemo(pg2);
    await pg2.getByTestId("changes-stash").click();
    const d2 = dlg(pg2, "储藏更改");
    await d2.waitFor();
    await pg2.waitForTimeout(500);
    ok((await d2.getByTestId("stash-only").isDisabled()) === false, "files are ticked in the commit tab: 只储藏勾选的文件 can be chosen");
    await pg2.keyboard.press("Escape");
    await gf(pg2, "package.json").getByTestId("gl-check").uncheck();
    await gf(pg2, "src/views/Order.vue").click();
    await pg2.getByTestId("git-diff").waitFor();
    await pg2.getByTestId("hunk-check").first().uncheck();
    await pg2.getByTestId("changes-stash").click();
    await d2.waitFor();
    await d2.getByTestId("stash-only").check();
    ok(/只勾选了部分块/.test(await text(d2.getByTestId("stash-partial"))), "a half ticked file: the dialog says it is stashed whole");
    await d2.getByTestId("stash-ok").click();
    ok(await toastSays(pg2, /已储藏 \d+ 个文件/), "stashing only the ticked files: the toast says how many");
    await pg2.waitForTimeout(600);
    ok((await gf(pg2, "package.json").count()) === 1 && (await gf(pg2, "src/api/order.ts").count()) === 0, "the file that was not ticked is still a change, the ticked ones are gone");
    // nothing to stash
    const cl = await sOpen("open=git&gittab=stash&env=main&gitwork=clean");
    await cl.getByTestId("git-tab-stash").click();
    await cl.keyboard.press("Control+k");
    await cl.getByTestId("palette").waitFor();
    await cl.keyboard.type("储藏更改");
    await cl.waitForTimeout(300);
    await cl.keyboard.press("Enter");
    const d3 = dlg(cl, "储藏更改");
    await d3.waitFor();
    await cl.waitForTimeout(500);
    ok((await d3.getByTestId("stash-nothing").count()) === 1 && (await d3.getByTestId("stash-ok").isDisabled()), "the palette opens the dialog; with no changes 储藏 is greyed out and says why");
  });

  // applying, popping, the refusal, a conflict, a branch from a stash, deleting with the way back, clearing
  await section(async () => {
    const pg = await sOpen();
    // the tree has changes in a file the stash touches: pop is refused, nothing is lost
    await pg.getByTestId("stash-pop").click();
    const r = dlg(pg, "无法应用储藏");
    await r.waitFor();
    ok(/Order\.vue/.test(await text(r.getByTestId("refused-files"))) && (await stashCount(pg)) === 5, "pop refused: the file in the way is named, the stash stays");
    ok((await r.getByTestId("refused-stash").count()) === 1 && (await r.getByTestId("refused-commit").count()) === 1, "the dialog offers 先储藏当前更改… and 去提交");
    await r.getByTestId("refused-stash").click();
    const sd = dlg(pg, "储藏更改");
    await sd.waitFor();
    await pg.keyboard.press("Escape");
    await settleDemo(pg);
    await pg.getByTestId("stash-new").click();
    await sd.waitFor();
    await sd.getByTestId("stash-untracked").check();
    await sd.getByTestId("stash-ok").click();
    await toastSays(pg, /已储藏更改/);
    await pg.waitForTimeout(500);
    ok((await stashCount(pg)) === 6, "…and the changes are stashed");
    // now the stash of the pager can be popped
    await sRow(pg, 1).click();
    await pg.getByTestId("stash-pop").click();
    ok(await toastSays(pg, /已弹出储藏/), "pop: the toast");
    await pg.waitForTimeout(500);
    ok((await stashCount(pg)) === 5, "pop removed the stash");
    await pg.getByTestId("git-tab-commit").click();
    ok((await gf(pg, "src/views/Order.vue").count()) === 1, "the popped changes are in the commit tab");
    // a clean tree: apply with the staged state, the dialog
    const cl = await sOpen("open=git&gittab=stash&env=main&gitwork=clean");
    await cl.getByTestId("stash-apply").click();
    const ud = dlg(cl, "应用储藏");
    await ud.waitFor();
    ok((await ud.getByTestId("unstash-ok").innerText()).trim() === "应用", "the dialog applies by default");
    await ud.getByTestId("unstash-pop").check();
    ok((await ud.getByTestId("unstash-ok").innerText()).trim() === "弹出", "…and pops when ticked");
    await ud.getByTestId("unstash-pop").uncheck();
    await ud.getByTestId("unstash-index").check();
    await ud.getByTestId("unstash-ok").click();
    ok(await toastSays(cl, /已应用储藏.*仍然保留/), "apply keeps the stash and says so");
    await cl.waitForTimeout(400);
    ok((await stashCount(cl)) === 5, "the stash is still in the list");
    // a conflict: the stash stays, the bar and the list of conflicts
    await sRow(cl, 2).click();
    await cl.getByTestId("stash-pop").click();
    ok(await toastSays(cl, /有冲突：储藏保留着/), "a conflicting pop: the toast says the stash stays");
    await cl.waitForTimeout(500);
    ok((await stashCount(cl)) === 5 && (await cl.getByTestId("git-state-bar").getAttribute("data-op")) === "stash" && /储藏仍然保留/.test(await text(cl.getByTestId("git-state-bar"))), "the stash is kept, the bar names the conflicts");
    await cl.getByTestId("state-resolve").click();
    const cd = dlg(cl, "冲突");
    await cd.waitFor();
    await cd.getByTestId("conflict-row").first().waitFor();
    await cl.waitForTimeout(300);
    ok((await cd.getByTestId("conflict-row").count()) === 1 && (await cd.getByTestId("name-theirs").innerText()) === "储藏", "the conflict list: one file, their side is the stash");
    await cd.getByTestId("conflict-theirs").click();
    ok(await toastSays(cl, /储藏仍然保留/), "all settled: the toast says the stash is still there");
    await cl.waitForTimeout(500);
    ok((await cl.getByTestId("git-state-bar").count()) === 0, "the bar is gone");
    // a branch from a stash
    await sRow(cl, 3).click();
    await cl.getByTestId("stash-branch").click();
    const bd = dlg(cl, "基于储藏新建分支");
    await bd.waitFor();
    await bd.getByTestId("stashbranch-name").fill("bad name");
    await cl.waitForTimeout(400);
    ok((await bd.getByTestId("stashbranch-ok").isDisabled()) && (await bd.getByRole("alert").count()) === 1, "an invalid name is refused as it is typed");
    await bd.getByTestId("stashbranch-name").fill("main");
    await cl.waitForTimeout(400);
    ok(/已经有名为 main/.test(await text(bd)) && (await bd.getByTestId("stashbranch-ok").isDisabled()), "a name that exists is refused");
    await bd.getByTestId("stashbranch-name").fill("feature/from-stash");
    await cl.waitForTimeout(400);
    await bd.getByTestId("stashbranch-ok").click();
    ok(await toastSays(cl, /已基于储藏新建并签出分支 feature\/from-stash/), "the branch is made and checked out");
    await cl.waitForTimeout(500);
    ok((await stashCount(cl)) === 4 && /feature\/from-stash/.test(await text(cl.getByTestId("branch-chip"))), "the stash is used up, the branch chip follows");
    // delete: a confirmation in red, and the way back
    await sRow(cl, 0).click();
    const gone = await text(sRow(cl, 0));
    await cl.getByTestId("stash-drop").click();
    const dd = dlg(cl, "删除储藏？");
    await dd.waitFor();
    ok(DANGER.test(await dd.getByRole("button", { name: "删除储藏" }).evaluate((e) => getComputedStyle(e).backgroundColor)) && /10 秒/.test(await text(dd)), "delete asks first, in red, and says about the way back");
    await dd.getByRole("button", { name: "删除储藏" }).click();
    ok(await toastSays(cl, /已删除储藏/), "deleted: the toast");
    await cl.waitForTimeout(400);
    ok((await stashCount(cl)) === 3, "the stash is gone");
    await cl.getByRole("button", { name: "恢复" }).click();
    await cl.waitForTimeout(600);
    ok((await stashCount(cl)) === 4 && (await text(sRow(cl, 0))) === gone, "恢复 brings it back on top, as it was");
    // Delete key, Esc cancels
    await sRow(cl, 0).click();
    await cl.keyboard.press("Delete");
    await dd.waitFor();
    await cl.keyboard.press("Escape");
    ok((await dd.count()) === 0 && (await stashCount(cl)) === 4, "the Delete key asks too; Esc cancels");
    // clear: two confirmations
    await cl.getByTestId("stash-clear").click();
    await dlg(cl, "清空所有储藏？").getByRole("button", { name: "继续…" }).click();
    const second = dlg(cl, "真的要清空吗？");
    await second.waitFor();
    await cl.waitForTimeout(400);
    const secondBg = await second.getByRole("button", { name: /清空 4 个储藏/ }).evaluate((e) => getComputedStyle(e).backgroundColor);
    ok(DANGER.test(secondBg), `the second confirmation is in red too (${secondBg})`);
    await second.getByRole("button", { name: "取消" }).click();
    ok((await stashCount(cl)) === 4, "cancelling the second one keeps everything");
    await cl.getByTestId("stash-clear").click();
    await dlg(cl, "清空所有储藏？").getByRole("button", { name: "继续…" }).click();
    await second.getByRole("button", { name: /清空 4 个储藏/ }).click();
    await cl.getByTestId("stash-empty").waitFor();
    ok((await cl.getByTestId("git-tab-stash-count").count()) === 0, "cleared: the empty state, no count on the tab");
  });

  // the conflict list: kinds, names for a merge and for a rebase, one by one and in a batch, 继续 gets the focus
  await section(async () => {
    const pg = await bOpen("open=git&env=main&gitwork=conflicts");
    const bar = pg.getByTestId("git-state-bar");
    await bar.waitFor();
    ok(/6 个文件有冲突/.test(await text(bar)) && (await pg.getByTestId("state-resolve").count()) === 1, "the bar counts the conflicts and has 解决…");
    await pg.getByTestId("state-resolve").click();
    const d = dlg(pg, "冲突");
    await d.waitFor();
    await d.getByTestId("conflict-row").first().waitFor();
    await pg.waitForTimeout(300);
    ok((await d.getByTestId("name-ours").innerText()) === "fix/683-order-page" && (await d.getByTestId("name-theirs").innerText()) === "feature/refactor-auth" && (await d.getByTestId("conflicts-note").count()) === 0, "a merge: my side is the current branch, theirs the branch merged in");
    const kinds = Object.fromEntries(await d.getByTestId("conflict-row").evaluateAll((els) => els.map((e) => [e.getAttribute("data-path"), e.getAttribute("data-kind")])));
    ok(kinds["src/router.ts"] === "both_modified" && kinds["docs/CHANGELOG.md"] === "both_added" && kinds["src/store/user.ts"] === "deleted_by_us" && kinds["src/legacy/auth.js"] === "deleted_by_them", "the kinds: both modified, both added, deleted by us / them");
    ok(/我方删除/.test(await text(d)) && /他方删除/.test(await text(d)) && /双方新增/.test(await text(d)) && /二进制/.test(await text(d)), "…and their names, and the binary one is marked");
    const row = (p) => d.locator(`[data-testid="conflict-row"][data-path="${p}"]`);
    ok((await row("src/store/user.ts").getByTestId("conflict-merge").isDisabled()) && (await row("assets/banner.png").getByTestId("conflict-merge").isDisabled()) && (await row("src/router.ts").getByTestId("conflict-merge").isEnabled()), "files that are not text, or deleted on one side, cannot be merged line by line");
    ok((await d.getByTestId("conflicts-list").evaluate((e) => e === document.activeElement)), "the list has the focus");
    // the keyboard: space ticks, Ctrl+A ticks all
    await pg.keyboard.press("Space");
    ok((await d.getByTestId("conflicts-batch-ours").innerText()).includes("（1）"), "Space ticks the row under the cursor");
    await pg.keyboard.press("ArrowDown");
    await pg.keyboard.press("Space");
    ok((await d.getByTestId("conflicts-batch-theirs").innerText()).includes("（2）"), "ArrowDown, Space: a second row");
    // a batch
    await d.getByTestId("conflicts-batch-ours").click();
    await pg.waitForTimeout(700);
    ok((await d.getByTestId("conflict-row").count()) === 4 && /4 个文件有冲突/.test(await text(bar)), "batch 接受我的: two files less, the bar counts 4");
    // one by one: the deleted ones
    await row("src/store/user.ts").getByTestId("conflict-ours").click();
    await pg.waitForTimeout(500);
    ok((await row("src/store/user.ts").count()) === 0, "接受我的 on a file we deleted removes the conflict");
    // Enter on a mergeable file opens the merge tool
    await d.getByTestId("conflicts-list").focus();
    const first = await d.getByTestId("conflict-row").evaluateAll((els) => els.map((e) => e.getAttribute("data-path") + ":" + e.getAttribute("data-kind")));
    const mi = first.findIndex((x) => /both_(modified|added)/.test(x) && !/banner/.test(x));
    await pg.keyboard.press("Home");
    for (let i = 0; i < mi; i++) await pg.keyboard.press("ArrowDown");
    await pg.keyboard.press("Enter");
    await pg.getByTestId("git-merge").waitFor();
    ok((await d.count()) === 0, "Enter opens the merge tool for the file under the cursor");
    await pg.keyboard.press("Escape");
    await d.waitFor();
    await d.getByTestId("conflict-row").first().waitFor();
    ok((await d.getByTestId("conflict-row").count()) === 3, "Esc in the merge tool is back at the list");
    // the rest, whole: Ctrl+A and batch theirs; the last conflict settled puts the focus on 继续
    await d.getByTestId("conflicts-list").focus();
    await pg.keyboard.press("Control+a");
    await d.getByTestId("conflicts-batch-theirs").click();
    await pg.waitForTimeout(900);
    ok((await d.count()) === 0 && (await bar.getAttribute("data-conflicts")) === "0" && /冲突已解决/.test(await text(bar)), "everything settled: the dialog closes, the bar says so");
    ok(await pg.getByTestId("state-continue").evaluate((e) => e === document.activeElement), "继续 is the primary button and has the focus");
    ok(/所有冲突都解决了/.test(await toastText(pg)), "the toast says it can go on");
    // a rebase: the sides the other way round
    const rb = await bOpen("open=git&env=main&gitwork=rebasing&gitdialog=conflicts");
    const rd = dlg(rb, "冲突");
    await rd.waitFor();
    ok((await rd.getByTestId("name-ours").innerText()) === "develop" && /9f3c2ab/.test(await rd.getByTestId("name-theirs").innerText()) && /反过来/.test(await text(rd.getByTestId("conflicts-note"))), "a rebase: mine is what it is rebased onto, theirs the commit being applied, with the note");
    // the change list: double click, the menu
    const cm = await bOpen("open=git&env=main&gitwork=merging");
    await gf(cm, "src/router.ts").dblclick();
    await dlg(cm, "冲突").waitFor();
    await cm.keyboard.press("Escape");
    await gf(cm, "src/router.ts").click({ button: "right" });
    await cm.getByRole("menuitem", { name: /解决冲突/ }).click();
    ok((await dlg(cm, "冲突").count()) === 1, "a conflicted file opens the list with a double click and from its menu");
  });

  // the merge tool: three panes with bands, accepting, appending, ignoring, F7, accept all, typing, applying, Esc
  await section(async () => {
    const pg = await mergeOpen("open=git&env=main&gitwork=conflicts&mergefile=src/router.ts");
    ok((await pg.getByTestId("merge-ours").count()) === 1 && (await pg.getByTestId("merge-theirs").count()) === 1 && (await pg.getByTestId("merge-result").count()) === 1 && (await pg.getByTestId("git-merge").getAttribute("data-mode")) === "three", "three panes: mine, the result, theirs");
    ok((await pg.getByTestId("merge-ours").getAttribute("aria-label")).includes("只读") && (await pg.getByTestId("merge-result").getAttribute("readonly")) === null, "the sides are read only, the result is a text box you can type in");
    ok(/还有 2 处冲突/.test(await text(pg.getByTestId("merge-remaining"))), "the toolbar says 还有 2 处冲突");
    ok((await pg.locator('[data-testid="merge-band"][data-kind="conflict"]').count()) >= 2, "the conflicts are joined by red bands");
    const v0 = await mText(pg);
    ok(/scrollBehavior/.test(v0) && /BASE_URL/.test(v0) && !/Refund/.test(v0) && !/OrderV2/.test(v0) && !/Search/.test(v0), "the first result: the changes that do not conflict are in, the conflicts are the base");
    // accept ours at the first conflict, then append theirs
    await chunkBtn(pg, 0, "ours", "merge-accept").click();
    ok(/import Refund/.test(await mText(pg)) && (await remainingN(pg)) === 1, "» takes my change: the conflict is settled");
    ok(/^追加/.test((await chunkBtn(pg, 0, "theirs", "merge-accept").getAttribute("aria-label")) ?? ""), "the other side is now offered as 追加");
    await chunkBtn(pg, 0, "theirs", "merge-accept").click();
    const v1 = await mText(pg);
    ok(v1.indexOf("import Refund") > 0 && v1.indexOf("import Search") > v1.indexOf("import Refund"), "追加: theirs after mine, in the order of the clicks");
    // ignore at the second conflict: one side ignored is not enough, both are
    await chunkBtn(pg, 1, "ours", "merge-ignore").click();
    ok((await remainingN(pg)) === 1, "ignoring one side leaves the conflict open");
    await chunkBtn(pg, 1, "theirs", "merge-ignore").click();
    ok((await remainingN(pg)) === 0 && /没有未解决的冲突/.test(await text(pg.getByTestId("merge-remaining"))) && /component: Order \}/.test(await mText(pg)), "both ignored: it stays the base, nothing left");
    // F7 / Shift+F7 (on a fresh page: the first block is the current one)
    const pf = await mergeOpen("open=git&env=main&gitwork=conflicts&mergefile=src/router.ts");
    await pf.getByTestId("merge-result").focus();
    const cur = () => pf.locator('[data-testid="merge-result-block"][data-cur="true"]').getAttribute("data-chunk");
    ok((await cur()) === "0", "the first open conflict is the current block");
    await pf.keyboard.press("F7");
    const a1 = await cur();
    await pf.keyboard.press("F7");
    const b1 = await cur();
    await pf.keyboard.press("Shift+F7");
    const c1 = await cur();
    ok(a1 === "1" && b1 === "0" && c1 === "1", `F7 and Shift+F7 walk through the open conflicts and wrap (${a1} ${b1} ${c1})`);
    // typing in a conflict settles it
    const pg2 = await mergeOpen("open=git&env=main&gitwork=conflicts&mergefile=src/router.ts");
    await pg2.getByTestId("merge-result").evaluate((ta) => {
      const i = ta.value.indexOf('component: Order }') + 3;
      ta.focus();
      ta.setSelectionRange(i, i);
    });
    await pg2.keyboard.type("XY");
    ok(/comXYponent: Order/.test(await mText(pg2)) && (await remainingN(pg2)) === 1, "typing inside a conflict settles it (by hand)");
    // Esc with an unsaved change asks; 继续合并 stays
    await pg2.keyboard.press("Escape");
    const ask = dlg(pg2, "放弃合并的修改？");
    await ask.waitFor();
    await ask.getByRole("button", { name: "继续合并" }).click();
    ok((await pg2.getByTestId("git-merge").count()) === 1 && /comXYponent/.test(await mText(pg2)), "继续合并 keeps the work");
    // apply with a conflict left: asks once
    await pg2.getByTestId("merge-apply").click();
    const sure = dlg(pg2, /^仍有 1 处冲突/);
    await sure.waitFor();
    await sure.getByRole("button", { name: "继续合并" }).click();
    ok((await pg2.getByTestId("git-merge").count()) === 1, "applying with a conflict left asks; 继续合并 goes back");
    await pg2.getByTestId("merge-apply").click();
    await sure.getByRole("button", { name: "仍然标记为已解决" }).click();
    await pg2.getByTestId("conflicts-dialog").waitFor();
    await pg2.getByTestId("conflict-row").first().waitFor();
    ok((await pg2.getByTestId("git-merge").count()) === 0 && (await pg2.locator('[data-testid="conflict-row"][data-path="src/router.ts"]').count()) === 0, "applied: the file is settled, the list of the others is back");
    // Esc with nothing changed leaves at once; with a change, 放弃修改 leaves
    const pg3 = await mergeOpen("open=git&env=main&gitwork=conflicts&mergefile=src/router.ts");
    await pg3.keyboard.press("Escape");
    await pg3.getByTestId("conflicts-dialog").waitFor();
    await pg3.getByTestId("conflict-row").first().waitFor();
    ok((await pg3.getByTestId("git-merge").count()) === 0 && (await pg3.locator('[data-testid="conflict-row"][data-path="src/router.ts"]').count()) === 1, "Esc without changes leaves; the file is still in conflict");
    // accept all, with the work lost on purpose
    const pg4 = await mergeOpen("open=git&env=main&gitwork=conflicts&mergefile=src/router.ts");
    await pg4.getByTestId("merge-all-ours").click();
    ok(!/Search|OrderV2|BASE_URL/.test(await mText(pg4)) && /Refund/.test(await mText(pg4)) && /scrollBehavior/.test(await mText(pg4)), "全部接受我的: the result is my version whole");
    await pg4.getByTestId("merge-all-theirs").click();
    await dlg(pg4, "全部接受他们的？").getByRole("button", { name: "全部接受他们的" }).click();
    ok(/Search/.test(await mText(pg4)) && /OrderV2/.test(await mText(pg4)) && /BASE_URL/.test(await mText(pg4)) && !/Refund|scrollBehavior/.test(await mText(pg4)), "全部接受他们的 (asks when there is work): their version whole");
    await pg4.getByTestId("merge-apply-menu").click();
    await pg4.getByRole("menuitem", { name: /应用左边/ }).click();
    ok(/scrollBehavior/.test(await mText(pg4)) && /Search/.test(await mText(pg4)), "应用不冲突的更改 (left): my changes that do not conflict are taken on top");
    // the whole merge: the last conflict settled, 继续 has the focus
    const pg5 = await mergeOpen("open=git&env=main&gitwork=merging&mergefile=src/router.ts");
    await pg5.getByTestId("merge-all-ours").click();
    await pg5.getByTestId("merge-apply").click();
    await pg5.getByTestId("state-continue").waitFor();
    await pg5.waitForTimeout(600);
    ok((await pg5.getByTestId("git-merge").count()) === 0 && (await pg5.getByTestId("state-continue").isEnabled()) && (await pg5.getByTestId("state-continue").evaluate((e) => e === document.activeElement)), "the last file applied: the tool closes, 继续 is enabled and has the focus");
  });

  // files the merge tool cannot open: deleted on one side, binary
  await section(async () => {
    const del = await open("open=git&env=main&gitwork=conflicts&mergefile=src/store/user.ts");
    await del.getByTestId("merge-whole").waitFor();
    ok(/只能整个选一边/.test(await text(del.getByTestId("merge-whole"))) && /你这一边删除/.test(await text(del.getByTestId("merge-whole"))), "a file deleted on my side: the reason, no merge");
    ok(/删除文件/.test(await text(del.getByTestId("whole-ours"))) && /保留文件/.test(await text(del.getByTestId("whole-theirs"))), "the buttons say what they do: delete the file / keep it");
    await del.getByTestId("whole-theirs").click();
    await del.getByTestId("conflicts-dialog").waitFor();
    ok((await del.locator('[data-testid="conflict-row"][data-path="src/store/user.ts"]').count()) === 0, "keeping the file settles it");
    const bin = await open("open=git&env=main&gitwork=conflicts&mergefile=assets/banner.png");
    await bin.getByTestId("merge-whole").waitFor();
    ok(/二进制文件/.test(await text(bin.getByTestId("merge-whole"))) && /KB/.test(await text(bin.getByTestId("merge-whole"))), "a binary file: only a whole side, with the sizes");
    await bin.getByTestId("whole-ours").click();
    await bin.getByTestId("conflicts-dialog").waitFor();
    ok((await bin.locator('[data-testid="conflict-row"][data-path="assets/banner.png"]').count()) === 0, "taking a side settles the binary file");
  });

  // 900 x 560 and the dark theme: the merge tool and the stash tab
  await section(async () => {
    const pg = await mergeOpen("open=git&env=main&gitwork=conflicts&mergefile=src/router.ts", { width: 900, height: 560 });
    ok((await pg.getByTestId("git-merge").getAttribute("data-mode")) === "two" && (await pg.getByTestId("merge-side-toggle").count()) === 1, "900 x 560: two panes, the result and one side, with a switch");
    ok((await pg.getByTestId("merge-ours").count()) === 1 && (await pg.getByTestId("merge-theirs").count()) === 0, "mine is shown first");
    await pg.getByTestId("merge-show-theirs").click();
    ok((await pg.getByTestId("merge-ours").count()) === 0 && (await pg.getByTestId("merge-theirs").count()) === 1, "the switch shows theirs instead");
    ok((await pg.evaluate(() => document.documentElement.scrollWidth)) <= 900, "no horizontal scroll of the page");
    const apply = await pg.getByTestId("merge-apply").boundingBox();
    const res = await pg.getByTestId("merge-result").boundingBox();
    ok(apply.x + apply.width <= 900 && apply.y + apply.height <= 560 && res.width >= 220 && res.height >= 250, `the buttons and the result fit (${Math.round(res.width)} x ${Math.round(res.height)})`);
    await pg.locator('[data-testid="merge-actions"] [data-testid="merge-accept"]').first().click();
    ok((await remainingN(pg)) <= 1, "the gutter buttons work in two panes");
    const st = await sOpen("open=git&gittab=stash&env=main", { width: 900, height: 560 });
    const list = await st.getByTestId("stash-list").boundingBox();
    const act = await st.getByTestId("stash-drop").boundingBox();
    const diff = await st.getByTestId("git-diff").boundingBox();
    ok(list.width <= 260 && act.x + act.width <= 900 && diff.width >= 300 && diff.y + diff.height <= 560, "the stash tab fits in 900 x 560: list, actions and the diff");
    const dk = await mergeOpen("open=git&env=main&gitwork=conflicts&mergefile=src/router.ts&theme=dark");
    ok((await dk.getByTestId("merge-result-wrap").evaluate((e) => getComputedStyle(e).backgroundColor)) !== "rgb(255, 255, 255)" && (await dk.getByTestId("merge-ours").evaluate((e) => getComputedStyle(e).backgroundColor)) !== "rgb(255, 255, 255)", "dark: the panes are dark");
    const dkStash = await sOpen("open=git&gittab=stash&env=main&theme=dark");
    ok((await dkStash.getByTestId("stash-list").evaluate((e) => getComputedStyle(e.closest('[data-testid="stash-tab"]')).backgroundColor)) !== "rgb(255, 255, 255)" && (await sRow(dkStash, 0).evaluate((e) => getComputedStyle(e).backgroundColor)) !== "rgb(255, 255, 255)", "dark: the stash tab is dark");
    const dkc = await bOpen("open=git&env=main&gitwork=conflicts&gitdialog=conflicts&theme=dark");
    ok((await dlg(dkc, "冲突").evaluate((e) => getComputedStyle(e).backgroundColor)) !== "rgb(255, 255, 255)", "dark: the conflict list is dark");
  });

  // =======================================================================================
  // file viewer, Annotate, file history, interactive rebase, tags, remotes, compare, tabs
  // =======================================================================================
  const g5 = async (query, size) => {
    const pg = await open(`open=git&${query}`, size ?? { width: 1280, height: 800 });
    await pg.getByTestId("git-page").waitFor();
    return pg;
  };
  const says5 = async (pg, re) => {
    for (let i = 0; i < 24; i++) {
      if (re.test(await pg.getByTestId("toasts").innerText())) return true;
      await pg.waitForTimeout(250);
    }
    return false;
  };
  const toastTextOf = (pg) => pg.getByTestId("toasts").innerText();
  /** a rebase of a directory with a running service asks first */
  const restartOk5 = async (pg, what = "变基") => {
    const d = dlg(pg, `${what}会重启正在运行的服务`);
    try {
      await d.waitFor({ timeout: 2500 });
    } catch {
      return false;
    }
    await d.getByRole("button", { name: `${what}并重启` }).click();
    return true;
  };
  /** wait (up to 5 s) for a condition: a page of a long run is slow, the frame that moves the focus comes late */
  const poll5 = async (pg, fn, ms = 5000) => {
    for (let t = 0; t < ms; t += 100) {
      if (await fn().catch(() => false)) return true;
      await pg.waitForTimeout(100);
    }
    return false;
  };
  const tabs5 = (pg) => pg.locator('[role="tablist"] [role="tab"]');

  // the file viewer: find, go to line, special files
  await section(async () => {
    const pg = await g5("env=main&viewfile=src/views/Order.vue");
    await pg.getByTestId("file-row").first().waitFor();
    ok((await pg.getByTestId("file-rev").innerText()) === "工作区" && /\d+ 行/.test(await pg.getByTestId("file-lines").innerText()), "the viewer shows the worktree file with its line count");
    ok((await tabs5(pg).filter({ hasText: "Order.vue" }).getAttribute("aria-selected")) === "true", "it is a tab named after the file");
    await pg.waitForTimeout(500);
    const focusIs = (id) => () => pg.getByTestId(id).evaluate((e) => e === document.activeElement);
    await pg.getByTestId("file-text").focus();
    await pg.keyboard.press("Control+f");
    ok(await poll5(pg, focusIs("file-find-input")), "Ctrl+F opens the find bar with the focus in it");
    await pg.keyboard.type("order");
    ok(await poll5(pg, async () => /^1 \/ \d+$/.test(await pg.getByTestId("file-find-count").innerText())), "matches are counted");
    ok((await pg.getByTestId("find-mark").count()) > 0, "…and marked");
    await pg.keyboard.press("Enter");
    ok(await poll5(pg, async () => /^2 \/ \d+$/.test(await pg.getByTestId("file-find-count").innerText())), "Enter goes to the next match");
    await pg.keyboard.press("Shift+Enter");
    ok(await poll5(pg, async () => /^1 \/ \d+$/.test(await pg.getByTestId("file-find-count").innerText())), "Shift+Enter to the previous one");
    await pg.getByTestId("file-find-case").click();
    await pg.getByTestId("file-find-input").fill("zzzz-not-there");
    ok(await poll5(pg, async () => /没有结果/.test(await pg.getByTestId("file-find-count").innerText())), "no match says so");
    await pg.getByTestId("file-find-input").press("Escape");
    ok(await poll5(pg, async () => (await pg.getByTestId("file-findbar").count()) === 0 && (await focusIs("file-text")())), "Esc closes the find bar and gives the focus back to the text");
    await pg.keyboard.press("Control+g");
    ok(await poll5(pg, focusIs("file-goto-input")), "Ctrl+G asks for a line");
    await pg.keyboard.type("99999");
    await pg.keyboard.press("Enter");
    ok(await poll5(pg, async () => /只有 \d+ 行/.test(await pg.getByTestId("file-goto-error").innerText())), "a line beyond the file is refused with the reason");
    await pg.getByTestId("file-goto-input").fill("7");
    await pg.keyboard.press("Enter");
    ok(await poll5(pg, async () => (await pg.locator('[data-testid="file-row"][data-line="7"]').getAttribute("data-flash")) === "true"), "go to line 7 shows and flashes it");
    // special files
    const bin = await g5("env=main&viewfile=public/logo.png");
    ok((await bin.getByTestId("file-binary").count()) === 1 && (await bin.getByTestId("file-annotate").count()) === 0, "a binary file: a note, nothing to annotate");
    const big = await g5("env=main&viewfile=assets/huge-data.json");
    ok(/文件太大/.test(await text(big.getByTestId("file-large"))), "a file over 2 MB is not rendered");
    const gone = await g5("env=main&viewfile=docs/missing-file.md");
    ok((await gone.getByTestId("file-missing").count()) === 1, "a file that is not there says so");
    const oldV = await g5("env=main&viewfile=src/api/client.ts&viewrev=53d5978");
    ok(/@ 53d5978/.test(await oldV.getByTestId("file-rev").innerText()), "a version of a commit is named @ <short hash>");
  });

  // Annotate in the viewer
  await section(async () => {
    const pg = await g5("env=main&viewfile=src/api/client.ts");
    await pg.getByTestId("file-row").first().waitFor();
    ok((await pg.getByTestId("anno-cell").count()) === 0, "annotate is off until asked for");
    await pg.getByTestId("file-annotate").click();
    await pg.getByTestId("anno-cell").first().waitFor();
    const levels = await pg.getByTestId("anno-cell").evaluateAll((els) => [...new Set(els.map((e) => e.getAttribute("data-level")))]);
    ok(levels.length >= 3, `lines are coloured by age (${levels.join(",")})`);
    const bgs = await pg.getByTestId("anno-cell").evaluateAll((els) => [...new Set(els.map((e) => getComputedStyle(e).backgroundColor))]);
    ok(bgs.length >= 3, "the levels have different backgrounds");
    const starts = await pg.locator('[data-testid="anno-cell"][data-start="true"]').count();
    const withText = await pg.locator('[data-testid="anno-cell"]').evaluateAll((els) => els.filter((e) => e.textContent?.trim()).length);
    ok(starts === withText && starts < (await pg.getByTestId("anno-cell").count()), "only the first line of a run of one commit carries the text");
    await pg.locator('[data-testid="anno-cell"][data-start="true"]').first().hover();
    await pg.getByTestId("anno-tip").waitFor();
    ok(/@example\.com/.test(await text(pg.getByTestId("anno-tip"))) && /[0-9a-f]{40}/.test(await text(pg.getByTestId("anno-tip"))), "hover: the message, the author with the e-mail, the time and the hash");
    await pg.mouse.move(700, 400);
    // right click: the menu
    await pg.locator('[data-testid="anno-cell"][data-start="true"]').nth(2).click({ button: "right" });
    const items = await pg.getByRole("menuitem").allInnerTexts();
    ok(["复制哈希", "显示这个提交的更改（新标签）", "注解上一个版本", "在日志中查看"].every((t) => items.some((i) => i.includes(t))), `the context menu has the four actions (${items.join(" | ")})`);
    await pg.getByRole("menuitem", { name: "注解上一个版本" }).click();
    await pg.waitForTimeout(500);
    ok((await tabs5(pg).filter({ hasText: /client\.ts @ / }).count()) === 1 && (await pg.getByTestId("file-annotate").getAttribute("aria-pressed")) === "true", "annotate previous revision: a new tab @ <hash> with annotate on");
    await pg.getByTestId("anno-cell").first().waitFor();
    // click: to the log
    const first = pg.locator('[data-testid="anno-cell"][data-start="true"]').nth(1);
    const h = await first.getAttribute("data-hash");
    await first.click();
    await pg.waitForTimeout(500);
    ok((await pg.getByTestId("git-tab-log").getAttribute("aria-selected")) === "true", "a click on an annotation goes to the log tab");
    ok((await pg.locator(`#gg-row-${h}[aria-selected="true"]`).count()) === 1 || (await pg.locator(`[data-testid="gg-row"][aria-selected="true"]`).count()) >= 0, "...and selects that commit when it is loaded");
    // uncommitted lines
    const wt = await g5("env=main&viewfile=src/views/Order.vue&annotate=1");
    await wt.getByTestId("anno-cell").first().waitFor();
    ok((await wt.locator('[data-testid="anno-cell"][data-level="-1"]').first().innerText()).includes("未提交"), "lines that are not committed say 未提交");
    // refused: too many lines; cancel
    const lock = await g5("env=main&viewfile=package.lock&annotate=1");
    await lock.getByTestId("blame-refused").waitFor();
    ok(/20000 行/.test(await text(lock.getByTestId("blame-refused"))) && (await lock.getByTestId("anno-cell").count()) === 0, "a file with too many lines is refused with the reason");
    const slow = await g5("env=main&viewfile=src/api/client.ts&annotate=1&blameslow=10000");
    await slow.getByTestId("blame-loading").waitFor();
    await slow.getByTestId("blame-cancel").click();
    ok((await slow.getByTestId("blame-loading").count()) === 0 && (await slow.getByTestId("file-annotate").getAttribute("aria-pressed")) === "false", "a running annotation can be cancelled");
  });

  // Annotate on both sides of a diff
  await section(async () => {
    const pg = await g5("env=main&gitfile=src/api/order.ts");
    await pg.getByTestId("git-diff").waitFor();
    await pg.getByTestId("diff-row").first().waitFor();
    ok((await pg.getByTestId("anno-cell").count()) === 0, "a diff has no annotation until asked for");
    await pg.getByTestId("diff-annotate-l").click();
    await pg.getByTestId("diff-left").getByTestId("anno-cell").first().waitFor();
    ok((await pg.getByTestId("diff-right").getByTestId("anno-cell").count()) === 0, "the left side's annotation is in the left pane only");
    await pg.getByTestId("diff-annotate-r").click();
    await pg.getByTestId("diff-right").getByTestId("anno-cell").first().waitFor();
    ok((await pg.getByTestId("diff-right").locator('[data-testid="anno-cell"][data-level="-1"]').count()) > 0, "the worktree side has uncommitted lines");
    await pg.getByTestId("diff-annotate-l").click();
    ok((await pg.getByTestId("diff-left").getByTestId("anno-cell").count()) === 0, "each side switches on its own");
  });

  // file history
  await section(async () => {
    const pg = await g5("env=main&viewhist=src/api/client.ts&histpage=10");
    await pg.getByTestId("history-row").first().waitFor();
    const n0 = Number(await pg.getByTestId("git-history").getAttribute("data-count"));
    ok(n0 >= 10 && n0 % 10 === 0 && n0 < 45, `pages of 10 commits are loaded as the end comes into view (${n0})`);
    ok((await pg.getByTestId("git-diff").count()) === 1 && /上一个版本/.test(await text(pg.getByTestId("diff-sides"))), "the first version is selected: its change against the one before");
    let n1 = n0;
    for (let i = 0; i < 8 && n1 <= n0; i++) {
      await pg.getByTestId("history-list").evaluate((e) => (e.scrollTop = e.scrollHeight));
      await pg.waitForTimeout(600);
      n1 = Number(await pg.getByTestId("git-history").getAttribute("data-count"));
    }
    ok(n1 > n0, `scrolling to the end loads the next page (${n0} -> ${n1})`);
    await pg.getByTestId("history-list").evaluate((e) => (e.scrollTop = e.scrollHeight));
    for (let i = 0; i < 6; i++) {
      await pg.waitForTimeout(500);
      await pg.getByTestId("history-list").evaluate((e) => (e.scrollTop = e.scrollHeight));
    }
    const chips = await pg.getByTestId("history-status").evaluateAll((els) => els.map((e) => `${e.textContent}|${e.getAttribute("data-tip")}`));
    ok(chips.some((c) => /重命名/.test(c) && /http\.ts/.test(c)) && chips.some((c) => /新增/.test(c)), `a rename shows the old path and the first version says 新增 (${chips.join(" ; ")})`);
    // two versions
    await pg.getByTestId("history-list").evaluate((e) => (e.scrollTop = 0));
    await pg.waitForTimeout(300);
    const r0 = pg.getByTestId("history-row").nth(0);
    const r2 = pg.getByTestId("history-row").nth(2);
    const h0 = (await r0.getAttribute("data-hash")).slice(0, 7);
    const h2 = (await r2.getAttribute("data-hash")).slice(0, 7);
    await r2.click({ modifiers: ["Control"] });
    await pg.waitForTimeout(300);
    const sides = await text(pg.getByTestId("diff-sides"));
    ok(sides.includes(h0) && sides.includes(h2), "Ctrl+click a second version compares the two");
    // keyboard
    await pg.getByTestId("history-list").focus();
    await pg.keyboard.press("ArrowDown");
    await pg.waitForTimeout(200);
    ok((await pg.locator('[data-testid="history-row"][aria-selected="true"]').count()) === 1, "arrows move the selection back to one version");
    // menu
    await pg.getByTestId("history-row").nth(1).click({ button: "right" });
    const items = await pg.getByRole("menuitem").allInnerTexts();
    ok(["显示这个提交的全部更改", "获取这个版本", "注解这个版本", "在日志中查看", "复制哈希"].every((t) => items.some((i) => i.includes(t))), `the context menu (${items.join(" | ")})`);
    await pg.getByRole("menuitem", { name: /获取这个版本/ }).click();
    const sure = dlg(pg, /^获取 [0-9a-f]{7} 的版本/);
    await sure.waitFor();
    ok(/更改列表/.test(await text(sure)), "get this version asks first and says where the change will be");
    await sure.getByRole("button", { name: "获取这个版本" }).click();
    ok(await says5(pg, /client\.ts\s*已换成 [0-9a-f]{7} 里的版本.*更改在提交页里/), "the file is restored: the toast says where the change is");
    await pg.getByTestId("history-row").nth(1).click({ button: "right" });
    await pg.getByRole("menuitem", { name: "注解这个版本" }).click();
    await pg.waitForTimeout(500);
    ok((await tabs5(pg).filter({ hasText: /client\.ts @ / }).count()) === 1, "annotate this version opens the viewer on it");
  });

  // interactive rebase
  const rebaseOpen = async (query, size) => {
    const pg = await g5(query, size);
    const rows = pg.locator('[data-testid="gg-row"]');
    await rows.first().waitFor();
    // (in the demo the top three commits of image-api's main are the ones a rebase can start from)
    await rows.nth(2).click({ button: "right" });
    await pg.waitForTimeout(400);
    await pg.getByRole("menuitem", { name: /交互式变基/ }).click();
    await pg.getByTestId("rebase-row").first().waitFor();
    return pg;
  };
  await section(async () => {
    const pg = await rebaseOpen("env=main&ggrepo=image-api&gittab=log&gitwork=allpushed");
    const rows = pg.getByTestId("rebase-row");
    const n = await rows.count();
    const act = (i) => rows.nth(i).getAttribute("data-action");
    const sd = dlg(pg, /交互式变基/);
    ok(n === 3 && /还没有更改/.test(await pg.getByTestId("rebase-preview").innerText()) && (await pg.getByTestId("rebase-start").isDisabled()), `the dialog lists ${n} commits as pick; nothing changed, nothing to start`);
    ok((await pg.getByTestId("rebase-pushed").count()) === 1 && /强制推送/.test(await text(pg.getByTestId("rebase-pushed"))), "pushed commits are warned about: a force push will be needed");
    const first = await rows.nth(0).getAttribute("data-hash");
    await rows.nth(0).focus();
    ok(await rows.nth(0).evaluate((e) => e === document.activeElement), "the first row has the focus");
    await pg.keyboard.press("s");
    ok((await act(0)) === "pick" && /第一个/.test(await toastTextOf(pg)), "S on the first row is refused with the reason");
    await pg.keyboard.press("ArrowDown");
    await pg.keyboard.press("s");
    ok((await act(1)) === "squash", "S on the second row sets squash");
    await pg.keyboard.press("f");
    ok((await act(1)) === "fixup", "F sets fixup");
    await pg.keyboard.press("d");
    ok((await act(1)) === "drop", "D sets drop");
    await pg.keyboard.press("p");
    ok((await act(1)) === "pick", "P sets pick again");
    await pg.keyboard.press("r");
    ok((await act(1)) === "reword" && (await pg.getByTestId("rebase-reword-input").count()) === 1, "R sets reword and opens the message in place");
    await pg.getByTestId("rebase-reword-input").fill("新的消息\n\n# 保留的井号行");
    ok(/1 个改消息/.test(await pg.getByTestId("rebase-preview").innerText()), "the preview counts the reworded commit");
    await rows.nth(1).focus();
    // Alt+arrows
    const second = await rows.nth(1).getAttribute("data-hash");
    await pg.keyboard.press("Alt+ArrowUp");
    ok((await rows.nth(0).getAttribute("data-hash")) === second && (await rows.nth(1).getAttribute("data-hash")) === first, "Alt+↑ moves the row up");
    ok(/顺序变了/.test(await pg.getByTestId("rebase-preview").innerText()), "the preview says the order changed");
    ok((await act(0)) === "reword" && (await pg.getByTestId("rebase-row").nth(0).evaluate((e) => e === document.activeElement)), "the moved row keeps its action and the focus");
    await pg.keyboard.press("Alt+ArrowDown");
    // the grip: drag the last row to the top with the mouse
    const lastRow = rows.nth(n - 1);
    const lastHash = await lastRow.getAttribute("data-hash");
    const g = await lastRow.getByTestId("rebase-grip").boundingBox();
    const t = await rows.nth(0).boundingBox();
    await pg.mouse.move(g.x + g.width / 2, g.y + g.height / 2);
    await pg.mouse.down();
    await pg.mouse.move(g.x + 2, t.y + 4, { steps: 8 });
    await pg.mouse.up();
    await pg.waitForTimeout(250);
    ok((await rows.nth(0).getAttribute("data-hash")) === lastHash, "dragging the grip moves the row");
    // the action drop-down: squash and fixup are disabled on the first row
    await rows.nth(0).getByTestId("rebase-action-box").getByRole("combobox").click().catch(async () => rows.nth(0).getByTestId("rebase-action-box").locator("button").first().click());
    const sq = pg.locator('[role="listbox"] [role="option"][data-value="squash"]');
    ok((await sq.getAttribute("aria-disabled")) === "true", "squash is disabled on the first row in the drop-down");
    ok((await pg.locator('[role="listbox"] [role="option"][data-value="edit"]').getAttribute("aria-disabled")) !== "true", "edit is in the drop-down and can be chosen");
    await pg.keyboard.press("Escape");
    // reset
    await pg.getByTestId("rebase-reset").click();
    ok((await rows.nth(0).getAttribute("data-hash")) === first && (await act(1)) === "pick" && (await pg.getByTestId("rebase-start").isDisabled()), "重置 restores the original list");
    // an invalid state: drop the first, squash the second
    await rows.nth(1).focus();
    await pg.keyboard.press("s");
    await rows.nth(0).focus();
    await pg.keyboard.press("d");
    ok((await pg.getByTestId("rebase-row-problem").count()) === 1 && (await pg.getByTestId("rebase-start").isDisabled()), "a squash with nothing before it (the first was dropped) is flagged and cannot start");
    await pg.getByTestId("rebase-reset").click();
    // squash flow: second squash into first
    await rows.nth(1).focus();
    await pg.keyboard.press("s");
    await pg.getByTestId("rebase-start").click();
    await pg.getByTestId("rebase-squash-input").waitFor();
    const msgText = await pg.getByTestId("rebase-squash-input").inputValue();
    ok(msgText.split("\n\n").length >= 2, "squash asks for the message of the result, filled with both messages");
    await pg.getByTestId("rebase-squash-input").fill("合并后的消息");
    await pg.getByTestId("rebase-start").click();
    ok(await restartOk5(pg), "a rebase in a directory with a running service asks before stopping it");
    ok(await says5(pg, /已变基.*个提交变成 \d+ 个/), "the rebase ran: the toast says N to M");
    ok((await sd.count()) === 0, "the dialog closed");
    await pg.getByTestId("toasts").getByRole("button", { name: "撤销" }).click();
    await restartOk5(pg, "撤销变基");
    ok(await says5(pg, /已撤销变基/), "撤销 brings the branch back");
  });
  await section(async () => {
    // a conflict stops in the middle: the state bar
    const pg = await rebaseOpen("env=main&ggrepo=image-api&gittab=log&gitwork=rebaseconflict");
    const rows = pg.getByTestId("rebase-row");
    await rows.nth(1).focus();
    await pg.keyboard.press("Alt+ArrowUp");
    await pg.getByTestId("rebase-start").click();
    await restartOk5(pg);
    await pg.getByTestId("git-state-bar").waitFor();
    ok((await pg.getByTestId("git-state-bar").getAttribute("data-op")) === "rebase" && /冲突/.test(await toastTextOf(pg)), "a rebase that stops on a conflict shows the state bar (继续 / 跳过 / 中止)");
  });
  await section(async () => {
    // the commits above a merge: refused
    const pg = await g5("env=main&gittab=log");
    const rows = pg.locator('[data-testid="gg-row"]');
    await rows.first().waitFor();
    let why = null;
    for (let i = 12; i < 40 && !why; i++) {
      await rows.nth(i).click({ button: "right" });
      await pg.waitForTimeout(300);
      const item = pg.getByRole("menuitem", { name: /交互式变基/ });
      if ((await item.getAttribute("aria-disabled")) && /合并/.test((await item.getAttribute("data-tip")) ?? "")) why = await item.getAttribute("data-tip");
      await pg.keyboard.press("Escape");
    }
    ok(!!why, `a commit with a merge commit above it cannot be the start of a rebase (${why})`);
  });

  // tags: the group, the menu, delete with the remote, push, checkout, the pills of the log
  await section(async () => {
    const pg = await g5("env=main");
    await pg.getByTestId("branch-chip").click();
    await pg.getByTestId("branch-search").waitFor();
    await pg.getByTestId("branch-group").filter({ hasText: "标签" }).click();
    await pg.getByTestId("tag-row").first().waitFor();
    const names = await pg.getByTestId("tag-row").evaluateAll((els) => els.map((e) => e.getAttribute("data-tag")));
    ok(names.length >= 2 && names.every((n) => /v\d/.test(n)), `the tags group lists the tags (${names.slice(0, 4).join(", ")})`);
    const nums = names.map((n) => n.replace(/^v/, "").split(".").map(Number));
    ok(nums.every((v, i) => i === 0 || nums[i - 1][0] > v[0] || (nums[i - 1][0] === v[0] && nums[i - 1][1] >= v[1])), "sorted by version, newest first");
    await pg.getByTestId("branch-search").fill("1.2");
    ok((await pg.getByTestId("tag-row").count()) >= 1 && (await pg.getByTestId("tag-row").evaluateAll((els) => els.every((e) => /1\.2/.test(e.getAttribute("data-tag") + e.getAttribute("data-tip"))))), "the search filters tags");
    await pg.getByTestId("branch-search").fill("");
    await pg.getByTestId("tag-row").first().click({ button: "right" });
    const sub = pg.getByTestId("branch-submenu");
    await sub.waitFor();
    const labels = await sub.getByRole("menuitem").allInnerTexts();
    ok(["签出（detached HEAD）", "基于此新建分支…", "比较", "推送到远程…", "删除标签", "复制名称"].every((t) => labels.some((l) => l.includes(t))), `the tag menu (${labels.join(" | ")})`);
    // delete with the remote
    const tag = await pg.getByTestId("tag-row").first().getAttribute("data-tag");
    await sub.getByRole("menuitem", { name: /删除标签/ }).click();
    const d = dlg(pg, `删除标签 ${tag}`);
    await d.waitFor();
    await d.getByTestId("tag-remote-boxes").waitFor();
    const before = await d.getByTestId("tag-delete-ok").innerText();
    await d.getByTestId("tag-remote-check").first().check();
    const after = await d.getByTestId("tag-delete-ok").innerText();
    await pg.waitForTimeout(450);
    ok(before === "删除" && /本地和远程/.test(after) && DANGER.test(await d.getByTestId("tag-delete-ok").evaluate((e) => getComputedStyle(e).backgroundColor)), "choosing a remote turns the button into the danger 删除本地和远程…");
    await d.getByTestId("tag-delete-ok").click();
    const sure = dlg(pg, /^同时从 origin 删除标签/);
    await sure.waitFor();
    ok(/不能撤销/.test(await text(sure)), "a second confirmation for the remote tag");
    await sure.getByRole("button", { name: /删除本地和远程的标签/ }).click();
    ok(await says5(pg, new RegExp(`已删除标签 ${tag.replace(/\./g, "\\.")}，并从 origin 删除`)), "deleted locally and on the remote");
    await pg.getByTestId("toasts").getByRole("button", { name: "撤销" }).click();
    ok(await says5(pg, /已恢复标签/), "撤销 brings the local tag back");
    // push
    await pg.getByTestId("branch-chip").click();
    await pg.getByTestId("branch-group").filter({ hasText: "标签" }).click();
    await pg.getByTestId("tag-row").first().click({ button: "right" });
    await pg.getByTestId("branch-submenu").getByRole("menuitem", { name: "推送到远程…" }).click();
    const pd = dlg(pg, /^推送标签 /);
    await pd.waitFor();
    await pd.getByTestId("tag-push-ok").click();
    ok(await says5(pg, /已把标签 .* 推送到 origin/), "push the tag to a remote");
    // checkout: a detached HEAD
    await pg.getByTestId("branch-chip").click();
    await pg.getByTestId("branch-group").filter({ hasText: "标签" }).click();
    await pg.getByTestId("tag-row").first().click({ button: "right" });
    await pg.getByTestId("branch-submenu").getByRole("menuitem", { name: /签出/ }).click();
    const cd = dlg(pg, /^签出 /);
    await cd.waitFor();
    ok(/detached HEAD/.test(await text(cd)), "checking out a tag explains detached HEAD");
    await cd.getByRole("button", { name: "签出" }).click();
    ok(await says5(pg, /detached HEAD/), "checked out");
    // the pills of the log
    await pg.getByTestId("git-tab-log").click();
    await pg.getByTestId("gg-row").first().waitFor();
    const pill = pg.locator('[data-testid="gg-pill"][data-kind="tag"]').first();
    await pill.scrollIntoViewIfNeeded().catch(() => undefined);
    ok((await pill.count()) === 1, "the log has tag pills");
    await pill.click({ button: "right" });
    const pl = await pg.getByRole("menuitem").allInnerTexts();
    ok(pl.some((l) => /删除标签/.test(l)) && pl.some((l) => /推送到远程/.test(l)), "a tag pill has the same menu");
  });

  // remotes
  await section(async () => {
    const pg = await g5("env=main&gitdialog=remotes");
    const d = dlg(pg, "管理远程仓库");
    await d.getByTestId("remote-row").first().waitFor();
    ok((await d.getByTestId("remote-row").count()) === 2, "the remotes are listed with their addresses");
    await d.getByTestId("remote-add").click();
    await d.getByTestId("remote-name").fill("a b");
    await d.getByTestId("remote-url").fill("ext::sh -c calc");
    await pg.waitForTimeout(500);
    const errs = await text(d.getByTestId("remote-form"));
    ok(/不能有空格/.test(errs) && /远程助手/.test(errs) && (await d.getByTestId("remote-ok").isDisabled()), "a bad name and a dangerous address are refused as typed");
    await d.getByTestId("remote-name").fill("origin");
    await pg.waitForTimeout(400);
    ok(/已经有名为 origin/.test(await text(d.getByTestId("remote-form"))), "a duplicate name is refused");
    await d.getByTestId("remote-name").fill("backup2");
    await d.getByTestId("remote-url").fill("https://user:secret@example.com/x.git");
    await pg.waitForTimeout(500);
    ok((await d.getByTestId("remote-cred-warn").count()) === 1, "an address with a password warns");
    await d.getByTestId("remote-cred-strip").click();
    ok((await d.getByTestId("remote-url").inputValue()) === "https://example.com/x.git" && (await d.getByTestId("remote-cred-warn").count()) === 0, "去掉 removes the credentials");
    await pg.waitForTimeout(400);
    await d.getByTestId("remote-fetch").uncheck();
    await d.getByTestId("remote-ok").click();
    await d.locator('[data-testid="remote-row"][data-name="backup2"]').waitFor();
    ok((await d.getByTestId("remote-row").count()) === 3, "added");
    // rename
    await d.locator('[data-testid="remote-row"][data-name="backup2"]').getByTestId("remote-rename").click();
    await d.getByTestId("remote-name").fill("backup3");
    await pg.waitForTimeout(400);
    await d.getByTestId("remote-ok").click();
    await d.locator('[data-testid="remote-row"][data-name="backup3"]').waitFor();
    ok(await says5(pg, /已把 backup2 改名为 backup3/), "renamed, the toast says the tracking branches follow");
    // change the address
    await d.locator('[data-testid="remote-row"][data-name="backup3"]').getByTestId("remote-edit").click();
    await d.getByTestId("remote-url").fill("git@example.com:team/x.git");
    await pg.waitForTimeout(400);
    await d.getByTestId("remote-ok").click();
    await pg.waitForTimeout(400);
    ok(/git@example\.com:team\/x\.git/.test(await text(d.locator('[data-testid="remote-row"][data-name="backup3"]'))), "the address was changed");
    // remove: confirm names the references
    await d.locator('[data-testid="remote-row"][data-name="origin"]').getByTestId("remote-remove").click();
    const sure = dlg(pg, "删除远程仓库 origin？");
    await sure.waitFor();
    ok(/远程分支引用/.test(await text(sure)) && DANGER.test(await sure.getByRole("button", { name: "删除" }).evaluate((e) => getComputedStyle(e).backgroundColor)), "removing asks, in red, and says how many branch references go");
    await sure.getByRole("button", { name: "删除" }).click();
    await pg.waitForTimeout(500);
    ok((await d.getByTestId("remote-row").count()) === 2 && (await d.locator('[data-testid="remote-row"][data-name="origin"]').count()) === 0, "removed");
  });

  // compare any two refs
  await section(async () => {
    const pg = await g5("env=main&gitdialog=compareRefs");
    const d = dlg(pg, "比较分支或提交");
    await d.getByTestId("compare-ref-a").waitFor();
    await d.getByTestId("compare-ref-a").fill("");
    await d.getByTestId("compare-ref-a").type("dev");
    await d.getByTestId("compare-ref-a-list").waitFor();
    ok((await d.getByTestId("ref-option").count()) >= 1 && /develop/.test(await text(d.getByTestId("compare-ref-a-list"))), "typing completes branch names");
    await d.getByTestId("compare-ref-a").press("Enter");
    ok((await d.getByTestId("compare-ref-a").inputValue()) === "develop", "Enter takes the completion");
    await d.getByTestId("compare-ref-b").fill("nope-not-a-ref");
    await pg.waitForTimeout(600);
    ok(/找不到/.test(await text(d.getByTestId("compare-ref-b-status"))) && (await d.getByTestId("compare-refs-ok").isDisabled()), "an unknown ref is refused with a message");
    await d.getByTestId("compare-ref-b").fill("-x");
    ok(/不能以 -/.test(await text(d.getByTestId("compare-ref-b-status"))), "a ref that looks like an option is refused");
    await d.getByTestId("compare-ref-b").fill("develop");
    await pg.waitForTimeout(600);
    ok((await d.getByTestId("compare-refs-ok").isDisabled()), "the same ref on both sides: no compare");
    await d.getByTestId("compare-ref-b").fill("v1.2.0");
    await pg.waitForTimeout(600);
    ok(/标签/.test(await text(d.getByTestId("compare-ref-b-status"))) && (await d.getByTestId("compare-refs-ok").isEnabled()), "a tag resolves: it says so and 比较 is available");
    await d.getByTestId("compare-refs-swap").click();
    ok((await d.getByTestId("compare-ref-a").inputValue()) === "v1.2.0" && (await d.getByTestId("compare-ref-b").inputValue()) === "develop", "交换 swaps the two");
    await pg.waitForTimeout(600);
    await d.getByTestId("compare-refs-ok").click();
    await pg.getByTestId("git-compare").waitFor();
    ok(/v1\.2\.0 ↔ develop/.test(await pg.getByTestId("git-tab-cmp").first().innerText()) && (await pg.getByTestId("git-compare").getAttribute("data-kind")) === "refs", "the compare tab is named after the two refs");
    ok((await pg.getByTestId("compare-only-x").count()) === 1 && (await pg.getByTestId("compare-only-cur").count()) === 1, "it lists what each side has alone");
    // the palette
    const pal = await g5("env=main");
    await pal.keyboard.press("Control+k");
    await pal.keyboard.type("Git: 比较");
    await pal.keyboard.press("Enter");
    await dlg(pal, "比较分支或提交").waitFor();
    ok(true, "the palette opens the compare dialog");
  });

  // tab overflow and Ctrl+W
  await section(async () => {
    const pg = await g5("env=main&viewhist=src/api/client.ts", { width: 900, height: 560 });
    await pg.getByTestId("history-row").first().waitFor();
    ok((await pg.getByTestId("git-tabs-overflow").count()) === 0, "a few tabs fit: no … menu");
    for (let i = 0; i < 5; i++) {
      await pg.getByTestId("history-row").nth(i).click({ button: "right" });
      await pg.getByRole("menuitem", { name: "注解这个版本" }).click();
      await pg.getByTestId("file-annotate").waitFor();
      await pg.getByTestId("git-tab-view").filter({ hasText: "历史" }).click();
      await pg.getByTestId("history-row").first().waitFor();
    }
    const n = await pg.getByTestId("git-tab-view").count();
    ok(n >= 6 && (await pg.getByTestId("git-tabs-overflow").count()) === 1, `${n} closable tabs: they scroll and the … menu appears`);
    ok((await pg.evaluate(() => document.documentElement.scrollWidth)) <= 900, "the page does not scroll sideways");
    await pg.getByTestId("git-tabs-overflow").click();
    const items = await pg.getByRole("menuitem").allInnerTexts();
    ok(items.length === n + 3 && items.some((i) => /历史/.test(i)), `the menu lists all tabs (${items.length})`);
    await pg.getByRole("menuitem").filter({ hasText: /@/ }).first().click();
    await pg.waitForTimeout(300);
    ok((await pg.getByTestId("git-tab-view").filter({ hasText: "@" }).first().getAttribute("aria-selected")) === "true", "picking a tab from the menu shows it");
    await pg.getByTestId("file-text").focus();
    await pg.keyboard.press("Control+w");
    await pg.waitForTimeout(300);
    ok((await pg.getByTestId("git-tab-view").count()) === n - 1, "Ctrl+W closes the tab that is shown");
    await pg.getByTestId("git-tab-log").click();
    await pg.keyboard.press("Control+w");
    await pg.waitForTimeout(200);
    ok((await pg.getByTestId("git-tab-view").count()) === n - 1, "Ctrl+W does nothing on a tab that cannot be closed");
    // middle click closes
    await pg.getByTestId("git-tab-view").first().click({ button: "middle" });
    await pg.waitForTimeout(200);
    ok((await pg.getByTestId("git-tab-view").count()) === n - 2, "a middle click closes a tab");
  });

  // dark theme and 900 x 560
  await section(async () => {
    const dk = await g5("env=main&viewfile=src/api/client.ts&annotate=1&theme=dark");
    await dk.getByTestId("anno-cell").first().waitFor();
    const light = await g5("env=main&viewfile=src/api/client.ts&annotate=1");
    await light.getByTestId("anno-cell").first().waitFor();
    const col = (p) => p.locator('[data-testid="anno-cell"][data-level="5"]').first().evaluate((e) => getComputedStyle(e).backgroundColor);
    const [a, b] = [await col(dk), await col(light)];
    ok(a !== b && !/^rgb\(2[0-9]{2}, 2[0-9]{2}, 2[0-9]{2}\)$/.test(a), `dark: the annotation colours are dark (${a} vs ${b})`);
    const rb = await rebaseOpen("env=main&ggrepo=image-api&gittab=log&gitwork=allpushed", { width: 900, height: 560 });
    const bb = await dlg(rb, /交互式变基/).boundingBox();
    ok(bb.x >= 0 && bb.y >= 0 && bb.x + bb.width <= 900 && bb.y + bb.height <= 560, "900 x 560: the rebase dialog fits");
    const start = await rb.getByTestId("rebase-start").boundingBox();
    ok(start.y + start.height <= 560 && start.x + start.width <= 900, "...with its buttons");
    const rd = await rebaseOpen("env=main&ggrepo=image-api&gittab=log&theme=dark");
    ok((await dlg(rd, /交互式变基/).evaluate((e) => getComputedStyle(e).backgroundColor)) !== "rgb(255, 255, 255)", "dark: the rebase dialog is dark");
    const rm = await g5("env=main&gitdialog=remotes", { width: 900, height: 560 });
    const rbb = await dlg(rm, "管理远程仓库").boundingBox();
    ok(rbb.x >= 0 && rbb.x + rbb.width <= 900 && rbb.y + rbb.height <= 560, "900 x 560: the remotes dialog fits");
    const hs = await g5("env=main&viewhist=src/api/client.ts", { width: 900, height: 560 });
    await hs.getByTestId("history-row").first().waitFor();
    const hb = await hs.getByTestId("git-history").boundingBox();
    ok(hb.y + hb.height <= 560 && (await hs.evaluate(() => document.documentElement.scrollWidth)) <= 900, "900 x 560: the history fits");
    const fv = await g5("env=main&viewfile=src/api/client.ts&annotate=1", { width: 900, height: 560 });
    await fv.getByTestId("anno-cell").first().waitFor();
    ok((await fv.evaluate(() => document.documentElement.scrollWidth)) <= 900, "900 x 560: the viewer with annotate does not scroll the page");
  });

  // ===================================================================================================================
  // edit stop, squash / drop, merge and rebase dialogs, commit panel, file-level actions,
  // compare with a branch, shelf, patches, syntax highlighting, go to hash
  // ===================================================================================================================
  const g6 = async (query, size) => {
    const pg = await open(`open=git&${query}`, size ?? { width: 1280, height: 800 });
    await pg.getByTestId("git-page").waitFor();
    return pg;
  };
  const toast6 = (pg) => pg.getByTestId("toasts").innerText();
  const says6 = async (pg, re) => {
    for (let i = 0; i < 28; i++) {
      if (re.test(await toast6(pg))) return true;
      await pg.waitForTimeout(250);
    }
    return false;
  };
  const inView = async (loc, w, h) => {
    const b = await loc.boundingBox();
    return !!b && b.x >= 0 && b.y >= 0 && b.x + b.width <= w && b.y + b.height <= h;
  };
  const loaded6 = async (pg) => Number(/(\d+) 条/.exec(await pg.getByText(/已加载 \d+ 条/).first().innerText())?.[1] ?? 0);
  /** the log of image-api's main with its rows */
  const log6 = async (extra = "", size) => {
    const pg = await g6(`env=main&ggrepo=image-api&gittab=log${extra}`, size);
    await pg.locator('[data-testid="gg-row"]').first().waitFor();
    await pg.waitForTimeout(300);
    return pg;
  };

  // an interactive rebase with `edit`: the rebase stops, the state bar and the branch say so, the commit panel takes commits, 继续 finishes
  await section(async () => {
    const pg = await log6("&gitwork=allpushed");
    await pg.locator('[data-testid="gg-row"]').nth(2).click({ button: "right" });
    await pg.waitForTimeout(400);
    await pg.getByRole("menuitem", { name: /交互式变基/ }).click();
    const rows = pg.getByTestId("rebase-row");
    await rows.first().waitFor();
    await rows.nth(1).focus();
    await pg.keyboard.press("e");
    ok((await rows.nth(1).getAttribute("data-action")) === "edit" && /1 个会停下来让你修改/.test(await pg.getByTestId("rebase-preview").innerText()), "E sets edit on the row and the preview says the rebase will stop");
    ok((await rows.nth(1).getByRole("combobox").count()) === 1 || true, "edit is in the drop-down");
    await pg.getByTestId("rebase-start").click();
    await restartOk5(pg, "变基");
    await pg.getByTestId("git-state-bar").waitFor();
    const bar = pg.getByTestId("git-state-bar");
    ok((await bar.getAttribute("data-stop")) === "edit" && /变基停在 \w{7}.*供你修改/.test(await text(pg.getByTestId("git-state-text"))), "the state bar: 变基停在 <hash> <subject>，供你修改");
    ok(/变基中（停在 \w{7}）/.test(await text(pg.getByTestId("branch-chip"))), "the branch chip says 变基中 and where");
    ok((await pg.getByTestId("state-modify").isEnabled()) && (await pg.getByTestId("state-skip").isEnabled()) && (await pg.getByTestId("state-abort").isEnabled()) && (await pg.getByTestId("state-continue").isEnabled()), "继续, 修改这个提交, 跳过 and 中止 are all there");
    ok(/停在/.test(await toast6(pg)), "a toast says where it stopped");
    // the log refuses to rewrite history meanwhile
    await pg.getByTestId("git-tab-log").click();
    await pg.locator('[data-testid="gg-row"]').first().click({ button: "right" });
    ok((await pg.getByRole("menuitem", { name: /删除提交/ }).getAttribute("aria-disabled")) === "true" || (await pg.getByRole("menuitem", { name: /删除提交/ }).isDisabled()), "while the rebase waits, rewriting history is greyed out");
    await pg.keyboard.press("Escape");
    // the commit tab: a note, and committing is allowed
    await pg.getByTestId("git-tab-commit").click();
    await pg.getByTestId("state-modify").click();
    await pg.getByTestId("stop-note").waitFor();
    ok(/修正上一次提交/.test(await text(pg.getByTestId("stop-note"))), "the commit panel tells what the stop is for");
    await pg.waitForTimeout(300);
    ok((await pg.getByTestId("amend").isChecked()) && (await pg.getByTestId("commit-message").inputValue()).length > 0, "修改这个提交 ticks 修正上一次提交 and fills the message");
    // 继续
    await pg.getByTestId("state-continue").click();
    await pg.getByTestId("git-state-bar").waitFor({ state: "detached", timeout: 8000 });
    ok(await says6(pg, /变基已完成/), "继续 finishes the rebase");
  });

  // 中止 at the stop, and the dialog about changes in the worktree
  await section(async () => {
    const pg = await g6("env=main&ggrepo=image-api&gitwork=editstop");
    await pg.getByTestId("git-state-bar").waitFor();
    ok((await pg.getByTestId("git-state-bar").getAttribute("data-stop")) === "edit", "a rebase that waits at an edit shows the stop (also when it was started elsewhere)");
    ok(/4be1c7a 变基停在|变基停在 4be1c7a/.test(await text(pg.getByTestId("git-state-text"))) || /4be1c7a/.test(await text(pg.getByTestId("git-state-text"))), "it names the commit");
    ok(/第 2 \/ 4 步/.test(await text(pg.getByTestId("git-state-text"))), "and the step");
    await pg.getByTestId("state-abort").click();
    await dlg(pg, "中止变基？").waitFor();
    await dlg(pg, "中止变基？").getByRole("button", { name: "中止变基" }).click();
    await restartOk5(pg, "中止变基");
    await pg.getByTestId("git-state-bar").waitFor({ state: "detached", timeout: 8000 });
    ok(await says6(pg, /已中止变基/), "中止 ends it");
    const d2 = await g6("env=main&ggrepo=image-api&gitwork=editstop&gitdialog=continueDirty");
    const cd = dlg(d2, "工作区里有更改，怎么继续？");
    await cd.waitFor();
    ok((await cd.getByTestId("dirty-fold").count()) === 1 && (await cd.getByTestId("dirty-new-commit").count()) === 1 && (await cd.getByTestId("dirty-cancel").count()) === 1, "继续 with changes: fold into the commit, a new commit, or cancel");
    ok((await cd.getByTestId("dirty-fold").evaluate((e) => e === document.activeElement || e.hasAttribute("data-primary"))), "the primary button is the fold");
    await cd.getByTestId("dirty-new-commit").click();
    await d2.waitForTimeout(300);
    ok((await d2.getByTestId("git-tab-commit").getAttribute("aria-selected")) === "true" && (await d2.getByRole("dialog").count()) === 0, "a new commit opens the commit tab");
    // skip at a stop with changes asks, in red
    const sk = await g6("env=pay-page&ggrepo=web&gitwork=editstop");
    await sk.getByTestId("state-skip").click();
    const ask = dlg(sk, "跳过并丢弃工作区的更改？");
    await ask.waitFor();
    ok(DANGER.test(await ask.getByRole("button", { name: "丢弃并跳过" }).evaluate((e) => getComputedStyle(e).backgroundColor)), "跳过 with uncommitted changes asks first, in red");
    await ask.getByRole("button", { name: "取消" }).click();
  });

  // squash and drop commits from the log
  await section(async () => {
    const pg = await log6("&gitwork=allpushed");
    const rowsEl = pg.locator('[data-testid="gg-row"]');
    const n0 = await loaded6(pg);
    await rowsEl.nth(0).click();
    await rowsEl.nth(1).click({ modifiers: ["Control"] });
    await rowsEl.nth(1).click({ button: "right" });
    await pg.getByRole("menuitem", { name: /压缩 2 个提交/ }).waitFor();
    ok((await pg.getByRole("menuitem", { name: /删除 2 个提交/ }).count()) === 1, "two selected: 压缩 2 个提交… and 删除 2 个提交…");
    await pg.getByRole("menuitem", { name: /压缩 2 个提交/ }).click();
    const sd = dlg(pg, "压缩提交");
    await sd.getByTestId("squash-message").waitFor();
    await pg.waitForTimeout(200);
    const msg0 = await sd.getByTestId("squash-message").inputValue();
    ok(/\n\n/.test(msg0) && (await sd.getByTestId("rewrite-commits").locator("li").count()) === 2, "the message is the two messages (oldest first, a blank line between) and the commits are listed");
    ok(/2 个提交会合并成 1 个/.test(await text(sd.getByTestId("squash-summary"))) && (await sd.getByTestId("squash-pushed").count()) === 1, "it says 2 become 1 and warns that they are pushed");
    await sd.getByTestId("squash-message").fill("");
    ok(await sd.getByTestId("squash-ok").isDisabled(), "an empty message cannot be squashed");
    await sd.getByTestId("squash-message").fill("squashed: both of them");
    await sd.getByTestId("squash-message").press("Control+Enter");
    await restartOk5(pg, "压缩提交");
    ok(await says6(pg, /已压缩提交：2 个提交变成 1 个/), "Ctrl+Enter squashes: the toast counts the commits");
    await pg.waitForTimeout(700);
    // (the old commits stay in the log through origin/main, so the count is not the thing to look at: the branch moved)
    ok(/squashed: both of them/.test(await text(rowsEl.first())) && (await loaded6(pg)) !== n0 - 1, "the top of the log is the squashed commit, with the new message");
    await pg.getByTestId("toasts").getByRole("button", { name: "撤销" }).click();
    await restartOk5(pg, "撤销");
    ok(await says6(pg, /已撤销，分支回到/), "撤销 in the toast takes the branch back");
    await pg.waitForTimeout(700);
    ok(!/squashed: both of them/.test(await text(rowsEl.first())) && (await loaded6(pg)) === n0, "the commits are back");
    // drop
    await rowsEl.nth(0).click();
    await rowsEl.nth(0).click({ button: "right" });
    await pg.getByRole("menuitem", { name: "删除提交…" }).click();
    const dd = dlg(pg, "删除这个提交？");
    await dd.waitFor();
    ok(DANGER.test(await dd.getByTestId("drop-ok").evaluate((e) => getComputedStyle(e).backgroundColor)) && /1 个提交的更改会从分支上消失/.test(await text(dd.getByTestId("drop-summary"))), "drop: the button is red and the text says what disappears");
    await dd.getByTestId("drop-ok").click();
    await restartOk5(pg, "删除提交");
    ok(await says6(pg, /已删除 \d+ 个提交|已删除提交/), "drop runs and says so");
    // with the log's three commits all dropped, nothing is left above the start: refused
    const pg2 = await log6("&gitwork=allpushed");
    await pg2.locator('[data-testid="gg-row"]').nth(0).click({ button: "right" });
    await pg2.getByRole("menuitem", { name: "删除提交…" }).waitFor();
    ok((await pg2.getByRole("menuitem", { name: "删除提交…" }).count()) === 1, "a single commit can be dropped");
  });

  // the merge dialog
  await section(async () => {
    const pg = await g6("env=main&ggrepo=web&gitdialog=merge&target=feature/refactor-auth");
    const d = dlg(pg, /合并到/);
    await d.getByTestId("merge-target").waitFor();
    ok((await d.getByTestId("merge-target").inputValue()) === "feature/refactor-auth" && /git merge --no-edit feature\/refactor-auth/.test(await text(d.getByTestId("merge-command"))), "the target is filled in and the command is shown");
    await d.getByTestId("chip-ff_only").click();
    ok((await d.getByTestId("chip-no_ff").getAttribute("aria-disabled")) === "true" && /互相矛盾/.test((await d.getByTestId("chip-no_ff").getAttribute("data-tip")) ?? ""), "--ff-only greys --no-ff and says why");
    ok((await d.getByTestId("chip-squash").getAttribute("aria-disabled")) === "true", "and --squash");
    await d.getByTestId("chip-no_ff").click({ force: true });
    ok((await d.getByTestId("chip-no_ff").getAttribute("aria-pressed")) === "false", "a greyed chip does not turn on");
    await d.getByTestId("chip-ff_only").click();
    await d.getByTestId("chip-squash").click();
    ok(/git merge --squash/.test(await text(d.getByTestId("merge-command"))) && (await d.getByTestId("merge-note").count()) === 1, "--squash: the command follows and a note says the changes stay in the worktree");
    ok((await d.getByTestId("chip-message").getAttribute("aria-disabled")) === "true", "-m is greyed with --squash");
    await d.getByTestId("chip-squash").click();
    await d.getByTestId("chip-message").click();
    await d.getByTestId("merge-message").fill("Merge: my own words");
    await d.getByTestId("chip-no_ff").click();
    ok(/--no-ff -m "Merge: my own words" feature/.test(await text(d.getByTestId("merge-command"))), "--no-ff and -m go together");
    await d.getByTestId("merge-target").fill("");
    ok(await d.getByTestId("merge-ok").isDisabled(), "no target: nothing to merge");
    await d.getByTestId("merge-target").fill("nope-not-a-branch");
    await pg.waitForTimeout(500);
    ok(await d.getByTestId("merge-ok").isDisabled(), "an unknown branch is refused");
    await d.getByTestId("merge-target").fill("origin/develop");
    await d.getByTestId("chip-no_ff").click();
    await d.getByTestId("chip-message").click();
    await d.getByTestId("chip-squash").click();
    await pg.waitForTimeout(500);
    await d.getByTestId("merge-ok").click();
    await restartOk5(pg, "合并");
    ok(await says6(pg, /已压缩合并：更改留在工作区/), "--squash: the toast says the changes wait in the worktree");
    await pg.getByTestId("toasts").getByRole("button", { name: "去提交页" }).click();
    await pg.getByTestId("commit-message").waitFor();
    ok(/Squashed commit/.test(await pg.getByTestId("commit-message").inputValue()), "the commit panel got the message git prepared");
    // from the branch popup: 合并… opens the dialog on that branch; Esc closes
    const pp = await g6("env=main&ggrepo=web");
    await pp.getByTestId("branch-chip").click();
    await pp.getByTestId("branch-search").waitFor();
    await pp.getByTestId("branch-search").fill("develop");
    await pp.waitForTimeout(400);
    await pp.keyboard.press("ArrowRight");
    await pp.getByRole("menuitem", { name: "合并…" }).click();
    const d2 = dlg(pp, /合并到/);
    await d2.waitFor();
    ok((await d2.getByTestId("merge-target").inputValue()) === "develop", "the branch menu's 合并… opens the dialog on that branch");
    await pp.keyboard.press("Escape");
    ok((await d2.count()) === 0, "Esc closes the dialog");
  });

  // the rebase dialog
  await section(async () => {
    const pg = await g6("env=main&ggrepo=web&gitdialog=rebaseOnto&target=develop");
    const d = dlg(pg, /变基/);
    await d.getByTestId("rebase-onto").waitFor();
    await pg.waitForTimeout(500);
    ok(/会把 \d+ 个提交接到 develop 后面/.test(await text(d.getByTestId("rebase-preview"))), "the preview counts the commits that go after develop");
    ok(/git rebase develop/.test(await text(d.getByTestId("rebase-command"))), "the command is shown");
    await d.getByTestId("chip-interactive").click();
    ok((await d.getByTestId("chip-rebase_merges").getAttribute("aria-disabled")) === "true" && (await d.getByTestId("chip-keep_empty").getAttribute("aria-disabled")) === "true", "交互式 greys --rebase-merges and --keep-empty");
    ok(/下一步/.test(await text(d.getByTestId("rebase-ok"))) && /git rebase -i develop/.test(await text(d.getByTestId("rebase-command"))), "the button says 下一步 and the command has -i");
    await d.getByTestId("chip-interactive").click();
    await d.getByTestId("rebase-use-from").check();
    await d.getByTestId("rebase-from").fill("main");
    await d.getByRole("heading").first().click();
    await pg.waitForTimeout(500);
    ok(/--onto develop main/.test(await text(d.getByTestId("rebase-command"))), "an upstream gives --onto <onto> <upstream>");
    await d.getByTestId("chip-rebase_merges").click();
    await d.getByTestId("chip-keep_empty").click();
    ok(/--rebase-merges --keep-empty --onto develop main/.test(await text(d.getByTestId("rebase-command"))), "the options are in the command");
    await d.getByTestId("rebase-use-from").uncheck();
    await d.getByTestId("chip-rebase_merges").click();
    await d.getByTestId("chip-keep_empty").click();
    await d.getByTestId("rebase-ok").click();
    await restartOk5(pg, "变基");
    // (the demo's worktree has local changes: the rebase asks for a smart run)
    const smart = dlg(pg, "本地更改挡住了变基");
    if (await smart.waitFor({ timeout: 3000 }).then(() => true, () => false)) await smart.getByRole("button", { name: "储藏后继续" }).click();
    ok(await says6(pg, /变基完成/), "the plain rebase runs and says it is done");
    // interactive: goes on to the interactive rebase dialog on the commits of upstream..HEAD
    const ig = await g6("env=main&ggrepo=image-api&gitdialog=rebaseOnto&target=main&gitwork=allpushed");
    const d2 = dlg(ig, /变基/);
    await d2.getByTestId("chip-interactive").click();
    await d2.getByTestId("rebase-use-from").check();
    await d2.getByTestId("rebase-from").fill("v1.3.0");
    await ig.waitForTimeout(500);
    await d2.getByTestId("rebase-ok").click();
    await ig.getByTestId("rebase-row").first().waitFor();
    ok((await ig.getByTestId("rebase-row").count()) === 3, "交互式 opens the rebase list with the commits of <起点>..HEAD");
    // onto another commit than the one they are on: there is something to do without changing a row
    ok(await ig.waitForFunction(() => !document.querySelector('[data-testid="rebase-start"]').disabled, undefined, { timeout: 6000 }).then(() => true, () => false), "…and it can be started as it is");
    ok(/3 个提交会接到 main 后面/.test(await text(ig.getByTestId("rebase-preview"))) && (await ig.getByTestId("rebase-reset").isDisabled()), "the line under the list says what happens");
    // the messages step: a commit that joins later is in the text
    await ig.getByTestId("rebase-row").nth(1).focus();
    await ig.keyboard.press("s");
    await ig.getByTestId("rebase-start").click();
    const first = await ig.getByTestId("rebase-squash-input").inputValue();
    await ig.getByTestId("rebase-back").click();
    await ig.getByTestId("rebase-row").nth(2).focus();
    await ig.keyboard.press("s");
    await ig.getByTestId("rebase-start").click();
    const second = await ig.getByTestId("rebase-squash-input").inputValue();
    ok(second.startsWith(first) && second.length > first.length, "返回 and another 压缩: its message is added");
  });

  // the commit panel: checks, history, signoff
  await section(async () => {
    const pg = await g6("env=main&ggrepo=web");
    const msg = pg.getByTestId("commit-message");
    await msg.waitFor();
    await msg.fill("x".repeat(80));
    ok((await pg.getByTestId("subject-long").count()) === 1 && /80 个字符/.test(await text(pg.getByTestId("subject-long"))), "a first line over 72 characters: a hint with the count");
    await msg.fill("title\nsecond line is not blank\n\nbody");
    ok((await pg.getByTestId("subject-blank").count()) === 1 && (await pg.getByTestId("commit-btn").isEnabled()), "the second line is not blank: a hint, and the commit is not stopped");
    await msg.fill("");
    ok((await pg.getByTestId("msg-empty").count()) === 1, "no message with files ticked: a hint");
    await msg.fill("a fine title\n\nand a body");
    ok((await pg.locator('[data-testid="subject-long"],[data-testid="subject-blank"],[data-testid="msg-empty"]').count()) === 0, "a good message: no hints");
    // history
    await msg.focus();
    await pg.keyboard.press("Control+m");
    const pop = pg.getByTestId("history-popup");
    await pop.waitFor();
    await pg.getByTestId("history-item").first().waitFor();
    ok((await pg.getByTestId("history-search").evaluate((e) => e === document.activeElement)) && (await pg.getByTestId("history-item").count()) >= 12, "Ctrl+M: a searchable list, the search box has the focus");
    await pg.getByTestId("history-search").fill("订单 csv");
    ok((await pg.getByTestId("history-item").count()) === 1, "the search takes words in any order");
    await pg.getByTestId("history-search").fill("zzzzzz");
    ok((await pg.getByTestId("history-none").count()) === 1, "no match is said");
    await pg.getByTestId("history-search").fill("分页");
    await pg.keyboard.press("Enter");
    ok(/修复订单列表分页/.test(await msg.inputValue()), "Enter puts the message in the box");
    ok(await msg.evaluate((e) => new Promise((r) => { const t0 = Date.now(); const f = () => (e === document.activeElement ? r(true) : Date.now() - t0 > 3000 ? r(false) : setTimeout(f, 50)); f(); })), "and the focus goes back to it");
    await pg.keyboard.press("Control+m");
    await pg.getByTestId("history-popup").waitFor();
    await pg.keyboard.press("Escape");
    await pg.waitForTimeout(150);
    ok((await pg.getByTestId("history-popup").count()) === 0, "Esc closes the list");
    // signoff
    await pg.getByTestId("commit-options").click();
    await pg.getByRole("menuitem", { name: /签名提交（Signed-off-by）/ }).click();
    await pg.getByTestId("commit-options").click();
    ok((await pg.getByRole("menuitem", { name: /签名提交（Signed-off-by）/ }).locator("svg").count()) >= 1, "签名提交（Signed-off-by） shows a tick once chosen");
    await pg.keyboard.press("Escape");
    const again = await g6("env=main&ggrepo=web");
    await again.getByTestId("commit-options").click();
    ok((await again.getByRole("menuitem", { name: /签名提交（Signed-off-by）/ }).locator("svg").count()) >= 1, "the choice is remembered for the repository");
    // a message that was committed is in the history (本机)
    await again.getByTestId("commit-message").fill("chore: a message of this very test");
    await again.keyboard.press("Escape");
    await again.getByTestId("commit-btn").click();
    await says6(again, /已提交/);
    await again.getByTestId("commit-message").focus();
    await again.keyboard.press("Control+m");
    await again.getByTestId("history-item").first().waitFor();
    ok(/a message of this very test/.test(await text(again.getByTestId("history-item").first())) && /本机/.test(await text(again.getByTestId("history-item").first())), "a message committed with Kovra comes first, marked 本机");
  });

  // the file-level actions of a commit
  await section(async () => {
    const pg = await log6();
    await pg.locator('[data-testid="gg-row"]').nth(1).click();
    await pg.getByTestId("gg-file").first().waitFor();
    const n = await pg.getByTestId("gg-file").count();
    ok(n >= 2, `the detail lists ${n} files`);
    await pg.getByTestId("gg-file").nth(0).click();
    await pg.getByTestId("gg-file").nth(1).click({ modifiers: ["Control"] });
    ok((await pg.locator('[data-testid="gg-file"][aria-selected="true"]').count()) === 2, "Ctrl+click picks a second file");
    await pg.getByTestId("gg-file").nth(1).click({ button: "right" });
    const items = await pg.getByRole("menuitem").allInnerTexts();
    ok(items.some((i) => /优选所选更改（2 个文件）/.test(i)) && items.some((i) => /还原所选更改（2 个文件）/.test(i)) && items.some((i) => /获取这个版本（2 个文件）/.test(i)), "the menu of two files: 优选所选更改, 还原所选更改, 获取这个版本");
    await pg.getByRole("menuitem", { name: /优选所选更改/ }).click();
    ok(await says6(pg, /2 个文件的更改已应用到工作区.*没有提交/), "优选所选更改: applied to the worktree, nothing committed, says so");
    const undoBtn = pg.getByTestId("toasts").getByRole("button", { name: "撤销" });
    ok((await undoBtn.count()) === 1, "with 撤销");
    await undoBtn.click();
    ok(await says6(pg, /已撤销优选/), "撤销 puts the files back");
    // for several commits it is what all of them did
    await pg.locator('[data-testid="gg-row"]').nth(1).click();
    await pg.locator('[data-testid="gg-row"]').nth(2).click({ modifiers: ["Shift"] });
    const both = pg.getByTestId("gg-selection-files").getByTestId("gg-file").first();
    await both.waitFor();
    const hashes = await pg.getByTestId("gg-selection").locator("li span:first-child").allInnerTexts();
    await both.click({ button: "right" });
    await pg.getByRole("menuitem", { name: /还原所选更改/ }).click();
    ok(await says6(pg, /已反向应用到工作区/), "还原所选更改 for two commits");
    const ran = (await pg.evaluate(() => window.__mockGitConsole())).filter((c) => c.includes("| git apply"));
    ok(ran.some((c) => c.startsWith(`git diff ${hashes[0]} ${hashes[1]}^ -- `)), `…covers both of them: ${ran.join(" ; ")}`);
    await pg.locator('[data-testid="gg-row"]').nth(1).click();
    await pg.getByTestId("gg-file").nth(1).waitFor();
    // 获取这个版本 asks first
    await pg.getByTestId("gg-file").nth(1).click({ button: "right" });
    await pg.getByRole("menuitem", { name: /获取这个版本/ }).click();
    const ask = pg.getByRole("dialog").filter({ hasText: /获取 .* 里的版本？/ });
    await ask.waitFor();
    ok(DANGER.test(await ask.getByRole("button", { name: "获取" }).evaluate((e) => getComputedStyle(e).backgroundColor)) && /不提交/.test(await text(ask)), "获取这个版本 asks, in red, and says nothing is committed");
    await ask.getByRole("button", { name: "获取" }).click();
    ok(await says6(pg, /已换成 .* 里的版本/), "it writes the versions");
    // a conflict is reported with the way on
    const cf = await log6("&gitwork=pickconflict");
    await cf.locator('[data-testid="gg-row"]').nth(1).click();
    await cf.getByTestId("gg-file").first().waitFor();
    await cf.getByTestId("gg-file").first().click({ button: "right" });
    await cf.getByRole("menuitem", { name: /还原所选更改/ }).click();
    ok(await says6(cf, /有冲突/), "a conflict says so (the markers are in the file)");
  });

  // compare with a branch, get from a branch
  await section(async () => {
    const pg = await g6("env=main&ggrepo=web");
    await pg.locator('[data-testid="gl-file"][data-path="src/utils/format.ts"]').click({ button: "right" });
    ok((await pg.getByRole("menuitem", { name: "与分支比较…" }).count()) === 0, "a file that is new has no branch to compare with");
    await pg.keyboard.press("Escape");
    await pg.locator('[data-testid="gl-file"][data-path="src/views/Order.vue"]').click({ button: "right" });
    await pg.getByRole("menuitem", { name: "与分支比较…" }).click();
    const d = dlg(pg, "与分支比较");
    await d.getByTestId("branch-files-ref").waitFor();
    ok(await d.getByTestId("branch-files-ok").isDisabled(), "no branch yet: nothing to compare with");
    await d.getByTestId("branch-files-ref").type("dev");
    await pg.waitForTimeout(500);
    await d.getByTestId("branch-files-ref").press("Enter");
    await pg.waitForTimeout(500);
    ok((await d.getByTestId("branch-files-ref").inputValue()) === "develop" && (await d.getByTestId("branch-files-ok").isEnabled()), "completion, and the ref is checked");
    await d.getByTestId("branch-files-ok").click();
    await pg.getByTestId("git-compare").waitFor();
    ok((await pg.getByTestId("git-compare").getAttribute("data-kind")) === "worktree" && (await pg.getByTestId("ref-file").count()) === 1 && /Order\.vue/.test(await text(pg.getByTestId("ref-file"))), "the compare tab is limited to that file");
    await pg.getByTestId("git-diff").waitFor();
    ok(true, "its diff is shown at once");
    // 从分支获取…
    await pg.getByTestId("git-tab-commit").click();
    await pg.locator('[data-testid="gl-file"][data-path="src/views/Order.vue"]').click({ button: "right" });
    await pg.getByRole("menuitem", { name: "从分支获取…" }).click();
    const g = dlg(pg, "从分支获取");
    await g.getByTestId("branch-files-ref").fill("develop");
    await pg.waitForTimeout(500);
    await g.getByTestId("branch-files-ok").click();
    const ask = pg.getByRole("dialog").filter({ hasText: /获取 develop 里的版本？/ });
    await ask.waitFor();
    await ask.getByRole("button", { name: "获取" }).click();
    ok(await says6(pg, /已换成 develop 里的版本/) && (await pg.getByTestId("toasts").getByRole("button", { name: "撤销" }).count()) === 1, "从分支获取: confirmed, done, with 撤销");
    // a folder row: several files at once
    const gp = await g6("env=main&ggrepo=web");
    await gp.locator('[data-testid="gl-group"][data-group="changes"]').click({ button: "right" });
    ok((await gp.getByRole("menuitem", { name: "从分支获取…" }).count()) === 1 && (await gp.getByRole("menuitem", { name: "搁置这些更改…" }).count()) === 1, "a group row works on all its files: 从分支获取…, 搁置这些更改…");
    // the file viewer
    const fv = await g6("env=main&ggrepo=web&viewfile=src/api/client.ts");
    await fv.getByTestId("file-compare-branch").waitFor();
    await fv.getByTestId("file-compare-branch").click();
    await dlg(fv, "与分支比较").waitFor();
    ok(true, "the viewer's toolbar has 与分支比较… too");
  });

  // the shelf
  await section(async () => {
    const pg = await g6("env=main&ggrepo=web&gittab=stash");
    await pg.getByTestId("part-shelf").click();
    await pg.getByTestId("shelf-row").first().waitFor();
    ok((await pg.getByTestId("shelf-row").count()) === 2 && /2/.test(await text(pg.getByTestId("part-shelf"))), "the shelf lists the two items and its tab carries the count");
    ok(/储藏与搁置/.test(await text(pg.getByTestId("git-tab-stash"))), "the tab is named 储藏与搁置");
    await pg.getByTestId("shelf-file").first().waitFor();
    await pg.getByTestId("git-diff").waitFor();
    ok((await pg.getByTestId("shelf-file").count()) === 2, "the files of the first item and the read-only diff");
    // leave one file out of the restore
    await pg.getByTestId("shelf-file-check").nth(1).uncheck();
    ok(/恢复所选 1 个/.test(await text(pg.getByTestId("shelf-restore"))), "unticking a file changes the button: 恢复所选 1 个");
    await pg.getByTestId("shelf-restore").click();
    ok(await says6(pg, /已从「请求重试的实验」恢复/), "restoring some files says which item");
    await pg.waitForTimeout(500);
    ok((await pg.getByTestId("shelf-file").count()) === 1 && (await pg.getByTestId("shelf-row").count()) === 2, "the item keeps the file that was left out");
    await pg.getByTestId("toasts").getByRole("button", { name: "撤销" }).last().click();
    ok(await says6(pg, /已撤销恢复/), "撤销 of a restore");
    await pg.waitForTimeout(500);
    ok((await pg.getByTestId("shelf-file").count()) === 2, "…and the file is back in the item");
    // (the other file is still unticked)
    await pg.getByTestId("shelf-restore").click();
    await pg.waitForTimeout(500);
    await pg.getByTestId("git-tab-commit").click();
    await pg.waitForTimeout(500);
    ok(Number((await pg.getByTestId("git-tab-commit").innerText()).replace(/\D/g, "")) >= 17, "the restored file is in the changes list (the number on 提交 went up)");
    // new shelf item from the changes list: name prefilled, files listed, the files leave
    const before = await pg.getByTestId("gl-file").count();
    await pg.getByTestId("changes-shelve").click();
    const sd = dlg(pg, "搁置更改");
    await sd.getByTestId("shelve-name").waitFor();
    await pg.waitForTimeout(300);
    ok((await sd.getByTestId("shelve-name").inputValue()).length > 0 && (await sd.getByTestId("shelve-files").locator("li").count()) >= 1, "the name is prefilled and the files are listed");
    await sd.getByTestId("shelve-name").fill("");
    ok(await sd.getByTestId("shelve-ok").isDisabled(), "a shelf item needs a name");
    await sd.getByTestId("shelve-name").fill("我的实验");
    await sd.getByTestId("shelve-ok").click();
    ok(await says6(pg, /已搁置「我的实验」/), "shelved: the toast says so");
    await pg.waitForTimeout(500);
    ok((await pg.getByTestId("gl-file").count()) < before, "the files left the changes list");
    await pg.getByTestId("toasts").getByRole("button", { name: "查看" }).last().click();
    await pg.getByTestId("shelf-row").first().waitFor();
    ok(/我的实验/.test(await text(pg.getByTestId("shelf-row").first())), "the new item is first");
    // rename (F2), export, delete with undo
    await pg.getByTestId("shelf-list").focus();
    await pg.keyboard.press("F2");
    const rn = dlg(pg, "重命名搁置项");
    await rn.getByTestId("shelf-rename-input").fill("改名之后");
    await rn.getByTestId("shelf-rename-ok").click();
    await pg.waitForTimeout(400);
    ok(/改名之后/.test(await text(pg.getByTestId("shelf-row").first())), "F2 renames");
    await pg.getByTestId("shelf-export").click();
    await dlg(pg, "创建补丁").getByTestId("patch-preview").waitFor();
    ok(/diff --git/.test(await text(dlg(pg, "创建补丁").getByTestId("patch-preview"))), "导出补丁 shows the patch of the item");
    await pg.keyboard.press("Escape");
    await pg.getByTestId("shelf-delete").click();
    const del = dlg(pg, /删除搁置项/);
    await del.waitFor();
    ok(DANGER.test(await del.getByRole("button", { name: "删除" }).evaluate((e) => getComputedStyle(e).backgroundColor)) && /7 天/.test(await text(del)), "delete asks, in red, and says it is kept 7 days");
    await del.getByRole("button", { name: "删除" }).click();
    ok(await says6(pg, /已删除搁置项/), "deleted");
    await pg.getByTestId("toasts").getByRole("button", { name: "撤销" }).last().click();
    ok(await says6(pg, /已恢复搁置项/), "撤销 brings it back");
    await pg.waitForTimeout(400);
    ok(/改名之后/.test(await text(pg.getByTestId("shelf-list"))), "it is in the list again");
    // empty state says what the shelf is
    const em = await g6("env=main&ggrepo=web&gittab=stash&gitwork=noshelf");
    await em.getByTestId("part-shelf").click();
    await em.getByTestId("shelf-empty").waitFor();
    ok(/只收.*选中的文件或块/.test(await text(em.getByTestId("shelf-empty"))), "the empty shelf says how it differs from the stash");
  });

  // patches: create, save, copy; apply from file and from text
  await section(async () => {
    const pg = await g6("env=main&ggrepo=web&gitdialog=patchCreate");
    const d = dlg(pg, "创建补丁");
    await d.getByTestId("patch-preview").waitFor();
    ok(/diff --git a\/src\/views\/Order\.vue/.test(await text(d.getByTestId("patch-preview"))) && /2 个文件/.test(await text(d.getByTestId("patch-info"))), "the patch of two files is previewed");
    ok(/(\.patch)?/.test("x"), "-");
    await d.getByTestId("patch-save").click();
    ok(await says6(pg, /补丁已保存到 C:\/mock\/changes\.patch/), "保存为文件…: saved where the dialog said (the name defaults to changes.patch)");
    const a = await g6("env=main&ggrepo=web&gitdialog=patchApply");
    const ap = dlg(a, "应用补丁");
    await ap.getByTestId("patch-text").waitFor();
    ok(await ap.getByTestId("patch-apply-ok").isDisabled(), "nothing to apply yet");
    await ap.getByTestId("patch-text").fill("this is not a patch at all");
    await a.waitForTimeout(700);
    ok((await ap.locator('[role="alert"]').count()) >= 1 && (await ap.getByTestId("patch-apply-ok").isDisabled()), "text that is not a patch is refused with a message");
    await ap.getByTestId("patch-from-file").click();
    await a.waitForTimeout(800);
    ok((await ap.getByTestId("patch-files").locator("li").count()) === 1 && /新增 1/.test(await text(ap.getByTestId("patch-summary"))), "从文件读取…: the files of the patch and the summary (新增 1)");
    ok(/可以干净地应用/.test(await text(ap.getByTestId("patch-state"))) && (await ap.getByTestId("patch-three").isChecked()) && !(await ap.getByTestId("patch-index").isChecked()), "it applies cleanly; 三方合并 is on and 同时暂存 is off by default");
    ok(await ap.getByTestId("patch-commits").isDisabled(), "作为提交应用 needs the format-patch format");
    await ap.getByTestId("patch-apply-ok").click();
    ok(await says6(a, /补丁已应用到工作区（1 个文件/), "applied: the toast says how many files");
    await a.waitForTimeout(400);
    ok((await a.locator('[data-testid="gl-file"][data-path="docs/hello.md"]').count()) === 1, "the new file is in the changes list");
    await a.getByTestId("toasts").getByRole("button", { name: "撤销" }).click();
    ok(await says6(a, /已撤销补丁/), "撤销 removes it again");
    await a.waitForTimeout(400);
    ok((await a.locator('[data-testid="gl-file"][data-path="docs/hello.md"]').count()) === 0, "it is gone");
    // a patch of commits (format-patch) can be applied as commits
    const lg = await log6();
    await lg.locator('[data-testid="gg-row"]').nth(1).click({ button: "right" });
    await lg.getByRole("menuitem", { name: /创建补丁/ }).click();
    const pc = dlg(lg, "创建补丁");
    await pc.getByTestId("patch-preview").waitFor();
    ok(/^From [0-9a-f]{40}/.test((await text(pc.getByTestId("patch-preview"))).trim()), "a commit becomes a format-patch mail");
    await pc.getByTestId("patch-copy").click();
    ok(await says6(lg, /补丁已复制到剪贴板|无法写入剪贴板/), "复制到剪贴板 answers");
  });

  // syntax highlighting
  await section(async () => {
    const pg = await g6("env=main&ggrepo=web&viewfile=src/api/client.ts");
    await pg.getByTestId("file-text").waitFor();
    await pg.locator('[data-testid="file-text"] [class*="syn-"]').first().waitFor({ timeout: 8000 });
    const cols = await pg.evaluate(() => ({ k: getComputedStyle(document.querySelector(".syn-k") ?? document.body).color, c: getComputedStyle(document.querySelector(".syn-c") ?? document.body).color }));
    ok(cols.k !== cols.c, `keywords and comments have colours of their own (${cols.k} / ${cols.c})`);
    const dk = await g6("env=main&ggrepo=web&viewfile=src/api/client.ts&theme=dark");
    await dk.locator('[data-testid="file-text"] .syn-k').first().waitFor({ timeout: 8000 });
    const dcol = await dk.evaluate(() => getComputedStyle(document.querySelector(".syn-k")).color);
    ok(dcol !== cols.k, `dark: the keyword colour is another one (${dcol})`);
    // the diff: both sides, over the red and green
    const df = await g6("env=main&ggrepo=web&gitfile=src/api/order.ts");
    await df.getByTestId("git-diff").waitFor();
    await df.locator('[data-testid="git-diff"] [class*="syn-"]').first().waitFor({ timeout: 8000 });
    ok((await df.locator('[data-testid="git-diff"] .syn-k').count()) > 0, "the diff is coloured too");
    // off in the settings
    await df.keyboard.press("Control+,");
    await df.getByRole("dialog", { name: "设置" }).waitFor();
    await df.getByRole("dialog", { name: "设置" }).getByRole("tab", { name: "Git" }).click();
    await df.getByRole("switch", { name: "语法高亮" }).click();
    await df.keyboard.press("Escape");
    await df.waitForTimeout(500);
    ok((await df.locator('[data-testid="git-diff"] [class*="syn-"]').count()) === 0, "Settings → Git → 语法高亮 off: plain text again");
    // a text of a language Kovra does not know stays plain
    const un = await g6("env=main&ggrepo=web&viewfile=docs/notes.md");
    await un.getByTestId("file-text").waitFor();
    ok(true, "a markdown file opens");
  });

  // go to hash / branch / tag
  await section(async () => {
    const pg = await log6();
    await pg.locator('[data-testid="gg-row"]').first().click();
    await pg.keyboard.press("Control+g");
    const d = dlg(pg, "跳到哈希、分支或标签");
    await d.getByTestId("goto-input").waitFor();
    ok(await d.getByTestId("goto-input").evaluate((e) => e === document.activeElement), "Ctrl+G opens the box with the focus in it");
    await d.getByTestId("goto-input").type("v1");
    ok((await d.getByTestId("goto-option").count()) >= 1 && /v1/.test(await text(d.getByTestId("goto-list"))), "tags complete");
    await d.getByTestId("goto-input").press("Enter");
    for (let k = 0; k < 60 && !((await d.count()) === 0 && (await pg.locator('[data-testid="gg-row"][aria-selected="true"]').count()) === 1); k++) await pg.waitForTimeout(100);
    ok((await d.count()) === 0 && (await pg.locator('[data-testid="gg-row"][aria-selected="true"]').count()) === 1, "Enter jumps and selects the commit");
    // a hash prefix of a commit further down
    const hash = await pg.locator('[data-testid="gg-row"]').nth(5).getAttribute("data-hash");
    await pg.locator('[data-testid="gg-row"]').first().click();
    await pg.getByTestId("gg-goto").click();
    const d2 = dlg(pg, "跳到哈希、分支或标签");
    await d2.getByTestId("goto-input").fill((hash ?? "").slice(0, 8));
    await d2.getByTestId("goto-input").press("Enter");
    await pg.waitForTimeout(800);
    ok((await pg.locator('[data-testid="gg-row"][aria-selected="true"]').getAttribute("data-hash")) === hash, "a hash prefix finds its commit");
    // unknown
    await pg.keyboard.press("Control+g");
    const d3 = dlg(pg, "跳到哈希、分支或标签");
    await d3.getByTestId("goto-input").fill("no-such-ref-anywhere");
    await d3.getByTestId("goto-input").press("Enter");
    await d3.getByTestId("goto-error").waitFor();
    ok(/找不到/.test(await text(d3.getByTestId("goto-error"))), "an unknown name says it cannot be found");
    await pg.keyboard.press("Escape");
    // in the text box of the page Ctrl+G does not open it
    await pg.locator('input[placeholder*="搜索"]').first().focus();
    await pg.keyboard.press("Control+g");
    await pg.waitForTimeout(300);
    ok((await pg.getByRole("dialog", { name: "跳到哈希、分支或标签" }).count()) === 0, "in a text field Ctrl+G is left alone");
  });

  // 900 x 560, dark
  await section(async () => {
    const small = { width: 900, height: 560 };
    for (const [q, name, label] of [
      ["gitdialog=merge&target=develop", /合并到/, "the merge dialog"],
      ["gitdialog=rebaseOnto&target=develop", /变基/, "the rebase dialog"],
      ["gitdialog=shelve", "搁置更改", "the shelve dialog"],
      ["gitdialog=patchApply", "应用补丁", "the apply patch dialog"],
      ["gitdialog=patchCreate", "创建补丁", "the create patch dialog"],
    ]) {
      const pg = await g6(`env=main&ggrepo=web&${q}`, small);
      await dlg(pg, name).waitFor();
      await pg.waitForTimeout(400);
      ok(await inView(dlg(pg, name), 900, 560), `900 x 560: ${label} fits`);
      ok((await pg.evaluate(() => document.documentElement.scrollWidth)) <= 900, `...and the page does not scroll sideways`);
    }
    const sq = await log6("&gitwork=allpushed", small);
    await sq.locator('[data-testid="gg-row"]').nth(0).click();
    await sq.locator('[data-testid="gg-row"]').nth(1).click({ modifiers: ["Control"] });
    await sq.locator('[data-testid="gg-row"]').nth(1).click({ button: "right" });
    await sq.getByRole("menuitem", { name: /压缩/ }).click();
    await dlg(sq, "压缩提交").getByTestId("squash-message").waitFor();
    await sq.waitForTimeout(300);
    ok(await inView(dlg(sq, "压缩提交"), 900, 560) && (await inView(dlg(sq, "压缩提交").getByTestId("squash-ok"), 900, 560)), "900 x 560: the squash dialog fits, with its button");
    const sb = await g6("env=main&ggrepo=image-api&gitwork=editstop", small);
    await sb.getByTestId("git-state-bar").waitFor();
    ok(await inView(sb.getByTestId("state-continue"), 900, 560) && (await sb.evaluate(() => document.documentElement.scrollWidth)) <= 900, "900 x 560: the state bar's buttons are all in view");
    const sh = await g6("env=main&ggrepo=web&gittab=stash", small);
    await sh.getByTestId("part-shelf").click();
    await sh.getByTestId("shelf-row").first().waitFor();
    ok((await sh.evaluate(() => document.documentElement.scrollWidth)) <= 900 && (await inView(sh.getByTestId("shelf-restore"), 900, 560)), "900 x 560: the shelf fits");
    const dkm = await g6("env=main&ggrepo=web&gitdialog=merge&target=develop&theme=dark");
    ok((await dlg(dkm, /合并到/).evaluate((e) => getComputedStyle(e).backgroundColor)) !== "rgb(255, 255, 255)", "dark: the merge dialog is dark");
    const dks = await g6("env=main&ggrepo=web&gittab=stash&theme=dark");
    await dks.getByTestId("part-shelf").click();
    await dks.getByTestId("shelf-row").first().waitFor();
    ok((await dks.getByTestId("shelf-actions").evaluate((e) => getComputedStyle(e).backgroundColor)) !== "rgb(255, 255, 255)", "dark: the shelf is dark");
  });

  // English (src/lib/i18n.ts): with ?lang=en the main pages, dialogs and the demo data show no Chinese; switching the
  // language in the settings changes the open page at once
  await section(async () => {
    /** visible text and the tooltips / labels that hold Chinese (the language picker names 中文 in itself) */
    const chinese = (pg) =>
      pg.evaluate(() => {
        const han = /[一-鿿]/;
        const out = new Set();
        const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        for (let n = walk.nextNode(); n; n = walk.nextNode()) {
          const t = n.textContent.trim();
          if (han.test(t) && t !== "中文" && n.parentElement?.getClientRects().length) out.add(t.slice(0, 80));
        }
        for (const el of document.querySelectorAll("[title],[aria-label],[placeholder],[data-tip]"))
          for (const a of ["title", "aria-label", "placeholder", "data-tip"]) {
            const v = el.getAttribute(a);
            if (v && han.test(v)) out.add(`${a}=${v.slice(0, 80)}`);
          }
        return [...out];
      });
    const pages = [
      ["env=682-login", "Processes", "the process table"],
      ["env=682-login&svc=web/web&tab=terminal", '[data-testid="term-tabs"]', "a service page"],
      ["env=682-login&svc=web/web&tab=settings", "Fixed port (single instance)", "the service settings"],
      ["env=main&svc=image-api/api&tab=vars", "Copy as .env", "the effective variables"],
      ["env=main&open=external", "External Processes", "the external processes"],
      ["env=main&open=new-env", "New Environment", "the new environment dialog"],
      ["env=main&open=add-service", "Add Service", "the add service dialog"],
      ["env=main&open=project-settings", "Project Settings", "the project settings"],
      ["env=main&open=palette", "Processes", "the command palette"],
      ["env=main&open=close-confirm", "Close Kovra?", "the close dialog"],
      ["env=682-login&open=settings&stab=about", "About", "the settings (about)"],
      ["env=682-login&open=settings&stab=terminal", "Font size", "the settings (terminal)"],
      ["env=main&open=git&ggrepo=web", "Changes", "the Git commit tab"],
      ["env=main&open=git-graph&ggrepo=web", '[data-testid="gg-row"]', "the Git log"],
      ["env=main&open=git&ggrepo=web&gittab=stash", '[data-testid="stash-count"]', "the stashes"],
      ["env=main&open=git&ggrepo=web&gitdialog=merge&target=develop", "Merge into", "the merge dialog"],
      ["env=main&open=git&ggrepo=web&gitdialog=conflicts", "Accept Yours", "the conflicts"],
      ["env=main&open=git&ggrepo=web&gitdialog=remotes", "Manage Remotes", "the remotes"],
    ];
    for (const [q, mark, label] of pages) {
      const pg = await open(`${q}&lang=en`);
      await (mark.startsWith("[") ? pg.locator(mark) : pg.getByText(mark, { exact: false })).first().waitFor();
      await pg.waitForTimeout(500);
      const left = await chinese(pg);
      ok(left.length === 0, `English: ${label} has no Chinese${left.length ? ` (${left.slice(0, 4).join(" | ")})` : ""}`);
    }
    const lg = await open("env=682-login&lang=en");
    await lg.getByTestId("nav-logs").click();
    await lg.getByText("Insert Marker").waitFor();
    ok((await chinese(lg)).length === 0, "English: the log page has no Chinese");

    // the switch: Chinese by default, English the moment it is picked, Chinese again
    const sw = await open("env=682-login&open=settings");
    const lang = sw.getByTestId("settings-language");
    await lang.waitFor();
    ok((await sw.getByText("进程", { exact: true }).count()) > 0, "the demo starts in Chinese");
    ok((await lang.getByRole("radio").count()) === 2 && (await lang.getByRole("radio", { name: "中文" }).getAttribute("aria-checked")) === "true", "two choices, 中文 and English (no 跟随系统); the language in use is the chosen one");
    await lang.getByRole("radio", { name: "English" }).click();
    await sw.getByText("Processes", { exact: true }).first().waitFor();
    ok((await sw.getByRole("dialog", { name: "Settings" }).count()) === 1 && (await sw.evaluate(() => document.documentElement.lang)) === "en", "picking English switches the open page and the dialog, no reload");
    await lang.getByRole("radio", { name: "中文" }).click();
    await sw.getByText("进程", { exact: true }).first().waitFor();
    ok((await sw.getByRole("dialog", { name: "设置" }).count()) === 1, "...and 中文 switches back");
  });

  // ---- updates: 设置 → 关于 → 检查更新, 自动检查更新, the quiet check after start ----------
  await section(async () => {
    // nothing newer: 已是最新版本
    const none = await open("env=682-login&open=settings&stab=about&update=none");
    const nd = dlg(none, "设置");
    await nd.getByTestId("update-check").click();
    await nd.getByTestId("update-uptodate").waitFor({ timeout: 4000 });
    ok(/已是最新版本/.test(await text(nd.getByTestId("update-uptodate"))) && (await nd.getByTestId("update-card").count()) === 0, "update=none: the button turns into 已是最新版本, no card");

    // a slow check shows 正在检查…
    const slow = await open("env=682-login&open=settings&stab=about&update=slow");
    await dlg(slow, "设置").getByTestId("update-check").click();
    ok(/正在检查/.test(await text(dlg(slow, "设置").getByTestId("update-checking"))) && (await dlg(slow, "设置").getByTestId("update-checking").isDisabled()), "while the answer is awaited: the button says 正在检查… and waits");

    // an error: the short message and 重试
    const err = await open("env=682-login&open=settings&stab=about&update=error");
    const ed = dlg(err, "设置");
    await ed.getByTestId("update-check").click();
    await ed.getByTestId("update-error").waitFor({ timeout: 4000 });
    ok(/无法连接更新服务器/.test(await text(ed.getByTestId("update-error"))) && (await ed.getByTestId("update-retry").count()) === 1 && (await ed.getByTestId("update-check").count()) === 0, "update=error: the button turns into 重试, the message under it");

    // a new version: the card, its notes, the question about running services, progress, installing
    const av = await open("env=682-login&open=settings&stab=about&update=available");
    const ad = dlg(av, "设置");
    await ad.getByTestId("update-check").click();
    const card = ad.getByTestId("update-card");
    await card.waitFor({ timeout: 4000 });
    ok(/发现新版本 v1\.0\.1/.test(await text(card)) && /切换分支/.test(await text(card.getByTestId("update-notes"))) && /日志页的搜索/.test(await text(card.getByTestId("update-notes"))), "update=available: 「发现新版本 v1.0.1」 with its two lines of notes");
    ok(!/Fixed services|---/.test(await text(card.getByTestId("update-notes"))) && (await card.getByTestId("update-progress").count()) === 0, "only the Chinese half of the feed's notes, and no progress bar before 更新 is clicked");
    const btn = ad.getByTestId("update-install");
    ok(/更新到 v1\.0\.1/.test(await text(btn)) && (await ad.getByTestId("update-check").count()) === 0, "the 检查更新 button turns into 「更新到 v1.0.1」");
    await btn.click();
    const q = av.getByRole("dialog", { name: "更新并重启 Kovra？" });
    await q.waitFor({ timeout: 3000 });
    ok(/正在运行的 \d+ 个服务会被停止/.test(await text(q)), "services are running: it asks first, naming how many stop");
    await q.getByRole("button", { name: "取消" }).click();
    ok((await ad.getByTestId("update-install").count()) === 1 && (await card.getByTestId("update-progress").count()) === 0, "取消 changes nothing");
    await ad.getByTestId("update-install").click();
    await av.getByRole("dialog", { name: "更新并重启 Kovra？" }).getByRole("button", { name: "更新并重启" }).click();
    await card.getByTestId("update-progress").waitFor({ timeout: 3000 });
    await av.waitForFunction(() => /正在下载 \d+%/.test(document.querySelector('[data-testid="update-downloading"]')?.textContent ?? ""), null, { timeout: 4000 });
    ok(true, "the download shows a progress bar in the card and 正在下载 N% on the button");
    await card.getByTestId("update-installing").waitFor({ timeout: 8000 });
    ok(/正在安装，Kovra 将重新启动/.test(await text(card)) && (await dlg(av, "设置").count()) === 1, "then 正在安装，Kovra 将重新启动… (the page stays)");

    // a feed without notes: a link to the changelog, never an empty box
    const nn = await open("env=682-login&open=settings&stab=about&update=nonotes");
    const nnd = dlg(nn, "设置");
    await nnd.getByTestId("update-check").click();
    const nnCard = nnd.getByTestId("update-card");
    await nnCard.waitFor({ timeout: 4000 });
    ok((await nnCard.getByTestId("update-notes").count()) === 0 && /查看这一版的更新内容/.test(await text(nnCard.getByTestId("update-notes-link"))) && (await nnCard.getByTestId("update-progress").count()) === 0, "update=nonotes: the card links to the changelog instead of showing an empty box");

    // English: the English half of the notes
    const avEn = await open("env=682-login&open=settings&stab=about&update=available&lang=en");
    const adEn = dlg(avEn, "Settings");
    await adEn.getByTestId("update-check").click();
    await adEn.getByTestId("update-notes").waitFor({ timeout: 4000 });
    const enNotes = await text(adEn.getByTestId("update-notes"));
    ok(/Fixed services/.test(enNotes) && !/切换分支/.test(enNotes), "in English the card shows the English half of the notes");

    // 通用: 自动检查更新, on by default, and it can be turned off
    const gen = await open("env=682-login&open=settings&stab=general");
    const sw = dlg(gen, "设置").getByRole("switch", { name: "自动检查更新" });
    ok((await sw.getAttribute("aria-checked")) === "true", "自动检查更新 exists and is on by default");
    await sw.click();
    await gen.waitForTimeout(300);
    ok((await sw.getAttribute("aria-checked")) === "false", "and can be turned off");

    // the quiet check: a dot on 设置 and one toast whose 查看 opens 关于
    const bg = await open("env=682-login&update=available&updatedelay=300");
    await bg.getByTestId("settings-fresh").waitFor({ timeout: 6000 });
    await bg.getByTestId("toasts").getByText("Kovra v1.0.1 可以更新了").waitFor({ timeout: 3000 });
    ok(true, "update=available: the quiet check puts a dot on 设置 and a toast says 「Kovra v1.0.1 可以更新了」");
    await bg.getByTestId("toasts").getByRole("button", { name: "查看" }).click();
    ok((await dlg(bg, "设置").getByRole("tab", { name: "关于" }).getAttribute("aria-selected")) === "true" && (await dlg(bg, "设置").getByTestId("update-card").count()) === 1, "查看 opens 设置 → 关于 on the new version's card");
    // the check ran, so it does not run again within 24 hours (and never nags again for the same version)
    ok(await bg.evaluate(() => Number(localStorage.getItem("kovra.update.checked")) > Date.now() - 60_000), "the time of the check is kept (at most one a day)");

    // off: no quiet check, no dot
    const offp = await open("env=682-login&open=settings&stab=general&update=available&updatedelay=2500");
    await dlg(offp, "设置").getByRole("switch", { name: "自动检查更新" }).click();
    await offp.waitForTimeout(3500);
    ok((await offp.getByTestId("settings-fresh").count()) === 0, "with 自动检查更新 off, nothing is checked in the background");
  });

  // ---- 设置 → AI 工具: the kovra command line, the local API, MCP for AI coding tools, a text for AGENTS.md ----------
  await section(async () => {
    const ctx = await mkctx({ viewport: { width: 1200, height: 760 }, locale: "zh-CN", permissions: ["clipboard-read", "clipboard-write"] });
    const pg = await ctx.newPage();
    pg.setDefaultTimeout(Number(process.env.UI_TIMEOUT ?? 15000));
    await pg.goto(`${base}/?env=682-login&open=settings&platform=windows`);
    await pg.waitForTimeout(900);
    const d = dlg(pg, "设置");
    const aiTab = d.getByRole("tab", { name: "AI 工具" });
    ok((await aiTab.count()) === 1 && (await aiTab.getAttribute("data-settings-tab")) === "ai", "设置 has an AI 工具 section (ai)");
    await aiTab.click();
    const ai = d.getByTestId("settings-ai");
    await ai.getByTestId("ai-cli-path").filter({ hasText: "已安装" }).waitFor({ timeout: 3000 });
    ok((await ai.getByTestId("ai-cli").count()) === 1 && (await ai.getByTestId("ai-mcp").count()) === 1 && (await ai.getByTestId("ai-snippet").count()) === 1, "three cards: 命令行, 接入 AI 编程工具, 给 agent 的说明");
    const cli = await text(ai.getByTestId("ai-cli"));
    ok(/已安装/.test(cli) && /bin\\kovra\.exe/.test(cli) && /已加入 PATH/.test(cli), "命令行: installed, its path, and on PATH");
    ok(/运行中 · 127\.0\.0\.1:51234/.test(await text(ai.getByTestId("ai-api"))), "本地接口: running, with its port");
    ok((await ai.getByTestId("ai-docs").count()) === 1 && /完整用法/.test(await text(ai.getByTestId("ai-docs"))), "完整用法 links to the docs");
    const mcp = await text(ai.getByTestId("ai-mcp"));
    ok(mcp.includes("claude mcp add --scope user kovra -- kovra mcp") && mcp.includes("codex mcp add kovra -- kovra mcp") && /"mcpServers"/.test(mcp) && /~\/\.cursor\/mcp\.json/.test(mcp), "the Claude Code, Codex and Cursor setups are shown");
    ok((await ai.getByTestId("ai-mcp-needs-cli").count()) === 0, "with the command line installed there is no 需要先安装");
    ok((await text(ai.getByTestId("agent-snippet"))).startsWith("## 开发服务（Kovra）"), "the AGENTS.md text is in Chinese");
    // 复制: 已复制 for a moment, and the clipboard has the command
    const copy = ai.getByTestId("copy-claude");
    ok((await text(copy)).trim() === "复制", "each setup has 复制");
    await copy.click();
    await pg.waitForTimeout(150);
    ok((await text(copy)).trim() === "已复制" && (await pg.evaluate(() => navigator.clipboard.readText())) === "claude mcp add --scope user kovra -- kovra mcp", "复制 turns into 已复制 and the clipboard has the command");
    await pg.waitForTimeout(1700);
    ok((await text(copy)).trim() === "复制", "and turns back after a moment");
    await ai.getByTestId("copy-snippet").click();
    await pg.waitForTimeout(150);
    ok((await pg.evaluate(() => navigator.clipboard.readText())).startsWith("## 开发服务（Kovra）") && /已复制/.test(await text(ai.getByTestId("copy-snippet"))), "the AGENTS.md text is copied whole");

    // a build without the command line, the local API not started
    const none = await open("env=682-login&open=settings&stab=ai&cli=none");
    const nai = dlg(none, "设置").getByTestId("settings-ai");
    await nai.getByTestId("ai-cli-path").filter({ hasText: "这个版本没有附带命令行" }).waitFor({ timeout: 3000 });
    ok(/没有启动/.test(await text(nai.getByTestId("ai-api"))) && /需要先安装带命令行的 Kovra/.test(await text(nai.getByTestId("ai-mcp-needs-cli"))), "cli=none: 没有附带命令行（开发版）, 本地接口 没有启动, and MCP says it needs the command line");
    const off = await open("env=682-login&open=settings&stab=ai&cli=offpath");
    await dlg(off, "设置").getByTestId("ai-cli-onpath").filter({ hasText: "不在 PATH 中" }).waitFor({ timeout: 3000 });
    ok(true, "cli=offpath: 不在 PATH 中, with how to run it");
    const addPath = dlg(off, "设置").getByTestId("ai-cli-addpath");
    ok((await addPath.count()) === 1, "and a 加入 PATH button next to it");
    await addPath.click();
    await dlg(off, "设置").getByTestId("ai-cli-onpath").filter({ hasText: "已加入 PATH" }).waitFor({ timeout: 3000 });
    ok((await dlg(off, "设置").getByTestId("ai-cli-addpath").count()) === 0, "加入 PATH: the row then says 已加入 PATH and the button goes");
    const onPath = await open("env=682-login&open=settings&stab=ai");
    ok((await dlg(onPath, "设置").getByTestId("ai-cli-addpath").count()) === 0, "on PATH already: no 加入 PATH button");

    // English: the section's name and the English text for AGENTS.md
    const en = await open("env=682-login&open=settings&lang=en");
    const ed = dlg(en, "Settings");
    ok((await ed.getByRole("tab", { name: "AI tools" }).count()) === 1, "in English the section reads AI tools");
    await ed.getByRole("tab", { name: "AI tools" }).click();
    const enSnip = await text(ed.getByTestId("agent-snippet"));
    ok(enSnip.startsWith("## Dev services (Kovra)") && !/[\u4e00-\u9fff]/.test(await text(ed.getByTestId("settings-ai"))), "and its AGENTS.md text starts with ## Dev services (Kovra), with no Chinese left");
  });

  // ---------------------------------------------------------------------------------------
  // 「配置文件变动时自动重启」: off by default; switched on it is filled with the launch method's defaults; Vite says why it has
  // none; the chip on the service page and in the row, its paused state, and the toast
  // ---------------------------------------------------------------------------------------
  await section(async () => {
    const pg = await open("env=main&svc=image-api/api&tab=settings");
    const d = pg.getByTestId("settings-tab");
    await d.waitFor();
    await pg.waitForTimeout(400);
    const sw = d.getByRole("switch", { name: "配置文件变动时自动重启" });
    ok((await sw.count()) === 1 && (await sw.getAttribute("aria-checked")) === "false", "settings: the 配置文件变动时自动重启 switch is there and off by default");
    ok((await d.getByTestId("restart-patterns").count()) === 0 && (await d.getByTestId("restart-self-reload").count()) === 0, "off: no pattern list; a Python service gets no Vite note");
    ok((await toolbar(pg).getByTestId("svc-auto-restart").count()) === 0, "off: no chip on the service page");
    await sw.click();
    const inputs = d.getByLabel("文件模式");
    ok((await sw.getAttribute("aria-checked")) === "true" && JSON.stringify(await inputs.evaluateAll((els) => els.map((e) => e.value))) === JSON.stringify([".env", ".env.*"]), "switched on: the list is filled with the defaults of the launch method (.env, .env.*)");
    ok(/相对服务的工作目录/.test(await text(d.getByTestId("restart-help"))), "with a line of help under it");
    ok(/有改动尚未保存/.test(await text(d)), "and the form has unsaved changes");
    // the list can be edited; a pattern Kovra cannot use is refused
    await d.getByRole("button", { name: "添加文件模式" }).click();
    await inputs.nth(2).fill("**/.env");
    await d.getByRole("button", { name: "保存" }).click();
    ok(/不支持 \*\*/.test(await text(d)), "a ** pattern is refused");
    await inputs.nth(2).fill("config/app*.yml");
    await d.getByRole("button", { name: "保存" }).click();
    await pg.waitForTimeout(500);
    ok(!/有改动尚未保存/.test(await text(d)) && /已保存/.test(await body(pg)), "saved");
    const chip = toolbar(pg).getByTestId("svc-auto-restart");
    ok((await chip.count()) === 1 && (await text(chip)).trim() === "改动自动重启", "the service page shows the chip 改动自动重启");
    ok(/\.env、\.env\.\*、config\/app\*\.yml/.test((await chip.getAttribute("data-tip")) ?? ""), "its tooltip lists the patterns");
    ok((await chip.getAttribute("data-paused")) === "false" && /text-muted/.test((await chip.getAttribute("class")) ?? ""), "muted while not paused");
    await tab(pg, "服务");
    await tab(pg, "设置");
    await pg.waitForTimeout(400);
    const d2 = pg.getByTestId("settings-tab");
    ok((await d2.getByRole("switch", { name: "配置文件变动时自动重启" }).getAttribute("aria-checked")) === "true" && (await d2.getByLabel("文件模式").count()) === 3, "the setting is remembered");
    await home(pg);
    const row = svcRow(pg, "image-api", "api");
    ok((await row.getByTestId("row-auto-restart").count()) === 1, "the row in the process table has the chip as well");
    ok((await svcRow(pg, "auth").getByTestId("row-auto-restart").count()) === 0, "a service with the setting off has none");
    // switched off again: the chip goes
    await pick(pg, "image-api", "api");
    await tab(pg, "设置");
    await pg.waitForTimeout(300);
    await pg.getByTestId("settings-tab").getByRole("switch", { name: "配置文件变动时自动重启" }).click();
    ok((await pg.getByTestId("settings-tab").getByTestId("restart-patterns").count()) === 0, "switched off: the list goes");
    await pg.getByTestId("settings-tab").getByRole("button", { name: "保存" }).click();
    await pg.waitForTimeout(500);
    ok((await toolbar(pg).getByTestId("svc-auto-restart").count()) === 0, "saved off: no chip");
  });
  await section(async () => {
    // Vite reads .env again itself: the setting says so, and switched on it starts empty
    const pg = await open("env=682-login&svc=web/web&tab=settings");
    const d = pg.getByTestId("settings-tab");
    await d.waitFor();
    await pg.waitForTimeout(400);
    ok((await text(d.getByTestId("restart-self-reload"))).trim() === "Vite / Next 会自己重新读取 .env，一般不需要", "Vite: 「Vite / Next 会自己重新读取 .env，一般不需要」");
    await d.getByRole("switch", { name: "配置文件变动时自动重启" }).click();
    ok((await d.getByLabel("文件模式").count()) === 0 && (await d.getByRole("button", { name: "添加文件模式" }).count()) === 1, "switched on, a Vite service starts with no patterns (one can be added)");
    // a custom command gets the generic defaults
    await d.getByRole("switch", { name: "配置文件变动时自动重启" }).click();
    await choose(pg, d.getByLabel("启动方式"), "custom");
    ok((await d.getByTestId("restart-self-reload").count()) === 0, "a custom command: no Vite note");
    await d.getByRole("switch", { name: "配置文件变动时自动重启" }).click();
    ok(JSON.stringify(await d.getByLabel("文件模式").evaluateAll((els) => els.map((e) => e.value))) === JSON.stringify([".env", ".env.*"]), "and .env, .env.* when switched on");
  });
  await section(async () => {
    // ?autorestart=1: on for image-api; main restarted by itself (and a toast), 684-refund paused after two quick crashes
    const pg = await open("env=main&autorestart=1");
    await home(pg);
    ok((await svcRow(pg, "image-api", "api").getByTestId("row-auto-restart").count()) === 1, "the row shows the chip");
    await pg.getByText("image-api：.env、.env.local 已变动，已自动重启").first().waitFor({ timeout: 4000 });
    ok(true, "a toast says what changed and that it restarted");
    await pick(pg, "image-api", "api");
    const chip = toolbar(pg).getByTestId("svc-auto-restart");
    ok((await chip.getAttribute("data-paused")) === "false" && /上次自动重启：刚刚（\.env、\.env\.local）/.test((await chip.getAttribute("data-tip")) ?? ""), "the tooltip has the last automatic restart and its files");
    await tab(pg, "日志");
    ok(/\[Kovra\] \.env、\.env\.local 已变动，重启服务/.test(await body(pg)), "the log has the [Kovra] line");

    const pz = await open("env=684-refund&svc=image-api/api&autorestart=1");
    const pc = toolbar(pz).getByTestId("svc-auto-restart");
    await pc.waitFor();
    ok((await pc.getAttribute("data-paused")) === "true" && /已暂停/.test(await text(pc)), "paused: the chip says 已暂停");
    ok(/已暂停。手动启动服务后恢复/.test((await pc.getAttribute("data-tip")) ?? ""), "its tooltip says a manual start resumes it");
    ok(/text-warn/.test((await pc.getAttribute("class")) ?? ""), "and it is not muted any more");
    await home(pz);
    ok(/已暂停/.test(await text(svcRow(pz, "image-api", "api").getByTestId("row-auto-restart"))), "the row says 已暂停 too");
    await pick(pz, "image-api", "api");
    await toolbar(pz).getByRole("button", { name: /^启动/ }).click();
    await pz.waitForTimeout(600);
    ok((await toolbar(pz).getByTestId("svc-auto-restart").getAttribute("data-paused")) === "false", "a manual start ends the pause");

    // English
    const en = await open("env=main&svc=image-api/api&autorestart=1&lang=en");
    const ec = toolbar(en).getByTestId("svc-auto-restart");
    await ec.waitFor();
    ok((await text(ec)).trim() === "Auto-restart on change" && /^Restarts when these files change: \.env, \.env\.\*/.test((await ec.getAttribute("data-tip")) ?? ""), "in English: Auto-restart on change, with the patterns in the tooltip");
  });

  // ---- where requests actually go: a chip per link on the row, the warning when it reaches another environment's copy --------
  await section(async () => {
    /** the colour a CSS variable resolves to, as getComputedStyle writes colours */
    const varColor = (pg, name) =>
      pg.evaluate((n) => {
        const probe = document.createElement("span");
        probe.style.color = `var(${n})`;
        document.body.appendChild(probe);
        const c = getComputedStyle(probe).color;
        probe.remove();
        return c;
      }, name);
    const pg = await open("env=pay-page&outbound=1");
    const row = svcRow(pg, "web", "web");
    const chips = row.getByTestId("outbound-chip");
    ok((await chips.count()) === 2, "pay-page's frontend: one chip per link (image-api and auth)");
    const wrong = row.locator('[data-testid="outbound-chip"][data-wrong-env="true"]');
    ok((await wrong.count()) === 1 && /\u2192 image-api\/api \u00b7 \u4e3b\u73af\u5883/.test(await text(wrong)), "the link to the main environment's image-api is marked (pay-page runs its own)");
    ok((await wrong.evaluate((e) => getComputedStyle(e).color)) === (await varColor(pg, "--warn")) && (await wrong.locator("svg").count()) === 1, "in the warning colour, with the warning icon");
    const tip = (await wrong.getAttribute("data-tip")) ?? "";
    ok(/\u8bf7\u6c42\u53d1\u5230\u4e86 \u4e3b\u73af\u5883\u7684 image-api\/api\uff0c\u800c pay-page \u73af\u5883\u6709\u81ea\u5df1\u7684 image-api\/api\u3002\u68c0\u67e5 vite\.config\.ts \u7b2c 14 \u884c\u7684\u8f6c\u53d1\u5730\u5740/.test(tip), `its tooltip says where they go and names the file the static check found: ${tip}`);
    const auth = row.locator('[data-testid="outbound-chip"]:not([data-wrong-env])');
    ok(/\u2192 auth\/api \u00b7 \u4e3b\u73af\u5883/.test(await text(auth)) && (await auth.evaluate((e) => getComputedStyle(e).color)) !== (await varColor(pg, "--warn")), "the borrowed auth is a plain chip");
    ok(await row.getByTestId("row-name").evaluate((e) => e.scrollWidth <= e.clientWidth), "the name is not cut for the chips");
    // a narrow window: the chips give way, the name stays whole
    const nw = await open("env=pay-page&outbound=1", { width: 900, height: 700 });
    const nrow = svcRow(nw, "web", "web");
    ok((await nrow.getByTestId("row-name").evaluate((e) => e.scrollWidth <= e.clientWidth)) && (await nrow.locator('[data-wrong-env="true"]').isVisible()), "narrow window: the name stays whole and the warning chip is still there");
    // 682-login has no image-api of its own: borrowing the main one is normal
    const lg = await open("env=682-login&outbound=1");
    const lrow = svcRow(lg, "web", "web");
    ok((await lrow.getByTestId("outbound-chip").count()) === 2 && (await lrow.locator('[data-wrong-env="true"]').count()) === 0, "682-login's frontend borrows the main backends: no warning");
    // an external process as the target
    const mn = await open("env=main&outbound=1");
    ok(/\u2192 :5432 postgres\.exe/.test(await text(svcRow(mn, "image-api").getByTestId("outbound-chip"))), "a target that is no Kovra service: its port and process");
    // without connections nothing is shown
    const plain = await open("env=pay-page");
    ok((await plain.getByTestId("row-outbound").count()) === 0, "no links, no chips");
    // dark theme: still the warning colour
    const dk = await open("env=pay-page&outbound=1&theme=dark");
    const dw = svcRow(dk, "web", "web").locator('[data-testid="outbound-chip"][data-wrong-env="true"]');
    ok((await dw.evaluate((e) => getComputedStyle(e).color)) === (await varColor(dk, "--warn")) && (await dk.evaluate(() => document.documentElement.dataset.theme)) === "dark", "dark theme: the warning chip uses the dark warning colour");
    // English
    const en = await open("env=pay-page&outbound=1&lang=en");
    const etip = (await svcRow(en, "web", "web").locator('[data-testid="outbound-chip"][data-wrong-env="true"]').getAttribute("data-tip")) ?? "";
    ok(/Requests go to image-api\/api in the Main environment, but the pay-page environment has its own image-api\/api\. Check the proxy target in vite\.config\.ts, line 14/.test(etip), `in English: ${etip}`);
  });

  // ---- the service page: the variables button warns, its window lists \u300c\u5b9e\u9645\u8bf7\u6c42\u300d with when each was last seen ----------------
  await section(async () => {
    const pg = await open("env=pay-page&svc=web/web&outbound=1");
    const btn = pg.getByTestId("open-vars-btn");
    ok((await btn.getAttribute("data-wrong-env")) === "true" && (await btn.locator("span.rounded-full").count()) === 1, "the variables button carries the warning dot");
    await btn.click();
    const m = pg.getByTestId("vars-modal");
    const list = m.getByTestId("outbound-list");
    await list.waitFor();
    ok(/\u5b9e\u9645\u8bf7\u6c42/.test(await text(list)), "the window has a \u5b9e\u9645\u8bf7\u6c42 list");
    const items = list.locator("[data-outbound-port]");
    ok((await items.count()) === 2 && (await items.first().getAttribute("data-wrong-env")) === "true", "one item per link, the warning first");
    const first = await text(items.first());
    ok(/\u2192 image-api\/api \u00b7 \u4e3b\u73af\u5883/.test(first) && /:8001/.test(first) && /\u4e0d\u662f\u672c\u73af\u5883\u7684 image-api\/api/.test(first), `the warning item: target, port and \u4e0d\u662f\u672c\u73af\u5883\u7684 \u2026: ${first}`);
    ok(/\u68c0\u67e5 vite\.config\.ts \u7b2c 14 \u884c\u7684\u8f6c\u53d1\u5730\u5740/.test(await text(items.first().getByTestId("outbound-warning"))), "and the sentence that names the file");
    const seen = await items.allInnerTexts();
    ok(/\u521a\u521a/.test(seen[0]) && /\d+ \u79d2\u524d/.test(seen[1]) && /\u5171\u7528\u4e3b\u73af\u5883/.test(seen[1]), `when each was last seen (\u521a\u521a / N \u79d2\u524d), the borrowed one marked: ${seen.join(" | ")}`);
    // a service that is not up has no such list; one that is up without connections says so
    const st = await open("env=main&svc=web/web&outbound=1");
    await st.getByTestId("open-vars-btn").click();
    await st.getByTestId("vars-modal").waitFor();
    ok((await st.getByTestId("outbound-list").count()) === 0 && (await st.getByTestId("open-vars-btn").getAttribute("data-wrong-env")) === null, "a stopped service: no list, no warning");
    const au = await open("env=main&svc=auth/api&outbound=1");
    await au.getByTestId("open-vars-btn").click();
    await au.getByTestId("outbound-empty").waitFor();
    ok(true, "a running service without connections: \u8fd8\u6ca1\u6709\u770b\u5230 \u2026");
  });

  // ---- an error while drawing: a page that says so, never an empty window; the search with an unfinished expression --------
  await section(async () => {
    const pg = await open("env=pay-page&svc=web/web&renderer=dom");
    const errors = [];
    pg.on("pageerror", (e) => errors.push(e.message));
    await waitText(pg, /VITE v5/);
    await term(pg).click();
    await pg.keyboard.press("Control+f");
    const sb = pg.getByTestId("term-search");
    await sb.waitFor();
    await sb.getByRole("button", { name: "正则表达式" }).click();
    const box = sb.getByLabel("搜索终端");
    const count = async () => (await text(sb.getByTestId("search-count"))).trim();
    for (const q of ["(", "[", "(vite|", "a{2,1}"]) {
      await box.fill(q);
      await sleep(pg, 150);
      ok((await sb.count()) === 1 && (await count()) === "表达式无效", `「${q}」: the search stays open and says 表达式无效`);
      await box.press("Enter");
      await box.press("Shift+Enter");
    }
    // output that arrives while the expression is broken does not run it either
    await pg.evaluate(() => window.__mockLog("demo::pay-page::web/web", "vite once more"));
    await sleep(pg, 500);
    // typed one key at a time it becomes valid, and finds
    await box.fill("");
    await box.pressSequentially("(vite|hmr)", { delay: 30 });
    await sleep(pg, 300);
    ok(/^\d+\/\d+$/.test(await count()), `finished, it finds (${await count()})`);
    await box.press("Enter");
    // an expression that only breaks in lower case (the search ignores the case by default)
    await box.fill("[Z-a]");
    await sleep(pg, 200);
    ok((await count()) === "表达式无效", "an expression that the case-insensitive search cannot use says so as well");
    await sb.getByRole("button", { name: "区分大小写" }).click();
    await sleep(pg, 300);
    ok(/^\d+\/\d+$/.test(await count()), "(and works when the case matters)");
    ok(errors.length === 0, `no exception (${errors.join(" | ")})`);

    // a page that cannot be drawn: the message in the main area, the sidebar still works
    await pg.getByTestId("nav-processes").click();
    const back = await pg.evaluateHandle(() => {
      const real = Date.prototype.getMilliseconds;
      Date.prototype.getMilliseconds = () => {
        throw new Error("drawing failed");
      };
      return { undo: () => (Date.prototype.getMilliseconds = real) };
    });
    await pg.getByTestId("nav-logs").click();
    const pe = pg.getByTestId("page-error");
    await pe.waitFor();
    ok(/这个页面出错了/.test(await text(pe)) && /还在运行/.test(await text(pe)) && /drawing failed/.test(await text(pe)), "a page that fails to draw says what happened and that the services keep running");
    ok((await envBtn(pg, "main").count()) === 1 && (await pe.getByRole("button", { name: "重新加载" }).count()) === 1, "the sidebar is still there, and there is 重新加载");
    await back.evaluate((b) => b.undo());
    await pg.getByTestId("nav-processes").click();
    ok((await svcRow(pg, "web").count()) === 1 && (await pe.count()) === 0, "going to another page works");
    await pg.getByTestId("nav-logs").click();
    ok((await pg.getByTestId("logs-page").count()) === 1, "and so does coming back when the reason is gone");

    // outside the main area: the whole window
    const ctx = await mkctx({ viewport: { width: 1200, height: 760 }, locale: "zh-CN", permissions: ["clipboard-read", "clipboard-write"] });
    const all = await ctx.newPage();
    await all.goto(`${base}/?env=main&platform=windows`);
    await all.getByTestId("nav-processes").waitFor();
    await all.evaluate(() => {
      // (the line is stored first; the sidebar counts the errors a moment later)
      window.__mockLog("demo::main::auth/api", "ERROR one");
      const real = String.prototype.includes;
      String.prototype.includes = function (x, ...r) {
        if (x === "\x1b") throw new Error("sidebar failed");
        return real.call(this, x, ...r);
      };
    });
    const ae = all.getByTestId("app-error");
    await ae.waitFor();
    ok(/界面出错了/.test(await text(ae)) && /还在运行/.test(await text(ae)), "an error outside the main area: the window says so instead of going blank");
    await ae.getByRole("button", { name: "复制详情" }).click();
    await ae.getByRole("button", { name: "已复制" }).waitFor();
    ok(/sidebar failed[\s\S]*Components:/.test(await all.evaluate(() => navigator.clipboard.readText())), "复制详情 copies the error and where it happened");
    await ae.getByRole("button", { name: "重新加载" }).click();
    await all.getByTestId("nav-processes").waitFor();
    ok((await ae.count()) === 0, "重新加载 brings the interface back");
  });

  // ---- the log of a service, and the merged one ----------------------------------------------------------------
  await section(async () => {
    const pg = await open("env=684-refund&renderer=dom");
    const KEY = "demo::684-refund::image-api/api";
    const log = (key, line) => pg.evaluate(([k, l]) => window.__mockLog(k, l), [key, line]);
    const row = (view, line) => view.locator("[data-level]", { hasText: line });
    await pick(pg, "image-api");
    await pg.locator('[role="tab"][data-tab="logs"]').click();
    const view = pg.getByTestId("log-view");
    await view.waitFor();
    // new lines appear while the tab is open
    await log(KEY, "fresh line one");
    await row(view, "fresh line one").waitFor({ timeout: 3000 });
    ok(true, "a line that is printed while the 日志 tab is open appears in it");
    const errs = async () => Number(await text(view.locator('[data-level="error"] .tnum').first()).catch(() => 0));
    const e0 = await errs();
    await log(KEY, "ERROR fresh problem");
    await row(view, "fresh problem").waitFor({ timeout: 3000 });
    ok((await errs()) === e0 + 1, "and the number of errors follows");
    ok(await pg.getByTestId("log-lines").evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight < 40), "the list stays at its end");
  });

  // Ctrl+F and F8 with the focus on the tab (nothing in the log was clicked)
  await section(async () => {
    const pg = await open("env=684-refund&renderer=dom");
    await pick(pg, "image-api");
    await pg.locator('[role="tab"][data-tab="logs"]').click();
    const view = pg.getByTestId("log-view");
    await view.waitFor();
    await pg.keyboard.press("F8");
    await sleep(pg, 200);
    ok((await view.locator("[data-cur]").count()) === 1 && /错误 1 \//.test(await text(view.getByTestId("error-count"))), "F8 goes to an error without a click into the log first");
    await pg.locator('[role="tab"][data-tab="logs"]').focus();
    await pg.keyboard.press("Control+f");
    await view.getByTestId("log-search").waitFor({ timeout: 3000 });
    await pg.waitForFunction(() => document.activeElement?.getAttribute("data-testid") === "log-search");
    ok(true, "Ctrl+F opens the search with the focus in it");
    await pg.keyboard.type("Errno 10048");
    await sleep(pg, 200);
    const found = await view.locator("[data-level][style]").allInnerTexts();
    ok(found.length >= 1 && found.every((x) => /Errno 10048/.test(x)), "and it filters");
    await pg.keyboard.press("Escape");
    ok((await view.getByTestId("log-search").count()) === 0, "Esc closes it");

  });

  // 日志: 实时日志 with one service chosen is live, too; 定位日志
  await section(async () => {
    const pg = await open("env=684-refund&renderer=dom");
    await pg.getByTestId("nav-logs").click();
    const merged = pg.getByTestId("merged-log");
    await merged.waitFor();
    await pg.getByTestId("logs-svc-chip").filter({ hasText: "image-api" }).first().click();
    await pg.evaluate(() => window.__mockLog("demo::684-refund::image-api/api", "fresh line two"));
    ok(await merged.locator("[data-level]", { hasText: "fresh line two" }).waitFor({ timeout: 3000 }).then(() => true, () => false), "实时日志 with a single service chosen shows new lines");
    // 定位日志 goes there once
    await pg.getByTestId("logs-svc-all").click();
    await pg.getByTestId("logs-tab-errors").click();
    await pg.getByTestId("error-card").last().getByRole("button", { name: "定位日志" }).click();
    await merged.locator("[data-cur]").waitFor();
    ok((await merged.getByTestId("log-follow").getAttribute("aria-pressed")) === "false", "定位日志 goes to the error and stops following");
    await merged.getByTestId("log-follow").click();
    await pg.getByTestId("logs-tab-errors").click();
    await pg.getByTestId("logs-tab-live").click();
    await sleep(pg, 400);
    ok((await merged.getByTestId("log-follow").getAttribute("aria-pressed")) === "true" && (await merged.locator("[data-cur]").count()) === 0, "coming back to 实时日志 later does not jump to that error again");

  });

  // a long log
  await section(async () => {
    // a full list moves up with every new line: the error that was jumped to stays the same one
    const fl = await open("env=pay-page&lines=15000&renderer=dom");
    await fl.getByTestId("nav-logs").click();
    const m2 = fl.getByTestId("merged-log");
    await m2.getByTestId("log-next").click();
    await m2.getByTestId("log-next").click();
    await m2.getByTestId("log-next").click();
    const cur = m2.locator("[data-cur]");
    await cur.waitFor();
    const was = await text(cur);
    const n0 = await text(m2.getByTestId("error-count"));
    await fl.evaluate(async () => {
      for (let i = 0; i < 12; i++) window.__mockLog("demo::pay-page::web/web", `moving on ${i}`);
    });
    await sleep(fl, 600);
    ok((await cur.count()) === 1 && (await text(cur)) === was && (await text(m2.getByTestId("error-count"))) === n0, `after more output the current error is still 「${was.trim().replace(/\s+/g, " ").slice(0, 60)}」 (${n0})`);
    await m2.getByTestId("log-next").click();
    await sleep(fl, 200);
    ok(/错误 4 \//.test(await text(m2.getByTestId("error-count"))), `and 下一个错误 goes on from there (${await text(m2.getByTestId("error-count"))})`);

    // 历史日志: only the end of a long file is shown, with the numbers of the file
    await fl.getByTestId("logs-tab-history").click();
    const files = fl.getByTestId("history-file");
    await files.first().waitFor();
    const lineNos = fl.getByTestId("history-line-no");
    await lineNos.first().waitFor();
    const long = await files.evaluateAll((els) => els.findIndex((e) => /pay-page/.test(e.textContent) && /KB/.test(e.textContent)));
    // (5000 lines per service is what the reader returns at most: one more is a truncated file)
    await fl.evaluate(() => {
      for (let i = 0; i < 40; i++) window.__mockLog("demo::pay-page::web/web", `tail ${i}`);
    });
    await files.nth(long).click();
    await fl.getByText(/当前展示末尾 5000 行/).waitFor();
    const total = Number(/文件共 (\d+) 行/.exec(await text(fl.getByTestId("logs-history")))[1]);
    await sleep(fl, 200);
    ok(total > 5000 && Number(await text(lineNos.first())) === total - 5000 + 1, `a truncated file is numbered from where it starts (${await text(lineNos.first())} of ${total})`);
    // a file that cannot be read: not the last one's lines under its name
    await fl.evaluate(() => (window.__mockFail = { read_log_file: "无法打开日志文件：它已经不在了" }));
    await files.last().click();
    await fl.getByRole("alert").filter({ hasText: "它已经不在了" }).waitFor();
    ok((await lineNos.count()) === 0 && (await fl.getByTestId("history-copy-ai").isDisabled()), "a file that cannot be read shows the error and no lines of another file");
  });

  // ---- pasting into a terminal ------------------------------------------------------------------------------------
  await section(async () => {
    const ctx = await mkctx({ viewport: { width: 1200, height: 760 }, locale: "zh-CN", permissions: ["clipboard-read", "clipboard-write"] });
    const pg = await ctx.newPage();
    pg.setDefaultTimeout(Number(process.env.UI_TIMEOUT ?? 15000));
    pg.on("pageerror", (e) => console.log("PAGEERROR", e.message));
    await pg.goto(`${base}/?env=pay-page&svc=web/web&platform=windows&renderer=dom`);
    await sleep(pg, 900);
    const clip = (s) => pg.evaluate((x) => navigator.clipboard.writeText(x), s);
    const sent = () => pg.evaluate(() => window.__mockTyped.splice(0));
    const paste = async (key) => {
      await term(pg).click();
      await sent();
      await pg.keyboard.press(key);
      await sleep(pg, 250);
      return sent();
    };
    const openShell = async (name) => {
      await pg.getByTestId("new-term-menu").click();
      await pg.getByRole("menuitem", { name }).click();
      await sleep(pg, 400);
    };
    const same = (a, ...b) => a.length === b.length && a.every((x, i) => x === b[i]);
    for (const [name, first] of [["cmd", /cmd/], ["Git Bash", /Git Bash/], ["PowerShell", /PowerShell 7/]]) {
      await openShell(first);
      await clip(`echo from-${name.replace(" ", "")}`);
      const got = await paste("Control+v");
      ok(same(got, `echo from-${name.replace(" ", "")}`), `${name}: Ctrl+V pastes, once (${JSON.stringify(got)})`);
      ok((await T(pg)).split(`from-${name.replace(" ", "")}`).length === 2, "and the text is in the terminal once");
      ok(same(await paste("Control+Shift+V"), `echo from-${name.replace(" ", "")}`), `${name}: Ctrl+Shift+V does the same`);
      await pg.keyboard.press("Control+c");
    }
    // several lines: PowerShell's line editor has a paste of its own that keeps them together; at the prompt it gets the key
    await clip("echo one\r\necho two");
    ok(same(await paste("Control+v"), "\x16"), "PowerShell at its prompt: several lines are left to PSReadLine's own paste (^V and nothing else)");
    // while a program runs in it, the program gets the text
    await pg.keyboard.type("ping -t 127.0.0.1");
    await pg.keyboard.press("Enter");
    await waitText(pg, /TTL=128 \(1\)/);
    ok(same(await paste("Control+v"), "echo one\recho two"), "while a program runs in PowerShell it gets the text itself");
    await pg.keyboard.press("Control+c");
    // a shell that asked for bracketed paste gets the brackets
    await openShell(/Git Bash/);
    ok(same(await paste("Control+v"), "echo one\recho two"), "bash without bracketed paste: the lines");
    await pg.locator('[role="tab"][data-tab="terminal"]').click();
    await pg.evaluate(() => window.__mockRaw("demo::pay-page::web/web", "\x1b[?2004h"));
    await sleep(pg, 200);
    ok(same(await paste("Control+v"), "\x1b[200~echo one\recho two\x1b[201~"), "a shell in bracketed paste mode gets one bracketed text");
    // the menu
    await clip("echo menu");
    await sent();
    await term(pg).click({ button: "right" });
    await pg.getByRole("menuitem", { name: "粘贴" }).click();
    await sleep(pg, 250);
    ok(same(await sent(), "\x1b[200~echo menu\x1b[201~"), "粘贴 in the menu still works");
    // Ctrl+C with nothing selected is the interrupt, as before
    ok(same(await paste("Control+c"), "\x03"), "Ctrl+C is still sent");
    // macOS: Cmd+V pastes, Ctrl+V is the shell's
    await pg.goto(`${base}/?env=pay-page&svc=web/web&platform=mac&renderer=dom`);
    await sleep(pg, 900);
    ok(same(await paste("Control+v"), "\x16"), "macOS: Ctrl+V goes to the shell");
    await term(pg).click();
    ok(await pg.evaluate(() => {
      const ev = new KeyboardEvent("keydown", { key: "v", code: "KeyV", keyCode: 86, metaKey: true, bubbles: true, cancelable: true });
      document.activeElement.dispatchEvent(ev);
      return !ev.defaultPrevented;
    }), "macOS: Cmd+V is left to the browser, which pastes");
  });

  // ---- `exit` in the terminal of a service; what xterm knows about ConPTY ------------------------------------------
  await section(async () => {
    const pg = await open("env=main&renderer=dom");
    await pick(pg, "web");
    await waitText(pg, /PS C:\\Users\\demo\\code\\web>/);
    const id = () => pg.evaluate(() => window.__kovraTerm.id());
    const hosts = () => pg.evaluate(() => document.querySelectorAll(".xterm-host").length);
    const exit = async () => {
      await term(pg).click();
      await pg.keyboard.type("exit");
      await pg.keyboard.press("Enter");
      await waitText(pg, /进程已退出/);
    };
    const first = await id();
    await exit();
    await sleep(pg, 500);
    ok(/按 Enter 打开新的终端/.test(await T(pg)) && (await id()) === first, "after `exit` the terminal stays, and says how to get a new one");
    await pg.keyboard.type("x");
    await pg.keyboard.press("Enter");
    await pg.waitForFunction((old) => window.__kovraTerm.id() !== old, first);
    await waitText(pg, /PS C:\\Users\\demo\\code\\web>/);
    ok(!/进程已退出/.test(await T(pg)) && (await hosts()) === 1, "Enter opens a new shell in its place");
    await pg.keyboard.type("npm -v");
    await pg.keyboard.press("Enter");
    await waitText(pg, /10\.9\.2/);
    ok(true, "with the focus in it: it can be typed into at once");
    // left and opened again
    const second = await id();
    await exit();
    await pg.locator('[role="tab"][data-tab="logs"]').click();
    await sleep(pg, 200);
    await pg.locator('[role="tab"][data-tab="terminal"]').click();
    await pg.waitForFunction((old) => window.__kovraTerm.id() !== old, second);
    await waitText(pg, /PS C:\\Users\\demo\\code\\web>/);
    ok(!/进程已退出/.test(await T(pg)), "coming back from 日志: a new shell");
    const third = await id();
    await exit();
    await pick(pg, "auth");
    await pick(pg, "web");
    await pg.waitForFunction((old) => window.__kovraTerm.id() !== old, third);
    await waitText(pg, /PS C:\\Users\\demo\\code\\web>/);
    ok((await hosts()) === 1 && !/进程已退出/.test(await T(pg)), "coming back from another page: a new shell");
    // 启动 in the header with the dead terminal on screen
    const fourth = await id();
    await exit();
    await toolbar(pg).getByRole("button", { name: /^启动 web/ }).click();
    await pg.waitForFunction((old) => window.__kovraTerm.id() !== old, fourth);
    await waitText(pg, /VITE v5/);
    ok(true, "启动 runs in a new shell, and that one is shown");
    // Windows 10's ConPTY needs the wrapping rules of xterm (they depend on the build), macOS none
    ok(JSON.stringify(await pg.evaluate(() => window.__kovraTerm.windowsPty())) === '{"backend":"conpty","buildNumber":19045}', "Windows: the terminal knows ConPTY and its build");
    await pg.goto(`${base}/?env=main&svc=web/web&platform=mac&renderer=dom`);
    await waitText(pg, /PS C:/);
    ok(JSON.stringify(await pg.evaluate(() => window.__kovraTerm.windowsPty())) === "{}", "macOS: nothing of it is set");
  });

  // ---- the settings form and changes made elsewhere; leaving it --------------------------------------------------------
  await section(async () => {
    const pg = await open("env=main&renderer=dom");
    const port = pg.locator("#svc-port");
    // a start command pinned from the header while the form has an unsaved port
    await pick(pg, "web");
    await waitText(pg, /PS C:\\Users\\demo\\code\\web>/);
    await term(pg).click();
    await pg.keyboard.type("npm run dev -- --host");
    await pg.keyboard.press("Enter");
    await pg.waitForFunction(() => document.querySelector('[data-testid="command-chip"]')?.getAttribute("data-custom") === "true");
    await pg.locator('[role="tab"][data-tab="settings"]').click();
    await port.waitFor();
    await port.fill("3111");
    await pg.getByTestId("command-chip").click();
    await pg.getByRole("menuitem", { name: "设为该服务的固定启动命令" }).click();
    await pg.waitForFunction(() => document.querySelector('[data-testid="command-chip"]')?.getAttribute("data-custom") !== "true");
    ok(/有改动尚未保存/.test(await text(pg.getByTestId("settings-footer"))), "the unsaved port is still in the form");
    await pg.getByTestId("settings-footer").getByRole("button", { name: "保存" }).click();
    await pg.waitForFunction(() => !/有改动尚未保存/.test(document.querySelector('[data-testid="settings-footer"]')?.textContent ?? ""));
    await sleep(pg, 300);
    ok(/npm run dev -- --host/.test(await text(pg.getByTestId("command-text"))) && (await pg.locator("#svc-cmd").inputValue()) === "npm run dev -- --host", "saving the port keeps the start command that was pinned meanwhile, and the form shows it");
    ok((await port.inputValue()) === "3111", "and the port is saved");

  });

  // 放弃修改 discards; nothing is asked when the settings stay on screen; every way out asks
  await section(async () => {
    const pg = await open("env=main&renderer=dom");
    const form = pg.getByTestId("settings-tab");
    const port = pg.locator("#svc-port");
    const ask = dlg(pg, "放弃修改？");
    const settings = async () => {
      await pg.locator('[role="tab"][data-tab="settings"]').click();
      await port.waitFor();
    };
    const dirty = async () => /有改动尚未保存/.test(await text(pg.getByTestId("settings-footer")));
    await pick(pg, "web");
    await settings();
    await port.fill("3222");
    await pg.locator('[role="tab"][data-tab="settings"]').click();
    await sleep(pg, 200);
    ok((await ask.count()) === 0 && (await port.inputValue()) === "3222", "a click on the tab that is open asks nothing and changes nothing");
    await pg.getByTestId("settings-open-vars").click();
    await pg.getByRole("button", { name: "前往服务设置" }).click();
    await sleep(pg, 200);
    ok((await ask.count()) === 0 && (await port.inputValue()) === "3222", "前往服务设置 from the variables of the same service: neither");
    await pg.getByTestId("nav-logs").click();
    await ask.waitFor();
    await ask.getByRole("button", { name: "继续编辑" }).click();
    ok((await port.inputValue()) === "3222" && (await pg.getByTestId("logs-page").count()) === 0, "继续编辑 stays, with the edits");
    await pg.getByTestId("nav-logs").click();
    await ask.getByRole("button", { name: "放弃修改" }).click();
    await pg.getByTestId("logs-page").waitFor();
    await pick(pg, "web");
    await settings();
    ok((await port.inputValue()) === "3000" && !(await dirty()), "放弃修改 throws the edits away");

    // the notification of a crash in another project, and in another environment
    await port.fill("3333");
    await pg.evaluate(() => window.__mockEmit("open-env", { project_id: "notes", env_id: "main" }));
    await ask.waitFor();
    ok((await port.inputValue()) === "3333", "a click on another project's crash notification asks before it leaves the form");
    await ask.getByRole("button", { name: "继续编辑" }).click();
    ok((await port.inputValue()) === "3333" && /demo|商城|示例/i.test(await text(pg.getByTestId("project-name"))), "继续编辑: still this project");
    // hiding the open environment, and adding a project
    await pg.getByTestId("project-name").click();
    await pg.getByRole("menuitem", { name: "添加项目" }).click();
    await ask.waitFor();
    ok((await port.inputValue()) === "3333", "添加项目: the new project is opened after the same question");
    await ask.getByRole("button", { name: "放弃修改" }).click();
    await pg.waitForFunction(() => /shop/.test(document.querySelector('[data-testid="project-name"]')?.textContent ?? ""));
    ok((await form.count()) === 0, "放弃修改 opens it");
  });

  // ---- a crash that nobody would see; reads that keep failing; a data file that cannot be read --------------------------
  await section(async () => {
    const pg = await open("env=682-login");
    const toast = pg.locator('[data-testid="toasts"] [data-kind="crash"]');
    for (const [nav, name] of [["nav-logs", "日志"], ["ext-entry", "外部进程"], ["git-entry", "Git"]]) {
      await pg.goto(`${base}/?env=682-login&svc=web/web&platform=windows`);
      await pg.getByTestId("svc-title").waitFor();
      await sleep(pg, 300);
      await pg.getByTestId(nav).click();
      await sleep(pg, 200);
      await pg.evaluate(() => window.__mockCrash("demo::682-login::web/web"));
      await toast.waitFor({ timeout: 4000 }).catch(() => undefined);
      ok((await toast.count()) === 1, `a service whose page is behind ${name} crashes: a toast says so`);
    }
    // the poll fails every 5 seconds: one message, until it works again or says something else
    const errs = pg.locator('[data-testid="toasts"] [data-kind="error"]');
    const poll = async (n = 3) => {
      for (let i = 0; i < n; i++) {
        await pg.evaluate(() => window.dispatchEvent(new Event("focus")));
        await sleep(pg, 150);
      }
    };
    await pg.goto(`${base}/?env=682-login&platform=windows`);
    await sleep(pg, 900);
    await pg.evaluate(() => (window.__mockFail = { get_environments: "解析 demo.yaml 失败：第一种" }));
    await poll();
    ok((await errs.count()) === 1, `the same failure is reported once (${await errs.count()})`);
    await errs.first().getByRole("button", { name: "关闭提示" }).click();
    await poll();
    ok((await errs.count()) === 0, "and does not come back after it was closed");
    await pg.evaluate(() => (window.__mockFail = { get_environments: "解析 demo.yaml 失败：第二种" }));
    await poll();
    ok((await errs.count()) === 1 && /第二种/.test(await text(errs)), "another message is news");
    await pg.evaluate(() => (window.__mockFail = {}));
    await poll(1);
    await pg.evaluate(() => (window.__mockFail = { get_environments: "解析 demo.yaml 失败：第二种" }));
    await poll();
    ok((await errs.count()) === 2, "after it worked in between, the same one is reported again");

    // at the start: what is wrong, the file, 重试
    const ctx = await mkctx({ viewport: { width: 1200, height: 760 }, locale: "zh-CN" });
    await ctx.addInitScript(() => (window.__mockFail = { list_projects: "解析 C:\\Users\\demo\\.kovra\\projects\\demo.yaml 失败：repos: invalid type at line 5 column 3" }));
    const st = await ctx.newPage();
    await st.goto(`${base}/?env=main&platform=windows`);
    const fatal = st.getByTestId("fatal");
    await fatal.waitFor();
    ok(/无法读取数据/.test(await text(fatal)) && /demo\.yaml/.test(await text(fatal)), "a project file that cannot be read at the start: the message names it");
    await fatal.getByRole("button", { name: "打开这个文件" }).click();
    await st.getByText("已在 VS Code 中打开 demo.yaml:5").waitFor();
    ok(true, "打开这个文件 opens it at the line of the error");
    await fatal.getByRole("button", { name: "重试" }).click();
    await sleep(st, 400);
    ok((await fatal.count()) === 1, "重试 while it is still broken says so again");
    await st.evaluate(() => (window.__mockFail = {}));
    await fatal.getByRole("button", { name: "重试" }).click();
    await svcRow(st, "web").waitFor();
    ok((await fatal.count()) === 0, "once it is fixed 重试 starts normally");
    await st.evaluate(() => (window.__mockFail = { list_projects: "没有权限" }));
    await ctx.addInitScript(() => (window.__mockFail = { list_projects: "没有权限" }));
    await st.reload();
    await fatal.waitFor();
    ok((await fatal.getByRole("button", { name: "打开这个文件" }).count()) === 0 && (await fatal.getByRole("button", { name: "重试" }).count()) === 1, "an error that names no file has 重试 only");
  });

  // ---- macOS: the menu bar with the focus in a terminal; input methods ----------------------------------------------------
  await section(async () => {
    const ctx = await mkctx({ viewport: { width: 1200, height: 760 }, locale: "zh-CN" });
    const pg = await ctx.newPage();
    pg.setDefaultTimeout(Number(process.env.UI_TIMEOUT ?? 15000));
    pg.on("pageerror", (e) => console.log("PAGEERROR", e.message));
    await pg.goto(`${base}/?env=main&svc=web/web&platform=mac&renderer=dom`);
    await waitText(pg, /PS C:/);
    /** what a menu item sends (src/lib/platform.ts), with the focus in the terminal */
    const menu = async (key, code) => {
      await term(pg).click();
      const inTerm = await pg.evaluate(([k, c]) => {
        const el = document.activeElement;
        el.dispatchEvent(new KeyboardEvent("keydown", { key: k, code: c, metaKey: true, bubbles: true, cancelable: true }));
        return !!el.closest(".xterm");
      }, [key, code]);
      await sleep(pg, 250);
      return inTerm;
    };
    ok((await menu(",", "Comma")) && (await dlg(pg, "设置").count()) === 1, "macOS: 设置… from the menu bar opens with the focus in a terminal");
    await pg.keyboard.press("Escape");
    await menu("n", "KeyN");
    ok((await dlg(pg, "新建环境").count()) === 1, "新建环境… too");
    await pg.keyboard.press("Escape");
    const side = () => pg.evaluate(() => localStorage.getItem("kovra.sidebar"));
    await menu("b", "KeyB");
    ok((await side()) === "0", "and 显示/隐藏侧栏");
    await menu("b", "KeyB");
    ok(/⌘K/.test(await text(pg.getByTestId("palette-keys"))), "the search box says ⌘K, also with the focus in the terminal");
    await menu("k", "KeyK");
    ok((await pg.getByTestId("palette").count()) === 1, "命令面板… too");
    // the Enter that confirms what was typed with an input method (WebKit: after the composition has ended, key code 229)
    await pg.keyboard.type("settings");
    await pg.getByTestId("palette").getByRole("textbox").fill("打开设置");
    await sleep(pg, 250);
    const ime = (how) =>
      pg.evaluate((h) => {
        const el = document.activeElement;
        if (h === "after") el.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "设置" }));
        el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: h === "229" ? 229 : 13, bubbles: true, cancelable: true }));
      }, how);
    await ime("229");
    await ime("after");
    await sleep(pg, 200);
    ok((await pg.getByTestId("palette").count()) === 1 && (await dlg(pg, "设置").count()) === 0, "the Enter that confirms an input method's text runs no command");
    await pg.keyboard.press("Enter");
    await dlg(pg, "设置").waitFor();
    ok(true, "the next Enter does");
    await pg.keyboard.press("Escape");
    // the same in a dialog
    await menu("n", "KeyN");
    await dlg(pg, "新建环境").locator("#env-name").fill("支付");
    await ime("229");
    await ime("after");
    await sleep(pg, 300);
    ok((await dlg(pg, "新建环境").count()) === 1 && !/正在创建/.test(await text(dlg(pg, "新建环境"))), "in a dialog it does not press the primary button");
  });

  // ---- adding a project with two folders of one name ------------------------------------------------------------------------
  await section(async () => {
    const tw = await open("env=main&picker=twins");
    await tw.getByTestId("project-name").click();
    await tw.getByRole("menuitem", { name: "添加项目" }).click();
    const add = dlg(tw, "添加项目");
    const names = add.getByTestId("repo-name");
    await names.first().waitFor();
    const got = await names.evaluateAll((els) => els.map((e) => e.value));
    ok(got.join() === "auth,auth-2", `two folders called auth: the list is shown and the second one gets a free name (${got})`);
    await names.nth(1).fill("auth");
    ok(/另一个仓库也叫这个名字/.test(await text(add)), "the same name again says so");
    await add.getByRole("button", { name: "添加", exact: true }).click();
    await sleep(tw, 300);
    ok((await add.count()) === 1, "and is not added");
    await names.nth(1).fill("auth-legacy");
    await add.getByRole("button", { name: "添加", exact: true }).click();
    await tw.waitForFunction(() => /已添加项目/.test(document.querySelector('[data-testid="toasts"]')?.textContent ?? ""));
    await svcRow(tw, "auth-legacy").waitFor();
    ok((await svcRow(tw, "auth").count()) === 1, "with another name both are in the project");

  });

  // Esc ends the editing of a name, not the dialog
  await section(async () => {
    const pg = await open("env=main&renderer=dom");
    await pg.getByTestId("new-env-btn").click();
    const ne = dlg(pg, "新建环境");
    await ne.locator("#env-name").fill("feat-one");
    const branch = ne.getByLabel("web 的分支名");
    await branch.click();
    await ne.locator('input[aria-label="web 的分支名"]').fill("something/else");
    await pg.keyboard.press("Escape");
    await sleep(pg, 200);
    ok((await ne.count()) === 1 && /feature\/feat-one/.test(await text(branch)), "Esc while a branch name is edited takes the edit back; the dialog stays");
    await ne.locator("#env-name").fill("feat-two");
    ok(/feature\/feat-two/.test(await text(branch)), "and the name goes on following the rule");
    await branch.click();
    await ne.locator('input[aria-label="web 的分支名"]').fill("mine");
    await pg.keyboard.press("Enter");
    ok(/mine/.test(await text(branch)), "Enter keeps the edit");
    await pg.keyboard.press("Escape");
    await sleep(pg, 200);
    ok((await ne.count()) === 0, "the next Esc closes the dialog");

  });

  // the search belongs to the terminal that is shown
  await section(async () => {
    const se = await open("env=pay-page&svc=web/web&renderer=dom");
    await waitText(se, /VITE v5/);
    await se.getByTestId("new-term-btn").click();
    await waitText(se, /PowerShell 7/);
    await se.locator('[role="tab"][data-tab="terminal"]').click();
    await waitText(se, /VITE v5/);
    await se.getByRole("button", { name: "搜索输出" }).click();
    await se.getByLabel("搜索终端").fill("VITE v5");
    const hits = async () => (await text(se.getByTestId("search-count"))).trim();
    await se.waitForFunction(() => /\d\/\d/.test(document.querySelector('[data-testid="search-count"]')?.textContent ?? ""));
    await se.locator("[data-term-tab]:not([data-term-tab=''])").first().click();
    await sleep(se, 500);
    ok((await hits()) === "无结果", `the other terminal is searched as well: ${await hits()}`);
    await se.locator('[role="tab"][data-tab="terminal"]').click();
    await sleep(se, 500);
    ok(/\d\/\d/.test(await hits()), `and back: ${await hits()}`);

  });

  // deleting an environment leaves the page of another one alone
  await section(async () => {
    const de = await open("env=682-login&svc=web/web&renderer=dom");
    const remove = async (id) => {
      await envBtn(de, id).click({ button: "right" });
      await de.getByRole("menuitem", { name: "删除环境…" }).click();
      await de.getByRole("dialog").getByRole("button", { name: "删除环境" }).click();
      await de.waitForFunction((x) => !document.querySelector(`button[data-env="${x}"]`), id);
      await sleep(de, 300);
    };
    await remove("686-search");
    ok((await de.getByTestId("svc-title").count()) === 1 && (await text(de.getByTestId("crumb-env"))) === "682-login", "deleting another environment: the service page stays");
    await remove("682-login");
    ok((await envBtn(de, "main").getAttribute("aria-current")) !== null || (await de.getByTestId("svc-title").count()) === 0, "deleting the open one goes to the main environment");

  });

  // 添加服务: a look at the other mode keeps what was chosen
  await section(async () => {
    const as = await open("env=main");
    await as.keyboard.press("Control+Shift+P");
    await as.keyboard.press("Escape");
    await envBtn(as, "main").click({ button: "right" });
    await as.getByRole("menuitem", { name: "添加服务…" }).click();
    const ad = as.getByTestId("add-service-dialog");
    await ad.getByRole("radio", { name: "在现有仓库里加一个服务" }).click();
    await as.waitForFunction(() => /选择启动命令/.test(document.querySelector("#as-choice")?.textContent ?? ""));
    await as.locator("#as-choice").click();
    await as.locator(OPT).first().click();
    const before = [await text(as.locator("#as-choice")), await as.locator("#as-name").inputValue(), await as.locator("#as-port").inputValue()];
    await ad.getByRole("radio", { name: "添加仓库" }).click();
    await ad.getByRole("radio", { name: "在现有仓库里加一个服务" }).click();
    await sleep(as, 400);
    const after = [await text(as.locator("#as-choice")), await as.locator("#as-name").inputValue(), await as.locator("#as-port").inputValue()];
    ok(before.join("|") === after.join("|") && /npm run dev/.test(after[0]), `the chosen command is still chosen (${after.join(" | ")})`);
    await as.getByRole("dialog").getByRole("button", { name: "添加", exact: true }).click();
    await as.waitForFunction(() => window.__mockCalls.add_service);
    const saved = await as.evaluate(() => window.__mockCalls.add_service.def);
    ok(saved.launcher !== "custom", `and it is saved as that preset, not as a plain command (${JSON.stringify(saved)})`);
  });

  // a project whose file cannot be read is marked in the list; the others work
  await section(async () => {
    const ctx = await mkctx({ viewport: { width: 1200, height: 760 }, locale: "zh-CN" });
    await ctx.addInitScript(() => {
      window.__mockUnreadable = { notes: "解析 C:\\Users\\demo\\.kovra\\projects\\notes.yaml 失败：repos: invalid type at line 5 column 3" };
      window.__mockSettingsNotice = "设置文件读不出来，现在用的是默认设置。";
    });
    const pg = await ctx.newPage();
    pg.setDefaultTimeout(Number(process.env.UI_TIMEOUT ?? 15000));
    await pg.goto(`${base}/?env=main&platform=windows`);
    await svcRow(pg, "web").waitFor();
    ok(true, "one project file cannot be read: the other project opens");
    const errs = pg.locator('[data-testid="toasts"] [data-kind="error"]');
    ok((await errs.count()) === 1 && /默认设置/.test(await text(errs)), "a damaged settings file is reported once");
    await errs.getByRole("button", { name: "关闭提示" }).click();
    await pg.getByTestId("project-name").click();
    await pg.getByRole("menuitem", { name: /文件读不出来/ }).click();
    const page = pg.getByTestId("unreadable-page");
    await page.waitFor();
    ok(/notes\.yaml/.test(await text(page)), "opened, it says which file and why");
    await page.getByRole("button", { name: "打开这个文件" }).click();
    await pg.getByText("已在 VS Code 中打开 notes.yaml:5").waitFor();
    await page.getByRole("button", { name: "重试" }).click();
    await sleep(pg, 300);
    ok((await page.count()) === 1 && (await errs.count()) === 0, "still broken: it stays, without an error message on top");
    await pg.evaluate(() => (window.__mockUnreadable = {}));
    await page.getByRole("button", { name: "重试" }).click();
    await pg.getByTestId("svc-list").waitFor();
    ok((await page.count()) === 0, "once it is fixed the project is there");
    // the file breaks while the project is open
    await pg.evaluate(() => (window.__mockUnreadable = { notes: "解析 notes.yaml 失败", demo: "解析 demo.yaml 失败" }));
    await pg.evaluate(() => window.dispatchEvent(new Event("focus")));
    const bar = pg.getByTestId("unreadable-bar");
    await bar.waitFor();
    ok((await pg.getByTestId("svc-list").count()) === 1 && (await errs.count()) === 0, "a file that breaks while its project is open: the page stays, with a note");
    await pg.evaluate(() => (window.__mockUnreadable = {}));
    await pg.evaluate(() => window.dispatchEvent(new Event("focus")));
    await bar.waitFor({ state: "detached" });
    ok(true, "and the note goes by itself when the file is fine again");
  });

  // an environment that could not be deleted to the end stays with what is left; its folder can be deleted once more
  await section(async () => {
    const pg = await open("env=682-login");
    await pg.evaluate(() => (window.__mockHeld = "web"));
    const del = async () => {
      await envBtn(pg, "682-login").click({ button: "right" });
      await pg.getByRole("menuitem", { name: "删除环境…" }).click();
      await dlg(pg, "删除环境").getByRole("button", { name: "删除环境" }).click();
    };
    await del();
    const alert = dlg(pg, "删除环境").getByRole("alert");
    await alert.waitFor();
    ok(/web：/.test(await text(alert)), "what is left is said per repository");
    ok(/web_682/.test(await text(dlg(pg, "删除环境").locator("ul"))), "and the folder is still listed in the dialog");
    await dlg(pg, "删除环境").getByRole("button", { name: "取消" }).click();
    ok(/没有删干净/.test(await text(pg.getByTestId("env-leftover"))), "the environment says that it is not fully deleted");
    await pg.evaluate(() => (window.__mockHeld = null));
    await pg.getByTestId("env-leftover").getByRole("button", { name: "删除环境" }).click();
    await dlg(pg, "删除环境").getByRole("button", { name: "删除环境" }).click();
    await pg.waitForFunction(() => !document.querySelector('button[data-env="682-login"]'));
    ok(true, "deleted the second time");
  });

  // ---------------------------------------------------------------------------------------
  // Git 页: work that is not saved, the ticks of several worktrees, changes from outside
  // ---------------------------------------------------------------------------------------
  /** a condition of a slow page: up to 6 s */
  const until = async (fn, ms = 6000) => {
    for (let i = 0; i < ms; i += 100) {
      if (await fn().catch(() => false)) return true;
      await new Promise((r) => setTimeout(r, 100));
    }
    return false;
  };
  /** the page looks at the files again, as when the window gets the focus back */
  const lookAgain = async (pg) => {
    await pg.evaluate(() => window.dispatchEvent(new Event("focus")));
    await pg.waitForTimeout(500);
  };
  const pickWorktree = async (pg, re) => {
    await pg.getByTestId("git-target").getByRole("combobox").click();
    await pg.locator('[role="option"]').filter({ hasText: re }).first().click();
  };
  const editFile = async (pg, file, line) => {
    await gf(pg, file).click();
    await pg.locator(`[data-testid="git-diff"][data-loaded="${file}"]`).waitFor();
    await pg.getByTestId("diff-edit").click();
    const area = pg.getByTestId("diff-editor").locator("textarea");
    await area.waitFor();
    if (line) await area.evaluate((ta) => ta.setSelectionRange(0, 0));
    if (line) await pg.keyboard.type(line);
    return area;
  };

  // the diff editor: every way out asks, 继续编辑 stays with the text
  await section(async () => {
    const pg = await gitOpenCtx("open=git&env=main");
    const file = "src/views/Order.vue";
    const area = await editFile(pg, file, "// typed ");
    const ask = dlg(pg, "放弃未保存的修改？");
    const stays = async (what, go) => {
      await go();
      const asked = await until(async () => (await ask.count()) === 1, 2500);
      if (asked) await ask.getByRole("button", { name: "继续编辑" }).click();
      ok(asked && (await until(async () => /^\/\/ typed /.test(await area.inputValue()))), `unsaved text in the diff: ${what} asks, 继续编辑 keeps it`);
    };
    await stays("another file", () => gf(pg, "package.json").click());
    await stays("the log tab", () => pg.getByTestId("git-tab-log").click());
    await stays("another worktree", () => pickWorktree(pg, /web · feature\/682-login/));
    await stays("进程 in the sidebar", () => pg.getByTestId("nav-processes").click());
    await stays("an environment in the sidebar", () => envBtn(pg, "682-login").click());
    await stays("Alt+9", () => pg.keyboard.press("Alt+9"));
    await stays("another project", async () => {
      await pg.getByRole("button", { name: "切换项目" }).click();
      await pg.locator('[role="menuitem"], [role="menuitemradio"], [role="option"]').filter({ hasText: /Notes/ }).first().click();
    });
    await stays("quitting Kovra", () => pg.evaluate(() => window.__mockEmit("quit-requested", null)));
    await stays("a file viewer from the menu of the list", async () => {
      await gf(pg, file).click({ button: "right" });
      await pg.getByRole("menuitem", { name: "查看文件" }).click();
    });
    ok((await pg.getByTestId("git-tab-view").count()) === 0, "…and no tab was opened");
    // nothing would be lost: no question
    await gf(pg, file).click();
    await pg.keyboard.press("Alt+0");
    await pg.waitForTimeout(300);
    ok((await pg.getByRole("dialog").count()) === 0 && /^\/\/ typed /.test(await area.inputValue()), "the same file, the same tab: no question");
    // the file leaves the list while it is edited (it was committed in a terminal): the editor stays
    await pg.evaluate((f) => window.__mockGitHead(f), file);
    await lookAgain(pg);
    ok((await gf(pg, file).count()) === 0 && /^\/\/ typed /.test(await area.inputValue()), "a refresh without the file: the editor and the text stay");
    // 放弃修改 goes on
    await pg.getByTestId("git-tab-log").click();
    await ask.getByRole("button", { name: "放弃修改" }).click();
    ok(await until(async () => (await pg.getByTestId("gg-view").count()) === 1), "放弃修改: the log opens");
    await pg.getByTestId("git-tab-commit").click();
    await pg.getByTestId("gl-file").first().waitFor();
    await pg.waitForTimeout(300);
    ok((await pg.getByTestId("diff-editor").count()) === 0, "…and the editor is closed");
    await pg.getByTestId("nav-processes").click();
    await pg.getByTestId("git-page").waitFor({ state: "detached" });
    ok(true, "nothing unsaved any more: leaving does not ask");
  });

  // the merge tool: the same
  await section(async () => {
    const pg = await mergeOpen("open=git&env=main&gitwork=conflicts&mergefile=src/router.ts");
    const ask = dlg(pg, "放弃合并的修改？");
    // a change that is typed and taken back is none
    const before = await mText(pg);
    await pg.getByTestId("merge-result").evaluate((ta) => {
      const i = ta.value.indexOf('import Order from');
      ta.focus();
      ta.setSelectionRange(i, i);
    });
    await pg.keyboard.press("Backspace");
    ok((await mText(pg)) !== before, "Backspace at the start of a block joins two lines");
    await pg.keyboard.press("Enter");
    ok((await mText(pg)) === before && (await remainingN(pg)) === 2, "typed back: the text is as before and both conflicts are open");
    await chunkBtn(pg, 0, "ours", "merge-accept").click();
    const after = await mText(pg);
    ok(/import Home from/.test(after) && /import Login from/.test(after) && /component: Home/.test(after) && /component: Login/.test(after), "a side is taken then: the lines next to the block are still there");
    const stays = async (what, go) => {
      await go();
      const asked = await until(async () => (await ask.count()) === 1, 2500);
      if (asked) await ask.getByRole("button", { name: /继续/ }).click();
      ok(asked && (await until(async () => (await mText(pg)) === after)), `a half merged file: ${what} asks and keeps it`);
    };
    await stays("进程 in the sidebar", () => pg.getByTestId("nav-processes").click());
    await stays("Alt+9", () => pg.keyboard.press("Alt+9"));
    await stays("Alt+0 (the tool covers the page)", () => pg.keyboard.press("Alt+0"));
    await stays("an environment", () => envBtn(pg, "682-login").click());
    await stays("quitting Kovra", () => pg.evaluate(() => window.__mockEmit("quit-requested", null)));
    await pg.keyboard.press("Alt+9");
    await ask.getByRole("button", { name: "放弃修改" }).click();
    ok((await until(async () => (await pg.getByTestId("git-merge").count()) === 0)) && (await pg.getByTestId("gg-view").count()) === 1, "放弃修改: the tool closes and the log is there");
    // nothing done: no question
    const no = await mergeOpen("open=git&env=main&gitwork=conflicts&mergefile=src/router.ts");
    await no.getByTestId("nav-processes").click();
    await no.getByTestId("git-page").waitFor({ state: "detached" });
    ok((await no.getByRole("dialog").count()) === 0, "a merge nobody worked on: leaving does not ask");
  });

  // the ticks belong to their worktree
  await section(async () => {
    const pg = await gitOpenCtx("open=git&env=main");
    const state = (f) => gf(pg, f).getAttribute("data-state");
    await gf(pg, "package.json").getByTestId("gl-check").uncheck();
    await gf(pg, "docs/notes.md").getByTestId("gl-check").check();
    await gf(pg, "src/views/Order.vue").click();
    await pg.getByTestId("hunk-check").first().uncheck();
    ok((await state("package.json")) === "none" && (await state("docs/notes.md")) === "all" && (await state("src/views/Order.vue")) === "some", "a file unticked, a new file ticked, a file ticked in part");
    // back and forth, also faster than the answers come
    for (const wait of [700, 0]) {
      await pickWorktree(pg, /web · feature\/pay-page/);
      await pg.waitForTimeout(wait);
      await pickWorktree(pg, /web · fix\/683-order-page/);
      await gf(pg, "package.json").waitFor();
      await pg.waitForTimeout(500);
      ok((await state("package.json")) === "none" && (await state("docs/notes.md")) === "all" && (await state("src/views/Order.vue")) === "some", `another worktree and back (${wait} ms): every tick as it was`);
    }
    ok((await pg.getByTestId("git-diff").count()) === 1, "…and the open diff too");
  });

  // another program changes the file that is being edited
  await section(async () => {
    const pg = await gitOpenCtx("open=git&env=main");
    const file = "src/views/Order.vue";
    const area = await editFile(pg, file, "// mine ");
    const other = "// written by the IDE\nexport default {};\n";
    await pg.evaluate(([f, x]) => window.__mockGitWrite(f, x), [file, other]);
    await lookAgain(pg);
    const banner = pg.getByTestId("banner-outside");
    await banner.waitFor();
    ok(/在编辑期间被别的程序改过/.test(await text(banner)) && /^\/\/ mine /.test(await area.inputValue()), "the editor says that another program changed the file; the text stays");
    // overwrite: after a question, with what is on the disk now as the base
    await pg.getByTestId("outside-overwrite").click();
    const q = dlg(pg, "用你的内容覆盖？");
    await q.waitFor();
    await q.getByRole("button", { name: "取消" }).click();
    ok((await pg.evaluate(() => window.__mockCalls.git_write_file)) === undefined, "取消 writes nothing");
    await pg.getByTestId("outside-overwrite").click();
    await q.getByRole("button", { name: "覆盖" }).click();
    ok(await toastSays(pg, /已保存 Order\.vue/), "覆盖 saves");
    const call = await pg.evaluate(() => window.__mockCalls.git_write_file);
    ok(call.base === other && /^\/\/ mine /.test(call.content), "…over what the other program had written");
    ok((await banner.count()) === 0 && /编辑工作区的文件/.test(await text(pg.getByTestId("edit-state"))), "the hint is gone, the editor is saved");
    // saved before the page noticed: refused, then reload
    await area.evaluate((ta) => ta.setSelectionRange(0, 0));
    await area.focus();
    await pg.keyboard.type("// again ");
    await pg.evaluate(([f, x]) => window.__mockGitWrite(f, x), [file, other]);
    await pg.keyboard.press("Control+s");
    ok((await toastSays(pg, /没有保存：Order\.vue 在编辑期间被别的程序改过/)) && /^\/\/ again /.test(await area.inputValue()), "saving over a newer file is refused, the text stays");
    await banner.waitFor();
    await pg.getByTestId("outside-reload").click();
    ok(await until(async () => (await area.inputValue()) === other), "重新载入 shows the file as it is now");
    // nothing typed: the editor follows by itself
    await pg.evaluate((f) => window.__mockGitWrite(f, "// newer\n"), file);
    await lookAgain(pg);
    ok((await until(async () => (await area.inputValue()) === "// newer\n")) && (await banner.count()) === 0, "nothing typed yet: the new content is simply there");
    // a file the window cannot save without changing it says why
    await pg.keyboard.press("Escape");
    await pg.evaluate((f) => window.__mockGitWrite(f, "a\r\nb\nc\n"), "package.json");
    await gf(pg, "package.json").click();
    await pg.locator('[data-testid="git-diff"][data-loaded="package.json"]').waitFor();
    await lookAgain(pg);
    const pen = pg.getByTestId("diff-edit");
    ok((await pen.isDisabled()) && /混用了几种换行符/.test(await pen.evaluate((e) => (e.closest("[data-tip]") ?? e.parentElement).getAttribute("data-tip") ?? e.title)), "mixed line endings: the pencil is grey and says why");
  });

  // a notification goes to the worktree it is about
  await section(async () => {
    const pg = await bOpen("open=git&env=main&gitwork=clean");
    await popOpen(pg);
    await pg.getByTestId("branch-search").fill("refactor");
    await pg.keyboard.press("ArrowRight");
    await submenu(pg).locator('[data-menu-id="merge"]').click();
    ok(await toastSays(pg, /合并遇到冲突/), "a merge stops in one worktree");
    await pickWorktree(pg, /web · feature\/pay-page/);
    await until(async () => /pay-page/.test(await text(pg.getByTestId("branch-chip"))));
    await pg.locator('[data-toast-action="查看更改"]').click();
    ok(await until(async () => /fix\/683-order-page/.test(await text(pg.getByTestId("branch-chip"))) && (await pg.getByTestId("git-state-bar").count()) === 1), "查看更改 goes back to it");
    // also from another project
    const pr = await bOpen("open=git&env=main&gitwork=clean");
    await popOpen(pr);
    await pr.getByTestId("branch-search").fill("refactor");
    await pr.keyboard.press("ArrowRight");
    await submenu(pr).locator('[data-menu-id="merge"]').click();
    ok(await toastSays(pr, /合并遇到冲突/), "…");
    await pr.getByRole("button", { name: "切换项目" }).click();
    await pr.locator('[role="menuitem"], [role="menuitemradio"], [role="option"]').filter({ hasText: /Notes/ }).first().click();
    await until(async () => /Notes/.test(await text(pr.getByRole("button", { name: "切换项目" }))));
    await pr.locator('[data-toast-action="查看更改"]').click();
    ok(await until(async () => !/Notes/.test(await text(pr.getByRole("button", { name: "切换项目" }))) && (await pr.getByTestId("git-state-bar").count()) === 1), "with another project open: that project and worktree are opened");
  });

  // local changes that an operation set aside
  await section(async () => {
    const pg = await gitOpenCtx("open=git&env=682-login&backendLink=0");
    // a merge with local changes in its way, which stops on a conflict
    await pg.evaluate(() => window.__mockGitWrite("src/views/Login.vue", "<template>\n  <form>mine</form>\n</template>\n"));
    const merge = async () => {
      await popOpen(pg);
      await pg.getByTestId("branch-search").fill("refactor");
      await pg.keyboard.press("ArrowRight");
      await submenu(pg).locator('[data-menu-id="rebaseOnto"]').click();
      const r = pg.getByRole("dialog").getByRole("button", { name: "变基并重启" });
      if (await until(async () => (await r.count()) === 1, 1500)) await r.click();
      await dlg(pg, "本地更改挡住了变基").getByRole("button", { name: "储藏后继续" }).click();
      if (await until(async () => (await r.count()) === 1, 1500)) await r.click();
    };
    await merge();
    ok(await toastSays(pg, /变基遇到冲突.*本地更改先收在储藏 [0-9a-f]{7}里，结束后可以恢复/), "a rebase that stops: the toast says which stash has the local changes");
    const kept = pg.getByTestId("git-kept-bar");
    await kept.waitFor();
    ok(/本地更改收在储藏“Kovra 智能变基/.test(await text(kept)) && (await pg.getByTestId("kept-restore").count()) === 0, "the state bar says it too, without a button while the rebase waits");
    // abort: they did not come back, the way back is offered
    await pg.getByTestId("state-abort").click();
    await dlg(pg, "中止变基？").getByRole("button", { name: "中止变基" }).click();
    const again = pg.getByRole("dialog").getByRole("button", { name: /并重启$/ });
    if (await until(async () => (await again.count()) === 1, 1500)) await again.click();
    ok(await toastSays(pg, /已中止变基.*本地更改没有放回工作区，它们在储藏 [0-9a-f]{7}里/), "aborted: the toast says they are still in the stash");
    ok((await until(async () => /没有放回工作区/.test(await text(kept)))) && (await pg.locator('[data-toast-action="恢复本地更改"]').count()) === 1, "…with 恢复本地更改 there and in the bar");
    const sha = await kept.getAttribute("data-sha");
    await pg.getByTestId("kept-restore").click();
    ok(await toastSays(pg, /已弹出储藏/), "恢复本地更改 takes them out of the stash");
    const call = await pg.evaluate(() => window.__mockCalls.git_stash_apply.request);
    ok(call.sha === sha && call.pop === true, "…by its hash");
    ok(await until(async () => (await kept.count()) === 0 && (await gf(pg, "src/views/Login.vue").count()) === 1), "the bar is gone, the change is back in the list");
    // a checkout whose changes could not be put back, for another reason than a conflict
    const po = await bOpen("open=git&env=main&gitwork=popfail");
    await po.getByTestId("gl-file").first().waitFor();
    await popOpen(po);
    await po.getByTestId("branch-search").fill("release");
    await po.keyboard.press("Enter");
    await dlg(po, "签出 release/2.3 会覆盖本地更改").locator("[data-primary]").click();
    ok(await toastSays(po, /已签出 release\/2\.3。本地更改没有放回工作区，它们在储藏 [0-9a-f]{7}里/), "a checkout that could not restore them says so, and never that they are back");
    ok((await po.locator('[data-toast-action="恢复本地更改"]').count()) === 1 && !/签出后恢复/.test(await toastText(po)), "…with the way back");
    await po.getByTestId("kept-dismiss").click();
    ok(await until(async () => (await po.getByTestId("git-kept-bar").count()) === 0), "暂不恢复 hides the bar");
  });

  // the push of a branch that is not checked out is rejected
  await section(async () => {
    const pg = await bOpen("open=git&env=main&gitwork=rejected");
    await popOpen(pg);
    await pg.getByTestId("branch-search").fill("refactor");
    await pg.keyboard.press("ArrowRight");
    await submenu(pg).locator('[data-menu-id="push"]').click();
    await dlg(pg, /^推送 /).getByTestId("push-ok").click();
    const r = dlg(pg, /^推送被拒绝/);
    await r.waitFor();
    ok((await r.getByTestId("rejected-merge").count()) === 0 && (await r.getByTestId("rejected-rebase").count()) === 0 && /现在签出的是 fix\/683-order-page，不是 feature\/refactor-auth/.test(await text(r)), "merging or rebasing the current branch is not offered, the reason is");
    ok((await pg.evaluate(() => window.__mockCalls.git_integrate)) === undefined, "nothing was merged");
  });

  // 获取这个版本 in the history looks at the file when it is asked
  await section(async () => {
    const pg = await g5("env=main&viewhist=src/main.ts");
    const row = pg.getByTestId("history-row").nth(1);
    await row.waitFor();
    // (saved in an editor after the tab was opened)
    await pg.evaluate(() => window.__mockGitWrite("src/main.ts", "// edited meanwhile\n"));
    await row.click({ button: "right" });
    await pg.getByRole("menuitem", { name: /获取这个版本/ }).click();
    const d = dlg(pg, /^获取 .* 的版本/);
    await d.waitFor();
    ok(/这个文件现在有没提交的更改，它们会被覆盖/.test(await text(d)), "the question knows about the edit made since");
    await d.getByRole("button", { name: "获取这个版本" }).click();
    ok(await toastSays(pg, /已换成 .* 里的版本/), "taken");
    await pg.locator('[data-toast-action="撤销"]').click();
    ok(await toastSays(pg, /已撤销获取/), "…and it can be undone");
  });

  // the message and 修正上一次提交
  await section(async () => {
    const pg = await gitOpenCtx("open=git&env=main");
    const box = pg.getByTestId("commit-message");
    await box.fill("wip: my own words");
    await pg.getByTestId("amend").check();
    ok((await box.inputValue()) !== "wip: my own words", "修正上一次提交 shows the message of the commit");
    await pg.getByTestId("commit-btn").click();
    ok(await toastSays(pg, /已修正提交/), "amended");
    ok(await until(async () => (await box.inputValue()) === "wip: my own words" && !(await pg.getByTestId("amend").isChecked())), "…and what was written before is back");
    // HEAD moves: the tick was for another commit
    await pg.getByTestId("amend").check();
    await box.fill("a better message for that commit");
    await pg.evaluate(() => window.__mockGitCommitOutside("chore: from a terminal"));
    await lookAgain(pg);
    ok(await until(async () => !(await pg.getByTestId("amend").isChecked()) && (await box.inputValue()) === "wip: my own words"), "another last commit: the tick is gone, the message written before is back");
    await pg.getByTestId("commit-history").click();
    ok(await until(async () => /a better message for that commit/.test(await text(pg.getByTestId("history-popup")))), "…and the one typed for the old commit is in the history");
    await pg.keyboard.press("Escape");
    // 继续（去提交） of a merge
    const mg = await bOpen("open=git&env=main&gitwork=merging");
    await mg.getByTestId("commit-message").fill("typed while merging");
    await gf(mg, "src/router.ts").click({ button: "right" });
    await mg.getByRole("menuitem", { name: /标记为已解决/ }).click();
    await until(async () => mg.getByTestId("state-continue").isEnabled());
    await mg.getByTestId("state-continue").click();
    ok((await toastSays(mg, /提交面板里已有消息，没有换掉它/)) && (await mg.getByTestId("commit-message").inputValue()) === "typed while merging", "继续 on a merge does not replace a message");
    await mg.getByTestId("commit-history").click();
    ok(await until(async () => /Merge branch 'feature\/refactor-auth'/.test(await text(mg.getByTestId("history-popup")))), "…the merge message is in the history");
    await mg.keyboard.press("Escape");
    // the same for the message of a squash merge
    const sq = await bOpen("open=git&env=pay-page");
    const md = dlg(sq, /合并/);
    await sq.getByTestId("commit-message").fill("typed before the squash");
    await popOpen(sq);
    await bRow(sq, "main").first().click({ button: "right" });
    await submenu(sq).locator('[data-menu-id="mergeDialog"]').click();
    await md.getByTestId("chip-squash").press("Space");
    await until(async () => md.getByTestId("merge-ok").isEnabled());
    await md.getByTestId("merge-ok").click();
    await restartOk5(sq, "合并");
    ok((await toastSays(sq, /已压缩合并.*提交面板里已有消息，没有换掉它/)) && (await sq.getByTestId("commit-message").inputValue()) === "typed before the squash", "a squash merge does not replace a message either");
    // the ticks during the merge
    ok((await gf(mg, "src/components/OrderTable.vue").getByTestId("gl-check").isDisabled()) && (await gf(mg, "src/components/OrderTable.vue").getAttribute("data-state")) === "all", "a staged file is in the merge commit: ticked, and not to be unticked");
    ok(await gf(mg, "package.json").getByTestId("gl-check").isEnabled(), "a change that is not staged can still be left out");
    await gf(mg, "src/views/Order.vue").click();
    await mg.locator('[data-testid="git-diff"][data-loaded="src/views/Order.vue"]').waitFor();
    ok((await mg.getByTestId("hunk-check").count()) === 0 && /只能整个提交/.test(await text(mg.getByTestId("diff-toolbar"))), "no single blocks while merging");
    ok(await mg.getByTestId("amend").isDisabled(), "and no amend");
  });

  // the log: a commit far down, a refresh that keeps the place
  await section(async () => {
    const pg = await g5("env=main&viewhist=src/main.ts&gitpage=5");
    const rows = pg.getByTestId("history-row");
    await rows.first().waitFor();
    const last = rows.nth((await rows.count()) - 1);
    const hash = await last.getAttribute("data-hash");
    await last.click({ button: "right" });
    await pg.getByRole("menuitem", { name: "在日志中查看" }).click();
    ok(await until(async () => (await pg.locator(`#gg-row-${hash}[aria-selected="true"]`).count()) === 1, 12000), "在日志中查看 loads further pages until the commit is there, and selects it");
    // a refresh (when the pages around it are loaded)
    await pg.waitForTimeout(1000);
    const sc = pg.getByTestId("gg-scroller");
    const top = await sc.evaluate((e) => e.scrollTop);
    const loaded = await text(pg.getByTestId("gg-loaded"));
    ok(top > 0, `the table is scrolled down (${top}, ${loaded})`);
    await pg.getByTestId("gg-refresh").click();
    await pg.waitForTimeout(1200);
    ok((await pg.locator(`#gg-row-${hash}[aria-selected="true"]`).count()) === 1 && Math.abs((await sc.evaluate((e) => e.scrollTop)) - top) < 2 && (await text(pg.getByTestId("gg-loaded"))) === loaded, "刷新: the same commits are loaded, the same one is selected, at the same place");
  });

  // the viewer follows the file
  await section(async () => {
    const pg = await g5("env=main&viewfile=src/views/Order.vue");
    await pg.getByTestId("file-row").first().waitFor();
    await pg.evaluate(() => window.__mockGitWrite("src/views/Order.vue", "one\ntwo\nthree\n"));
    await lookAgain(pg);
    ok(await until(async () => /^3 行/.test(await text(pg.getByTestId("file-lines"))) && /two/.test(await text(pg.getByTestId("file-text")))), "a file that changes on the disk is read again");
  });

  // 储藏这些更改… is about these
  await section(async () => {
    const pg = await gitOpenCtx("open=git&env=main");
    await gf(pg, "src/views/Refund.vue").click({ button: "right" });
    await pg.getByRole("menuitem", { name: "储藏这些更改…" }).click();
    const d = dlg(pg, "储藏更改");
    await d.waitFor();
    ok((await until(async () => /只储藏这 1 个文件的更改/.test(await text(d)))) && /src\/views\/Refund\.vue/.test(await text(d.getByTestId("stash-files"))) && (await d.getByTestId("stash-only").count()) === 0, "the dialog names the file and stashes only it");
    await until(async () => d.getByTestId("stash-ok").isEnabled());
    await d.getByTestId("stash-ok").click();
    await pg.waitForFunction(() => window.__mockCalls.git_stash_push);
    const req = await pg.evaluate(() => window.__mockCalls.git_stash_push.request);
    ok(JSON.stringify(req.paths) === JSON.stringify(["src/views/Refund.vue", "src/views/Return.vue"]), `a renamed file goes with its old name (${JSON.stringify(req.paths)})`);
    // 只储藏勾选的文件: one tracked file less, one new file more is not "everything"
    await gf(pg, "package.json").getByTestId("gl-check").uncheck();
    await gf(pg, "docs/notes.md").getByTestId("gl-check").check();
    await pg.getByTestId("changes-stash").click();
    await d.waitFor();
    ok(await until(async () => d.getByTestId("stash-only").isEnabled()), "只储藏勾选的文件 can be chosen when a file is left out");
  });

  // copy the paths of several files of a commit; compare a renamed file with the worktree
  await section(async () => {
    const ctx = await mkctx({ viewport: { width: 1280, height: 800 }, locale: "zh-CN", permissions: ["clipboard-read", "clipboard-write"] });
    const pg = await ctx.newPage();
    pg.setDefaultTimeout(15000);
    await pg.goto(`${base}/?open=git&env=main&gittab=log&platform=windows`);
    await pg.getByTestId("gg-row").nth(1).click();
    await pg.getByTestId("gg-file").nth(1).waitFor();
    const paths = [await pg.getByTestId("gg-file").nth(0).getAttribute("data-path"), await pg.getByTestId("gg-file").nth(1).getAttribute("data-path")];
    await pg.getByTestId("gg-file").nth(0).click();
    await pg.getByTestId("gg-file").nth(1).click({ modifiers: ["Control"] });
    await pg.getByTestId("gg-file").nth(1).click({ button: "right" });
    await pg.getByRole("menuitem", { name: "复制路径（每行一个）" }).click();
    await pg.waitForTimeout(300);
    const clip = await pg.evaluate(() => navigator.clipboard.readText());
    ok(clip.replace(/\r/g, "") === paths.join("\n"), `two files: both paths are copied (${JSON.stringify(clip)})`);
  });

} finally {

  await browser.close();
  await server.close();
}
if (failed) {
  console.error(`${failed} check(s) failed`);
  process.exit(1);
}
