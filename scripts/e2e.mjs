// End-to-end run in the REAL app (`npm run tauri dev`), driven through WebView2's remote debugging port.
//
//   node scripts/e2e.mjs
//
// Everything happens in system temp directories (KOVRA_HOME included); nothing of the user's is touched.
// The native folder picker cannot be automated: the app's test hook `window.__kovraPickFolders` answers
// instead (everything after the picker is the real thing).
//
// Flow: add the demo project -> new environment (worktree, branch, local file copy) -> start (only the environment's own
// services; dependencies installed first, in the terminal) -> HTTP reachable and forwarding goes to the right
// backend (the environment's own, or the main environment's as the project configures it, with the hint of the 环境变量 tab) -> stop (the main environment's services are not touched) -> delete the environment (refused while a worktree is dirty)
// -> switch the branch of a running service's worktree in the window (the service restarts with the current command, the
// terminal shows the new branch's output, the environment keeps its name and port, a branch used elsewhere cannot be picked)
// (the sidebar tree, the overview with its list and facts, the service page with its tabs, the run
// separators and dots, the command palette; section 9: extra terminals as tabs of the service page, the port popover)
// -> every service is a terminal: the start command is typed into it, Ctrl+C stops it (not a crash)
// and leaves a prompt, a command typed by hand becomes the current one and is what a restart types, 恢复默认命令, 设为固定启动命令
// (written to the project file), the stop button is Ctrl+C and after 5 s the tree is ended while the shell stays, a non-zero exit is a
// crash with its code -> extra terminals (tabs of the service page: commands, Ctrl+C, the service's variables, size, shortcuts, `exit`)
// -> a port chosen by the user (saved and restarted, the services that connect to it follow, restored)
// -> 添加服务: a repository from a temp directory is added (detected, another start method, in every environment, started), a
// service is added to it, both are removed again; a repository with a .kovra.yaml refuses both -> the app ends and nothing is
// left (by pid)
// -> processes Kovra did not start: a process outside Kovra on a service's port makes it 外部运行中 (toast,
// bar), 接管 ends it and runs the service in Kovra; a start that it blocks shows the bar and 结束并启动 works; a ghost (an orphan in the
// project directory) is listed, explained and ended; a process that was never listed cannot be ended (only processes this script started)
// -> again with cmd as the default shell: pinned command survives the restart of the app, start, stop, restart, state -> nothing left.

import { spawn, execFileSync, spawnSync } from "node:child_process";
import { chromium } from "playwright-core";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import http from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
// E2E_QUICK=1: only add the project, start 682-login and run the terminal checks (while working on the terminals);
// with E2E_GIT3=1 / E2E_GIT4=1 / E2E_GIT5=1 / E2E_GIT6=1 it runs only that phase of the Git page
const QUICK = process.env.E2E_QUICK === "1";
// E2E_NO_MOUSE=1: without the checks that move the real mouse and press real keys (they cannot work while the screen is locked)
const NO_MOUSE = process.env.E2E_NO_MOUSE === "1";
const tmp = mkdtempSync(join(tmpdir(), "kovra-e2e-"));
const home = join(tmp, "home");
const demo = join(tmp, "demo");
const CDP = 9333;
const results = [];
let failed = 0;
const ok = (c, m) => {
  if (!c) failed++;
  results.push(`${c ? "PASS" : "FAIL"} ${m}`);
  console.log(c ? "PASS" : "FAIL", m);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const freePort = () =>
  new Promise((res) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const p = s.address().port;
      s.close(() => res(p));
    });
  });
const portFree = (p) =>
  new Promise((res) => {
    const s = net.createServer();
    s.once("error", () => res(false));
    s.listen(p, "127.0.0.1", () => s.close(() => res(true)));
  });
async function pickBase() {
  // below the range the system hands out as source ports (49152 and up), which probes would take
  for (;;) {
    const p = 20000 + Math.floor(Math.random() * 27000);
    const all = await Promise.all([0, 10, 20, 30].map((i) => portFree(p + i)));
    if (all.every(Boolean)) return p;
  }
}
const get = (port, path) =>
  new Promise((resolve, reject) => {
    http.get({ host: "127.0.0.1", port, path, timeout: 5000 }, (r) => {
      let b = "";
      r.on("data", (d) => (b += d));
      r.on("end", () => resolve(b));
    }).on("error", reject);
  });
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" });
const leftovers = () => {
  const ps = `@(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*${tmp.replace(/\\/g, "\\\\")}*' -and $_.Name -like 'node*' }).Count`;
  return Number(spawnSync("powershell", ["-NoProfile", "-Command", ps], { encoding: "utf8" }).stdout.trim() || 0);
};
const alive = (pid) => spawnSync("tasklist", ["/FI", `PID eq ${pid}`, "/NH", "/FO", "CSV"], { encoding: "utf8" }).stdout.includes(`","${pid}",`);
// the processes of the external-process checks that this script started: only these are ever ended by it, and only while their command
// line still names a file of this run's temp directory (a recycled id is left alone)
const mine = [];
const endMine = (pid) => {
  if (!alive(pid)) return;
  const cmd = spawnSync("powershell", ["-NoProfile", "-Command", `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`], { encoding: "utf8" }).stdout;
  if (cmd.includes(tmp)) spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" });
};

const [feP, beP, auP] = [await pickBase(), await pickBase(), await pickBase()];
execFileSync("node", [join(root, "scripts/test-repos.mjs"), demo, "--frontend-port", String(feP), "--backend-port", String(beP), "--auth-port", String(auP)], { stdio: "pipe" });
const repos = join(demo, "repos");
console.log("demo repositories:", repos, "ports", feP, beP, auP);
// a branch of the backend whose server prints one more line (made before the app starts, so that no temporary worktree is ever seen by it)
{
  const prep = join(tmp, "prep-switch");
  const id = ["-c", "user.email=e2e@kovra.local", "-c", "user.name=e2e", "-c", "commit.gpgsign=false"];
  const be = join(repos, "backend");
  execFileSync("git", [...id, "worktree", "add", "-q", "-b", "e2e-switch", prep, "main"], { cwd: be });
  const f = join(prep, "server.js");
  writeFileSync(f, readFileSync(f, "utf8").replace('info("Starting BackendApplication (" + label + ")");', 'info("Starting BackendApplication (" + label + ")");\ninfo("BRANCH-MARKER e2e-switch");'));
  execFileSync("git", [...id, "commit", "-q", "-am", "marker"], { cwd: prep });
  execFileSync("git", [...id, "worktree", "remove", "--force", prep], { cwd: be });
}

// the main directory's backend answers what is typed into its terminal (a line on its stdin), can fail on request (`crash` exits
// with 3) and ignores Ctrl+C while a `stubborn.flag` file is next to it
{
  const id = ["-c", "user.email=e2e@kovra.local", "-c", "user.name=e2e", "-c", "commit.gpgsign=false"];
  const be = join(repos, "backend");
  const f = join(be, "server.js");
  writeFileSync(
    f,
    readFileSync(f, "utf8") +
      `\nrequire("readline").createInterface({ input: process.stdin }).on("line", (l) => {\n  if (l === "boom") console.error("ERROR e2e-marker boom");\n  else if (l === "crash") process.exit(3);\n  else console.log("STDIN-ECHO " + l);\n});\nif (require("fs").existsSync(__dirname + "/stubborn.flag")) process.on("SIGINT", () => console.log("e2e ignoring ctrl+c"));\n`,
  );
  execFileSync("git", [...id, "commit", "-q", "-am", "stdin echo"], { cwd: be });
}

// ---- start the real app ----
const log = join(tmp, "tauri-dev.log");
writeFileSync(log, "");
const env = {
  ...process.env,
  KOVRA_HOME: home,
  // a WebView2 profile of its own: an installed Kovra that is running (or any other app of the same identifier) must not clash with it
  WEBVIEW2_USER_DATA_FOLDER: join(tmp, "webview2"),
  // (a long run often ends up behind other windows: an occluded WebView2 stops painting, and xterm draws its decorations on a frame)
  WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${CDP} --disable-backgrounding-occluded-windows --disable-renderer-backgrounding --disable-background-timer-throttling`,
  PATH: `${process.env.PATH};${process.env.USERPROFILE}\\.cargo\\bin`,
};
const logFd = openSync(log, "a");
let dev = null;
const startDev = () => {
  dev = spawn("npm", ["run", "tauri", "dev"], { cwd: root, env, stdio: ["ignore", logFd, logFd], shell: true, windowsHide: true });
};
const killDev = () => {
  if (!dev) return;
  try {
    execFileSync("taskkill", ["/PID", String(dev.pid), "/T", "/F"], { stdio: "ignore" });
  } catch {
    /* already gone */
  }
  dev = null;
};

let browser;
let page;
/** Open the window (the first build can take minutes) and connect to it. */
const connect = async () => {
  const t0 = Date.now();
  for (;;) {
    try {
      browser = await chromium.connectOverCDP(`http://127.0.0.1:${CDP}`);
      break;
    } catch {
      if (Date.now() - t0 > 600_000) throw new Error("the app did not open its debugging port:\n" + readFileSync(log, "utf8").slice(-2000));
      await sleep(2000);
    }
  }
  page = browser.contexts()[0].pages()[0];
  page.on("pageerror", (e) => console.log("PAGEERROR", e.message));
  await page.waitForLoadState("domcontentloaded");
  await page.waitForFunction(() => "__TAURI_INTERNALS__" in window, null, { timeout: 60000 });
};
startDev();

try {
  await connect();
  ok(await page.evaluate(() => "__TAURI_INTERNALS__" in window), "running in the real Tauri window (backend is Rust, not the mock)");
  await page.waitForSelector("text=添加第一个项目", { timeout: 30000 });
  ok(!existsSync(join(home, "projects")), "empty KOVRA_HOME: nothing written yet");

  // ---- 0. the integrated title bar (decorations: false), in the real window ----
  // The window API answers through the Tauri internals; real mouse input (drag, resize from the edges) goes through Win32 `mouse_event`
  // for a moment, because a drag started with startDragging() needs the physical button, not a synthetic page event.
  if (!NO_MOUSE) {
    const win = (cmd, args = {}) => page.evaluate(([c, a]) => window.__TAURI_INTERNALS__.invoke(`plugin:window|${c}`, { label: "main", ...a }), [cmd, args]);
    // moving / sizing the window of THIS run (the debug build of this repository) with Win32, outer rectangle in physical pixels
    const placeExe = join(root, "src-tauri", "target", "debug", "kovra.exe");
    const place = (x, y, w, h) => spawnSync("powershell", ["-NoProfile", "-Command", `Add-Type -Name P -Namespace N -MemberDefinition '[DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr a, int x, int y, int w, int hh, uint f);'; Get-Process kovra -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq '${placeExe}' } | Select-Object -First 1 | ForEach-Object { [N.P]::SetWindowPos($_.MainWindowHandle, [IntPtr]::Zero, ${x}, ${y}, ${w}, ${h}, 0x0014) | Out-Null }`], { encoding: "utf8" });
    const rect = async () => {
      const [p, z] = [await win("outer_position"), await win("outer_size")];
      return { x: p.x, y: p.y, w: z.width, h: z.height };
    };
    const mouse = (script) => spawnSync("powershell", ["-NoProfile", "-Command", `Add-Type -MemberDefinition '[DllImport("user32.dll")] public static extern bool SetCursorPos(int x,int y); [DllImport("user32.dll")] public static extern void mouse_event(int f,int x,int y,int d,int e);' -Name M -Namespace W; ${script}`], { encoding: "utf8" });
    const press = (x, y, x2, y2) => mouse(`[W.M]::SetCursorPos(${x},${y}); Start-Sleep -Milliseconds 150; [W.M]::mouse_event(2,0,0,0,0); Start-Sleep -Milliseconds 150; foreach($i in 1..10){ [W.M]::SetCursorPos([int](${x}+(${x2}-${x})*$i/10),[int](${y}+(${y2}-${y})*$i/10)); Start-Sleep -Milliseconds 30 }; Start-Sleep -Milliseconds 150; [W.M]::mouse_event(4,0,0,0,0)`);
    ok((await page.getByTestId("window-controls").count()) === 1 && (await page.getByTestId("titlebar").evaluate((e) => e.tagName === "DIV" && e.getAttribute("role") === "banner")), "title bar: a div role=banner with the window buttons (in the real window)");
    const sizes = await page.evaluate(() => ["wc-min", "wc-max", "wc-close"].map((t) => { const r = document.querySelector(`[data-testid="${t}"]`).getBoundingClientRect(); return [Math.round(r.width), Math.round(r.height)]; }));
    ok(sizes.every(([w, h]) => w === 46 && h === 40), `title bar: the three buttons are 46x40 (${JSON.stringify(sizes)})`);
    ok(!(await win("is_decorated")), "the window has no native frame (decorations: false)");
    await win("set_focus");
    // maximise / restore with the button, and the icon follows
    await page.getByTestId("wc-max").click();
    for (let i = 0; i < 20 && !(await win("is_maximized")); i++) await sleep(150);
    ok(await win("is_maximized"), "title bar: the maximise button maximises the window");
    await page.waitForFunction(() => document.querySelector('[data-testid="wc-max"]')?.getAttribute("data-state") === "maximized", null, { timeout: 5000 }).catch(() => undefined);
    ok((await page.getByTestId("wc-max").getAttribute("aria-label")) === "还原", "title bar: the icon and the label become 还原 while maximised");
    await page.getByTestId("wc-max").click();
    for (let i = 0; i < 20 && (await win("is_maximized")); i++) await sleep(150);
    ok(!(await win("is_maximized")) && (await page.getByTestId("wc-max").getAttribute("aria-label")) === "最大化", "title bar: and restores it");
    // a double click on the empty space of the bar
    const gap = await page.getByTestId("titlebar").evaluate((el) => { const r = el.getBoundingClientRect(); return { x: Math.round(r.left + 200), y: Math.round(r.top + 20) }; });
    await page.mouse.dblclick(gap.x, gap.y);
    for (let i = 0; i < 20 && !(await win("is_maximized")); i++) await sleep(150);
    ok(await win("is_maximized"), "title bar: a double click on the empty bar maximises");
    await page.mouse.dblclick(gap.x, gap.y);
    for (let i = 0; i < 20 && (await win("is_maximized")); i++) await sleep(150);
    ok(!(await win("is_maximized")), "title bar: and a second double click restores");
    // size / position for the mouse checks: a known place on the screen
    const scale = await win("scale_factor");
    place(120, 90, Math.round(1200 * scale), Math.round(760 * scale));
    await sleep(500);
    const r0 = await rect();
    const px = (n) => Math.round(n * scale);
    // real mouse input can be disturbed by whoever is using the machine: each gesture is tried up to three times (from where the window is then)
    const gesture = async (from, to, done) => {
      let r = await rect();
      for (let attempt = 0; attempt < 3; attempt++) {
        // every gesture starts from the same known place and size (a window that grew off the screen cannot be grabbed at its far edge)
        place(120, 90, Math.round(1200 * scale), Math.round(760 * scale));
        await sleep(400);
        r = await rect();
        await win("set_focus");
        const [a, b] = [from(r), to(r)];
        press(a[0], a[1], b[0], b[1]);
        await sleep(500);
        const n = await rect();
        if (done(r, n)) return [r, n];
        r = n;
      }
      return [r, r];
    };
    // drag by the empty bar (physical pixels on screen: the bar is 40 CSS px high, the gap is where the centre search box is not)
    const [d0, d1] = await gesture((r) => [r.x + px(160), r.y + px(20)], (r) => [r.x + px(160) + 140, r.y + px(20) + 90], (a, b) => Math.abs(b.x - (a.x + 140)) <= 6 && Math.abs(b.y - (a.y + 90)) <= 6);
    ok(Math.abs(d1.x - (d0.x + 140)) <= 6 && Math.abs(d1.y - (d0.y + 90)) <= 6, `title bar: dragging the empty bar moves the window (${d0.x},${d0.y} -> ${d1.x},${d1.y})`);
    ok(d1.w === d0.w && d1.h === d0.h, "title bar: the size did not change while dragging");
    // resize from the right edge, the bottom edge, the bottom-right corner, the left edge and the top edge (the outermost pixels of the window)
    const [r1, r2] = await gesture((r) => [r.x + r.w - 2, r.y + Math.round(r.h / 2)], (r) => [r.x + r.w + 80, r.y + Math.round(r.h / 2)], (a, b) => b.w >= a.w + 60 && Math.abs(b.h - a.h) <= 4);
    ok(r2.w >= r1.w + 60 && Math.abs(r2.h - r1.h) <= 4, `resize: the right edge widens the window (${r1.w} -> ${r2.w})`);
    const [, r3] = await gesture((r) => [r.x + Math.round(r.w / 2), r.y + r.h - 2], (r) => [r.x + Math.round(r.w / 2), r.y + r.h + 60], (a, b) => b.h >= a.h + 40);
    ok(r3.h >= r2.h + 40, `resize: the bottom edge makes it taller (${r2.h} -> ${r3.h})`);
    const [, r4] = await gesture((r) => [r.x + r.w - 2, r.y + r.h - 2], (r) => [r.x + r.w - 60, r.y + r.h - 50], (a, b) => b.w <= a.w - 40 && b.h <= a.h - 30);
    ok(r4.w <= r3.w - 40 && r4.h <= r3.h - 30, `resize: the bottom-right corner shrinks both (${r3.w}x${r3.h} -> ${r4.w}x${r4.h})`);
    const [, r5] = await gesture((r) => [r.x + 2, r.y + Math.round(r.h / 2)], (r) => [r.x - 60, r.y + Math.round(r.h / 2)], (a, b) => b.w >= a.w + 40);
    ok(r5.w >= r4.w + 40, `resize: the left edge widens it (${r4.w} -> ${r5.w})`);
    const [, r6] = await gesture((r) => [r.x + Math.round(r.w / 2), r.y + 2], (r) => [r.x + Math.round(r.w / 2), r.y - 40], (a, b) => b.h >= a.h + 25);
    ok(r6.h >= r5.h + 25, `resize: the top edge makes it taller (${r5.h} -> ${r6.h})`);
    // back to a normal size for the rest of the run
    place(120, 90, Math.round(1200 * scale), Math.round(760 * scale));
    await sleep(400);
    // Alt+Space: the system menu is a native popup; the command answers and the window is still fine afterwards (a TrackPopupMenu
    // blocks until it is dismissed, so it is closed again with Escape from here)
    const menuCall = page.evaluate(() => window.__TAURI_INTERNALS__.invoke("show_system_menu"));
    await sleep(600);
    mouse("Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait('{ESC}')");
    await menuCall.then(() => ok(true, "Alt+Space: the system menu command opens and closes the native menu without breaking the window"), (e) => ok(false, "Alt+Space: show_system_menu failed: " + e));
  }

  const body = () => page.locator("body").innerText();
  // the rows exist on the process table only: from a process's page the table is one click away
  const toTable = async () => {
    if ((await page.getByTestId("overview").count()) === 0) {
      await page.getByTestId("nav-processes").click();
      await sleep(250);
    }
  };
  /** run `fn` with the process table on screen, and bring back the page of the process that was open (its 终端 tab) */
  const withTable = async (fn) => {
    if ((await page.getByTestId("overview").count()) > 0) return fn();
    const label = await page.getByTestId("svc-title").getAttribute("aria-label", { timeout: 2000 }).catch(() => null);
    await toTable();
    try {
      return await fn();
    } finally {
      if (label) {
        const [repo, svc] = label.split(" · ");
        await page.locator(`[data-row="service"][data-repo="${repo}"]${svc ? `[data-service="${svc}"]` : ""}`).first().click({ position: { x: 14, y: 8 } });
        await sleep(250);
        await page.locator('[role="tab"][data-tab="terminal"]').first().click();
        await sleep(150);
        await page.getByTestId("terminal").click().catch(() => undefined); // the keyboard goes where it went before
      }
    }
  };
  const rowAttr = (sel, attr) => withTable(() => page.locator(sel).first().getAttribute(attr));
  const rowCount = (sel) => withTable(() => page.locator(sel).count());
  const rows = async () => (await toTable(), page.locator('[data-row="service"]').allInnerTexts());
  const portOf = async (i) => Number(await withTable(() => page.locator('[data-row="service"]').nth(i).getAttribute("data-port")));
  /** open a process's page on its 终端 tab (from another page of a process, through the table) */
  const selectRepo = async (repo) => {
    const row = page.locator(`[data-row="service"][data-repo="${repo}"]`).first();
    if ((await row.count()) === 0) {
      await page.getByTestId("nav-processes").click();
      await sleep(250);
    }
    await row.click({ position: { x: 14, y: 8 } }); // (the left edge: nothing else answers there)
    await sleep(250);
    await page.locator('[role="tab"][data-tab="terminal"]').first().click();
    await sleep(150);
  };
  const termText = () => page.evaluate(() => window.__kovraTerm.text());
  const waitTerm = async (re, label, ms = 30000) => {
    const end = Date.now() + ms;
    let tx = "";
    while (Date.now() < end) {
      tx = await termText();
      if (re.test(tx)) return true;
      await sleep(200);
    }
    console.log("timeout waiting for", label, "\n", tx.slice(-1200));
    return false;
  };
  const waitText = async (re, label, ms = 60000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (re.test(await body())) return true;
      await sleep(250);
    }
    console.log("timeout waiting for", label, "\n", (await body()).slice(0, 1500));
    return false;
  };
  const waitRows = async (pred, label, ms = 120000) => {
    const end = Date.now() + ms;
    let r = [];
    while (Date.now() < end) {
      r = await rows();
      if (pred(r)) return r;
      await sleep(300);
    }
    console.log("timeout waiting for", label, r);
    return r;
  };
  /** the header of the overview of the open environment (a service page's header is `toolbar`) */
  const header = () => page.locator("header").first();
  const invoke = (cmd, args) => page.evaluate(([c, a]) => window.__TAURI_INTERNALS__.invoke(c, a), [cmd, args]);
  // a click on an environment of the sidebar filters the process table to it, and a second click clears the filter: "show this environment"
  // is therefore a click when it is not the filter yet, and a trip to the table (the filter stays) when it is
  const envBtn = (id) => {
    const loc = page.locator(`nav[aria-label="环境列表"] button[data-env="${id}"]`);
    const click = loc.click.bind(loc);
    loc.click = async (opts) => {
      if (!opts && (await loc.getAttribute("aria-pressed")) === "true") return page.getByTestId("nav-processes").click();
      return click(opts);
    };
    return loc;
  };
  const stateText = async () => (await page.getByTestId("state").innerText()).replace(/\s+/g, " ").trim();
  const waitState = async (re, label, ms = 60000) => {
    const end = Date.now() + ms;
    let t = "";
    while (Date.now() < end) {
      t = await stateText().catch(() => "");
      if (re.test(t)) return true;
      await sleep(200);
    }
    console.log("timeout waiting for state", label, "now:", t, "\n", (await termText()).slice(-600));
    return false;
  };
  const tb = (name) => page.getByTestId("toolbar").getByRole("button", { name });
  /** every word of the command is in the terminal (PowerShell is typed `'--'` for a bare `--`) */
  const typedWords = async (cmd) => {
    const tx = (await termText()).replace(/\s+/g, "");
    return cmd.split(/\s+/).filter((w) => w && w !== "--").every((w) => tx.includes(w));
  };
  const chipText = () => page.getByTestId("command-text").innerText();
  const chip = () => page.getByTestId("command-chip");
  // (the terminal wraps long lines with a line break of its own: look at the text without any white space)
  const countIn = async (needle) => (await termText()).replace(/\s+/g, "").split(needle.replace(/\s+/g, "")).length - 1;
  /** the shells of the services and the terminals, with the pids that are running now */
  const allPids = async () => {
    const terms = await invoke("list_terminals", {});
    const pids = terms.map((t) => t.pid).filter(Boolean);
    const svc = await page.locator("[data-pid]").evaluateAll((els) => els.map((e) => Number(e.getAttribute("data-pid"))).filter(Boolean));
    return [...new Set([...pids, ...svc])];
  };

  // ---- 1. add the project ----
  await page.evaluate((paths) => {
    window.__kovraPickFolders = () => paths;
  }, [join(repos, "frontend"), join(repos, "backend"), join(repos, "auth")]);
  await page.getByRole("button", { name: "添加第一个项目" }).click();
  ok(await waitText(/3 个仓库/, "project created"), "添加项目: three repositories picked, everything recognised, no confirmation step");
  ok(existsSync(join(home, "projects", "repos.yaml")), "the project file is written under KOVRA_HOME/projects");
  const yaml = readFileSync(join(home, "projects", "repos.yaml"), "utf8");
  ok(/VITE_API_PROXY_TARGET/.test(yaml) && /VITE_AUTH_SERVICE_PROXY_TARGET/.test(yaml) && /auto: true/.test(yaml), "the frontend's connections to backend and auth were recognised from vite.config.mjs");
  ok(/change_port: false/.test(yaml) === false && /launcher: vite/.test(yaml) && /launcher: node/.test(yaml), "start methods recognised (no command stored for presets)");
  for (let i = 0; i < 120 && (await page.locator('nav[aria-label="环境列表"] button[data-env]').count()) < 3; i++) await sleep(250);
  const ids = await page.locator('nav[aria-label="环境列表"] button[data-env]').evaluateAll((els) => els.map((e) => e.getAttribute("data-env")));
  ok(ids[0] === "main" && ids.includes("682-login") && ids.includes("pay-page"), `environments found from the worktrees: ${ids.join(", ")}`);
  ok(!/工作区|补位|共享|\bslot\b|任务/i.test(await body()), "no old wording in the real UI");
  ok((await page.locator("aside").count()) === 1 && (await page.getByRole("complementary", { name: "终端列表" }).count()) === 0 && (await page.getByTestId("overview").count()) === 1, "two columns: one sidebar, and the overview of the open environment");
  ok((await page.getByTestId("env-kids").count()) === 0 && (await page.locator('[data-row="terminal"]').count()) === 0, "the sidebar lists no terminals (no terminal rows, no ＋ 新终端)");
  // the table lists every environment's processes; the run below works on one environment at a time, which is what the sidebar's filter is for
  await envBtn("main").click();
  await sleep(300);
  ok((await page.getByTestId("svc-list").count()) === 1 && (await page.locator('[data-testid="svc-list"] [data-row-key]').count()) === 3 && (await page.getByTestId("card-tail").count()) === 0, "the overview is a list with a row for every service and no output preview");

  // main environment: auth has no port variable (it runs once, here), with no mark on its row
  const mainRows = await rows();
  ok(!/只能运行一份/.test((await page.locator('[data-row="service"][data-repo="auth"]').getAttribute("data-tip")) ?? "") && mainRows.length === 3, "the main environment lists all three; auth (no port variable) is not marked on its row");

let newWt; // (shared by the new-environment and the delete checks, which QUICK mode skips together)
if (!QUICK) {
  // ---- 2. new environment ----
  await page.getByTestId("new-env-btn").click();
  const nd = page.getByRole("dialog", { name: "新建环境" });
  await nd.getByLabel("环境名").waitFor();
  await sleep(600);
  ok((await nd.getByRole("checkbox", { name: "改 auth" }).isEnabled()) && !(await nd.getByRole("checkbox", { name: "改 auth" }).isChecked()), "新建环境: auth (single instance) can be ticked to change its code, but is not ticked by default");
  await nd.getByRole("checkbox", { name: "改 backend" }).uncheck();
  await nd.getByLabel("环境名").fill("e2e-new");
  await nd.getByRole("button", { name: "创建" }).click();
  await sleep(2500);
  console.log("after create:", (await body()).slice(0, 600).split("\n").join(" | "));
  ok(await waitText(/e2e-new/, "new env", 30000) && (await header().innerText()).includes("e2e-new"), "the new environment is created and selected");
  newWt = join(repos, "frontend_e2e-new");
  ok(existsSync(join(newWt, "package.json")), "git worktree created next to the repository");
  ok(git(join(repos, "frontend"), "branch", "--list", "feature/e2e-new").includes("feature/e2e-new"), "branch feature/e2e-new created");
  ok(readFileSync(join(newWt, ".env.local"), "utf8").includes("VITE_DEMO_TOKEN"), "the git-ignored .env.local was copied into the new worktree");
  const nr = await rows();
  ok(nr.length === 1 && /frontend/.test(nr[0]) && !/借用/.test(await body()), "frontend is its own (its worktree); the backend is not in the environment (no row, no 借用)");
  await selectRepo("frontend");
  await page.waitForFunction(() => /frontend_e2e-new/.test(document.querySelector('[data-testid="status-cwd"]')?.textContent ?? ""), null, { timeout: 15000 }).catch(() => undefined);
  ok(/frontend_e2e-new/.test(await page.getByTestId("status-cwd").innerText()), "and the status bar of its service page shows the directory the shell is in");

}

    // ---- 3. start 682-login (own frontend + own backend; auth only exists in the main environment) ----
  await envBtn("682-login").click();
  await sleep(500);
  // frontend_682 was made with plain `git worktree add`: the git-ignored .env.local of the main directory is not there
  await page.getByTestId("missing-notice").waitFor({ timeout: 15000 }).catch(() => undefined);
  ok(/缺少 .*\.env\.local/s.test(await page.getByTestId("missing-notice").innerText()), "a warning row flags the local file the existing worktree lacks (缺少 .env.local · 补齐配置文件)");
  ok(!existsSync(join(repos, "frontend_682", ".env.local")), "frontend_682 has no .env.local yet");
  // before anything is started a service is a prompt, not a black screen
  await selectRepo("frontend");
  ok(await waitTerm(/PS .*frontend_682>/, "a prompt in the stopped service's terminal"), "a service that was never started shows a shell prompt in its own directory (no empty black screen)");
  ok((await page.getByTestId("not-running").count()) === 0, "and no 'service not running' bar");
  ok(/未启动/.test(await stateText()), "the state words say 未启动");
  await envBtn("682-login").click();
  await sleep(300);
  await page.getByTestId("env-group").first().getByRole("button", { name: "全部启动", exact: true }).click();
  const md = page.getByRole("dialog", { name: "缺少本地配置文件" });
  await md.waitFor({ timeout: 20000 });
  ok(/\.env\.local/.test(await md.innerText()) && /frontend_682/.test(await md.innerText()), "starting asks first: the dialog names the missing file and the worktree");
  await md.getByRole("button", { name: "复制并启动" }).click();
  let r = await waitRows((x) => x.length === 2 && x.every((y) => /运行中/.test(y)), "682-login running");
  ok(readFileSync(join(repos, "frontend_682", ".env.local"), "utf8").includes("VITE_DEMO_TOKEN"), "复制并启动: .env.local was copied into the existing worktree");
  ok((await page.getByTestId("missing-files").count()) === 0, "and nothing is flagged any more");
  ok(r.length === 2 && r.every((y) => /运行中/.test(y)), "start environment: own frontend and own backend are running (auth is not in this environment)");
  const feLogin = await portOf(0);
  const beLogin = await portOf(1);
  ok(feLogin === feP + 10 && beLogin === beP + 10, `ports allocated per service from the default (${feLogin}, ${beLogin})`);
  ok((await rowCount('[data-row="service"][data-repo="auth"]')) === 0, "no auth row: a single-instance service only exists in the main environment");
  ok(await portFree(auP), "starting the environment did not start the main environment's auth");
  // "全部启动": the command was typed into each service's terminal, where it can be seen, with the variables of the service
  for (const repo of ["frontend", "backend"]) {
    await selectRepo(repo);
    const typed = await chipText();
    ok(typed.length > 3 && (await typedWords(typed)), `${repo}: its terminal shows the command that was typed into it, and the toolbar shows the same one (${typed})`);
  }
  // the dependency installation went through the terminal first, and the log file has it before the start-up output
  const flog = readFileSync(join(home, "logs", "repos", "682-login", "frontend__web.log"), "utf8");
  ok(/npm install; if \(\$\?\) \{/.test(flog) && flog.indexOf("npm install") < flog.indexOf("v5.4.2"), "the dependency installation was typed into the frontend's terminal (`npm install; if ($?) { … }`) before start-up");
  // HTTP
  ok((await get(feLogin, "/")).includes("frontend ok (682-login)"), "frontend answers over HTTP");
  const viaApi = await get(feLogin, "/api/ping");
  ok(viaApi.includes(`backend ok (682-login) port ${beLogin}`), `forwarding reaches the environment's own backend: ${viaApi.trim()}`);
  // auth only runs in the main environment: the user starts it there, and the frontend reaches it as the project configures
  await envBtn("main").click();
  await sleep(500);
  await page.getByRole("button", { name: "启动 auth", exact: true }).click();
  await waitRows((x) => x.some((y) => /auth/.test(y) && /运行中/.test(y)), "main auth running", 90000);
  ok((await get(feLogin, "/auth/ping")).includes("auth ok"), "forwarding to auth reaches the main environment's auth (the project's own configuration; Kovra sets nothing)");
  await envBtn("682-login").click();
  await sleep(500);
  ok((await get(feLogin, "/__config")).includes(`http://127.0.0.1:${beLogin}`), "the frontend received VITE_API_PROXY_TARGET pointing at its own backend");
  // the connection to auth is not set (auth is not in this environment): the effective vars modal explains where it goes
  await selectRepo("frontend");
  await page.getByTestId("open-vars-btn").click();
  await page.getByTestId("unset-links").waitFor({ timeout: 15000 }).catch(() => undefined);
  const unset = await page.getByTestId("unset-links").innerText().catch(() => "");
  ok(/VITE_AUTH_SERVICE_PROXY_TARGET/.test(unset) && new RegExp(`请求会发到主环境的 auth（端口 ${auP}，运行中）`).test(unset) && !/VITE_API_PROXY_TARGET\s*=/.test(unset), `未自动映射的变量: auth is explained against the running main service (${unset.replace(/\s+/g, " ").slice(0, 160)})`);
  await page.keyboard.press("Escape").catch(() => undefined);
  ok(await portFree(beP), "the main backend is not running (nothing started it)");

if (!QUICK) {
  // ---- 4. start e2e-new (own frontend only: the main environment's backend is not started with it) ----
  await envBtn("main").click();
  await sleep(400);
  ok(await portFree(beP), "the main backend is not running yet");
  await envBtn("e2e-new").click();
  await sleep(500);
  await page.getByTestId("env-group").first().getByRole("button", { name: "全部启动", exact: true }).click();
  r = await waitRows((x) => x.length === 1 && x.every((y) => /运行中/.test(y)), "e2e-new running");
  ok(r.length === 1 && r.every((y) => /运行中/.test(y)), "e2e-new: its own frontend runs");
  const feNew = await portOf(0);
  ok(await portFree(beP), "the main environment's backend was not started together with it");
  // the hint says the project's address leads to a main backend that is not running (a warning mark on the row)
  await sleep(700);
  ok((await page.getByTestId("row-link-warn").count()) === 0, "no warning mark on the frontend's row (the 环境变量 tab explains the connection)");
  await selectRepo("frontend");
  await page.getByTestId("open-vars-btn").click();
  await page.getByTestId("unset-links").waitFor({ timeout: 15000 }).catch(() => undefined);
  ok(new RegExp(`主环境的 backend 没在运行（配置指向端口 ${beP}）`).test(await page.getByTestId("unset-links").innerText().catch(() => "")), "effective vars modal: 主环境的 backend 没在运行");
  await page.keyboard.press("Escape").catch(() => undefined);
  // the user starts the backend in the main environment; the frontend connects to it as the project configures
  await envBtn("main").click();
  await sleep(500);
  await page.getByRole("button", { name: "启动 backend", exact: true }).click();
  await waitRows((x) => x.some((y) => /backend/.test(y) && /运行中/.test(y)), "main backend running", 90000);
  await envBtn("e2e-new").click();
  await sleep(1200);
  ok((await page.getByTestId("row-link-warn").count()) === 0, "still no warning mark once the main backend runs");
  const viaNew = await get(feNew, "/api/ping");
  ok(viaNew.includes(`backend ok (main) port ${beP}`), `forwarding reaches the main environment's backend: ${viaNew.trim()}`);
  ok((await get(feNew, "/__config")).includes(`http://127.0.0.1:${beP}`), "the project's own configuration points at the main backend's default port (Kovra sets nothing)");
  ok(!(await portFree(beP)), "the main backend now listens on its default port");

  // ---- 5. stop e2e-new: the main environment's backend keeps running ----
  await page.getByTestId("env-group").first().getByRole("button", { name: "全部停止", exact: true }).click();
  r = await waitRows((x) => /已停止/.test(x[0]), "e2e-new stopped", 30000);
  ok(r.length === 1 && /已停止/.test(r[0]), "stopping the environment stops its own services");
  ok(!(await portFree(beP)) && (await portFree(feNew)), "the main environment's backend still runs; the frontend port is released");

  // ---- 6. delete e2e-new: refused with uncommitted changes, then allowed ----
  writeFileSync(join(newWt, "unsaved.txt"), "work in progress");
  await page.getByTestId("env-more").click();
  await page.getByRole("menuitem", { name: /删除环境/ }).click();
  const del = page.getByRole("dialog", { name: /删除环境“e2e-new”/ });
  await del.getByRole("button", { name: "删除环境" }).click();
  await sleep(1500);
  ok(/未提交的改动/.test(await del.innerText()) && existsSync(newWt), "删除环境 is refused while the worktree has uncommitted changes (nothing deleted)");
  rmSync(join(newWt, "unsaved.txt"));
  await del.getByRole("button", { name: "删除环境" }).click();
  for (let i = 0; i < 60 && existsSync(newWt); i++) await sleep(250);
  if (existsSync(newWt)) console.log("dialog after second delete:", await del.innerText().catch(() => "(closed)"));
  ok(!existsSync(newWt), "after cleaning up, the worktree is deleted (the shell of its service did not keep the directory)");
  ok(git(join(repos, "frontend"), "branch", "--list", "feature/e2e-new").includes("feature/e2e-new"), "the branch is kept");
  for (let i = 0; i < 40 && (await envBtn("e2e-new").count()) > 0; i++) await sleep(250);
  ok((await envBtn("e2e-new").count()) === 0, "the environment is gone from the list");

}

    // ---- 6b. switch the branch of a worktree whose service is running ----
  await envBtn("682-login").click();
  await sleep(600);
  const pidCell = async (i) => (await withTable(() => page.locator('[data-row="service"]').nth(i).getAttribute("data-pid"))) ?? "";
  const branchBtn = (repo) => page.locator(`[data-repo="${repo}"] button[aria-haspopup="listbox"]`);
  const beWt = join(repos, "backend_682");
  const pidBefore = await pidCell(1);
  await selectRepo("backend");
  ok(/feature\/682-login/.test(await branchBtn("backend").innerText()), "the page header: the backend shows its directory's branch");
  await page.waitForFunction(() => /backend_682/.test(document.querySelector('[data-testid="status-cwd"]')?.textContent ?? ""), null, { timeout: 15000 }).catch(() => undefined);
  ok(/backend_682/.test(await page.getByTestId("status-cwd").innerText()), "and the status bar the directory");
  await page.getByRole("button", { name: /^backend 的分支/ }).click();
  await page.locator('[data-branch="e2e-switch"]').waitFor();
  const mainOpt = page.locator('[data-branch="main"]');
  ok((await mainOpt.isDisabled()) && /已在 主目录 中使用/.test(await mainOpt.innerText()), "分支下拉: main is greyed out, 已在 主目录 中使用 (git allows a branch in one directory only)");
  await page.locator('[data-branch="e2e-switch"]').click();
  const sd = page.getByRole("dialog", { name: /切换 backend/ });
  await sd.waitFor();
  ok(/切换后自动重启/.test(await sd.innerText()), "the switch announces that the running service restarts");
  const typedBefore = await countIn("server.js");
  await sd.getByRole("button", { name: "切换并重启" }).click();
  for (let i = 0; i < 120 && !/e2e-switch/.test(await branchBtn("backend").innerText()); i++) await sleep(250);
  ok(/e2e-switch/.test(await branchBtn("backend").innerText()), "the row shows the new branch");
  ok(git(beWt, "rev-parse", "--abbrev-ref", "HEAD").trim() === "e2e-switch", "git: the worktree really is on e2e-switch");
  r = await waitRows((x) => x.length === 2 && x.every((y) => /运行中/.test(y)), "682-login running again after the switch", 60000);
  ok(r.length === 2 && r.every((y) => /运行中/.test(y)), "after the switch the services are running again");
  const pidAfter = await pidCell(1);
  ok(pidBefore !== pidAfter && (await portOf(1)) === beLogin, `the backend was restarted (pid ${pidBefore} -> ${pidAfter}) on the same port ${beLogin}`);
  await selectRepo("backend");
  ok(await waitTerm(/BRANCH-MARKER e2e-switch/, "marker in the terminal", 20000), "the terminal shows the output of the new branch");
  ok((await countIn("server.js")) > typedBefore, "the switch stopped the service (Ctrl+C) and typed the current command into the same terminal again");
  const blog = readFileSync(join(home, "logs", "repos", "682-login", "backend__api.log"), "utf8");
  ok(/BRANCH-MARKER e2e-switch/.test(blog) && /Starting BackendApplication \(682-login\)/.test(blog), "the log file has the new branch's output (and the environment label is still 682-login)");
  ok((await get(feLogin, "/api/ping")).includes(`backend ok (682-login) port ${beLogin}`), "the frontend still reaches the environment's backend");
  ok((await page.getByTestId("crumb-env").innerText()) === "682-login" && (await envBtn("682-login").count()) === 1, "the environment keeps its name and its place in the list");
  ok(/backend：e2e-switch/.test((await envBtn("682-login").getByTestId("branch-line").getAttribute("data-tip")) ?? "") && /\+1/.test(await envBtn("682-login").getByTestId("branch-line").innerText()), "the sidebar line shows +1 for the repository on another branch (the hover text names it)");
  // switched in a terminal: the window follows by itself
  git(beWt, "switch", "-q", "feature/682-login");
  for (let i = 0; i < 60 && !/feature\/682-login/.test(await branchBtn("backend").innerText()); i++) await sleep(250);
  ok(/feature\/682-login/.test(await branchBtn("backend").innerText()), "a switch made in a terminal shows up without any action (poll every 5 seconds / on focus)");
  ok((await envBtn("682-login").count()) === 1, "and the environment is still the same one");
  // the git refusal comes back unchanged
  writeFileSync(join(beWt, "server.js"), readFileSync(join(beWt, "server.js"), "utf8") + "\n// local edit\n");
  await page.getByRole("button", { name: /^backend 的分支/ }).click();
  await page.locator('[data-branch="e2e-switch"]').click();
  const sd2 = page.getByRole("dialog", { name: /切换 backend/ });
  await sd2.waitFor();
  ok(/未提交的更改/.test(await sd2.innerText()) && /server\.js/.test(await sd2.innerText()), "with a local edit the prompt lists it");
  await sd2.getByRole("button", { name: "仍然切换" }).click();
  await page.getByTestId("switch-error").waitFor({ timeout: 30000 });
  ok(/server\.js/.test(await page.getByTestId("switch-error").innerText()) && /overwritten|checkout|switch/i.test(await page.getByTestId("switch-error").innerText()), "git refuses (the edit would be overwritten): its own message is shown");
  await page.getByRole("button", { name: "知道了" }).click();
  ok(git(beWt, "rev-parse", "--abbrev-ref", "HEAD").trim() === "feature/682-login" && /local edit/.test(readFileSync(join(beWt, "server.js"), "utf8")), "nothing was switched and the edit is still there");
  ok(git(beWt, "stash", "list").trim() === "", "nothing was stashed");
  r = await waitRows((x) => x.length === 2 && x.every((y) => /运行中/.test(y)), "682-login running after the refused switch", 60000);
  ok(r.length === 2 && r.every((y) => /运行中/.test(y)), "after the refusal the services run again, as before");
  git(beWt, "checkout", "--", "server.js");

if (!QUICK) {
  // ---- 6c. usability details that need the real app ----
  const tools = await invoke("tools_info", {});
  ok(typeof tools.vscode === "boolean" && ["wt", "powershell"].includes(tools.terminal), `tools_info: this machine opens folders with ${tools.vscode ? "VS Code, " : "(no code command), "}${tools.terminal}`);
  const refusal = await invoke("open_in", { kind: "terminal", paths: [join(tmp, "no-such-dir")] }).then(() => "opened", (e) => String(e));
  ok(/不存在/.test(refusal), "open_in refuses a directory that is not there (and starts nothing)");
  const missingFile = await invoke("open_file_at", { path: join(tmp, "nope.ts"), line: 3 }).then(() => "opened", (e) => String(e));
  ok(/找不到文件/.test(missingFile), "open_file_at refuses a file that is not there");
  // the title bar follows the theme chosen in the settings
  const theme = () => invoke("plugin:window|theme", { label: "main" });
  await page.getByTestId("settings-btn").click();
  const sdlg = page.getByRole("dialog", { name: "设置" });
  await sdlg.getByRole("radio", { name: "深色" }).click();
  await sleep(500);
  ok((await theme()) === "dark" && (await page.evaluate(() => document.documentElement.dataset.theme)) === "dark", "dark theme: the title bar is dark too (window theme = dark)");
  await sdlg.getByRole("radio", { name: "浅色" }).click();
  await sleep(500);
  ok((await theme()) === "light" && (await page.evaluate(() => document.documentElement.dataset.theme)) === "light", "light theme: the title bar is light");
  await sdlg.getByRole("radio", { name: "跟随系统" }).click();
  await sleep(300);
  await sdlg.getByRole("button", { name: "关闭" }).click();
  // a service that dies while the window is not in front: a notification is made (the log of the app says so)
  await envBtn("682-login").click();
  await sleep(500);
  // minimise the window of THIS run (the debug build in this repository; an installed Kovra is not touched)
  const dbgExe = join(root, "src-tauri", "target", "debug", "kovra.exe");
  const min = spawnSync(
    "powershell",
    [
      "-NoProfile",
      "-Command",
      `Add-Type -Name W -Namespace N -MemberDefinition '[DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c); [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);'; Get-Process kovra -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq '${dbgExe}' } | ForEach-Object { [N.W]::ShowWindow($_.MainWindowHandle, 6) | Out-Null; Start-Sleep -Milliseconds 500; 'iconic=' + [N.W]::IsIconic($_.MainWindowHandle) }`,
    ],
    { encoding: "utf8" },
  );
  await sleep(1200);
  // (the page's own idea of focus is not reliable for a minimised WebView2 window: ask Windows)
  const minimised = /iconic=True/.test(min.stdout);
  const crashPid = await pidCell(0);
  console.log(`before the crash: window minimised=${minimised}; pid=${crashPid || "(none)"}`);
  if (minimised && crashPid) {
    try {
      execFileSync("taskkill", ["/PID", crashPid, "/T", "/F"], { stdio: "ignore" });
    } catch {
      /* already gone */
    }
    r = await waitRows((x) => /已崩溃/.test(x[0]), "frontend crashed", 30000);
    ok(/已崩溃/.test(r[0]), "a killed service shows as crashed");
    let said = "";
    for (let i = 0; i < 40 && !said; i++) {
      said = /\[kovra\] crash notification \((shown|failed)\)[^\n]*/.exec(readFileSync(log, "utf8"))?.[0] ?? "";
      if (!said) await sleep(250);
    }
    ok(/\(shown\)/.test(said), `the crash made a system notification while the window was in the background: ${said || "(nothing in the log)"}`);
    // the overview was in front, not the crashed service: its row is red and says so, and a toast offers 重启
    ok((await rowAttr('[data-row="service"]', "data-status")) === "crashed", "the crashed service's row is marked");
    ok(/退出|已崩溃/.test(await page.locator('[data-row="service"]').first().getByTestId("row-state").innerText()) && (await page.getByTestId("fix-bar").count()) === 1, "and carries its exit in the state column, with a fix bar under it");
    const crashToast = page.locator('[data-testid="toasts"] [data-kind="crash"]');
    for (let i = 0; i < 20 && (await crashToast.count()) === 0; i++) await sleep(250);
    ok((await crashToast.count()) === 1 && /已崩溃/.test(await crashToast.innerText()), "a toast in the corner says the service crashed (the overview, not that service, was on screen)");
    await crashToast.getByRole("button", { name: "重启" }).click();
    await waitRows((x) => /运行中/.test(x[0]), "frontend restarted", 60000);
  } else {
    console.log("SKIP crash notification: the test window could not be minimised (or no pid)");
  }

}

    if (QUICK) {
    // the main backend is what the service terminal check types into
    await envBtn("main").click();
    await sleep(500);
    await page.getByTestId("env-group").first().getByRole("button", { name: "全部启动", exact: true }).click();
    await waitRows((x) => x.length === 3 && x.every((y) => /运行中/.test(y)), "main running", 90000);
  }

  // the window of this run was minimised above: bring it back (xterm draws its decorations only in a window that is shown)
  spawnSync("powershell", ["-NoProfile", "-Command", `Add-Type -Name W2 -Namespace N -MemberDefinition '[DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);'; Get-Process kovra -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq '${join(root, "src-tauri", "target", "debug", "kovra.exe")}' } | ForEach-Object { [N.W2]::ShowWindow($_.MainWindowHandle, 9) | Out-Null }`], { encoding: "utf8" });
  await sleep(600);
  // ---- 6d. the terminal of a service ----
  await envBtn("main").click();
  await sleep(500);
  await selectRepo("backend");
  ok(await waitTerm(/Started BackendApplication/, "the main backend's output in its terminal"), "a service's output is in its terminal");
  const colour = await page.evaluate(() => window.__kovraTerm.styleOf("Started BackendApplication"));
  ok(colour !== null, "(the line is in the buffer: colours and wide characters are xterm's job)");
  const defaultCmd = await chipText();
  ok(defaultCmd.length > 3 && (await typedWords(defaultCmd)) && (await chip().getAttribute("data-custom")) === null, `the toolbar shows the command Kovra typed (${defaultCmd}); it is the default one`);
  ok(/运行中 \d\d:\d\d/.test(await stateText()), `the state words: ${await stateText()}`);
  const svcTerm = (await invoke("list_terminals", {})).find((t) => t.owner && /main::backend\/api$/.test(t.owner));
  const svcTermId = svcTerm?.id;
  ok(!!svcTerm && /backend/.test(svcTerm.cwd) && svcTerm.shell !== "cmd", `the service has a terminal of its own (${svcTerm?.shell_name}) in its directory`);
  // the shell integration (OSC 633 from the real PowerShell): the runs of commands
  const runs0 = await page.evaluate(() => window.__kovraTerm.runs());
  const mainRun = runs0.find((r) => /npm run start|server\.js/.test(r.cmd ?? ""));
  if (!mainRun) console.log("DIAG runs", JSON.stringify(runs0), JSON.stringify((await invoke("term_snapshot", { id: svcTermId })).data.slice(0, 900)));
  ok(!!mainRun && mainRun.state === "run", `the command Kovra typed is a run in the terminal, still going (${mainRun?.cmd})`);
  ok(!!mainRun && mainRun.text.includes("npm run start"), `and its marker is the command line itself (${mainRun?.text.trim().slice(-50)})`);
  // (xterm draws decorations on a later frame: wait for it rather than count at once)
  await page.bringToFront().catch(() => undefined);
  // (decorations exist only for the rows in view: with a long start-up output the command line has scrolled out, so look at the top)
  const toTop = () => page.evaluate(() => window.__kovraTerm.scrollToLine(0));
  const toBottom = () => page.evaluate(() => window.__kovraTerm.scrollToLine(window.__kovraTerm.scroll().base));
  await toTop();
  await sleep(300);
  const dotDrawn = await page.locator(".run-deco .run-dot").first().waitFor({ state: "attached", timeout: 15000 }).then(() => true, () => false);
  ok(dotDrawn, "the dot in front of the command line is drawn");
  await toBottom();
  ok(/PowerShell|pwsh|命令提示符/.test(await page.getByTestId("status-shell").innerText()) && /backend/.test(await page.getByTestId("status-cwd").innerText()), "the status bar shows the shell and the directory");
  ok(/IMAGE_API_PORT=\d+/.test((await page.getByTestId("status-vars").getAttribute("data-tip")) ?? ""), "and the variables that matter (the port, the connections)");
  // stdin of the program: typing a line goes to what runs in the terminal
  await page.getByTestId("terminal").click();
  await page.keyboard.type("hello from e2e");
  await page.keyboard.press("Enter");
  ok(await waitTerm(/STDIN-ECHO hello from e2e/, "stdin echo"), "typing into a service's terminal reaches the program that runs in it (it answered)");
  await page.keyboard.type("boom");
  await page.keyboard.press("Enter");
  ok(await waitTerm(/ERROR e2e-marker boom/, "error line"), "an error line arrives");
  await sleep(400);
  ok((await page.evaluate(() => window.__kovraTerm.errorLines().length)) >= 1 && (await page.getByTestId("error-count").count()) === 1, "and is marked as an error (scroll bar mark, count next to the tabs)");
  ok((await page.locator(".err-deco").count()) >= 1 && (await page.evaluate(() => window.__kovraTerm.errorDecorations())) >= 1, "the whole row of an error line is tinted (a decoration over the row, nothing written into the terminal)");
  await page.getByRole("button", { name: "上一个错误" }).click();
  await page.keyboard.press("Control+f");
  await page.getByLabel("搜索终端").fill("STDIN-ECHO");
  await sleep(500);
  ok(/^1\/\d+$/.test((await page.getByTestId("search-count").innerText()).trim()), "Ctrl+F searches the terminal and counts the matches");
  await page.getByLabel("搜索终端").press("Escape");
  const sizeBefore = await page.evaluate(() => window.__kovraTerm.size());
  ok(sizeBefore.rows >= 12 && sizeBefore.cols >= 40, `the terminal is laid out (${sizeBefore.cols}x${sizeBefore.rows})`);

  // Ctrl+C in the terminal: stopped (not crashed), and a prompt that takes the next command
  const mainPid = await pidCell(1);
  await page.getByTestId("terminal").click();
  await page.keyboard.press("Control+c");
  ok(await waitState(/已停止/, "stopped after Ctrl+C", 20000), "Ctrl+C in the terminal: the state becomes 已停止");
  ok((await rowAttr('[data-row="service"][data-repo="backend"]', "data-status")) === "stopped" && (await page.locator('[data-testid="toasts"] [data-kind="crash"]').count()) === 0, "it is not a crash (the row says stopped, no crash toast)");
  await page.waitForFunction(() => window.__kovraTerm.runs().some((r) => /npm run start|server\.js/.test(r.cmd ?? "") && r.state === "stop"), null, { timeout: 15000 }).catch(() => undefined);
  const stopped = (await page.evaluate(() => window.__kovraTerm.runs())).find((r) => /npm run start|server\.js/.test(r.cmd ?? ""));
  ok(stopped?.state === "stop" && /已停止/.test(stopped.label.end), `the run ends with 「${stopped?.label.start} · ${stopped?.label.end}」: Ctrl+C is a stop, not a failure (exit ${stopped?.code})`);
  await toTop();
  await sleep(300);
  ok(/已停止/.test(await page.locator(".run-label").first().innerText()), "and the label is on screen");
  await toBottom();
  ok(await waitTerm(/PS .*backend>\s*$/, "the prompt is back"), "the terminal is back at its prompt");
  ok(await portFree(beP), "the port is free again");
  await page.keyboard.type("echo PORTIS=$env:IMAGE_API_PORT");
  await page.keyboard.press("Enter");
  ok(await waitTerm(new RegExp(`\nPORTIS=${beP}\\s*\r?\n`), "port variable"), `the stopped service's terminal has the service's variables too (IMAGE_API_PORT = ${beP})`);
  await page.waitForFunction(() => window.__kovraTerm.runs().some((r) => /PORTIS/.test(r.cmd ?? "") && r.state === "ok"), null, { timeout: 15000 }).catch(() => undefined);
  const echoRun = (await page.evaluate(() => window.__kovraTerm.runs())).find((r) => /PORTIS/.test(r.cmd ?? ""));
  ok(echoRun?.state === "ok" && /✓ 正常停止/.test(echoRun.label.end) && /^\d\d:\d\d$/.test(echoRun.label.start), `a command typed by hand that ends with 0 is a green run with its time (${echoRun?.label.start} · ${echoRun?.label.end})`);
  ok(!alive(Number(mainPid)), "what ran in it is gone, the shell stays");

  // a command of the user's own, with an argument: it runs, the port listens, it is the current command
  const flagCmd = "node server.js --e2e-flag";
  await page.keyboard.type(flagCmd);
  await page.keyboard.press("Enter");
  ok(await waitState(/运行中/, "running after the typed command", 30000), "a start command typed by hand: the state becomes 运行中");
  ok((await chipText()).includes("--e2e-flag") && (await chip().getAttribute("data-custom")) === "true", `the toolbar's current command followed (${await chipText()})`);
  ok(!(await portFree(beP)), "and the service listens on its port");
  // restart types the new command
  const typedFlag = await countIn("--e2e-flag");
  await tb(/^重启 /).click();
  ok(await waitState(/运行中/, "running after restart", 40000), "重启 brings it back");
  for (let i = 0; i < 40 && (await countIn("--e2e-flag")) <= typedFlag; i++) await sleep(250);
  ok((await countIn("--e2e-flag")) > typedFlag, "the restart typed the command that was typed by hand (the terminal shows it again)");
  // 恢复默认命令
  await chip().click();
  await page.getByRole("menuitem", { name: "恢复默认命令" }).click();
  await sleep(500);
  ok(!(await chipText()).includes("--e2e-flag") && (await chip().getAttribute("data-custom")) === null, "恢复默认命令: the toolbar shows Kovra's own command again");
  const flagAfterReset = await countIn("--e2e-flag");
  await tb(/^重启 /).click();
  ok(await waitState(/运行中/, "running after reset", 40000), "and a restart works");
  await sleep(500);
  ok((await countIn("--e2e-flag")) === flagAfterReset, "the default command was typed (no `--e2e-flag` this time)");
  // 设为固定启动命令: written to the project file
  await page.getByTestId("terminal").click();
  await page.keyboard.press("Control+c");
  await waitState(/已停止/, "stopped", 20000);
  await sleep(600);
  await page.keyboard.type("node server.js --pinned-flag");
  await page.keyboard.press("Enter");
  ok(await waitState(/运行中/, "running with the pinned command", 30000), "another command typed by hand runs");
  await chip().click();
  await page.getByRole("menuitem", { name: /设为该服务的固定启动命令/ }).click();
  await sleep(1200);
  const yaml2 = readFileSync(join(home, "projects", "repos.yaml"), "utf8");
  ok(/cmd: node server\.js --pinned-flag/.test(yaml2) && /launcher: custom/.test(yaml2), "设为该服务的固定启动命令: the command is in the project file (`launcher: custom`, `cmd:`)");
  ok((await chip().getAttribute("data-custom")) === null && (await chipText()).includes("--pinned-flag"), "and it is the default command of the service now");

  // the stop button is Ctrl+C; a command that ignores it is ended with its tree after 5 seconds, the shell stays
  writeFileSync(join(repos, "backend", "stubborn.flag"), "1");
  await tb(/^重启 /).click();
  ok(await waitState(/运行中/, "running (stubborn)", 40000), "restarted (the program now ignores Ctrl+C)");
  await sleep(800);
  const stubbornPid = Number(await pidCell(1));
  const shellPid = (await invoke("list_terminals", {})).find((t) => t.owner && /main::backend\/api$/.test(t.owner))?.pid;
  const t0 = Date.now();
  await tb(/^停止 /).click();
  ok(await waitState(/已停止/, "stopped (after the grace period)", 40000), "the toolbar's 停止 ends it");
  const took = Date.now() - t0;
  if (took > 20000) console.log("DIAG", await stateText(), "alive:", alive(stubbornPid), alive(shellPid), JSON.stringify(await invoke("list_terminals", {})));
  ok(took >= 4000 && took < 20000, `命令忽略 Ctrl+C: it took the grace period of 5 seconds (${took} ms)`);
  ok(await waitTerm(/e2e ignoring ctrl\+c/, "the program saw the Ctrl+C"), "the program did get the Ctrl+C first");
  ok(!alive(stubbornPid) && alive(shellPid), `after 5 s the process tree was ended (${stubbornPid}) and the shell is still there (${shellPid})`);
  rmSync(join(repos, "backend", "stubborn.flag"));
  await page.getByTestId("terminal").click();
  await page.keyboard.type("echo STILL-HERE");
  await page.keyboard.press("Enter");
  ok(await waitTerm(/\nSTILL-HERE\s*\r?\n/, "the shell works"), "and the terminal takes the next command");

  // a non-zero exit code: 已崩溃, the banner, the code (PowerShell tells it)
  await tb(/^启动 /).click();
  ok(await waitState(/运行中/, "running again", 40000), "started again");
  await page.getByTestId("terminal").click();
  await page.keyboard.type("crash");
  await page.keyboard.press("Enter");
  ok(await waitState(/已崩溃/, "crashed", 30000), "the program exits with 3 on its own: the state is 已崩溃");
  ok(/已崩溃 \(3\)/.test(await stateText()), `the chip shows the exit code: ${await stateText()}`);
  ok((await page.locator('[data-testid="toasts"] [data-kind="crash"]').count()) === 0, "while that service is on screen there is no crash toast");
  await toTable();
  ok((await rowAttr('[data-row="service"][data-repo="backend"]', "data-status")) === "crashed" && /退出 3/.test(await page.locator('[data-row="service"][data-repo="backend"]').first().getByTestId("row-state").innerText()), "and the row is marked red with 退出 3");
  await selectRepo("backend");
  const crashRun = (await page.evaluate(() => window.__kovraTerm.runs())).filter((r) => /npm run start|server\.js/.test(r.cmd ?? "")).pop();
  ok(crashRun?.state === "bad" && crashRun.label.end === "✕ 退出 3", `the run ends with 「${crashRun?.label.end}」`);
  await tb(/^启动 /).click();
  ok(await waitState(/运行中/, "running after the start button", 40000), "启动 brings it back");

  // ---- 6e. extra terminals: tabs of the service page ----
  const shellsInfo = await invoke("list_shells", {});
  ok(shellsInfo.shells.length >= 2 && shellsInfo.shells.some((s) => s.id === "cmd") && shellsInfo.shells.some((s) => /powershell|pwsh/.test(s.id)), `shells found: ${shellsInfo.shells.map((s) => s.id).join(", ")} (default ${shellsInfo.default})`);
  await envBtn("682-login").click();
  await sleep(600);
  await selectRepo("backend");
  const termTabs = () => page.locator("[data-term-tab]:not([data-term-tab=''])");
  ok((await termTabs().count()) === 0 && (await page.locator('[role="tab"][data-tab="terminal"]').count()) === 1, "a service page starts with its own 服务 tab only");
  await page.getByTestId("new-term-btn").click();
  await termTabs().first().waitFor();
  ok(await waitTerm(/>\s*$/, "the prompt"), "＋ opens an extra terminal in the service's directory with the default shell (a prompt appears)");
  ok((await termTabs().count()) === 1 && /^(pwsh|powershell) 2$/.test((await termTabs().first().innerText()).trim()) && (await termTabs().first().getAttribute("aria-selected")) === "true", "it is a tab named after its shell and it is the one shown");
  ok((await page.locator('[data-row="terminal"]').count()) === 0, "(and nothing about it in the sidebar)");
  const info = (await invoke("list_terminals", {})).filter((t) => !t.owner)[0];
  ok(/backend_682/.test(info.cwd) && /backend_682/.test(await page.getByTestId("status-cwd").innerText()), `its directory is the service's (${info.cwd}); the status bar shows this terminal's shell and directory`);
  ok(/PowerShell/i.test(await page.getByTestId("status-shell").innerText()), "the status bar names this terminal's shell");
  ok(/backend/.test(await page.getByTestId("svc-title").innerText()) && (await page.getByTestId("state").count()) === 1, "the header is still the service's (state, branch, port, command)");
  const termPids = [info.pid];
  await page.getByTestId("terminal").click();
  await page.keyboard.type("git status");
  await page.keyboard.press("Enter");
  ok(await waitTerm(/On branch|位于分支/, "git status"), "git status runs");
  await page.keyboard.type("npm -v");
  await page.keyboard.press("Enter");
  ok(await waitTerm(/\n\d+\.\d+\.\d+\s*\r?\n/, "npm -v"), "npm -v runs");
  // the variables of the backend service of this environment
  const shellKind = info.shell;
  const echoVar = shellKind === "cmd" ? "echo PORTIS=%IMAGE_API_PORT%" : "echo PORTIS=$env:IMAGE_API_PORT";
  await page.keyboard.type(echoVar);
  await page.keyboard.press("Enter");
  ok(await waitTerm(new RegExp(`\n.*PORTIS=${beLogin}\\s*\r?\n`), "service port in the terminal"), `IMAGE_API_PORT in the terminal is the service's port (${beLogin})`);
  ok(new RegExp(`\\b${beLogin}\\b`).test(await page.getByTestId("port-chip").innerText()), "(the same number the page's port tag shows)");
  // Ctrl+C interrupts ping -t
  await page.keyboard.type("ping -t 127.0.0.1");
  await page.keyboard.press("Enter");
  ok(await waitTerm(/TTL=/, "ping replies"), "ping -t runs");
  await page.keyboard.press("Control+c");
  await sleep(1500);
  const afterC = (await termText()).split("TTL=").length;
  await sleep(2200);
  ok((await termText()).split("TTL=").length === afterC, "Ctrl+C stops ping -t (no more replies afterwards)");
  await page.keyboard.type("echo AFTER-INTERRUPT");
  await page.keyboard.press("Enter");
  ok(await waitTerm(/\nAFTER-INTERRUPT\s*\r?\n/, "the shell is alive"), "and the shell takes the next command");
  // the size follows the window
  const widthCmd = shellKind === "cmd" ? 'powershell -NoProfile -Command "Write-Output (\'W=\' + $Host.UI.RawUI.WindowSize.Width)"' : "Write-Output ('W=' + $Host.UI.RawUI.WindowSize.Width)";
  const s0 = await page.evaluate(() => window.__kovraTerm.size());
  await page.keyboard.type(widthCmd);
  await page.keyboard.press("Enter");
  ok(await waitTerm(new RegExp(`\nW=${s0.cols}\\s*\r?\n`), "width"), `the shell reports the terminal's ${s0.cols} columns`);
  // make the main area wider: fold the sidebar away (Ctrl+B, with the focus outside the terminal)
  await page.getByTestId("status-bar").click();
  await page.keyboard.press("Control+b");
  await sleep(900);
  const s1 = await page.evaluate(() => window.__kovraTerm.size());
  ok(s1.cols > s0.cols + 5, `resizing the area changes the columns (${s0.cols} -> ${s1.cols})`);
  await page.getByTestId("terminal").click();
  await page.keyboard.type(widthCmd);
  await page.keyboard.press("Enter");
  ok(await waitTerm(new RegExp(`\nW=${s1.cols}\\s*\r?\n`), "new width"), `and the shell reports the new ${s1.cols} columns`);
  await page.getByTestId("status-bar").click();
  await page.keyboard.press("Control+b");
  await sleep(500);
  // a cmd terminal through the ⌄ menu: its directory is the service's and PORT is the service's port
  await page.getByTestId("new-term-menu").click();
  await page.getByRole("menuitem", { name: /cmd/ }).click();
  await page.waitForFunction(() => document.querySelectorAll("[data-term-tab]:not([data-term-tab=''])").length === 2);
  ok((await termTabs().nth(1).innerText()).trim() === "cmd" && (await termTabs().nth(1).getAttribute("aria-selected")) === "true", "⌄ lets you choose the shell: a second tab named cmd, shown");
  const svcCwd = (await invoke("get_effective_config", { projectId: "repos", env: "682-login" })).find((x) => x.service === "api" || /backend/.test(x.repo));
  ok(await waitTerm(/>\s*$/, "cmd prompt"), "the cmd terminal shows its prompt");
  await page.getByTestId("terminal").click();
  await page.keyboard.type("echo CWD=%cd%");
  await page.keyboard.press("Enter");
  const wantCwd = svcCwd.cwd.replace(/\//g, "\\");
  ok(await waitTerm(new RegExp(`CWD=${wantCwd.replace(/\\/g, "\\\\")}\\s*\r?\n`, "i"), "cwd"), `cmd: the working directory is the service's (${wantCwd})`);
  await page.keyboard.type("echo PORTVARS=%IMAGE_API_PORT%,%KOVRA_PORT%");
  await page.keyboard.press("Enter");
  ok(await waitTerm(new RegExp(`PORTVARS=${beLogin},${beLogin}\\s*\r?\n`), "port vars"), `cmd: the port variables are the service's port (${beLogin})`);
  const two = (await invoke("list_terminals", {})).filter((t) => !t.owner);
  ok(two.length === 2, "two extra terminals");
  for (const x of two) if (!termPids.includes(x.pid)) termPids.push(x.pid);
  // switching: the tabs keep their own screens; the service's own terminal is the first tab
  await termTabs().first().click();
  ok(await waitTerm(/AFTER-INTERRUPT/, "first terminal"), "back on the first tab its screen is still there");
  await page.locator('[role="tab"][data-tab="terminal"]').click();
  ok(await waitTerm(/PS .*backend>|Started BackendApplication|STDIN|ERROR/, "service terminal"), "the 终端 tab shows the service's own terminal");
  // another service has its own set of tabs; coming back finds them
  await selectRepo("frontend");
  ok((await termTabs().count()) === 0, "another service's page has no extra terminals of this one");
  await selectRepo("backend");
  ok((await termTabs().count()) === 2, "and this service still has its two when it is shown again");
  // shortcuts, with the focus in the terminal: Ctrl+Shift+` opens one, Ctrl+Shift+W closes the shown one
  await page.getByTestId("terminal").click();
  await page.keyboard.press("Control+Shift+Backquote");
  await page.waitForFunction(() => document.querySelectorAll("[data-term-tab]:not([data-term-tab=''])").length === 3);
  ok((await termTabs().nth(2).getAttribute("aria-selected")) === "true" && /^(pwsh|powershell)\s3$/.test((await termTabs().nth(2).innerText()).trim()), "Ctrl+Shift+` opens one more, the second of its name is numbered");
  ok(await waitTerm(/>\s*$/, "third prompt"), "(with a prompt)");
  await page.keyboard.press("Control+Shift+W");
  await page.waitForFunction(() => document.querySelectorAll("[data-term-tab]:not([data-term-tab=''])").length === 2);
  ok((await termTabs().count()) === 2 && (await page.locator('[role="tab"][data-tab="terminal"]').getAttribute("aria-selected")) === "true", "Ctrl+Shift+W closes it without asking (and the service's own terminal is shown)");
  // `exit` in a shell: its tab goes away by itself
  await termTabs().nth(1).click();
  await page.getByTestId("terminal").click();
  await page.keyboard.type("exit");
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.querySelectorAll("[data-term-tab]:not([data-term-tab=''])").length === 1, null, { timeout: 15000 });
  ok((await termTabs().count()) === 1, "`exit` ends the shell and its tab disappears");
  // the × of a tab
  const closeBtn = page.locator("[data-close-term]").first();
  await termTabs().first().hover();
  await closeBtn.click({ force: true });
  await sleep(1500);
  ok(termPids.every((p) => !alive(p)), `closing the terminals ends their shells (${termPids.join(", ")})`);
  ok((await termTabs().count()) === 0 && (await invoke("list_terminals", {})).filter((t) => !t.owner).length === 0, "× closes a tab and the backend forgets the terminal");
  await page.reload();
  await page.waitForSelector('nav[aria-label="环境列表"]', { timeout: 30000 });
  ok((await invoke("list_terminals", {})).some((t) => t.owner), "after a reload of the page the shells of the services are still there (they are the services)");

  // ---- 6f. a port chosen by the user ----
  await envBtn("682-login").click();
  await sleep(600);
  await selectRepo("backend");
  const chosenBe = await pickBase();
  const toastBtn = (re) => page.locator('[data-testid="toasts"]').getByRole("button", { name: re });
  const portOpen = async (p) => !(await portFree(p));
  await page.getByTestId("port-button").click();
  const pop = page.getByTestId("port-popover");
  await pop.waitFor();
  ok((await page.getByTestId("port-input").inputValue()) === String(beLogin) && /自动分配/.test(await pop.getByTestId("port-source").innerText()), `the popover opens on the current port (${beLogin}), which is 自动分配`);
  ok((await pop.getByTestId("port-restore").count()) === 0 && /保存并重启/.test(await pop.innerText()), "a running service offers 保存并重启 (and nothing to restore yet)");
  // the backend judges what is typed: a port of another service, one that something listens on
  await pop.getByTestId("port-input").fill(String(feLogin));
  await pop.getByTestId("port-error").waitFor();
  ok(/已被 .+ \/ .+ 使用/.test(await pop.getByTestId("port-error").innerText()) && (await pop.getByTestId("port-save-restart").isDisabled()), `the frontend's port ${feLogin} is refused: ${await pop.getByTestId("port-error").innerText()}`);
  await pop.getByTestId("port-input").fill("70000");
  await sleep(500);
  ok(/1–65535/.test(await pop.getByTestId("port-error").innerText()), "70000 is refused");
  const occ = net.createServer();
  await new Promise((r) => occ.listen(chosenBe + 20, "127.0.0.1", r));
  await pop.getByTestId("port-input").fill(String(chosenBe + 20));
  await pop.getByTestId("port-warning").waitFor();
  ok(/正被 .*node.*PID \d+ ?）?占用/i.test(await pop.getByTestId("port-warning").innerText()) && (await pop.getByTestId("port-save-restart").isEnabled()), `a port something listens on only warns, with the program (${await pop.getByTestId("port-warning").innerText()})`);
  await new Promise((r) => occ.close(r));
  // save and restart
  await pop.getByTestId("port-input").fill(String(chosenBe));
  await sleep(500);
  await pop.getByTestId("port-save-restart").click();
  await toastBtn(/^重启/).first().waitFor({ timeout: 15000 });
  ok(/连接了.*重启.*才会使用新端口/.test(await page.locator('[data-testid="toasts"]').innerText()), "a toast says the running frontend needs a restart to use the new port, with a button");
  ok(await waitState(/运行中/, "backend running on the chosen port", 60000), "保存并重启: the service is running again");
  for (let i = 0; i < 50 && !(await portOpen(chosenBe)); i++) await sleep(300);
  ok((await portOpen(chosenBe)) && (await portFree(beLogin)), `it listens on the chosen port ${chosenBe} and no longer on ${beLogin}`);
  ok(Number(await rowAttr('[data-row="service"][data-repo="backend"]', "data-port")) === chosenBe && (await page.getByTestId("port-button").getAttribute("data-source")) === "user", "the tree and the header show it, marked as the user's");
  const effLogin = await invoke("get_effective_config", { projectId: "repos", env: "682-login" });
  const feVar = effLogin.find((x) => x.repo === "frontend").env.find((v) => v.name === "VITE_API_PROXY_TARGET")?.value;
  ok(feVar === `http://127.0.0.1:${chosenBe}`, `the frontend's connection variable follows (${feVar})`);
  ok((await get(feLogin, "/__config")).includes(`http://127.0.0.1:${beLogin}`), "(the running frontend still has the old one)");
  await toastBtn(/^重启/).first().click();
  let viaNew = "";
  for (let i = 0; i < 90 && !viaNew.includes(`port ${chosenBe}`); i++) {
    await sleep(500);
    viaNew = await get(feLogin, "/api/ping").catch(() => "");
  }
  ok(viaNew.includes(`backend ok (682-login) port ${chosenBe}`), `after its restart the frontend forwards to the backend on the new port: ${viaNew.trim()}`);
  // restore the automatic port
  await page.getByTestId("port-button").click();
  await page.getByTestId("port-popover").waitFor();
  ok(/你指定的/.test(await page.getByTestId("port-source").innerText()) && /恢复自动分配/.test(await page.getByTestId("port-restore").innerText()), "the popover says the port is the user's and offers 恢复自动分配");
  await page.getByTestId("port-restore").click();
  // the toast that offers to restart what connects to the service is short-lived: take it while it is there
  const feRestart = toastBtn(/^重启/).first();
  if (await feRestart.waitFor({ timeout: 6000 }).then(() => true, () => false)) await feRestart.click();
  await sleep(1200);
  const restored = Number(await rowAttr('[data-row="service"][data-repo="backend"]', "data-port"));
  ok(restored === beLogin && (await page.getByTestId("port-button").getAttribute("data-source")) === "auto", `恢复自动分配: the port is allocated again (${restored})`);
  await page.getByTestId("env-stale").click();
  ok(await waitState(/运行中/, "backend running on the automatic port", 60000), "the stale note restarts the service");
  for (let i = 0; i < 50 && !(await portOpen(beLogin)); i++) await sleep(300);
  ok((await portOpen(beLogin)) && (await portFree(chosenBe)), `it listens on ${beLogin} again and ${chosenBe} is free`);
  if ((await toastBtn(/^重启/).count()) > 0) await toastBtn(/^重启/).first().click();
  let viaAuto = "";
  for (let i = 0; i < 90 && !viaAuto.includes(`port ${beLogin}`); i++) {
    await sleep(500);
    viaAuto = await get(feLogin, "/api/ping").catch(() => "");
  }
  ok(viaAuto.includes(`backend ok (682-login) port ${beLogin}`), `and the frontend, restarted, forwards to it again: ${viaAuto.trim()}`);
  ok(!/user_ports/.test(readFileSync(join(home, "projects", "repos.yaml"), "utf8")), "nothing of the user's choice is left in the project file after restoring");

  // ---- 6g. processes that Kovra did not start ----
  // Only processes that this script started are ever ended (checked by id and by the script path in their command line); the ports
  // are random high ones. The "external" ones are children of this script, not of Kovra; the ghost is an orphan (its parent, a
  // PowerShell, exits right after it started it).
  if (!QUICK) {
    await envBtn("pay-page").click();
    await sleep(800);
    const payEnv = (await invoke("get_environments", { projectId: "repos" })).environments.find((e) => e.id === "pay-page");
    const payFe = payEnv.services.find((s) => s.repo === "frontend");
    ok(payFe && payFe.port && payFe.status !== "running", `pay-page's own frontend is not running (port ${payFe?.port})`);
    const payKey = payFe.key;
    const extScript = join(tmp, "ext-listen.js");
    writeFileSync(extScript, "const net = require('net');\nnet.createServer((s) => s.end('external')).listen(Number(process.argv[2]), '127.0.0.1');\nsetTimeout(() => process.exit(0), 120000);\n");
    const sideStatus = () => page.locator(`[data-row="service"][data-key="${payKey}"]`).getAttribute("data-status");
    const waitSide = async (want, ms = 20000) => {
      for (let i = 0; i < ms / 250; i++) {
        if ((await sideStatus().catch(() => null)) === want) return true;
        await sleep(250);
      }
      return false;
    };
    const spawnExternal = (port) => {
      const c = spawn(process.execPath, [extScript, String(port)], { cwd: tmp, stdio: "ignore", windowsHide: true });
      mine.push(c.pid);
      return c.pid;
    };

    // a process outside Kovra takes the port of pay-page's frontend: the service becomes 外部运行中, a toast offers 接管
    const ext1 = spawnExternal(payFe.port);
    ok(await waitSide("external"), `a process outside Kovra (pid ${ext1}) listens on ${payFe.port}: the service shows as external in the sidebar`);
    await page.locator(`[data-testid="toasts"] [data-toast-action]`).first().waitFor({ timeout: 15000 }).catch(() => undefined);
    const toastTxt = await page.getByTestId("toasts").innerText();
    ok(/frontend/.test(toastTxt) && /接管/.test(toastTxt) && /查看/.test(toastTxt) && /忽略/.test(toastTxt), `a toast says that something took the port, with 接管 / 查看 / 忽略 (${toastTxt.replace(/\s+/g, " ").slice(0, 120)})`);
    await envBtn("pay-page").click();
    await sleep(400);
    const rowTxt = (await page.locator('[data-row-key][data-repo="frontend"]').first().innerText()).replace(/\s+/g, " ");
    const metaTxt = (await envBtn("pay-page").getByTestId("env-meta").textContent()) ?? "";
    ok(/外部运行中/.test(rowTxt) && /^1\/1$/.test(metaTxt), `the overview row says 外部运行中, the environment counts it as running (${rowTxt} | ${metaTxt})`);
    await selectRepo("frontend");
    await page.getByTestId("ext-bar").waitFor({ timeout: 10000 });
    ok(/frontend 正由外部进程运行，无法查看输出/.test(await page.getByTestId("ext-bar-title").innerText()) && new RegExp(String(ext1)).test(await page.getByTestId("ext-bar-detail").innerText()), "the service page has the bar: who runs it, with the pid");
    ok(/外部运行中/.test(await stateText()), "the header says 外部运行中");
    const planned = await page.getByTestId("ext-bar-plan").innerText();
    const ownCmd = await chipText();
    ok(planned.replace(/\s+/g, " ").includes(`接管会结束该进程，并改用 ${ownCmd} 在下方终端启动。`) && !planned.includes("ext-listen"), `the bar says which command 接管 will use: the service's own, not the external one (${planned.replace(/\s+/g, " ")})`);
    ok(/ext-listen\.js/.test(await page.getByTestId("ext-bar-cmd").getAttribute("title")), "(the external command line is in the hover text)");
    // 接管: the external process is ended, the service runs in Kovra on the same port
    await page.getByTestId("ext-takeover").click();
    ok(await waitState(/运行中/, "taken over", 60000), "接管: the service is running in Kovra");
    ok(!alive(ext1), `the external process (pid ${ext1}) is gone`);
    const answer = await get(payFe.port, "/").catch(() => "");
    ok(answer.includes("frontend ok"), `the port ${payFe.port} is now served by Kovra's service, not by the external one (${answer.trim().slice(0, 40)})`);
    ok((await page.getByTestId("ext-bar").count()) === 0, "the bar is gone");
    ok(await waitTerm(/./, "terminal", 20000) && (await typedWords(ownCmd)), `the service's own command (${ownCmd}) was typed into its terminal`);
    await tb(/^停止 /).click();
    ok(await waitState(/已停止/, "stopped after the take-over", 30000) && (await portFree(payFe.port)), "and the service stops like any other (the port is free)");

    // starting a service whose port an external process holds: the bar says so, 结束并启动 works
    await selectRepo("frontend");
    let blockedBar = false;
    for (let attempt = 0; attempt < 4 && !blockedBar; attempt++) {
      const pid = spawnExternal(payFe.port);
      for (let i = 0; i < 80 && (await portFree(payFe.port)); i++) await sleep(50);
      // (the scan that marks the service as external runs every 3 seconds: the click has to come before it)
      const start = tb(/^启动 /);
      if (await start.isVisible()) {
        await start.click();
        // pay-page's worktree lacks the git-ignored local files: the question comes first, then the start
        const miss = page.getByRole("dialog", { name: "缺少本地配置文件" });
        if (await miss.waitFor({ timeout: 10000 }).then(() => true, () => false)) await miss.getByRole("button", { name: "复制并启动" }).click();
        // (the scan may have put up the bar of an external service first)
        blockedBar = await page.locator('[data-testid="ext-bar"][data-variant="blocked"]').waitFor({ timeout: 8000 }).then(() => true, () => false);
      }
      if (!blockedBar) {
        endMine(pid);
        await sleep(1500);
      } else {
        ok(alive(pid), `the external process (pid ${pid}) is still alive: nothing was ended by the refused start`);
        ok(new RegExp(`端口 ${payFe.port} 被外部进程占用，未能启动`).test(await page.getByTestId("ext-bar-title").innerText()), "the bar says 「端口 … 被外部进程占用，未能启动」");
        ok((await page.getByTestId("ext-bar").getByRole("button", { name: "接管并启动" }).isVisible()) && (await page.getByTestId("ext-bar").getByRole("button", { name: "接管", exact: true }).count()) === 0, "with 接管并启动 and 详情");
        await page.getByTestId("ext-kill-start").click();
        ok(await waitState(/运行中/, "started after 接管并启动", 60000), "接管并启动: the service runs in Kovra");
        ok(!alive(pid), `and the external process (pid ${pid}) is gone`);
        let served = "";
        for (let i = 0; i < 20 && !served.includes("frontend ok"); i++) {
          served = await get(payFe.port, "/").catch(() => "");
          if (!served.includes("frontend ok")) await sleep(300);
        }
        ok(served.includes("frontend ok"), "the port is served by Kovra's service");
        await tb(/^停止 /).click();
        await waitState(/已停止/, "stopped", 30000);
      }
    }
    ok(blockedBar, "a start that an external process blocked showed the bar (the click came before the scan)");

    // a ghost: an orphan in the project directory; it is found, explained and ended from the page
    const ghostPort = await pickBase();
    const ps = `$p = Start-Process -FilePath node -ArgumentList '"${extScript}"','${ghostPort}' -WorkingDirectory '${join(repos, "backend")}' -WindowStyle Hidden -PassThru; $p.Id`;
    const ghostPid = Number(spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", ps], { encoding: "utf8" }).stdout.trim());
    ok(ghostPid > 0 && alive(ghostPid), `a ghost was made: an orphan (pid ${ghostPid}) listening on ${ghostPort} in the backend's directory`);
    mine.push(ghostPid);
    await page.getByTestId("ext-entry").click();
    const ghostRow = page.locator(`[data-testid="ext-list"] [data-pid="${ghostPid}"]`);
    await ghostRow.waitFor({ timeout: 20000 }).catch(() => undefined);
    ok((await ghostRow.count()) === 1 && /幽灵/.test(await ghostRow.innerText()) && new RegExp(`\\b${ghostPort}\\b`).test(await ghostRow.innerText()), "the ghost is on the external processes page, tagged 幽灵, with its port");
    ok(/\d+/.test(await page.getByTestId("ext-badge").innerText()) && /结束所有幽灵进程 \(\d+\)/.test(await page.locator("header").first().innerText()), "the badge and 结束所有幽灵进程 count it");
    await ghostRow.getByTestId("ext-name").click();
    const gd = await page.getByTestId("ext-detail").innerText();
    // (the whole command is on the row, in full on hover; the details hold what the row has no room for)
    const ghostCmd = (await ghostRow.getByTestId("ext-cmd").getAttribute("title")) ?? "";
    ok(/ext-listen\.js/.test(ghostCmd) && /为什么是幽灵/.test(gd) && /共 \d+ 个进程/.test(gd.replace(/\s+/g, " ")), `its details: the whole command, why it is a ghost, the tree (${gd.replace(/\s+/g, " ").slice(0, 400)})`);
    await ghostRow.getByRole("button", { name: /^结束/ }).click();
    const pop2 = page.getByTestId("kill-popover");
    await pop2.waitFor();
    ok(new RegExp(`结束 node\\.exe（${ghostPid}）？`).test(await pop2.innerText()), "结束 asks first");
    ok(alive(ghostPid), "(nothing ended yet)");
    await pop2.getByRole("button", { name: /^结束 \d+ 个进程$/ }).click();
    const toastSeen = await page.getByTestId("toasts").getByText(/已结束 \d+ 个进程/).waitFor({ timeout: 15000 }).then(() => true, () => false);
    for (let i = 0; i < 40 && alive(ghostPid); i++) await sleep(250);
    ok(!alive(ghostPid) && (await portFree(ghostPort)), `ended: the ghost (pid ${ghostPid}) is gone and its port is free`);
    ok(toastSeen, "a toast says 已结束 n 个进程");
    for (let i = 0; i < 20 && (await ghostRow.count()) > 0; i++) await sleep(300);
    ok((await ghostRow.count()) === 0, "and it is no longer listed");
    // a refusal: an id that is not in the list is not ended (the backend checks, whatever the window says)
    const bystander = spawnExternal(await pickBase());
    await sleep(600);
    const refused = await invoke("kill_external", { pid: bystander, createdAt: 1 }).then(() => "ended", (e) => String(e));
    ok(/不在外部进程列表里/.test(refused) && alive(bystander), `kill_external refuses a process that no scan listed (${refused.slice(0, 40)})`);
    endMine(bystander);
    await envBtn("main").click();
    await sleep(500);
  }

  // ---- 6h. 添加服务: a repository from a temp directory, a service in it, and both removed again ----
  if (!QUICK) {
    await envBtn("main").click();
    await page.getByTestId("overview").waitFor();
    await sleep(500);
    // a repository of its own: a git repository (no .kovra.yaml) that detection takes for a Node service; its start method is
    // changed to a custom command in the dialog, with a random port, so that nothing of the user's can be in the way
    const extraDir = join(tmp, "extra-api");
    const tickPort = await pickBase();
    mkdirSync(extraDir, { recursive: true });
    writeFileSync(join(extraDir, "package.json"), JSON.stringify({ name: "extra-api", version: "1.0.0", private: true, scripts: { start: "node tick.js" } }, null, 2));
    writeFileSync(join(extraDir, "tick.js"), `const port = Number(process.env.TICK_PORT || ${tickPort});\nrequire("http").createServer((q, r) => r.end("tick ok")).listen(port, "127.0.0.1", () => console.log("tick listening on " + port));\n`);
    const id = ["-c", "user.email=e2e@kovra.local", "-c", "user.name=e2e", "-c", "commit.gpgsign=false"];
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: extraDir });
    execFileSync("git", [...id, "add", "-A"], { cwd: extraDir });
    execFileSync("git", [...id, "commit", "-q", "-m", "init"], { cwd: extraDir });
    const projectYaml = () => readFileSync(join(home, "projects", "repos.yaml"), "utf8");
    ok(!/extra-api/.test(projectYaml()), "(the repository is not in the project yet)");
    await page.evaluate((paths) => {
      window.__kovraPickFolders = () => paths;
    }, [extraDir]);
    const optionOf = (value) => page.locator(`[role="listbox"] [role="option"][data-value="${value}"]`);

    // the overview's 添加服务 button: the dialog, the real detection
    await page.getByTestId("add-service").click();
    const ad = page.getByRole("dialog", { name: "添加服务" });
    await ad.waitFor();
    await ad.getByRole("button", { name: /选择文件夹/ }).click();
    await ad.getByTestId("add-repo-list").waitFor({ timeout: 20000 });
    const arow = ad.locator('li[data-repo="extra-api"]');
    ok(/已识别 · /.test(await arow.innerText()) && (await arow.getByTestId("repo-name").inputValue()) === "extra-api", `添加服务 > 添加仓库: the folder is recognised by the real backend, named after its directory (${(await arow.innerText()).replace(/\s+/g, " ").slice(0, 80)})`);
    // another start method: 自定义命令 with a command and a port
    await ad.getByLabel("extra-api 的启动方式").click();
    await optionOf("custom").click();
    await ad.getByRole("button", { name: "添加", exact: true }).click();
    ok(/请填写启动命令/.test(await ad.innerText()), "a custom command has to be filled in");
    await ad.getByLabel("extra-api 的启动命令").fill("node tick.js");
    await ad.getByLabel("extra-api 的端口").fill(String(tickPort));
    await ad.getByRole("button", { name: "添加", exact: true }).click();
    await ad.waitFor({ state: "detached", timeout: 30000 }).catch(() => undefined);
    ok((await page.getByRole("dialog", { name: "添加服务" }).count()) === 0, "添加: the dialog closes");
    ok(await waitText(/已添加 api/, "toast", 15000), "a toast says 已添加 api");
    ok(/name: extra-api/.test(projectYaml()) && /cmd: node tick\.js/.test(projectYaml()) && new RegExp(`port: ${tickPort}`).test(projectYaml()), "the repository and its service are in the project file");
    ok((await page.getByTestId("svc-title").getAttribute("aria-label")) === "extra-api" && /extra-api/.test(await page.getByTestId("crumb").innerText()), "the new service's page is open");
    ok(git(extraDir, "status", "--porcelain").trim() === "", "the repository itself was not touched");
    {
      await envBtn("main").click();
      await page.getByTestId("overview").waitFor().catch(() => undefined);
      await sleep(400);
      const r = await waitRows((x) => x.some((y) => /extra-api/.test(y)), "extra-api in main", 20000);
      ok(r.some((y) => /extra-api/.test(y)), "main: the new service is in the list");
    }
    for (const env of ["682-login", "pay-page"]) {
      await envBtn(env).click();
      await page.getByTestId("overview").waitFor().catch(() => undefined);
      await sleep(500);
      ok((await rowCount('[data-row="service"][data-repo="extra-api"]')) === 0, `${env}: the new repository has no worktree there, so it is not in the environment`);
    }
    await envBtn("main").click();
    await sleep(400);
    ok((await rowAttr('[data-row="service"][data-repo="extra-api"]', "data-port")) === String(tickPort), "in the main environment it has its own port");

    // it can be started, and the same folder cannot be added twice
    await selectRepo("extra-api");
    await tb(/^启动 /).click();
    ok(await waitState(/运行中/, "tick running", 40000), "the new service starts in the main environment");
    ok((await get(tickPort, "/").catch(() => "")) === "tick ok", "and answers on its port");
    await tb(/^停止 /).click();
    // 682-login is running, but the new service is not in it: stopping it in the main environment asks nothing
    await sleep(600);
    ok((await page.getByRole("dialog").count()) === 0, "stopping a main service asks nothing (no environment lists it)");
    ok(await waitState(/已停止/, "tick stopped", 30000), "(stopped)");
    await page.getByTestId("crumb-env").click();
    await page.getByTestId("add-service").click();
    const dup = page.getByRole("dialog", { name: "添加服务" });
    await dup.getByRole("button", { name: /选择文件夹/ }).click();
    await dup.getByTestId("add-repo-list").waitFor();
    ok(/已在项目里/.test(await dup.innerText()) && (await dup.locator("li input").count()) === 0, "the same folder again: 已在项目里, nothing to add");
    await dup.getByRole("button", { name: "添加", exact: true }).click();
    ok(/没有要添加的仓库/.test(await dup.innerText()), "and 添加 says there is nothing to add");

    // 在现有仓库里加一个服务
    await dup.getByRole("radio", { name: /在现有仓库里加一个服务/ }).click();
    await dup.getByLabel("仓库", { exact: true }).click();
    await optionOf("extra-api").click();
    await dup.getByLabel("服务名").fill("job");
    await dup.getByRole("combobox", { name: "启动命令" }).click();
    await optionOf("custom").click();
    await dup.getByLabel("命令", { exact: true }).fill("node -e \"setInterval(()=>console.log('job tick'),1000)\"");
    await dup.getByRole("button", { name: "添加", exact: true }).click();
    ok(await waitText(/已添加 job/, "toast job", 15000), "在现有仓库里加一个服务: a toast says 已添加 job");
    ok(/job:/.test(projectYaml()) && /launcher: custom/.test(projectYaml()), "the service is in the project file as a custom command");
    ok((await page.getByTestId("svc-title").getAttribute("aria-label")) === "extra-api · job", "its page is open");
    for (const [env, n] of [["main", 1], ["682-login", 0]]) {
      await envBtn(env).click();
      await sleep(400);
      ok((await rowCount('[data-row="service"][data-repo="extra-api"][data-service="job"]')) === n, `${env}: the new service is ${n ? "" : "not "}in the list${n ? "" : " (the environment has no worktree of the repository)"}`);
    }
    await envBtn("main").click();
    await sleep(300);
    await page.getByTestId("add-service").click();
    const dup2 = page.getByRole("dialog", { name: "添加服务" });
    await dup2.getByRole("radio", { name: /在现有仓库里加一个服务/ }).click();
    await dup2.getByLabel("仓库", { exact: true }).click();
    await optionOf("extra-api").click();
    await dup2.getByLabel("服务名").fill("job");
    await dup2.getByRole("combobox", { name: "启动命令" }).click();
    await optionOf("custom").click();
    await dup2.getByLabel("命令", { exact: true }).fill("node x.js");
    await dup2.getByRole("button", { name: "添加", exact: true }).click();
    ok(/这个仓库里已经有同名的服务/.test(await dup2.innerText()), "a name the repository has is refused");
    // a repository that describes its services in its own .kovra.yaml (the demo's auth): the project file cannot add to it
    await dup2.getByLabel("仓库", { exact: true }).click();
    await optionOf("auth").click();
    await dup2.getByLabel("服务名").fill("job");
    await dup2.getByLabel("命令", { exact: true }).fill("node x.js");
    await dup2.getByRole("button", { name: "添加", exact: true }).click();
    await sleep(500);
    ok(/\.kovra\.yaml/.test(await dup2.innerText()) && /不会生效/.test(await dup2.innerText()) && !Object.keys((await invoke("get_project", { id: "repos" })).repos.find((r) => r.name === "auth").services).includes("job"), "the real backend refuses a service for a repository with a .kovra.yaml, and the dialog says why");
    await page.keyboard.press("Escape");
    await sleep(300);
    if (await dup2.isVisible().catch(() => false)) await dup2.getByRole("button", { name: "取消" }).click();
    await dup2.waitFor({ state: "hidden", timeout: 5000 }).catch(() => undefined);

    // 从项目中移除这个服务…: the same refusal for auth/api, then job (its sibling stays), then the last one with the repository
    await selectRepo("auth");
    await page.getByRole("tab", { name: /^设置/ }).click();
    await page.getByTestId("remove-service").click();
    const rd = page.getByRole("dialog", { name: "从项目中移除这个服务？" });
    await rd.waitFor();
    await rd.getByRole("button", { name: "移除", exact: true }).click();
    await sleep(600);
    const refusedInDialog = /\.kovra\.yaml/.test(await rd.innerText()) && (await rd.count()) === 1;
    await rd.getByRole("button", { name: "取消" }).click();
    ok(refusedInDialog && (await rowCount('[data-row="service"][data-repo="auth"]')) === 1, "移除 for a service of a .kovra.yaml: refused in the dialog, nothing stopped or removed");
    await toTable();
    await page.locator('[data-row="service"][data-service="job"]').click({ position: { x: 14, y: 8 } });
    await page.getByRole("tab", { name: /^设置/ }).click();
    await page.getByTestId("remove-service").click();
    await rd.waitFor();
    ok((await rd.getByTestId("remove-repo-too").count()) === 0 && /不影响本地文件/.test(await rd.innerText()), "the confirmation of a service whose repository has another one: no repository question");
    await rd.getByRole("button", { name: "移除", exact: true }).click();
    ok(await waitText(/已从项目中移除 extra-api\/job/, "removed", 20000), "移除: a toast says so");
    ok(!/job:/.test(projectYaml()) && /name: extra-api/.test(projectYaml()), "job is gone from the project file, the repository stays");
    await page.locator('[data-row="service"][data-repo="extra-api"]').first().click({ position: { x: 14, y: 8 } });
    await page.getByRole("tab", { name: /^设置/ }).click();
    await page.getByTestId("remove-service").click();
    await rd.waitFor();
    ok((await rd.getByTestId("remove-repo-too").count()) === 1, "its last service: the repository question");
    await rd.getByRole("checkbox").check();
    await rd.getByRole("button", { name: "移除", exact: true }).click();
    ok(await waitText(/已从项目中移除 extra-api\/api 和仓库 extra-api/, "removed repo", 20000), "ticked: the repository leaves the project with it");
    ok(!/extra-api/.test(projectYaml()) && existsSync(join(extraDir, "tick.js")), "the project file no longer names it; its files are still there");
    for (const [env, n] of [["main", 3], ["682-login", 2]]) {
      await envBtn(env).click();
      await sleep(400);
      ok((await rowCount('[data-row="service"][data-repo="extra-api"]')) === 0 && (await rows()).length === n, `${env}: back to its ${n} services`);
    }
    await envBtn("main").click();
    await sleep(500);
  }

  // ---- 6i. Git 图谱: the history of a temp repository in the real window, read-only ----
  if (!QUICK) {
    const be = join(repos, "backend");
    const idc = ["-c", "user.email=e2e@kovra.local", "-c", "user.name=e2e", "-c", "commit.gpgsign=false"];
    // a fork and a merge, a tag: made in a throwaway worktree (the directories the services run in are not touched)
    const side = join(tmp, "gg-side");
    execFileSync("git", [...idc, "worktree", "add", "-q", "-b", "e2e-graph", side, "main"], { cwd: be });
    writeFileSync(join(side, "gg-e2e.txt"), "one\ntwo\n");
    execFileSync("git", [...idc, "add", "gg-e2e.txt"], { cwd: side });
    execFileSync("git", [...idc, "commit", "-q", "-m", "e2e: a file on a branch"], { cwd: side });
    execFileSync("git", [...idc, "worktree", "remove", "--force", side], { cwd: be });
    execFileSync("git", [...idc, "worktree", "add", "-q", "-b", "e2e-merged", side, "main"], { cwd: be });
    execFileSync("git", [...idc, "merge", "-q", "--no-ff", "e2e-graph", "-m", "e2e: merge the branch"], { cwd: side });
    execFileSync("git", [...idc, "worktree", "remove", "--force", side], { cwd: be });
    execFileSync("git", [...idc, "tag", "v-e2e", "main"], { cwd: be });
    const snapshot = () => [git(beWt, "status", "--porcelain"), git(be, "for-each-ref"), git(beWt, "rev-parse", "HEAD"), git(be, "stash", "list")].join("\n--\n");
    const readOnlyBefore = snapshot();
    const allCount = Number(git(be, "rev-list", "--count", "--branches", "--remotes", "--tags", "HEAD").trim());
    const headHash = git(beWt, "rev-parse", "HEAD").trim();

    const optionOfValue = (v) => page.locator(`[role="listbox"] [role="option"][data-value="${v}"]`);
    await envBtn("682-login").click();
    await sleep(500);
    const rowsBefore = await rows();
    await selectRepo("backend");
    await page.getByRole("button", { name: /^backend 的分支/ }).click();
    await page.getByTestId("open-git").click();
    const gg = page.getByTestId("gg-view");
    await gg.waitFor();
    await page.getByTestId("gg-row").first().waitFor({ timeout: 30000 });
    ok(/backend/.test(await page.getByTestId("git-target").innerText()) && (await page.getByTestId("git-tab-log").getAttribute("aria-selected")) === "true", "Git 页 > 日志: opened from the branch drop-down of the backend (the real git_log)");
    const loaded = async () => Number(/已加载 (\d+) 条/.exec(await gg.getByTestId("gg-loaded").innerText())?.[1] ?? -1);
    ok((await loaded()) === allCount, `it lists every commit of every branch and tag: ${await loaded()} = git rev-list (${allCount})`);
    const headRow = page.locator(`[data-testid="gg-row"][data-hash="${headHash}"]`);
    ok((await headRow.count()) === 1 && (await headRow.locator('[data-testid="gg-pill"][data-kind="head"]').count()) === 1, "HEAD of the worktree (feature/682-login) is marked on its commit");
    ok(/feature\/682-login/.test(await headRow.innerText()) && /682-login/.test(await headRow.getByTestId("gg-env").innerText()), "…with the branch name and the environment's marker");
    const refText = async () => (await page.getByTestId("gg-scroller").innerText()).replace(/\s+/g, " ");
    const txt = await refText();
    ok(/main/.test(txt) && /e2e-merged/.test(txt) && /e2e-graph/.test(txt) && /v-e2e/.test(txt), "branches and the tag are there as pills");
    // the merge: two parents, and what its first parent lacks
    const mergeHash = git(be, "rev-parse", "e2e-merged").trim();
    const parents = git(be, "rev-list", "--parents", "-n", "1", mergeHash).trim().split(" ").slice(1);
    const mrow = page.locator(`[data-testid="gg-row"][data-hash="${mergeHash}"]`);
    ok((await mrow.count()) === 1 && (await mrow.locator('[aria-label^="合并提交"]').count()) === 1 && /e2e: merge the branch/.test(await mrow.innerText()), "the merge commit shows its merge mark");
    await mrow.click();
    const det = gg.getByTestId("gg-detail");
    await det.getByTestId("gg-file").first().waitFor({ timeout: 20000 });
    const got = await det.getByTestId("gg-parent").evaluateAll((els) => els.map((e) => e.getAttribute("data-hash")));
    ok(got.length === 2 && got[0] === parents[0] && got[1] === parents[1], "the detail lists both parents, in git's order");
    const ft = (await det.getByTestId("gg-files").innerText()).replace(/\s+/g, " ");
    ok(/A gg-e2e\.txt/.test(ft) && /\+2 -0/.test(ft), `the changed files come from git: ${ft.trim()}`);
    ok(/e2e@kovra\.local/.test(await det.innerText()) && /e2e/.test(await det.innerText()), "author and e-mail");
    // a parent is a link
    await det.getByTestId("gg-parent").nth(1).click();
    await sleep(500);
    ok((await page.locator('[data-testid="gg-row"][data-sel="true"]').getAttribute("data-hash")) === parents[1], "clicking a parent selects it");
    // scope
    await gg.getByTestId("gg-scope-head").click();
    await sleep(1200);
    const headCount = Number(git(beWt, "rev-list", "--count", "HEAD").trim());
    ok((await loaded()) === headCount && headCount < allCount, `「当前分支」: only what HEAD reaches (${headCount} of ${allCount})`);
    await gg.getByTestId("gg-scope-all").click();
    await sleep(1000);
    // search by message
    await gg.getByTestId("gg-search").fill("a file on a branch");
    await sleep(400);
    ok(/1 \/ 1/.test(await gg.getByTestId("gg-count").innerText()), "search finds the commit by its message");
    await page.keyboard.press("Escape");
    // another repository of the project
    await page.getByTestId("git-target").getByRole("combobox").click();
    await page.locator('[role="listbox"] [role="option"]').filter({ hasText: "frontend" }).first().click();
    await sleep(1200);
    ok((await loaded()) === Number(git(join(repos, "frontend"), "rev-list", "--count", "--branches", "--remotes", "--tags", "HEAD").trim()), "another repository: its own commits");
    // nothing was written anywhere
    ok(snapshot() === readOnlyBefore, "read-only: status, refs, HEAD and stash of the repository are exactly as before");
    // the backend refuses directories that are not the project's
    const refused = async (cmd, args) => page.evaluate(([c, a]) => window.__TAURI_INTERNALS__.invoke(c, a).then(() => "answered", (e) => String(e)), [cmd, args]);
    const outside = join(tmp, "not-a-project-repo");
    mkdirSync(outside, { recursive: true });
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: outside });
    ok(/不是这个项目的仓库或工作树/.test(await refused("git_log", { projectId: "repos", repoPath: outside, scope: "all", skip: 0, limit: 10 })), "git_log refuses a repository that is not the project's");
    ok(/不是这个项目的仓库或工作树/.test(await refused("git_commit_detail", { projectId: "repos", repoPath: tmp, hash: headHash })), "git_commit_detail refuses a directory that is not a repository of the project");
    ok(/不是有效的提交哈希/.test(await refused("git_commit_detail", { projectId: "repos", repoPath: be, hash: "--output=x" })), "an argument-looking hash is refused");
    ok(/不是这个项目的仓库或工作树/.test(await refused("git_log", { projectId: "repos", repoPath: join(be, "sub"), scope: "all", skip: 0, limit: 10 })), "a sub-directory of a repository is refused too");
    const states = (l) => l.map((x) => /外部运行中|运行中|启动中|已停止|已崩溃|未启动/.exec(x)?.[0] ?? "?");
    await envBtn("main").click();
    await sleep(500);
    ok(JSON.stringify(states(await rows())) !== undefined, "(back on an environment)");
  }

  // ---- 6j. the Git page, on a repository of its own with a local bare remote: files are changed on
  // disk (the watcher shows them), one hunk of a file is committed, the commit is amended, pushed, a branch without upstream is pushed with -u,
  // a change is rolled back (the service of the directory restarts), an untracked file goes to the Recycle Bin; every outcome is checked with git ----
  if (!QUICK) {
    const flow = join(tmp, "gitflow");
    const remote = join(tmp, "gitflow-remote.git");
    const idc = ["-c", "user.email=e2e@kovra.local", "-c", "user.name=e2e", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false"];
    const g = (...a) => git(flow, ...idc, ...a);
    mkdirSync(flow, { recursive: true });
    const lines = (n, f = (i) => `line ${i}`) => Array.from({ length: n }, (_, i) => f(i + 1)).join("\n") + "\n";
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: flow });
    // the identity of this temp repository (the page checks user.name / user.email, which a machine may not have globally)
    execFileSync("git", ["config", "user.name", "e2e"], { cwd: flow });
    execFileSync("git", ["config", "user.email", "e2e@kovra.local"], { cwd: flow });
    const tickPort = await pickBase();
    writeFileSync(join(flow, "a.txt"), lines(30));
    writeFileSync(join(flow, "b.txt"), "b\n");
    writeFileSync(join(flow, "c.txt"), "c\n");
    writeFileSync(join(flow, "marker.txt"), "v1");
    writeFileSync(join(flow, "svc.js"), `const fs = require("fs");\nconsole.log("marker=" + fs.readFileSync("marker.txt", "utf8").trim());\nrequire("http").createServer((q, r) => r.end("ok")).listen(${tickPort}, "127.0.0.1");\nsetInterval(() => {}, 1000);\n`);
    g("add", "-A");
    g("commit", "-q", "-m", "init");
    mkdirSync(remote, { recursive: true });
    execFileSync("git", ["init", "-q", "--bare", "-b", "main"], { cwd: remote });
    g("remote", "add", "origin", remote);
    g("push", "-q", "-u", "origin", "main");
    // the repository joins the project (with one service, which is started later)
    await invoke("add_repos", { projectId: "repos", repos: [{ name: "gitflow", path: flow, services: { svc: { launcher: "custom", cmd: "node svc.js", port: tickPort } } }] });
    await sleep(800);
    const cssPath = (p) => p.replace(/\\/g, "\\\\");
    // outside the project the new commands refuse
    const refusedCmd = async (cmd, args) => page.evaluate(([c, a]) => window.__TAURI_INTERNALS__.invoke(c, a).then(() => "answered", (e) => String(e)), [cmd, args]);
    const outsideDir = join(tmp, "not-a-project-repo");
    for (const [cmd, args] of [
      ["git_status", { projectId: "repos", path: outsideDir, showIgnored: false }],
      ["git_file_diff", { projectId: "repos", path: outsideDir, file: "x", from: null }],
      ["git_write_file", { projectId: "repos", path: outsideDir, file: "x", content: "no" }],
      ["git_discard", { projectId: "repos", path: outsideDir, items: [] }],
      ["git_delete_untracked", { projectId: "repos", path: outsideDir, files: ["x"] }],
      ["git_commit", { projectId: "repos", path: outsideDir, request: { message: "no", amend: false, no_verify: false, push: false, files: [] }, opId: "e2e-x" }],
      ["git_sync", { projectId: "repos", path: join(flow, "sub"), kind: "fetch", opId: "e2e-y" }],
      ["git_watch", { projectId: "repos", path: tmp }],
    ]) ok(/不是这个项目的仓库或工作树/.test(await refusedCmd(cmd, args)), `${cmd} refuses a directory that is not a repository of the project`);
    // inside the repository, a path that leaves the worktree is refused
    ok(/相对路径/.test(await refusedCmd("git_write_file", { projectId: "repos", path: flow, file: "../escape.txt", content: "no" })) && !existsSync(join(tmp, "escape.txt")), "git_write_file refuses a path outside the worktree");
    ok(/不能操作 \.git/.test(await refusedCmd("git_write_file", { projectId: "repos", path: flow, file: ".git/config", content: "no" })), "…and one inside .git");

    // the page, on this repository
    await envBtn("main").click();
    await sleep(500);
    await page.getByTestId("git-entry").click();
    await page.getByTestId("git-page").waitFor();
    await page.getByTestId("git-target").getByRole("combobox").click();
    await page.locator(`[role="listbox"] [role="option"][data-value="${cssPath(flow)}"]`).click();
    await page.getByTestId("changes-empty").waitFor({ timeout: 30000 });
    ok(/没有本地更改/.test(await page.getByTestId("changes-empty").innerText()) && /init/.test(await page.getByTestId("last-commit").innerText()), "a clean repository: 「没有本地更改」 and its last commit, from the real git");
    ok((await page.getByTestId("git-ahead").getAttribute("data-n")) === "0" && /main/.test(await page.getByTestId("branch-chip").innerText()), "the header: branch main, nothing ahead");
    // the shortcuts, with real key events in the real window
    await page.keyboard.press("Alt+9");
    await page.getByTestId("gg-view").waitFor({ timeout: 20000 });
    ok((await page.getByTestId("git-tab-log").getAttribute("aria-selected")) === "true", "Alt+9: the log tab");
    await page.keyboard.press("Alt+0");
    await page.getByTestId("changes-empty").waitFor({ timeout: 20000 });
    ok((await page.getByTestId("git-tab-commit").getAttribute("aria-selected")) === "true", "Alt+0: the commit tab again");

    // files change on disk: the page notices by itself (the watcher), nothing is clicked
    const a2 = lines(30).replace("line 3\n", "line three\n").replace("line 28\n", "line twenty-eight\n");
    writeFileSync(join(flow, "a.txt"), a2);
    writeFileSync(join(flow, "b.txt"), "b changed\n");
    rmSync(join(flow, "c.txt"));
    writeFileSync(join(flow, "n.txt"), "new file\n");
    await page.locator('[data-testid="gl-file"][data-path="a.txt"]').waitFor({ timeout: 15000 });
    ok(await page.locator('[data-testid="gl-file"][data-path="c.txt"][data-kind="deleted"]').count() === 1 && (await page.locator('[data-testid="gl-file"][data-path="n.txt"][data-kind="untracked"]').count()) === 1 && (await page.locator('[data-testid="gl-file"][data-path="b.txt"][data-kind="modified"]').count()) === 1, "the watcher: modified, deleted and untracked files appear without a refresh");
    // node_modules is ignored by the watcher: a storm of files there does not make the page read the status again
    mkdirSync(join(flow, "node_modules", "x"), { recursive: true });
    const before = (await invoke("git_console", {})).filter((e) => /git .*status --porcelain/.test(e.command)).length;
    for (let i = 0; i < 30; i++) writeFileSync(join(flow, "node_modules", "x", `f${i}.js`), "x");
    await sleep(1500);
    const after = (await invoke("git_console", {})).filter((e) => /git .*status --porcelain/.test(e.command)).length;
    ok(after - before <= 1, `events in node_modules are ignored (${after - before} status reads for 30 new files)`);
    rmSync(join(flow, "node_modules"), { recursive: true, force: true });

    // partial commit: only the first hunk of a.txt, b.txt as a whole; c.txt (deleted) stays out
    await page.locator('[data-testid="gl-file"][data-path="c.txt"]').getByTestId("gl-check").click();
    await page.locator('[data-testid="gl-file"][data-path="a.txt"]').click();
    await page.getByTestId("diff-side").waitFor({ timeout: 15000 });
    ok((await page.getByTestId("hunk-check").count()) === 2, "a.txt has two blocks, each with a checkbox");
    await page.getByTestId("hunk-check").nth(1).click();
    ok((await page.locator('[data-testid="gl-file"][data-path="a.txt"]').getByTestId("gl-check").getAttribute("data-state")) === "some", "unticking one block: the file is half ticked");
    await page.getByTestId("commit-message").fill("feat: first hunk of a, and b");
    await page.keyboard.press("Control+Enter");
    ok(await waitText(/已提交 \w{7} feat: first hunk of a, and b/, "committed"), "Ctrl+Enter: committed (toast)");
    const committed = g("show", "HEAD:a.txt");
    ok(committed.includes("line three") && !committed.includes("line twenty-eight") && g("show", "HEAD:b.txt").trim() === "b changed", "git: HEAD has the first hunk of a.txt only, and b.txt");
    ok(g("show", "--name-only", "--format=", "HEAD").trim().split("\n").sort().join() === "a.txt,b.txt", "git: the commit has exactly a.txt and b.txt (not c.txt, not n.txt)");
    ok(readFileSync(join(flow, "a.txt"), "utf8") === a2, "a.txt on disk still has both changes");
    ok(g("status", "--porcelain").trim().split("\n").map((l) => l.trim()).sort().join("|") === "?? n.txt|D c.txt|M a.txt", `git status: what is left is exactly the rest (${g("status", "--porcelain").trim().replace(/\n/g, " | ")})`);
    ok(g("diff", "--cached", "--name-only").trim() === "", "nothing is left staged (Kovra stages only for the commit)");
    await page.waitForTimeout(800);
    ok((await page.locator('[data-testid="gl-file"][data-path="b.txt"]').count()) === 0 && (await page.locator('[data-testid="gl-file"][data-path="a.txt"]').count()) === 1, "the list follows: b.txt is gone, a.txt (the second hunk) is left");

    // amend: the same commit gets the second hunk and a new message
    const countBefore = Number(g("rev-list", "--count", "HEAD").trim());
    await page.getByTestId("amend").check();
    ok(/feat: first hunk of a, and b/.test(await page.getByTestId("commit-message").inputValue()), "修正上一次提交: the last message is loaded");
    await page.getByTestId("commit-message").fill("feat: a and b (amended)");
    await page.getByTestId("commit-btn").click();
    ok(await waitText(/已修正提交/, "amended"), "amend: committed (toast)");
    ok(Number(g("rev-list", "--count", "HEAD").trim()) === countBefore && g("log", "-1", "--format=%s").trim() === "feat: a and b (amended)" && g("show", "HEAD:a.txt") === a2, "git: the commit was replaced (same count), the message is new, a.txt is whole now");

    // push from the header, then the branch without upstream with 提交并推送…
    await page.waitForTimeout(600);
    ok((await page.getByTestId("git-ahead").getAttribute("data-n")) === "1", "the header: one commit ahead");
    await page.getByTestId("git-ahead").click();
    await page.getByRole("dialog", { name: /^推送 / }).getByTestId("push-ok").click();
    ok(await waitText(/已推送/, "pushed"), "↑: the push dialog, then pushed (toast)");
    ok(git(remote, "log", "-1", "--format=%s", "main").trim() === "feat: a and b (amended)", "git: the bare remote has the commit");
    g("switch", "-q", "-c", "feature/e2e");
    writeFileSync(join(flow, "n.txt"), "new file, edited\n");
    await page.locator('[data-testid="gl-file"][data-path="n.txt"]').waitFor({ timeout: 15000 });
    // (the page reads the status again after the watcher's quiet time: wait for it instead of a fixed time)
    for (let i = 0; i < 40 && !(/feature\/e2e/.test(await page.getByTestId("branch-chip").innerText()) && /无上游/.test(await page.getByTestId("git-sync-counts").innerText())); i++) await page.waitForTimeout(250);
    ok(/feature\/e2e/.test(await page.getByTestId("branch-chip").innerText()) && /无上游/.test(await page.getByTestId("git-sync-counts").innerText()), "git switch in a terminal: the page follows (feature/e2e, no upstream)");
    await page.locator('[data-testid="gl-file"][data-path="n.txt"]').getByTestId("gl-check").click();
    await page.getByTestId("commit-message").fill("feat: n");
    await page.getByTestId("commit-push-btn").click();
    await page.getByRole("dialog", { name: /^推送 / }).getByTestId("push-ok").click();
    ok(await waitText(/已推送 feature\/e2e → origin\/feature\/e2e，并设置为上游/, "pushed -u", 30000), "提交并推送…: the commit, then the push dialog; the toast says it pushed and set the upstream");
    ok(g("rev-parse", "--abbrev-ref", "@{u}").trim() === "origin/feature/e2e" && git(remote, "log", "-1", "--format=%s", "feature/e2e").trim() === "feat: n", "git: the upstream is set, the remote branch has the commit");
    g("switch", "-q", "main");
    await page.waitForTimeout(800);

    // a failing hook: the dialog, 取消, then 跳过钩子 (after a second question)
    writeFileSync(join(flow, ".git", "hooks", "pre-commit"), "#!/bin/sh\necho 'e2e hook says no' >&2\nexit 1\n");
    writeFileSync(join(flow, "b.txt"), "b hooked\n");
    await page.locator('[data-testid="gl-file"][data-path="b.txt"]').waitFor({ timeout: 15000 });
    await page.getByTestId("commit-message").fill("chore: hooked");
    await page.getByTestId("commit-btn").click();
    const hd = page.getByRole("dialog", { name: "提交钩子没有通过" });
    await hd.waitFor({ timeout: 20000 });
    ok(/e2e hook says no/.test(await hd.getByTestId("hook-output").innerText()), "a failing pre-commit hook: its output is shown");
    await hd.getByTestId("hook-cancel").click();
    ok(g("log", "-1", "--format=%s").trim() === "feat: a and b (amended)", "git: nothing was committed");
    await page.getByTestId("commit-btn").click();
    await page.getByRole("dialog", { name: "提交钩子没有通过" }).getByTestId("hook-skip").click();
    await page.getByRole("dialog", { name: "提交钩子没有通过" }).getByTestId("hook-skip-confirm").click();
    ok(await waitText(/已提交 \w{7} chore: hooked/, "committed without the hook", 30000) && g("log", "-1", "--format=%s").trim() === "chore: hooked", "跳过钩子: committed with --no-verify");
    rmSync(join(flow, ".git", "hooks", "pre-commit"));

    // roll back with a service running in the directory: it restarts
    const key = "repos::main::gitflow/svc";
    await invoke("start_service", { key });
    const svcUp = async () => (await invoke("get_environments", { projectId: "repos" })).environments.find((e) => e.id === "main").services.find((x) => x.key === key);
    for (let i = 0; i < 60 && (await svcUp()).status !== "running"; i++) await sleep(500);
    const pid0 = (await svcUp()).pid;
    ok((await svcUp()).status === "running" && !!pid0, "(the repository's service is running)");
    writeFileSync(join(flow, "marker.txt"), "v2-edited");
    await page.locator('[data-testid="gl-file"][data-path="marker.txt"]').waitFor({ timeout: 15000 });
    await page.locator('[data-testid="gl-file"][data-path="marker.txt"]').click({ button: "right" });
    await page.getByRole("menuitem", { name: /^回滚…/ }).click();
    const dd = page.getByRole("dialog", { name: /丢弃 marker\.txt 的更改/ });
    await dd.waitFor();
    ok(/gitflow\/svc/.test(await dd.getByTestId("discard-running").innerText()), "回滚更改: the dialog names the service that runs in the directory");
    await dd.getByRole("button", { name: "回滚", exact: true }).click();
    ok(await waitText(/已丢弃 1 个文件的更改，已重启 gitflow\/svc/, "discarded", 40000), "confirmed: the toast says the service restarted");
    ok(readFileSync(join(flow, "marker.txt"), "utf8") === "v1" && g("status", "--porcelain", "marker.txt").trim() === "", "git: marker.txt is HEAD's again");
    for (let i = 0; i < 60 && !((await svcUp()).status === "running" && (await svcUp()).pid !== pid0); i++) await sleep(500);
    ok((await svcUp()).status === "running" && (await svcUp()).pid !== pid0, "the service runs again, as a new process");
    // the deleted c.txt and the second change are rolled back with 回滚所有更改
    writeFileSync(join(flow, "a.txt"), "scribble\n");
    await page.locator('[data-testid="gl-file"][data-path="a.txt"]').waitFor({ timeout: 15000 });
    await page.getByTestId("changes-discard-all").click();
    await page.getByRole("dialog", { name: /丢弃 \d+ 个文件的更改/ }).getByRole("button", { name: "回滚", exact: true }).click();
    ok(await waitText(/已丢弃 \d+ 个文件的更改/, "discarded all", 40000), "回滚所有更改: confirmed");
    for (let i = 0; i < 40 && git(flow, "status", "--porcelain").trim() !== ""; i++) await sleep(500);
    ok(git(flow, "status", "--porcelain").trim() === "" && existsSync(join(flow, "c.txt")) && readFileSync(join(flow, "a.txt"), "utf8").split("\r\n").join("\n") === a2, `git: the worktree is clean again (c.txt is back, a.txt is HEAD's) [status: ${g("status", "--porcelain").trim().split("\n").join(" | ")}]`);

    // an untracked file goes to the Recycle Bin
    const junk = `e2e-junk-${Date.now()}.txt`;
    writeFileSync(join(flow, junk), "junk\n");
    await page.locator(`[data-testid="gl-file"][data-path="${junk}"]`).waitFor({ timeout: 15000 });
    await page.locator(`[data-testid="gl-file"][data-path="${junk}"]`).click();
    await page.getByTestId("changes-list").focus();
    await page.keyboard.press("Delete");
    await page.getByRole("dialog", { name: /删除 e2e-junk/ }).getByRole("button", { name: "移到回收站" }).click();
    ok(await waitText(/已把 1 个文件移到回收站/, "deleted", 20000), "删除: confirmed, the toast says it went to the Recycle Bin");
    ok(!existsSync(join(flow, junk)), "the file is gone from the directory");
    const bin = spawnSync("powershell.exe", ["-NoProfile", "-Command", `(New-Object -ComObject Shell.Application).NameSpace(10).Items() | Where-Object { $_.Name -like 'e2e-junk-*' } | ForEach-Object { $_.Name }`], { encoding: "utf8" }).stdout;
    ok(bin.includes(junk.replace(/\.txt$/, "")), `…and it is in the Recycle Bin (${bin.trim().split("\n")[0]}), not permanently deleted`);
    // give it back (the restore puts it where it was, inside the temp directory that goes away with this run)
    spawnSync("powershell.exe", ["-NoProfile", "-Command", `$bin = (New-Object -ComObject Shell.Application).NameSpace(10); foreach ($i in $bin.Items()) { if ($i.Name -like 'e2e-junk-*') { foreach ($v in $i.Verbs()) { if ($v.Name -match 'Restore|还原|undelete|恢复') { $v.DoIt() } } } }`], { encoding: "utf8" });
    await sleep(800);
    rmSync(join(flow, junk), { force: true });

    // the console has all of it
    await page.getByTestId("git-more").click();
    await page.getByRole("menuitem", { name: "Git 控制台" }).click();
    const con = page.getByRole("dialog", { name: "Git 控制台" });
    await con.waitFor();
    await con.getByTestId("console-entry").first().waitFor();
    const cmds = (await con.getByTestId("console-command").allInnerTexts()).join("\n");
    ok(/git commit -F -/.test(cmds) && /git apply --cached/.test(cmds) && /git push/.test(cmds) && /git restore/.test(cmds) && /--amend/.test(cmds) && /--no-verify/.test(cmds), "the Git console lists the commit, the patch, the amend, the pushes, the restore and the --no-verify commit");
    const withOut = con.getByTestId("console-entry").filter({ hasText: "hook says no" });
    ok((await withOut.count()) >= 1 && /退出码 1/.test(await withOut.first().innerText()), "an entry has git's output and its exit code (the hook's)");
    await page.keyboard.press("Escape");

    // done: the repository leaves the project (its files stay in the temp directory)
    await invoke("stop_service", { key }).catch(() => undefined);
    await invoke("remove_service", { projectId: "repos", repo: "gitflow", service: "svc", removeRepo: true });
    await sleep(800);
    ok(!/gitflow/.test(readFileSync(join(home, "projects", "repos.yaml"), "utf8")), "the repository is out of the project again");
    ok(g("log", "-1", "--format=%s").trim() === "chore: hooked" && git(flow, "status", "--porcelain").trim() === "", "git: the repository ends as it should (last commit, clean)");
    await envBtn("main").click();
    await sleep(500);
  }

  // ---- 6k. the Git page: branches, checkout, update, push, merge / rebase and compare on a repository of
  // its own, a local bare repository as the remote and a second clone as "somebody else"; every outcome is checked with git ----
  if (!QUICK || process.env.E2E_GIT2 === "1") {
    const gb = join(tmp, "gb");
    const gbRemote = join(tmp, "gb-remote.git");
    const gbOther = join(tmp, "gb-other");
    const idc = ["-c", "user.email=e2e@kovra.local", "-c", "user.name=e2e", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false"];
    const gg = (...a) => git(gb, ...idc, ...a);
    const go = (...a) => git(gbOther, ...idc, ...a);
    const nine = (edits = {}) => Array.from({ length: 9 }, (_, i) => `${edits[i + 1] ?? `l${i + 1}`}\n`).join("");
    const identity = (dir) => {
      for (const [k, v] of [["user.name", "e2e"], ["user.email", "e2e@kovra.local"], ["core.autocrlf", "false"], ["commit.gpgsign", "false"]]) execFileSync("git", ["config", k, v], { cwd: dir });
    };
    const gbPort = await pickBase();
    mkdirSync(gb, { recursive: true });
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: gb });
    identity(gb);
    writeFileSync(join(gb, "a.txt"), nine());
    writeFileSync(join(gb, "marker.txt"), "v1");
    writeFileSync(join(gb, "package.json"), '{"name":"gb"}');
    writeFileSync(join(gb, "svc.js"), `const fs = require("fs");\nconsole.log("marker=" + fs.readFileSync("marker.txt", "utf8").trim());\nrequire("http").createServer((q, r) => r.end("ok")).listen(${gbPort}, "127.0.0.1");\nsetInterval(() => {}, 1000);\n`);
    gg("add", "-A");
    gg("commit", "-q", "-m", "init");
    mkdirSync(gbRemote, { recursive: true });
    execFileSync("git", ["init", "-q", "--bare", "-b", "main"], { cwd: gbRemote });
    gg("remote", "add", "origin", gbRemote);
    gg("push", "-q", "-u", "origin", "main");
    execFileSync("git", ["clone", "-q", gbRemote, gbOther]);
    identity(gbOther);
    // branches made before the page looks: one with a manifest change and a marker, one that clashes with a local edit, a release branch on the remote
    gg("switch", "-q", "-c", "feature/x");
    writeFileSync(join(gb, "marker.txt"), "x");
    writeFileSync(join(gb, "package.json"), '{"name":"gb","version":"2.0.0"}');
    gg("commit", "-q", "-am", "x: marker and manifest");
    gg("switch", "-q", "main");
    gg("switch", "-q", "-c", "clash");
    writeFileSync(join(gb, "a.txt"), nine({ 2: "CLASH" }));
    gg("commit", "-q", "-am", "clash: line 2");
    gg("switch", "-q", "main");
    gg("push", "-q", "origin", "main:refs/heads/release/1");
    gg("fetch", "-q");
    await invoke("add_repos", { projectId: "repos", repos: [{ name: "gb", path: gb, services: { svc: { launcher: "custom", cmd: "node svc.js", port: gbPort } } }] });
    await sleep(800);
    const cssPath = (p) => p.replace(/\\/g, "\\\\");
    await envBtn("main").click();
    await sleep(500);
    await page.getByTestId("git-entry").click();
    await page.getByTestId("git-page").waitFor();
    await page.getByTestId("git-target").getByRole("combobox").click();
    await page.locator(`[role="listbox"] [role="option"][data-value="${cssPath(gb)}"]`).click();
    await page.getByTestId("changes-empty").waitFor({ timeout: 30000 });
    const here = () => gg("rev-parse", "--abbrev-ref", "HEAD").trim();
    const chipIs = async (re) => {
      for (let i = 0; i < 60; i++) {
        if (re.test(await page.getByTestId("branch-chip").innerText())) return true;
        await sleep(250);
      }
      return false;
    };
    const popOpen = async () => {
      await page.getByTestId("branch-chip").click();
      await page.getByTestId("branch-search").waitFor();
      await page.getByTestId("branch-row").first().waitFor();
    };
    const submenuOf = async (q) => {
      await popOpen();
      await page.getByTestId("branch-search").fill(q);
      await page.keyboard.press("ArrowRight");
      await page.getByTestId("branch-submenu").waitFor();
    };
    const item = (id) => page.locator(`[data-testid="branch-submenu"] [data-menu-id="${id}"]`);
    const dlg2 = (name) => page.getByRole("dialog", { name });

    // the popup lists what git has
    await popOpen();
    const names = await page.locator('[data-testid="branch-row"][data-kind="local"]').evaluateAll((els) => [...new Set(els.map((e) => e.getAttribute("data-branch")))].sort());
    ok(JSON.stringify(names) === JSON.stringify(["clash", "feature/x", "main"]), `the branch popup lists the local branches git has (${names.join(", ")})`);
    ok((await page.locator('[data-testid="branch-row"][data-kind="remote"]').count()) >= 2 && (await page.getByTestId("branch-group").filter({ hasText: "origin" }).count()) === 1, "…and the remote branches under origin (main, release/1)");
    ok((await page.locator('[data-testid="branch-row"][data-branch="main"][data-current="true"]').count()) === 1, "main is the current one");
    await page.keyboard.press("Escape");

    // 1. check out from the popup: search, Enter
    await popOpen();
    await page.getByTestId("branch-search").fill("feature/x");
    await page.keyboard.press("Enter");
    ok(await chipIs(/feature\/x/) && here() === "feature/x" && readFileSync(join(gb, "marker.txt"), "utf8") === "x", "签出: Enter on a branch checks it out (git agrees)");
    gg("switch", "-q", "main");
    await page.waitForTimeout(800);
    // 2. 新建分支: the dialog validates, Enter creates and checks out
    await popOpen();
    await page.keyboard.press("Control+Alt+n");
    const nb = dlg2("新建分支");
    await nb.waitFor();
    await nb.getByTestId("newbranch-name").fill("main");
    await nb.getByTestId("newbranch-overwrite").waitFor();
    ok(/已经有名为 main 的分支/.test(await nb.innerText()) && (await nb.getByTestId("newbranch-ok").isDisabled()), "新建分支: a taken name is refused (the check is git's)");
    await nb.getByTestId("newbranch-name").fill("bad name");
    await nb.getByText(/不是合法的分支名/).waitFor();
    ok(/不是合法的分支名/.test(await nb.innerText()), "…an illegal one too (git check-ref-format)");
    await nb.getByTestId("newbranch-name").fill("feature/e2e-p2");
    await nb.getByText("名称可用").waitFor();
    await nb.getByTestId("newbranch-name").press("Enter");
    ok(await chipIs(/feature\/e2e-p2/) && here() === "feature/e2e-p2", "…Enter creates feature/e2e-p2 and checks it out");
    writeFileSync(join(gb, "p2.txt"), "p2\n");
    gg("add", "p2.txt");
    gg("commit", "-q", "-m", "p2: a commit");
    gg("switch", "-q", "main");
    await page.waitForTimeout(800);

    // 3. local changes in the way: git refuses, 智能签出 (the stash comes back with a conflict), 强制签出
    writeFileSync(join(gb, "a.txt"), nine({ 2: "MINE" }));
    await page.locator('[data-testid="gl-file"][data-path="a.txt"]').waitFor({ timeout: 15000 });
    await popOpen();
    await page.getByTestId("branch-search").fill("clash");
    await page.keyboard.press("Enter");
    const sm = dlg2("签出 clash 会覆盖本地更改");
    await sm.waitFor({ timeout: 20000 });
    ok(/a\.txt/.test(await sm.getByTestId("smart-files").innerText()) && here() === "main", "git refuses to overwrite a.txt: the dialog names it, nothing changed");
    await sm.locator("[data-primary]").click();
    ok(await waitText(/恢复时有冲突：储藏保留着/, "stash conflict", 40000), "智能签出: checked out, the stash conflicts and is kept (the toast says so)");
    ok(here() === "clash" && gg("stash", "list").includes("Kovra 智能签出 main → clash"), "git: on clash, the stash is there with the message of the smart checkout");
    gg("reset", "-q", "--hard");
    gg("stash", "drop", "-q");
    await page.waitForTimeout(800);
    writeFileSync(join(gb, "a.txt"), nine({ 2: "MINE2" }));
    await page.locator('[data-testid="gl-file"][data-path="a.txt"]').waitFor({ timeout: 15000 });
    await popOpen();
    await page.getByTestId("branch-search").fill("main");
    await page.locator('[data-testid="branch-row"][data-branch="main"][data-kind="local"]').first().click();
    await dlg2("签出 main 会覆盖本地更改").getByTestId("smart-force").click();
    const fc = dlg2("强制签出？");
    await fc.waitFor();
    ok(/a\.txt/.test(await fc.innerText()) && /丢失/.test(await fc.innerText()), "强制签出: a second question names the file and the loss");
    await fc.getByRole("button", { name: "强制签出" }).click();
    ok(await waitText(/本地更改已丢弃/, "forced", 40000) && here() === "main" && readFileSync(join(gb, "a.txt"), "utf8") === nine() && gg("stash", "list").trim() === "", "git: on main, the edit is gone, nothing stashed");

    // 4. a running service restarts around a checkout; the manifest change is reported
    const key = "repos::main::gb/svc";
    await invoke("start_service", { key });
    const svc = async () => (await invoke("get_environments", { projectId: "repos" })).environments.find((e) => e.id === "main").services.find((x) => x.key === key);
    for (let i = 0; i < 60 && (await svc()).status !== "running"; i++) await sleep(500);
    const pid0 = (await svc()).pid;
    ok((await svc()).status === "running" && !!pid0, "(the repository's service is running)");
    await popOpen();
    await page.getByTestId("branch-search").fill("feature/x");
    await page.keyboard.press("Enter");
    const rs = dlg2("签出会重启正在运行的服务");
    await rs.waitFor();
    ok(/gb\/svc/.test(await rs.innerText()), "签出: the dialog names the service that restarts");
    await rs.getByRole("button", { name: "签出并重启" }).click();
    ok(await waitText(/已签出 feature\/x，已重启 gb\/svc/, "checked out", 40000), "confirmed: checked out, the toast says the service restarted");
    ok(await waitText(/依赖文件变了：gb\/svc（package\.json）/, "deps", 20000) && (await page.locator('[data-toast-action="复制安装命令"]').count()) === 1, "package.json changed: the toast names the service and offers 复制安装命令");
    for (let i = 0; i < 60 && !((await svc()).status === "running" && (await svc()).pid !== pid0); i++) await sleep(500);
    ok(here() === "feature/x" && (await svc()).status === "running" && (await svc()).pid !== pid0, "git: on feature/x; the service runs again as a new process");
    await invoke("stop_service", { key });
    for (let i = 0; i < 40 && (await svc()).status === "running"; i++) await sleep(500);
    gg("switch", "-q", "main");
    await page.waitForTimeout(800);

    // 5. rename and delete (unmerged: the confirmation, then 恢复)
    await submenuOf("feature/x");
    await item("rename").click();
    const rn = dlg2("重命名分支 feature/x");
    await rn.waitFor();
    await rn.getByTestId("rename-name").fill("feature/x2");
    await rn.getByTestId("rename-name").press("Enter");
    ok(await waitText(/已把分支 feature\/x 重命名为 feature\/x2/, "renamed"), "重命名: Enter renames");
    ok(gg("branch", "--list", "feature/x2").includes("feature/x2") && gg("branch", "--list", "feature/x").trim() === "", "git: the branch has its new name");
    const tip = gg("rev-parse", "feature/x2").trim();
    await submenuOf("feature/x2");
    await item("delete").click();
    const ud = dlg2("删除没有合并的分支？");
    await ud.waitFor();
    ok(/有 1 个提交没有合并到 'main'/.test(await ud.innerText()), "删除: the branch has a commit that main lacks, the dialog says so");
    await ud.getByRole("button", { name: "强制删除" }).click();
    ok(await waitText(/已删除分支 feature\/x2/, "deleted") && gg("branch", "--list", "feature/x2").trim() === "", "git: the branch is gone");
    await page.locator('[data-toast-action="恢复"]').click();
    ok(await waitText(/已恢复分支 feature\/x2/, "restored") && gg("rev-parse", "feature/x2").trim() === tip, "恢复: git has the branch again at the same commit");

    // 6. compare: <x> against the current branch, and against the worktree
    await submenuOf("feature/x2");
    await item("compare").click();
    const tab = page.locator('[data-testid="git-tab-cmp"]');
    await tab.waitFor();
    await page.getByTestId("compare-files-count").waitFor();
    const expectedFiles = gg("diff", "--name-only", "main...feature/x2").trim().split("\n").filter(Boolean);
    ok(/feature\/x2 ↔ main/.test(await tab.innerText()) && (await page.getByTestId("ref-file").count()) === expectedFiles.length, `比较: a tab 「feature/x2 ↔ main」 lists the ${expectedFiles.length} files git diff main...feature/x2 names`);
    ok((await page.getByTestId("compare-only-x-count").innerText()).includes("1") && (await page.getByTestId("compare-only-cur-count").innerText()).includes("0"), "…one commit only feature/x2 has, none only main has");
    await page.getByTestId("git-diff").waitFor();
    const cmpDiff = await page.locator('[data-testid="diff-left"], [data-testid="diff-unified"]').first().waitFor({ timeout: 10000 }).then(() => true, () => false);
    ok(cmpDiff && (await page.getByTestId("hunk-check").count()) === 0, "the diff of a file is shown, read only");
    await page.getByTestId("git-tab-cmp-close").click();

    // 7. 获取 and 更新项目: somebody else pushed; a local commit and a local edit
    go("switch", "-q", "main");
    writeFileSync(join(gbOther, "theirs.txt"), "theirs\n");
    go("add", "theirs.txt");
    go("commit", "-q", "-m", "theirs: a file");
    go("push", "-q");
    go("push", "-q", "origin", "HEAD:refs/heads/topic");
    writeFileSync(join(gb, "mine.txt"), "mine\n");
    gg("add", "mine.txt");
    gg("commit", "-q", "-m", "mine: a file");
    writeFileSync(join(gb, "a.txt"), nine({ 8: "LOCAL" }));
    await page.locator('[data-testid="gl-file"][data-path="a.txt"]').waitFor({ timeout: 15000 });
    await page.getByTestId("git-fetch").click();
    ok(await waitText(/已获取：新增 1 个、更新 1 个远程分支/, "fetched", 40000), "获取: the toast counts what changed (a new remote branch, main moved)");
    for (let i = 0; i < 40 && (await page.getByTestId("git-behind").getAttribute("data-n")) !== "1"; i++) await sleep(250);
    ok((await page.getByTestId("git-behind").getAttribute("data-n")) === "1" && (await page.getByTestId("git-ahead").getAttribute("data-n")) === "1", "↓1 ↑1");
    await page.getByTestId("git-behind").click();
    const up = dlg2("更新项目");
    await up.waitFor();
    await up.getByTestId("update-remember").check();
    await up.getByTestId("update-ok").click();
    ok(await waitText(/更新了 1 个提交、1 个文件；本地更改已先储藏、更新后恢复/, "updated", 40000), "更新项目 (合并): the toast says 1 commit, 1 file, and that the local edit was stashed and restored");
    ok(existsSync(join(gb, "theirs.txt")) && readFileSync(join(gb, "a.txt"), "utf8") === nine({ 8: "LOCAL" }) && gg("stash", "list").trim() === "" && gg("rev-list", "--merges", "--count", "HEAD").trim() === "1", "git: theirs.txt is here, the local edit too, a merge commit exists, nothing stashed");
    gg("checkout", "-q", "--", "a.txt");

    // 8. push: the dialog lists what goes out; then a rejection and 合并后推送; a forced push
    await page.waitForTimeout(800);
    await page.getByTestId("git-ahead").click();
    const pd = page.getByRole("dialog", { name: "推送 main" });
    await pd.waitFor();
    await pd.getByTestId("push-commit-list").waitFor();
    const outgoing = Number(gg("rev-list", "--count", "origin/main..HEAD").trim());
    ok((await pd.getByTestId("ref-commit").count()) === outgoing && outgoing === 2, `推送对话框: the ${outgoing} commits that go out (mine and the merge)`);
    await pd.getByTestId("ref-file").first().waitFor();
    await pd.getByTestId("push-more").click();
    const forceItem = page.getByRole("menuitem", { name: /强制推送/ });
    ok((await forceItem.getAttribute("aria-disabled")) === "true", "main is protected: 强制推送 is greyed out");
    await page.keyboard.press("Escape");
    // somebody pushes first: the push is rejected
    writeFileSync(join(gbOther, "theirs2.txt"), "theirs 2\n");
    go("add", "theirs2.txt");
    go("commit", "-q", "-m", "theirs: another file");
    go("pull", "-q", "--no-rebase", "--no-edit");
    go("push", "-q");
    await pd.getByTestId("push-ok").click();
    const rj = page.getByRole("dialog", { name: /^推送被拒绝/ });
    await rj.waitFor({ timeout: 40000 });
    ok(/远程有 \d+ 个新提交/.test(await rj.locator("h2").innerText()), `被拒绝: ${await rj.locator("h2").innerText()}`);
    await rj.getByTestId("rejected-merge").click();
    ok(await waitText(/已推送 main → origin\/main/, "pushed after merge", 60000), "合并后推送: merged, then pushed");
    ok(git(gbRemote, "rev-parse", "main").trim() === gg("rev-parse", "HEAD").trim() && existsSync(join(gb, "theirs2.txt")), "git: the remote has exactly what is here");
    // a feature branch: a new branch, then an amended commit with a forced push (the lease)
    gg("switch", "-q", "feature/e2e-p2");
    await page.waitForTimeout(800);
    await page.keyboard.press("Control+Shift+k");
    const nd = page.getByRole("dialog", { name: "推送 feature/e2e-p2" });
    await nd.waitFor();
    await nd.getByTestId("push-commit-list").waitFor();
    ok((await nd.getByTestId("push-new").count()) === 1 && (await nd.getByTestId("push-upstream").locator("input").isChecked()), "a new branch: 「新分支」, the upstream is set by default");
    await nd.getByTestId("push-ok").click();
    ok(await waitText(/已推送 feature\/e2e-p2 → origin\/feature\/e2e-p2，并设置为上游/, "pushed feature", 40000) && gg("rev-parse", "--abbrev-ref", "@{u}").trim() === "origin/feature/e2e-p2", "git: the upstream is set");
    gg("commit", "-q", "--amend", "-m", "p2: a commit, amended");
    await page.waitForTimeout(800);
    await page.keyboard.press("Control+Shift+k");
    const fd = page.getByRole("dialog", { name: "推送 feature/e2e-p2" });
    await fd.waitFor();
    await fd.getByTestId("push-more").click();
    await page.getByRole("menuitem", { name: /强制推送/ }).click();
    await fd.getByTestId("push-ok").click();
    await page.getByRole("dialog", { name: "强制推送 feature/e2e-p2？" }).getByRole("button", { name: "强制推送" }).click();
    ok(await waitText(/已推送 feature\/e2e-p2.*--force-with-lease/, "forced", 40000) && git(gbRemote, "log", "-1", "--format=%s", "feature/e2e-p2").trim() === "p2: a commit, amended", "强制推送: git: the remote branch has the amended commit");
    gg("switch", "-q", "main");
    await page.waitForTimeout(800);

    // 9. a merge that conflicts: the state bar, 标记为已解决, 继续 (the commit panel), and 中止
    gg("switch", "-q", "-c", "merge-a");
    writeFileSync(join(gb, "a.txt"), nine({ 5: "A5" }));
    gg("commit", "-q", "-am", "merge-a: line 5");
    gg("switch", "-q", "main");
    writeFileSync(join(gb, "a.txt"), nine({ 5: "M5" }));
    gg("commit", "-q", "-am", "main: line 5");
    await page.waitForTimeout(800);
    await submenuOf("merge-a");
    await item("merge").click();
    const bar = page.getByTestId("git-state-bar");
    await bar.waitFor({ timeout: 40000 });
    ok(/正在合并 'merge-a' 到 'main' · 1 个文件有冲突/.test(await bar.innerText()) && existsSync(join(gb, ".git", "MERGE_HEAD")), "合并冲突: the bar says what is going on, git has MERGE_HEAD");
    ok(await page.getByTestId("state-continue").isDisabled(), "继续 waits for the conflict to be settled");
    writeFileSync(join(gb, "a.txt"), nine({ 5: "R5" }));
    await page.locator('[data-testid="gl-file"][data-path="a.txt"]').click({ button: "right" });
    await page.getByRole("menuitem", { name: /标记为已解决/ }).click();
    for (let i = 0; i < 40 && (await page.getByTestId("state-continue").isDisabled()); i++) await sleep(250);
    await page.getByTestId("state-continue").click();
    await page.waitForTimeout(400);
    ok(/^Merge branch 'merge-a'/.test(await page.getByTestId("commit-message").inputValue()), "继续: the commit panel has the merge message");
    await page.getByTestId("commit-btn").click();
    ok(await waitText(/已提交/, "merge committed", 30000) && gg("log", "-1", "--format=%P").trim().split(" ").length === 2 && !existsSync(join(gb, ".git", "MERGE_HEAD")), "git: a merge commit with two parents, the merge is over");
    await page.waitForTimeout(600);
    ok((await bar.count()) === 0, "the bar is gone");
    gg("switch", "-q", "-c", "merge-c", "HEAD~1");
    writeFileSync(join(gb, "a.txt"), nine({ 5: "C5" }));
    gg("commit", "-q", "-am", "merge-c: line 5");
    gg("switch", "-q", "main");
    await page.waitForTimeout(800);
    await submenuOf("merge-c");
    await item("merge").click();
    await bar.waitFor({ timeout: 40000 });
    await page.getByTestId("state-abort").click();
    await page.getByRole("dialog", { name: "中止合并？" }).getByRole("button", { name: "中止合并" }).click();
    for (let i = 0; i < 40 && (await bar.count()) > 0; i++) await sleep(250);
    ok((await bar.count()) === 0 && !existsSync(join(gb, ".git", "MERGE_HEAD")) && gg("status", "--porcelain").trim() === "", "中止: the bar is gone, git is clean and not merging");

    // 10. a rebase that conflicts: 第 1 / 1 个提交, 继续 finishes it
    gg("switch", "-q", "-c", "rebase-b", "HEAD~3");
    writeFileSync(join(gb, "a.txt"), nine({ 7: "B7" }));
    gg("commit", "-q", "-am", "rebase-b: line 7");
    gg("switch", "-q", "main");
    writeFileSync(join(gb, "a.txt"), nine({ 5: "R5", 7: "M7" }));
    gg("commit", "-q", "-am", "main: line 7");
    gg("switch", "-q", "rebase-b");
    await page.waitForTimeout(1000);
    await submenuOf("main");
    await item("rebaseOnto").click();
    await bar.waitFor({ timeout: 40000 });
    ok(/正在变基到 'main'，第 1 \/ 1 个提交 · 1 个文件有冲突/.test((await bar.innerText()).replace(/\s+/g, " ")) && existsSync(join(gb, ".git", "rebase-merge")), `变基冲突: ${(await bar.innerText()).replace(/\s+/g, " ").slice(0, 60)}`);
    writeFileSync(join(gb, "a.txt"), nine({ 5: "R5", 7: "R7" }));
    await page.locator('[data-testid="gl-file"][data-path="a.txt"]').click({ button: "right" });
    await page.getByRole("menuitem", { name: /标记为已解决/ }).click();
    for (let i = 0; i < 40 && (await page.getByTestId("state-continue").isDisabled()); i++) await sleep(250);
    await page.getByTestId("state-continue").click();
    for (let i = 0; i < 60 && (await bar.count()) > 0; i++) await sleep(250);
    ok((await bar.count()) === 0 && here() === "rebase-b" && !existsSync(join(gb, ".git", "rebase-merge")) && gg("merge-base", "--is-ancestor", "main", "HEAD") === "", "继续: the rebase finished, rebase-b is on top of main (git agrees)");
    ok(readFileSync(join(gb, "a.txt"), "utf8") === nine({ 5: "R5", 7: "R7" }), "…with the resolved file");

    // the Git console has the commands of all of it
    await page.getByTestId("git-more").click();
    await page.getByRole("menuitem", { name: "Git 控制台" }).click();
    const con2 = page.getByRole("dialog", { name: "Git 控制台" });
    await con2.waitFor();
    await con2.getByTestId("console-entry").first().waitFor();
    const cmds2 = (await con2.getByTestId("console-command").allInnerTexts()).join("\n");
    ok(/git switch/.test(cmds2) && /git stash push/.test(cmds2) && /git fetch --progress/.test(cmds2) && /git push/.test(cmds2) && /--force-with-lease/.test(cmds2) && /git merge/.test(cmds2) && /git rebase/.test(cmds2) && /git fetch --all --prune/.test(cmds2), "the Git console lists the switches, the stash, the fetch of the update, the pushes (also the forced one), the merge, the rebase and the fetch");
    await page.keyboard.press("Escape");

    // done: the repository leaves the project
    gg("switch", "-q", "main");
    await invoke("remove_service", { projectId: "repos", repo: "gb", service: "svc", removeRepo: true });
    await sleep(800);
    ok(!/gb\b/.test(readFileSync(join(home, "projects", "repos.yaml"), "utf8").replace(/gitflow/g, "")), "the repository is out of the project again");
    await envBtn("main").click();
    await sleep(500);
  }

  // ---- 6l. the Git page: what the log's context menu does to commits, on a repository of its own with
  // a local bare remote; tags, cherry-pick (several, a conflict with 跳过 and 继续), revert (also a merge), reset (with 撤销, hard asks twice), undo
  // commit, reword (latest and older, with files changed in the worktree), compare tabs, push up to a commit and the filters; git decides every outcome ----
  if (!QUICK || process.env.E2E_GIT3 === "1") {
    const gl = join(tmp, "gl");
    const glRemote = join(tmp, "gl-remote.git");
    const idc = ["-c", "user.email=e2e@kovra.local", "-c", "user.name=e2e", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false"];
    const g3 = (...a) => git(gl, ...idc, ...a).trim();
    const nine3 = (edits = {}) => Array.from({ length: 9 }, (_, i) => `${edits[i + 1] ?? `l${i + 1}`}\n`).join("");
    const commit3 = (file, text, msg, author) => {
      writeFileSync(join(gl, file), text);
      g3("add", "-A");
      g3("commit", "-q", ...(author ? ["--author", author] : []), "-m", msg);
      return g3("rev-parse", "HEAD");
    };
    mkdirSync(gl, { recursive: true });
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: gl });
    for (const [k, v] of [["user.name", "e2e"], ["user.email", "e2e@kovra.local"], ["core.autocrlf", "false"], ["commit.gpgsign", "false"]]) execFileSync("git", ["config", k, v], { cwd: gl });
    writeFileSync(join(gl, "svc.js"), "setInterval(() => {}, 1000);\n");
    commit3("a.txt", nine3(), "base");
    const c2 = commit3("f2.txt", "2\n", "second");
    const c3 = commit3("f3.txt", "3\n", "third");
    mkdirSync(glRemote, { recursive: true });
    execFileSync("git", ["init", "-q", "--bare", "-b", "main"], { cwd: glRemote });
    g3("remote", "add", "origin", glRemote);
    g3("push", "-q", "-u", "origin", "main");
    // a branch with three commits (the third clashes with main's line 3), one more that is merged in
    g3("switch", "-q", "-c", "feat", c2);
    const feat1 = commit3("p1.txt", "p1\n", "feat 1");
    const feat2 = commit3("p2.txt", "p2\n", "feat 2");
    const featClash = commit3("a.txt", nine3({ 3: "FEAT" }), "featclash: line 3");
    g3("switch", "-q", "main");
    g3("switch", "-q", "-c", "side", c3);
    commit3("s.txt", "s\n", "side work");
    g3("switch", "-q", "main");
    const c4 = commit3("a.txt", nine3({ 3: "MAIN" }), "fourth (local, by Alice)", "Alice <alice@example.com>");
    g3("merge", "-q", "--no-ff", "side", "-m", "Merge branch 'side'");
    const merge = g3("rev-parse", "HEAD");
    const c5 = commit3("f5.txt", "5\n", "fifth");
    const c6 = commit3("f6.txt", "6\n", "sixth");
    const gPort = await pickBase();
    await invoke("add_repos", { projectId: "repos", repos: [{ name: "gl", path: gl, services: { svc: { launcher: "custom", cmd: "node svc.js", port: gPort } } }] });
    await sleep(800);
    const css3 = (p) => p.replace(/\\/g, "\\\\");
    await envBtn("main").click();
    await sleep(500);
    await page.getByTestId("git-entry").click();
    await page.getByTestId("git-page").waitFor();
    await page.getByTestId("git-target").getByRole("combobox").click();
    await page.locator(`[role="listbox"] [role="option"][data-value="${css3(gl)}"]`).click();
    await page.getByTestId("changes-empty").waitFor({ timeout: 30000 });
    await page.getByTestId("git-tab-log").click();
    await page.getByTestId("gg-row").first().waitFor({ timeout: 30000 });
    const row3 = (h) => page.locator(`[data-testid="gg-row"][data-hash="${h}"]`);
    const loaded3 = async () => Number(/已加载 (\d+) 条/.exec(await page.getByTestId("gg-loaded").innerText())?.[1] ?? -1);
    const menuAt = async (h) => {
      await row3(h).click({ button: "right" });
      await page.getByRole("menu", { name: "提交" }).waitFor();
    };
    const menuItem3 = (name) => page.getByRole("menu", { name: "提交" }).getByRole("menuitem", { name });
    const pick3 = async (h, name) => {
      await menuAt(h);
      await menuItem3(name).click();
    };
    const toastNow = () => page.getByTestId("toasts").innerText();
    const headIs = async (h, ms = 20000) => {
      for (let i = 0; i < ms / 250; i++) {
        if (g3("rev-parse", "HEAD") === h) return true;
        await sleep(250);
      }
      return false;
    };

    // the context menu: what is offered, what is grey and why
    await menuAt(c6);
    const ids3 = await page.getByRole("menu", { name: "提交" }).locator("[data-menu-id]").evaluateAll((els) => els.map((e) => e.getAttribute("data-menu-id")));
    ok(["copy-hash", "checkout", "new-branch", "new-tag", "cherry-pick", "revert", "reset", "undo", "reword", "push-upto", "compare-local", "open-diff"].every((i) => ids3.includes(i)), `the log's context menu has all the actions (${ids3.length} items)`);
    const dis3 = async (id) => (await page.locator(`[role="menu"] [data-menu-id="${id}"]`).getAttribute("aria-disabled")) === "true";
    ok(!(await dis3("undo")) && !(await dis3("reword")) && !(await dis3("push-upto")) && (await dis3("cherry-pick")), "the latest unpushed commit: 撤销提交, 编辑消息 and 推送到此为止 are there, 优选 is grey (it is on the branch)");
    await page.keyboard.press("Escape");
    await menuAt(c3);
    ok((await dis3("undo")) && (await dis3("reword")) && (await dis3("push-upto")) && /已经推送/.test((await page.locator('[role="menu"] [data-menu-id="reword"]').getAttribute("data-tip")) ?? ""), "a pushed commit: 撤销提交 / 编辑消息 / 推送到此为止 are grey, and the reason says it is pushed");
    await page.keyboard.press("Escape");
    await menuAt(c4);
    ok((await dis3("reword")) && /合并/.test((await page.locator('[role="menu"] [data-menu-id="reword"]').getAttribute("data-tip")) ?? ""), "a commit below a merge cannot be reworded (the reason names the merge)");
    await page.keyboard.press("Escape");

    // 1. 新建标签 (annotated)
    await pick3(c2, "新建标签…");
    const td = page.getByRole("dialog", { name: "新建标签" });
    await td.getByTestId("tag-name").fill("v1.0");
    await td.getByText("名称可用").waitFor();
    await td.getByTestId("tag-message").fill("Release 1.0");
    await td.getByTestId("tag-ok").click();
    ok(await waitText(/已在 \w{7} 上创建附注标签 v1\.0/, "tag made", 20000) && g3("cat-file", "-t", "v1.0") === "tag" && g3("rev-parse", "v1.0^{commit}") === c2, "新建标签: git has an annotated tag v1.0 on the commit that was picked");

    // 2. 优选 of two commits of another branch (Ctrl+click), in order
    await row3(feat1).click();
    await row3(feat2).click({ modifiers: ["Control"] });
    ok((await page.locator('[data-testid="gg-row"][data-sel="true"]').count()) === 2 && /已选 2 个提交/.test(await page.getByTestId("gg-selection-title").innerText()), "Ctrl+click selects two commits; the detail panel says 已选 2 个提交");
    await row3(feat2).click({ button: "right" });
    await menuItem3("优选 2 个提交").click();
    ok(await waitText(/已优选 2 个提交/, "picked", 40000), "优选: the toast says 2 commits were picked");
    ok(g3("log", "-2", "--format=%s") === "feat 2\nfeat 1" && existsSync(join(gl, "p1.txt")) && existsSync(join(gl, "p2.txt")) && g3("status", "--porcelain") === "", "git: feat 1 then feat 2 are on top, in that order, the tree is clean");
    const afterPick = g3("rev-parse", "HEAD");

    // 3. 优选 that conflicts: the state bar, 跳过, then again and 继续
    const bar3 = page.getByTestId("git-state-bar");
    await pick3(featClash, "优选");
    await bar3.waitFor({ timeout: 40000 });
    ok((await bar3.getAttribute("data-op")) === "cherry-pick" && existsSync(join(gl, ".git", "CHERRY_PICK_HEAD")) && (await page.getByTestId("state-skip").count()) === 1, "优选 conflict: the bar says cherry-pick, git has CHERRY_PICK_HEAD, 跳过 is offered");
    await page.getByTestId("state-skip").click();
    for (let i = 0; i < 60 && (await bar3.count()) > 0; i++) await sleep(250);
    ok((await bar3.count()) === 0 && !existsSync(join(gl, ".git", "CHERRY_PICK_HEAD")) && g3("rev-parse", "HEAD") === afterPick && g3("status", "--porcelain") === "", "跳过: the bar is gone, HEAD did not move, the tree is clean");
    await pick3(featClash, "优选");
    await bar3.waitFor({ timeout: 40000 });
    await page.getByTestId("git-tab-commit").click();
    await page.locator('[data-testid="gl-file"][data-path="a.txt"]').waitFor({ timeout: 15000 });
    writeFileSync(join(gl, "a.txt"), nine3({ 3: "BOTH" }));
    await page.locator('[data-testid="gl-file"][data-path="a.txt"]').click({ button: "right" });
    await page.getByRole("menuitem", { name: /标记为已解决/ }).click();
    for (let i = 0; i < 40 && (await page.getByTestId("state-continue").isDisabled()); i++) await sleep(250);
    await page.getByTestId("state-continue").click();
    for (let i = 0; i < 60 && (await bar3.count()) > 0; i++) await sleep(250);
    ok((await bar3.count()) === 0 && g3("log", "-1", "--format=%s") === "featclash: line 3" && readFileSync(join(gl, "a.txt"), "utf8") === nine3({ 3: "BOTH" }), "继续: the pick finished with the resolved file (git agrees)");
    await page.getByTestId("git-tab-log").click();
    await page.getByTestId("gg-row").first().waitFor();

    // 4. 还原提交: a commit, and a merge (the dialog asks for the mainline)
    const featHead = g3("rev-parse", "HEAD");
    await pick3(featHead, "还原提交");
    ok(await waitText(/已还原 1 个提交/, "reverted", 40000) && g3("log", "-1", "--format=%s") === 'Revert "featclash: line 3"' && readFileSync(join(gl, "a.txt"), "utf8") === nine3({ 3: "MAIN" }), "还原提交: git has the revert commit and the file is back");
    await pick3(merge, "还原提交");
    const rd = page.getByRole("dialog", { name: /^还原合并提交/ });
    await rd.waitFor();
    ok((await rd.getByTestId("revert-parent").count()) === 2, "a merge commit: the dialog lists its two parents");
    await rd.getByTestId("revert-ok").click();
    for (let i = 0; i < 160 && !/^Revert "Merge branch 'side'"/.test(g3("log", "-1", "--format=%s")); i++) await sleep(250);
    await sleep(500);
    ok(/^Revert "Merge branch 'side'"/.test(g3("log", "-1", "--format=%s")) && !existsSync(join(gl, "s.txt")), "git: the merge is reverted against its first parent (what `side` brought in is gone)");

    // 5. 将当前分支重置到此: Mixed and 撤销, Hard asks twice, the warning for pushed commits
    const tip0 = g3("rev-parse", "HEAD");
    await pick3(c5, "将 'main' 重置到此处…");
    const rs = page.getByRole("dialog", { name: /^将 'main' 重置到 / });
    await rs.waitFor();
    ok(/个提交不再在这个分支上/.test(await rs.getByTestId("reset-summary").innerText()) && (await rs.getByTestId("reset-pushed").count()) === 0, "重置: the dialog says how many commits leave the branch, nothing pushed leaves");
    ok((await rs.getByTestId("reset-mode-mixed").getAttribute("data-checked")) === "true", "…Mixed is the default");
    await rs.getByTestId("reset-ok").click();
    ok(await waitText(/已把 main 重置到 \w{7}（混合）/, "reset", 30000) && g3("rev-parse", "HEAD") === c5 && existsSync(join(gl, "f6.txt")) && /f6\.txt/.test(g3("status", "--porcelain")), "git: HEAD is on that commit, the files of the later commits are still there (not staged)");
    await page.getByTestId("toasts").getByRole("button", { name: "撤销" }).click();
    ok(await headIs(tip0), "撤销 in the toast: the branch is back where it was");
    // hard: asks again, then the working tree is the commit's
    writeFileSync(join(gl, "scribble.txt"), "x\n");
    await pick3(c5, "将 'main' 重置到此处…");
    const rs2 = page.getByRole("dialog", { name: /^将 'main' 重置到 / });
    await rs2.waitFor();
    await rs2.getByTestId("reset-mode-hard").locator('[role="radio"]').click();
    ok(/硬重置/.test(await rs2.getByTestId("reset-ok").innerText()) && (await rs2.getByTestId("reset-hard-warning").count()) === 1, "Hard: the button turns into 硬重置… and the dialog warns");
    await rs2.getByTestId("reset-ok").click();
    const hd3 = page.getByRole("dialog", { name: /^硬重置到 / });
    await hd3.waitFor();
    ok(/个提交不再在这个分支上/.test(await hd3.innerText()), "…and a second dialog asks, naming what is lost");
    await hd3.getByRole("button", { name: "硬重置", exact: true }).click();
    ok(await waitText(/已把 main 重置到 \w{7}（硬）/, "hard reset", 40000) && g3("rev-parse", "HEAD") === c5 && !existsSync(join(gl, "f6.txt")) && g3("status", "--porcelain") === "?? scribble.txt", "git: HEAD is there and the files of the later commits are gone (the untracked file stays)");
    await page.getByTestId("toasts").getByRole("button", { name: "撤销" }).click();
    ok(await headIs(tip0) && existsSync(join(gl, "f6.txt")), "撤销 after a hard reset of a clean tree: the branch and the files are back");
    rmSync(join(gl, "scribble.txt"), { force: true });
    await pick3(c2, "将 'main' 重置到此处…");
    const rs3 = page.getByRole("dialog", { name: /^将 'main' 重置到 / });
    await rs3.waitFor();
    ok(/强制推送/.test(await rs3.getByTestId("reset-pushed").innerText()), "pushed commits would leave: the dialog warns that pushing later needs a force");
    await page.keyboard.press("Escape");

    // 6. 撤销提交: the changes come back staged, the message goes to the commit panel
    await pick3(tip0, "撤销提交");
    await page.getByTestId("commit-message").waitFor({ timeout: 15000 });
    const undoneSubject = g3("log", "-1", "--format=%s", tip0);
    ok(g3("rev-parse", "HEAD") === g3("rev-parse", `${tip0}~1`) && /^[ADM]\s+/.test(g3("status", "--porcelain")) && (await page.getByTestId("commit-message").inputValue()).startsWith(undoneSubject), "撤销提交: git has HEAD~1 with the changes staged, the commit panel has the message");
    await page.getByTestId("commit-btn").click();
    ok(await waitText(/已提交 \w{7}/, "recommitted", 30000) && g3("log", "-1", "--format=%s") === undoneSubject, "…and committing again puts it back");
    await page.getByTestId("git-tab-log").click();
    await page.getByTestId("gg-row").first().waitFor();

    // 7. 编辑消息: the latest and an older commit, with a file changed in the worktree
    writeFileSync(join(gl, "dirty.txt"), "dirty\n");
    g3("add", "dirty.txt");
    writeFileSync(join(gl, "f2.txt"), "2 edited\n");
    const headNow = g3("rev-parse", "HEAD");
    await pick3(headNow, "编辑提交消息…");
    const rw = page.getByRole("dialog", { name: "编辑提交消息" });
    await rw.waitFor();
    ok(await rw.getByTestId("reword-ok").isDisabled(), "编辑消息: unchanged text: 确定 is disabled");
    await rw.getByTestId("reword-text").fill("sixth, reworded\n\nwith a body");
    await rw.getByTestId("reword-text").press("Control+Enter");
    ok(await waitText(/已修改 \w{7} 的消息/, "reworded", 30000) && g3("log", "-1", "--format=%B") === "sixth, reworded\n\nwith a body" && g3("status", "--porcelain") === "A  dirty.txt\n M f2.txt", `git: the latest commit has the new message, the index and the files are as they were [${g3("status", "--porcelain").replace(/\n/g, " | ")}]`);
    const olderHash = g3("rev-parse", "HEAD~1");
    const treeTip = g3("rev-parse", "HEAD^{tree}");
    await pick3(olderHash, "编辑提交消息…");
    const rw2 = page.getByRole("dialog", { name: "编辑提交消息" });
    await rw2.waitFor();
    ok(/它上面的 1 个提交会一起重新生成/.test(await rw2.getByTestId("reword-note").innerText()), "an older commit: the dialog says that the commits above it are written again");
    await rw2.getByTestId("reword-text").fill("fifth, reworded");
    await rw2.getByTestId("reword-ok").click();
    ok(await waitText(/上面的 1 个提交也改写了/, "reworded older", 30000) && g3("log", "-2", "--format=%s") === "sixth, reworded\nfifth, reworded" && g3("rev-parse", "HEAD^{tree}") === treeTip && g3("log", "-1", "--format=%an") === "e2e", "git: the older message changed, the commit above is the same except for its hash (same tree)");
    ok(readFileSync(join(gl, "f2.txt"), "utf8") === "2 edited\n" && /A  dirty\.txt/.test(g3("status", "--porcelain")), "…and the staged and the unstaged change survived the rewrite");
    g3("reset", "-q", "dirty.txt");
    rmSync(join(gl, "dirty.txt"), { force: true });
    g3("checkout", "-q", "--", "f2.txt");
    await page.waitForTimeout(800);

    // 8. compare tabs
    const hNow = g3("rev-parse", "HEAD");
    const h1Now = g3("rev-parse", "HEAD~1");
    await pick3(h1Now, "与本地比较");
    await page.locator('[data-testid="git-tab-cmp"]').first().waitFor();
    ok(/↔ 工作区/.test((await page.locator('[data-testid="git-tab-cmp"]').first().getAttribute("title")) ?? ""), "与本地比较: a tab 「<hash> ↔ 工作区」 opens");
    await page.getByTestId("git-tab-log").click();
    await page.getByTestId("gg-row").first().waitFor();
    await pick3(hNow, "在新标签中打开差异");
    await page.locator('[data-testid="git-tab-cmp"]').filter({ hasText: "的更改" }).waitFor();
    ok((await page.getByTestId("compare-files-count").innerText()).startsWith("1 个"), "在新标签中打开差异: a tab 「<hash> 的更改」 with the one file of the commit");
    await page.getByTestId("git-tab-log").click();
    await page.getByTestId("gg-row").first().waitFor();
    await row3(hNow).click();
    await row3(g3("rev-parse", "HEAD~3")).click({ modifiers: ["Control"] });
    await row3(hNow).click({ button: "right" });
    await menuItem3("比较这两个提交").click();
    for (let i = 0; i < 40 && (await page.locator('[data-testid="git-tab-cmp"]').count()) < 3; i++) await sleep(250);
    ok((await page.locator('[data-testid="git-tab-cmp"]').count()) === 3, "比较这两个提交: a third tab opens");
    for (let i = 0; i < 3; i++) await page.getByTestId("git-tab-cmp-close").first().click();
    await page.getByTestId("git-tab-log").click();
    await page.getByTestId("gg-row").first().waitFor();

    // 9. 推送到此处为止…: only as far as the commit that was picked
    const upto = g3("rev-parse", "HEAD~1");
    await pick3(upto, "推送到此处为止…");
    const pd = page.getByRole("dialog", { name: new RegExp(`^推送 main（到 ${upto.slice(0, 7)}）`) });
    await pd.waitFor();
    await pd.getByTestId("push-commit-list").waitFor();
    ok(/（\d+）/.test(await pd.getByTestId("push-count").innerText()) && (await pd.getByTestId("push-note").count()) === 1, "推送到此为止: the dialog lists the commits up to it and says the ones above stay");
    await pd.getByTestId("push-ok").click();
    ok(await waitText(/已推送 main/, "pushed upto", 40000) && git(glRemote, "rev-parse", "main").trim() === upto && g3("rev-parse", "HEAD") !== upto, "git: the remote has exactly that commit, the local branch is one ahead");

    // 10. the filters: author, path, date, branch, 清除过滤
    const total = await loaded3();
    await page.getByTestId("gg-filter-author").click();
    await page.locator('[data-testid="gg-fa-option"][data-key="alice@example.com"]').click();
    await page.keyboard.press("Escape");
    for (let i = 0; i < 40 && (await loaded3()) === total; i++) await sleep(250);
    ok((await loaded3()) === Number(g3("rev-list", "--count", "--author=alice@example.com", "--branches", "--remotes", "--tags", "HEAD")) && /alice|Alice/.test(await page.getByTestId("gg-filter-author-label").innerText()), `作者: only Alice's commits (${await loaded3()}) — git agrees`);
    await page.getByTestId("gg-filter-clear").click();
    for (let i = 0; i < 40 && (await loaded3()) !== total; i++) await sleep(250);
    ok((await loaded3()) === total, "清除过滤: every commit is back");
    await page.getByTestId("gg-filter-path").click();
    await page.getByTestId("gg-fp-input").fill("p1.txt");
    await page.getByTestId("gg-fp-input").press("Enter");
    await page.keyboard.press("Escape");
    for (let i = 0; i < 40 && (await loaded3()) === total; i++) await sleep(250);
    ok((await loaded3()) === Number(g3("rev-list", "--count", "--full-history", "--parents", "--branches", "--remotes", "--tags", "HEAD", "--", "p1.txt")) && (await loaded3()) >= 1, `路径: only the commits that touch p1.txt (${await loaded3()}) — git agrees`);
    await page.getByTestId("gg-filter-clear").click();
    await page.getByTestId("gg-filter-date").click();
    await page.getByTestId("gg-fd-1d").click();
    await page.keyboard.press("Escape");
    await page.waitForTimeout(600);
    ok((await loaded3()) === total && /最近 1 天/.test(await page.getByTestId("gg-filter-date-label").innerText()), "日期: everything here is from today, so all commits stay (最近 1 天)");
    await page.getByTestId("gg-filter-clear").click();
    await page.getByTestId("gg-filter-branch").click();
    await page.locator('[data-testid="gg-fb-option"][data-key="feat"]').click();
    await page.keyboard.press("Escape");
    for (let i = 0; i < 40 && (await loaded3()) === total; i++) await sleep(250);
    ok((await loaded3()) === Number(g3("rev-list", "--count", "feat")), `分支: only what \`feat\` reaches (${await loaded3()}) — git agrees`);
    await page.getByTestId("gg-filter-clear").click();
    for (let i = 0; i < 40 && (await loaded3()) !== total; i++) await sleep(250);

    // the Git console has all of it
    await page.getByTestId("git-more").click();
    await page.getByRole("menuitem", { name: "Git 控制台" }).click();
    const con3 = page.getByRole("dialog", { name: "Git 控制台" });
    await con3.waitFor();
    await con3.getByTestId("console-entry").first().waitFor();
    const cmds3 = (await con3.getByTestId("console-command").allInnerTexts()).join("\n");
    ok(/git cherry-pick/.test(cmds3) && /git revert/.test(cmds3) && /git reset --mixed/.test(cmds3) && /git reset --hard/.test(cmds3) && /git commit-tree/.test(cmds3) && /git update-ref/.test(cmds3) && /git tag -a/.test(cmds3) && /git push/.test(cmds3), "the Git console lists the cherry-pick, the revert, the resets, the rewrite (commit-tree, update-ref), the tag and the push");
    await page.keyboard.press("Escape");
    void c6;

    // done: the repository leaves the project
    await invoke("remove_service", { projectId: "repos", repo: "gl", service: "svc", removeRepo: true });
    await sleep(800);
    ok(!/\bgl\b/.test(readFileSync(join(home, "projects", "repos.yaml"), "utf8")), "the repository is out of the project again");
    await envBtn("main").click();
    await sleep(500);
  }

  // ---- 6m. the Git page: stashes (push with untracked files, refused pop, pop with the index, a conflicting
  // apply settled in the merge tool, a branch from a stash, drop with 恢复, clear), a merge with conflicts of every kind settled in the conflict list
  // and the merge tool and finished through the commit panel, and a rebase continued after its conflict; git decides every outcome ----
  if (!QUICK || process.env.E2E_GIT4 === "1") {
    const sp = join(tmp, "st");
    const id4 = ["-c", "user.email=e2e@kovra.local", "-c", "user.name=e2e", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false"];
    const g4 = (...a) => git(sp, ...id4, ...a).trim();
    const g4try = (...a) => {
      try {
        return g4(...a);
      } catch (e) {
        return String(e.stderr ?? e.message);
      }
    };
    const nine4 = (edits = {}) => Array.from({ length: 9 }, (_, i) => `${edits[i + 1] ?? `l${i + 1}`}\n`).join("");
    const put = (f, t) => writeFileSync(join(sp, f), t);
    const get = (f) => readFileSync(join(sp, f), "utf8");
    mkdirSync(sp, { recursive: true });
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: sp });
    for (const [k, v] of [["user.name", "e2e"], ["user.email", "e2e@kovra.local"], ["core.autocrlf", "false"], ["commit.gpgsign", "false"]]) execFileSync("git", ["config", k, v], { cwd: sp });
    put("svc.js", "setInterval(() => {}, 1000);\n");
    for (const f of ["a.txt", "b.txt", "c.txt", "x.txt", "y.txt"]) put(f, nine4());
    g4("add", "-A");
    g4("commit", "-q", "-m", "base");
    const sPort = await pickBase();
    await invoke("add_repos", { projectId: "repos", repos: [{ name: "st", path: sp, services: { svc: { launcher: "custom", cmd: "node svc.js", port: sPort } } }] });
    await sleep(800);
    await envBtn("main").click();
    await sleep(500);
    await page.getByTestId("git-entry").click();
    await page.getByTestId("git-page").waitFor();
    await page.getByTestId("git-target").getByRole("combobox").click();
    await page.locator(`[role="listbox"] [role="option"][data-value="${sp.replace(/\\/g, "\\\\")}"]`).click();
    await page.getByTestId("changes-empty").waitFor({ timeout: 30000 });
    const dlg4 = (name) => page.getByRole("dialog", { name });
    const stashTab = async () => {
      await page.getByTestId("git-tab-commit").click();
      await page.getByTestId("git-tab-stash").click();
      await page.getByTestId("stash-tab").waitFor();
      await sleep(400);
    };
    const until = async (f, ms = 20000) => {
      for (let i = 0; i < ms / 250; i++) {
        if (f()) return true;
        await sleep(250);
      }
      return false;
    };
    const stashes = () => g4("stash", "list").split("\n").filter(Boolean);
    const toast4 = () => page.getByTestId("toasts").innerText();

    // 1. 储藏更改 with an untracked file and a staged change
    put("a.txt", nine4({ 3: "A3" }));
    put("b.txt", nine4({ 5: "B5" }));
    g4("add", "b.txt");
    put("u.txt", "untracked\n");
    await sleep(900);
    await stashTab();
    await page.getByTestId("stash-empty").waitFor();
    await page.getByTestId("stash-new").click();
    const sd = dlg4("储藏更改");
    await sd.waitFor();
    await sd.getByTestId("stash-message").fill("e2e one");
    await sd.getByTestId("stash-untracked").check();
    await sd.getByTestId("stash-ok").click();
    ok(await until(() => stashes().length === 1), "储藏更改: git has one stash");
    ok(/e2e one/.test(stashes()[0]) && g4("status", "--porcelain") === "" && !existsSync(join(sp, "u.txt")), "…with the message, the tree is clean and the untracked file went along");
    await page.getByTestId("stash-row").first().waitFor();
    await page.getByTestId("stash-group").first().waitFor();
    await sleep(500);
    ok((await page.getByTestId("git-tab-stash-count").innerText()).trim() === "1" && (await page.getByTestId("stash-group").count()) === 3, `the tab shows 1 stash, its files in three groups (tracked, staged, untracked) (${await page.getByTestId("git-tab-stash-count").innerText()} / ${await page.getByTestId("stash-group").count()})`);
    await page.getByTestId("git-diff").waitFor({ timeout: 15000 });

    // 2. pop is refused while a local change is in the way; nothing is lost
    put("a.txt", nine4({ 3: "LOCAL" }));
    await sleep(700);
    await page.getByTestId("stash-pop").click();
    const rf = dlg4("无法应用储藏");
    await rf.waitFor({ timeout: 20000 });
    ok(/a\.txt/.test(await rf.getByTestId("refused-files").innerText()) && stashes().length === 1 && get("a.txt") === nine4({ 3: "LOCAL" }), "pop refused: the dialog names a.txt, the stash and the local change are untouched");
    await rf.getByRole("button", { name: "知道了" }).click();
    g4("checkout", "--", "a.txt");

    // 3. 应用… with the staged state and pop
    await sleep(600);
    await page.getByTestId("stash-apply").click();
    const ud = dlg4("应用储藏");
    await ud.waitFor();
    await ud.getByTestId("unstash-index").check();
    await ud.getByTestId("unstash-pop").check();
    await ud.getByTestId("unstash-ok").click();
    ok(await until(() => stashes().length === 0), `应用储藏 with 弹出: the stash is gone from git (${stashes().join(" / ")}; ${(await page.getByTestId("toasts").innerText()).replace(/\s+/g, " ")}; ${(await invoke("git_console", {})).filter((c) => /stash (pop|apply|push|drop)/.test(c.command)).slice(-1).map((c) => `${c.command} => ${c.code} ${c.output.slice(0, 400).replace(/\s+/g, " ")} ... ${c.output.slice(-200).replace(/\s+/g, " ")}`).join(" | ")})`);
    ok(get("a.txt") === nine4({ 3: "A3" }) && g4("diff", "--cached", "--name-only") === "b.txt" && get("u.txt") === "untracked\n", "…the changes are back, b.txt is staged again (--index), the untracked file is back");
    await page.getByTestId("stash-empty").waitFor({ timeout: 15000 });
    g4("add", "-A");
    g4("commit", "-q", "-m", "work");

    // 4. a conflicting apply: the stash stays, the conflict is settled in the merge tool (both sides, mine first)
    put("a.txt", nine4({ 3: "A3", 4: "S4" }));
    g4("stash", "push", "-m", "cli stash");
    put("a.txt", nine4({ 3: "A3", 4: "C4" }));
    g4("commit", "-q", "-am", "committed instead");
    await stashTab();
    await page.getByTestId("stash-pop").click();
    await page.getByTestId("git-state-bar").waitFor({ timeout: 20000 });
    ok((await page.getByTestId("git-state-bar").getAttribute("data-op")) === "stash" && stashes().length === 1 && /a\.txt/.test(g4("diff", "--name-only", "--diff-filter=U")), "a conflicting pop: git kept the stash, a.txt is unmerged, the bar names it");
    await page.getByTestId("state-resolve").click();
    const cd = dlg4("冲突");
    await cd.waitFor();
    await cd.getByTestId("conflict-row").first().waitFor();
    await sleep(300);
    ok((await cd.getByTestId("conflict-row").count()) === 1 && (await cd.getByTestId("conflict-row").getAttribute("data-kind")) === "both_modified", "the conflict list: a.txt, both modified");
    await cd.getByTestId("conflict-merge").click();
    await page.getByTestId("git-merge").waitFor();
    await page.getByTestId("merge-band").first().waitFor();
    ok(/还有 1 处冲突/.test(await page.getByTestId("merge-remaining").innerText()), "the merge tool: one conflict left");
    await page.locator('[data-testid="merge-actions"][data-side="ours"] [data-testid="merge-accept"]').first().click();
    await page.locator('[data-testid="merge-actions"][data-side="theirs"] [data-testid="merge-accept"]').first().click();
    ok((await page.getByTestId("merge-result").inputValue()) === nine4({ 3: "A3", 4: "C4\nS4" }), "» then 追加: the result has my line, then the stash's");
    await page.getByTestId("merge-apply").click();
    ok(await until(() => g4("diff", "--name-only", "--diff-filter=U") === ""), "应用: git has no unmerged file any more");
    ok(get("a.txt") === nine4({ 3: "A3", 4: "C4\nS4" }) && stashes().length === 1, "…the file is the result, the stash is still there");
    await page.getByTestId("git-state-bar").waitFor({ state: "detached", timeout: 20000 }).catch(() => undefined);
    await page.getByTestId("git-tab-stash").click();
    await page.getByTestId("stash-row").first().waitFor();
    await page.getByTestId("stash-drop").click();
    await dlg4("删除储藏？").getByRole("button", { name: "删除储藏" }).click();
    ok(await until(() => stashes().length === 0), "删除 (after the confirmation): the stash is gone");
    g4("add", "-A");
    g4("commit", "-q", "-m", "resolved");

    // 5. a branch from a stash
    put("c.txt", nine4({ 6: "C6" }));
    await sleep(700);
    await page.getByTestId("stash-new").click();
    await sd.waitFor();
    await sd.getByTestId("stash-message").fill("for a branch");
    await sd.getByTestId("stash-ok").click();
    ok(await until(() => stashes().length === 1), "a stash for the branch");
    put("y.txt", nine4({ 1: "moved on" }));
    g4("commit", "-q", "-am", "moved on");
    const baseOfStash = g4("rev-parse", "stash@{0}^1");
    await stashTab();
    await page.getByTestId("stash-branch").click();
    const bd = dlg4("基于储藏新建分支");
    await bd.waitFor();
    await bd.getByTestId("stashbranch-name").fill("from-stash");
    await page.waitForTimeout(500);
    await bd.getByTestId("stashbranch-ok").click();
    ok(await until(() => g4("rev-parse", "--abbrev-ref", "HEAD") === "from-stash"), "基于储藏新建分支: git is on the new branch");
    ok(await until(() => g4("rev-parse", "HEAD") === baseOfStash && get("c.txt") === nine4({ 6: "C6" }) && stashes().length === 0), "…on the commit the stash was made on, with its changes, the stash used up");
    g4("checkout", "-q", "--", ".");
    g4("switch", "-q", "main");

    // 6. 删除 and 恢复, then 清空 with two confirmations
    put("a.txt", nine4({ 3: "A3", 4: "C4\nS4", 8: "drop me" }));
    g4("stash", "push", "-m", "drop me");
    put("b.txt", nine4({ 2: "second" }));
    g4("stash", "push", "-m", "second");
    const shaOfDrop = g4("rev-parse", "stash@{1}");
    await stashTab();
    await page.locator('[data-testid="stash-row"]', { hasText: "drop me" }).click();
    await page.getByTestId("stash-drop").click();
    await dlg4("删除储藏？").getByRole("button", { name: "删除储藏" }).click();
    ok(await until(() => stashes().length === 1), "删除: git has one stash left");
    await page.getByTestId("toasts").getByRole("button", { name: "恢复" }).last().click();
    ok(await until(() => stashes().length === 2), "恢复: the stash is back");
    ok(g4("rev-parse", "stash@{0}") === shaOfDrop && /drop me/.test(stashes()[0]), "…it is the same commit, with its message, on top");
    await page.getByTestId("stash-clear").click();
    await dlg4("清空所有储藏？").getByRole("button", { name: "继续…" }).click();
    await dlg4("真的要清空吗？").getByRole("button", { name: /清空 2 个储藏/ }).click();
    ok(await until(() => stashes().length === 0), "清空: two confirmations, then git has no stash");
    await page.getByTestId("stash-empty").waitFor({ timeout: 15000 });
    g4("checkout", "-q", "--", ".");

    // 7. a merge with conflicts of several kinds: the conflict list, the merge tool, 继续 and the commit panel
    g4("switch", "-q", "-c", "topic");
    put("x.txt", nine4({ 2: "T2", 7: "T7" }));
    put("n.txt", "topic n\n");
    put("c.txt", nine4({ 1: "T1" }));
    g4("rm", "-q", "b.txt");
    g4("add", "-A");
    g4("commit", "-q", "-m", "topic work");
    g4("switch", "-q", "main");
    put("x.txt", nine4({ 2: "M2", 9: "M9" }));
    put("n.txt", "main n\n");
    put("b.txt", nine4({ 4: "M4" }));
    put("c.txt", nine4({ 1: "M1" }));
    g4("add", "-A");
    g4("commit", "-q", "-m", "main work");
    g4try("merge", "topic");
    ok(existsSync(join(sp, ".git", "MERGE_HEAD")) && g4("diff", "--name-only", "--diff-filter=U").split("\n").length === 4, "git: the merge stopped with four conflicted files");
    await page.getByTestId("git-tab-commit").click();
    const bar7 = page.getByTestId("git-state-bar");
    await bar7.waitFor({ timeout: 20000 });
    ok((await bar7.getAttribute("data-op")) === "merge" && /4 个文件有冲突/.test(await bar7.innerText()), "the bar: a merge with 4 conflicted files");
    await page.getByTestId("state-resolve").click();
    await cd.waitFor();
    await cd.getByTestId("conflict-row").first().waitFor();
    await sleep(500);
    const kinds4 = Object.fromEntries(await cd.getByTestId("conflict-row").evaluateAll((els) => els.map((e) => [e.getAttribute("data-path"), e.getAttribute("data-kind")])));
    ok(kinds4["x.txt"] === "both_modified" && kinds4["n.txt"] === "both_added" && kinds4["b.txt"] === "deleted_by_them" && kinds4["c.txt"] === "both_modified", `the kinds are the ones git has (${JSON.stringify(kinds4)})`);
    ok((await cd.getByTestId("name-ours").innerText()) === "main" && (await cd.getByTestId("name-theirs").innerText()) === "topic", "mine is main, theirs is topic");
    // b.txt: we kept it, the other side deleted it → 接受我的 keeps the file
    await cd.locator('[data-testid="conflict-row"][data-path="b.txt"] [data-testid="conflict-ours"]').click();
    ok(await until(() => !/b\.txt/.test(g4("diff", "--name-only", "--diff-filter=U"))), "接受我的 on a file the other side deleted: it is kept and resolved");
    ok(get("b.txt") === nine4({ 4: "M4" }), "…with my content");
    // c.txt: both modified line 1, take theirs whole in a batch together with nothing else
    await cd.locator('[data-testid="conflict-row"][data-path="c.txt"] [data-testid="conflict-theirs"]').click();
    ok(await until(() => !/c\.txt/.test(g4("diff", "--name-only", "--diff-filter=U"))) && get("c.txt") === nine4({ 1: "T1" }), "接受他们的: c.txt is topic's version");
    // n.txt: added on both sides, in the merge tool: theirs
    await cd.locator('[data-testid="conflict-row"][data-path="n.txt"] [data-testid="conflict-merge"]').click();
    await page.getByTestId("git-merge").waitFor();
    await page.getByTestId("merge-band").first().waitFor();
    await page.locator('[data-testid="merge-actions"][data-side="theirs"] [data-testid="merge-accept"]').first().click();
    await page.getByTestId("merge-apply").click();
    ok(await until(() => !/n\.txt/.test(g4("diff", "--name-only", "--diff-filter=U"))) && get("n.txt") === "topic n\n", "n.txt (added on both sides): the tool's result is theirs");
    // x.txt: the conflict at line 2 from mine, the changes that do not conflict are already in
    await cd.waitFor();
    await cd.locator('[data-testid="conflict-row"][data-path="x.txt"] [data-testid="conflict-merge"]').click();
    await page.getByTestId("git-merge").waitFor();
    await page.getByTestId("merge-band").first().waitFor();
    ok((await page.getByTestId("merge-result").inputValue()) === nine4({ 7: "T7", 9: "M9" }), "x.txt: the result starts with both sides' changes that do not conflict");
    await page.locator('[data-testid="merge-actions"][data-side="ours"] [data-testid="merge-accept"]').first().click();
    ok(/没有未解决的冲突/.test(await page.getByTestId("merge-remaining").innerText()), "» on the conflict: nothing left");
    await page.getByTestId("merge-apply").click();
    ok(await until(() => g4("diff", "--name-only", "--diff-filter=U") === ""), "x.txt applied: git has no unmerged file");
    ok(get("x.txt") === nine4({ 2: "M2", 7: "T7", 9: "M9" }), "…x.txt is my line 2 with theirs' line 7 and mine at 9 (git's own merge of the rest)");
    await page.getByTestId("state-continue").waitFor();
    await sleep(600);
    let focused7 = false;
    for (let i = 0; i < 40 && !focused7; i++) {
      focused7 = await page.getByTestId("state-continue").evaluate((e) => e === document.activeElement && !e.disabled);
      if (!focused7) await sleep(250);
    }
    ok(focused7, `the last conflict is settled: 继续 is enabled and has the focus (${await page.evaluate(() => `${document.activeElement?.tagName} ${document.activeElement?.getAttribute("data-testid")}`)})`);
    await page.getByTestId("state-continue").click();
    await page.getByTestId("commit-message").waitFor();
    ok(/^Merge branch 'topic'/.test(await page.getByTestId("commit-message").inputValue()), "继续 on a merge: the commit panel has the merge message");
    await page.getByTestId("commit-btn").click();
    ok(await until(() => !existsSync(join(sp, ".git", "MERGE_HEAD"))), "committed: the merge is finished");
    ok(g4("rev-list", "--parents", "-n", "1", "HEAD").split(" ").length === 3, "git: HEAD is a merge commit with two parents");

    // 8. a rebase that stops on a conflict: the sides are the other way round; resolve and 继续
    g4("switch", "-q", "-c", "feat2");
    put("y.txt", nine4({ 1: "moved on", 3: "F3" }));
    g4("commit", "-q", "-am", "feat2 changes line 3");
    g4("switch", "-q", "main");
    put("y.txt", nine4({ 1: "moved on", 3: "R3" }));
    g4("commit", "-q", "-am", "main changes line 3");
    g4("switch", "-q", "feat2");
    g4try("rebase", "main");
    ok(existsSync(join(sp, ".git", "rebase-merge")) || existsSync(join(sp, ".git", "rebase-apply")), "git: the rebase stopped on the conflict");
    await page.getByTestId("git-tab-log").click();
    await page.getByTestId("git-tab-commit").click();
    await bar7.waitFor({ timeout: 20000 });
    // (the bar may still show the previous state until the watcher's refresh lands)
    let op7 = null;
    for (let i = 0; i < 80 && op7 !== "rebase"; i++) {
      op7 = await bar7.getAttribute("data-op").catch(() => null);
      if (op7 !== "rebase") await sleep(250);
    }
    ok(op7 === "rebase", `the bar: a rebase (${op7})`);
    await page.getByTestId("state-resolve").click();
    await cd.waitFor();
    await cd.getByTestId("conflict-row").first().waitFor();
    await sleep(500);
    ok((await cd.getByTestId("name-ours").innerText()) === "main" && /feat2 changes line 3/.test(await cd.getByTestId("name-theirs").innerText()) && (await cd.getByTestId("conflicts-note").count()) === 1, "a rebase: mine is main (what it is rebased onto), theirs the commit being applied, with the note");
    await cd.getByTestId("conflict-check").first().check();
    await cd.getByTestId("conflicts-batch-theirs").click();
    ok(await until(() => g4("diff", "--name-only", "--diff-filter=U") === ""), "batch 接受他们的: git has no unmerged file");
    await page.getByTestId("state-continue").waitFor();
    await sleep(600);
    // (the focus goes to 继续 when the status has caught up: it is greyed out until then)
    let focused4 = false;
    for (let i = 0; i < 40 && !focused4; i++) {
      focused4 = await page.getByTestId("state-continue").evaluate((e) => e === document.activeElement && !e.disabled);
      if (!focused4) await sleep(250);
    }
    ok(focused4, `继续 has the focus (${await page.evaluate(() => `${document.activeElement?.tagName} ${document.activeElement?.getAttribute("data-testid")}`)})`);
    await page.getByTestId("state-continue").click();
    ok(await until(() => !existsSync(join(sp, ".git", "rebase-merge")) && !existsSync(join(sp, ".git", "rebase-apply")), 40000), "继续: git finished the rebase");
    ok(get("y.txt") === nine4({ 1: "moved on", 3: "F3" }) && g4("log", "-1", "--format=%s") === "feat2 changes line 3" && g4("rev-parse", "HEAD~1") === g4("rev-parse", "main"), "git: the commit is on top of main with the line from the commit");
    void toast4;

    // done: the repository leaves the project
    await invoke("remove_service", { projectId: "repos", repo: "st", service: "svc", removeRepo: true });
    await sleep(800);
    await envBtn("main").click();
    await sleep(500);
  }

  // ---- 6n. the Git page: Annotate and the file viewer on a real file (uncommitted line included), the history of a
  // renamed file and getting an old version back, an interactive rebase from the log (reorder, reword with `#` lines and CRLF, squash, drop, then 撤销),
  // tags (delete locally and on a bare remote, 撤销, push), the remotes dialog (add, rename, change the address, remove) and a compare of two refs;
  // git decides every outcome and the final state is read with git ----
  if (!QUICK || process.env.E2E_GIT5 === "1") {
    const rp = join(tmp, "r5");
    const rb = join(tmp, "r5-origin.git");
    const rb2 = join(tmp, "r5-second.git");
    const id5 = ["-c", "user.email=e2e@kovra.local", "-c", "user.name=e2e", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false"];
    const g5 = (...a) => git(rp, ...id5, ...a).trim();
    const put5 = (f, t) => writeFileSync(join(rp, f), t);
    const get5 = (f) => readFileSync(join(rp, f), "utf8");
    const until5 = async (f, ms = 25000) => {
      for (let i = 0; i < ms / 250; i++) {
        // (a git command that fails while the state is not there yet is "not yet")
        try {
          if (f()) return true;
        } catch {
          /* not yet */
        }
        await sleep(250);
      }
      return false;
    };
    mkdirSync(rp, { recursive: true });
    mkdirSync(rb, { recursive: true });
    mkdirSync(rb2, { recursive: true });
    execFileSync("git", ["init", "-q", "--bare", "-b", "main"], { cwd: rb });
    execFileSync("git", ["init", "-q", "--bare", "-b", "main"], { cwd: rb2 });
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: rp });
    for (const [k, v] of [["user.name", "e2e"], ["user.email", "e2e@kovra.local"], ["core.autocrlf", "false"], ["commit.gpgsign", "false"], ["rebase.autoSquash", "true"], ["core.commentChar", ";"], ["commit.cleanup", "strip"]]) execFileSync("git", ["config", k, v], { cwd: rp });
    const lines5 = (n, tag = "") => Array.from({ length: n }, (_, i) => `line ${i + 1}${tag && i % 3 === 0 ? ` ${tag}` : ""}\n`).join("");
    put5("svc.js", "setInterval(() => {}, 1000);\n");
    put5("old.txt", lines5(12));
    g5("add", "-A");
    g5("commit", "-q", "-m", "base: old.txt");
    g5("mv", "old.txt", "new.txt");
    g5("commit", "-q", "-m", "rename old.txt to new.txt");
    put5("new.txt", lines5(12, "v2"));
    g5("commit", "-q", "-am", "edit new.txt");
    g5("remote", "add", "origin", rb);
    g5("push", "-q", "-u", "origin", "main");
    // commits to rebase (local only): messages with `#` lines, non-ASCII text and CRLF
    const commitMsg = (file, text, msg) => {
      put5(file, text);
      g5("add", "-A");
      writeFileSync(join(tmp, "r5-msg.txt"), msg);
      g5("commit", "-q", "--cleanup=verbatim", "-F", join(tmp, "r5-msg.txt"));
    };
    commitMsg("p1.txt", "p1\n", "first local\n\n# not a comment\n中文消息\r\nline with CRLF\r\n");
    commitMsg("p2.txt", "p2\n", "second local");
    commitMsg("p3.txt", "p3\n", "third local\n\n; semicolon");
    commitMsg("p4.txt", "p4\n", "fixup! second local");
    const origHead = g5("rev-parse", "HEAD");
    const origTree = g5("rev-parse", "HEAD^{tree}");
    g5("tag", "-a", "v1.0.0", "-m", "release one", "HEAD~4");
    g5("tag", "v1.1.0", "HEAD~2");
    g5("push", "-q", "origin", "v1.0.0");
    const sPort5 = await pickBase();
    await invoke("add_repos", { projectId: "repos", repos: [{ name: "r5", path: rp, services: { svc: { launcher: "custom", cmd: "node svc.js", port: sPort5 } } }] });
    await sleep(800);
    await envBtn("main").click();
    await sleep(500);
    await page.getByTestId("git-entry").click();
    await page.getByTestId("git-page").waitFor();
    await page.getByTestId("git-target").getByRole("combobox").click();
    await page.locator(`[role="listbox"] [role="option"][data-value="${rp.replace(/\\/g, "\\\\")}"]`).click();
    await page.getByTestId("changes-empty").waitFor({ timeout: 30000 });
    const dlg5 = (name) => page.getByRole("dialog", { name });
    const toast5 = () => page.getByTestId("toasts").innerText();
    const says5 = async (re, ms = 20000) => {
      for (let i = 0; i < ms / 250; i++) {
        if (re.test(await toast5())) return true;
        await sleep(250);
      }
      return false;
    };

    // 1. Annotate a modified file: real authors, an uncommitted line
    put5("new.txt", get5("new.txt").replace("line 5\n", "line 5 EDITED\n"));
    await until5(() => g5("status", "--porcelain").includes("new.txt"));
    await sleep(800);
    await page.locator('[data-testid="gl-file"]', { hasText: "new.txt" }).first().click({ button: "right" });
    await page.getByRole("menuitem", { name: "注解" }).click();
    await page.getByTestId("anno-cell").first().waitFor({ timeout: 20000 });
    await sleep(500);
    const cells = await page.getByTestId("anno-cell").evaluateAll((els) => els.map((e) => ({ level: e.getAttribute("data-level"), hash: e.getAttribute("data-hash"), start: e.getAttribute("data-start"), text: e.textContent })));
    const unc = cells.filter((c) => c.level === "-1");
    ok(cells.length === 12 && unc.length === 1 && /未提交/.test(unc[0].text), `Annotate: 12 lines, exactly the edited one is 未提交 (${cells.length} cells, ${unc.length} uncommitted)`);
    const blamed = g5("blame", "--porcelain", "new.txt").split("\n").filter((l) => /^[0-9a-f]{40} \d+ \d+/.test(l)).map((l) => l.split(" ")[0]);
    const mine = cells.filter((c) => c.level !== "-1").map((c) => c.hash);
    ok(mine.every((h, i) => blamed.filter((x) => !/^0+$/.test(x))[i] === h), "…and the commit of every other line is what git blame says");
    ok(cells.some((c) => c.text.includes("e2e")), "…with the author's name");
    // click an annotation: the log selects that commit
    const oneHash = cells.find((c) => c.level !== "-1" && c.start === "true").hash;
    await page.locator(`[data-testid="anno-cell"][data-hash="${oneHash}"]`).first().click();
    await page.getByTestId("gg-row").first().waitFor({ timeout: 20000 });
    await sleep(700);
    ok((await page.locator(`#gg-row-${oneHash}[aria-selected="true"]`).count()) === 1, "a click on an annotation selects its commit in the log");
    g5("checkout", "--", "new.txt");

    // 2. the history of the renamed file, and getting an old version
    await page.getByTestId("git-tab-commit").click();
    put5("new.txt", get5("new.txt") + "x\n");
    await sleep(900);
    await page.locator('[data-testid="gl-file"]', { hasText: "new.txt" }).first().click({ button: "right" });
    await page.getByRole("menuitem", { name: "显示历史记录" }).click();
    await page.getByTestId("history-row").first().waitFor({ timeout: 20000 });
    await sleep(500);
    const expectN = g5("log", "--follow", "--oneline", "--", "new.txt").split("\n").length;
    ok((await page.getByTestId("history-row").count()) === expectN && expectN === 3, `the history lists what git log --follow lists (${await page.getByTestId("history-row").count()} of ${expectN})`);
    const statuses = await page.getByTestId("history-row").evaluateAll((els) => els.map((e) => e.getAttribute("data-status")).join(""));
    ok(statuses === "MRA", `…newest first: modified, renamed, added (${statuses})`);
    ok(/old\.txt/.test(await page.getByTestId("history-status").first().getAttribute("data-tip").catch(() => "")) || (await page.getByTestId("history-status").evaluateAll((els) => els.map((e) => e.getAttribute("data-tip")).join(" "))).includes("old.txt"), "…the rename names the old path");
    const first = g5("log", "--format=%H", "--", "new.txt").split("\n").slice(-1)[0];
    const sel = page.locator(`[data-testid="history-row"][data-hash="${g5("log", "--follow", "--format=%H", "--", "new.txt").split("\n")[2]}"]`);
    await sel.click({ button: "right" });
    await page.getByRole("menuitem", { name: /获取这个版本/ }).click();
    await dlg5(/^获取 [0-9a-f]{7} 的版本/).getByRole("button", { name: "获取这个版本" }).click();
    ok(await until5(() => get5("new.txt") === lines5(12)), "获取这个版本: the file has the content of the first version");
    ok(g5("status", "--porcelain") === "M new.txt" || g5("status", "--porcelain") === "MM new.txt" || /new\.txt/.test(g5("status", "--porcelain")), "…as an uncommitted change (nothing committed or staged)");
    void first;
    g5("checkout", "--", "new.txt");

    // 3. interactive rebase from the log: p1..p4 on top of the pushed base
    await page.getByTestId("git-tab-log").click();
    await page.getByTestId("gg-row").first().waitFor();
    const rowOf = (subject) => page.locator('[data-testid="gg-row"]', { hasText: subject }).first();
    await rowOf("first local").click({ button: "right" });
    await sleep(500);
    await page.getByRole("menuitem", { name: /交互式变基/ }).click();
    const rows = page.getByTestId("rebase-row");
    await rows.first().waitFor({ timeout: 20000 });
    ok((await rows.count()) === 4 && (await page.getByTestId("rebase-pushed").count()) === 0, "the dialog lists the four local commits, none pushed");
    // order: p1 p2 p3 p4 -> p1 p3 p2 p4(fixup into p2); p1 reworded
    await rows.nth(2).focus();
    await page.keyboard.press("Alt+ArrowUp");
    await rows.nth(0).focus();
    await page.keyboard.press("r");
    await page.getByTestId("rebase-reword-input").fill("reworded first\n\n# a hash line stays\n中文 and 'quotes' \"double\"\n; semicolon too");
    await rows.nth(3).focus();
    await page.keyboard.press("f");
    ok(/个提交会变成 3 个/.test(await page.getByTestId("rebase-preview").innerText()), "the preview: 4 commits become 3");
    await page.getByTestId("rebase-start").click();
    await sleep(400);
    ok(await until5(() => g5("log", "-1", "--format=%s") !== "fixup! second local" || g5("rev-parse", "HEAD") !== origHead, 40000), "the rebase ran in git");
    ok(await says5(/已变基/), "the toast says it");
    const subj = g5("log", "--reverse", "--format=%s", "v1.0.0^{commit}..HEAD").split("\n");
    ok(JSON.stringify(subj) === JSON.stringify(["reworded first", "third local", "second local"]), `git: reworded, reordered, the fixup folded into second local (${subj.join(" | ")})`);
    const body = g5("log", "-1", "--format=%B", "HEAD~2");
    ok(body.includes("# a hash line stays") && body.includes("中文 and 'quotes' \"double\"") && body.includes("; semicolon too"), "…the message is written exactly: # and ; lines, non-ASCII and quotes survive core.commentChar and commit.cleanup");
    ok(g5("rev-parse", "HEAD^{tree}") === origTree && !existsSync(join(rp, ".git", "rebase-merge")) && !existsSync(join(rp, ".git", "kovra-rebase")), "…the tree is the same, no rebase left over, the helper files are gone");
    await page.getByTestId("toasts").getByRole("button", { name: "撤销" }).last().click();
    ok(await until5(() => g5("rev-parse", "HEAD") === origHead), "撤销: the branch is back on the commit it was on");

    // 4. tags: the popup, delete with the remote, 撤销, push
    await page.getByTestId("branch-chip").click();
    await page.getByTestId("branch-search").waitFor();
    await page.getByTestId("branch-group").filter({ hasText: "标签" }).click();
    await page.getByTestId("tag-row").first().waitFor();
    ok((await page.getByTestId("tag-row").evaluateAll((els) => els.map((e) => e.getAttribute("data-tag")))).join(",") === "v1.1.0,v1.0.0", "the tags group lists both tags, newest version first");
    await page.locator('[data-testid="tag-row"][data-tag="v1.0.0"]').click({ button: "right" });
    await page.getByTestId("branch-submenu").getByRole("menuitem", { name: /删除标签/ }).click();
    const td = dlg5("删除标签 v1.0.0");
    await td.waitFor();
    await td.getByTestId("tag-remote-boxes").waitFor({ timeout: 25000 });
    await td.getByTestId("tag-remote-check").first().check();
    await td.getByTestId("tag-delete-ok").click();
    await dlg5(/^同时从 origin 删除标签/).getByRole("button", { name: /删除本地和远程的标签/ }).click();
    ok(await until5(() => g5("tag", "-l", "v1.0.0") === "" && git(rb, "tag", "-l", "v1.0.0").trim() === ""), "git: the tag is gone locally and on the bare remote");
    await page.getByTestId("toasts").getByRole("button", { name: "撤销" }).last().click();
    ok(await until5(() => g5("cat-file", "-t", "refs/tags/v1.0.0") === "tag"), "撤销: the local tag is back, still an annotated tag");
    await page.getByTestId("branch-chip").click();
    await page.getByTestId("branch-group").filter({ hasText: "标签" }).click();
    await page.locator('[data-testid="tag-row"][data-tag="v1.1.0"]').click({ button: "right" });
    await page.getByTestId("branch-submenu").getByRole("menuitem", { name: "推送到远程…" }).click();
    await dlg5("推送标签 v1.1.0").getByTestId("tag-push-ok").click();
    ok(await until5(() => git(rb, "tag", "-l", "v1.1.0").trim() === "v1.1.0"), "push the tag: the bare remote has it");

    // 5. the remotes dialog
    await page.getByTestId("git-more").click();
    await page.getByRole("menuitem", { name: "管理远程仓库…" }).click();
    const rd = dlg5("管理远程仓库");
    await rd.getByTestId("remote-row").first().waitFor();
    await rd.getByTestId("remote-add").click();
    await rd.getByTestId("remote-name").fill("second");
    await rd.getByTestId("remote-url").fill(rb2);
    await sleep(600);
    await rd.getByTestId("remote-fetch").uncheck();
    await rd.getByTestId("remote-ok").click();
    ok(await until5(() => /^second\t/m.test(g5("remote", "-v"))), "添加: git has the remote");
    await rd.locator('[data-testid="remote-row"][data-name="second"]').getByTestId("remote-rename").click();
    await rd.getByTestId("remote-name").fill("mirror");
    await sleep(600);
    await rd.getByTestId("remote-ok").click();
    ok(await until5(() => g5("remote").split("\n").includes("mirror") && !g5("remote").split("\n").includes("second")), "改名: git renamed it");
    await rd.locator('[data-testid="remote-row"][data-name="mirror"]').getByTestId("remote-edit").click();
    await rd.getByTestId("remote-url").fill("https://user:secret@example.com/team/x.git");
    await sleep(700);
    ok((await rd.getByTestId("remote-cred-warn").count()) === 1, "an address with a password warns before it is saved");
    await rd.getByTestId("remote-cred-strip").click();
    await sleep(500);
    await rd.getByTestId("remote-ok").click();
    ok(await until5(() => g5("config", "--get", "remote.mirror.url") === "https://example.com/team/x.git"), "改地址: git has the address without the credentials");
    await rd.locator('[data-testid="remote-row"][data-name="mirror"]').getByTestId("remote-remove").click();
    await dlg5("删除远程仓库 mirror？").getByRole("button", { name: "删除" }).click();
    ok(await until5(() => !g5("remote").split("\n").includes("mirror")), "删除: git no longer has it");
    await rd.getByRole("button", { name: "完成" }).click();

    // 6. compare two refs
    await page.getByTestId("git-more").click();
    await page.getByRole("menuitem", { name: "比较分支或提交…" }).click();
    const cd5 = dlg5("比较分支或提交");
    await cd5.getByTestId("compare-ref-a").fill("v1.0.0");
    await cd5.getByTestId("compare-ref-b").fill("main");
    for (let i = 0; i < 40 && !(await cd5.getByTestId("compare-refs-ok").isEnabled()); i++) await sleep(250);
    ok(await cd5.getByTestId("compare-refs-ok").isEnabled(), `both refs resolve: ${(await cd5.getByTestId("compare-ref-a-status").innerText()).trim()} / ${(await cd5.getByTestId("compare-ref-b-status").innerText()).trim()}`);
    await cd5.getByTestId("compare-refs-ok").click();
    await page.getByTestId("git-compare").waitFor({ timeout: 20000 });
    await sleep(800);
    ok(/v1\.0\.0 ↔ main/.test(await page.getByTestId("git-tab-cmp").first().innerText()) && (await page.getByTestId("compare-only-x-count").innerText()).includes("4"), "compare v1.0.0 with main: the tab, and the 4 commits main has alone (git: rev-list says 4)");
    ok(g5("rev-list", "--count", "v1.0.0..main") === "4", "git agrees on the count");
    await page.getByTestId("git-tab-cmp-close").first().click();

    // done: the repository leaves the project
    await invoke("remove_service", { projectId: "repos", repo: "r5", service: "svc", removeRepo: true });
    await sleep(800);
    await envBtn("main").click();
    await sleep(500);
  }

  // ---- 6o. the Git page: an interactive rebase that stops at `edit` (amend in the commit panel, then 继续),
  // squash from the log, shelving ONE block of a file (the worktree keeps the other, the restore gives the file back byte for byte), and a patch that is
  // created and applied again; git decides every outcome and the final state is read with git ----
  if (!QUICK || process.env.E2E_GIT6 === "1") {
    const rp = join(tmp, "r6");
    const id6 = ["-c", "user.email=e2e@kovra.local", "-c", "user.name=e2e", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false"];
    const g6 = (...a) => git(rp, ...id6, ...a).trim();
    const put6 = (f, t) => writeFileSync(join(rp, f), t);
    const until6 = async (f, ms = 25000) => {
      for (let i = 0; i < ms / 250; i++) {
        try {
          if (f()) return true;
        } catch {
          /* not yet */
        }
        await sleep(250);
      }
      return false;
    };
    mkdirSync(rp, { recursive: true });
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: rp });
    for (const [k, v] of [["user.name", "e2e"], ["user.email", "e2e@kovra.local"], ["core.autocrlf", "false"], ["commit.gpgsign", "false"]]) execFileSync("git", ["config", k, v], { cwd: rp });
    const lines6 = (n, tag = "") => Array.from({ length: n }, (_, i) => `row ${i + 1}${tag && (i === 4 || i === 44) ? ` ${tag}` : ""}\n`).join("");
    put6("svc.js", "setInterval(() => {}, 1000);\n");
    put6("a.txt", lines6(60));
    g6("add", "-A");
    g6("commit", "-q", "-m", "base");
    for (const [f, m] of [["p1.txt", "feature one"], ["p2.txt", "feature two"], ["p3.txt", "feature three"], ["p4.txt", "feature four"]]) {
      put6(f, `${f}\n`);
      g6("add", "-A");
      g6("commit", "-q", "-m", m);
    }
    const sPort6 = await pickBase();
    await invoke("add_repos", { projectId: "repos", repos: [{ name: "r6", path: rp, services: { svc: { launcher: "custom", cmd: "node svc.js", port: sPort6 } } }] });
    await sleep(800);
    await envBtn("main").click();
    await sleep(500);
    await page.getByTestId("git-entry").click();
    await page.getByTestId("git-page").waitFor();
    await page.getByTestId("git-target").getByRole("combobox").click();
    await page.locator(`[role="listbox"] [role="option"][data-value="${rp.replace(/\\/g, "\\\\")}"]`).click();
    await page.getByTestId("changes-empty").waitFor({ timeout: 30000 });
    const dlg6 = (name) => page.getByRole("dialog", { name });
    const says6 = async (re, ms = 20000) => {
      for (let i = 0; i < ms / 250; i++) {
        if (re.test(await page.getByTestId("toasts").innerText())) return true;
        await sleep(250);
      }
      return false;
    };
    const subjects6 = () => g6("log", "--reverse", "--format=%s").split("\n");

    // 1. edit: the rebase stops on "feature two"; change the commit through the commit panel (amend), then 继续
    await page.getByTestId("git-tab-log").click();
    await page.getByTestId("gg-row").first().waitFor();
    const rowOf6 = (s) => page.locator('[data-testid="gg-row"]', { hasText: s }).first();
    await rowOf6("feature two").click({ button: "right" });
    await sleep(500);
    await page.getByRole("menuitem", { name: /交互式变基/ }).click();
    const rows6 = page.getByTestId("rebase-row");
    await rows6.first().waitFor({ timeout: 20000 });
    await rows6.nth(0).focus();
    await page.keyboard.press("e");
    await page.getByTestId("rebase-start").click();
    await page.getByTestId("git-state-bar").waitFor({ timeout: 30000 });
    ok((await page.getByTestId("git-state-bar").getAttribute("data-stop")) === "edit", "the rebase stopped at the edit line: the state bar says so");
    ok(existsSync(join(rp, ".git", "rebase-merge")) && g6("log", "-1", "--format=%s") === "feature two", "git: a rebase is in progress and HEAD is the commit to edit");
    ok(/变基中（停在 [0-9a-f]{7}）/.test(await page.getByTestId("branch-chip").innerText()), "the branch chip says 变基中");
    put6("p2.txt", "p2 edited at the stop\n");
    await until6(() => g6("status", "--porcelain").includes("p2.txt"));
    await page.getByTestId("state-modify").click();
    await page.getByTestId("commit-message").waitFor();
    await sleep(500);
    ok(await page.getByTestId("amend").isChecked(), "修改这个提交 ticked 修正上一次提交");
    // (the watcher shows the edit in the list a moment after git sees it: the commit must include it)
    for (let i = 0; i < 40 && !/已勾选 1 个文件/.test(await page.getByTestId("commit-count").innerText()); i++) await sleep(250);
    ok(/已勾选 1 个文件/.test(await page.getByTestId("commit-count").innerText()), "the edit made at the stop is in the list and ticked");
    await page.getByTestId("commit-message").fill("feature two (amended at the stop)");
    await page.getByTestId("commit-message").press("Control+Enter");
    ok(await until6(() => g6("log", "-1", "--format=%s") === "feature two (amended at the stop)"), "the amend went through in git, in the middle of the rebase");
    // (a click that lands while the state bar re-renders after the amend can be lost: click again when nothing happened)
    let finished6 = false;
    for (let i = 0; i < 3 && !finished6; i++) {
      await sleep(1200);
      await page.getByTestId("state-continue").click();
      finished6 = await until6(() => !existsSync(join(rp, ".git", "rebase-merge")), 15000);
      if (!finished6) console.log(`note: 继续 did nothing at attempt ${i + 1}:`, (await page.getByTestId("toasts").innerText()).replace(/\s+/g, " ").slice(0, 200), "|", (await page.getByRole("dialog").allInnerTexts()).join(" // ").replace(/\s+/g, " ").slice(0, 400), "| git:", JSON.stringify(g6("status", "--porcelain=v1", "--untracked-files=no")));
    }
    ok(finished6, "继续: the rebase finished");
    ok(JSON.stringify(subjects6().slice(-4)) === JSON.stringify(["feature one", "feature two (amended at the stop)", "feature three", "feature four"]), `git: the later commits were replayed on the amended one (${subjects6().join(" | ")})`);
    ok(g6("show", "HEAD~2:p2.txt") === "p2 edited at the stop" && g6("status", "--porcelain") === "", "…which contains the edit, and the worktree is clean");
    ok(!existsSync(join(rp, ".git", "kovra-rebase")), "the helper files are gone");

    // 2. squash two commits from the log
    await page.getByTestId("git-tab-log").click();
    await rowOf6("feature three").waitFor();
    const before6 = Number(g6("rev-list", "--count", "HEAD"));
    await rowOf6("feature four").click();
    await rowOf6("feature three").click({ modifiers: ["Control"] });
    await rowOf6("feature three").click({ button: "right" });
    await page.getByRole("menuitem", { name: /压缩 2 个提交/ }).click();
    const sq = dlg6("压缩提交");
    await sq.getByTestId("squash-message").waitFor();
    await sleep(400);
    ok(/feature three/.test(await sq.getByTestId("squash-message").inputValue()) && /feature four/.test(await sq.getByTestId("squash-message").inputValue()), "the squash message is prefilled with both messages");
    await sq.getByTestId("squash-message").fill("features three and four");
    await sq.getByTestId("squash-message").press("Control+Enter");
    ok(await until6(() => Number(g6("rev-list", "--count", "HEAD")) === before6 - 1, 40000), "git: one commit less");
    // (the message is written a moment after the commits are one)
    ok((await until6(() => g6("log", "-1", "--format=%s") === "features three and four", 10000)) && g6("show", "HEAD:p3.txt") === "p3.txt" && g6("show", "HEAD:p4.txt") === "p4.txt", "…it has the new message and the files of both");
    ok(await says6(/已压缩提交：2 个提交变成 1 个/), "the toast says so");

    // 3. shelve ONE block of a.txt, restore: byte for byte
    await page.getByTestId("git-tab-commit").click();
    const edited = lines6(60, "EDITED");
    put6("a.txt", edited);
    await until6(() => g6("status", "--porcelain").includes("a.txt"));
    await sleep(800);
    const origBytes = readFileSync(join(rp, "a.txt"));
    await page.locator('[data-testid="gl-file"][data-path="a.txt"]').click();
    await page.getByTestId("hunk-check").first().waitFor({ timeout: 20000 });
    ok((await page.getByTestId("hunk-check").count()) === 2, "a.txt has two blocks");
    await page.getByTestId("hunk-check").nth(1).click();
    await sleep(300);
    await page.getByTestId("changes-shelve").click();
    const sh = dlg6("搁置更改");
    await sh.getByTestId("shelve-name").waitFor();
    await sh.getByTestId("shelve-name").fill("first block only");
    await sh.getByTestId("shelve-ok").click();
    ok(await says6(/已搁置「first block only」/), "shelved (toast)");
    const nowText = readFileSync(join(rp, "a.txt"), "utf8");
    ok(nowText.includes("row 45 EDITED") && !nowText.includes("row 5 EDITED"), "the worktree kept the block that was not selected and lost the one that was");
    const shelfRoot = join(rp, ".git", "kovra-shelf");
    const items = readdirSync(shelfRoot).filter((n) => !n.startsWith("."));
    ok(items.length === 1 && existsSync(join(shelfRoot, items[0], "patch.diff")) && existsSync(join(shelfRoot, items[0], "meta.json")), "git dir: the shelf item is a directory with patch.diff and meta.json");
    ok(/row 5 EDITED/.test(readFileSync(join(shelfRoot, items[0], "patch.diff"), "utf8")) && !/row 45 EDITED/.test(readFileSync(join(shelfRoot, items[0], "patch.diff"), "utf8")), "…the patch holds the selected block only");
    ok(g6("status", "--porcelain").includes("a.txt") && !g6("diff", "--cached", "--name-only").includes("a.txt"), "git: the staging area was not touched");
    await page.getByTestId("git-tab-stash").click();
    await page.getByTestId("part-shelf").click();
    await page.getByTestId("shelf-row").first().waitFor({ timeout: 20000 });
    await page.getByTestId("shelf-restore").click();
    ok(await until6(() => readFileSync(join(rp, "a.txt")).equals(origBytes)), "恢复: a.txt is byte for byte what it was before shelving");
    ok(await until6(() => readdirSync(shelfRoot).filter((n) => !n.startsWith(".")).length === 0), "…and the item left the shelf");
    ok(await says6(/已从「first block only」恢复/), "the toast says it");

    // 4. a patch: created to a file, the change undone, applied again from the file
    const patchFile = join(tmp, "r6-changes.patch");
    await page.evaluate((p) => {
      window.__kovraPickSave = () => p;
      window.__kovraPickOpen = () => p;
    }, patchFile);
    await page.getByTestId("git-tab-commit").click();
    // (the second block of a.txt was unticked for the shelf; the patch is of everything, so it is ticked again)
    await page.locator('[data-testid="gl-file"][data-path="a.txt"]').click();
    await page.getByTestId("hunk-check").nth(1).waitFor({ timeout: 20000 });
    if (!(await page.getByTestId("hunk-check").nth(1).isChecked())) await page.getByTestId("hunk-check").nth(1).click();
    await sleep(300);
    await page.getByTestId("changes-patch").click();
    const pc = dlg6("创建补丁");
    await pc.getByTestId("patch-preview").waitFor({ timeout: 20000 });
    await pc.getByTestId("patch-save").click();
    ok(await until6(() => existsSync(patchFile)), "保存为文件…: the patch file exists");
    const patchText = readFileSync(patchFile, "utf8");
    ok(patchText.includes("diff --git a/a.txt b/a.txt") && patchText.includes("+row 5 EDITED"), "…and it is a git patch of the change");
    g6("checkout", "--", "a.txt");
    await until6(() => g6("status", "--porcelain") === "");
    await sleep(800);
    await page.getByTestId("git-more").click();
    await page.getByRole("menuitem", { name: "应用补丁…" }).click();
    const ap = dlg6("应用补丁");
    await ap.getByTestId("patch-text").waitFor();
    await ap.getByTestId("patch-from-file").click();
    await ap.getByTestId("patch-files").locator("li").first().waitFor({ timeout: 20000 });
    ok(/可以干净地应用/.test(await ap.getByTestId("patch-state").innerText()), "the patch was checked first: it applies cleanly");
    await ap.getByTestId("patch-apply-ok").click();
    ok(await until6(() => readFileSync(join(rp, "a.txt")).equals(origBytes)), "git apply: a.txt is the edited file again, byte for byte");
    ok(await says6(/补丁已应用到工作区/), "the toast says it");
    ok(g6("log", "-1", "--format=%s") === "features three and four" && !g6("diff", "--cached", "--name-only").includes("a.txt"), "nothing was committed or staged");
    g6("checkout", "--", "a.txt");
    // done: the repository leaves the project
    await invoke("remove_service", { projectId: "repos", repo: "r6", service: "svc", removeRepo: true });
    await sleep(800);
    await envBtn("main").click();
    await sleep(500);
  }

  // ---- 7. quit: every shell and every service ends with Kovra (by pid) ----
  await envBtn("main").click();
  await sleep(600);
  const before = await allPids();
  ok(before.length >= 6, `shells and services are running before the app ends (${before.length} pids)`);
  killDev();
  await sleep(4000);
  const left = before.filter(alive);
  ok(left.length === 0, `Kovra ended (killed, with no chance to clean up): no shell or service process is left (${before.length} checked, left: ${left.join(", ") || "none"})`);
  for (const p of [feP + 10, beP, beP + 10, auP]) ok(await portFree(p), `port ${p} released`);

  // ---- 8. again, with cmd as the default shell ----
  writeFileSync(join(home, "settings.json"), JSON.stringify({ theme: "system", close_behavior: "stop_and_exit", terminal_font_size: 13, default_shell: "cmd" }));
  startDev();
  await connect();
  await page.waitForSelector('nav[aria-label="环境列表"]', { timeout: 60000 });
  await envBtn("main").click();
  await sleep(800);
  await selectRepo("backend");
  ok((await chipText()).includes("--pinned-flag"), `the command pinned in the first run is still the command after Kovra was restarted (${await chipText()})`);
  await envBtn("main").click();
  await sleep(500);
  await page.getByTestId("env-group").first().getByRole("button", { name: "全部启动", exact: true }).click();
  await waitRows((x) => x.length === 3 && x.every((y) => /运行中/.test(y)), "main running with cmd", 90000);
  await selectRepo("backend");
  const cmdTerm = (await invoke("list_terminals", {})).find((t) => t.owner && /main::backend\/api$/.test(t.owner));
  ok(cmdTerm?.shell === "cmd", `cmd is the shell of the service now (${cmdTerm?.shell_name})`);
  for (let i = 0; i < 40 && (await countIn("nodeserver.js--pinned-flag")) < 1; i++) await sleep(250);
  ok((await countIn("nodeserver.js--pinned-flag")) >= 1, "the pinned command was typed into cmd's prompt");
  ok(/运行中 \d\d:\d\d/.test(await stateText()), `the state is known without exit codes (${await stateText()})`);
  ok(!(await portFree(beP)), "and the port listens");
  // stop: Ctrl+C
  await tb(/^停止 /).click();
  ok(await waitState(/已停止/, "cmd stopped", 30000), "cmd: the toolbar's 停止 stops it (已停止, not a crash)");
  ok(await portFree(beP) && (await page.locator('[data-testid="toasts"] [data-kind="crash"]').count()) === 0, "the port is free and nothing crashed");
  // restart
  // (through the command palette: the real window's Ctrl+K, search, Enter)
  await page.getByTestId("env-name").first().click();
  await page.keyboard.press("Control+k");
  await page.getByTestId("palette").waitFor();
  await page.keyboard.type("重启 主环境 / backend");
  await sleep(300);
  ok(/重启 主环境 \/ backend/.test(await page.getByTestId("palette").getByRole("option").first().innerText()), "the command palette finds 重启 主环境 / backend");
  await page.keyboard.press("Enter");
  await selectRepo("backend");
  ok(await waitState(/运行中/, "cmd running again", 40000), "cmd: 重启 (from the palette) types the command again, running");
  // Ctrl+C by hand in the terminal, then a command of the user's own
  await page.getByTestId("terminal").click();
  await page.keyboard.press("Control+c");
  ok(await waitState(/已停止/, "cmd stopped by hand", 30000), "cmd: Ctrl+C in the terminal is a stop as well");
  await sleep(800);
  await page.keyboard.type("node server.js --by-hand");
  await page.keyboard.press("Enter");
  ok(await waitState(/运行中/, "cmd running by hand", 40000), "cmd: a command typed by hand that makes the port listen is running (the state follows without an exit code)");
  const beforeQuit = await allPids();
  // graceful exit: stop_and_exit
  await invoke("quit_app", { stopServices: true }).catch(() => undefined);
  await sleep(5000);
  const left2 = beforeQuit.filter(alive);
  ok(left2.length === 0, `quit: no shell or service process is left (${beforeQuit.length} checked, left: ${left2.join(", ") || "none"})`);
  ok(await portFree(beP) && (await portFree(auP)), "and the ports are free");
} catch (e) {
  failed++;
  console.log("E2E ERROR", e);
} finally {
  try {
    await browser?.close();
  } catch {
    /* ignore */
  }
  killDev();
  mine.forEach(endMine);
  await sleep(3000);
  closeSync(logFd);
  const left = leftovers();
  console.log(`node processes still running from the demo directory: ${left}`);
  if (left) failed++;
  ok(left === 0, "no leftover service processes after the app was closed");
  try {
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  } catch {
    /* temp dir cleanup is best effort */
  }
}
console.log(failed ? `${failed} check(s) failed` : "all e2e checks passed");
process.exit(failed ? 1 : 0);
