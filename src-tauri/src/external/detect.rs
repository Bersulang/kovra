//! Which processes count as external, as pure functions: a process table, the listeners, the projects'
//! directories and service ports in; the processes to list out.

use super::{ExtDir, ExtService, ExternalProc, SourceKind, TreeProc};
use crate::process::scan::Listen;
use std::collections::{HashMap, HashSet};

/// One process with everything the rules look at.
#[derive(Debug, Clone, Default)]
pub struct ProcRec {
    pub pid: u32,
    pub ppid: u32,
    /// Image name (`node.exe`).
    pub name: String,
    pub created_ms: Option<u64>,
    pub session: Option<u32>,
    pub exe: Option<String>,
    pub mem: u64,
    pub cmdline: Option<String>,
    pub cwd: Option<String>,
}

/// A directory of a repository: the main directory, or a worktree of an environment.
#[derive(Debug, Clone)]
pub struct DirCtx {
    pub repo: String,
    pub path: String,
    /// `None`: the main directory; else the name of the environment that owns the worktree.
    pub worktree: Option<String>,
}

#[derive(Debug, Clone)]
pub struct SvcCtx {
    pub key: String,
    pub env: String,
    pub env_name: String,
    pub repo: String,
    /// `repo/service`
    pub service: String,
    pub port: u16,
}

/// What the rules need to know about one project.
#[derive(Debug, Clone, Default)]
pub struct ProjectCtx {
    pub id: String,
    pub dirs: Vec<DirCtx>,
    pub services: Vec<SvcCtx>,
}

pub struct ScanInput<'a> {
    pub procs: &'a [ProcRec],
    pub listeners: &'a [Listen],
    pub projects: &'a [ProjectCtx],
    /// Kovra's own process and the shells of its terminals: they and everything below them are Kovra's.
    pub own_roots: &'a [u32],
    pub my_session: Option<u32>,
    /// Where a process came from, as seen earlier while its parent was alive (for orphans).
    pub origins: &'a HashMap<(u32, u64), SourceKind>,
}

pub struct Detection {
    pub items: Vec<ExternalProc>,
    /// Sources to remember: (pid, created) → who started it.
    pub origins: Vec<((u32, u64), SourceKind)>,
}

// ---- names ----

const SHELLS: &[&str] = &["pwsh", "powershell", "cmd", "bash", "sh", "zsh", "fish", "nu"];
/// macOS adds `login` (Terminal.app starts every shell through it) and the multiplexers.
const HOSTS: &[&str] = &["conhost", "openconsole", "git", "windowsterminal", "wt", "login", "tmux", "screen"];
const JETBRAINS: &[&str] = &[
    "idea64", "idea", "pycharm64", "pycharm", "webstorm64", "webstorm", "goland64", "goland", "clion64", "clion",
    "rider64", "rider", "rubymine64", "rubymine", "phpstorm64", "phpstorm", "datagrip64", "datagrip",
    "dataspell64", "dataspell", "rustrover64", "rustrover", "aqua64", "aqua", "studio64", "studio",
    "jetbrains_client64", "jetbrains_client", "fleet",
];

fn base_name(name: &str) -> String {
    let n = name.to_lowercase();
    n.strip_suffix(".exe").unwrap_or(&n).to_string()
}

fn is_system_pid(pid: u32) -> bool {
    #[cfg(windows)]
    {
        pid <= 4
    }
    #[cfg(not(windows))]
    {
        pid <= 1
    }
}

fn is_shell(p: &ProcRec) -> bool {
    SHELLS.contains(&base_name(&p.name).as_str())
}

fn is_host(p: &ProcRec) -> bool {
    HOSTS.contains(&base_name(&p.name).as_str())
}

fn cmdline_has(p: &ProcRec, needle: &str) -> bool {
    p.cmdline.as_deref().is_some_and(|c| c.replace('\\', "/").to_lowercase().contains(needle))
}

/// What a process is, when it is one of the tools whose children get a source.
fn kind_of(p: &ProcRec) -> Option<SourceKind> {
    let n = base_name(&p.name);
    // macOS: the editors run their terminals under a helper app ("Code Helper (Plugin)", "Cursor Helper (Renderer)", ...)
    let n = match n.split_once(" helper") {
        Some((app, _)) if !app.is_empty() => app.to_string(),
        _ => n,
    };
    Some(match n.as_str() {
        "code" | "code - insiders" => SourceKind::Vscode,
        "cursor" => SourceKind::Cursor,
        "windsurf" => SourceKind::Windsurf,
        "windowsterminal" => SourceKind::WindowsTerminal,
        "explorer" => SourceKind::Explorer,
        _ if JETBRAINS.contains(&n.as_str()) => SourceKind::Jetbrains,
        _ if n == "claude" || cmdline_has(p, "@anthropic-ai/claude-code") => SourceKind::Claude,
        _ if n == "codex" || n.starts_with("codex-") || cmdline_has(p, "@openai/codex") => SourceKind::Codex,
        _ => return None,
    })
}

fn is_editor(k: SourceKind) -> bool {
    matches!(k, SourceKind::Vscode | SourceKind::Cursor | SourceKind::Windsurf | SourceKind::Jetbrains)
}

fn is_ai(k: SourceKind) -> bool {
    matches!(k, SourceKind::Claude | SourceKind::Codex)
}

// ---- paths ----

/// Platform-appropriate path normalisation (`/` separators, no trailing separator, no `\\?\` prefix;
/// case-folded on Windows, case-preserving on Unix).
pub fn norm(p: &str) -> String {
    crate::paths::norm_path(p)
}

/// `path` is `dir` or inside it (both normalised).
fn under(dir: &str, path: &str) -> bool {
    path == dir || (path.starts_with(dir) && path.as_bytes().get(dir.len()) == Some(&b'/'))
}

/// `dir` (normalised) occurs in `text` (normalised) as a whole path: not as the start of a longer name (`web` in `web_682`).
fn mentions(dir: &str, text: &str) -> bool {
    if dir.is_empty() {
        return false;
    }
    let mut from = 0;
    while let Some(at) = text[from..].find(dir) {
        let start = from + at;
        let end = start + dir.len();
        let before_ok = start == 0 || !text[..start].chars().next_back().is_some_and(|c| c.is_alphanumeric() || c == '_');
        let after_ok = text[end..].chars().next().is_none_or(|c| matches!(c, '/' | '"' | '\'' | ' ' | '\t' | ',' | ';' | ')' | '='));
        if before_ok && after_ok {
            return true;
        }
        from = end;
    }
    false
}

// ---- the table ----

struct Table<'a> {
    procs: &'a [ProcRec],
    at: HashMap<u32, usize>,
    parent: Vec<Option<usize>>,
    kids: Vec<Vec<usize>>,
}

impl<'a> Table<'a> {
    fn new(procs: &'a [ProcRec]) -> Self {
        let at: HashMap<u32, usize> = procs.iter().enumerate().map(|(i, p)| (p.pid, i)).collect();
        // the parent that is really the parent: it exists, and it was not created after the child (an id that was reused by
        // a younger process is not the parent). A parent that cannot be opened is taken as it is.
        let parent: Vec<Option<usize>> = procs
            .iter()
            .enumerate()
            .map(|(i, p)| {
                if p.ppid == 0 || p.ppid == p.pid {
                    return None;
                }
                let j = *at.get(&p.ppid)?;
                match (procs[j].created_ms, p.created_ms) {
                    (Some(pc), Some(cc)) if pc > cc => None,
                    _ => (j != i).then_some(j),
                }
            })
            .collect();
        let mut kids = vec![vec![]; procs.len()];
        for (i, par) in parent.iter().enumerate() {
            if let Some(j) = par {
                kids[*j].push(i);
            }
        }
        Table { procs, at, parent, kids }
    }

    /// Everything below `i`, not `i` itself.
    fn below(&self, i: usize) -> Vec<usize> {
        let mut out = vec![];
        let mut seen = HashSet::from([i]);
        let mut todo = vec![i];
        while let Some(n) = todo.pop() {
            for &c in &self.kids[n] {
                if seen.insert(c) {
                    out.push(c);
                    todo.push(c);
                }
            }
        }
        out.sort_by_key(|&c| self.procs[c].pid);
        out
    }

    /// The ancestors, nearest first.
    fn ancestors(&self, i: usize) -> Vec<usize> {
        let mut out = vec![];
        let mut cur = i;
        while let Some(p) = self.parent[cur] {
            if out.contains(&p) || p == i {
                break;
            }
            out.push(p);
            cur = p;
        }
        out
    }
}

fn source_of(t: &Table, i: usize) -> (SourceKind, String) {
    let anc = t.ancestors(i);
    if anc.is_empty() {
        return (SourceKind::Orphan, tr!("父进程已退出", "Parent exited").into());
    }
    for &a in &anc {
        if let Some(k) = kind_of(&t.procs[a])
            && let Some(l) = k.label()
        {
            return (k, l.to_string());
        }
    }
    (SourceKind::Other, t.procs[anc[0]].name.clone())
}

fn ghost_reason(t: &Table, i: usize, origin: Option<SourceKind>, ports: &[u16]) -> String {
    let p = &t.procs[i];
    let reused = t.at.get(&p.ppid).is_some_and(|&j| matches!((t.procs[j].created_ms, p.created_ms), (Some(pc), Some(cc)) if pc > cc));
    let from = match origin.and_then(SourceKind::label) {
        Some(l) => trf!("启动它的 {l}已经结束", "The {l} that started it has ended"),
        None if reused => trf!("它的父进程（PID {}）早就退出了，这个编号现在属于另一个进程", "Its parent (PID {}) exited long ago, and that number now belongs to another process", p.ppid),
        None => tr!("它的父进程已经退出", "Its parent process has exited").to_string(),
    };
    let held = match ports {
        [] => String::new(),
        [one] => trf!("，还占着端口 {one}", " and still holds port {one}"),
        many => trf!("，还占着端口 {}", " and still holds ports {}", many.iter().map(|p| p.to_string()).collect::<Vec<_>>().join(tr!("、", ", "))),
    };
    trf!("{from}，它没有随之退出{held}。", "{from}, but it didn't exit with it{held}.")
}

/// Run the rules.
pub fn detect(input: &ScanInput) -> Detection {
    let t = Table::new(input.procs);
    let n = input.procs.len();

    // Kovra's own tree
    let mut own = vec![false; n];
    for root in input.own_roots {
        if let Some(&i) = t.at.get(root) {
            own[i] = true;
            for c in t.below(i) {
                own[c] = true;
            }
        }
    }

    // what each process is, and whether it is left out
    let kinds: Vec<Option<SourceKind>> = input.procs.iter().map(kind_of).collect();
    let excluded: Vec<bool> = (0..n)
        .map(|i| {
            let p = &input.procs[i];
            if is_system_pid(p.pid) || p.created_ms.is_none() || own[i] || is_shell(p) || is_host(p) {
                return true;
            }
            if input.my_session.is_some() && p.session != input.my_session {
                return true;
            }
            if kinds[i].is_some_and(|k| is_editor(k) || is_ai(k)) {
                return true;
            }
            // below an editor with no shell in between (language servers, debug adapters)
            for a in t.ancestors(i) {
                if is_shell(&input.procs[a]) {
                    return false;
                }
                if kinds[a].is_some_and(is_editor) {
                    return true;
                }
            }
            false
        })
        .collect();

    let mut ports_of: HashMap<u32, Vec<u16>> = HashMap::new();
    for l in input.listeners {
        let v = ports_of.entry(l.pid).or_default();
        if !v.contains(&l.port) {
            v.push(l.port);
        }
    }
    let services_on = |port: u16| -> Vec<(usize, &SvcCtx)> {
        input.projects.iter().enumerate().flat_map(|(pi, p)| p.services.iter().filter(move |s| s.port == port).map(move |s| (pi, s))).collect()
    };
    let dirs: Vec<(usize, usize, String)> = input
        .projects
        .iter()
        .enumerate()
        .flat_map(|(pi, p)| p.dirs.iter().enumerate().map(move |(di, d)| (pi, di, norm(&d.path))))
        .filter(|(_, _, d)| !d.is_empty())
        .collect();
    // the project directory a process runs in (working directory, program, or a path in its command line): the longest wins
    let dir_of = |p: &ProcRec| -> Option<(usize, usize)> {
        let cwd = p.cwd.as_deref().map(norm);
        let exe = p.exe.as_deref().map(norm);
        let cmd = p.cmdline.as_deref().map(norm);
        let mut best: Option<(usize, usize, usize)> = None;
        for (pi, di, d) in &dirs {
            let hit = cwd.as_deref().is_some_and(|c| under(d, c)) || exe.as_deref().is_some_and(|e| under(d, e)) || cmd.as_deref().is_some_and(|c| mentions(d, c));
            if hit && best.is_none_or(|(_, _, l)| d.len() > l) {
                best = Some((*pi, *di, d.len()));
            }
        }
        best.map(|(a, b, _)| (a, b))
    };

    // who qualifies
    let mut qualified = vec![false; n];
    let mut origins = vec![];
    for i in 0..n {
        if excluded[i] {
            continue;
        }
        let p = &input.procs[i];
        let ports = ports_of.get(&p.pid).map(Vec::as_slice).unwrap_or(&[]);
        let holds_service = ports.iter().any(|&q| !services_on(q).is_empty());
        let in_dir = dir_of(p).is_some();
        let ghost = t.parent[i].is_none();
        qualified[i] = holds_service || (in_dir && (!ports.is_empty() || ghost));
        // remember where a process that belongs to a project came from, for the day its parent is gone
        if (holds_service || in_dir) && !ghost {
            let (k, _) = source_of(&t, i);
            if k.label().is_some() {
                origins.push(((p.pid, p.created_ms.unwrap_or(0)), k));
            }
        }
    }

    // Walk upward from each qualified process through non-excluded ancestors inside the same project directory
    // (stopping at shells/editors/AI tools or outside the project dir) so parent reloaders (npm, nodemon,
    // uvicorn --reload, etc.) are included as the tree root and killed cleanly on Take Over.
    let mut roots = qualified.clone();
    for (i, &q) in qualified.iter().enumerate() {
        if !q {
            continue;
        }
        let own_proj = dir_of(&input.procs[i]).map(|(pi, _)| pi);
        let port_projs: Vec<usize> = ports_of
            .get(&input.procs[i].pid)
            .map(|ps| ps.iter().flat_map(|&q| services_on(q).into_iter().map(|(pi, _)| pi)).collect())
            .unwrap_or_default();
        let mut cur = i;
        let mut seen = HashSet::from([i]);
        while let Some(par) = t.parent[cur] {
            if !seen.insert(par) || excluded[par] {
                break;
            }
            let Some((par_proj, _)) = dir_of(&input.procs[par]) else {
                break;
            };
            let same_proj = match own_proj {
                Some(p) => p == par_proj,
                None => port_projs.contains(&par_proj),
            };
            if !same_proj {
                break;
            }
            roots[par] = true;
            cur = par;
        }
    }

    // the top of every tree that has a qualified process
    let mut items = vec![];
    for i in 0..n {
        if !roots[i] || t.ancestors(i).iter().any(|&a| roots[a]) {
            continue;
        }
        let p = &input.procs[i];
        let created = p.created_ms.unwrap_or(0);
        let below: Vec<usize> = t.below(i).into_iter().filter(|&c| input.procs[c].created_ms.is_some()).collect();
        let members: Vec<usize> = std::iter::once(i).chain(below.iter().copied()).collect();
        let mut ports: Vec<u16> = members.iter().flat_map(|&m| ports_of.get(&input.procs[m].pid).cloned().unwrap_or_default()).collect();
        ports.sort_unstable();
        ports.dedup();
        // the services whose ports the tree holds
        let mut hits: Vec<(usize, &SvcCtx)> = vec![];
        for &q in &ports {
            for h in services_on(q) {
                if !hits.iter().any(|(_, s)| s.key == h.1.key) {
                    hits.push(h);
                }
            }
        }
        let own_dir = dir_of(p).or_else(|| members.iter().find_map(|&m| dir_of(&input.procs[m])));
        // Prefer the directory's project over port hits so a server running in Project B is never
        // misattributed to Project A when both share a common port (e.g. 3000/5173/8000).
        let project = own_dir.map(|d| d.0).or_else(|| hits.first().map(|h| h.0));
        let Some(project) = project else { continue };
        // copies of a service whose port cannot be changed share it: the process is the one of the directory it runs in
        let place = own_dir.filter(|d| d.0 == project).map(|(pi, di)| input.projects[pi].dirs[di].worktree.as_deref());
        let here = |s: &SvcCtx| place.is_some_and(|w| w.map_or(s.env == "main", |w| s.env_name == w));
        let same = |a: &SvcCtx, b: &SvcCtx| a.service == b.service && a.port == b.port;
        let all = hits.clone();
        hits.retain(|(pi, s)| {
            let copies: Vec<&SvcCtx> = all.iter().filter(|(p, o)| p == pi && same(o, s)).map(|(_, o)| *o).collect();
            copies.len() < 2 || copies.iter().find(|o| here(o)).or(copies.iter().find(|o| o.env == "main")).unwrap_or(&copies[0]).key == s.key
        });
        let services: Vec<ExtService> = hits
            .iter()
            .filter(|(pi, _)| *pi == project)
            .map(|(_, s)| ExtService { key: s.key.clone(), env: s.env.clone(), env_name: s.env_name.clone(), service: s.service.clone(), repo: s.repo.clone(), port: s.port })
            .collect();
        let dir = match own_dir.filter(|d| d.0 == project) {
            Some((pi, di)) => {
                let d = &input.projects[pi].dirs[di];
                Some(ExtDir { repo: d.repo.clone(), path: d.path.clone(), worktree: d.worktree.clone() })
            }
            None => hits.iter().find(|(pi, _)| *pi == project).and_then(|(pi, s)| {
                // the service's own directory: its repository, in the main directory or the worktree of its environment
                let d = input.projects[*pi].dirs.iter().find(|d| d.repo == s.repo && (s.env == "main") == d.worktree.is_none() && (d.worktree.is_none() || d.worktree.as_deref() == Some(s.env_name.as_str())))?;
                Some(ExtDir { repo: d.repo.clone(), path: d.path.clone(), worktree: d.worktree.clone() })
            }),
        };
        let ghost = t.parent[i].is_none();
        let remembered = input.origins.get(&(p.pid, created)).copied();
        let (kind, source) = if ghost {
            match remembered.and_then(|k| k.label().map(|l| (k, l))) {
                Some((k, l)) => (k, trf!("父进程已退出（原为 {l}）", "Parent exited (was {l})")),
                None => (SourceKind::Orphan, tr!("父进程已退出", "Parent exited").to_string()),
            }
        } else {
            source_of(&t, i)
        };
        let tree: Vec<TreeProc> = members
            .iter()
            .map(|&m| TreeProc { pid: input.procs[m].pid, name: input.procs[m].name.clone(), created_at: input.procs[m].created_ms.unwrap_or(0), mem: input.procs[m].mem })
            .collect();
        items.push(ExternalProc {
            pid: p.pid,
            created_at: created,
            name: p.name.clone(),
            exe: p.exe.clone(),
            cmdline: p.cmdline.clone(),
            cwd: p.cwd.clone(),
            unreadable: p.cmdline.is_none() && p.cwd.is_none(),
            project_id: input.projects[project].id.clone(),
            ghost_reason: ghost.then(|| ghost_reason(&t, i, remembered, &ports)),
            ports,
            ghost,
            services,
            dir,
            source,
            source_kind: kind,
            mem: tree.iter().map(|x| x.mem).sum(),
            tree,
            appeared: false,
        });
    }
    // port holders first, then ghosts, then the rest; the newest first
    items.sort_by(|a, b| {
        let rank = |x: &ExternalProc| if !x.services.is_empty() { 0 } else if x.ghost { 1 } else { 2 };
        rank(a).cmp(&rank(b)).then(b.created_at.cmp(&a.created_at)).then(a.pid.cmp(&b.pid))
    });
    Detection { items, origins }
}

/// The holder of `port` for the lookup: the process that listens on it, with its tree, and why it must not be ended (if so).
pub fn holder_of(procs: &[ProcRec], listeners: &[Listen], own_roots: &[u32], my_session: Option<u32>, port: u16) -> Option<super::PortHolder> {
    let t = Table::new(procs);
    let pid = listeners.iter().find(|l| l.port == port)?.pid;
    let i = *t.at.get(&pid)?;
    let p = &procs[i];
    let mut own = false;
    for root in own_roots {
        if let Some(&r) = t.at.get(root) {
            own |= r == i || t.below(r).contains(&i);
        }
    }
    let protected = if own {
        Some(tr!("这是 Kovra 自己启动的进程，请在对应的服务里停止它。", "Kovra started this process; stop it from its service.").to_string())
    } else if is_system_pid(p.pid) {
        Some(tr!("这是系统进程，不能结束。", "This is a system process and can't be killed.").to_string())
    } else if p.created_ms.is_none() || (my_session.is_some() && p.session != my_session) {
        Some(tr!("这个进程不属于当前用户，Kovra 读不到它的信息，不能结束。", "This process belongs to another user; Kovra can't read it and won't kill it.").to_string())
    } else {
        None
    };
    let tree: Vec<TreeProc> = std::iter::once(i)
        .chain(t.below(i))
        .filter(|&m| procs[m].created_ms.is_some())
        .map(|m| TreeProc { pid: procs[m].pid, name: procs[m].name.clone(), created_at: procs[m].created_ms.unwrap_or(0), mem: procs[m].mem })
        .collect();
    Some(super::PortHolder { port, pid, created_at: p.created_ms.unwrap_or(0), name: p.name.clone(), cmdline: p.cmdline.clone(), tree, protected })
}

/// The processes below `root` (children first, deepest first, `root` last) as they are right now: the order an ended tree is
/// taken down in. Only processes with a known creation time can be named safely and are returned.
pub fn kill_order(procs: &[ProcRec], root: u32) -> Vec<(u32, String, u64)> {
    let t = Table::new(procs);
    let Some(&i) = t.at.get(&root) else { return vec![] };
    let depth = |mut c: usize| {
        let mut d = 0;
        while let Some(p) = t.parent[c] {
            d += 1;
            c = p;
            if d > 64 {
                break;
            }
        }
        d
    };
    let mut kids = t.below(i);
    kids.sort_by_key(|&c| std::cmp::Reverse(depth(c)));
    kids.into_iter().chain(std::iter::once(i)).filter_map(|m| procs[m].created_ms.map(|c| (procs[m].pid, procs[m].name.clone(), c))).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    const ME: u32 = 100;
    const T0: u64 = 1_000_000;

    fn p(pid: u32, ppid: u32, name: &str, age: u64) -> ProcRec {
        // `age`: how long before T0 + 1_000_000 it was created (bigger = older)
        ProcRec { pid, ppid, name: name.into(), created_ms: Some(T0 + 1_000_000 - age), session: Some(1), ..Default::default() }
    }

    fn with(mut r: ProcRec, cwd: &str, cmd: &str) -> ProcRec {
        r.cwd = Some(cwd.into());
        r.cmdline = Some(cmd.into());
        r
    }

    fn proj() -> ProjectCtx {
        ProjectCtx {
            id: "demo".into(),
            dirs: vec![
                DirCtx { repo: "api".into(), path: r"C:\code\api".into(), worktree: None },
                DirCtx { repo: "web".into(), path: r"C:\code\web".into(), worktree: None },
                DirCtx { repo: "web".into(), path: r"C:\code\web_682".into(), worktree: Some("682".into()) },
            ],
            services: vec![
                SvcCtx { key: "demo::main::api/api".into(), env: "main".into(), env_name: "主目录".into(), repo: "api".into(), service: "api/api".into(), port: 8001 },
                SvcCtx { key: "demo::682::web/dev".into(), env: "682".into(), env_name: "682".into(), repo: "web".into(), service: "web/dev".into(), port: 5183 },
            ],
        }
    }

    fn run(procs: &[ProcRec], ls: &[(u32, u16)], own: &[u32]) -> Detection {
        run_with(procs, ls, own, &HashMap::new())
    }

    fn run_with(procs: &[ProcRec], ls: &[(u32, u16)], own: &[u32], origins: &HashMap<(u32, u64), SourceKind>) -> Detection {
        let listeners: Vec<Listen> = ls.iter().map(|&(pid, port)| Listen { pid, port }).collect();
        let projects = [proj()];
        detect(&ScanInput { procs, listeners: &listeners, projects: &projects, own_roots: own, my_session: Some(1), origins })
    }

    fn pids(d: &Detection) -> Vec<u32> {
        d.items.iter().map(|i| i.pid).collect()
    }

    /// explorer, a VS Code with a terminal shell, and the table every test starts from.
    fn base() -> Vec<ProcRec> {
        vec![p(ME, 1, "kovra.exe", 9000), p(1, 0, "explorer.exe", 9999), p(10, 1, "Code.exe", 8000), p(11, 10, "Code.exe", 7900), p(12, 11, "pwsh.exe", 7800)]
    }

    #[test]
    fn copies_that_share_a_port_are_told_apart_by_the_directory() {
        let mut pr = proj();
        pr.services.push(SvcCtx { key: "demo::main::web/dev".into(), env: "main".into(), env_name: "主目录".into(), repo: "web".into(), service: "web/dev".into(), port: 5183 });
        let of = |cwd: Option<&str>| {
            let mut t = base();
            t.push(match cwd {
                Some(c) => with(p(20, 12, "node.exe", 500), c, "node server.js"),
                None => p(20, 12, "node.exe", 500),
            });
            let listeners = [Listen { pid: 20, port: 5183 }];
            let d = detect(&ScanInput { procs: &t, listeners: &listeners, projects: std::slice::from_ref(&pr), own_roots: &[ME], my_session: Some(1), origins: &HashMap::new() });
            d.items[0].services.iter().map(|s| s.key.clone()).collect::<Vec<_>>()
        };
        assert_eq!(of(Some(r"C:\code\web")), ["demo::main::web/dev"]);
        assert_eq!(of(Some(r"C:\code\web_682")), ["demo::682::web/dev"]);
        assert_eq!(of(None), ["demo::main::web/dev"], "nothing says where it runs");
    }

    #[test]
    fn a_process_that_holds_a_service_port_is_listed_with_its_service_source_and_directory() {
        let mut t = base();
        t.push(with(p(20, 12, "python.exe", 500), r"C:\code\api", "python run.py"));
        let d = run(&t, &[(20, 8001)], &[ME]);
        assert_eq!(pids(&d), [20]);
        let i = &d.items[0];
        assert_eq!(i.ports, [8001]);
        assert_eq!(i.services.len(), 1);
        assert_eq!(i.services[0].key, "demo::main::api/api");
        assert_eq!((i.source.as_str(), i.source_kind), ("VS Code 终端", SourceKind::Vscode));
        assert_eq!(i.dir.as_ref().map(|d| (d.repo.as_str(), d.worktree.clone())), Some(("api", None)));
        assert!(!i.ghost && i.ghost_reason.is_none());
        assert!(!i.unreadable);
    }

    #[test]
    fn a_service_port_is_enough_even_when_nothing_else_says_it_belongs_to_the_project() {
        let mut t = base();
        t.push(with(p(21, 12, "node.exe", 500), r"D:\elsewhere", "node server.js"));
        let d = run(&t, &[(21, 5183)], &[ME]);
        assert_eq!(pids(&d), [21]);
        // the directory is the one of the service: the worktree of its environment
        let dir = d.items[0].dir.clone().unwrap();
        assert_eq!((dir.repo.as_str(), dir.worktree.as_deref()), ("web", Some("682")));
    }

    #[test]
    fn the_second_condition_needs_a_port_or_an_orphan_and_a_path_in_the_project() {
        let mut t = base();
        // inside the project, listening on a port that is no service's: listed
        t.push(with(p(30, 12, "node.exe", 400), r"C:\code\web", "node vite.js --port 9090"));
        // inside the project but quiet and with a live parent: not listed
        t.push(with(p(31, 12, "node.exe", 400), r"C:\code\web", "node build.js"));
        // listening, outside the project: not listed
        t.push(with(p(32, 12, "node.exe", 400), r"C:\other", "node x.js"));
        let d = run(&t, &[(30, 9090), (32, 7777)], &[ME]);
        assert_eq!(pids(&d), [30]);
        assert!(d.items[0].services.is_empty());
    }

    #[test]
    fn the_path_can_be_the_program_or_an_argument_but_a_sibling_directory_is_not_the_project() {
        let mut t = base();
        let mut venv = p(40, 12, "python.exe", 400);
        venv.exe = Some(r"C:\code\api\.venv\Scripts\python.exe".into());
        t.push(venv);
        t.push(with(p(41, 12, "node.exe", 400), r"D:\x", r#"node "C:\code\web\scripts\dev.js""#));
        t.push(with(p(42, 12, "node.exe", 400), r"C:\code\webshop", "node x.js"));
        t.push(with(p(43, 12, "node.exe", 400), r"D:\x", r"node C:\code\web_other\x.js"));
        let d = run(&t, &[(40, 9000), (41, 9001), (42, 9002), (43, 9003)], &[ME]);
        let mut got = pids(&d);
        got.sort();
        assert_eq!(got, [40, 41]);
    }

    #[test]
    fn the_longest_directory_names_the_worktree() {
        let mut t = base();
        t.push(with(p(50, 12, "node.exe", 400), r"C:\code\web_682\src", "node a.js"));
        let d = run(&t, &[(50, 9100)], &[ME]);
        let dir = d.items[0].dir.clone().unwrap();
        assert_eq!((dir.repo.as_str(), dir.worktree.as_deref()), ("web", Some("682")));
    }

    #[test]
    fn kovras_own_tree_is_left_out_whatever_it_listens_on() {
        let mut t = base();
        t.push(p(60, ME, "pwsh.exe", 300));
        t.push(with(p(61, 60, "node.exe", 200), r"C:\code\web", "node vite.js"));
        t.push(with(p(62, 61, "node.exe", 100), r"C:\code\web", "node child.js"));
        t.push(p(63, ME, "msedgewebview2.exe", 300));
        t.push(with(p(64, 63, "node.exe", 100), r"C:\code\web", "node x.js"));
        // a terminal of Kovra that has no parent entry any more is a root of its own
        let d = run(&t, &[(61, 5183), (62, 9200), (64, 9300)], &[ME, 60]);
        assert!(d.items.is_empty(), "{:?}", pids(&d));
    }

    #[test]
    fn editors_and_what_they_run_without_a_shell_are_left_out_but_their_terminals_are_not() {
        let mut t = base();
        // a language server straight below the editor
        t.push(with(p(70, 11, "node.exe", 400), r"C:\code\web", "node tsserver.js"));
        // the same through the terminal's shell
        t.push(with(p(71, 12, "node.exe", 400), r"C:\code\web", "node vite.js"));
        // the editors themselves, in the project directory and listening
        t.push(with(p(72, 1, "Cursor.exe", 900), r"C:\code\web", "cursor ."));
        t.push(with(p(73, 72, "node.exe", 800), r"C:\code\web", "node ext.js"));
        t.push(with(p(74, 1, "idea64.exe", 900), r"C:\code\web", "idea"));
        t.push(with(p(75, 74, "java.exe", 800), r"C:\code\web", "java x"));
        let d = run(&t, &[(10, 5183), (70, 9400), (71, 9401), (72, 9402), (73, 9403), (74, 9404), (75, 9405)], &[ME]);
        assert_eq!(pids(&d), [71]);
    }

    #[test]
    fn ai_tools_themselves_are_left_out_their_children_are_listed_with_the_tool_as_source() {
        let mut t = base();
        t.push(with(p(80, 1, "node.exe", 600), r"C:\code\api", r"node C:\Users\x\AppData\Roaming\npm\node_modules\@anthropic-ai\claude-code\cli.js"));
        t.push(p(81, 80, "bash.exe", 590));
        t.push(with(p(82, 81, "python.exe", 580), r"C:\code\api", "python run.py"));
        t.push(with(p(83, 1, "codex.exe", 500), r"C:\code\api", "codex"));
        t.push(with(p(84, 83, "node.exe", 480), r"C:\code\api", "node srv.js"));
        t.push(with(p(85, 1, "node.exe", 470), r"C:\code\api", r"node C:\x\node_modules\@openai\codex\bin\codex.js"));
        // a project that merely has "codex" in its name is not the tool
        t.push(with(p(86, 1, "node.exe", 460), r"C:\code\api", "node codex-server.js"));
        let d = run(&t, &[(82, 8001), (84, 9500), (86, 9501)], &[ME]);
        let by: HashMap<u32, (&str, SourceKind)> = d.items.iter().map(|i| (i.pid, (i.source.as_str(), i.source_kind))).collect();
        assert_eq!(by[&82], ("Claude Code 后台终端", SourceKind::Claude));
        assert_eq!(by[&84], ("Codex 后台命令", SourceKind::Codex));
        assert_eq!(by[&86].1, SourceKind::Explorer);
        assert_eq!(d.items.len(), 3, "{:?}", pids(&d));
    }

    #[test]
    fn shells_hosts_git_system_processes_and_other_sessions_are_left_out() {
        let mut t = base();
        for (pid, name) in [(90, "pwsh.exe"), (91, "cmd.exe"), (92, "conhost.exe"), (93, "OpenConsole.exe"), (94, "git.exe")] {
            t.push(with(p(pid, 1, name, 400), r"C:\code\web", "x"));
        }
        let mut other = with(p(95, 1, "node.exe", 400), r"C:\code\web", "node a.js");
        other.session = Some(0);
        t.push(other);
        let mut nosession = with(p(96, 1, "node.exe", 400), r"C:\code\web", "node a.js");
        nosession.session = None;
        t.push(nosession);
        let mut unopenable = with(p(97, 1, "node.exe", 400), r"C:\code\web", "node a.js");
        unopenable.created_ms = None;
        t.push(unopenable);
        let sys_pid = if cfg!(windows) { 4 } else { 1 };
        t.push(with(p(sys_pid, 0, "System", 9999), r"C:\code\web", "x"));
        let ls: Vec<(u32, u16)> = [90, 91, 92, 93, 94, 95, 96, 97, sys_pid].iter().map(|&x| (x, 9600 + x as u16)).collect();
        assert!(run(&t, &ls, &[ME]).items.is_empty());
        // the children of a shell are judged like any other process
        t.push(with(p(98, 90, "node.exe", 300), r"C:\code\web", "node a.js"));
        assert_eq!(pids(&run(&t, &[(98, 9700)], &[ME])), [98]);
    }

    #[test]
    fn an_orphan_is_a_ghost_with_its_remembered_origin() {
        let mut t = base();
        t.push(with(p(100 + 1, 9999, "node.exe", 400), r"C:\code\web", "node vite.js --port 5180"));
        let d = run(&t, &[(101, 5180)], &[ME]);
        let i = &d.items[0];
        assert!(i.ghost);
        assert_eq!((i.source.as_str(), i.source_kind), ("父进程已退出", SourceKind::Orphan));
        assert_eq!(i.ghost_reason.as_deref(), Some("它的父进程已经退出，它没有随之退出，还占着端口 5180。"));
        let key = (101, i.created_at);
        let mut origins = HashMap::new();
        origins.insert(key, SourceKind::Vscode);
        let d = run_with(&t, &[(101, 5180)], &[ME], &origins);
        let i = &d.items[0];
        assert_eq!((i.source.as_str(), i.source_kind), ("父进程已退出（原为 VS Code 终端）", SourceKind::Vscode));
        assert_eq!(i.ghost_reason.as_deref(), Some("启动它的 VS Code 终端已经结束，它没有随之退出，还占着端口 5180。"));
    }

    #[test]
    fn an_orphan_in_the_project_is_listed_even_without_a_port() {
        let mut t = base();
        t.push(with(p(110, 9999, "esbuild.exe", 400), r"C:\code\web", "esbuild --service"));
        t.push(with(p(111, 9999, "esbuild.exe", 400), r"C:\code\elsewhere", "esbuild --service"));
        let d = run(&t, &[], &[ME]);
        assert_eq!(pids(&d), [110]);
        assert!(d.items[0].ghost && d.items[0].ports.is_empty());
    }

    #[test]
    fn an_id_that_was_reused_by_a_younger_process_does_not_make_a_live_parent() {
        let mut t = base();
        // 200's parent id 300 exists, but it was created after 200: the real parent is gone
        t.push(with(p(200, 300, "node.exe", 400), r"C:\code\web", "node a.js"));
        t.push(p(300, 1, "notepad.exe", 100));
        let d = run(&t, &[(200, 9800)], &[ME]);
        assert_eq!(pids(&d), [200]);
        assert!(d.items[0].ghost);
        assert!(d.items[0].ghost_reason.as_deref().unwrap().contains("编号现在属于另一个进程"));
        // the same process with an older parent is no ghost
        t[5] = with(p(200, 300, "node.exe", 100), r"C:\code\web", "node a.js");
        t[6] = p(300, 1, "notepad.exe", 400);
        assert!(!run(&t, &[(200, 9800)], &[ME]).items[0].ghost);
    }

    #[test]
    fn the_nearest_recognised_ancestor_is_the_source_else_the_nearest_one() {
        let mut t = base();
        t.push(p(400, 1, "WindowsTerminal.exe", 700));
        t.push(p(401, 400, "pwsh.exe", 690));
        t.push(with(p(402, 401, "node.exe", 100), r"C:\code\web", "node a.js"));
        t.push(p(403, 9999, "mystery.exe", 100));
        // 404's parent is a plain process nobody knows, and it is an orphan itself
        t.push(p(405, 9999, "supervisor.exe", 600));
        t.push(with(p(404, 405, "node.exe", 100), r"C:\code\web", "node b.js"));
        t.push(with(p(406, 1, "node.exe", 100), r"C:\code\web", "node c.js"));
        let d = run(&t, &[(402, 9810), (404, 9811), (406, 9812)], &[ME]);
        let by: HashMap<u32, (&str, SourceKind)> = d.items.iter().map(|i| (i.pid, (i.source.as_str(), i.source_kind))).collect();
        assert_eq!(by[&402], ("Windows Terminal", SourceKind::WindowsTerminal));
        assert_eq!(by[&404], ("supervisor.exe", SourceKind::Other));
        assert_eq!(by[&406], ("手动启动", SourceKind::Explorer));
    }

    #[test]
    fn a_tree_is_listed_once_by_its_top_with_everything_below_it() {
        let mut t = base();
        t.push(with(p(500, 12, "node.exe", 400), r"C:\code\web", "node vite.js"));
        t.push(with(p(501, 500, "esbuild.exe", 390), r"C:\code\web", "esbuild"));
        t.push(with(p(502, 501, "node.exe", 380), r"C:\code\web", "node worker.js"));
        t.push(with(p(503, 12, "node.exe", 300), r"C:\code\other", "node q.js"));
        for (i, r) in t.iter_mut().enumerate() {
            r.mem = if r.pid >= 500 { 1000 + i as u64 } else { 0 };
        }
        let d = run(&t, &[(500, 9900), (502, 9901), (503, 9902)], &[ME]);
        assert_eq!(pids(&d), [500]);
        let i = &d.items[0];
        assert_eq!(i.tree.iter().map(|x| x.pid).collect::<Vec<_>>(), [500, 501, 502]);
        assert_eq!(i.ports, [9900, 9901]);
        assert_eq!(i.mem, i.tree.iter().map(|x| x.mem).sum::<u64>());
    }

    #[test]
    fn a_top_that_only_qualifies_as_an_orphan_takes_the_listening_child_with_it() {
        let mut t = base();
        t.push(with(p(600, 9999, "node.exe", 400), r"C:\code\api", "node wrapper.js"));
        t.push(with(p(601, 600, "python.exe", 390), r"C:\code\api", "python run.py"));
        let d = run(&t, &[(601, 8001)], &[ME]);
        assert_eq!(pids(&d), [600]);
        assert_eq!(d.items[0].services.len(), 1);
        assert!(d.items[0].ghost);
    }

    #[test]
    fn a_process_without_readable_details_is_listed_when_it_holds_a_service_port() {
        let mut t = base();
        t.push(p(700, 12, "python.exe", 400));
        let d = run(&t, &[(700, 8001)], &[ME]);
        assert_eq!(pids(&d), [700]);
        assert!(d.items[0].unreadable);
    }

    #[test]
    fn the_order_is_port_holders_then_ghosts_then_the_rest() {
        let mut t = base();
        t.push(with(p(800, 12, "java.exe", 100), r"C:\code\api", "java -jar x.jar"));
        t.push(with(p(801, 9999, "node.exe", 200), r"C:\code\web", "node vite.js"));
        t.push(with(p(802, 12, "python.exe", 300), r"C:\code\api", "python run.py"));
        let d = run(&t, &[(800, 9090), (801, 5180), (802, 8001)], &[ME]);
        assert_eq!(pids(&d), [802, 801, 800]);
    }

    #[test]
    fn the_origin_of_a_process_with_a_live_parent_is_remembered_for_later() {
        let mut t = base();
        t.push(with(p(900, 12, "node.exe", 100), r"C:\code\web", "node q.js"));
        t.push(with(p(901, 12, "node.exe", 100), r"C:\elsewhere", "node q.js"));
        let d = run(&t, &[], &[ME]);
        let c = t[5].created_ms.unwrap();
        assert_eq!(d.origins, vec![((900, c), SourceKind::Vscode)]);
    }

    #[test]
    fn holders_of_a_port_say_when_they_must_not_be_ended() {
        let mut t = base();
        t.push(p(60, ME, "pwsh.exe", 300));
        t.push(p(61, 60, "node.exe", 200));
        t.push(p(62, 1, "mysqld.exe", 200));
        t.push(p(63, 62, "helper.exe", 100));
        let sys_pid = if cfg!(windows) { 4 } else { 1 };
        let ls: Vec<Listen> = [(61, 3000u16), (62, 3306), (sys_pid, 445)].iter().map(|&(pid, port)| Listen { pid, port }).collect();
        t.push(p(sys_pid, 0, "System", 9999));
        let h = |port| holder_of(&t, &ls, &[ME], Some(1), port);
        assert!(h(3000).unwrap().protected.is_some(), "Kovra's own");
        let m = h(3306).unwrap();
        assert!(m.protected.is_none());
        assert_eq!((m.pid, m.name.as_str()), (62, "mysqld.exe"));
        assert_eq!(m.tree.iter().map(|x| x.pid).collect::<Vec<_>>(), [62, 63]);
        assert!(h(445).unwrap().protected.is_some(), "system");
        assert!(h(1234).is_none());
    }

    #[test]
    fn a_tree_is_taken_down_from_the_leaves_up() {
        let mut t = base();
        t.push(p(500, 12, "node.exe", 400));
        t.push(p(501, 500, "a.exe", 390));
        t.push(p(502, 501, "b.exe", 380));
        t.push(p(503, 500, "c.exe", 370));
        let order: Vec<u32> = kill_order(&t, 500).into_iter().map(|x| x.0).collect();
        assert_eq!(order, [502, 501, 503, 500]);
        assert!(kill_order(&t, 123_456).is_empty());
    }
}
