// Unit tests of the logic that has no UI: adding a project, the new-environment dialog, the service
// settings form, status aggregation. Run with `npm run test:logic` (Node 22.18+ runs the TypeScript directly).
import test from "node:test";
import assert from "node:assert/strict";
import {
  AUTO,
  CUSTOM,
  DEFAULT_SETTINGS,
  SKIP,
  autoProjectName,
  buildProjectDraft,
  buildRepos,
  nameFound,
  rebaseDraft,
  newServiceDef,
  portClashes,
  portTakenBy,
  repoInProject,
  uniqueRepoName,
  validateNewService,
  validatePortText,
  validateRepoName,
  validateServiceCwd,
  validateServiceName,
  defFromDraft,
  draftFromChoice,
  endsByItself,
  draftFromDef,
  sameCommand,
  envPreview,
  isRecognised,
  LINK_MODE_LABEL,
  linkMode,
  linkResultText,
    portControlText,
  renderPattern,
  restartDefaults,
  restartPatternError,
  samePath,
  uniqueName,
  unrecognised,
  validateAnswer,
  validateEnvName,
  validateProjectName,
  validateServiceDraft,
} from "../src/lib/project.ts";
import { LogStore } from "../src/lib/logmodel.ts";
import { isImeKey } from "../src/lib/keys.ts";
import { absentRepos, aggregateStatus, frontendService, ownRepos, portRange, serviceLabel, singleExplain, singleReasonText } from "../src/lib/status.ts";

const L = (id, category, port_env, group = "x") => ({ id, name: id, group, category, port_mode: port_env ? "env" : "arg", port_env, default_port: 8080, cmd: "" });
const LS = [L("vite", "frontend", null, "JavaScript / TypeScript"), L("fastapi", "backend", null, "Python"), L("node", "backend", "PORT", "JavaScript / TypeScript")];
const wt = (path, branch) => ({ path, head: "abc", branch, bare: false, detached: !branch, prunable: false });
const ins = (name, path, services) => ({ name, path, worktrees: [wt(path, "main")], kind: Object.keys(services).length ? "vite" : "unknown", services, matched: {} });
const cand = (name, path, services, extra = {}) => ({ path, name, inspection: ins(name, path, services), checked: true, ...extra });

// ---- names ----

test("project name: the repository name, or the folder the repositories share", () => {
  assert.equal(autoProjectName([{ name: "web", path: "C:\\code\\web" }]), "web");
  assert.equal(
    autoProjectName([
      { name: "web", path: "C:\\work\\shop\\web" },
      { name: "api", path: "C:\\work\\shop\\api" },
    ]),
    "shop",
  );
  // repositories from unrelated places: first repository's name
  assert.equal(
    autoProjectName([
      { name: "web", path: "C:\\a\\web" },
      { name: "api", path: "D:\\b\\api" },
    ]),
    "web",
  );
  assert.equal(autoProjectName([]), "");
  assert.equal(autoProjectName([{ name: "x".repeat(40), path: "/x" }]).length, 24);
});

test("unique and valid project names", () => {
  assert.equal(uniqueName("shop", ["Shop"]), "shop 2");
  assert.equal(uniqueName("shop", ["shop", "shop 2"]), "shop 3");
  assert.equal(uniqueName("shop", []), "shop");
  assert.equal(validateProjectName("", []), "项目名称不能为空");
  assert.match(validateProjectName("x".repeat(25), []), /最长/);
  assert.match(validateProjectName("Shop", ["shop"]), /同名/);
  assert.equal(validateProjectName("Shop", ["other"]), null);
});

test("paths are compared the way git and the folder picker spell them", () => {
  assert.ok(samePath("C:/Code/Web", "c:\\code\\web\\"));
  assert.ok(!samePath("C:/code/web", "C:/code/web2"));
});

// ---- adding a project ----

test("recognised repositories need no answer; the others do", () => {
  const items = [cand("web", "/w", { web: { launcher: "vite" } }), cand("tool", "/t", {}), cand("old", "/o", {}, { checked: false })];
  assert.ok(isRecognised(items[0].inspection));
  assert.deepEqual(unrecognised(items).map((c) => c.name), ["tool"], "only ticked ones count");
});

test("answers to an unrecognised repository", () => {
  assert.equal(validateAnswer({ launcher: "", cmd: "", port: "" }), "请选择启动方式");
  assert.equal(validateAnswer({ launcher: "vite", cmd: "", port: "" }), null);
  assert.equal(validateAnswer({ launcher: SKIP, cmd: "", port: "" }), null);
  assert.equal(validateAnswer({ launcher: CUSTOM, cmd: " ", port: "" }), "请填写启动命令");
  assert.equal(validateAnswer({ launcher: CUSTOM, cmd: "node s.js", port: "" }), null);
  assert.match(validateAnswer({ launcher: CUSTOM, cmd: "node s.js", port: "99999" }), /端口/);
  assert.match(validateAnswer({ launcher: CUSTOM, cmd: "node s.js", port: "80a" }), /端口/);
});

test("the draft holds recognised services as detected and the user's answers for the rest", () => {
  const items = [
    cand("web", "/w", { web: { launcher: "vite", port: 5173 } }),
    cand("tool", "/t", {}),
    cand("script", "/s", {}),
    cand("docs", "/d", {}),
    cand("off", "/x", { web: { launcher: "vite" } }, { checked: false }),
  ];
  const answers = {
    "/t": { launcher: "fastapi", cmd: "", port: "" },
    "/s": { launcher: CUSTOM, cmd: " node run.js ", port: "9000" },
    "/d": { launcher: SKIP, cmd: "", port: "" },
  };
  const built = { "/t": { launcher: "fastapi", port: 8000 } };
  const p = buildProjectDraft("  Shop ", items, answers, LS, built);
  assert.equal(p.name, "Shop");
  assert.deepEqual(p.repos.map((r) => r.name), ["web", "tool", "script"], "unticked and skipped repositories stay out");
  assert.deepEqual(p.repos[0].services, { web: { launcher: "vite", port: 5173 } });
  assert.deepEqual(p.repos[1].services, { api: { launcher: "fastapi", port: 8000 } }, "backend presets get the name api");
  assert.deepEqual(p.repos[2].services, { api: { launcher: CUSTOM, cmd: "node run.js", port: 9000 } });
  assert.deepEqual(p.settings, DEFAULT_SETTINGS);
  const frontendTool = buildProjectDraft("x", [cand("t", "/t", {})], { "/t": { launcher: "vite", cmd: "", port: "" } }, LS, {});
  assert.deepEqual(Object.keys(frontendTool.repos[0].services), ["web"], "frontend presets get the name web");
});

// ---- adding services to a project ----

test("repository names: free ones get a suffix, the rules of the backend", () => {
  assert.equal(uniqueRepoName("auth", ["web", "image-api"]), "auth");
  assert.equal(uniqueRepoName("auth", ["Auth"]), "auth-2", "case does not matter");
  assert.equal(uniqueRepoName("auth", ["auth", "auth-2"]), "auth-3");
  assert.equal(validateRepoName("shop", ["web"]), null);
  assert.equal(validateRepoName("  ", []), "仓库名不能为空");
  assert.match(validateRepoName("a/b", []), /不能包含/);
  assert.match(validateRepoName("a\\b", []), /不能包含/);
  assert.match(validateRepoName("a::b", []), /不能包含/);
  assert.equal(validateRepoName("WEB", ["web"]), "项目里已经有同名的仓库");
});

test("a repository the project has: the same directory, or another worktree of it", () => {
  const repos = [
    { name: "web", path: "C:\\code\\web" },
    { name: "api", path: "C:\\code\\api" },
  ];
  assert.equal(repoInProject({ path: "c:/code/web/", worktrees: [] }, repos), "web", "the same path, written differently");
  assert.equal(repoInProject({ path: "C:\\code\\web_x", worktrees: [wt("C:\\code\\web_x", "x"), wt("C:\\code\\web", "main")] }, repos), "web", "a worktree lists the main directory");
  assert.equal(repoInProject({ path: "C:\\code\\shop", worktrees: [wt("C:\\code\\shop", "main")] }, repos), null);
});

test("service names, working directories and ports of the add-service form", () => {
  assert.equal(validateServiceName("worker", ["web"]), null);
  assert.equal(validateServiceName("job_2-b", []), null);
  assert.equal(validateServiceName("", []), "服务名不能为空");
  assert.match(validateServiceName("a b", []), /只能包含/);
  assert.match(validateServiceName("服务", []), /只能包含/);
  assert.match(validateServiceName("a/b", []), /只能包含/);
  assert.match(validateServiceName("Web", ["web"]), /同名/);
  assert.equal(validateServiceCwd(""), null);
  assert.equal(validateServiceCwd("server/api"), null);
  assert.equal(validateServiceCwd("server\\api"), null);
  for (const bad of ["../x", "a/../b", "C:\\x", "/abs", "\\\\srv\\share"]) assert.match(validateServiceCwd(bad), /相对仓库/, bad);
  assert.equal(validatePortText(""), null);
  assert.equal(validatePortText("8080"), null);
  for (const bad of ["0", "65536", "80a", "-1", "1.5"]) assert.match(validatePortText(bad), /1–65535/, bad);
  const repos = [{ name: "web", path: "/w", services: { web: { port: 3000 } } }, { name: "api", path: "/a", services: { api: { port: 8001 }, worker: {} } }];
  assert.equal(portTakenBy(repos, 8001), "api/api");
  assert.equal(portTakenBy(repos, 9000), null);
});

test("the add-service form: everything it asks for, and the definition it makes", () => {
  const repos = [{ name: "api", path: "/a", services: { api: { port: 8001 } } }];
  const ok = { repo: "api", name: "worker", cmd: "node worker.js", cwd: "", port: "" };
  assert.deepEqual(validateNewService(ok, repos), {});
  assert.deepEqual(Object.keys(validateNewService({ repo: "", name: "", cmd: " ", cwd: "..", port: "x" }, repos)).sort(), ["cmd", "cwd", "name", "port", "repo"]);
  assert.match(validateNewService({ ...ok, name: "api" }, repos).name, /同名/, "a name the repository has");
  assert.deepEqual(validateNewService({ ...ok, repo: "ghost" }, repos).repo, "请选择仓库");
  assert.deepEqual(newServiceDef(ok), { launcher: CUSTOM, cmd: "node worker.js" });
  assert.deepEqual(newServiceDef({ ...ok, cmd: "  node w.js ", cwd: "jobs\\a/", port: " 9000 " }), { launcher: CUSTOM, cmd: "node w.js", cwd: "jobs/a", port: 9000 });
});

test("repositories to add: detection stays unless another start method is chosen, names are the ones typed", () => {
  const items = [
    cand("web", "/w", { web: { launcher: "vite", port: 5173 } }),
    cand("tool", "/t", {}),
    cand("renamed", "/r", { web: { launcher: "vite" } }),
    cand("changed", "/c", { web: { launcher: "vite" } }),
    cand("skipped", "/s", { web: { launcher: "vite" } }),
  ];
  items[2].name = "  shop-web ";
  const answers = {
    "/w": { launcher: AUTO, cmd: "", port: "" },
    "/t": { launcher: "fastapi", cmd: "", port: "" },
    "/c": { launcher: CUSTOM, cmd: "node x.js", port: "" },
    "/s": { launcher: SKIP, cmd: "", port: "" },
  };
  const repos = buildRepos(items, answers, LS, { "/t": { launcher: "fastapi", port: 8000 } });
  assert.deepEqual(repos.map((r) => [r.name, r.path]), [["web", "/w"], ["tool", "/t"], ["shop-web", "/r"], ["changed", "/c"]], "skipped ones stay out; the name is the one in the row");
  assert.deepEqual(repos[0].services, { web: { launcher: "vite", port: 5173 } }, "detected services are kept");
  assert.deepEqual(repos[1].services, { api: { launcher: "fastapi", port: 8000 } });
  assert.deepEqual(repos[2].services, { web: { launcher: "vite" } }, "no answer on a recognised repository: detection");
  assert.deepEqual(repos[3].services, { api: { launcher: CUSTOM, cmd: "node x.js" } }, "a recognised repository can be given another start method");
  assert.deepEqual(buildRepos([cand("t", "/t", {})], {}, LS, {}), [], "an unrecognised one without an answer is not added");
});

test("ports that several services of an environment have", () => {
  const svcs = [{ n: "a", port: 5173 }, { n: "b", port: 8080 }, { n: "c", port: 5173 }, { n: "d", port: null }, { n: "e", port: null }];
  assert.deepEqual(portClashes(svcs).map((c) => [c.port, c.services.map((s) => s.n)]), [[5173, ["a", "c"]]]);
  assert.deepEqual(portClashes([]), []);
});

// ---- new environment ----

test("environment names", () => {
  assert.equal(validateEnvName("682-login", []), null);
  assert.equal(validateEnvName("登录_v2", []), null);
  assert.equal(validateEnvName("", []), "请填写工作树名");
  assert.match(validateEnvName("a b", []), /只能包含/);
  assert.match(validateEnvName("a/b", []), /只能包含/);
  assert.match(validateEnvName(".x", []), /不能以/);
  assert.match(validateEnvName("-x", []), /不能以/);
  assert.match(validateEnvName("x".repeat(41), []), /最长/);
  assert.match(validateEnvName("Login", ["login", "main"]), /同名/);
  assert.doesNotMatch(validateEnvName("Login", ["login"], ["old"]), /隐藏/);
  assert.match(validateEnvName("OLD", ["login"], ["old"]), /同名.*隐藏/, "a hidden one has the name too, and cannot be seen");
});

test("the preview shows directory and branch of every ticked repository", () => {
  assert.equal(renderPattern("{repo}_{env}", "web", "682"), "web_682");
  assert.equal(renderPattern("feature/{env}", "web", "682"), "feature/682");
  assert.equal(renderPattern("{env}/{repo}/{env}", "a", "b"), "b/a/b");
  const form = { repos: [], dir_pattern: "{repo}_{env}", branch_pattern: "feature/{env}" };
  assert.deepEqual(envPreview(form, "682", ["web", "api"]), [
    { repo: "web", dir: "web_682", branch: "feature/682" },
    { repo: "api", dir: "api_682", branch: "feature/682" },
  ]);
  assert.equal(envPreview(form, "", ["web"])[0].dir, "web_<工作树名>");
});

// ---- service settings ----

test("service settings: the form round-trips and preserves hidden YAML fields", () => {
  const base = { launcher: "vite", port: 5173, port_env: "VITE_DEV_PORT", wait_for: ["auth/api"], links: [{ env: "A_URL", service: "api/api", auto: true }] };
  const d = draftFromDef(base);
  assert.deepEqual(defFromDraft(d, base), base, "an untouched form changes nothing (and keeps port_env, links, wait_for from YAML)");
  // who decides the port is the form's own choice: `change_port: false` is "the program decides"
  assert.equal(d.owner, "kovra");
  const legacy = { launcher: CUSTOM, cmd: "python run.py", port: 8000, change_port: false };
  assert.equal(draftFromDef(legacy).owner, "program");
  assert.deepEqual(defFromDraft(draftFromDef(legacy), legacy), legacy, "untouched: the program still decides");
  const handed = defFromDraft({ ...draftFromDef(legacy), owner: "kovra" }, legacy);
  assert.equal("change_port" in handed, false, "Kovra assigns: the field goes");
  assert.equal(defFromDraft({ ...d, owner: "program" }, base).change_port, false, "the program decides: stored as change_port: false");
  const stays = { ...legacy, port_env: "P" };
  assert.equal(defFromDraft(draftFromDef(stays), stays).change_port, false, "a variable that was already there does not change the choice");
  assert.equal(defFromDraft(draftFromDef(stays), stays).port_env, "P", "port_env in YAML is preserved untouched");
  // the command is stored only for the custom start method
  const switched = defFromDraft({ ...draftFromDef(legacy), launcher: "fastapi" }, legacy);
  assert.equal(switched.launcher, "fastapi");
  assert.equal("cmd" in switched, false);
  // optional fields come and go
  const rich = defFromDraft({ ...d, script: "dev:local", profile: "dev", env: [{ k: " A ", v: "1" }, { k: "", v: "x" }] }, base);
  assert.equal(rich.script, "dev:local");
  assert.equal(rich.profile, "dev");
  assert.deepEqual(rich.wait_for, ["auth/api"]);
  assert.deepEqual(rich.env, { A: "1" });
  const cleared = defFromDraft({ ...draftFromDef(rich), script: "", profile: "", env: [] }, rich);
  for (const k of ["script", "profile", "env"]) assert.equal(k in cleared, false, k);
  assert.deepEqual(cleared.wait_for, ["auth/api"], "wait_for in YAML is preserved untouched");
});

test("service settings: 「配置文件变动时自动重启」 is off by default, and what it saves", () => {
  const base = { launcher: "fastapi", port: 8000 };
  const d = draftFromDef(base);
  assert.equal(d.restart, false);
  assert.equal("restart_on_change" in defFromDraft(d, base), false, "off: the field stays out of the project file");
  const on = defFromDraft({ ...d, restart: true, restartPatterns: [" .env ", "", ".env.*"] }, base);
  assert.deepEqual(on.restart_on_change, [".env", ".env.*"], "trimmed, empty rows dropped");
  assert.deepEqual(draftFromDef(on).restartPatterns, [".env", ".env.*"]);
  assert.equal(draftFromDef(on).restart, true);
  assert.equal("restart_on_change" in defFromDraft({ ...draftFromDef(on), restart: false, restartPatterns: [] }, on), false, "switched off again");
  // on with nothing to watch is still on (a Vite service the user switched on)
  assert.deepEqual(defFromDraft({ ...d, restart: true, restartPatterns: [] }, base).restart_on_change, []);
  // defaults per launch method
  const launchers = [
    { id: "fastapi", restart_patterns: [".env", ".env.*"] },
    { id: "vite", restart_patterns: [] },
    { id: "spring-boot-maven", restart_patterns: ["src/main/resources/application*.yml", ".env"] },
  ];
  assert.deepEqual(restartDefaults("fastapi", launchers), [".env", ".env.*"]);
  assert.deepEqual(restartDefaults("vite", launchers), []);
  assert.deepEqual(restartDefaults("spring-boot-maven", launchers), ["src/main/resources/application*.yml", ".env"]);
  assert.deepEqual(restartDefaults(CUSTOM, launchers), [".env", ".env.*"]);
  // patterns: relative, literal folders, * only in the name
  for (const ok of [".env", ".env.*", "src/main/resources/application*.yml", "config\\app.env", ""]) assert.equal(restartPatternError(ok), null, ok);
  for (const bad of ["/etc/x", "C:/x/.env", "**/.env", "../.env", "a//b", "src/*/a.yml"]) assert.ok(restartPatternError(bad), bad);
  assert.ok(validateServiceDraft({ ...d, restart: true, restartPatterns: ["**/.env"] }).restart);
  assert.equal(validateServiceDraft({ ...d, restart: false, restartPatterns: ["**/.env"] }).restart, undefined, "not checked while off");
});

test("service settings: validation", () => {
  const ok = draftFromDef({ launcher: "vite", port: 5173 });
  assert.deepEqual(validateServiceDraft(ok), {});
  assert.match(validateServiceDraft({ ...ok, port: "70000" }).port, /端口/);
  assert.match(validateServiceDraft({ ...ok, port: "8o" }).port, /端口/);
  assert.match(validateServiceDraft({ ...ok, launcher: CUSTOM, cmd: " " }).cmd, /命令/);
  const custom = draftFromDef({ launcher: CUSTOM, cmd: "node s.js", port: 3000 });
  assert.deepEqual(validateServiceDraft(custom), {});
  assert.match(validateServiceDraft({ ...ok, env: [{ k: "1BAD", v: "" }] }).env, /变量名/);
  assert.match(validateServiceDraft({ ...ok, env: [{ k: "A", v: "" }, { k: "A", v: "" }] }).env, /重复/);
});

test("texts", () => {
  assert.match(portControlText({ kind: "env", name: "IMAGE_API_PORT" }), /IMAGE_API_PORT/);
  assert.match(portControlText({ kind: "none" }), /没有设置端口变量/);
  assert.match(singleReasonText("port_fixed"), /一次只能跑一份/);
  assert.match(singleReasonText("setting"), /一次只能跑一份/);
  const sx = singleExplain("port_fixed", "服务设置里没有端口环境变量，启动命令里也没有 {{port}}，端口 8000 无法为其它工作树更换");
  assert.match(sx.basis, /端口 8000/);
  assert.match(sx.consequence, /一次只能跑一份/);
  assert.match(sx.fix, /\{\{port\}\}/);
  assert.match(singleExplain("port_fixed", null).basis, /端口固定/, "a general basis when the backend gives none");
  assert.doesNotMatch(singleReasonText("port_fixed"), /写死|run\.py/, "nothing is said about the program's code");
  assert.match(singleExplain("setting").fix, /填一个端口/);
});

test("connection modes: absent means replace; results in words", () => {
  assert.equal(linkMode({}), "replace");
  assert.equal(linkMode({ mode: "append" }), "append");
  assert.deepEqual(Object.values(LINK_MODE_LABEL), ["替换", "追加"]);
  assert.deepEqual(linkResultText({ env: "A", service: "x/y", mode: "replace", state: "same" }), { text: "与项目配置相同，不设置", set: false });
  assert.deepEqual(linkResultText({ env: "A", service: "x/y", mode: "replace", state: "not_in_env" }), { text: "对方服务不在这个工作树里，不设置，按项目配置去连", set: false });
  assert.deepEqual(linkResultText({ env: "A", service: "x/y", mode: "append", state: "set", value: "http://a:1" }), { text: "设置为 http://a:1", set: true });
  assert.match(linkResultText({ env: "A", service: "x/y", mode: "append", state: "no_value" }).text, /不设置/);
  assert.match(linkResultText({ env: "A", service: "x/y", mode: "replace", state: "no_port" }).text, /没有端口/);
  // the form keeps the mode through editing
  const def = { launcher: "custom", cmd: "x", links: [{ env: "A", service: "x/y", mode: "append", auto: true }, { env: "B", service: "x/z" }] };
  const out = defFromDraft(draftFromDef(def), def);
  assert.deepEqual(out.links.map((l) => linkMode(l)), ["append", "replace"]);
});

// ---- status ----

const rt = (status, blocked_by = null) => ({ status, blocked_by });
test("environment status counts the environment's own services only", () => {
  assert.equal(aggregateStatus([]), "stopped");
  assert.equal(aggregateStatus([rt("not_started"), rt("stopped")]), "stopped");
  assert.equal(aggregateStatus([rt("running"), rt("running")]), "running");
  assert.equal(aggregateStatus([rt("running"), rt("starting")]), "partial");
  assert.equal(aggregateStatus([rt("running"), rt("crashed")]), "crashed");
  assert.equal(aggregateStatus([rt("not_started", "a/b")]), "crashed");
});

test("service rows: labels, repositories in and out of the environment, frontend, port range", () => {
  const svc = (repo, service, o = {}) => ({ key: `p::e::${repo}/${service}`, repo, service, url: null, port: null, ...o });
  const rows = [svc("web", "web", { port: 5183, url: "http://localhost:5183" }), svc("api", "api", { port: 8001, url: "http://localhost:8001" }), svc("api", "worker")];
  assert.equal(serviceLabel(rows[0], rows), "web");
  assert.equal(serviceLabel(rows[1], rows), "api · api", "two services in a repository: repo · service");
  assert.equal(frontendService(rows)?.repo, "web", "no category known: the name decides");
  const cat = [svc("app", "app", { url: "http://localhost:8001", category: "backend" }), svc("portal", "portal", { url: "http://localhost:5173", category: "frontend" })];
  assert.equal(frontendService(cat)?.repo, "portal", "the preset's category wins over names");
  assert.equal(frontendService([svc("web", "web", { url: "http://localhost:1", category: "backend" }), svc("shop", "shop", { url: "http://localhost:2", category: "backend" })])?.repo, "shop", "a backend is not picked by its name");
  assert.equal(portRange(rows), "5183–8001");
  assert.equal(portRange([svc("a", "a", { port: 8011 }), svc("b", "b", { port: 5183 })]), "5183–8011");
  const env = {
    members: [
      { repo: "web", worktree: "/w" },
      { repo: "api", worktree: null },
      { repo: "auth", worktree: "/a" },
    ],
  };
  assert.deepEqual(ownRepos(env), ["web", "auth"]);
  assert.deepEqual(absentRepos(env), ["api"]);
});

// ---- display names: the prefix the repositories share is left out ----

test("display names: the shared prefix goes, short remainders stay, several services of a repository are told apart", async () => {
  const { commonPrefix, shortRepo, displayName, fullName } = await import("../src/lib/status.ts");
  const svc = (repo, service = "api") => ({ repo, service });
  const long = [svc("acme_studio_web", "web"), svc("acme_studio_media_api"), svc("acme_studio_media_api", "worker")];
  assert.equal(commonPrefix(long.map((s) => s.repo)), "acme_studio_");
  assert.equal(displayName(long[0], long), "web");
  assert.equal(displayName(long[1], long), "media_api · api", "the repository runs two services");
  assert.equal(displayName(long[2], long), "media_api · worker");
  assert.equal(fullName(long[1], long), "acme_studio_media_api · api", "the hover text is the whole name");
  // a repository without the prefix keeps its name, and the prefix is the one most repositories share
  const mixed = [svc("acme_studio_web", "web"), svc("acme_studio_media_api"), svc("auth")];
  assert.equal(commonPrefix(mixed.map((s) => s.repo)), "acme_studio_");
  assert.deepEqual(mixed.map((s) => displayName(s, mixed)), ["web", "media_api", "auth"]);
  // fewer than three characters left: the name stays whole
  assert.equal(shortRepo("acme_studio_ui", "acme_studio_"), "acme_studio_ui");
  assert.equal(shortRepo("acme_studio_web", "acme_studio_"), "web");
  // no shared prefix, one repository, prefixes that do not end at a separator
  assert.equal(commonPrefix(["web", "api", "auth"]), "");
  assert.equal(commonPrefix(["only"]), "");
  assert.equal(commonPrefix(["webshop", "webserver"]), "", "`web` is not a prefix that ends at a separator");
  assert.equal(commonPrefix(["shop-web", "shop-api", "other"]), "shop-");
});

test("the command a service runs: the one typed by hand, else Kovra's", async () => {
  const { currentCommand, stateWord } = await import("../src/lib/status.ts");
  assert.equal(currentCommand({ custom_command: null, default_command: "npm run dev" }), "npm run dev");
  assert.equal(currentCommand({ custom_command: "npm run dev -- --host", default_command: "npm run dev" }), "npm run dev -- --host");
  assert.equal(stateWord({ status: "not_started", exit_code: null }), "未启动");
  assert.equal(stateWord({ status: "starting", exit_code: null }), "启动中");
  assert.equal(stateWord({ status: "running", exit_code: null }), "运行中");
  assert.equal(stateWord({ status: "stopped", exit_code: null }), "已停止");
  assert.equal(stateWord({ status: "stopped", exit_code: 1 }), "已退出（1）");
  assert.equal(stateWord({ status: "crashed", exit_code: 1 }), "已崩溃");
});

// ---- terminal output: a snapshot of what was printed, then the live events after it ----

test("a terminal's snapshot and the events that follow it are joined without a gap or a repeat", async () => {
  const { newPart } = await import("../src/lib/termjoin.ts");
  // the snapshot ends at 10: a chunk that ended before it is there already, one that straddles it brings the rest, a later one is whole
  assert.equal(newPart("abcde", 5, 10), null);
  assert.equal(newPart("abcde", 10, 10), null, "ends exactly where the snapshot ends");
  assert.equal(newPart("abcdefgh", 12, 10), "gh", "starts at 4, the snapshot has up to 10");
  assert.equal(newPart("xyz", 13, 10), "xyz");
  // characters outside the basic plane count as two units, as the backend counts them
  const rocket = "\u{1F680}ab";
  assert.equal(rocket.length, 4);
  assert.equal(newPart(rocket, 14, 12), "ab");
});

// ---- the record of a service's terminal: the last error line (the cards, the crash toast) ----

const LL = (seq, text) => ({ seq, ts_ms: 1000 + seq, text });

test("lines are appended once; a seq that is already known is ignored", () => {
  const s = new LogStore();
  s.append("k", [LL(1, "start"), LL(2, "other")]);
  s.append("k", [LL(2, "again"), LL(3, "done")]);
  assert.deepEqual(s.lines("k").map((e) => e.text), ["start", "other", "done"]);
  s.clear("k");
  assert.equal(s.lines("k").length, 0);
});

test("colour codes are not part of the text, errors are told by their words and a stack trace belongs together", () => {
  const s = new LogStore();
  s.append("k", [LL(1, "all fine"), LL(2, "\u001b[31mERROR\u001b[0m boom"), LL(3, "  at x (a.js:1:1)"), LL(4, "[10:00:00] INFO ok again"), LL(5, "[10:00:00] ERROR second"), LL(6, "npm WARN deprecated x")]);
  assert.deepEqual(s.lines("k").map((e) => e.level), [null, "error", "error", null, "error", "warn"]);
  assert.equal(s.lines("k")[1].text, "ERROR boom");
  s.append("k", [LL(7, "Traceback (most recent call last):")]);
  assert.equal(s.lastError("k")?.text.includes("Traceback"), true);
});

test("the lower-case ways tools report errors and warnings, and a bare Error: with its stack", async () => {
  const { classify } = await import("../src/lib/logmodel.ts");
  const run = (lines) => {
    let prev = null;
    return lines.map((l) => (prev = classify(l, prev)));
  };
  // vite's proxy error, repeated: the message, the exception and its stack are errors; the empty line ends the block
  assert.deepEqual(
    run(["13:27:39 [vite] ws proxy error:", "Error: connect ECONNREFUSED 127.0.0.1:8001", "    at TCPConnectWrap.afterConnect [as oncomplete] (node:net:2021:16) (x65)", "", "13:28:00 [vite] hmr update /src/App.vue", "  ➜  Local:   http://localhost:5174/"]),
    ["error", "error", "error", null, null, null],
  );
  for (const l of ["npm ERR! code ELIFECYCLE", "[error] something broke", "src/a.ts(3,1): error TS2304: Cannot find name", "Failed to compile.", "TypeError: x is undefined", "Uncaught Error: boom", "java.io.IOException: closed"])
    assert.equal(classify(l, null), "error", l);
  // the ways the tools of other languages say it (the same list as in src-tauri/src/agentapi/logclass.rs)
  for (const l of [
    '{"level":"error","ts":1735100000.1,"caller":"db/pool.go:41","msg":"connect failed"}',
    '{"level":50,"time":1735100000000,"pid":7,"msg":"boom"}',
    '{"severity":"ERROR","message":"boom"}',
    "time=2026-12-25T10:00:00Z level=error msg=\"boom\"",
    "error[E0382]: borrow of moved value: `x`",
    "thread 'main' panicked at src/main.rs:4:5:",
    "thread 'main' (12) panicked at src/main.rs:4:5:",
    "fail: Microsoft.EntityFrameworkCore.Database.Command[20102]",
    "Unhandled exception. System.InvalidOperationException: Sequence contains no elements",
    "app/models/cart.rb:12:in 'total': undefined method 'sum' for nil (NoMethodError)",
    "NoMethodError (undefined method 'sum' for nil:NilClass):",
    "** (MatchError) no match of right hand side value: {:error, :enoent}",
    "Exception in thread \"main\" java.lang.NullPointerException",
    "panic: runtime error: index out of range [3] with length 3",
    "goroutine 1 [running]:",
    "FAILED tests/test_cart.py::test_total - AssertionError: assert 3 == 4",
    "E       assert 3 == 4",
    "--- FAIL: TestTotal (0.00s)",
    "make: *** [Makefile:4: run] Error 1",
    "E1225 10:00:00.000000    1 controller.go:114] sync failed",
    "Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'x'",
    "[nodemon] app crashed - waiting for file changes before starting...",
    "> Task :compileJava FAILED",
    "api-1  | Error: connect ECONNREFUSED 127.0.0.1:5432",
  ])
    assert.equal(classify(l, null), "error", l);
  for (const l of [
    "✓ handles error: missing token (3 ms)",
    "GET /api/errors?level=error: 200",
    '{"level":"info","msg":"0 ERROR rows"}',
    '{"level":30,"msg":"retry after ERROR"}',
    "level=info msg=\"last ERROR was cleared\"",
    "Tests: 0 failed, 12 passed",
    "info: Microsoft.Hosting.Lifetime[14]",
  ])
    assert.equal(classify(l, null), null, l);
  for (const l of ["warning: LF will be replaced by CRLF", "[warn] slow request", "(!) [WARNING] Some chunks are larger"]) assert.equal(classify(l, null), "warn", l);
  // what only looks like it
  for (const l of ["Found 0 errors. Watching for file changes.", "0 errors, 0 warnings", "src/components/ErrorBoundary.tsx updated", "error-handler.js 2 kB", "page reload src/errors.ts"])
    assert.equal(classify(l, null), null, l);
});

test("a new run starts from nothing: errors of the run before are old news, the terminal keeps its history", () => {
  const s = new LogStore();
  s.append("k", [LL(1, "ERROR first run failed"), LL(2, "[10:00:00] INFO ok")]);
  assert.equal(s.lastError("k")?.text, "ERROR first run failed");
  s.startRun("k");
  assert.equal(s.lastError("k"), undefined, "nothing of this run yet");
  assert.equal(s.lines("k").length, 2, "the lines are still there");
  s.append("k", [LL(3, "ERROR second run failed")]);
  assert.equal(s.lastError("k")?.text, "ERROR second run failed");
});

test("the buffer keeps the last 10000 lines", () => {
  const s = new LogStore();
  s.append("k", Array.from({ length: 10_050 }, (_, i) => LL(i + 1, `l${i}`)));
  assert.equal(s.lines("k").length, 10_000);
  assert.equal(s.lines("k")[0].text, "l50");
});

// ---- branches and the source panel ----

const mem = (repo, worktree, branch, extra = {}) => ({ repo, worktree, branch, switching: false, ...extra });
const svc = (repo, service, o = {}) => ({ repo, service, branch: null, worktree: "", status: "stopped", ...o });

test("source rows: main directory, own worktree, repository not in the environment", async () => {
  const { sourceRows, branchSummary } = await import("../src/lib/project.ts");
  const env = {
    is_main: false,
    members: [
      mem("web", "C:\\code\\web_682", "feature/682"),
      mem("api", null, null),
      mem("auth", "C:\\code\\auth_x", "x"),
    ],
    services: [svc("web", "web", { worktree: "C:\\code\\web_682", branch: "feature/682", status: "running" })],
  };
  const rows = sourceRows(env);
  assert.deepEqual(rows.map((r) => [r.repo, r.kind, r.dir, r.branch, r.switchable]), [
    ["web", "worktree", "web_682", "feature/682", true],
    ["api", "absent", "不在这个工作树里", null, false],
    ["auth", "worktree", "auth_x", "x", true],
  ]);
  assert.deepEqual(rows[0].running, ["web/web"]);
  assert.equal(rows[1].path, null);
  // the sidebar line: repositories that are not in the environment do not count
  assert.deepEqual(branchSummary(env), { text: "feature/682", more: 1, all: "web：feature/682\nauth：x" });

  const main = {
    is_main: true,
    members: [mem("web", "C:\\code\\web", "fix/1"), mem("api", "C:\\code\\api", null)],
    services: [svc("web", "web"), svc("api", "api", { status: "starting" })],
  };
  const m = sourceRows(main);
  assert.deepEqual(m.map((r) => [r.kind, r.dir, r.switchable]), [["main", "主目录", true], ["main", "主目录", true]]);
  assert.deepEqual(m[1].running, ["api/api"], "starting counts as running: a switch restarts it");
  // not all on one branch: the first repository's branch and how many others are elsewhere
  assert.deepEqual(branchSummary(main), { text: "fix/1", more: 1, all: "web：fix/1\napi：(detached)" });
  const same = { ...main, members: [mem("web", "C:\\code\\web", "dev"), mem("api", "C:\\code\\api", "dev"), mem("auth", "C:\\code\\auth", "x")] };
  assert.equal(branchSummary(same).more, 1, "two of three agree with the first: one is elsewhere");
  assert.equal(branchSummary({ ...env, members: [mem("api", null, null)], services: [] }).text, "没有工作树");
});

test("source rows: a directory Kovra is switching is flagged", async () => {
  const { sourceRows } = await import("../src/lib/project.ts");
  const env = { is_main: false, members: [mem("web", "C:\\w", "a", { switching: true })], services: [svc("web", "web")] };
  assert.equal(sourceRows(env)[0].switching, true);
});

test("branch names: the checks made before asking git", async () => {
  const { validateBranchName } = await import("../src/lib/project.ts");
  assert.equal(validateBranchName("feature/682-export", ["main"]), null);
  assert.match(validateBranchName("", []), /请填写/);
  assert.match(validateBranchName("a b", []), /空格/);
  assert.match(validateBranchName(" a", []), /空格/);
  for (const bad of ["a..b", "a~1", "a^", "a:b", "a?", "a*", "a[", "a\\b", "-x", "x/", "x.", "x.lock", "a//b", "@", "HEAD", "a@{1}"]) {
    assert.ok(validateBranchName(bad, []), `${bad} is refused`);
  }
  assert.match(validateBranchName("main", ["main"]), /已经有名为 main/);
});

test("branch search and the texts of the drop-down", async () => {
  const { filterBranches, usedInText, dirtySummary, dirName } = await import("../src/lib/project.ts");
  const list = [{ name: "main" }, { name: "feature/Pay-Page" }, { name: "origin/feature/export" }];
  assert.deepEqual(filterBranches(list, "pay").map((b) => b.name), ["feature/Pay-Page"]);
  assert.deepEqual(filterBranches(list, "FEATURE").length, 2);
  assert.equal(filterBranches(list, "  ").length, 3);
  assert.equal(filterBranches(list, "zzz").length, 0);
  assert.equal(usedInText("web_682"), "已在 web_682 中使用");
  assert.equal(usedInText("主目录"), "已在 主目录 中使用");
  assert.equal(dirName("C:\\code\\web_682\\"), "web_682");
  assert.equal(dirName("/home/me/web_1"), "web_1");
  assert.equal(dirtySummary([" M a.ts", "?? b.md"]), "2 处（1 个已跟踪文件，1 个未跟踪文件）");
  assert.equal(dirtySummary(["?? b.md"]), "1 个未跟踪的新文件");
  assert.equal(dirtySummary([" M a", "A  b"]), "2 处");
  assert.equal(dirtySummary([]), "没有");
});

test("the default copy list includes .env", async () => {
  const { DEFAULT_SETTINGS } = await import("../src/lib/project.ts");
  assert.deepEqual(DEFAULT_SETTINGS.copy_files, [".env", ".env.*", "application-local.*", "config.local.*", "local.settings.json"]);
});


// ---- sidebar words, runs of commands, the command palette ----

test("sidebar: dots and meta of an environment, the line of a crash", async () => {
  const { envTone, envMeta, serviceTone, crashLine, ago, longUptime, shortUptime, shellShort } = await import("../src/lib/status.ts");
  const r = (status, extra = {}) => ({ status, blocked_by: null, ...extra });
  assert.equal(envTone({ services: [r("running"), r("running"), r("running")] }), "ok");
  assert.equal(envTone({ services: [r("running"), r("stopped")] }), "warn", "some running: yellow");
  assert.equal(envTone({ services: [r("running"), r("starting")] }), "run", "starting: the pulsing dot");
  assert.equal(envTone({ services: [r("running"), r("crashed")] }), "bad");
  assert.equal(envTone({ services: [r("running"), r("stopped", { blocked_by: "a/b" })] }), "bad", "a service that waits for a crashed one counts as a crash");
  assert.equal(envTone({ services: [r("stopped"), r("not_started")] }), "idle");
  assert.equal(envTone({ services: [] }), "idle", "an environment without services has nothing running");
  assert.equal(envTone({ services: [r("stopped")] }, "starting"), "run", "a click that is being carried out");
  assert.equal(envMeta({ services: [r("running"), r("running"), r("running")] }), "3/3");
  assert.equal(envMeta({ services: [] }), "未运行");
  assert.equal(envMeta({ services: [r("running"), r("crashed")] }), "1/2");
  assert.equal(envMeta({ services: [r("starting"), r("running")] }), "启动中");
  assert.equal(envMeta({ services: [r("stopped"), r("not_started")] }), "未运行");
  assert.equal(serviceTone("running"), "ok");
  assert.equal(serviceTone("crashed"), "bad");
  assert.equal(serviceTone("stopped"), "idle");
  assert.equal(serviceTone("running", "restarting"), "run");
  assert.equal(serviceTone("running", "stopping"), "run");
  const now = 1_000_000_000_000;
  assert.equal(ago(now - 20_000, now), "刚刚");
  assert.equal(ago(now - 120_000, now), "2 分钟前");
  assert.equal(ago(now - 3 * 3600_000, now), "3 小时前");
  assert.equal(ago(now - 2 * 86400_000, now), "2 天前");
  assert.equal(crashLine({ exit_code: 1, exited_at_ms: now - 120_000 }, now), "退出 1 · 2 分钟前");
  assert.equal(crashLine({ exit_code: null, exited_at_ms: now - 120_000 }, now), "已退出 · 2 分钟前", "cmd does not tell the exit code");
  assert.equal(crashLine({ exit_code: null, exited_at_ms: null }, now), "已退出");
  assert.equal(longUptime(now - (2 * 3600 + 14 * 60 + 8) * 1000, now), "2:14:08");
  assert.equal(shortUptime(now - 12_000, now), "00:12");
  assert.equal(shortUptime(now - 3725_000, now), "1:02:05");
  assert.equal(shellShort("git-bash"), "bash");
  assert.equal(shellShort("pwsh"), "pwsh");
});

test("runs of commands: state, label, how long it took", async () => {
  const { runState, runLabel, isInterrupt, duration } = await import("../src/lib/runs.ts");
  const at = new Date(2026, 10, 19, 10, 41, 5).getTime();
  assert.equal(runState({ end: null }), "run");
  assert.equal(runState({ end: { code: 0, at: null } }), "ok");
  assert.equal(runState({ end: { code: 1, at: null } }), "bad");
  assert.equal(runState({ end: { code: -1073741510, at: null } }), "stop", "Ctrl+C (STATUS_CONTROL_C_EXIT) is a stop, not a failure");
  assert.equal(runState({ end: { code: 130, at: null } }), "stop");
  assert.equal(runState({ end: { code: null, at: null } }), "stop", "the shell did not say how it ended");
  assert.equal(runState({ end: { code: 1, at: null }, stopped: true }), "stop", "npm exits with 1 on Ctrl+C: Kovra knows it was stopped");
  assert.equal(runState({ end: { code: 0, at: null }, stopped: true }), "ok");
  assert.equal(runState({ end: { code: 1, at: null }, stopped: false }), "bad");
  assert.ok(isInterrupt(3221225786));
  assert.ok(!isInterrupt(2));
  assert.deepEqual(runLabel({ at, end: null }, "service"), { start: "10:41", end: "" });
  assert.deepEqual(runLabel({ at, end: { code: 0, at: at + 38 * 60_000 } }, "service"), { start: "10:41", end: "✓ 正常停止 · 38 分钟" });
  assert.deepEqual(runLabel({ at, end: { code: 0, at: at + 2000 } }, "shell"), { start: "10:41", end: "✓ 完成 · 2 秒" });
  assert.deepEqual(runLabel({ at, end: { code: 1, at: at + 1000 } }, "service"), { start: "10:41", end: "✕ 退出 1" });
  assert.deepEqual(runLabel({ at, end: { code: -1073741510, at: at + 61_000 } }, "service"), { start: "10:41", end: "■ 已停止 · 1 分钟" });
  assert.deepEqual(runLabel({ at: null, end: { code: 0, at: null } }, "service"), { start: "", end: "✓ 正常停止" }, "a run from the history has no time");
  assert.equal(duration(300), "不到 1 秒");
  assert.equal(duration(65 * 60_000), "1 小时 5 分钟");
  assert.equal(duration(2 * 3600_000), "2 小时");
});

test("command palette: fuzzy matching, recent first, at most 20 remembered", async () => {
  const { matchScore, rank, pushRecent, loadRecent, saveRecent, RECENT_MAX, RECENT_KEY } = await import("../src/lib/palette.ts");
  assert.ok(matchScore("重启 we", "重启 684-refund / web") != null, "words in order, with a space between");
  assert.ok(matchScore("rs web", "Restart 684 / web") != null, "letters in order");
  assert.equal(matchScore("zzz", "重启 web"), null);
  assert.equal(matchScore("web 重启", "重启 web") != null, true, "words may come in any order");
  assert.ok(matchScore("web", "打开 web") > matchScore("web", "打开 一个很长很长的名字 web"), "a match near the start scores higher");
  assert.equal(matchScore("", "x"), 0);
  assert.ok(matchScore("WEB", "web") != null, "case does not matter");
  const items = [
    { id: "a", label: "启动 主目录 / web" },
    { id: "b", label: "重启 主目录 / web" },
    { id: "c", label: "重启 684 / web" },
    { id: "d", label: "新建工作树" },
  ];
  assert.deepEqual(rank(items, "重启", []).map((i) => i.id), ["b", "c"]);
  assert.deepEqual(rank(items, "重启", ["c"]).map((i) => i.id), ["c", "b"], "what was used last comes first");
  assert.deepEqual(rank(items, "", ["d", "a"]).map((i) => i.id), ["d", "a", "b", "c"], "no query: recent first, the rest as listed");
  assert.deepEqual(pushRecent(["x", "y"], "y"), ["y", "x"]);
  const many = Array.from({ length: 25 }, (_, i) => `c${i}`).reduce((l, id) => pushRecent(l, id), []);
  assert.equal(many.length, RECENT_MAX);
  assert.equal(RECENT_MAX, 20);
  assert.equal(many[0], "c24");
  const store = new Map();
  const ls = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) };
  saveRecent(ls, many);
  assert.deepEqual(loadRecent(ls), many);
  store.set(RECENT_KEY, "not json");
  assert.deepEqual(loadRecent(ls), [], "a broken entry is ignored");
  assert.deepEqual(loadRecent(null), []);
});

test("variables table: names of extra variables are checked, an empty list drops the key", async () => {
  const { validateVarName, withEnv } = await import("../src/lib/project.ts");
  assert.equal(validateVarName("API_URL", ["PORT"]), null);
  assert.match(validateVarName("", []), /不能为空/);
  assert.match(validateVarName("a b", []), /字母、数字和下划线/);
  assert.match(validateVarName("1A", []), /字母、数字和下划线/);
  assert.match(validateVarName("PORT", ["PORT"]), /已经有变量 PORT/);
  assert.deepEqual(withEnv({ launcher: "vite", env: { A: "1" } }, { A: "1", B: "2" }).env, { A: "1", B: "2" });
  assert.equal("env" in withEnv({ launcher: "vite", env: { A: "1" } }, {}), false);
});

// ---- the tabs of a service's extra terminals ----
test("extra terminal tabs: the shell's name, numbered from the second of the same name on", async () => {
  const { termTitles } = await import("../src/lib/status.ts");
  assert.deepEqual(termTitles([]), []);
  assert.deepEqual(termTitles(["pwsh"]), ["pwsh"]);
  assert.deepEqual(termTitles(["pwsh", "cmd", "pwsh", "pwsh", "bash", "cmd"]), ["pwsh", "cmd", "pwsh 2", "pwsh 3", "bash", "cmd 2"]);
  // closing the first one: the one that was second is the only one of its name now
  assert.deepEqual(termTitles(["cmd", "pwsh"]), ["cmd", "pwsh"]);
});

// ---- external processes ----

import { actorOf, appearedTitle, dirText, extBadge, extCounts, extTag, inFilter, killQuestion, matchesQuery, memText, portQuery, shortCmd, spanText, treeText } from "../src/lib/external.ts";
import { envMeta, envTone, serviceTone, shownStatus } from "../src/lib/status.ts";

const proc = (o = {}) => ({
  pid: 100,
  created_at: 1,
  name: "node.exe",
  exe: null,
  cmdline: "node vite.js --port 5180",
  cwd: null,
  unreadable: false,
  project_id: "p",
  ports: [5180],
  ghost: false,
  ghost_reason: null,
  services: [],
  dir: { repo: "web", path: "/x/web", worktree: null },
  source: "VS Code 终端",
  source_kind: "vscode",
  tree: [{ pid: 100, name: "node.exe", created_at: 1, mem: 1048576 * 100 }],
  mem: 1048576 * 100,
  appeared: false,
  ...o,
});
const extSvc = { key: "p::main::api/api", env: "main", env_name: "主目录", service: "api/api", repo: "api", port: 8001 };

test("external: ghosts holding a service port count in both 占用服务端口 and 幽灵 so 幽灵 matches 结束所有幽灵进程", () => {
  const port = proc({ pid: 1, services: [extSvc] });
  const portGhost = proc({ pid: 2, services: [extSvc], ghost: true });
  const ghost = proc({ pid: 3, ghost: true });
  const bg = proc({ pid: 4 });
  const all = [port, portGhost, ghost, bg];
  assert.deepEqual(extCounts(all), { all: 4, port: 2, ghost: 2, bg: 1 });
  assert.ok(inFilter(portGhost, "port") && inFilter(portGhost, "ghost") && !inFilter(portGhost, "bg"), "a ghost that holds a service port matches both port and ghost");
  assert.ok(inFilter(port, "port") && !inFilter(port, "ghost") && !inFilter(port, "bg"));
  assert.ok(!inFilter(ghost, "port") && inFilter(ghost, "ghost") && !inFilter(ghost, "bg"));
  assert.ok(!inFilter(bg, "port") && !inFilter(bg, "ghost") && inFilter(bg, "bg"));
});

test("external: the search box finds ports exactly, and pids, names, commands, repositories and sources", () => {
  const p = proc({ pid: 30412, ports: [5180, 51800], services: [extSvc] });
  assert.ok(matchesQuery(p, ""));
  assert.ok(matchesQuery(p, "5180"), "a port");
  assert.ok(!matchesQuery(p, "518"), "a number is a whole port, not a part of one");
  assert.ok(matchesQuery(p, "30412") && matchesQuery(p, "3041"), "a pid, or part of it");
  assert.ok(matchesQuery(p, "NODE"), "the name, any case");
  assert.ok(matchesQuery(p, "vite --port"), "words of the command, in any order");
  assert.ok(matchesQuery(p, "web 5180"), "words together");
  assert.ok(matchesQuery(p, "vs code") && matchesQuery(p, "api/api"));
  assert.ok(!matchesQuery(p, "java"));
  assert.ok(!matchesQuery(proc({ cmdline: null }), "vite"), "no command line to look in");
});

test("external: a plain number is a port to look up", () => {
  assert.equal(portQuery("3306"), 3306);
  assert.equal(portQuery(" 8001 "), 8001);
  for (const bad of ["", "0", "65536", "123456", "80a", "web", "-1", "80 81"]) assert.equal(portQuery(bad), null, bad);
});

test("external: the badge is red for ghosts and port holders, grey for background processes, and absent for none", () => {
  assert.deepEqual(extBadge([]), { n: 0, tone: null });
  assert.deepEqual(extBadge([proc()]), { n: 1, tone: "mute" });
  assert.deepEqual(extBadge([proc(), proc({ ghost: true })]), { n: 2, tone: "bad" });
  assert.deepEqual(extBadge([proc({ services: [extSvc] })]), { n: 1, tone: "bad" });
});

test("external: times, memory, who started it", () => {
  const now = 10 * 86_400_000;
  assert.equal(spanText(now - 20_000, now), "不到 1 分钟");
  assert.equal(spanText(now - 25 * 60_000, now), "25 分钟");
  assert.equal(spanText(now - 3 * 3600_000, now), "3 小时");
  assert.equal(spanText(now - 2 * 86_400_000, now), "2 天");
  assert.equal(memText(186 * 1048576), "186 MB");
  assert.equal(memText(100), "1 MB");
  assert.equal(memText(1.5 * 1024 * 1048576), "1.5 GB");
  assert.equal(actorOf("claude", "x"), "Claude Code");
  assert.equal(actorOf("orphan", "父进程已退出"), "父进程已退出");
  assert.equal(actorOf("other", "supervisor.exe"), "supervisor.exe");
  assert.equal(appearedTitle("claude", "", "image_api"), "Claude Code 在后台启动了 image_api");
  assert.equal(appearedTitle("codex", "", "image_api"), "Codex 在后台启动了 image_api");
  assert.equal(appearedTitle("vscode", "", "web"), "VS Code 终端里启动了 web");
  assert.equal(appearedTitle("orphan", "", "web"), "外部进程占用了 web 的端口");
});

test("external: the question before ending a process says how many go with it, and what an AI tool will see", () => {
  const two = [{ pid: 1, name: "a", created_at: 1, mem: 1 }, { pid: 2, name: "b", created_at: 1, mem: 1 }, { pid: 3, name: "c", created_at: 1, mem: 1 }];
  const q = killQuestion({ name: "python.exe", pid: 12840, tree: two, source_kind: "claude", source: "Claude Code 后台终端" });
  assert.equal(q.title, "结束 python.exe（12840）？");
  assert.equal(q.count, 3);
  assert.equal(q.body, "将一并结束它的 2 个子进程。由 Claude Code 启动，结束后其命令会中断。");
  const lone = killQuestion({ name: "java.exe", pid: 5, tree: two.slice(0, 1), source_kind: "vscode", source: "VS Code 终端" });
  assert.equal(lone.count, 1);
  assert.equal(lone.body, "仅结束该进程（无子进程）。");
});

test("external: tags, directories, the tree and short command lines", () => {
  const name = (s) => s.repo;
  assert.deepEqual(extTag(proc({ services: [extSvc] }), name), { text: "占用 api 端口", tone: "port" });
  assert.deepEqual(extTag(proc({ services: [extSvc, { ...extSvc, key: "k2", repo: "web" }] }), name), { text: "占用 api 等 2 个服务 端口", tone: "port" });
  assert.deepEqual(extTag(proc({ ghost: true }), name), { text: "幽灵", tone: "ghost" });
  assert.deepEqual(extTag(proc(), name), { text: "后台运行", tone: "mute" });
  assert.equal(dirText(proc(), (r) => r), "web（主目录）");
  assert.equal(dirText(proc({ dir: { repo: "acme_web", path: "x", worktree: "682-login" } }), (r) => r.replace("acme_", "")), "web · 682-login 工作树");
  assert.equal(dirText(proc({ dir: null }), (r) => r), null);
  const t = (pid, n) => ({ pid, name: n, created_at: 1, mem: 1 });
  assert.equal(treeText([t(1, "node.exe"), t(2, "esbuild.exe")]), "node.exe 1 → esbuild.exe 2");
  assert.equal(treeText([t(1, "a")]), "a 1");
  assert.equal(treeText([t(1, "a"), t(2, "b"), t(3, "c")], 1), "a 1 → b 2等 2 个");
  assert.equal(shortCmd(String.raw`"C:\Program Files\nodejs\node.exe" node_modules/vite/bin/vite.js --port 5180`), "node node_modules/vite/bin/vite.js --port 5180");
  assert.equal(shortCmd(String.raw`C:\Python312\python.exe run.py`), "python run.py");
  assert.equal(shortCmd("/usr/bin/python3 run.py"), "python3 run.py");
  assert.equal(shortCmd("python run.py --reload"), "python run.py --reload");
  assert.equal(shortCmd("java -jar target/x.jar"), "java -jar target/x.jar");
});

test("external: a service that an external process runs counts as running in its environment", () => {
  const s = (status, extra = {}) => ({ status, blocked_by: null, ...extra });
  assert.equal(aggregateStatus([s("external"), s("running")]), "running");
  assert.equal(aggregateStatus([s("external"), s("not_started")]), "partial");
  assert.equal(envMeta({ services: [s("external"), s("not_started")] }), "1/2");
  assert.equal(envTone({ services: [s("external"), s("external")] }), "ok");
  assert.equal(envTone({ services: [s("external"), s("stopped")] }), "warn");
  assert.equal(serviceTone("external"), "ext");
  assert.deepEqual(shownStatus("external"), { status: "external", label: "外部运行中" });
  assert.equal(shownStatus("external", "starting").label, "启动中", "taking it over shows as starting");
});

test("the lines of a service: a new array after every change, the same one until then", () => {
  const s = new LogStore();
  const line = (seq, text = `line ${seq}`) => ({ seq, ts_ms: seq, text });
  assert.equal(s.lines("k"), s.lines("k"), "also for a service that has printed nothing");
  s.load("k", [line(1)]);
  const a = s.lines("k");
  assert.equal(s.lines("k"), a, "nothing new: the same array");
  s.append("k", [line(2), line(3)]);
  const b = s.lines("k");
  assert.notEqual(b, a, "new lines: a new array (React compares the arrays)");
  assert.deepEqual([a.length, b.length], [1, 3], "and the one that was handed out before stays as it was");
  assert.equal(b[0], a[0], "the entries themselves are kept");
  s.append("k", [line(3)]);
  assert.equal(s.lines("k"), b, "a batch that was there already changes nothing");
  s.append("other", [line(1)]);
  assert.equal(s.lines("k"), b, "another service printed: nothing new here");
  s.clear("k");
  assert.equal(s.lines("k").length, 0);
  // the oldest lines go when the list is full
  s.cap = 2;
  s.append("k", [line(4), line(5), line(6)]);
  assert.deepEqual(s.lines("k").map((e) => e.seq), [5, 6]);
});

test("input methods: which key presses are theirs", () => {
  const key = (over) => ({ key: "Enter", keyCode: 13, isComposing: false, timeStamp: 1000, ...over });
  assert.equal(isImeKey(key({}), -Infinity), false, "a plain Enter");
  assert.equal(isImeKey(key({ isComposing: true }), -Infinity), true, "while something is being composed");
  assert.equal(isImeKey(key({ keyCode: 229 }), -Infinity), true, "WebKit: the composition is over, the key code still says so");
  assert.equal(isImeKey(key({}), 995), true, "the Enter that ended the composition a moment ago");
  assert.equal(isImeKey(key({}), 1003), true, "(it may have been pressed before the end was reported)");
  assert.equal(isImeKey(key({}), 900), false, "the next Enter");
  assert.equal(isImeKey(key({ key: "a", keyCode: 65 }), 995), false, "another key right after it is typed");
});

test("adding a project: folders with the same name get names that are free", () => {
  const twin = (path) => ({ path, name: "server", checked: true, inspection: { name: "server", path, kind: "vite", worktrees: [], matched: {}, services: { web: { launcher: "vite" } } } });
  const { list, renamed } = nameFound([twin("/a/server"), twin("/b/server")], []);
  assert.equal(renamed, true);
  assert.deepEqual(buildProjectDraft("Shop", list, {}, [], {}).repos.map((r) => r.name), ["server", "server-2"]);
  // picked later: the ones that are in the list keep their names, also one the user typed
  const named = [{ ...list[0], name: "server-2" }];
  assert.deepEqual(nameFound([named[0], twin("/c/server"), twin("/d/server")], named).list.map((c) => c.name), ["server-2", "server", "server-3"]);
  assert.equal(nameFound([twin("/a/server")], []).renamed, false);
  assert.deepEqual(nameFound([twin("/a/server")], [], ["Server"]).list[0].name, "server-2", "the names of the project are taken as well");
  assert.equal(nameFound([twin("/a/server")], [], ["server"], () => true).list[0].name, "server", "a repository that is left out keeps its name");
});

test("service settings: saving writes what the form changed, on top of what the service is now", () => {
  const def = { launcher: "vite", port: 3000, env: { A: "1", B: "2", C: "3" }, links: [], restart_on_change: [".env"] };
  const from = draftFromDef(def);
  const save = (change, now) => defFromDraft(rebaseDraft(from, { ...from, ...change }, draftFromDef(now)), now);
  // the start command was pinned meanwhile
  const pinned = { ...def, launcher: CUSTOM, cmd: "npm run dev -- --host" };
  assert.deepEqual(save({ port: "3111" }, pinned), { ...pinned, port: 3111 }, "the port of the form, the command of the header");
  assert.deepEqual(save({}, pinned), pinned, "nothing changed in the form: nothing is written over");
  // the port was fixed meanwhile
  const fixed = { ...def, port: 4000, change_port: false };
  assert.deepEqual(save({ profile: "dev" }, fixed), { ...fixed, profile: "dev" });
  // changed on both sides: the form
  assert.equal(save({ port: "3111" }, fixed).port, 3111);
  assert.equal(save({ launcher: CUSTOM, cmd: "node a.js" }, pinned).cmd, "node a.js");
  assert.equal(save({ launcher: "nextjs" }, pinned).launcher, "nextjs", "the launch method and its command go together");
  assert.equal("cmd" in save({ launcher: "nextjs" }, pinned), false);
  assert.equal("restart_on_change" in save({ restart: false, restartPatterns: [] }, { ...def, restart_on_change: [".env", "x.yml"] }), false);
  // variables one by one: B changed and C removed in the form; A changed and D added elsewhere
  const env = [{ k: "A", v: "1" }, { k: "B", v: "22" }, { k: "E", v: "5" }];
  assert.deepEqual(save({ env }, { ...def, env: { A: "11", B: "2", C: "3", D: "4" } }).env, { A: "11", B: "22", E: "5", D: "4" });
  assert.deepEqual(save({ env }, { ...def, env: { B: "x", C: "3" } }).env, { B: "22", E: "5" }, "A was removed elsewhere; B is the form's");
});

test("service settings: scripts that end by themselves are no start commands", () => {
  for (const x of ["build", "test", "test:unit", "check:types", "lint-staged", "typecheck", "postinstall"]) assert.ok(endsByItself(x), x);
  for (const x of ["", "dev", "start:prod", "preview", "staging", "storybook", "build:watch", "test-server:start", "tester", "checkout"]) assert.ok(!endsByItself(x), x);
});

test("service settings: a found command is chosen and recognised again", () => {
  const dev = { label: "npm run dev", cmd: "npm run dev -- --port {{port}}", group: "g", name: "web", def: { launcher: "vite", port: 5173 } };
  const book = { label: "npm run storybook", cmd: "npm run storybook", group: "g", name: "storybook", def: { launcher: "vite", script: "storybook", port: 6006 } };
  const py = { label: "python worker.py", cmd: "python worker.py", group: "g", name: "worker", def: { launcher: CUSTOM, cmd: "python worker.py", port: 9300, port_env: "WORKER_PORT" } };
  const base = { launcher: "vite", port: 3000, port_env: "WEB_PORT" };
  const d = draftFromDef(base);
  assert.deepEqual([dev, book, py].map((c) => sameCommand(d, c)), [true, false, false]);
  const other = { ...d, ...draftFromChoice(book) };
  assert.ok(sameCommand(other, book));
  assert.deepEqual(defFromDraft(other, base), { ...base, script: "storybook" }, "only the script changes; the port stays the user's");
  const worker = { ...d, ...draftFromChoice(py) };
  assert.ok(sameCommand(worker, py));
  assert.deepEqual(defFromDraft(worker, base), { launcher: CUSTOM, cmd: "python worker.py", port: 3000, port_env: "WORKER_PORT" }, "a written-out command brings the variable it reads its port from");
  assert.deepEqual(defFromDraft({ ...other, ...draftFromChoice(dev) }, defFromDraft(other, base)), base, "and back again");
});
