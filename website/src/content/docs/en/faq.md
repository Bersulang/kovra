---
title: FAQ & Troubleshooting
description: Common issues and fixes for installation warnings, port conflicts, readiness timeouts, service links, encoding, and more.
group: Reference
order: 4
---

## Windows shows "Unknown publisher" during installation

The installer is not code-signed, so Windows SmartScreen displays a warning. Click **More info**, then **Run anyway**.

## Port is already in use and the service won't start

Before starting a service, Kovra checks whether the port is actually free and notifies you if it's occupied. To resolve it:

- Find the process holding the port in **Overview** and terminate it; or
- Change the service to a different port on its service page (see [Ports & Service Links](/en/docs/ports-and-links/)).

## Service never becomes ready and is marked as crashed

If a service does not become ready within 60 seconds, Kovra marks it as crashed. Readiness is determined by:

- **`ready_log` configured**: Waits for the matching pattern to appear in logs.
- **Port configured**: Probes whether the TCP port accepts connections.
- **Neither**: Marked ready immediately after launch.

If your app is slow to start or does not listen on a port, check the log output to confirm whether it is actually running.

## Service links aren't taking effect

- Kovra only injects environment variables—it does not edit your files or read/inject `.env` files in your repo. If your app reads URLs from `.env`, make sure those values match what Kovra sets.
- Links Kovra cannot recognize are left untouched and flagged in the UI. You can define them manually under `links` in the project YAML (see [Project YAML Reference](/en/docs/project-file/)).
- Keep the environment variable merge order in mind: later values override earlier ones, and Kovra's port variable is applied last.

## Garbled non-ASCII / Chinese characters in output

- The console code page follows your system setting (for example, GBK on Chinese Windows). Programs that write using the console code page (such as some Java processes) render the same way as in a regular terminal.
- Kovra sets PowerShell's console output encoding to UTF-8 and passes `PYTHONUTF8`, `PYTHONIOENCODING`, and `FORCE_COLOR` to services. Any variables with the same name that you configure yourself take precedence.

## `--` gets swallowed in PowerShell 5

PowerShell 5 strips bare `--` before script wrappers like `npm.ps1`. Kovra automatically quotes it as `'--'` when launching services. When running commands yourself in PowerShell 5, quote it the same way—for example, `npm run dev '--' --host`.

## External processes list is empty or missing processes

External process detection is heuristic. Processes running as Administrator or owned by another user do not expose their command lines, so they only appear if they are listening on a service port. See [External Processes](/en/docs/external-processes/).

## Does Kovra work on macOS?

The macOS/Unix code paths are implemented, but Kovra has not been compiled or tested on a Mac yet. All testing and screenshots so far are from Windows 10.

## Where is data stored?

By default in `~/.kovra`, or wherever `KOVRA_HOME` points. See [Data Directory](/en/docs/data-dir/).

## What happens when I close the window?

You can configure Kovra in Settings to minimize to the system tray on close. The tray menu contains only **Show Kovra** and **Quit**.

When Kovra exits, crashes, or is force-killed, Windows terminates all child processes it launched—nothing is left running in the background.

## How do I run from source?

Prerequisites: Node.js, Rust (`rustup`), and Git. On Windows, you also need Visual Studio C++ Build Tools.

```bash
npm install
npm run tauri dev          # Desktop app with the real backend
npm run dev                # Frontend only, using built-in demo data
```

## What Kovra does not do

- AI tool integrations
- Built-in reverse proxy
- Starting or stopping infrastructure like databases
- Automatic restart after crashes
- Health checks
- A CLI version
