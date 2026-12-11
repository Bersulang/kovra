// Screenshots of the mock-mode UI. Uses the locally installed Edge (no browser download).
//   npm run build && node scripts/screenshot.mjs [name ...]
//   SHOT_DIR=<folder>: write the pictures there instead of docs/screenshots
import { chromium } from "playwright-core";
import { preview } from "vite";
import { mkdirSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = process.env.SHOT_DIR || join(root, "docs", "screenshots");
mkdirSync(outDir, { recursive: true });
if (!existsSync(join(root, "dist", "index.html"))) {
  console.error("dist/ missing: run `npm run build` first");
  process.exit(1);
}

const common = "platform=windows";
// the demo frontend is connected to its backend; these pages keep showing the "no recognised connection" warning
const noLink = "backendLink=0";
/** the branch button lives in the header of a service's page: open web's page first when it is not open */
const openBranch = async (page, repo = "web") => {
  const b = page.getByRole("button", { name: new RegExp(`^${repo} 的分支`) });
  if ((await b.count()) === 0) {
    await page.locator(`[data-row="service"][data-repo="${repo}"]`).first().click();
    await page.waitForTimeout(300);
  }
  await b.first().click();
};
const TERM_TAB = "[data-term-tab]:not([data-term-tab=''])";
/** an extra terminal under the open service: ＋ (the default shell), or ⌄ and the named shell */
const newTerm = async (page, shell) => {
  if (shell) {
    await page.getByTestId("new-term-menu").click();
    await page.getByRole("menuitem", { name: new RegExp(shell) }).click();
  } else await page.getByTestId("new-term-btn").click();
  await page.locator(TERM_TAB).last().waitFor();
  await page.waitForTimeout(500);
};
const portPopover = async (page, text) => {
  await page.getByTestId("port-button").first().click();
  await page.getByTestId("port-popover").waitFor();
  if (text) await page.getByTestId("port-input").fill(text);
  await page.waitForTimeout(500);
};
const type = async (page, line, wait = 250) => {
  await page.keyboard.type(line);
  await page.keyboard.press("Enter");
  await page.waitForTimeout(wait);
};
/** 添加服务 > 添加仓库: pick a recognised repository, an unrecognised one, a name clash, one the project has and one that is no repository */
const pickForAddService = async (page) => {
  await page.evaluate(() => {
    window.__kovraPickFolders = () => [
      "C:\\Users\\demo\\work\\shop\\shop-web",
      "C:\\Users\\demo\\work\\legacy-tool",
      "C:\\Users\\demo\\work\\other\\auth",
      "C:\\Users\\demo\\code\\web_682",
      "C:\\Users\\demo\\design-system\\packages\\tokens",
    ];
  });
  await page.getByRole("dialog", { name: "添加服务" }).getByRole("button", { name: /选择文件夹/ }).click();
  await page.getByTestId("add-repo-list").waitFor();
  await page.waitForTimeout(500);
};
const SHOTS = [
  // the overview of an environment (the multi-repository project "Demo"): sidebar tree on the left, cards on the right
  { name: "overview-crashed", q: `env=684-refund&${common}` },
  { name: "overview-main", q: `env=main&${common}` },
  // an environment with only its own service: connections to the main environment are explained, one of them with a warning mark; a single-instance service has its note
  { name: "overview-hints", q: `env=686-search&${common}` },
  { name: "overview-partial", q: `env=pay-page&${noLink}&${common}` },
  { name: "overview-900x560", q: `env=684-refund&${common}`, size: [900, 560] },
  { name: "overview-1920x1080", q: `env=pay-page&${noLink}&${common}`, size: [1920, 1080] },
  { name: "overview-loading", q: `env=main&slow=4000&${common}`, wait: 600 },
  { name: "overview-long-names", q: `project=longnames&env=main&${common}`, wait: 1500 },
  { name: "overview-single-repo", q: `project=notes&env=dark-mode&${common}` },
  // a service's page: its terminal with the run separators, the dots and the red error rows
  { name: "svc-running", q: `env=682-login&svc=web/web&${common}` },
  { name: "svc-crashed", q: `env=684-refund&svc=image-api/api&${common}` },
  { name: "svc-not-started", q: `env=684-refund&svc=web/web&${common}`, wait: 1800 },
  { name: "svc-vars-hint", q: `env=686-search&svc=web/web&tab=vars&${common}`, wait: 1800 },
  { name: "svc-900x560", q: `env=682-login&svc=web/web&${common}`, size: [900, 560] },
  { name: "svc-crashed-900x560", q: `env=684-refund&svc=image-api/api&${common}`, size: [900, 560] },
  { name: "svc-1920x1080", q: `env=682-login&svc=web/web&${common}`, size: [1920, 1080] },
  { name: "svc-stopped-typed", q: `env=main&svc=web/web&${common}`, wait: 1800, action: async (page) => {
    await page.getByTestId("terminal").click();
    await page.keyboard.type("npm run dev -- --host");
    await page.keyboard.press("Enter");
    await page.waitForTimeout(2600);
  } },
  { name: "svc-after-ctrl-c", q: `env=682-login&svc=web/web&${common}`, action: async (page) => {
    await page.getByTestId("terminal").click();
    await page.keyboard.press("Control+c");
    await page.waitForTimeout(900);
  } },
  { name: "svc-command-menu", q: `env=main&svc=web/web&${common}`, wait: 1800, action: async (page) => {
    await page.getByTestId("terminal").click();
    await page.keyboard.type("npm run dev -- --host");
    await page.keyboard.press("Enter");
    await page.waitForTimeout(2600);
    await page.getByTestId("command-chip").click();
    await page.waitForTimeout(300);
  } },
  { name: "svc-env-stale", q: `env=682-login&svc=web/web&stale=1&${common}` },
  { name: "svc-more-menu", q: `env=682-login&svc=web/web&${common}`, action: async (page) => {
    await page.getByRole("button", { name: "更多" }).click();
    await page.waitForTimeout(300);
  } },
  // the tabs 环境变量 and 设置
  { name: "svc-vars", q: `env=pay-page&svc=image-api/api&tab=vars&${common}`, wait: 1800 },
  { name: "svc-settings", q: `env=682-login&svc=web/web&tab=settings&${common}`, wait: 1800 },
  { name: "svc-settings-advanced", q: `env=pay-page&svc=image-api/api&tab=settings&adv=1&${common}`, wait: 1800 },
  { name: "svc-settings-unsaved", q: `env=682-login&svc=web/web&tab=settings&${common}`, wait: 1800, action: async (page) => {
    await page.getByLabel("默认端口").fill("3555");
    await page.locator('[role="tab"][data-tab="terminal"]').click();
    await page.getByRole("dialog", { name: "放弃修改？" }).waitFor();
    await page.waitForTimeout(300);
  } },
  { name: "svc-settings-custom", q: `env=682-login&svc=auth/api&tab=settings&${common}`, wait: 1800 },
  // 「配置文件变动时自动重启」: switched on with its patterns; Vite's note; the chip on the service page (with its tooltip) and paused
  { name: "svc-settings-autorestart", q: `env=main&svc=image-api/api&tab=settings&autorestart=1&${common}`, wait: 1800, action: async (page) => {
    await page.getByTestId("restart-help").scrollIntoViewIfNeeded();
    await page.waitForTimeout(300);
  } },
  { name: "svc-settings-autorestart-vite", q: `env=682-login&svc=web/web&tab=settings&${common}`, wait: 1800, action: async (page) => {
    await page.getByTestId("restart-toggle-row").scrollIntoViewIfNeeded();
    await page.waitForTimeout(300);
  } },
  { name: "svc-autorestart-chip", q: `env=main&svc=image-api/api&autorestart=1&${common}`, wait: 2400, action: async (page) => {
    await page.getByTestId("svc-auto-restart").hover();
    await page.waitForTimeout(900);
  } },
  { name: "svc-autorestart-paused", q: `env=684-refund&svc=image-api/api&autorestart=1&${common}`, wait: 1800, action: async (page) => {
    await page.getByTestId("svc-auto-restart").hover();
    await page.waitForTimeout(900);
  } },
  { name: "svc-settings-append", q: `env=pay-page&svc=image-api/api&tab=settings&adv=1&${common}`, wait: 1800, action: async (page) => {
    await page.locator('[data-section="高级"]').scrollIntoViewIfNeeded();
    await page.waitForTimeout(200);
  } },
  { name: "svc-settings-no-link", q: `env=dark-mode&svc=notes-site/web&tab=settings&project=notes&${common}`, wait: 1800 },
  { name: "select-open", q: `env=682-login&svc=web/web&tab=settings&${common}`, wait: 1800, action: async (page) => {
    await page.getByLabel("启动方式").click();
    await page.keyboard.type("n");
    await page.waitForTimeout(400);
  } },
  // the command palette
  { name: "palette", q: `env=684-refund&${common}`, wait: 1500, action: async (page) => {
    await page.keyboard.press("Control+k");
    await page.keyboard.type("重启 we");
    await page.waitForTimeout(500);
  } },
  { name: "palette-empty", q: `env=684-refund&svc=image-api/api&${common}`, wait: 1500, action: async (page) => {
    await page.keyboard.press("Control+k");
    await page.waitForTimeout(500);
  } },
  // the crash toast: another service goes down while the overview is open
  { name: "toast-crash", q: `env=682-login&${common}`, wait: 1500, action: async (page) => {
    await page.evaluate(() => window.__mockCrash("demo::682-login::web/web"));
    await page.waitForTimeout(1300);
  } },
  { name: "toast", q: `env=pay-page&svc=web/web&${noLink}&${common}`, action: async (page) => {
    await page.getByTestId("toolbar").getByRole("button", { name: "停止 web" }).click();
    await page.waitForTimeout(700);
    await page.getByTestId("nav-processes").click(); // the rows are on the process table
    await page.waitForTimeout(250);
    await page.locator('[data-row="service"][data-repo="image-api"]').click({ button: "right", position: { x: 60, y: 14 } });
    await page.getByRole("menuitem", { name: "复制地址" }).click();
    await page.waitForTimeout(500);
  } },
  // a service's terminal: colours, emoji, Chinese, a progress bar that was redrawn in place, errors marked on the scroll bar
  { name: "env-terminal", q: `env=pay-page&svc=web/web&logdemo=1&${noLink}&${common}`, wait: 5200 },
  { name: "terminal-search", q: `env=pay-page&svc=web/web&logdemo=1&${noLink}&${common}`, wait: 5200, action: async (page) => {
    await page.getByTestId("terminal").click();
    await page.keyboard.press("Control+f");
    await page.getByLabel("搜索终端").fill("vite");
    await page.waitForTimeout(500);
  } },
  // extra terminals are tabs of the service page (ConPTY in the real app): commands and the service's variables
  { name: "svc-terminals", q: `env=pay-page&svc=web/web&${noLink}&${common}`, wait: 1500, action: async (page) => {
    await newTerm(page);
    await page.getByTestId("terminal").click();
    await type(page, "git status");
    await type(page, "echo $env:VITE_DEV_PORT");
    await type(page, "npm -v");
    await newTerm(page, "cmd");
    await page.getByTestId("terminal").click();
    await type(page, "echo %VITE_DEV_PORT%");
    await page.locator(TERM_TAB).first().hover();
    await page.waitForTimeout(300);
  } },
  { name: "svc-terminals-900x560", q: `env=pay-page&svc=web/web&${noLink}&${common}`, size: [900, 560], wait: 1500, action: async (page) => {
    await newTerm(page);
    await newTerm(page, "cmd");
    await newTerm(page);
    await page.getByTestId("terminal").click();
    await type(page, "echo %VITE_DEV_PORT%");
  } },
  { name: "svc-new-term-menu", q: `env=pay-page&svc=web/web&${noLink}&${common}`, wait: 1500, action: async (page) => {
    await newTerm(page);
    await page.getByTestId("new-term-menu").click();
    await page.getByRole("menu").waitFor();
    await page.waitForTimeout(300);
  } },
  // the port popover: normal, with a chosen port, refused, warned, not editable
  { name: "port-popover", q: `env=682-login&svc=web/web&${common}`, wait: 1500, action: (page) => portPopover(page) },
  { name: "port-popover-user", q: `env=682-login&svc=web/web&${common}`, wait: 1500, action: async (page) => {
    await portPopover(page, "3555");
    await page.getByTestId("port-save").click();
    await page.waitForTimeout(800);
    await portPopover(page);
  } },
  { name: "port-popover-error", q: `env=682-login&svc=web/web&${common}`, wait: 1500, action: (page) => portPopover(page, "3000") },
  { name: "port-popover-warning", q: `env=682-login&svc=web/web&${common}`, wait: 1500, action: (page) => portPopover(page, "5432") },
  { name: "port-popover-disabled", q: `env=main&svc=auth/api&${common}`, wait: 1500, action: (page) => portPopover(page) },
  { name: "overview-port-popover", q: `env=682-login&${common}`, wait: 1500, action: async (page) => {
    await page.getByTestId("port-button").first().click();
    await page.getByTestId("port-popover").waitFor();
    await page.waitForTimeout(400);
  } },
  { name: "env-worker", q: `env=main&worker=1&${common}` },
  // switching branches: the branch drop-down in the card or the page header, the dialogs, prompts and refusals
  { name: "branch-switch", q: `env=pay-page&svc=web/web&${noLink}&${common}`, size: [1200, 900], wait: 1800, action: async (page) => {
    await openBranch(page);
    await page.getByRole("option").first().waitFor();
    await page.waitForTimeout(300);
  } },
  { name: "branch-new", q: `env=pay-page&${noLink}&${common}`, size: [1200, 820], wait: 1800, action: async (page) => {
    await openBranch(page);
    await page.getByRole("button", { name: /新建分支/ }).click();
    await page.getByLabel("新分支名").fill("feature/pay-refund");
    await page.waitForTimeout(500);
  } },
  { name: "switch-confirm", q: `env=pay-page&${noLink}&${common}`, size: [1200, 820], wait: 1800, action: async (page) => {
    await openBranch(page);
    await page.locator('[data-branch="develop"]').click();
    await page.getByRole("dialog", { name: /切换 web/ }).waitFor();
    await page.waitForTimeout(300);
  } },
  { name: "switch-error", q: `env=pay-page&${noLink}&${common}`, size: [1200, 820], wait: 1800, action: async (page) => {
    await openBranch(page);
    await page.locator('[data-branch="release/2.3"]').click();
    await page.getByRole("button", { name: "仍然切换" }).click();
    await page.getByTestId("switch-error").waitFor({ timeout: 8000 });
    await page.waitForTimeout(300);
  } },
  { name: "branch-switching", q: `env=pay-page&${noLink}&${common}`, wait: 1800, action: async (page) => {
    await openBranch(page);
    await page.locator('[data-branch="develop"]').click();
    await page.getByRole("button", { name: "仍然切换" }).click();
    await page.waitForTimeout(400);
  } },
  // local configuration files missing in an existing environment
  { name: "missing-local-files", q: `env=684-refund&missing=1&${common}`, size: [1200, 820], wait: 1800, action: async (page) => {
    await page.getByRole("button", { name: "全部启动" }).click();
    await page.getByRole("dialog", { name: /缺少本地配置文件/ }).waitFor();
    await page.waitForTimeout(300);
  } },
  { name: "overview-missing-files", q: `env=684-refund&missing=1&${common}`, wait: 1800 },
  // menus, hover (light and dark)
  { name: "context-menu-env", q: `env=682-login&${common}`, action: async (page) => {
    await page.locator('nav button[data-env="pay-page"]').click({ button: "right" });
    await page.getByRole("menu").waitFor();
    await page.waitForTimeout(300);
  } },
  { name: "context-menu-service", q: `env=pay-page&${noLink}&${common}`, action: async (page) => {
    await page.locator('[data-row="service"][data-repo="web"]').click({ button: "right", position: { x: 60, y: 14 } });
    await page.getByRole("menu").waitFor();
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    await page.waitForTimeout(300);
  } },
  { name: "sidebar-hover", q: `env=682-login&${common}`, action: async (page) => {
    await page.locator('nav button[data-env="pay-page"]').hover();
    await page.waitForTimeout(500);
  } },
  { name: "tooltip", q: `env=684-refund&svc=image-api/api&${common}`, action: async (page) => {
    await page.getByRole("button", { name: "搜索输出" }).hover();
    await page.waitForTimeout(800);
  } },
  { name: "log-links", q: `env=pay-page&svc=web/web&${noLink}&${common}`, action: async (page) => {
    await page.getByTestId("terminal").hover({ position: { x: 600, y: 60 } });
    await page.waitForTimeout(500);
  } },
  // where requests actually go: pay-page's frontend reaches the main environment's image-api although pay-page runs its own
  { name: "outbound-row", q: `env=pay-page&outbound=1&${common}`, action: async (page) => {
    await page.locator('[data-row="service"][data-repo="web"] [data-testid="outbound-chip"][data-wrong-env="true"]').hover();
    await page.waitForTimeout(800);
  } },
  { name: "outbound-list", q: `env=pay-page&svc=web/web&outbound=1&${common}`, action: async (page) => {
    await page.getByTestId("open-vars-btn").click();
    await page.getByTestId("outbound-list").waitFor();
    await page.waitForTimeout(400);
  } },
  { name: "empty", q: `scene=empty&${common}` },
  { name: "empty-dark", q: `scene=empty&theme=dark&${common}` },
  // adding a project
  { name: "add-project-parent", q: `open=add-project&picker=parent&env=682-login&${common}`, wait: 1800 },
  { name: "add-project-unrecognised", q: `open=add-project&picker=unknown&env=682-login&${common}`, wait: 1800, action: async (page) => {
    await page.getByRole("button", { name: "添加" , exact: true }).click();
    await page.waitForTimeout(300);
  } },
  { name: "add-project-error", q: `open=add-project&picker=error&env=682-login&${common}`, wait: 1800 },
  // new environment: the names in "将会创建" can be edited on the spot
  { name: "new-env", q: `open=new-env&env=682-login&${common}`, wait: 1800, action: async (page) => {
    await page.getByLabel("环境名").fill("685-export");
    await page.getByRole("button", { name: "web 的分支名" }).click();
    await page.getByLabel("web 的分支名").fill("feature/685-export-v2");
    await page.waitForTimeout(250);
  } },
  { name: "new-env-invalid", q: `open=new-env&env=682-login&${common}`, wait: 1800, action: async (page) => {
    await page.getByRole("button", { name: "创建" }).click();
    await page.waitForTimeout(300);
  } },
  { name: "new-env-single-instance", q: `open=new-env&env=682-login&${common}`, wait: 1800, action: async (page) => {
    await page.getByRole("checkbox", { name: "改 auth" }).check();
    await page.waitForTimeout(300);
  } },
  { name: "new-env-single", q: `open=new-env&project=notes&env=dark-mode&${common}`, wait: 1800, action: async (page) => {
    await page.getByLabel("环境名").fill("table-of-contents");
    await page.waitForTimeout(200);
  } },
  // adjusting the repository directories, project settings and the rest
  { name: "adjust-repos", q: `open=adjust-repos&env=pay-page&${common}`, wait: 1800 },
  { name: "project-settings", q: `open=project-settings&env=682-login&${common}`, size: [1200, 800], wait: 1800 },
  { name: "delete-env", q: `open=delete-env&env=pay-page&${common}`, wait: 1800 },
  { name: "settings", q: `open=settings&env=682-login&${common}`, wait: 1800 },
  // 设置 → AI 工具: the kovra command line, MCP setups and the text for AGENTS.md
  { name: "settings-ai", q: `open=settings&stab=ai&env=682-login&${common}`, wait: 1800 },
  { name: "settings-ai-bottom", q: `open=settings&stab=ai&env=682-login&${common}`, wait: 1800, action: async (page) => {
    await page.locator("#settings-panel").evaluate((e) => (e.scrollTop = e.scrollHeight));
    await page.waitForTimeout(200);
  } },
  { name: "settings-ai-en", q: `open=settings&stab=ai&env=682-login&lang=en&${common}`, wait: 1800 },
  { name: "settings-ai-none", q: `open=settings&stab=ai&env=682-login&cli=none&${common}`, wait: 1800 },
  { name: "close-confirm", q: `open=close-confirm&env=682-login&${common}`, wait: 1800 },
  { name: "conflict-confirm", q: `open=conflict&env=682-login&${common}`, wait: 1800 },
  // external processes: the page with a selected row, an unfolded ghost and the question on 结束
  // 添加服务: both segments, validation, the error of the backend, removing a service
  { name: "add-service-repo-empty", q: `open=add-service&env=682-login&${common}`, wait: 1800 },
  { name: "add-service-repo", q: `open=add-service&env=682-login&${common}`, wait: 1800, action: async (page) => {
    await pickForAddService(page);
  } },
  { name: "add-service-repo-invalid", q: `open=add-service&env=682-login&${common}`, wait: 1800, action: async (page) => {
    await pickForAddService(page);
    await page.getByRole("dialog", { name: "添加服务" }).getByRole("button", { name: "添加", exact: true }).click();
    await page.waitForTimeout(300);
  } },
  { name: "add-service-form", q: `open=add-service&env=682-login&${common}`, wait: 1800, action: async (page) => {
    const d = page.getByRole("dialog", { name: "添加服务" });
    await d.getByRole("radio", { name: /在现有仓库里加一个服务/ }).click();
    await d.getByLabel("服务名").fill("worker");
    await d.getByLabel("启动命令").fill("python worker.py --queue default");
    await d.getByLabel(/工作目录/).fill("jobs");
    await d.getByLabel(/^端口/).fill("8001");
    await page.waitForTimeout(300);
  } },
  { name: "add-service-form-invalid", q: `open=add-service&env=682-login&${common}`, wait: 1800, action: async (page) => {
    const d = page.getByRole("dialog", { name: "添加服务" });
    await d.getByRole("radio", { name: /在现有仓库里加一个服务/ }).click();
    await d.getByLabel("服务名").fill("a b");
    await d.getByLabel(/^端口/).fill("99999");
    await d.getByRole("button", { name: "添加", exact: true }).click();
    await page.waitForTimeout(300);
  } },
  { name: "add-service-error", q: `open=add-service&addfail=1&env=682-login&${common}`, wait: 1800, action: async (page) => {
    const d = page.getByRole("dialog", { name: "添加服务" });
    await d.getByRole("radio", { name: /在现有仓库里加一个服务/ }).click();
    await d.getByLabel("服务名").fill("worker");
    await d.getByLabel("启动命令").fill("python worker.py");
    await d.getByRole("button", { name: "添加", exact: true }).click();
    await page.waitForTimeout(500);
  } },
  { name: "svc-settings-remove", q: `env=682-login&svc=web/web&tab=settings&${common}`, wait: 1800, action: async (page) => {
    await page.getByTestId("remove-service").scrollIntoViewIfNeeded();
    await page.waitForTimeout(300);
  } },
  { name: "remove-service", q: `env=main&worker=1&svc=image-api/worker&tab=settings&${common}`, wait: 1800, action: async (page) => {
    await page.getByTestId("remove-service").click();
    await page.getByRole("dialog", { name: "从项目中移除这个服务？" }).waitFor();
    await page.waitForTimeout(400);
  } },
  { name: "remove-service-last", q: `env=main&svc=auth/api&tab=settings&${common}`, wait: 1800, action: async (page) => {
    await page.getByTestId("remove-service").click();
    await page.getByRole("dialog", { name: "从项目中移除这个服务？" }).waitFor();
    await page.getByRole("checkbox").check();
    await page.waitForTimeout(400);
  } },
  { name: "ext-page", q: `open=external&ext=1&env=main&${common}`, wait: 1500, action: async (page) => {
    await page.locator('[data-pid="12840"]').getByRole("checkbox").check();
    await page.locator('[data-pid="30412"]').click();
    await page.locator('[data-pid="12840"]').getByRole("button", { name: /^结束/ }).click();
    await page.getByTestId("kill-popover").waitFor();
    await page.waitForTimeout(400);
  } },
  { name: "ext-page-900x560", q: `open=external&ext=1&env=main&${common}`, size: [900, 560], wait: 1500, action: async (page) => {
    await page.locator('[data-pid="30412"]').click();
    await page.waitForTimeout(400);
  } },
  { name: "ext-page-empty", q: `open=external&env=main&${common}`, wait: 1500 },
  { name: "ext-port-lookup", q: `open=external&ext=1&env=main&${common}`, wait: 1500, action: async (page) => {
    await page.getByTestId("ext-search").fill("3306");
    await page.getByTestId("port-lookup").waitFor();
    await page.waitForTimeout(300);
  } },
  { name: "ext-batch", q: `open=ext-batch&ext=1&env=main&${common}`, wait: 1800 },
  { name: "ext-svc", q: `env=main&svc=image-api/api&ext=1&${common}`, wait: 1800 },
  { name: "ext-svc-900x560", q: `env=main&svc=image-api/api&ext=1&${common}`, size: [900, 560], wait: 1800 },
  { name: "ext-svc-blocked", q: `env=main&svc=image-api/api&ext=1&extstale=1&${common}`, wait: 1800, action: async (page) => {
    await page.getByRole("button", { name: /^启动 / }).click();
    await page.getByTestId("ext-bar").waitFor();
    await page.waitForTimeout(400);
  } },
  { name: "ext-overview", q: `env=main&ext=1&${common}`, wait: 1500 },
  { name: "ext-toast", q: `env=main&ext=appear&${common}`, wait: 3200 },
  // the git graph: the table, a selected merge with its files, a search
  { name: "git-graph", q: `open=git-graph&env=main&${common}`, size: [1200, 800], wait: 1800 },
  { name: "git-graph-detail", q: `open=git-graph&env=main&${common}`, size: [1200, 800], wait: 1800, action: async (page) => {
    await page.getByTestId("gg-row").filter({ has: page.locator('[aria-label^="合并提交"]') }).nth(1).click();
    await page.getByTestId("gg-file").first().waitFor();
    await page.waitForTimeout(300);
  } },
  { name: "git-graph-search", q: `open=git-graph&env=main&${common}`, size: [1200, 800], wait: 1800, action: async (page) => {
    await page.getByTestId("gg-search").fill("修复");
    await page.waitForTimeout(500);
  } },
  { name: "ext-conflict", q: `open=external-conflict&ext=1&env=main&${common}`, wait: 1800 },
  // the Git page: the change list, the diff in both views, ticks of single blocks, amend, the console,
  // the empty state, a confirmation that is dangerous, a failing hook, a running operation
  { name: "git-commit", q: `open=git&env=main&${common}`, size: [1280, 800], wait: 1500 },
  { name: "git-diff-side", q: `open=git&env=main&${common}`, size: [1280, 800], wait: 1500, action: async (page) => {
    await page.locator('[data-testid="gl-file"][data-path="src/views/Order.vue"]').click();
    await page.getByTestId("diff-side").waitFor();
    await page.waitForTimeout(400);
  } },
  { name: "git-diff-unified", q: `open=git&env=main&${common}`, size: [1280, 800], wait: 1500, action: async (page) => {
    await page.locator('[data-testid="gl-file"][data-path="src/views/Order.vue"]').click();
    await page.getByTestId("diff-side").waitFor();
    await page.getByTestId("diff-mode-unified").click();
    await page.getByTestId("diff-unified").waitFor();
    await page.waitForTimeout(300);
  } },
  { name: "git-diff-partial", q: `open=git&env=main&${common}`, size: [1280, 800], wait: 1500, action: async (page) => {
    await page.locator('[data-testid="gl-file"][data-path="src/views/Order.vue"]').click();
    await page.getByTestId("diff-side").waitFor();
    await page.getByTestId("hunk-check").nth(1).click();
    await page.getByTestId("commit-message").fill("feat: 订单管理页面");
    await page.waitForTimeout(300);
  } },
  { name: "git-commit-amend", q: `open=git&env=main&gitwork=pushed&${common}`, size: [1280, 800], wait: 1500, action: async (page) => {
    await page.getByTestId("amend").check();
    await page.waitForTimeout(300);
  } },
  { name: "git-special-files", q: `open=git&env=main&${common}`, size: [1280, 800], wait: 1500, action: async (page) => {
    await page.locator('[data-testid="gl-file"][data-path="src/router.ts"]').click();
    await page.getByTestId("banner-conflict").waitFor();
    await page.waitForTimeout(400);
  } },
  { name: "git-binary", q: `open=git&env=main&${common}`, size: [1280, 800], wait: 1500, action: async (page) => {
    await page.locator('[data-testid="gl-file"][data-path="public/logo.png"]').click();
    await page.getByTestId("diff-binary").waitFor();
    await page.waitForTimeout(300);
  } },
  { name: "git-console", q: `open=git&env=main&${common}`, size: [1280, 800], wait: 1500, action: async (page) => {
    await page.getByTestId("commit-message").fill("feat: 订单管理页面");
    await page.keyboard.press("Control+Enter");
    await page.waitForTimeout(700);
    await page.getByTestId("git-more").click();
    await page.getByRole("menuitem", { name: "Git 控制台" }).click();
    await page.getByTestId("console-entry").first().waitFor();
    // (the toast of the commit sits behind the dialog's backdrop: it cannot cover the buttons)
    await page.waitForTimeout(500);
  } },
  { name: "git-empty", q: `open=git&env=main&gitwork=clean&${common}`, size: [1280, 800], wait: 1500 },
  { name: "git-discard-confirm", q: `open=git&env=682-login&${common}`, size: [1280, 800], wait: 1500, action: async (page) => {
    await page.locator('[data-testid="gl-file"][data-path="src/views/Login.vue"]').click({ button: "right" });
    await page.getByRole("menuitem", { name: /^回滚…/ }).click();
    await page.getByTestId("discard-running").waitFor();
    await page.waitForTimeout(300);
  } },
  { name: "git-hook-failed", q: `open=git&env=main&gitwork=hook&${common}`, size: [1280, 800], wait: 1500, action: async (page) => {
    await page.getByTestId("commit-message").fill("fix: 修复订单");
    await page.getByTestId("commit-btn").click();
    await page.getByTestId("hook-output").waitFor();
    await page.waitForTimeout(300);
  } },
  { name: "git-operation", q: `open=git&env=main&gitwork=slow&${common}`, size: [1280, 800], wait: 1500, action: async (page) => {
    await page.getByTestId("git-fetch").click();
    await page.getByTestId("git-op").waitFor();
    await page.waitForTimeout(1500);
  } },
  { name: "git-auth-error", q: `open=git&env=main&gitwork=authfail&${common}`, size: [1280, 800], wait: 1500, action: async (page) => {
    await page.getByTestId("git-fetch").click();
    await page.getByTestId("toast-output-toggle").waitFor();
    await page.getByTestId("toast-output-toggle").click();
    await page.waitForTimeout(600);
  } },
  { name: "git-narrow", q: `open=git&env=main&${common}`, size: [900, 560], wait: 1500, action: async (page) => {
    await page.getByTestId("gl-file").filter({ hasText: "windows.ini" }).first().click(); // (the list is virtual and shows few rows at this height: a file of the first rows)
    await page.getByTestId("diff-unified").waitFor();
    await page.waitForTimeout(300);
  } },
  // the branch popup with a submenu, the push dialog, the update dialog, a merge with conflicts, a compare tab
  { name: "git-branches", q: `open=git&env=main&gitwork=clean&${common}`, size: [1280, 800], wait: 1500, action: async (page) => {
    await page.getByTestId("branch-chip").click();
    await page.getByTestId("branch-row").first().waitFor();
    await page.getByTestId("branch-search").fill("");
    await page.locator('[data-testid="branch-row"][data-branch="develop"][data-kind="local"]').last().hover();
    await page.keyboard.press("ArrowRight");
    await page.getByTestId("branch-submenu").waitFor();
    await page.waitForTimeout(500);
  } },
  { name: "git-push", q: `open=git&env=main&${common}`, size: [1280, 800], wait: 1500, action: async (page) => {
    await page.getByTestId("git-ahead").click();
    const d = page.getByRole("dialog", { name: /^推送 / });
    await d.getByTestId("ref-file").first().waitFor();
    await page.waitForTimeout(500);
  } },
  { name: "git-update", q: `open=git&env=main&${common}`, size: [1280, 800], wait: 1500, action: async (page) => {
    await page.getByTestId("git-behind").click();
    await page.getByRole("dialog", { name: "更新项目" }).waitFor();
    await page.waitForTimeout(400);
  } },
  { name: "git-conflict", q: `open=git&env=main&gitwork=merging&${common}`, size: [1280, 800], wait: 1500, action: async (page) => {
    await page.getByTestId("git-state-bar").waitFor();
    await page.locator('[data-testid="gl-file"][data-path="src/router.ts"]').click();
    await page.getByTestId("git-diff").waitFor();
    await page.waitForTimeout(500);
  } },
  { name: "git-compare", q: `open=git&env=main&gitwork=clean&${common}`, size: [1280, 800], wait: 1500, action: async (page) => {
    await page.getByTestId("branch-chip").click();
    await page.getByTestId("branch-row").first().waitFor();
    await page.getByTestId("branch-search").fill("develop");
    await page.keyboard.press("ArrowRight");
    await page.locator('[data-testid="branch-submenu"] [data-menu-id="compare"]').click();
    await page.getByTestId("git-diff").waitFor();
    await page.waitForTimeout(600);
  } },
  // the Git page: the log's context menu and what it opens
  { name: "git-log-menu", q: `open=git&gittab=log&env=main&${common}`, size: [1280, 800], wait: 1500, action: async (page) => {
    await page.locator('[data-testid="gg-row"]').filter({ has: page.locator('[data-testid="gg-pill"][data-kind="head"]') }).first().click({ button: "right" });
    await page.getByRole("menu", { name: "提交" }).waitFor();
    await page.waitForTimeout(300);
  } },
  { name: "git-log-reset", q: `open=git&gittab=log&env=main&${common}`, size: [1280, 800], wait: 1500, action: async (page) => {
    await page.locator('[data-testid="gg-row"]').nth(14).click({ button: "right" });
    await page.getByRole("menuitem", { name: /重置到此/ }).click();
    const d = page.getByRole("dialog", { name: /^将 / });
    await d.getByTestId("reset-summary").waitFor();
    await d.getByTestId("reset-mode-hard").locator('[role="radio"]').click();
    await page.waitForTimeout(300);
  } },
  { name: "git-log-reword", q: `open=git&gittab=log&env=main&${common}`, size: [1280, 800], wait: 1500, action: async (page) => {
    await page.locator('[data-testid="gg-row"]').filter({ has: page.locator('[data-testid="gg-pill"][data-kind="head"]') }).first().click({ button: "right" });
    await page.getByRole("menuitem", { name: "编辑提交消息…" }).click();
    const d = page.getByRole("dialog", { name: "编辑提交消息" });
    await d.getByTestId("reword-text").waitFor();
    await d.getByTestId("reword-text").press("End");
    await d.getByTestId("reword-text").type("（补充消息）\n\n这个修复同时覆盖了最后一页的情况。");
    await page.waitForTimeout(300);
  } },
  { name: "git-log-filters", q: `open=git&gittab=log&env=main&${common}`, size: [1280, 800], wait: 1500, action: async (page) => {
    await page.getByTestId("gg-filter-author").click();
    await page.locator('[data-testid="gg-fa-option"]').first().click();
    await page.keyboard.press("Escape");
    await page.getByTestId("gg-filter-date").click();
    await page.getByTestId("gg-fd-30d").click();
    await page.keyboard.press("Escape");
    await page.getByTestId("gg-highlight").click();
    await page.getByRole("menuitem", { name: "我的提交" }).click();
    await page.waitForTimeout(500);
    await page.getByTestId("gg-filter-branch").click();
    await page.getByTestId("gg-fb-list").waitFor();
    await page.waitForTimeout(400);
  } },
  { name: "git-log-pick-conflict", q: `open=git&gittab=log&env=main&gitwork=pickconflict&${common}`, size: [1280, 800], wait: 1500, action: async (page) => {
    await page.getByTestId("gg-row").first().click({ button: "right" });
    await page.getByRole("menuitem", { name: "优选", exact: true }).click();
    await page.getByTestId("git-state-bar").waitFor();
    await page.waitForTimeout(500);
  } },
  { name: "git-stash", q: `open=git&gittab=stash&env=main&${common}`, size: [1280, 800], wait: 1600, action: async (page) => {
    await page.getByTestId("stash-row").first().waitFor();
    await page.waitForTimeout(500);
  } },
  { name: "git-stash-new", q: `open=git&gittab=stash&env=main&${common}`, size: [1280, 800], wait: 1600, action: async (page) => {
    await page.getByTestId("stash-new").click();
    await page.getByTestId("stash-message").fill("试一下新的导出");
    await page.getByTestId("stash-untracked").check();
    await page.waitForTimeout(400);
  } },
  { name: "git-conflicts", q: `open=git&env=main&gitwork=conflicts&${common}`, size: [1280, 800], wait: 1600, action: async (page) => {
    await page.getByTestId("state-resolve").click();
    await page.getByTestId("conflict-row").first().waitFor();
    await page.waitForTimeout(400);
  } },
  { name: "git-merge", q: `open=git&env=main&gitwork=conflicts&mergefile=src/router.ts&${common}`, size: [1280, 800], wait: 1800, action: async (page) => {
    await page.getByTestId("git-merge").waitFor();
    await page.getByTestId("merge-band").first().waitFor();
    await page.waitForTimeout(500);
  } },
  { name: "git-merge-narrow", q: `open=git&env=main&gitwork=conflicts&mergefile=src/router.ts&${common}`, size: [900, 560], wait: 1800, action: async (page) => {
    await page.getByTestId("git-merge").waitFor();
    await page.getByTestId("merge-band").first().waitFor();
    await page.waitForTimeout(500);
  } },
  // the file viewer with Annotate, the history of a file, the interactive rebase dialog, the remotes dialog, a tag menu
  { name: "git-file-annotate", q: `open=git&env=main&viewfile=src/api/client.ts&annotate=1&${common}`, size: [1280, 800], wait: 1800, action: async (page) => {
    await page.getByTestId("anno-cell").first().waitFor();
    await page.locator('[data-testid="anno-cell"][data-start="true"]').nth(3).hover();
    await page.getByTestId("anno-tip").waitFor();
    await page.waitForTimeout(300);
  } },
  { name: "git-file-history", q: `open=git&env=main&viewhist=src/api/client.ts&${common}`, size: [1280, 800], wait: 1800, action: async (page) => {
    await page.getByTestId("history-row").nth(1).click();
    await page.getByTestId("diff-row").first().waitFor();
    await page.waitForTimeout(400);
  } },
  { name: "git-rebase", q: `open=git&env=main&ggrepo=image-api&gittab=log&gitwork=allpushed&${common}`, size: [1280, 800], wait: 1800, action: async (page) => {
    const rows = page.locator('[data-testid="gg-row"]');
    await rows.nth(2).click({ button: "right" });
    await page.getByRole("menuitem", { name: /交互式变基/ }).click();
    const r = page.getByTestId("rebase-row");
    await r.first().waitFor();
    await r.nth(1).focus();
    await page.keyboard.press("r");
    await r.nth(2).focus();
    await page.keyboard.press("s");
    await page.waitForTimeout(500);
  } },
  { name: "git-remotes", q: `open=git&env=main&gitdialog=remotes&${common}`, size: [1280, 800], wait: 1600, action: async (page) => {
    await page.getByTestId("remote-row").first().waitFor();
    await page.getByTestId("remote-add").click();
    await page.getByTestId("remote-name").fill("backup");
    await page.getByTestId("remote-url").fill("https://deploy:s3cret@git.example.com/team/web.git");
    await page.waitForTimeout(700);
  } },
  { name: "git-tag-menu", q: `open=git&env=main&${common}`, size: [1280, 800], wait: 1600, action: async (page) => {
    await page.getByTestId("branch-chip").click();
    await page.getByTestId("branch-group").filter({ hasText: "标签" }).click();
    await page.getByTestId("tag-row").first().click({ button: "right" });
    await page.getByTestId("branch-submenu").waitFor();
    await page.waitForTimeout(400);
  } },
  // the merge dialog, the rebase dialog, a rebase waiting at an edit, the squash dialog, the shelf, the apply patch dialog, a diff with syntax colours
  { name: "git-merge-dialog", q: `open=git&env=main&ggrepo=web&gitdialog=merge&target=feature/refactor-auth&${common}`, size: [1280, 800], wait: 1600, action: async (page) => {
    const d = page.getByRole("dialog", { name: /合并到/ });
    await d.getByTestId("merge-target").waitFor();
    await d.getByRole("heading").first().click();
    await page.waitForTimeout(300);
    await d.getByTestId("chip-no_ff").click();
    await d.getByTestId("chip-message").click();
    await d.getByTestId("merge-message").fill("Merge: 重构登录流程");
    await d.getByTestId("chip-squash").hover();
    await page.waitForTimeout(600);
  } },
  { name: "git-rebase-dialog", q: `open=git&env=main&ggrepo=web&gitdialog=rebaseOnto&target=develop&${common}`, size: [1280, 800], wait: 1600, action: async (page) => {
    const d = page.getByRole("dialog", { name: /变基/ });
    await d.getByTestId("rebase-onto").waitFor();
    await d.getByRole("heading").first().click();
    await page.waitForTimeout(300);
    await d.getByTestId("rebase-use-from").check();
    await d.getByTestId("rebase-from").fill("main");
    await d.getByRole("heading").first().click();
    await d.getByTestId("chip-keep_empty").click();
    await page.waitForTimeout(800);
  } },
  { name: "git-edit-stop", q: `open=git&env=main&ggrepo=image-api&gitwork=editstop&${common}`, size: [1280, 800], wait: 1600, action: async (page) => {
    await page.getByTestId("git-state-bar").waitFor();
    await page.getByTestId("state-modify").click();
    await page.getByTestId("stop-note").waitFor();
    await page.getByTestId("commit-message").fill("feat: 订单导出 CSV（补上表头）");
    await page.waitForTimeout(500);
  } },
  { name: "git-squash-dialog", q: `open=git&env=main&ggrepo=image-api&gittab=log&gitwork=allpushed&${common}`, size: [1280, 800], wait: 1800, action: async (page) => {
    const rows = page.locator('[data-testid="gg-row"]');
    await rows.nth(0).click();
    await rows.nth(1).click({ modifiers: ["Control"] });
    await rows.nth(1).click({ button: "right" });
    await page.getByRole("menuitem", { name: /压缩 2 个提交/ }).click();
    await page.getByTestId("squash-message").waitFor();
    await page.waitForTimeout(600);
  } },
  { name: "git-shelf", q: `open=git&env=main&ggrepo=web&gittab=stash&${common}`, size: [1280, 800], wait: 1600, action: async (page) => {
    await page.getByTestId("part-shelf").click();
    await page.getByTestId("shelf-file").first().waitFor();
    await page.getByTestId("git-diff").waitFor();
    await page.waitForTimeout(800);
  } },
  { name: "git-patch-apply", q: `open=git&env=main&ggrepo=web&gitdialog=patchApply&${common}`, size: [1280, 800], wait: 1600, action: async (page) => {
    const d = page.getByRole("dialog", { name: "应用补丁" });
    await d.getByTestId("patch-from-file").click();
    await d.getByTestId("patch-files").locator("li").first().waitFor();
    await page.waitForTimeout(600);
  } },
  { name: "git-diff-syntax", q: `open=git&env=main&ggrepo=web&gitfile=src/api/order.ts&${common}`, size: [1280, 800], wait: 1800, action: async (page) => {
    await page.getByTestId("git-diff").waitFor();
    await page.locator('[data-testid="git-diff"] [class*="syn-"]').first().waitFor({ timeout: 8000 });
    await page.waitForTimeout(500);
  } },
];

// the process table without a filter, the merged logs page and a process's 日志 tab
SHOTS.push(
  { name: "overview-all", q: `env=main&${common}`, wait: 1500, action: async (page) => {
    await page.getByTestId("env-row").first().click(); // clears the filter that the address set
    await page.waitForTimeout(400);
  } },
  { name: "logs-page", q: `env=main&${common}`, wait: 1500, action: async (page) => {
    await page.getByTestId("nav-logs").click();
    await page.waitForTimeout(1500);
  } },
  { name: "svc-logs", q: `env=682-login&svc=web/web&${common}`, wait: 1500, action: async (page) => {
    await page.getByRole("tab", { name: /^日志/ }).click();
    await page.waitForTimeout(800);
  } },
);

// the same pages in the dark theme
for (const n of ["git-commit", "git-diff-side", "git-diff-unified", "git-diff-partial", "git-commit-amend", "git-special-files", "git-binary", "git-console", "git-empty", "git-discard-confirm", "git-hook-failed", "git-operation", "git-auth-error", "git-narrow", "git-branches", "git-push", "git-update", "git-conflict", "git-compare", "git-log-menu", "git-log-reset", "git-log-reword", "git-log-filters", "git-log-pick-conflict", "git-stash", "git-stash-new", "git-conflicts", "git-merge", "git-merge-narrow", "git-file-annotate", "git-file-history", "git-rebase", "git-remotes", "git-tag-menu", "git-merge-dialog", "git-rebase-dialog", "git-edit-stop", "git-squash-dialog", "git-shelf", "git-patch-apply", "git-diff-syntax"]) {
  const base = SHOTS.find((x) => x.name === n);
  if (base) SHOTS.push({ ...base, name: `${n}-dark`, q: `${base.q}&theme=dark` });
}
for (const n of ["overview-all", "logs-page", "svc-logs", "overview-crashed", "overview-main", "overview-hints", "svc-vars-hint", "new-env-single-instance", "svc-running", "svc-crashed", "svc-not-started", "svc-stopped-typed", "svc-command-menu", "svc-vars", "svc-settings", "svc-settings-advanced", "svc-settings-unsaved", "palette", "palette-empty", "toast-crash", "toast", "env-terminal", "svc-terminals", "svc-new-term-menu", "port-popover", "port-popover-user", "port-popover-error", "port-popover-warning", "port-popover-disabled", "overview-port-popover", "terminal-search", "overview-long-names", "project-settings", "settings", "settings-ai", "settings-ai-bottom", "settings-ai-en", "context-menu-env", "context-menu-service", "sidebar-hover", "branch-switching", "overview-900x560", "svc-900x560", "ext-page", "ext-page-900x560", "ext-page-empty", "ext-port-lookup", "ext-batch", "ext-svc", "ext-svc-blocked", "ext-overview", "ext-toast", "ext-conflict", "add-service-repo-empty", "add-service-repo", "add-service-repo-invalid", "add-service-form", "add-service-form-invalid", "add-service-error", "svc-settings-remove", "remove-service", "remove-service-last", "git-graph", "git-graph-detail", "git-graph-search", "svc-settings-autorestart", "svc-settings-autorestart-vite", "svc-autorestart-chip", "svc-autorestart-paused"]) {
  const base = SHOTS.find((x) => x.name === n);
  if (base) SHOTS.push({ ...base, name: `${n}-dark`, q: `${base.q}&theme=dark` });
}

for (const n of ["outbound-row", "outbound-list"]) {
  const base = SHOTS.find((x) => x.name === n);
  if (base) SHOTS.push({ ...base, name: `${n}-dark`, q: `${base.q}&theme=dark` });
}

for (const n of ["outbound-row", "outbound-list"]) {
  const base = SHOTS.find((x) => x.name === n);
  if (base) SHOTS.push({ ...base, name: `${n}-dark`, q: `${base.q}&theme=dark` });
}

const only = process.argv.slice(2);
const server = await preview({ root, preview: { port: 4399, strictPort: false, open: false } });
const base = server.resolvedUrls.local[0].replace(/\/$/, "");
const browser = await chromium.launch({ channel: "msedge" });
const failed = [];
try {
  for (const s of SHOTS) {
    if (only.length && !only.includes(s.name)) continue;
    const [w, h] = s.size ?? [1200, 760];
    const ctx = await browser.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: 1, locale: "zh-CN" });
    const page = await ctx.newPage();
    page.on("pageerror", (e) => console.error(`[${s.name}] pageerror:`, e.message));
    page.on("console", (m) => m.type() === "error" && console.error(`[${s.name}] console:`, m.text()));
    try {
      await page.goto(`${base}/?${s.q}`);
      await page.waitForTimeout(s.wait ?? 1300);
      page.setDefaultTimeout(8000);
      if (s.action) await s.action(page);
      await page.screenshot({ path: join(outDir, `${s.name}.png`) });
      console.log("wrote", join(outDir, `${s.name}.png`));
    } catch (e) {
      // one scene that no longer matches the interface must not stop the others; it is listed at the end
      failed.push(`${s.name}: ${String(e.message).split("\n")[0]}`);
    }
    await ctx.close();
  }
  if (failed.length) console.error(`\n${failed.length} screenshot(s) not taken:\n  ${failed.join("\n  ")}`);

  // logo preview: tile at several sizes on light and dark, plus the mono mark
  if (!only.length || only.includes("logo")) {
    const ctx = await browser.newContext({ viewport: { width: 1000, height: 760 }, deviceScaleFactor: 1 });
    const page = await ctx.newPage();
    const svg = (await import("node:fs")).readFileSync(join(root, "src/assets/logo.svg"), "utf8");
    const mono = (await import("node:fs")).readFileSync(join(root, "src/assets/logo-mono.svg"), "utf8");
    const tile = (n) => `<div style="width:${n}px;height:${n}px">${svg.replace(/width="512" height="512"/, `width="${n}" height="${n}"`)}</div>`;
    const monoMark = (n, c) => `<div style="width:${n}px;height:${n}px;color:${c}">${mono.replace(/#000/g, c).replace(/width="512" height="512"/, `width="${n}" height="${n}"`)}</div>`;
    const row = (bg, fg) => `<div style="background:${bg};color:${fg};padding:24px 28px;display:flex;align-items:flex-end;gap:28px;flex:1">
      ${[256, 128, 64, 48, 32, 24, 16].map((n) => `<div style="text-align:center;font:11px ui-monospace,Consolas,monospace">${tile(n)}<div style="margin-top:6px">${n}px</div></div>`).join("")}
      <div style="margin-left:auto;text-align:center;font:11px ui-monospace,Consolas,monospace;display:flex;gap:20px;align-items:flex-end">
        <div>${monoMark(64, fg === "#fff" ? "#C7F08A" : "#1D4A3C")}<div style="margin-top:6px">mono 64</div></div>
        <div>${monoMark(24, fg === "#fff" ? "#C7F08A" : "#1D4A3C")}<div style="margin-top:6px">mono 24</div></div>
      </div>
    </div>`;
    await page.setContent(`<body style="margin:0;display:flex;flex-direction:column;height:100vh;font-family:system-ui">
      <div style="padding:14px 28px;font:600 15px system-ui;background:#f4f5f4;color:#09090b">Kovra logo · 流体道岔 K（src/assets/logo.svg）</div>
      ${row("#f2f5ef", "#122919")}${row("#122919", "#fff")}</body>`);
    await page.screenshot({ path: join(outDir, "logo.png") });
    console.log("wrote docs/screenshots/logo.png");
    await ctx.close();
  }
} finally {
  await browser.close();
  await server.close();
}
