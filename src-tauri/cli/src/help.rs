//! Help texts, in the CLI's language.

use crate::lang::Lang;

const HELP_ZH: &str = "\
kovra：查看和控制正在运行的 Kovra 应用里的开发服务

用法：kovra <命令> [服务] [选项]

命令：
  status                 当前工作树的服务、状态、端口和地址
  projects (ls)          所有项目和它们的工作树
  start [服务]           启动工作树或一个服务
  stop [服务]            停止工作树或一个服务
  restart [服务]         重启工作树或一个服务
  wait [服务]            等到服务就绪（或崩溃、超时）
  logs [服务]            服务这次运行的日志
  env [服务]             服务的命令、目录、端口、地址和环境变量
  mcp                    以 MCP 服务器运行（stdio），给 AI 编程助手用
  help [命令]            显示帮助

选项：
  -p, --project <id|名称>   指定项目（不给 -e 时是它的主目录）
  -e, --env <id|名称>       指定工作树
      --cwd <目录>          按这个目录找工作树（默认：当前目录）
      --json                输出 JSON（API 的结果）
      --wait                start/restart：等到就绪
      --timeout <秒>        wait、start/restart --wait 的超时（1-600，默认 60）
  -n, --lines <行数>        logs：最后多少行（1-5000，默认 200）
      --errors              logs：只看错误行
      --all-runs            logs：包括之前几次运行
  -V, --version             显示版本
  -h, --help                显示帮助

服务可以写 repo/service、服务名或仓库名。
不给 -p/-e 时，用当前目录所在的主目录或工作树（隐藏的工作树不能操作）。

退出码：0 成功，1 失败，2 用法或找不到，3 Kovra 没有运行，4 等待超时

让 AI 编程助手使用 Kovra：
  claude mcp add --scope user kovra -- kovra mcp
  codex mcp add kovra -- kovra mcp
";

const HELP_EN: &str = "\
kovra: see and control the dev services of the running Kovra app

Usage: kovra <command> [service] [options]

Commands:
  status                 Services of the current environment: status, ports, URLs
  projects (ls)          All projects with their environments and worktrees
  start [service]        Start the environment or one service
  stop [service]         Stop the environment or one service
  restart [service]      Restart the environment or one service
  wait [service]         Wait until the services are ready (or crash, or time runs out)
  logs [service]         The service's log of its current run
  env [service]          The service's command, directory, port, URL and variables
  mcp                    Run as an MCP server (stdio) for AI coding agents
  help [command]         Show help

Options:
  -p, --project <id|name>   The project (its main environment unless -e is given)
  -e, --env <id|name>       The environment
      --cwd <dir>           Find the environment from this directory (default: the current one)
      --json                Print JSON (the API result)
      --wait                start/restart: wait until ready
      --timeout <seconds>   Timeout of wait and start/restart --wait (1-600, default 60)
  -n, --lines <n>           logs: how many of the last lines (1-5000, default 200)
      --errors              logs: error lines only
      --all-runs            logs: include earlier runs
  -V, --version             Show the version
  -h, --help                Show help

A service is repo/service, the service name, or the repo name.
Without -p/-e, the environment is the one whose worktree contains the current directory
(a hidden environment can't be used).

Exit codes: 0 success, 1 failure, 2 usage or not found, 3 Kovra is not running, 4 wait timed out

Use Kovra from AI coding agents:
  claude mcp add --scope user kovra -- kovra mcp
  codex mcp add kovra -- kovra mcp
";

/// The full help.
pub fn full(lang: Lang) -> &'static str {
    lang.t(HELP_ZH, HELP_EN)
}

/// The short help for a usage error.
pub fn short(lang: Lang) -> &'static str {
    lang.t(
        "用法：kovra <命令> [服务] [选项]\n命令：status、projects、start、stop、restart、wait、logs、env、mcp\n运行 kovra --help 查看全部说明。",
        "Usage: kovra <command> [service] [options]\nCommands: status, projects, start, stop, restart, wait, logs, env, mcp\nRun kovra --help for the details.",
    )
}

/// `kovra help <command>`.
pub fn command(cmd: &str, lang: Lang) -> String {
    let zh = lang == Lang::Zh;
    let scope = if zh { "  -p, --project <id|名称>  -e, --env <id|名称>  --cwd <目录>  --json" } else { "  -p, --project <id|name>  -e, --env <id|name>  --cwd <dir>  --json" };
    let (usage, what, opts): (&str, &str, &str) = match (cmd, zh) {
        ("status", true) => ("kovra status", "当前工作树的服务、状态、端口和地址。", ""),
        ("status", false) => ("kovra status", "The services of the current environment: status, ports, URLs.", ""),
        ("projects" | "ls", true) => ("kovra projects", "所有项目和它们的工作树。项目文件读不出来的会附上原因。", ""),
        ("projects" | "ls", false) => ("kovra projects", "All projects with their environments and worktrees, and why a project file can't be read.", ""),
        ("start", true) => ("kovra start [服务] [--wait] [--timeout <秒>]", "启动工作树或一个服务。加 --wait 等到就绪。", "  --wait            等到就绪\n  --timeout <秒>    等待的超时（1-600，默认 60）"),
        ("start", false) => ("kovra start [service] [--wait] [--timeout <seconds>]", "Start the environment or one service. With --wait, wait until ready.", "  --wait                 wait until ready\n  --timeout <seconds>    timeout of the wait (1-600, default 60)"),
        ("stop", true) => ("kovra stop [服务]", "停止工作树或一个服务，等到它们都停下。", ""),
        ("stop", false) => ("kovra stop [service]", "Stop the environment or one service, and return once they are down.", ""),
        ("restart", true) => ("kovra restart [服务] [--wait] [--timeout <秒>]", "重启工作树或一个服务。加 --wait 等到就绪。", "  --wait            等到就绪\n  --timeout <秒>    等待的超时（1-600，默认 60）"),
        ("restart", false) => ("kovra restart [service] [--wait] [--timeout <seconds>]", "Restart the environment or one service. With --wait, wait until ready.", "  --wait                 wait until ready\n  --timeout <seconds>    timeout of the wait (1-600, default 60)"),
        ("wait", true) => ("kovra wait [服务] [--timeout <秒>]", "等到服务就绪。崩溃或超时会报错（超时的退出码是 4）。", "  --timeout <秒>    超时（1-600，默认 60）"),
        ("wait", false) => ("kovra wait [service] [--timeout <seconds>]", "Wait until the services are ready. A crash or the timeout is an error (exit code 4 for the timeout).", "  --timeout <seconds>    timeout (1-600, default 60)"),
        ("logs", true) => ("kovra logs [服务] [-n <行数>] [--errors] [--all-runs]", "服务这次运行的日志，一行一条。", "  -n, --lines <行数>    最后多少行（1-5000，默认 200）\n  --errors              只看错误行\n  --all-runs            包括之前几次运行"),
        ("logs", false) => ("kovra logs [service] [-n <n>] [--errors] [--all-runs]", "The service's log of its current run, one line each.", "  -n, --lines <n>    how many of the last lines (1-5000, default 200)\n  --errors           error lines only\n  --all-runs         include earlier runs"),
        ("env", true) => ("kovra env [服务]", "Kovra 运行这个服务用的命令、目录、端口、地址和环境变量。", ""),
        ("env", false) => ("kovra env [service]", "The command, directory, port, URL and variables Kovra runs the service with.", ""),
        ("mcp", true) => ("kovra mcp", "以 MCP 服务器运行（stdin/stdout）。\n  claude mcp add --scope user kovra -- kovra mcp\n  codex mcp add kovra -- kovra mcp", ""),
        ("mcp", false) => ("kovra mcp", "Run as an MCP server (stdin/stdout).\n  claude mcp add --scope user kovra -- kovra mcp\n  codex mcp add kovra -- kovra mcp", ""),
        _ => return full(lang).to_string(),
    };
    let mut out = format!("{}{usage}\n\n{what}\n", lang.t("用法：", "Usage: "));
    if !opts.is_empty() {
        out.push_str(&format!("\n{}\n{opts}\n", lang.t("选项：", "Options:")));
    }
    if !matches!(cmd, "mcp" | "projects" | "ls") {
        out.push_str(&format!("\n{}\n{scope}\n", lang.t("工作树：", "Environment:")));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn help_lists_every_command_and_the_mcp_setup_in_both_languages() {
        for lang in [Lang::Zh, Lang::En] {
            let h = full(lang);
            for c in ["status", "projects", "start", "stop", "restart", "wait", "logs", "env", "mcp", "--json", "--project", "--env", "--cwd", "--lines", "--errors", "--all-runs", "--timeout", "--wait"] {
                assert!(h.contains(c), "{c} missing in {lang:?}");
            }
            assert!(h.contains("claude mcp add --scope user kovra -- kovra mcp"));
            assert!(h.contains("codex mcp add kovra -- kovra mcp"));
            assert!(!h.contains("__path"));
            for c in crate::args::COMMANDS {
                assert!(!command(c, lang).is_empty());
            }
        }
        assert!(command("logs", Lang::En).contains("--all-runs"));
        assert!(command("start", Lang::Zh).contains("--wait"));
    }
}
