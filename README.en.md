<div align="center">

<img src="src-tauri/icons/128x128.png" width="96" alt="Kovra" />

# Kovra

**A manager for your local dev services**

Start, stop and read the services of your main directory and of every git worktree in one window. Ports are kept apart, so several branches can run at once.

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Platform: Windows | macOS](https://img.shields.io/badge/platform-Windows%20%7C%20macOS-0078D4.svg)](https://github.com/Bersulang/kovra/releases)
[![Built with Tauri](https://img.shields.io/badge/built%20with-Tauri%202-FFC131.svg)](https://tauri.app)

[简体中文](README.md) | **English** · [Website](https://kovra.link/en/) · [Docs](https://kovra.link/en/docs/) · [Download](https://kovra.link/en/download/) · [Changelog](https://kovra.link/en/changelog/)

</div>

![Main directory: port, uptime, memory and CPU of every service](docs/screenshots/overview-en.png)

## Why Kovra

Two branches at once used to mean a pile of terminals and ports that collide. Now AI coding tools make worktrees for you by the dozen, and every finished one has to be run and looked at: which folder, which port, is the `.env` there, are the dependencies installed. The same steps every time.

Kovra does them in one window. The main directory and the worktrees each have a page with one row per service, and a click starts it. Ports, local configuration, dependencies and the addresses between services are taken care of. It runs the dev commands you already use, so hot reload and debugging work as usual, and no Dockerfile is needed.

## Features

- **A page for the main directory, a page for the worktrees**: name, port, uptime, and how memory and CPU went, in one row. Worktrees made by Codex or Claude Code show up by themselves.
- **Several branches at once**: the services of every worktree get free ports. One with its port in the code runs from a worktree too; Kovra asks before it stops the other copy.
- **The port you see is the real one**: when a program ignores the port it was given, Kovra finds the one it listens on and shows that.
- **A click opens the output**: requests, errors and warnings apart, stack traces that unfold and open the file. Next to it are a real terminal and the scripts of `package.json`.
- **Services wired together**: Kovra scans `.env*`, `vite.config.*`, `application*.yml` and similar files to find which variable points at which service, and sets it to the real address in the same worktree. It only sets environment variables and never edits your files.
- **It knows the others too**: services started by a terminal, an editor or an AI tool are listed with who started them. Stop them, or let Kovra run them instead.
- **Git**: commit by file or by single change, branches and history, diff and three-way merge, interactive rebase, stash and shelve.
- **A new worktree in one step**: the worktree and its branch, the local configuration you ticked, and missing dependencies installed before the first start. If a step fails, everything is put back.
- **27 launchers across 8 language ecosystems**: Java, Python, JS / TS, Go, .NET, Ruby, PHP and Rust. Read-only scanning finds the command and the port; or write your own with `{{port}}`. Full list in the [docs](https://kovra.link/en/docs/).
- **No leftovers**: if Kovra exits, crashes or is force-killed, every process it started ends with it.
- **Also**: Chinese and English, light and dark, updates that download by themselves, Windows and macOS (Apple silicon and Intel).

<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/worktrees-en.png" alt="Worktrees" /><br/><sub>Worktrees: the services in each, one click to start</sub></td>
    <td width="50%"><img src="docs/screenshots/output-en.png" alt="Output" /><br/><sub>Output: requests, errors and warnings apart</sub></td>
  </tr>
  <tr>
    <td><img src="docs/screenshots/changes-en.png" alt="Changes" /><br/><sub>Changes: the bar at the left goes into the commit, a click leaves it out</sub></td>
    <td><img src="docs/screenshots/settings-en.png" alt="Service settings" /><br/><sub>Service settings: command, port, variables, saved as you go</sub></td>
  </tr>
</table>

<img src="docs/screenshots/overview-dark-en.png" alt="Dark theme" />

## Download and install

Kovra runs on **Windows 10 / 11 (x64)** and **macOS 12 or later** (one universal build for Apple silicon and Intel). Get it from [Releases](https://github.com/Bersulang/kovra/releases) or the website [download page](https://kovra.link/en/download/).

**Windows**

1. Download `Kovra_<version>_x64-setup.exe` and run it.
2. The installer is not code-signed, so Windows SmartScreen may warn about an unknown publisher on first run: click "More info", then "Run anyway".
3. It installs for the current user only and needs no administrator rights. If WebView2 is missing, the installer downloads it.
4. To uninstall, remove Kovra in Settings → Apps. Ticking "Delete the application data" also removes `~/.kovra`.

**macOS**

1. Download `Kovra_<version>_universal.dmg`, open it and drag Kovra into Applications.
2. The app is not notarized by Apple yet, so the first launch says the developer cannot be verified: open System Settings → Privacy & Security and click "Open Anyway" near the bottom. Or run `xattr -dr com.apple.quarantine /Applications/Kovra.app` once in Terminal.
3. To uninstall, quit Kovra and move it from Applications to the Trash. If you turned on start at login, turn it off first in Settings → General (or delete `~/Library/LaunchAgents/dev.kovra.app.plist`). The data folder `~/.kovra` stays; delete it yourself when you no longer need it.

Kovra checks GitHub Releases for new versions (turn it off in Settings → General) and downloads them in the background. "Restart to update" appears at the bottom left; nothing is installed until you click it. Data and settings are kept.

## Quick start

1. **Add a project**: click "+" next to Projects and pick one or more repository folders (or a parent folder and tick the repositories in it).
2. **Start**: open Main directory and click ▷ at the right of a row, or Start all at the top.
3. **Read the output**: click the row. `Esc` goes back.
4. **Try a worktree**: open Worktrees and click ▷ on the row you want. If there is none yet, click New worktree (`Ctrl+N`, `⌘N` on macOS).
5. **Find things**: `Ctrl+K` (`⌘K`) searches services, worktrees and actions.

More in the [user docs](https://kovra.link/en/docs/).

## AI coding agents

The `kovra` command line lets agents see and control the services Kovra runs: `kovra status` for status, ports and URLs, `kovra restart <service> --wait` to apply a change and wait until ready, `kovra logs <service> --errors` for the errors of the current run. Run in a worktree's folder, it sees that worktree.

The same is available as an MCP server, for example `claude mcp add --scope user kovra -- kovra mcp`. On Windows the installer adds `kovra` to PATH; the macOS build doesn't include the command line yet.

Codex, Cursor and a text for `AGENTS.md` are in [AI Coding Agents](https://kovra.link/en/docs/ai-agents/).

## FAQ

**Is Kovra free?** Yes, open source under the MIT License.

**Does it modify my repository?** Detection only reads files. Creating a worktree uses `git worktree` for the folder and branch and copies the local config files you tick; ports and service addresses are passed only as environment variables.

**How is it different from Docker Compose?** Kovra runs your native dev commands (`npm run dev`, `uvicorn`, `mvn spring-boot:run`, ...) directly, with no Dockerfile. It addresses running several branches at once, and it does not start or stop databases or other infrastructure.

**My stack is not detected.** Choose "Write a command" as the start command in the service settings and put `{{port}}` where the port goes; each worktree gets its own port at launch.

**Where is my data?** In `~/.kovra` by default (override with the `KOVRA_HOME` environment variable): settings, project files (plain, editable YAML) and service logs. Copy the folder to back up or move it.

**Does it run on macOS or Linux?** Windows and macOS are both released. There is no Linux build yet.

**A port is already in use.** Kovra checks that a port is free before starting. It says who holds it; end that process and start, or start on another port. More in [FAQ and troubleshooting](https://kovra.link/en/docs/faq/).

## Build from source

You need Node.js (LTS), Rust (stable), git and, on Windows, the [Tauri prerequisites](https://tauri.app/start/prerequisites/) (Visual Studio C++ Build Tools, WebView2).

```bash
npm install
npm run dev:app            # dev mode: data in ~/.kovra-dev, never touching an installed Kovra's ~/.kovra
npm run tauri build        # release: Windows NSIS installer under src-tauri/target/release/bundle/
```

On macOS you only need the Xcode command line tools (`xcode-select --install`), Node.js (≥ 22.18: `npm run test:logic` runs .ts files directly) and Rust (`brew install rustup && rustup default stable`). `npm run tauri build` makes `Kovra.app` and a `.dmg`; add `-- --target universal-apple-darwin` for a universal (Apple silicon + Intel) build. The Mac look (glass, traffic lights, menu bar) lives in `src/mac.css`, `src/lib/platform.ts` and `src-tauri/src/macos.rs`.

The checks to run before opening a PR are in [CONTRIBUTING.md](CONTRIBUTING.md).

## Contributing

Issues and pull requests are welcome. Dev setup, project layout, checks and commit conventions are in [CONTRIBUTING.md](CONTRIBUTING.md). Please report security problems privately, as described in [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE) © 2026 Bersulang

## Acknowledgements

Kovra is built on [Tauri](https://tauri.app), [React](https://react.dev), [xterm.js](https://xtermjs.org) and [Lucide](https://lucide.dev).
