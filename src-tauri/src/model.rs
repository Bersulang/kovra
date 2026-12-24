//! Serde types shared by the store, the planner and the supervisor.

use indexmap::IndexMap;
use serde::{Deserialize, Deserializer, Serialize};
use std::collections::BTreeMap;

pub(crate) fn de_str_map<'de, D>(d: D) -> Result<IndexMap<String, String>, D::Error>
where
    D: Deserializer<'de>,
{
    // YAML users write `PORT: 80` or `DEBUG: true`; accept scalars and stringify them.
    #[derive(Deserialize)]
    #[serde(untagged)]
    enum Scalar {
        Str(String),
        Int(i64),
        Float(f64),
        Bool(bool),
        Null(()),
    }
    let m: IndexMap<String, Scalar> = IndexMap::deserialize(d)?;
    Ok(m.into_iter()
        .map(|(k, v)| {
            let s = match v {
                Scalar::Str(s) => s,
                Scalar::Int(i) => i.to_string(),
                Scalar::Float(f) => f.to_string(),
                Scalar::Bool(b) => b.to_string(),
                Scalar::Null(()) => String::new(),
            };
            (k, s)
        })
        .collect())
}

/// How a link writes its address into the variable.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LinkMode {
    /// The whole value becomes the address (`VITE_API_URL=http://127.0.0.1:8011`).
    #[default]
    Replace,
    /// The variable is a comma-separated list: the project's own value stays, the address of this
    /// environment's service (`localhost` and `127.0.0.1` spellings) is added to it.
    Append,
}

/// "Environment variable `env` carries the address of service `service`".
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Link {
    /// Variable the service reads (`VITE_API_URL`).
    pub env: String,
    /// `repo/service` whose address goes into the variable.
    pub service: String,
    /// Host used in the address; `127.0.0.1` when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host: Option<String>,
    /// Found by scanning the project files (as opposed to added by hand).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub auto: bool,
    /// Absent in files written before append mode existed: read as `replace`, unless the variable
    /// turns out to hold a list (`hints::upgrade_links`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<LinkMode>,
}

impl Link {
    pub fn mode(&self) -> LinkMode {
        self.mode.unwrap_or_default()
    }

    pub fn host_or_default(&self) -> &str {
        self.host.as_deref().filter(|h| !h.trim().is_empty()).unwrap_or("127.0.0.1")
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct ServiceDef {
    /// Launch preset id (`launchers::SPECS`) or `custom`. Absent: `custom` when `cmd` is set.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub launcher: Option<String>,
    /// The command; only used for the `custom` launcher.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub cmd: String,
    /// Relative to the worktree root; may be empty.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub cwd: String,
    /// Default port (the port the main environment uses).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub port: Option<u16>,
    /// Variable through which the program reads its port.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub port_env: Option<String>,
    /// `Some(false)`: always run a single instance; `Some(true)`/`None`: whatever the start method allows.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub change_port: Option<bool>,
    /// JS projects: the `package.json` script to run.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub script: Option<String>,
    /// Spring Boot profile.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub profile: Option<String>,
    #[serde(
        default,
        deserialize_with = "de_str_map",
        skip_serializing_if = "IndexMap::is_empty"
    )]
    pub env: IndexMap<String, String>,
    /// Services (`repo/service`) that must be ready before this one starts. Empty: start in parallel.
    #[serde(default, alias = "depends_on", skip_serializing_if = "Vec::is_empty")]
    pub wait_for: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ready_log: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub links: Vec<Link>,
    /// "配置文件变动时自动重启": `None` off; `Some(patterns)` restart the running service when a file matching one of
    /// these patterns (relative to its working folder, `cfgwatch`) changes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub restart_on_change: Option<Vec<String>>,
}

impl ServiceDef {
    pub fn custom(cmd: &str) -> Self {
        ServiceDef { launcher: Some("custom".into()), cmd: cmd.into(), ..Default::default() }
    }

    pub fn is_custom(&self) -> bool {
        match self.launcher.as_deref() {
            None => true,
            Some(l) => l == "custom",
        }
    }

    /// `port_env` with the empty string treated as "not set".
    pub fn port_env_name(&self) -> Option<&str> {
        self.port_env.as_deref().filter(|s| !s.trim().is_empty())
    }

    pub fn ready_log_pattern(&self) -> Option<&str> {
        self.ready_log.as_deref().filter(|s| !s.trim().is_empty())
    }

    pub fn uses_port_template(&self) -> bool {
        has_port_template(&self.cmd) || self.env.values().any(|v| has_port_template(v))
    }
}

pub fn has_port_template(s: &str) -> bool {
    let mut rest = s;
    while let Some(i) = rest.find("{{") {
        let after = &rest[i + 2..];
        if let Some(j) = after.find("}}") {
            if after[..j].trim() == "port" {
                return true;
            }
            rest = &after[j + 2..];
        } else {
            break;
        }
    }
    false
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Repo {
    pub name: String,
    /// The repository's own directory ("main directory").
    pub path: String,
    #[serde(default)]
    pub services: IndexMap<String, ServiceDef>,
}

/// A remembered environment: which directory each repository uses (never a branch name).
/// Worktrees found on disk are grouped once and the result is stored here; so are environments
/// created in Kovra and manual adjustments.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct EnvRecord {
    pub id: String,
    /// Display name override.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub hidden: bool,
    /// Grouped automatically when its worktrees were first discovered (and remembered since then),
    /// as opposed to created in Kovra. Only these take in worktrees that are discovered later.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub auto: bool,
    /// repo name -> worktree path of the environment's own worktree; `null`/absent: the repository is not in this environment.
    #[serde(default)]
    pub members: BTreeMap<String, Option<String>>,
    /// repo name -> what is left of a worktree whose deletion could not finish: git has given it up, but files in the folder were in use.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub leftovers: BTreeMap<String, Leftover>,
}

/// The folder of a worktree that was deleted as far as possible.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Leftover {
    pub path: String,
    /// When (Unix milliseconds) git had found the worktree clean and gave it up. A file that is newer is not part of what was deleted.
    pub since_ms: u64,
}

fn default_dir_pattern() -> String {
    "{repo}_{env}".into()
}
fn default_branch_pattern() -> String {
    "feature/{env}".into()
}
/// Git-ignored local configuration files copied into a new worktree.
pub fn default_copy_files() -> Vec<String> {
    [".env", ".env.*", "application-local.*", "config.local.*", "local.settings.json"].map(String::from).to_vec()
}

/// The list that was the default before `.env` was added; project files that still hold exactly
/// this list are upgraded to the new default when they are read.
pub fn old_default_copy_files() -> Vec<String> {
    [".env*.local", "application-local.*", "config.local.*", "local.settings.json"].map(String::from).to_vec()
}

impl Project {
    /// Replace the old default copy list by the new one (a list the user edited stays as it is).
    /// Returns whether anything changed.
    pub fn upgrade_copy_files(&mut self) -> bool {
        if self.settings.copy_files == old_default_copy_files() {
            self.settings.copy_files = default_copy_files();
            true
        } else {
            false
        }
    }
}
fn yes() -> bool {
    true
}

/// "新建环境" defaults and the pre-start preparation switch.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct ProjectSettings {
    /// Directory of a new worktree, relative to the folder that contains the repository.
    pub dir_pattern: String,
    pub branch_pattern: String,
    /// Glob patterns of git-ignored local files copied into a new worktree.
    pub copy_files: Vec<String>,
    /// Install missing dependencies before a service starts.
    pub auto_prepare: bool,
    /// Repositories ticked the last time an environment was created.
    pub last_repos: Option<Vec<String>>,
    /// repo -> base branch used the last time.
    pub base_branches: BTreeMap<String, String>,
}

impl Default for ProjectSettings {
    fn default() -> Self {
        Self {
            dir_pattern: default_dir_pattern(),
            branch_pattern: default_branch_pattern(),
            copy_files: default_copy_files(),
            auto_prepare: yes(),
            last_repos: None,
            base_branches: BTreeMap::new(),
        }
    }
}

/// Where the port of a service comes from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PortSource {
    /// Given out by Kovra (non-main environments), or none at all.
    #[default]
    Auto,
    /// The project's default port (main environment).
    Default,
    /// Chosen by the user.
    User,
}

/// worktree path (normalised) -> `repo/service` -> port
pub type PortMap = BTreeMap<String, BTreeMap<String, u16>>;

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Project {
    #[serde(default)]
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub repos: Vec<Repo>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub envs: Vec<EnvRecord>,
    /// Ports handed out to services of non-main environments, remembered per worktree.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub ports: PortMap,
    /// Ports the user chose, in the same shape as `ports`: per worktree, including the
    /// main directories. Allocation never changes them and hands out nothing that is in here.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub user_ports: PortMap,
    #[serde(default)]
    pub settings: ProjectSettings,
}

/// Contents of a repo's optional `.kovra.yaml`.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct KovraFile {
    #[serde(default)]
    pub services: IndexMap<String, ServiceDef>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Theme {
    #[default]
    System,
    Light,
    Dark,
}

/// A theme the settings file names but this version does not have (one that was tried and removed) reads as `System`, so the
/// settings still load.
fn lenient_theme<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Theme, D::Error> {
    let s = String::deserialize(d)?;
    Ok(match s.as_str() {
        "light" => Theme::Light,
        "dark" => Theme::Dark,
        _ => Theme::System,
    })
}

/// The interface language: the system's (Chinese when it is Chinese, English otherwise), or one of the two.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Language {
    #[default]
    System,
    Zh,
    En,
}

/// A language the settings file names but this version does not know reads as `System`, so the settings still load.
fn lenient_language<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Language, D::Error> {
    let s = String::deserialize(d)?;
    Ok(match s.as_str() {
        "zh" => Language::Zh,
        "en" => Language::En,
        _ => Language::System,
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CloseBehavior {
    #[default]
    Ask,
    StopAndExit,
    MinimizeToTray,
}

/// Default terminal font size (px).
pub const DEFAULT_TERMINAL_FONT: u8 = 13;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Settings {
    #[serde(deserialize_with = "lenient_theme")]
    pub theme: Theme,
    #[serde(deserialize_with = "lenient_language")]
    pub language: Language,
    pub close_behavior: CloseBehavior,
    /// Font size of the terminals (12-18).
    pub terminal_font_size: u8,
    /// Id of the shell new terminals start (`pwsh`, `powershell`, `cmd`, `git-bash`); absent: the first one found.
    pub default_shell: Option<String>,
    /// Look for a new version in the background after start (at most once a day).
    pub auto_check_updates: bool,
}

impl Default for Settings {
    fn default() -> Self {
        Self { theme: Theme::System, language: Language::System, close_behavior: CloseBehavior::Ask, terminal_font_size: DEFAULT_TERMINAL_FONT, default_shell: None, auto_check_updates: true }
    }
}

impl Settings {
    pub fn is_valid(&self) -> bool {
        (12..=18).contains(&self.terminal_font_size)
    }

    /// The settings made of every field that is valid, and the names of the ones that are not (they have their default).
    pub fn from_fields(fields: serde_json::Map<String, serde_json::Value>) -> (Settings, Vec<String>) {
        let mut good = serde_json::Map::new();
        let mut bad = vec![];
        for (k, v) in fields {
            let one = serde_json::Map::from_iter([(k.clone(), v.clone())]);
            if serde_json::from_value::<Settings>(one.into()).is_ok_and(|s| s.is_valid()) {
                good.insert(k, v);
            } else {
                bad.push(k);
            }
        }
        (serde_json::from_value(good.into()).unwrap_or_default(), bad)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ServiceStatus {
    #[default]
    NotStarted,
    Starting,
    Running,
    Stopped,
    Crashed,
    /// Not run by Kovra, but its port is held by a process Kovra did not start. Only
    /// ever a state of the view, never of a run.
    External,
}

impl ServiceStatus {
    pub fn is_active(self) -> bool {
        matches!(self, ServiceStatus::Starting | ServiceStatus::Running)
    }
}

/// Runtime snapshot of one service.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct ServiceRuntime {
    pub status: ServiceStatus,
    pub pid: Option<u32>,
    pub started_at_ms: Option<u64>,
    /// When the process last exited (stopped / crashed).
    pub exited_at_ms: Option<u64>,
    pub exit_code: Option<i32>,
    /// `repo/service` of the upstream whose failure kept this service from starting.
    pub blocked_by: Option<String>,
    /// Human readable reason for `crashed` (e.g. `ready timeout`), or what a `starting` service waits for before its command runs
    /// (another service that is installing dependencies in the same folder).
    pub reason: Option<String>,
    /// The terminal (shell) of the service, once it has one.
    pub term: Option<String>,
    /// The command the user ran by hand that made the service run: it is the service's current command until it is
    /// reset (or pinned in the project file). `None`: the one Kovra assembles.
    pub custom_command: Option<String>,
    /// CPU share (percent of the whole machine) of the process tree, smoothed over 3 samples; `None`: not running or no sample yet.
    pub cpu_pct: Option<f64>,
    /// Working set of the process tree, bytes.
    pub mem_bytes: Option<u64>,
    /// The service's own processes listen on these ports and not on the configured one (the program chose its port itself):
    /// it counts as running, and the page says so and offers to use that port.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub listening_elsewhere: Option<Vec<u16>>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_theme_this_version_does_not_have_reads_as_system() {
        let s: Settings = serde_json::from_str(r#"{"theme":"glass","terminal_font_size":14}"#).unwrap();
        assert_eq!((s.theme, s.terminal_font_size), (Theme::System, 14));
        let d: Settings = serde_json::from_str(r#"{"theme":"dark"}"#).unwrap();
        assert_eq!(d.theme, Theme::Dark);
    }

    #[test]
    fn the_language_defaults_to_the_system_and_unknown_ones_read_as_system() {
        // a settings file from before the setting existed
        let old: Settings = serde_json::from_str(r#"{"theme":"dark"}"#).unwrap();
        assert_eq!(old.language, Language::System);
        let en: Settings = serde_json::from_str(r#"{"language":"en"}"#).unwrap();
        assert_eq!(en.language, Language::En);
        let zh: Settings = serde_json::from_str(r#"{"language":"zh"}"#).unwrap();
        assert_eq!(zh.language, Language::Zh);
        let other: Settings = serde_json::from_str(r#"{"language":"fr","terminal_font_size":15}"#).unwrap();
        assert_eq!((other.language, other.terminal_font_size), (Language::System, 15));
        assert_eq!(serde_json::to_value(Language::En).unwrap(), "en");
    }

    #[test]
    fn parses_project_yaml() {
        let y = r#"
id: demo
name: Demo
repos:
  - name: auth
    path: C:/Users/x/code/auth
    services:
      api:
        launcher: custom
        cmd: "node server.js"
        port: 9000
        change_port: false
  - name: frontend
    path: C:/x/frontend
    services:
      web:
        launcher: vite
        script: dev:local
        env: { N: 5, B: true }
        wait_for: ["backend/api"]
        links:
          - { env: VITE_API, service: "backend/api", host: localhost, auto: true }
envs:
  - id: "682"
    name: Login
    members: { frontend: "C:/x/frontend_682", backend: null }
settings:
  dir_pattern: "{repo}-{env}"
"#;
        let p: Project = serde_yaml::from_str(y).unwrap();
        assert_eq!(p.repos.len(), 2);
        let auth = &p.repos[0].services["api"];
        assert!(auth.is_custom());
        assert_eq!(auth.change_port, Some(false));
        let web = &p.repos[1].services["web"];
        assert!(!web.is_custom());
        assert_eq!(web.script.as_deref(), Some("dev:local"));
        assert_eq!(web.env["N"], "5");
        assert_eq!(web.env["B"], "true");
        assert_eq!(web.links[0].host_or_default(), "localhost");
        assert_eq!(p.envs[0].members["backend"], None);
        assert_eq!(p.settings.dir_pattern, "{repo}-{env}");
        assert!(p.settings.auto_prepare, "defaults fill the rest");
        assert_eq!(p.settings.branch_pattern, "feature/{env}");
        // roundtrip
        let out = serde_yaml::to_string(&p).unwrap();
        let back: Project = serde_yaml::from_str(&out).unwrap();
        assert_eq!(p, back);
    }

    #[test]
    fn depends_on_is_still_read_as_wait_for() {
        let d: ServiceDef = serde_yaml::from_str("cmd: x\ndepends_on: [a/b]").unwrap();
        assert_eq!(d.wait_for, vec!["a/b"]);
        assert!(d.is_custom());
    }

    #[test]
    fn settings_defaults_fill_missing() {
        let s: Settings = serde_json::from_str(r#"{"theme":"dark","port_base":123}"#).unwrap();
        assert_eq!(s.theme, Theme::Dark);
        assert_eq!(s.terminal_font_size, DEFAULT_TERMINAL_FONT);
        assert_eq!(s.default_shell, None);
        // a settings file written before the log line limit was dropped still loads
        let old: Settings = serde_json::from_str(r#"{"theme":"light","log_lines":2000}"#).unwrap();
        assert_eq!(old.theme, Theme::Light);
        let c: Settings = serde_json::from_str(r#"{"close_behavior":"minimize_to_tray"}"#).unwrap();
        assert_eq!(c.close_behavior, CloseBehavior::MinimizeToTray);
        // settings.json files from before the updater load with the check on, and an explicit off sticks
        assert!(c.auto_check_updates);
        let off: Settings = serde_json::from_str(r#"{"auto_check_updates":false}"#).unwrap();
        assert!(!off.auto_check_updates);
    }

    #[test]
    fn port_template_detection() {
        let d = ServiceDef { cmd: "x {{ port }}".into(), ..Default::default() };
        assert!(d.uses_port_template());
        let d = ServiceDef { cmd: "x {{env}}".into(), ..Default::default() };
        assert!(!d.uses_port_template());
    }

    #[test]
    fn link_mode_is_optional_and_roundtrips() {
        let y = "name: P\nrepos:\n  - name: a\n    path: C:/a\n    services:\n      s:\n        cmd: x\n        links:\n          - { env: A, service: b/c }\n          - { env: B, service: b/c, mode: append }\n";
        let p: Project = serde_yaml::from_str(y).unwrap();
        let links = &p.repos[0].services["s"].links;
        assert_eq!((links[0].mode, links[0].mode()), (None, LinkMode::Replace), "old files read as replace");
        assert_eq!(links[1].mode(), LinkMode::Append);
        let out = serde_yaml::to_string(&p).unwrap();
        assert!(out.contains("mode: append") && !out.contains("mode: replace"), "{out}");
        assert_eq!(serde_yaml::from_str::<Project>(&out).unwrap(), p);
    }
}
