//! Persistence: project files, `settings.json` and log paths.

use crate::envs::slugify;
use crate::hints;
use crate::model::*;
use crate::paths::{sanitize_component, kovra_home};
use serde::Serialize;
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

static TMP_COUNTER: AtomicU64 = AtomicU64::new(0);

#[derive(Clone)]
pub struct Store {
    home: PathBuf,
    lock: Arc<Mutex<()>>,
    /// What was wrong with the settings file when it was read last, and whether the user was told.
    settings_notice: Arc<Mutex<(String, bool)>>,
}

/// A project file that cannot be read. The file is never written to in this state.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct UnreadableProject {
    pub id: String,
    /// The name as far as the file still gives it away, else the id.
    pub name: String,
    pub path: String,
    pub error: String,
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct ProjectList {
    pub projects: Vec<Project>,
    pub unreadable: Vec<UnreadableProject>,
}

/// The text of a data file. One that is not UTF-8 (an editor saved it in the system's old encoding) is told apart from one that is
/// gone or locked.
fn read_text(path: &Path) -> Result<String, String> {
    let bytes = std::fs::read(path).map_err(|e| trf!("读取 {} 失败：{e}", "Couldn't read {}: {e}", path.display()))?;
    String::from_utf8(bytes).map_err(|_| trf!("读取 {} 失败：文件不是 UTF-8 编码，请用 UTF-8 重新保存", "Couldn't read {}: the file isn't UTF-8; save it as UTF-8 again", path.display()))
}

fn write_atomic(path: &Path, contents: &str) -> Result<(), String> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| trf!("创建目录 {} 失败：{e}", "Couldn't create the folder {}: {e}", dir.display()))?;
    }
    let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("file");
    let seq = TMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    let tmp = path.with_file_name(format!("{}.{}.{}.tmp", name, std::process::id(), seq));
    std::fs::write(&tmp, contents).map_err(|e| trf!("写入 {} 失败：{e}", "Couldn't write {}: {e}", tmp.display()))?;
    if let Err(e) = std::fs::rename(&tmp, path) {
        let _ = std::fs::remove_file(&tmp);
        return Err(trf!("写入 {} 失败：{e}", "Couldn't write {}: {e}", path.display()));
    }
    Ok(())
}

pub fn validate_id(id: &str) -> Result<(), String> {
    let ok = !id.is_empty()
        && id.len() <= 64
        && id
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' || c == '_')
        && !id.starts_with('-');
    if ok {
        Ok(())
    } else {
        Err(trf!("项目 id “{id}” 不合法（只能包含小写字母、数字、- 和 _）", "The project id “{id}” is invalid (lowercase letters, digits, - and _ only)"))
    }
}

fn validate_project(p: &Project) -> Result<(), String> {
    if p.name.trim().is_empty() {
        return Err(tr!("项目名称不能为空", "The project name can't be empty").into());
    }
    let bad = |s: &str| s.trim().is_empty() || s.contains('/') || s.contains("::") || s.contains('\\');
    let mut seen = std::collections::HashSet::new();
    for r in &p.repos {
        if bad(&r.name) {
            return Err(trf!("仓库名“{}”不合法（不能为空，不能包含 / \\ ::）", "The repository name “{}” is invalid (it can't be empty or contain / \\ ::)", r.name));
        }
        if !seen.insert(r.name.as_str()) {
            return Err(trf!("仓库名“{}”重复", "The repository name “{}” is used twice", r.name));
        }
        if r.path.trim().is_empty() {
            return Err(trf!("仓库 {} 缺少路径", "Repository {} has no path", r.name));
        }
        for (sname, def) in &r.services {
            if bad(sname) {
                return Err(trf!("服务名“{}/{}”不合法", "The service name “{}/{}” is invalid", r.name, sname));
            }
            if def.is_custom() && def.cmd.trim().is_empty() {
                return Err(trf!("服务 {}/{} 选了“自定义命令”但没有填写命令", "Service {}/{} is set to “Custom command” but has no command", r.name, sname));
            }
            if let Some(p) = def.port
                && p == 0
            {
                return Err(trf!("服务 {}/{} 的端口不合法", "The port of service {}/{} is invalid", r.name, sname));
            }
        }
    }
    Ok(())
}

/// The `name:` of a project file that cannot be parsed.
fn name_in(path: &Path) -> Option<String> {
    let bytes = std::fs::read(path).ok()?;
    let text = std::str::from_utf8(&bytes).ok()?;
    let line = text.lines().find_map(|l| l.strip_prefix("name:"))?;
    let name = line.trim().trim_matches(['"', '\'']).trim();
    (!name.is_empty()).then(|| name.to_string())
}

impl Store {
    pub fn new(home: impl Into<PathBuf>) -> Self {
        Self { home: home.into(), lock: Default::default(), settings_notice: Default::default() }
    }

    /// Uses `KOVRA_HOME`, falling back to `~/.kovra`.
    pub fn from_env() -> Self {
        Self::new(kovra_home())
    }

    pub fn home(&self) -> &Path {
        &self.home
    }

    fn projects_dir(&self) -> PathBuf {
        self.home.join("projects")
    }

    /// Path of the project file (the file need not exist yet).
    pub fn project_path(&self, id: &str) -> Result<PathBuf, String> {
        validate_id(id)?;
        Ok(self.project_file(id))
    }

    fn project_file(&self, id: &str) -> PathBuf {
        self.projects_dir().join(format!("{id}.yaml"))
    }

    /// `<home>/logs`
    pub fn logs_dir(&self) -> PathBuf {
        self.home.join("logs")
    }

    /// `<home>/logs/<project-id>`
    pub fn project_logs_dir(&self, project_id: &str) -> PathBuf {
        self.logs_dir().join(sanitize_component(project_id))
    }

    /// `<home>/logs/<project-id>/<env>/<repo>__<service>.log`
    pub fn log_path(&self, project_id: &str, env: &str, repo: &str, service: &str) -> PathBuf {
        self.project_logs_dir(project_id)
            .join(sanitize_component(env))
            .join(format!("{}__{}.log", sanitize_component(repo), sanitize_component(service)))
    }

    // ---- projects ----

    /// The projects that can be read, and the files that cannot: one bad file must not take the others with it.
    pub fn read_projects(&self) -> Result<ProjectList, String> {
        let _g = self.lock.lock().unwrap();
        let dir = self.projects_dir();
        let mut out = ProjectList::default();
        if !dir.is_dir() {
            return Ok(out);
        }
        let rd = std::fs::read_dir(&dir).map_err(|e| trf!("读取 {} 失败：{e}", "Couldn't read {}: {e}", dir.display()))?;
        for ent in rd.flatten() {
            let p = ent.path();
            if p.extension().and_then(|e| e.to_str()) != Some("yaml") {
                continue;
            }
            let id = p.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
            match self.read_project_locked(&id) {
                Ok(pr) => out.projects.push(pr),
                Err(error) => out.unreadable.push(UnreadableProject { name: name_in(&p).unwrap_or_else(|| id.clone()), path: p.to_string_lossy().into_owned(), id, error }),
            }
        }
        out.projects.sort_by(|a, b| a.id.cmp(&b.id));
        out.unreadable.sort_by(|a, b| a.id.cmp(&b.id));
        Ok(out)
    }

    /// [`Self::read_projects`] without the unreadable ones.
    pub fn list_projects(&self) -> Result<Vec<Project>, String> {
        self.read_projects().map(|l| l.projects)
    }

    /// Every port that the other projects have: given out, chosen by the user, or the default of a service.
    pub fn ports_of_others(&self, project_id: &str) -> HashSet<u16> {
        let others = self.list_projects().unwrap_or_default();
        let others = others.iter().filter(|p| p.id != project_id);
        others
            .flat_map(|p| {
                let given = p.ports.values().chain(p.user_ports.values()).flat_map(|m| m.values().copied());
                given.chain(p.repos.iter().flat_map(|r| r.services.values().filter_map(|d| d.port)))
            })
            .collect()
    }

    fn read_project_locked(&self, id: &str) -> Result<Project, String> {
        validate_id(id)?;
        let p = self.project_file(id);
        if !p.exists() {
            return Err(trf!("项目 {id} 不存在", "Project {id} does not exist"));
        }
        let text = read_text(&p)?;
        let mut pr: Project = serde_yaml::from_str(&text).map_err(|e| trf!("解析 {} 失败：{e}", "Couldn't parse {}: {e}", p.display()))?;
        pr.id = id.to_string();
        self.upgrade_links_locked(&mut pr);
        Ok(pr)
    }

    /// Links without a mode (project files from before append mode) get one decided from the
    /// project's own configuration files, and the decision is stored (best effort).
    /// Caller must hold `self.lock`.
    fn upgrade_links_locked(&self, p: &mut Project) {
        // the copy list is upgraded in the same pass (old default -> new default)
        let copy = p.upgrade_copy_files();
        if hints::upgrade_links(p) || copy {
            let _ = self.write_project_locked(p);
        }
    }

    pub fn get_project(&self, id: &str) -> Result<Project, String> {
        validate_id(id)?;
        let _g = self.lock.lock().unwrap();
        self.read_project_locked(id)
    }

    /// Caller must hold `self.lock`.
    fn write_project_locked(&self, p: &Project) -> Result<(), String> {
        let text = serde_yaml::to_string(p).map_err(|e| trf!("序列化项目失败：{e}", "Couldn't serialize the project: {e}"))?;
        write_atomic(&self.project_file(&p.id), &text)
    }

    /// Save a project. An empty `id` is generated from the name (unique slug).
    pub fn save_project(&self, mut p: Project) -> Result<Project, String> {
        validate_project(&p)?;
        let _g = self.lock.lock().unwrap();
        if p.id.trim().is_empty() {
            let mut base = slugify(&p.name);
            base.truncate(56);
            base = base.trim_end_matches('-').to_string();
            if base.is_empty() {
                base = "project".into();
            }
            let mut id = base.clone();
            let mut n = 2;
            while self.project_file(&id).exists() {
                id = format!("{base}-{n}");
                n += 1;
            }
            p.id = id;
        }
        validate_id(&p.id)?;
        if self.project_file(&p.id).exists() {
            // (what is in a file that cannot be read is the user's to repair, not to lose)
            self.read_project_locked(&p.id)?;
        }
        self.write_project_locked(&p)?;
        Ok(p)
    }

    /// Read-modify-write of one project under the store lock.
    pub fn update_project<T>(&self, id: &str, f: impl FnOnce(&mut Project) -> Result<T, String>) -> Result<T, String> {
        let _g = self.lock.lock().unwrap();
        let mut p = self.read_project_locked(id)?;
        let before = p.clone();
        let out = f(&mut p)?;
        if p != before {
            validate_project(&p)?;
            self.write_project_locked(&p)?;
        }
        Ok(out)
    }

    pub fn delete_project(&self, id: &str) -> Result<(), String> {
        validate_id(id)?;
        let _g = self.lock.lock().unwrap();
        let p = self.project_file(id);
        if !p.exists() {
            return Err(trf!("项目 {id} 不存在", "Project {id} does not exist"));
        }
        std::fs::remove_file(&p).map_err(|e| trf!("删除 {} 失败：{e}", "Couldn't delete {}: {e}", p.display()))
    }

    // ---- settings ----

    /// The settings. A damaged file does not stop anything: a copy of it is kept and the defaults are used, and a single value that is
    /// not valid only loses that value ([`Self::take_settings_notice`] says so). An error means that the file is there but cannot be
    /// opened right now.
    pub fn load_settings(&self) -> Result<Settings, String> {
        let p = self.home.join("settings.json");
        if !p.exists() {
            return Ok(Settings::default());
        }
        let bytes = std::fs::read(&p).map_err(|e| trf!("读取 {} 失败：{e}", "Couldn't read {}: {e}", p.display()))?;
        let text = String::from_utf8_lossy(&bytes);
        let text = text.trim_start_matches('\u{feff}');
        if let Ok(s) = serde_json::from_str::<Settings>(text)
            && s.is_valid()
        {
            *self.settings_notice.lock().unwrap() = Default::default();
            return Ok(s);
        }
        let (settings, notice) = match serde_json::from_str::<serde_json::Map<String, serde_json::Value>>(text) {
            Ok(fields) => {
                let (s, bad) = Settings::from_fields(fields);
                let bad = bad.join(if crate::i18n::is_en() { ", " } else { "、" });
                (s, trf!("设置文件 {} 里 {bad} 的值无效，已改用默认值；其它设置不受影响。", "The value of {bad} in the settings file {} isn't valid, so the default is used; the other settings are unaffected.", p.display()))
            }
            Err(e) => {
                let kept = self.keep_damaged_settings(&bytes);
                let kept = kept.map(|k| trf!("原来的内容保存在 {}。", "Its contents are kept in {}.", k.display())).unwrap_or_default();
                (Settings::default(), trf!("设置文件 {} 读不出来（{e}），现在用的是默认设置。{kept}", "The settings file {} can't be read ({e}), so the default settings are used. {kept}", p.display()))
            }
        };
        let mut g = self.settings_notice.lock().unwrap();
        if g.0 != notice {
            *g = (notice, false);
        }
        Ok(settings)
    }

    /// What is wrong with the settings file, for the user: only once for the same problem.
    pub fn take_settings_notice(&self) -> Option<String> {
        let _ = self.load_settings();
        let mut g = self.settings_notice.lock().unwrap();
        (!g.0.is_empty() && !std::mem::replace(&mut g.1, true)).then(|| g.0.trim_end().to_string())
    }

    /// Copy a damaged settings file to `settings.damaged.json` (`-2`, `-3` … beside copies with other contents): the next save replaces it.
    fn keep_damaged_settings(&self, bytes: &[u8]) -> Option<PathBuf> {
        for n in 1..100 {
            let name = if n == 1 { "settings.damaged.json".to_string() } else { format!("settings.damaged-{n}.json") };
            let copy = self.home.join(name);
            match std::fs::read(&copy) {
                Ok(b) if b == bytes => return Some(copy),
                Ok(_) => continue,
                Err(_) => return std::fs::write(&copy, bytes).ok().map(|_| copy),
            }
        }
        None
    }

    pub fn save_settings(&self, s: &Settings) -> Result<(), String> {
        if !s.is_valid() {
            return Err(tr!("终端字体大小需在 12–18 之间", "The terminal font size must be between 12 and 18").into());
        }
        let _g = self.lock.lock().unwrap();
        let text = serde_json::to_string_pretty(s).map_err(|e| e.to_string())?;
        write_atomic(&self.home.join("settings.json"), &text)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{EnvRecord, ServiceDef};

    fn project(name: &str) -> Project {
        Project {
            name: name.into(),
            repos: vec![Repo { name: "a".into(), path: "C:/a".into(), ..Default::default() }],
            ..Default::default()
        }
    }

    #[test]
    fn project_crud() {
        let d = tempfile::tempdir().unwrap();
        let st = Store::new(d.path());
        assert!(st.list_projects().unwrap().is_empty());
        let a = st.save_project(project("Demo")).unwrap();
        assert_eq!(a.id, "demo");
        assert_eq!(st.save_project(project("Demo")).unwrap().id, "demo-2");
        assert_eq!(st.save_project(project("测试")).unwrap().id, "project");
        let mut a2 = a.clone();
        a2.name = "Demo 2".into();
        st.save_project(a2).unwrap();
        assert_eq!(st.get_project("demo").unwrap().name, "Demo 2");
        assert_eq!(st.list_projects().unwrap().len(), 3);
        st.delete_project("demo").unwrap();
        assert!(st.get_project("demo").is_err());
        assert!(st.delete_project("demo").is_err());
    }

    #[test]
    fn rejects_bad_ids_and_names() {
        let d = tempfile::tempdir().unwrap();
        let st = Store::new(d.path());
        assert!(st.get_project("../x").is_err());
        let mut p = project("x");
        p.id = "Bad/Id".into();
        assert!(st.save_project(p).is_err());
        let mut p = project("x");
        p.repos.push(p.repos[0].clone());
        assert!(st.save_project(p).unwrap_err().contains("重复"));
        let mut p = project("x");
        p.repos[0].services.insert("s".into(), ServiceDef { launcher: Some("custom".into()), ..Default::default() });
        assert!(st.save_project(p).unwrap_err().contains("自定义命令"));
        let mut p = project("x");
        p.repos[0].services.insert("s".into(), ServiceDef::default());
        assert!(st.save_project(p).unwrap_err().contains("自定义命令"));
    }

    #[test]
    fn manual_adjustments_and_ports_persist() {
        let d = tempfile::tempdir().unwrap();
        let st = Store::new(d.path());
        let p = st.save_project(project("Demo")).unwrap();
        st.update_project(&p.id, |p| {
            p.envs.push(EnvRecord {
                id: "login".into(),
                name: Some("登录".into()),
                hidden: false,
                auto: false,
                members: [("a".to_string(), Some("C:/a_login".to_string()))].into(),
                ..Default::default()
            });
            p.ports.entry("c:/a_login".into()).or_default().insert("a/web".into(), 5183);
            Ok(())
        })
        .unwrap();
        // a new Store on the same directory sees it
        let again = Store::new(d.path()).get_project(&p.id).unwrap();
        assert_eq!(again.envs[0].name.as_deref(), Some("登录"));
        assert_eq!(again.envs[0].members["a"].as_deref(), Some("C:/a_login"));
        assert_eq!(again.ports["c:/a_login"]["a/web"], 5183);
        // a failing closure writes nothing
        let r: Result<(), String> = st.update_project(&p.id, |p| {
            p.name = "changed".into();
            Err("nope".into())
        });
        assert!(r.is_err());
        assert_eq!(st.get_project(&p.id).unwrap().name, "Demo");
    }

    #[test]
    fn the_old_default_copy_list_is_upgraded_on_read_and_edited_lists_are_left_alone() {
        use crate::model::{default_copy_files, old_default_copy_files};
        let d = tempfile::tempdir().unwrap();
        let st = Store::new(d.path());
        let mut p = project("Old");
        p.settings.copy_files = old_default_copy_files();
        let old = st.save_project(p).unwrap();
        let mut q = project("Edited");
        q.settings.copy_files = vec![".env*.local".into(), "my.secret".into()];
        let edited = st.save_project(q).unwrap();
        let mut r = project("Reordered");
        r.settings.copy_files = old_default_copy_files().into_iter().rev().collect();
        let reordered = st.save_project(r).unwrap();
        assert_eq!(st.get_project(&old.id).unwrap().settings.copy_files, default_copy_files());
        assert!(default_copy_files().contains(&".env".to_string()));
        assert_eq!(st.get_project(&edited.id).unwrap().settings.copy_files, vec![".env*.local".to_string(), "my.secret".to_string()]);
        assert_ne!(st.get_project(&reordered.id).unwrap().settings.copy_files, default_copy_files(), "not exactly the old default: untouched");
        // the upgrade was written back to the file
        let text = std::fs::read_to_string(st.project_path(&old.id).unwrap()).unwrap();
        assert!(text.lines().any(|l| l.trim() == "- .env"), "{text}");
        assert!(!text.contains(".env*.local"), "{text}");
    }

    #[test]
    fn settings_defaults_and_validation() {
        let d = tempfile::tempdir().unwrap();
        let st = Store::new(d.path());
        assert_eq!(st.load_settings().unwrap(), Settings::default());
        let s = Settings { terminal_font_size: 16, default_shell: Some("cmd".into()), ..Default::default() };
        st.save_settings(&s).unwrap();
        let back = st.load_settings().unwrap();
        assert_eq!((back.terminal_font_size, back.default_shell.as_deref()), (16, Some("cmd")));
        assert!(st.save_settings(&Settings { terminal_font_size: 5, ..Default::default() }).is_err());
        assert!(st.save_settings(&Settings { terminal_font_size: 40, ..Default::default() }).is_err());
        // a file from before the log line limit was dropped keeps loading
        std::fs::write(d.path().join("settings.json"), r#"{"theme":"dark","log_lines":3000}"#).unwrap();
        assert_eq!(st.load_settings().unwrap().theme, crate::model::Theme::Dark);
    }

    #[test]
    fn a_damaged_settings_file_is_kept_and_reported_once() {
        let d = tempfile::tempdir().unwrap();
        let st = Store::new(d.path());
        let file = d.path().join("settings.json");
        std::fs::write(&file, "{ \"theme\": \"dark\", ").unwrap();
        assert_eq!(st.load_settings().unwrap(), Settings::default());
        st.load_settings().unwrap();
        let copy = d.path().join("settings.damaged.json");
        assert_eq!(std::fs::read(&copy).unwrap(), std::fs::read(&file).unwrap());
        let told = st.take_settings_notice().unwrap();
        assert!(told.contains("settings.damaged.json"), "{told}");
        assert_eq!(st.take_settings_notice(), None, "once");
        // the next save makes the file whole again; the copy stays
        st.save_settings(&Settings { terminal_font_size: 15, ..Default::default() }).unwrap();
        assert_eq!(st.load_settings().unwrap().terminal_font_size, 15);
        assert!(copy.exists() && st.take_settings_notice().is_none());
        // damaged in another way: a second copy
        std::fs::write(&file, "nonsense").unwrap();
        st.load_settings().unwrap();
        assert!(d.path().join("settings.damaged-2.json").exists());
        assert!(st.take_settings_notice().is_some());
    }

    #[test]
    fn a_value_that_is_not_valid_only_loses_itself() {
        let d = tempfile::tempdir().unwrap();
        let st = Store::new(d.path());
        std::fs::write(d.path().join("settings.json"), "\u{feff}{\"theme\":\"dark\",\"close_behavior\":\"explode\",\"terminal_font_size\":99,\"default_shell\":\"cmd\",\"future\":1}").unwrap();
        let s = st.load_settings().unwrap();
        assert_eq!((s.theme, s.close_behavior, s.terminal_font_size, s.default_shell.as_deref()), (crate::model::Theme::Dark, Default::default(), Settings::default().terminal_font_size, Some("cmd")));
        let told = st.take_settings_notice().unwrap();
        assert!(told.contains("close_behavior") && told.contains("terminal_font_size") && !told.contains("future"), "{told}");
        st.save_settings(&s).unwrap();
        assert_eq!(st.load_settings().unwrap(), s);
    }

    #[test]
    fn an_unreadable_project_file_is_reported_and_left_alone() {
        let d = tempfile::tempdir().unwrap();
        let st = Store::new(d.path());
        let good = st.save_project(project("Good")).unwrap();
        let dir = d.path().join("projects");
        let typo = "name: Shop\nrepos:\n  - name: a\n    path: [unclosed\n";
        std::fs::write(dir.join("shop.yaml"), typo).unwrap();
        // 登录 in GBK
        std::fs::write(dir.join("gbk.yaml"), b"name: \xb5\xc7\xc2\xbc\nrepos: []\n").unwrap();
        std::fs::write(dir.join("My Project.yaml"), "name: Mine\n").unwrap();
        let l = st.read_projects().unwrap();
        assert_eq!(l.projects, [good]);
        let bad: Vec<(&str, &str)> = l.unreadable.iter().map(|u| (u.id.as_str(), u.name.as_str())).collect();
        assert_eq!(bad, [("My Project", "Mine"), ("gbk", "gbk"), ("shop", "Shop")]);
        assert!(l.unreadable[1].error.contains("UTF-8"), "{}", l.unreadable[1].error);
        assert!(l.unreadable[2].error.contains("shop.yaml") && l.unreadable[2].path.ends_with("shop.yaml"));
        assert!(!st.get_project("gbk").unwrap_err().contains("不存在"));
        // nothing writes to it
        assert!(st.update_project("shop", |_| Ok(())).is_err());
        assert!(st.save_project(Project { id: "shop".into(), ..project("Shop") }).is_err());
        assert_eq!(st.save_project(project("Shop")).unwrap().id, "shop-2", "its id is taken");
        assert_eq!(std::fs::read_to_string(dir.join("shop.yaml")).unwrap(), typo);
    }

    #[test]
    fn the_ports_of_the_other_projects() {
        let d = tempfile::tempdir().unwrap();
        let st = Store::new(d.path());
        let mut a = project("A");
        a.repos[0].services.insert("web".into(), ServiceDef { port: Some(5173), ..ServiceDef::custom("x") });
        a.ports.entry("c:/a_x".into()).or_default().insert("a/web".into(), 5183);
        a.user_ports.entry("c:/a_y".into()).or_default().insert("a/web".into(), 7000);
        st.save_project(a).unwrap();
        st.save_project(project("B")).unwrap();
        assert_eq!(st.ports_of_others("b"), [5173, 5183, 7000].into());
        assert!(st.ports_of_others("a").is_empty());
    }

    #[test]
    fn log_path_layout() {
        let st = Store::new("/h");
        let p = st.log_path("demo", "feat/login", "backend", "api");
        let s = p.to_string_lossy().replace('\\', "/");
        assert!(s.ends_with("/h/logs/demo/feat_login/backend__api.log"), "{s}");
    }

    #[test]
    fn links_without_mode_are_decided_when_the_project_is_read() {
        let d = tempfile::tempdir().unwrap();
        let repo = d.path().join("be");
        std::fs::create_dir_all(&repo).unwrap();
        std::fs::write(repo.join(".env"), "ORIGINS=http://127.0.0.1:5174,http://localhost:5174\nBASE=http://127.0.0.1:8000\n").unwrap();
        let st = Store::new(d.path().join("home"));
        std::fs::create_dir_all(d.path().join("home/projects")).unwrap();
        let y = format!(
            "name: P\nrepos:\n  - name: be\n    path: '{}'\n    services:\n      api:\n        cmd: x\n        links:\n          - {{ env: ORIGINS, service: fe/web, auto: true }}\n          - {{ env: BASE, service: auth/api, auto: true }}\n",
            repo.display()
        );
        let file = d.path().join("home/projects/p.yaml");
        std::fs::write(&file, y).unwrap();
        let p = st.get_project("p").unwrap();
        let links = &p.repos[0].services["api"].links;
        assert_eq!((links[0].mode, links[1].mode), (Some(LinkMode::Append), Some(LinkMode::Replace)));
        let text = std::fs::read_to_string(&file).unwrap();
        assert!(text.contains("mode: append") && text.contains("mode: replace"), "decision is stored: {text}");
        assert_eq!(st.list_projects().unwrap()[0].repos[0].services["api"].links[0].mode, Some(LinkMode::Append));
    }
}
