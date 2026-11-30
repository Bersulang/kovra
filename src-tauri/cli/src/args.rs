//! The command line: global options anywhere on the line, one command, its options and at most one service.

use crate::lang::Lang;

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Global {
    pub json: bool,
    pub project: Option<String>,
    pub env: Option<String>,
    pub cwd: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PathOp {
    Add,
    Remove,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Command {
    Status,
    Projects,
    /// `wait`: `Some(timeout seconds)` with `--wait`.
    Start { service: Option<String>, wait: Option<u64> },
    Stop { service: Option<String> },
    Restart { service: Option<String>, wait: Option<u64> },
    Wait { service: Option<String>, timeout: u64 },
    Logs { service: Option<String>, lines: u64, errors: bool, all_runs: bool },
    Env { service: Option<String> },
    Mcp,
    Version,
    /// `kovra help [command]`, `kovra [command] --help`.
    Help(Option<String>),
    /// `__path add|remove [dir]`: the folder defaults to the exe's own.
    Path(PathOp, Option<String>),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Cli {
    pub global: Global,
    pub command: Command,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ArgError {
    NoCommand,
    UnknownCommand(String),
    UnknownOption(String),
    /// The option takes a value and none followed.
    MissingValue(String),
    /// `--flag=value` for an option without a value.
    UnexpectedValue(String),
    BadNumber { option: String, value: String, min: u64, max: u64 },
    /// An option the command does not take.
    NotForCommand { option: String, command: String },
    /// A positional argument the command does not take.
    ExtraArgument(String),
    /// `help` for a command that does not exist.
    UnknownHelpTopic(String),
    /// `__path` without `add` / `remove`.
    BadPathOp,
}

impl ArgError {
    pub fn message(&self, lang: Lang) -> String {
        let zh = lang == Lang::Zh;
        match self {
            ArgError::NoCommand => lang.t("没有给出命令。", "No command given.").to_string(),
            ArgError::UnknownCommand(c) | ArgError::UnknownHelpTopic(c) => {
                if zh { format!("未知的命令：{c}") } else { format!("Unknown command: {c}") }
            }
            ArgError::UnknownOption(o) => {
                if zh { format!("未知的选项：{o}") } else { format!("Unknown option: {o}") }
            }
            ArgError::MissingValue(o) => {
                if zh { format!("选项 {o} 需要一个值") } else { format!("Option {o} needs a value") }
            }
            ArgError::UnexpectedValue(o) => {
                if zh { format!("选项 {o} 不接受值") } else { format!("Option {o} does not take a value") }
            }
            ArgError::BadNumber { option, value, min, max } => {
                if zh {
                    format!("{option} 需要 {min} 到 {max} 之间的整数，而不是 “{value}”")
                } else {
                    format!("{option} needs a whole number from {min} to {max}, not \"{value}\"")
                }
            }
            ArgError::NotForCommand { option, command } => {
                if zh { format!("kovra {command} 没有选项 {option}") } else { format!("kovra {command} has no option {option}") }
            }
            ArgError::ExtraArgument(a) => {
                if zh { format!("多余的参数：{a}") } else { format!("Unexpected argument: {a}") }
            }
            ArgError::BadPathOp => "usage: kovra __path add|remove [dir]".to_string(),
        }
    }
}

pub const DEFAULT_WAIT_SECS: u64 = 60;
pub const DEFAULT_LOG_LINES: u64 = 200;

/// The commands `help <command>` knows (aliases included).
pub const COMMANDS: &[&str] = &["status", "projects", "ls", "start", "stop", "restart", "wait", "logs", "env", "mcp", "help"];

/// Which value-less command options each command takes, and which value options.
fn command_flags(cmd: &str) -> (&'static [&'static str], &'static [&'static str]) {
    match cmd {
        "start" | "restart" => (&["--wait"], &["--timeout"]),
        "wait" => (&[], &["--timeout"]),
        "logs" => (&["--errors", "--all-runs"], &["--lines"]),
        _ => (&[], &[]),
    }
}

/// Does the command take one service argument?
fn takes_service(cmd: &str) -> bool {
    matches!(cmd, "start" | "stop" | "restart" | "wait" | "logs" | "env")
}

/// One option as it appeared, after aliases: `-n` is `--lines`.
#[derive(Debug)]
struct Opt {
    /// Canonical name, `--lines`.
    name: String,
    /// The spelling the user wrote, for messages.
    written: String,
    value: Option<String>,
}

/// Parse the arguments after the program name.
pub fn parse(args: &[String]) -> Result<Cli, ArgError> {
    const GLOBAL_VALUE: &[&str] = &["--project", "--env", "--cwd"];
    const GLOBAL_FLAG: &[&str] = &["--json"];
    const CMD_VALUE: &[&str] = &["--timeout", "--lines"];
    const CMD_FLAG: &[&str] = &["--wait", "--errors", "--all-runs"];

    let mut global = Global::default();
    let mut positionals: Vec<String> = Vec::new();
    let mut opts: Vec<Opt> = Vec::new();
    let mut help = false;
    let mut version = false;
    let mut only_positionals = false;

    let mut i = 0;
    while i < args.len() {
        let a = &args[i];
        i += 1;
        if only_positionals || a == "-" || !a.starts_with('-') {
            positionals.push(a.clone());
            continue;
        }
        if a == "--" {
            only_positionals = true;
            continue;
        }
        let (written, inline) = match a.split_once('=') {
            Some((n, v)) if a.starts_with("--") => (n.to_string(), Some(v.to_string())),
            _ => (a.clone(), None),
        };
        let name = match written.as_str() {
            "-p" => "--project",
            "-e" => "--env",
            "-n" => "--lines",
            "-h" => "--help",
            "-V" => "--version",
            n => n,
        }
        .to_string();
        if name == "--help" || name == "--version" {
            if inline.is_some() {
                return Err(ArgError::UnexpectedValue(written));
            }
            if name == "--help" {
                help = true;
            } else {
                version = true;
            }
            continue;
        }
        let takes_value = GLOBAL_VALUE.contains(&name.as_str()) || CMD_VALUE.contains(&name.as_str());
        let is_flag = GLOBAL_FLAG.contains(&name.as_str()) || CMD_FLAG.contains(&name.as_str());
        if !takes_value && !is_flag {
            return Err(ArgError::UnknownOption(written));
        }
        let value = if takes_value {
            match inline {
                Some(v) => Some(v),
                None => match args.get(i) {
                    Some(v) => {
                        i += 1;
                        Some(v.clone())
                    }
                    None => return Err(ArgError::MissingValue(written)),
                },
            }
        } else {
            if inline.is_some() {
                return Err(ArgError::UnexpectedValue(written));
            }
            None
        };
        match name.as_str() {
            "--json" => global.json = true,
            "--project" => global.project = value,
            "--env" => global.env = value,
            "--cwd" => global.cwd = value,
            _ => opts.push(Opt { name, written, value }),
        }
    }

    let mut pos = positionals.into_iter();
    let Some(cmd) = pos.next() else {
        if version {
            return Ok(Cli { global, command: Command::Version });
        }
        if help {
            return Ok(Cli { global, command: Command::Help(None) });
        }
        return Err(ArgError::NoCommand);
    };
    if version && !help {
        return Ok(Cli { global, command: Command::Version });
    }

    let cmd_name = match cmd.as_str() {
        "ls" => "projects".to_string(),
        c => c.to_string(),
    };

    if cmd_name == "help" {
        let topic = pos.next();
        if let Some(extra) = pos.next() {
            return Err(ArgError::ExtraArgument(extra));
        }
        if let Some(t) = topic.as_ref().filter(|t| !COMMANDS.contains(&t.as_str())) {
            return Err(ArgError::UnknownHelpTopic(t.clone()));
        }
        return Ok(Cli { global, command: Command::Help(topic) });
    }

    if cmd_name == "__path" {
        if help {
            return Err(ArgError::BadPathOp);
        }
        let op = match pos.next().as_deref() {
            Some("add") => PathOp::Add,
            Some("remove") => PathOp::Remove,
            _ => return Err(ArgError::BadPathOp),
        };
        let dir = pos.next();
        if pos.next().is_some() || !opts.is_empty() {
            return Err(ArgError::BadPathOp);
        }
        return Ok(Cli { global, command: Command::Path(op, dir) });
    }

    if !COMMANDS.contains(&cmd_name.as_str()) {
        return Err(ArgError::UnknownCommand(cmd));
    }
    if help {
        return Ok(Cli { global, command: Command::Help(Some(cmd_name)) });
    }

    let service = if takes_service(&cmd_name) { pos.next() } else { None };
    if let Some(extra) = pos.next() {
        return Err(ArgError::ExtraArgument(extra));
    }

    let (flags, values) = command_flags(&cmd_name);
    let mut wait = false;
    let mut timeout: Option<u64> = None;
    let mut lines: Option<u64> = None;
    let mut errors = false;
    let mut all_runs = false;
    for o in &opts {
        if !flags.contains(&o.name.as_str()) && !values.contains(&o.name.as_str()) {
            return Err(ArgError::NotForCommand { option: o.written.clone(), command: cmd_name.clone() });
        }
        match o.name.as_str() {
            "--wait" => wait = true,
            "--errors" => errors = true,
            "--all-runs" => all_runs = true,
            "--timeout" => timeout = Some(number(o, 1, 600)?),
            "--lines" => lines = Some(number(o, 1, 5000)?),
            _ => unreachable!("every command option is handled"),
        }
    }
    // `--timeout` on start/restart is the timeout of the wait, so it implies `--wait`
    let wait_for = (wait || timeout.is_some()).then(|| timeout.unwrap_or(DEFAULT_WAIT_SECS));

    let command = match cmd_name.as_str() {
        "status" => Command::Status,
        "projects" => Command::Projects,
        "start" => Command::Start { service, wait: wait_for },
        "stop" => Command::Stop { service },
        "restart" => Command::Restart { service, wait: wait_for },
        "wait" => Command::Wait { service, timeout: timeout.unwrap_or(DEFAULT_WAIT_SECS) },
        "logs" => Command::Logs { service, lines: lines.unwrap_or(DEFAULT_LOG_LINES), errors, all_runs },
        "env" => Command::Env { service },
        "mcp" => Command::Mcp,
        _ => unreachable!("COMMANDS lists every command"),
    };
    Ok(Cli { global, command })
}

fn number(o: &Opt, min: u64, max: u64) -> Result<u64, ArgError> {
    let v = o.value.clone().unwrap_or_default();
    match v.trim().parse::<u64>() {
        Ok(n) if (min..=max).contains(&n) => Ok(n),
        _ => Err(ArgError::BadNumber { option: o.written.clone(), value: v, min, max }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn p(line: &str) -> Result<Cli, ArgError> {
        let args: Vec<String> = line.split_whitespace().map(String::from).collect();
        parse(&args)
    }

    fn cmd(line: &str) -> Command {
        p(line).unwrap_or_else(|e| panic!("{line}: {e:?}")).command
    }

    #[test]
    fn every_command_parses() {
        assert_eq!(cmd("status"), Command::Status);
        assert_eq!(cmd("projects"), Command::Projects);
        assert_eq!(cmd("ls"), Command::Projects);
        assert_eq!(cmd("start"), Command::Start { service: None, wait: None });
        assert_eq!(cmd("start web/dev"), Command::Start { service: Some("web/dev".into()), wait: None });
        assert_eq!(cmd("start web --wait"), Command::Start { service: Some("web".into()), wait: Some(60) });
        assert_eq!(cmd("start --wait --timeout 30"), Command::Start { service: None, wait: Some(30) });
        assert_eq!(cmd("start --timeout=30"), Command::Start { service: None, wait: Some(30) });
        assert_eq!(cmd("stop api"), Command::Stop { service: Some("api".into()) });
        assert_eq!(cmd("stop"), Command::Stop { service: None });
        assert_eq!(cmd("restart --wait api"), Command::Restart { service: Some("api".into()), wait: Some(60) });
        assert_eq!(cmd("restart"), Command::Restart { service: None, wait: None });
        assert_eq!(cmd("wait"), Command::Wait { service: None, timeout: 60 });
        assert_eq!(cmd("wait web --timeout 600"), Command::Wait { service: Some("web".into()), timeout: 600 });
        assert_eq!(cmd("logs"), Command::Logs { service: None, lines: 200, errors: false, all_runs: false });
        assert_eq!(cmd("logs api -n 50 --errors --all-runs"), Command::Logs { service: Some("api".into()), lines: 50, errors: true, all_runs: true });
        assert_eq!(cmd("logs --lines=5000"), Command::Logs { service: None, lines: 5000, errors: false, all_runs: false });
        assert_eq!(cmd("env"), Command::Env { service: None });
        assert_eq!(cmd("env web/dev"), Command::Env { service: Some("web/dev".into()) });
        assert_eq!(cmd("mcp"), Command::Mcp);
        assert_eq!(cmd("--version"), Command::Version);
        assert_eq!(cmd("-V"), Command::Version);
        assert_eq!(cmd("status --version"), Command::Version);
        assert_eq!(cmd("--help"), Command::Help(None));
        assert_eq!(cmd("-h"), Command::Help(None));
        assert_eq!(cmd("help"), Command::Help(None));
        assert_eq!(cmd("help logs"), Command::Help(Some("logs".into())));
        assert_eq!(cmd("logs --help"), Command::Help(Some("logs".into())));
        assert_eq!(cmd("ls -h"), Command::Help(Some("projects".into())));
        assert_eq!(cmd("__path add"), Command::Path(PathOp::Add, None));
        assert_eq!(cmd("__path remove"), Command::Path(PathOp::Remove, None));
        assert_eq!(cmd(r"__path remove C:\kin"), Command::Path(PathOp::Remove, Some(r"C:\kin".into())));
    }

    #[test]
    fn global_options_go_anywhere() {
        let want = Global { json: true, project: Some("Shop".into()), env: Some("feature-login".into()), cwd: Some("C:\\w".into()) };
        for line in [
            "--json -p Shop -e feature-login --cwd C:\\w status",
            "status --json -p Shop -e feature-login --cwd C:\\w",
            "-p Shop status -e feature-login --json --cwd=C:\\w",
            "--project=Shop --env feature-login status --cwd C:\\w --json",
        ] {
            let cli = p(line).unwrap();
            assert_eq!(cli.global, want, "{line}");
            assert_eq!(cli.command, Command::Status, "{line}");
        }
        let cli = p("logs -p Shop web --errors -e main -n 3").unwrap();
        assert_eq!(cli.global.project.as_deref(), Some("Shop"));
        assert_eq!(cli.global.env.as_deref(), Some("main"));
        assert_eq!(cli.command, Command::Logs { service: Some("web".into()), lines: 3, errors: true, all_runs: false });
        // a value that looks like an option is still the value
        let cli = p("status -e -weird-").unwrap();
        assert_eq!(cli.global.env.as_deref(), Some("-weird-"));
        // `--` ends the options
        assert_eq!(cmd("logs -- -dash-service"), Command::Logs { service: Some("-dash-service".into()), lines: 200, errors: false, all_runs: false });
    }

    #[test]
    fn mistakes_are_usage_errors() {
        assert_eq!(p(""), Err(ArgError::NoCommand));
        assert_eq!(p("--json"), Err(ArgError::NoCommand));
        assert_eq!(p("frobnicate"), Err(ArgError::UnknownCommand("frobnicate".into())));
        assert_eq!(p("status --frob"), Err(ArgError::UnknownOption("--frob".into())));
        assert_eq!(p("status -x"), Err(ArgError::UnknownOption("-x".into())));
        assert_eq!(p("status -p"), Err(ArgError::MissingValue("-p".into())));
        assert_eq!(p("status --cwd"), Err(ArgError::MissingValue("--cwd".into())));
        assert_eq!(p("logs -n"), Err(ArgError::MissingValue("-n".into())));
        assert_eq!(p("status --json=yes"), Err(ArgError::UnexpectedValue("--json".into())));
        assert!(matches!(p("logs -n abc"), Err(ArgError::BadNumber { min: 1, max: 5000, .. })));
        assert!(matches!(p("logs -n 0"), Err(ArgError::BadNumber { .. })));
        assert!(matches!(p("logs -n 5001"), Err(ArgError::BadNumber { .. })));
        assert!(matches!(p("logs -n -3"), Err(ArgError::BadNumber { .. })));
        assert!(matches!(p("wait --timeout 0"), Err(ArgError::BadNumber { min: 1, max: 600, .. })));
        assert!(matches!(p("wait --timeout 601"), Err(ArgError::BadNumber { .. })));
        assert!(matches!(p("start --timeout 1.5"), Err(ArgError::BadNumber { .. })));
        assert_eq!(p("status --wait"), Err(ArgError::NotForCommand { option: "--wait".into(), command: "status".into() }));
        assert_eq!(p("stop --wait"), Err(ArgError::NotForCommand { option: "--wait".into(), command: "stop".into() }));
        assert_eq!(p("wait --errors"), Err(ArgError::NotForCommand { option: "--errors".into(), command: "wait".into() }));
        assert_eq!(p("env -n 3"), Err(ArgError::NotForCommand { option: "-n".into(), command: "env".into() }));
        assert_eq!(p("status web"), Err(ArgError::ExtraArgument("web".into())));
        assert_eq!(p("projects x"), Err(ArgError::ExtraArgument("x".into())));
        assert_eq!(p("logs a b"), Err(ArgError::ExtraArgument("b".into())));
        assert_eq!(p("mcp x"), Err(ArgError::ExtraArgument("x".into())));
        assert_eq!(p("help nope"), Err(ArgError::UnknownHelpTopic("nope".into())));
        assert_eq!(p("__path"), Err(ArgError::BadPathOp));
        assert_eq!(p("__path add x y"), Err(ArgError::BadPathOp));
        assert_eq!(p("__path other"), Err(ArgError::BadPathOp));
        // every message reads in both languages
        for e in [ArgError::NoCommand, ArgError::UnknownOption("--x".into()), ArgError::BadNumber { option: "-n".into(), value: "x".into(), min: 1, max: 5 }] {
            assert!(!e.message(Lang::Zh).is_empty());
            assert!(e.message(Lang::En).is_ascii());
        }
    }
}
