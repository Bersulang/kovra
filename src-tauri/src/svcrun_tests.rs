use super::*;
use ServiceStatus::*;

fn facts() -> ExitFacts {
    ExitFacts { ready: true, ..Default::default() }
}

#[test]
fn ctrl_c_and_a_stop_are_never_a_crash() {
    for f in [
        ExitFacts { interrupted: true, code: Some(1), ..facts() },
        ExitFacts { code: Some(-1_073_741_510), ..facts() },
        ExitFacts { code: Some(130), ..facts() },
        ExitFacts { shell_gone: true, code: Some(1), ..facts() },
        ExitFacts { interrupted: true, ready: false, ..Default::default() },
    ] {
        let v = verdict(f);
        assert_eq!((v.status, v.exit_code, v.reason), (Stopped, None, None), "{f:?}");
    }
}

#[test]
fn a_failure_is_a_crash_with_the_exit_code() {
    let v = verdict(ExitFacts { code: Some(2), ..facts() });
    assert_eq!((v.status, v.exit_code), (Crashed, Some(2)));
    let v = verdict(ExitFacts { code: Some(1), ready: false, ..Default::default() });
    assert_eq!(v.status, Crashed);
    assert_eq!(v.reason.as_deref(), Some("exited before ready (code 1)"));
    // no exit code (cmd tells none): ending before it was ready is a crash all the same
    let v = verdict(ExitFacts { ready: false, ..Default::default() });
    assert_eq!((v.status, v.reason.as_deref()), (Crashed, Some("exited before ready")));
    let v = verdict(ExitFacts { timed_out: true, ..Default::default() });
    assert_eq!((v.status, v.reason.as_deref()), (Crashed, Some("ready timeout")));
    let v = verdict(ExitFacts { code: Some(INSTALL_FAILED), prepared: true, ready: false, ..Default::default() });
    assert_eq!((v.status, v.reason.as_deref()), (Crashed, Some("依赖安装失败")));
}

#[test]
fn a_server_that_ends_by_itself_is_a_crash_and_a_finished_job_is_not() {
    // its port was listening, and then the command ended (even with 0)
    let v = verdict(ExitFacts { code: Some(0), port_seen: true, ..facts() });
    assert_eq!(v.status, Crashed);
    // no port to look at, ended normally
    let v = verdict(ExitFacts { code: Some(0), ..facts() });
    assert_eq!(v.status, Stopped);
    let v = verdict(ExitFacts { code: None, ..facts() });
    assert_eq!(v.status, Stopped);
}

fn step(dir: &str, cmd: &str) -> PrepareStep {
    PrepareStep { label: String::new(), cmd: cmd.into(), dir: PathBuf::from(dir) }
}

#[test]
fn the_line_for_powershell_has_no_double_ampersand() {
    let fail = if cfg!(windows) { "cmd /c exit 97" } else { "sh -c 'exit 97'" };
    assert_eq!(compose_line("powershell", r"C:\w", &[], "npm run dev"), "npm run dev");
    assert_eq!(
        compose_line("powershell", r"C:\w", &[step(r"C:\w", "npm install")], "npm run dev"),
        format!("npm install; if ($?) {{ npm run dev }} else {{ {fail} }}")
    );
    assert_eq!(compose_line("pwsh", r"C:\w", &[], r#""C:\Program Files\x.exe" --a"#), r#"& "C:\Program Files\x.exe" --a"#);
    // a step that runs in the workspace root goes there and comes back
    let l = compose_line("powershell", r"C:\w\apps\web", &[step(r"C:\w", "pnpm install")], "pnpm dev");
    assert_eq!(
        l,
        format!(r"Set-Location -LiteralPath 'C:\w'; pnpm install; if ($?) {{ Set-Location -LiteralPath 'C:\w\apps\web'; pnpm dev }} else {{ {fail} }}")
    );
    // two steps are chained, each only when the one before worked
    let l = compose_line("powershell", r"C:\w", &[step(r"C:\w", "npm install"), step(r"C:\w", "uv sync")], "python run.py");
    assert_eq!(l, format!("npm install; if ($?) {{ uv sync; if ($?) {{ python run.py }} else {{ {fail} }} }} else {{ {fail} }}"));
    assert!(compose_line("powershell", r"C:\it's", &[step(r"C:\x", "a")], "b").contains(r"'C:\x'"));
}

#[test]
fn cmd_and_bash_chain_with_double_ampersand() {
    assert_eq!(compose_line("cmd", r"C:\w", &[step(r"C:\w", "npm install")], "./mvnw spring-boot:run"), r"npm install && .\mvnw spring-boot:run");
    assert_eq!(compose_line("cmd", r"C:\w\a", &[step(r"C:\w", "pnpm install")], "pnpm dev"), r#"cd /d "C:\w" && pnpm install && cd /d "C:\w\a" && pnpm dev"#);
    assert_eq!(compose_line("git-bash", "/c/w", &[step("/c/w", "npm install")], "npm run dev"), "npm install && npm run dev");
    assert_eq!(compose_line("cmd", r"C:\w", &[], "npm run dev -- --host"), "npm run dev -- --host");
}

#[test]
fn the_signature_follows_directory_shell_and_variables() {
    use crate::envs::{EffectiveVar, VarSource};
    let mk = |port: &str, cwd: &str| EffectiveService {
        key: "p::main::a/b".into(),
        repo: "a".into(),
        service: "b".into(),
        cmd: String::new(),
        custom: false,
        cwd: cwd.into(),
        worktree: cwd.into(),
        port: None,
        url: None,
        wait_for: vec![],
        ready_log: None,
        env: vec![EffectiveVar { name: "PORT".into(), value: port.into(), source: VarSource::Kovra, from: None, mode: None }],
        links: vec![],
    };
    let a = env_signature(&mk("3010", "C:/w"), "cmd");
    assert_eq!(a, env_signature(&mk("3010", "C:/w"), "cmd"));
    assert_ne!(a, env_signature(&mk("3011", "C:/w"), "cmd"), "a variable changed");
    assert_ne!(a, env_signature(&mk("3010", "C:/w2"), "cmd"), "the directory changed");
    assert_ne!(a, env_signature(&mk("3010", "C:/w"), "powershell"), "another shell");
}

#[test]
fn a_bare_double_dash_is_quoted_for_powershell() {
    assert_eq!(ps_args("npm run dev -- --port 1"), "npm run dev '--' --port 1");
    assert_eq!(ps_args("node \"a -- b\" --x"), "node \"a -- b\" --x", "inside quotes nothing changes");
    assert_eq!(ps_args("a --b -- c"), "a --b '--' c");
    assert_eq!(ps_args("a --- b ----"), "a --- b ----");
    assert_eq!(compose_line("powershell", r"C:\w", &[], "npm run dev -- --port 1"), "npm run dev '--' --port 1");
    assert_eq!(compose_line("cmd", r"C:\w", &[], "npm run dev -- --port 1"), "npm run dev -- --port 1", "cmd needs nothing");
}

#[test]
fn powershell_gets_a_dotted_option_as_one_argument() {
    assert_eq!(ps_args("mvn spring-boot:run -Dspring-boot.run.profiles=local"), "mvn spring-boot:run '-Dspring-boot.run.profiles=local'");
    assert_eq!(ps_args("java -Dfile.encoding=UTF-8 -Xmx1.5g -jar a.jar"), "java '-Dfile.encoding=UTF-8' '-Xmx1.5g' -jar a.jar");
    // what has quotes or variables of its own keeps them
    assert_eq!(ps_args(r#"mvn x -Da.b="--p 1 --q""#), r#"mvn x `-Da.b="--p 1 --q""#);
    assert_eq!(ps_args("mvn x -Da.b=$env:P"), "mvn x `-Da.b=$env:P");
    // these arrive whole as they are
    for same in ["mvn x -Dskip=true", "app --server.port=81 --a.b c", "dotnet run -p:Foo.Bar=1", "mvn x '-Da.b=1' \"-Dc.d=2\"", "node a.js -x \"a.b\"", "x -1.5"] {
        assert_eq!(ps_args(same), same);
    }
    assert_eq!(compose_line("cmd", r"C:\w", &[], "mvn x -Da.b=1"), "mvn x -Da.b=1");
}

#[test]
fn a_program_of_the_folder_is_typed_so_that_the_shell_finds_it() {
    let d = tempfile::tempdir().unwrap();
    let cwd = d.path().join("app");
    std::fs::create_dir(&cwd).unwrap();
    std::fs::write(cwd.join("kovra-wrapper.cmd"), "").unwrap();
    std::fs::write(cwd.join("git"), "").unwrap();
    let at = |shell: &str, cmd: &str| compose_line(shell, &cwd.to_string_lossy(), &[], cmd);
    let here = if cfg!(windows) { r".\" } else { "./" };
    for shell in ["pwsh", "powershell"] {
        assert_eq!(at(shell, "kovra-wrapper.cmd run -x"), format!("{here}kovra-wrapper.cmd run -x"));
        assert_eq!(at(shell, r"..\kovra-wrapper.cmd run"), r"..\kovra-wrapper.cmd run");
        assert_eq!(at(shell, r".venv\Scripts\python.exe run.py"), r".venv\Scripts\python.exe run.py");
        assert_eq!(at(shell, "kovra-other.cmd run"), "kovra-other.cmd run", "not there: as it was written");
    }
    // cmd looks in the current folder by itself (unless this machine told it not to)
    let cmd = if std::env::var_os("NoDefaultCurrentDirectoryInExePath").is_some() { here } else { "" };
    assert_eq!(at("cmd", "kovra-wrapper.cmd run -x"), format!("{cmd}kovra-wrapper.cmd run -x"));
    assert_eq!(at("cmd", r"..\kovra-wrapper.cmd run"), r"..\kovra-wrapper.cmd run");
    assert_eq!(at("cmd", r".venv\Scripts\python.exe run.py"), r".venv\Scripts\python.exe run.py");
    assert_eq!(at("git-bash", "kovra-wrapper.cmd run -x"), "./kovra-wrapper.cmd run -x");
    // a program of the PATH wins, as before
    if crate::shellops::which("git").is_some() {
        assert_eq!(at("powershell", "git status"), "git status");
        assert_eq!(at("git-bash", "git status"), "git status");
    }
    if cfg!(windows) {
        assert_eq!(at("git-bash", r"..\kovra-wrapper.cmd run a\b"), r"../kovra-wrapper.cmd run a\b", "the arguments are left alone");
        assert_eq!(at("git-bash", r".venv\Scripts\python.exe run.py"), ".venv/Scripts/python.exe run.py");
        assert_eq!(at("git-bash", r"C:\tools\x.exe a"), "C:/tools/x.exe a");
    }
    for same in [r#""C:\Program Files\x.exe" a"#, r"my\ tool a", r"FOO=a\b run", "./x y"] {
        assert_eq!(at("git-bash", same), same);
    }
}

#[tokio::test]
async fn the_log_is_what_runs_not_the_idle_prompt_of_the_shell() {
    let e = Entry::new("p::main::web/web", Arc::new(crate::events::NullSink), tokio::runtime::Handle::current());
    e.sh.lock().unwrap().term = Some("t1".into());
    let mut c = TextCollector::default();
    let out = |e: &Arc<Entry>, c: &mut TextCollector, s: &str| e.on_note("t1", TermNote::Output(s.into()), c);
    let logged = |e: &Arc<Entry>| e.logs.get(None, 100).into_iter().map(|l| l.text).collect::<Vec<_>>();
    // the 终端 tab opened the shell of a service that is not started: banner and prompts are no log
    out(&e, &mut c, "dev@PC UCRT64 ~/web (main)\r\n$ \r\n\r\ndev@PC UCRT64 ~/web (main)\r\n$ \r\n");
    assert!(logged(&e).is_empty(), "{:?}", logged(&e));
    // the integration says a command runs: its output is the log
    e.on_osc(Osc::CommandStart);
    out(&e, &mut c, "VITE v5 ready\r\n");
    assert_eq!(logged(&e), vec!["VITE v5 ready".to_string()]);
    e.sh.lock().unwrap().integrated = true;
    e.on_osc(Osc::CommandEnd(Some(0)));
    // a prompt after it, with the integration (it would have told about a new command): not logged either
    out(&e, &mut c, "PS C:\\web> \r\n");
    assert_eq!(logged(&e).len(), 1, "{:?}", logged(&e));
}

#[tokio::test]
async fn the_last_lines_of_a_command_that_arrive_after_its_end_are_logged_up_to_the_next_prompt() {
    let e = Entry::new("p::main::web/web", Arc::new(crate::events::NullSink), tokio::runtime::Handle::current());
    e.sh.lock().unwrap().term = Some("t1".into());
    let mut c = TextCollector::default();
    let out = |e: &Arc<Entry>, c: &mut TextCollector, s: &str| e.on_note("t1", TermNote::Output(s.into()), c);
    let logged = |e: &Arc<Entry>| e.logs.get(None, 100).into_iter().map(|l| l.text).collect::<Vec<_>>();
    // the shell's first prompt, while nothing runs: no log, but known as a prompt from now on
    out(&e, &mut c, "\r\nme@box ~/web λ\r\n");
    e.sh.lock().unwrap().integrated = true;
    e.on_osc(Osc::CommandStart);
    out(&e, &mut c, "building\r\n");
    e.on_osc(Osc::CommandEnd(Some(1)));
    // the console draws the end of the output after the shell's end marker: still the command's, up to the prompt
    out(&e, &mut c, "Error: boom\r\n\r\nme@box ~/web λ\r\nlater\r\n");
    assert_eq!(logged(&e), vec!["building".to_string(), "Error: boom".to_string()]);
    // Git Bash's default prompt is recognised without having been seen
    e.on_osc(Osc::CommandStart);
    e.on_osc(Osc::CommandEnd(Some(0)));
    out(&e, &mut c, "done\r\n\r\ndev@PC MINGW64 ~/web (main)\r\n");
    assert_eq!(logged(&e).last().map(String::as_str), Some("done"));
}

#[tokio::test]
async fn what_ran_below_a_starting_shell_is_dropped_at_its_first_prompt() {
    let e = Entry::new("p::main::web/web", Arc::new(crate::events::NullSink), tokio::runtime::Handle::current());
    {
        let mut g = e.sh.lock().unwrap();
        g.term = Some("t1".into());
        g.launched_integrated = true;
        g.born = Some(Instant::now());
        // as an older guess made it: Git Bash's profile ran git and uname below the shell
        let mut r = Run::new(false, String::new());
        r.confirmed = true;
        g.run = Some(r);
    }
    let mut c = TextCollector::default();
    e.on_osc(Osc::PromptStart);
    assert!(e.sh.lock().unwrap().run.is_none(), "the first prompt ends the guess");
    e.on_note("t1", TermNote::Output("\r\n\r\ndev@PC UCRT64 ~/web (main)\r\n$ \r\n".into()), &mut c);
    assert!(e.logs.get(None, 100).is_empty(), "and the prompt is no log");
    assert_eq!(e.status(), ServiceStatus::NotStarted, "nothing is reported about the service");
}

#[tokio::test]
async fn a_screenful_of_empty_lines_is_one_empty_line_in_the_log() {
    let e = Entry::new("p::main::web/web", Arc::new(crate::events::NullSink), tokio::runtime::Handle::current());
    e.sh.lock().unwrap().term = Some("t1".into());
    let mut c = TextCollector::default();
    e.on_osc(Osc::CommandStart);
    // vite clears the screen at start: the console sends it as a run of empty lines, before and after its banner
    let data = format!("npm notice run vite{nl}{blank}  VITE v8 ready{nl}{nl}  Local: http://localhost:5174/{nl}{blank}", nl = NL, blank = NL.repeat(20));
    e.on_note("t1", TermNote::Output(data), &mut c);
    let got: Vec<String> = e.logs.get(None, 100).into_iter().map(|l| l.text).collect();
    assert_eq!(got, vec!["npm notice run vite", "", "  VITE v8 ready", "", "  Local: http://localhost:5174/", ""], "{got:?}");
}

const NL: &str = "\r\n";
