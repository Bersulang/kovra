<div align="center">

<img src="src-tauri/icons/128x128.png" width="96" alt="Kovra" />

# Kovra

**A local process manager for parallel development**

One git worktree, one environment: ports kept apart, services wired to each other, every process and log in a single window.

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Platform: Windows | macOS](https://img.shields.io/badge/platform-Windows%20%7C%20macOS-0078D4.svg)](https://github.com/Bersulang/kovra/releases)
[![Version](https://img.shields.io/badge/version-1.0.0-green.svg)](CHANGELOG.md)
[![Built with Tauri](https://img.shields.io/badge/built%20with-Tauri%202-FFC131.svg)](https://tauri.app)

[简体中文](README.md) | **English** · [Website](https://kovra.link/en/) · [Docs](https://kovra.link/en/docs/) · [Download](https://kovra.link/en/download/) · [Changelog](https://kovra.link/en/changelog/)

</div>

![Process overview](docs/screenshots/overview-all.png)

## Why Kovra

Working on several branches at once usually means a pile of terminals: ports colliding, no clear idea which window belongs to which branch, and processes left running in the background after an editor closes.

Kovra makes "one branch = one git worktree = one environment" a first-class idea. Services in each environment get ports that never clash, and the addresses they use to reach each other are set through environment variables at launch. All processes and logs live in one window, and stray processes Kovra did not start can be found, killed or adopted. It runs the dev commands you already use, so hot reload and debugging work as usual, and no Dockerfile is needed.

## Features

- **One worktree, one environment**: services from several branches run side by side. An environment remembers which directory each repository uses, so switching branches never reshuffles it or loses its running state.
- **Ports kept apart**: the main environment uses the project's default ports; other environments search for free ones from the default, in steps of 10, and keep them. You can also pin a port by hand.
- **Services wired together**: Kovra scans `.env*`, `vite.config.*`, `application*.yml` and similar files to find which variable points at which service, then sets it to the real address in the same environment. It only sets environment variables and never edits your files.
- **Every service is a terminal**: a real terminal with colours, progress bars and interactive prompts, where you can type commands any time.
- **Process overview and unified logs**: one table of processes across environments with status, port, CPU and memory; output merged by time, filterable by level, with jump-to-error, and written to disk for later.
- **External processes**: find related processes started outside Kovra (for example leftovers after a terminal closed), then kill or adopt them.
- **An IDEA-like Git tool**: partial commits, branch graph and log, diff and three-way merge, interactive rebase, stash and shelve, remote management.
- **New environment in one step**: creates the worktree and branch, copies git-ignored local config such as `.env`, and rolls everything back if any step fails.
- **27 launchers across 8 language ecosystems**: Java, Python, JS / TS, Go, .NET, Ruby, PHP and Rust. Read-only repo scanning picks the command and port; anything else uses a custom command with `{{port}}`. Full list in the [docs](https://kovra.link/en/docs/).
- **No leftovers**: if Kovra exits, crashes or is force-killed, every process it started ends with it (a job object on Windows, a watchdog that ends the process groups on macOS).
- **A native Mac app**: a glass window, traffic lights, the system menu bar and ⌘ shortcuts, for Apple silicon and Intel.
- **Also**: Chinese and English UI, light and dark themes, start at login, minimise to tray (the menu bar on macOS).

<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/svc-running.png" alt="Service page" /><br/><sub>Service page: status, branch, port and start/stop in one header row</sub></td>
    <td width="50%"><img src="docs/screenshots/logs-page.png" alt="Logs" /><br/><sub>Logs: output of all processes merged, filtered by level</sub></td>
  </tr>
  <tr>
    <td><img src="docs/screenshots/new-env.png" alt="New environment" /><br/><sub>New environment: tick the repos to change, borrow the rest from main</sub></td>
    <td><img src="docs/screenshots/ext-page.png" alt="External processes" /><br/><sub>External processes: find, kill or adopt</sub></td>
  </tr>
  <tr>
    <td><img src="docs/screenshots/palette.png" alt="Command palette" /><br/><sub>Command palette <code>Ctrl+K</code></sub></td>
    <td><img src="docs/screenshots/svc-running-dark.png" alt="Dark theme" /><br/><sub>Light and dark themes; the terminal follows</sub></td>
  </tr>
</table>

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

Kovra checks GitHub Releases for new versions (turn it off in Settings → General) and updates in place, keeping your data and settings.

## Quick start

1. **Add a project**: press `Ctrl+K` (`⌘K` on macOS; the same for the other shortcuts) for the command palette, choose "Add project", and pick one or more repository folders (or a parent folder and tick the repos inside). If everything is recognised, you are done.
2. **Meet the main environment**: the main directories of your repos form it. Use it as usual; nothing to configure.
3. **Create an environment**: `Ctrl+N`, name it, tick the repos to change, and pick the base branch.
4. **Start**: click Start on a service page, or select an environment and press `Ctrl+Shift+S` to start all of it.
5. **Read the logs**: see one service's terminal on its page, or all of them merged on the Logs page.

More in the [user docs](https://kovra.link/en/docs/).

## AI coding agents

The `kovra` command line lets agents see and control the services Kovra runs: `kovra status` for status, ports and URLs, `kovra restart <service> --wait` to apply a change and wait until ready, `kovra logs <service> --errors` for the errors of the current run. Run in a worktree's folder, it sees that environment.

The same is available as an MCP server, for example `claude mcp add --scope user kovra -- kovra mcp`. On Windows the installer adds `kovra` to PATH; the macOS build doesn't include the command line yet.

Codex, Cursor and a text for `AGENTS.md` are in [AI Coding Agents](https://kovra.link/en/docs/ai-agents/).

## FAQ

**Is Kovra free?** Yes, open source under the MIT License.

**Does it modify my repository?** Detection only reads files. Creating an environment uses `git worktree` for a new worktree and branch and copies the local config files you tick; ports and service addresses are passed only as environment variables.

**How is it different from Docker Compose?** Kovra runs your native dev commands (`npm run dev`, `uvicorn`, `mvn spring-boot:run`, ...) directly, with no Dockerfile. It addresses running several branches at once, and it does not start or stop databases or other infrastructure.

**My stack is not detected.** Choose "Custom command" in the service settings and put `{{port}}` where the port goes; Kovra substitutes each environment's own port at launch.

**Where is my data?** In `~/.kovra` by default (override with the `KOVRA_HOME` environment variable): settings, project files (plain, editable YAML) and service logs. Copy the folder to back up or move it.

**Does it run on macOS or Linux?** Windows and macOS are both released. There is no Linux build yet.

**A port is already in use.** Kovra checks that a port is free before starting. Kill the process holding it from the overview, or switch the service to another port. More in [FAQ and troubleshooting](https://kovra.link/en/docs/faq/).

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
