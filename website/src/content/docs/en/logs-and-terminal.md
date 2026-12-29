---
title: Output & Terminal
description: How to read the output of a service, show only requests or errors, type into its terminal, run scripts, and where the log files are.
group: Guides
order: 4
---

## Output

Click a line in the main directory or in the worktrees to open the service. The first tab is **Output**:

- When there are requests, errors or warnings, their number appears beside the tabs. Click it to see only those;
- A request opens to its details and can be copied as cURL;
- An error opens to its stack trace, and from there to the file;
- `Ctrl+F` searches the output.

The output of previous runs is under **Earlier output** in the ⋯ menu. To read the output of several services in the order of time, open **Log** from the command palette (`Ctrl+K`).

## Terminal

Each service runs inside a real terminal. Colors, progress bars, emoji, and interactive prompts work just like in a regular terminal, and you can type directly into it at any time.

You can also open additional terminals alongside a service—for example, to run tests or database migrations—without interrupting the service itself:

- Press `` Ctrl+Shift+` `` on a service page to open an extra terminal.
- Press `Ctrl+Shift+W` to close the current extra terminal.

## Scripts

The **Scripts** tab lists what the repository can run, such as `test` and `build` in `package.json`. Click **Run** and it runs once in the folder of this worktree; at the end you see whether it worked and how long it took.

## Log files

Every service writes its logs to disk:

- **Location**: `~/.kovra/logs/<project>/<main or worktree id>/<repo>__<service>.log` (see [Data Directory](/en/docs/data-dir/));
- A new log file is created on each start;
- The 3 most recent runs are archived so you can inspect previous runs.

<div class="callout">

Log files contain a simplified version of terminal output: ANSI colors and cursor control sequences are stripped, and lines wrapped by ConPTY at the window width are rejoined. Treat the terminal window as the source of truth.

</div>

## Startup, readiness, and crashes

Kovra determines whether a service is ready using the following order:

1. If `ready_log` is configured in the project file, Kovra waits for a matching log line;
2. Otherwise, if the service has a port, Kovra probes the TCP port until it accepts connections;
3. If neither applies, the service is marked ready immediately after launch.

If a service isn't ready and for 60 seconds has neither printed anything nor done any work, the start is ended and marked as crashed. Working without output is allowed for up to 10 minutes, and installing dependencies doesn't count.

When a background service crashes, a toast notification appears in the bottom-right corner with a **Restart** button.

## Stopping and restarting

- **Stop** sends `Ctrl+C` to the terminal.
- **Restart** sends `Ctrl+C`, then re-runs the current start command.

## Restart when configuration files change

Many programs read `.env` or `application.yml` only once, at startup, so a change takes effect only after a restart. Turn on **Restart when configuration files change** in a service's settings and Kovra restarts it for you. The setting is off by default.

- Turning it on fills in the usual files for the start method, such as `.env` and `.env.*`. Edit the list as you like; paths are relative to the service's working directory. `*` matches any characters in a file name, and subfolders aren't included.
- A service restarts only when the content really changed. Saving a file without changing it does nothing.
- When Kovra itself switches a branch or runs a Git operation, that doesn't cause another restart.
- After two quick crashes in a row following automatic restarts, automatic restart is paused. Starting the service by hand resumes it.

Vite and Next re-read `.env` by themselves, so they usually don't need it.
