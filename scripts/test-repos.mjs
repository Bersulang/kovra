#!/usr/bin/env node
// Test fixture for the e2e run (scripts/e2e.mjs) and the Rust smoke test (src-tauri/tests/smoke.rs): generates three git
// repositories (frontend, backend, auth) whose "services" are small node programs, arranged to cover the Kovra model:
//
//   frontend  (vite style)   main dir on `main`, worktrees: frontend_682 (feature/682-login),
//                            frontend_pay (feature/pay-page)
//   backend   (node server)  main dir on `main`, worktree backend_682 (feature/682-login);
//                            reads IMAGE_API_PORT (default 8001)
//   auth      (fixed port)   main dir on `main`, worktree auth_682 (feature/682-login);
//                            the port is written into the program, so it can only run once
//
// That gives: environment `682-login` with its own frontend and backend (the frontend forwards to
// the environment's own backend), environment `pay-page` with its own frontend and the main
// environment's backend, and auth borrowed everywhere ("只能运行一份").
//
// The frontend lists a local dependency (`vite` as a folder inside the repository), so that
// the pre-start installation has something to do without touching the network; the frontend also has a
// git-ignored `.env.local`, which "新建环境" copies into new worktrees.
//
//   node scripts/test-repos.mjs [target-dir] [--frontend-port 5173] [--backend-port 8001] [--auth-port 8000]
//
// Nothing is written outside the target directory.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const argv = process.argv.slice(2);
const value = (name, dflt) => {
  const i = argv.indexOf(name);
  return i >= 0 ? Number(argv[i + 1]) : dflt;
};
const positional = argv.filter((a, i) => !a.startsWith("--") && !(i > 0 && argv[i - 1].startsWith("--")));
const target = resolve(positional[0] ?? join(tmpdir(), "kovra-demo"));
const FE = value("--frontend-port", 5173);
const BE = value("--backend-port", 8001);
const AU = value("--auth-port", 8000);

const git = (cwd, ...args) =>
  execFileSync("git", ["-c", "user.email=demo@kovra.local", "-c", "user.name=Kovra Demo", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    stdio: "pipe",
  });

const preamble = `const http = require("http");
const c = (code, s) => "\\x1b[" + code + "m" + s + "\\x1b[0m";
const log = (s) => console.log(s);
const pid = process.pid;
const label = process.env.KOVRA_ENV || "-";
process.on("SIGTERM", () => process.exit(0));
`;

const frontendJs = `// demo frontend (vite style): serves a page and forwards /api and /auth like a dev-server proxy
${preamble}
const args = process.argv.slice(2);
const at = args.indexOf("--port");
const port = Number(at >= 0 ? args[at + 1] : process.env.VITE_DEV_PORT || ${FE});
const api = process.env.VITE_API_PROXY_TARGET || "http://127.0.0.1:${BE}";
const auth = process.env.VITE_AUTH_SERVICE_PROXY_TARGET || "http://127.0.0.1:${AU}";

function forward(target, path, res) {
  http.get(target + path, (r) => { res.writeHead(r.statusCode || 502); r.pipe(res); })
    .on("error", (e) => { res.writeHead(502); res.end("proxy error: " + e.message); });
}

log(c("1;32", "VITE") + " v5.4.2  ready in 368 ms");
log("  " + c(32, "➜") + "  Local:   " + c(36, "http://localhost:" + port + "/"));
log("  proxy /api  -> " + api);
log("  proxy /auth -> " + auth);
http.createServer((q, r) => {
  if (q.url.startsWith("/api/")) return forward(api, q.url.slice(4), r);
  if (q.url.startsWith("/auth/")) return forward(auth, q.url.slice(5), r);
  if (q.url === "/__config") { r.setHeader("content-type", "application/json"); return r.end(JSON.stringify({ env: label, port, api, auth })); }
  r.end("frontend ok (" + label + ")");
}).listen(port, "127.0.0.1");
let n = 0;
setInterval(() => {
  n++;
  log(n % 9 === 0 ? c(33, "[vite]") + " page reload src/views/Login.vue (hmr boundary not found)" : "[vite] hmr update /src/views/Login.vue (" + n + ")");
}, 1500);
`;

const viteConfig = `import { defineConfig, loadEnv } from 'vite'

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '')
  const apiTarget = env.VITE_API_PROXY_TARGET || 'http://127.0.0.1:${BE}'
  const authTarget = env.VITE_AUTH_SERVICE_PROXY_TARGET || 'http://127.0.0.1:${AU}'
  return {
    server: {
      port: Number(env.VITE_DEV_PORT) || ${FE},
      proxy: {
        '/api': { target: apiTarget, changeOrigin: true, rewrite: (p) => p.replace(/^\\/api/, '') },
        '/auth': { target: authTarget, changeOrigin: true, rewrite: (p) => p.replace(/^\\/auth/, '') },
      },
    },
  }
})
`;

const backendJs = `// demo backend: the port comes from IMAGE_API_PORT (default ${BE})
${preamble}
const port = Number(process.env.IMAGE_API_PORT || ${BE});
const info = (m) => log(c(32, " INFO") + " " + pid + " --- [main] BackendApplication : " + m);
info("Starting BackendApplication (" + label + ")");
setTimeout(() => {
  http.createServer((q, r) => { r.setHeader("content-type", "text/plain"); r.end("backend ok (" + label + ") port " + port + "\\n"); }).listen(port, "127.0.0.1", () => {
    info("Tomcat started on port " + port + " (http)");
    info("Started BackendApplication in 0.6 seconds");
  });
}, 600);
let n = 0;
setInterval(() => {
  n++;
  if (n % 11 === 0) {
    console.error(c(31, "ERROR") + " " + pid + " --- [exec-" + n + "] c.demo.OrderService : order " + n + " failed: upstream did not answer within 3000 ms");
    console.error("    at com.demo.OrderService.pay(OrderService.java:" + n + ")");
    console.error("    ... 12 more");
  } else if (n % 5 === 0) {
    log(c(33, " WARN") + " " + pid + " --- [exec-" + n + "] c.demo.Cache : slow lookup (" + (200 + n) + " ms)");
  } else {
    info("GET /items 200 " + (n % 9 + 1) + "ms");
  }
}, 1300);
`;

const authJs = `// demo auth service: the port is written into the program (it cannot be changed from outside)
${preamble}
const PORT = ${AU};
log(c(32, " INFO") + " " + pid + " --- [main] AuthApplication : Starting AuthApplication");
http.createServer((q, r) => { r.setHeader("content-type", "text/plain"); r.end("auth ok\\n"); }).listen(PORT, "127.0.0.1", () => {
  log(c(32, " INFO") + " " + pid + " --- [main] AuthApplication : listening on " + PORT);
});
let n = 0;
setInterval(() => { n++; log(c(32, " INFO") + " " + pid + " --- [main] AuthApplication : token check " + n + " ok"); }, 2000);
`;

function makeRepo(name, files) {
  const dir = join(target, "repos", name);
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q");
  git(dir, "symbolic-ref", "HEAD", "refs/heads/main");
  writeFileSync(join(dir, "README.md"), `# ${name}\n\nDemo repository generated by Kovra.\n`);
  for (const [f, content] of Object.entries(files)) {
    const p = join(dir, f);
    mkdirSync(join(p, ".."), { recursive: true });
    writeFileSync(p, content);
  }
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "init demo service");
  return dir;
}

function addWorktree(repoDir, repoName, tag, branch) {
  const wt = join(target, "repos", `${repoName}_${tag}`);
  git(repoDir, "worktree", "add", "-q", "-b", branch, wt);
  return wt;
}

if (existsSync(target)) rmSync(target, { recursive: true, force: true });
mkdirSync(target, { recursive: true });

const fe = makeRepo("frontend", {
  "package.json": JSON.stringify(
    { name: "demo-frontend", version: "1.0.0", private: true, scripts: { dev: "node server.js" }, devDependencies: { vite: "file:./vendor/vite" } },
    null,
    2,
  ),
  "vendor/vite/package.json": JSON.stringify({ name: "vite", version: "5.4.2" }),
  "vite.config.mjs": viteConfig,
  "server.js": frontendJs,
  ".gitignore": "node_modules\npackage-lock.json\n.env*.local\n",
});
writeFileSync(join(fe, ".env.local"), "# local secrets, not in git\nVITE_DEMO_TOKEN=demo-token\n");
const be = makeRepo("backend", {
  "package.json": JSON.stringify({ name: "demo-backend", version: "1.0.0", private: true, scripts: { start: "node server.js" } }, null, 2),
  "server.js": backendJs,
  ".gitignore": "node_modules\n.env*.local\n",
});
const au = makeRepo("auth", {
  ".kovra.yaml": `services:\n  api:\n    launcher: custom\n    cmd: node server.js\n    port: ${AU}\n`,
  "server.js": authJs,
  ".gitignore": "node_modules\n",
});
addWorktree(fe, "frontend", "682", "feature/682-login");
addWorktree(fe, "frontend", "pay", "feature/pay-page");
addWorktree(be, "backend", "682", "feature/682-login");
addWorktree(au, "auth", "682", "feature/682-login");

console.log(`Demo repositories created in ${target}\n`);
for (const [name, dir] of [["frontend", fe], ["backend", be], ["auth", au]]) console.log(`  ${name.padEnd(9)} ${dir}`);
console.log(`
Default ports: frontend ${FE}, backend ${BE}, auth ${AU}.

In Kovra: "添加项目" -> pick the folder "${join(target, "repos")}" and tick the three repositories.
  - the frontend's links to the backend and auth are recognised from vite.config.mjs,
  - auth is marked "只能运行一份" (its port is fixed),
  - the worktrees frontend_682 / backend_682 / auth_682 form the environment "682-login",
    frontend_pay is the environment "pay-page" (backend borrowed from the main environment).`);
