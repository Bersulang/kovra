//! Which shells this machine has (for the "终端" list): PowerShell 7, Windows PowerShell, cmd, Git Bash.

use serde::Serialize;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Shell {
    /// `pwsh`, `powershell`, `cmd`, `git-bash`
    pub id: &'static str,
    /// Shown in the menu.
    pub name: &'static str,
    pub path: PathBuf,
    #[serde(skip)]
    pub args: &'static [&'static str],
}

/// Preference order of the default: PowerShell 7, then Windows PowerShell, cmd, Git Bash.
pub const ORDER: [&str; 4] = ["pwsh", "powershell", "cmd", "git-bash"];

/// Detection against an environment lookup and a file test (both injected, so the logic is testable).
pub fn detect_with(env: &dyn Fn(&str) -> Option<String>, is_file: &dyn Fn(&Path) -> bool) -> Vec<Shell> {
    let var = |n: &str| env(n).filter(|v| !v.trim().is_empty());
    let on_path = |exe: &str| -> Option<PathBuf> {
        let raw = var("PATH")?;
        std::env::split_paths(&raw)
            .filter(|d| !d.as_os_str().is_empty())
            .map(|d| d.join(exe))
            .find(|p| is_file(p))
    };
    let first = |cands: Vec<PathBuf>| cands.into_iter().find(|p| is_file(p));
    let mut out = vec![];

    #[cfg(windows)]
    {
        // PowerShell 7: the installer's folder, then anything called pwsh.exe on the PATH
        let mut pwsh: Vec<PathBuf> = vec![];
        for base in ["ProgramFiles", "ProgramW6432"] {
            if let Some(b) = var(base) {
                pwsh.push(Path::new(&b).join("PowerShell").join("7").join("pwsh.exe"));
            }
        }
        if let Some(p) = first(pwsh).or_else(|| on_path("pwsh.exe")) {
            out.push(Shell { id: "pwsh", name: "PowerShell 7", path: p, args: &["-NoLogo"] });
        }

        // Windows PowerShell 5
        let root = var("SystemRoot").or_else(|| var("windir")).unwrap_or_else(|| "C:\\Windows".into());
        let ps5 = Path::new(&root).join("System32").join("WindowsPowerShell").join("v1.0").join("powershell.exe");
        if let Some(p) = first(vec![ps5]).or_else(|| on_path("powershell.exe")) {
            out.push(Shell { id: "powershell", name: "Windows PowerShell", path: p, args: &["-NoLogo"] });
        }

        // cmd
        let mut cmd: Vec<PathBuf> = vec![];
        if let Some(c) = var("ComSpec") {
            cmd.push(PathBuf::from(c));
        }
        cmd.push(Path::new(&root).join("System32").join("cmd.exe"));
        if let Some(p) = first(cmd) {
            out.push(Shell { id: "cmd", name: tr!("命令提示符 (cmd)", "Command Prompt (cmd)"), path: p, args: &[] });
        }

        // Git Bash: the installer's folders, else next to the `git` found on the PATH (`<git>\cmd\git.exe` -> `<git>\bin\bash.exe`)
        let mut bash: Vec<PathBuf> = vec![];
        for base in ["ProgramFiles", "ProgramW6432", "ProgramFiles(x86)"] {
            if let Some(b) = var(base) {
                bash.push(Path::new(&b).join("Git").join("bin").join("bash.exe"));
            }
        }
        if let Some(l) = var("LOCALAPPDATA") {
            bash.push(Path::new(&l).join("Programs").join("Git").join("bin").join("bash.exe"));
        }
        if let Some(git) = on_path("git.exe")
            && let Some(root) = git.parent().and_then(Path::parent)
        {
            bash.push(root.join("bin").join("bash.exe"));
        }
        if let Some(p) = first(bash) {
            out.push(Shell { id: "git-bash", name: "Git Bash", path: p, args: &["--login", "-i"] });
        }
    }

    #[cfg(unix)]
    {
        let classify = |p: &Path| -> (&'static str, &'static str, &'static [&'static str]) {
            match p.file_name().and_then(|s| s.to_str()).unwrap_or("") {
                "zsh" => ("zsh", "Zsh", &["-l", "-i"]),
                "bash" => ("bash", "Bash", &["--login", "-i"]),
                "sh" => ("sh", "sh", &["-i"]),
                "fish" => ("fish", "Fish", &["-l", "-i"]),
                "pwsh" => ("pwsh", "PowerShell", &["-NoLogo"]),
                "nu" => ("nu", "Nushell", &[]),
                _ => ("shell", "Default Shell", &["-i"]),
            }
        };
        let mut push_unique = |id: &'static str, name: &'static str, path: PathBuf, args: &'static [&'static str]| {
            if !out.iter().any(|s: &Shell| s.id == id) {
                out.push(Shell { id, name, path, args });
            }
        };

        // User's configured login shell ($SHELL) first
        if let Some(sh) = var("SHELL") {
            let p = PathBuf::from(sh);
            if is_file(&p) {
                let (id, name, args) = classify(&p);
                push_unique(id, name, p, args);
            }
        }
        if let Some(p) = first(vec![PathBuf::from("/bin/zsh"), PathBuf::from("/usr/bin/zsh")]).or_else(|| on_path("zsh")) {
            push_unique("zsh", "Zsh", p, &["-l", "-i"]);
        }
        if let Some(p) = first(vec![PathBuf::from("/bin/bash"), PathBuf::from("/usr/bin/bash")]).or_else(|| on_path("bash")) {
            push_unique("bash", "Bash", p, &["--login", "-i"]);
        }
        if let Some(p) = first(vec![PathBuf::from("/bin/sh"), PathBuf::from("/usr/bin/sh")]).or_else(|| on_path("sh")) {
            push_unique("sh", "sh", p, &["-i"]);
        }
        if let Some(p) = on_path("pwsh") {
            push_unique("pwsh", "PowerShell", p, &["-NoLogo"]);
        }
    }

    out
}

/// How a shell is started: its arguments and whether Kovra's shell integration is loaded into it (the shell then tells
/// Kovra when a prompt is shown and when a command starts and ends; without it Kovra watches the process tree).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Launch {
    pub args: Vec<String>,
    pub integrated: bool,
    /// variables the integration needs (zsh: `ZDOTDIR` pointing at Kovra's startup files)
    pub env: Vec<(String, String)>,
}

const PS_SCRIPT: &str = include_str!("shell/integration.ps1");
const BASH_SCRIPT: &str = include_str!("shell/integration.bash");
/// zsh reads its startup files from `$ZDOTDIR`: these source the user's own, then add the markers (`.zshrc`) and hand
/// `ZDOTDIR` back (`.zlogin`).
const ZSH_FILES: [(&str, &str); 4] = [
    (".zshenv", include_str!("shell/zsh/zshenv")),
    (".zprofile", include_str!("shell/zsh/zprofile")),
    (".zshrc", include_str!("shell/zsh/zshrc")),
    (".zlogin", include_str!("shell/zsh/zlogin")),
];

/// UTF-16LE of `s` as base64 (what `powershell -EncodedCommand` takes; it avoids every quoting problem of a long script).
pub fn encode_command(s: &str) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let bytes: Vec<u8> = s.encode_utf16().flat_map(u16::to_le_bytes).collect();
    let mut out = String::with_capacity(bytes.len() * 4 / 3 + 4);
    for c in bytes.chunks(3) {
        let n = (u32::from(c[0]) << 16) | (u32::from(*c.get(1).unwrap_or(&0)) << 8) | u32::from(*c.get(2).unwrap_or(&0));
        out.push(T[(n >> 18) as usize & 63] as char);
        out.push(T[(n >> 12) as usize & 63] as char);
        out.push(if c.len() > 1 { T[(n >> 6) as usize & 63] as char } else { '=' });
        out.push(if c.len() > 2 { T[n as usize & 63] as char } else { '=' });
    }
    out
}

/// Arguments for starting `shell`. `dir` is where a script file may be written (Git Bash / Bash read their integration as `--rcfile`).
pub fn launch(shell: &Shell, dir: &Path) -> Launch {
    match shell.id {
        "pwsh" | "powershell" => Launch {
            args: vec!["-NoLogo".into(), "-NoExit".into(), "-EncodedCommand".into(), encode_command(PS_SCRIPT)],
            integrated: true,
            env: vec![],
        },
        "zsh" => {
            let zdir = dir.join("zsh");
            let ok = std::fs::create_dir_all(&zdir).is_ok() && ZSH_FILES.iter().all(|(n, body)| std::fs::write(zdir.join(n), body).is_ok());
            let args = vec!["-l".into(), "-i".into()];
            if ok {
                let mut env = vec![("ZDOTDIR".to_string(), zdir.to_string_lossy().into_owned())];
                if let Ok(user) = std::env::var("ZDOTDIR") {
                    env.push(("KOVRA_USER_ZDOTDIR".into(), user));
                }
                Launch { args, integrated: true, env }
            } else {
                Launch { args, integrated: false, env: vec![] }
            }
        }
        // cmd has no integration to load
        "git-bash" | "bash" => {
            let file = dir.join("bash-init.sh");
            let ok = std::fs::create_dir_all(dir).is_ok() && std::fs::write(&file, BASH_SCRIPT.replace("\r\n", "\n")).is_ok();
            if ok {
                let rc = if cfg!(windows) {
                    file.to_string_lossy().replace('\\', "/")
                } else {
                    file.to_string_lossy().into_owned()
                };
                Launch { args: vec!["--rcfile".into(), rc, "-i".into()], integrated: true, env: vec![] }
            } else {
                Launch { args: shell.args.iter().map(|a| a.to_string()).collect(), integrated: false, env: vec![] }
            }
        }
        _ => Launch { args: shell.args.iter().map(|a| a.to_string()).collect(), integrated: false, env: vec![] },
    }
}

/// Where Kovra keeps the script files its shells need (the same files every time: nothing piles up).
pub fn script_dir() -> PathBuf {
    crate::paths::kovra_home().join("shell")
}

/// The shells of this machine.
pub fn detect() -> Vec<Shell> {
    detect_with(&|n| std::env::var(n).ok(), &|p| p.is_file())
}

/// The shell a new terminal starts: the one the user chose in the settings when it is still there, else the first found.
pub fn pick<'a>(shells: &'a [Shell], preferred: Option<&str>) -> Option<&'a Shell> {
    preferred.and_then(|id| shells.iter().find(|s| s.id == id)).or_else(|| shells.first())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::{HashMap, HashSet};

    fn run(files: &[&str], env: &[(&str, &str)]) -> Vec<Shell> {
        let files: HashSet<PathBuf> = files.iter().map(PathBuf::from).collect();
        let env: HashMap<String, String> = env.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
        detect_with(&|n| env.get(n).cloned(), &|p| files.contains(p))
    }

    #[cfg(windows)]
    const BASE: [(&str, &str); 3] = [("SystemRoot", "C:\\Windows"), ("ComSpec", "C:\\Windows\\System32\\cmd.exe"), ("ProgramFiles", "C:\\Program Files")];
    #[cfg(windows)]
    const PS5: &str = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
    #[cfg(windows)]
    const CMD: &str = "C:\\Windows\\System32\\cmd.exe";

    fn ids(v: &[Shell]) -> Vec<&'static str> {
        v.iter().map(|s| s.id).collect()
    }

    #[cfg(windows)]
    #[test]
    fn lists_only_what_exists_in_order() {
        assert_eq!(ids(&run(&[PS5, CMD], &BASE)), ["powershell", "cmd"]);
        let all = run(&[PS5, CMD, "C:\\Program Files\\PowerShell\\7\\pwsh.exe", "C:\\Program Files\\Git\\bin\\bash.exe"], &BASE);
        assert_eq!(ids(&all), ["pwsh", "powershell", "cmd", "git-bash"]);
        assert_eq!(ids(&all), ORDER);
        assert_eq!(ids(&run(&[], &BASE)), Vec::<&str>::new());
    }

    #[cfg(windows)]
    #[test]
    fn pwsh_on_the_path_and_git_bash_next_to_git_are_found() {
        let env = [("SystemRoot", "C:\\Windows"), ("PATH", "C:\\Tools;D:\\Dev\\Git\\cmd;E:\\ps7")];
        let v = run(&["E:\\ps7\\pwsh.exe", PS5, "D:\\Dev\\Git\\cmd\\git.exe", "D:\\Dev\\Git\\bin\\bash.exe"], &env);
        assert_eq!(ids(&v), ["pwsh", "powershell", "git-bash"]);
        assert_eq!(v[0].path, PathBuf::from("E:\\ps7\\pwsh.exe"));
        assert_eq!(v[2].path, PathBuf::from("D:\\Dev\\Git\\bin\\bash.exe"));
        assert_eq!(v[2].args, ["--login", "-i"]);
    }

    #[cfg(windows)]
    #[test]
    fn default_is_the_chosen_shell_when_present_else_the_first() {
        let v = run(&[PS5, CMD], &BASE);
        assert_eq!(pick(&v, None).unwrap().id, "powershell");
        assert_eq!(pick(&v, Some("cmd")).unwrap().id, "cmd");
        assert_eq!(pick(&v, Some("pwsh")).unwrap().id, "powershell", "a shell that is gone falls back");
        assert!(pick(&[], None).is_none());
    }

    #[cfg(unix)]
    #[test]
    fn unix_detects_login_shell_and_standard_shells() {
        let env = [("SHELL", "/bin/zsh"), ("PATH", "/usr/local/bin:/usr/bin:/bin")];
        let v = run(&["/bin/zsh", "/bin/bash", "/bin/sh", "/usr/local/bin/pwsh"], &env);
        assert_eq!(ids(&v), ["zsh", "bash", "sh", "pwsh"]);
        assert_eq!(pick(&v, None).unwrap().id, "zsh");
    }

    /// The bash integration in a real Git Bash (skipped where there is none): a new shell reports its prompt and no command (it
    /// used to report the line after `trap … DEBUG` as one, so every shell looked as if something had run in it), and a command
    /// typed afterwards is reported with its exit code; the commands of PROMPT_COMMAND are not.
    #[test]
    fn the_bash_integration_reports_typed_commands_only() {
        let Some(bash) = detect().into_iter().find(|s| s.id == "git-bash") else { return };
        let dir = tempfile::tempdir().unwrap();
        let l = launch(&bash, dir.path());
        let mut child = std::process::Command::new(&bash.path)
            .args(&l.args)
            .env("PROMPT_COMMAND", "history -a; true")
            .current_dir(dir.path())
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        use std::io::Write;
        child.stdin.take().unwrap().write_all(b"
echo kovra-ok
false
exit
").unwrap();
        let out = child.wait_with_output().unwrap();
        let all = format!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
        let codes: Vec<&str> = all.split("]633;").skip(1).map(|s| &s[..s.find('').unwrap_or(s.len()).min(8)]).collect();
        let first_a = codes.iter().position(|c| c.starts_with('A')).expect("a prompt");
        assert!(!codes[..first_a].iter().any(|c| c.starts_with('C') || c.starts_with('E')), "no command before the first prompt: {codes:?}");
        let ran: Vec<&&str> = codes.iter().filter(|c| c.starts_with('C')).collect();
        assert_eq!(ran.len(), 3, "echo, false and exit, nothing of PROMPT_COMMAND: {codes:?}");
        assert!(codes.contains(&"D;0") && codes.contains(&"D;1"), "{codes:?}");
    }

    /// The whole line is reported, not its first command: it becomes the command Kovra types at the next start.
    #[test]
    fn the_bash_integration_reports_the_whole_line() {
        let Some(bash) = detect().into_iter().find(|s| s.id == "git-bash" || s.id == "bash") else { return };
        let dir = tempfile::tempdir().unwrap();
        let l = launch(&bash, dir.path());
        let mut child = std::process::Command::new(&bash.path)
            .args(&l.args)
            // (a home of its own: neither the user's startup files nor the user's history)
            .env("HOME", dir.path())
            .env("HISTFILE", dir.path().join("history"))
            .current_dir(dir.path())
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        use std::io::Write;
        let lines = ["echo one && echo two", "echo a | cat", "echo  'x  y'; echo z", "echo  'x  y'; echo z", "HISTCONTROL=ignorespace", " echo secret && echo two"];
        child.stdin.take().unwrap().write_all(format!("{}\nexit\n", lines.join("\n")).as_bytes()).unwrap();
        let out = child.wait_with_output().unwrap();
        let all = format!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
        let said: Vec<String> = crate::process::osc::OscScanner::default()
            .feed(&all)
            .into_iter()
            .filter_map(|o| match o {
                crate::process::osc::Osc::CommandLine(t) => Some(t),
                _ => None,
            })
            .collect();
        // (the last one is not in the history: its first command is all there is, never the line before it)
        assert_eq!(said, [lines[0], lines[1], lines[2], lines[3], lines[4], "echo secret", "exit"], "{all:?}");
    }
}
