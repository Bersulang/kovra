---
title: FAQ & Troubleshooting
description: Common issues and fixes for installation warnings, port conflicts, readiness timeouts, service links, encoding, and more.
group: Reference
order: 4
---

## Windows shows "Unknown publisher" during installation

The installer is not code-signed, so Windows SmartScreen displays a warning. Click **More info**, then **Run anyway**.

## macOS says the developer cannot be verified, or that Kovra cannot be opened

The macOS build is not notarized by Apple yet. After the first launch is blocked, open **System Settings → Privacy & Security** and click **Open Anyway** near the bottom. Or run this once in Terminal:

```bash
xattr -dr com.apple.quarantine /Applications/Kovra.app
```

## Port is already in use and the service won't start

Before starting a service, Kovra checks whether the port is actually free and notifies you if it's occupied. To resolve it:

- Find the process holding the port in **Overview** and terminate it; or
- Change the service to a different port on its service page (see [Ports & Service Links](/en/docs/ports-and-links/)).

## Service never becomes ready and is marked as crashed

If a service isn't ready and for 60 seconds has neither printed anything nor done any work (used the CPU), Kovra ends the start and marks it as crashed. Working without output, such as compiling one very large module, is allowed for up to 10 minutes. Installing dependencies before the start doesn't count.

Readiness is determined by:

- **`ready_log` configured**: Waits for the matching pattern to appear in logs.
- **Port configured**: Probes whether the TCP port accepts connections.
- **Neither**: Marked ready immediately after launch.

If your app is slow to start or does not listen on a port, check the log output to confirm whether it is actually running.

## Service links aren't taking effect

- Kovra only injects environment variables—it does not edit your files or read/inject `.env` files in your repo. If your app reads URLs from `.env`, make sure those values match what Kovra sets.
- Links Kovra cannot recognize are left untouched and flagged in the UI. You can define them manually under `links` in the project YAML (see [Project YAML Reference](/en/docs/project-file/)).
- Keep the environment variable order in mind: the `env` you write in the service settings wins over service links and the port variable. See [Ports & Service Links](/en/docs/ports-and-links/).

## Kovra says a project file can't be read after I edited it

The file has a syntax error, or it wasn't saved as UTF-8. Only that project is affected; the others keep working. The project menu marks it. Select it to see the reason and open the file. Once you save a corrected file, the project comes back by itself. Kovra never writes to a file it can't read.

If `settings.json` is damaged, Kovra goes on with the default settings and keeps the old contents as `settings.damaged.json` in the data directory. If only one value is invalid, only that setting falls back to its default.

## Garbled non-ASCII / Chinese characters in output

- The console code page follows your system setting (for example, GBK on Chinese Windows). Programs that write using the console code page (such as some Java processes) render the same way as in a regular terminal.
- Kovra sets PowerShell's console output encoding to UTF-8 and passes `PYTHONUTF8`, `PYTHONIOENCODING`, and `FORCE_COLOR` to services. Any variables with the same name that you configure yourself take precedence.

## `--` gets swallowed in PowerShell 5

PowerShell 5 strips bare `--` before script wrappers like `npm.ps1`. Kovra automatically quotes it as `'--'` when launching services. When running commands yourself in PowerShell 5, quote it the same way—for example, `npm run dev '--' --host`.

## External processes list is empty or missing processes

External process detection is heuristic. Processes running as Administrator or owned by another user do not expose their command lines, so they only appear if they are listening on a service port. See [External Processes](/en/docs/external-processes/).

## Does Kovra work on macOS?

Yes. Since 1.1.0 there is a macOS build for macOS 12 or later, one build for Apple silicon and Intel. It does everything the Windows build does, in Mac clothes: a glass window, traffic lights, the system menu bar and `⌘` shortcuts.

## How do I uninstall Kovra?

- **Windows**: remove it in Settings → Apps. Ticking "Delete the application data" also removes `~/.kovra`.
- **macOS**: quit Kovra and move it from Applications to the Trash. If you turned on start at login, turn it off first in Settings → General. Delete the data folder `~/.kovra` yourself.

## Where is data stored?

By default in `~/.kovra`, or wherever `KOVRA_HOME` points. See [Data Directory](/en/docs/data-dir/).

## What happens when I close the window?

You can configure Kovra in Settings to minimize to the system tray on close (the menu bar on macOS). The tray menu contains only **Show Kovra** and **Quit**. On macOS, clicking the Dock icon brings the window back.

When Kovra exits, crashes, or is force-killed, every process it launched ends with it—nothing is left running in the background (a job object on Windows, a watchdog that ends the process groups on macOS).

## How do I run from source?

Prerequisites: Node.js, Rust (`rustup`), and Git. On Windows, you also need Visual Studio C++ Build Tools; on macOS, the Xcode command line tools (`xcode-select --install`).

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
