---
title: Quick Start
description: Install Kovra, add your first project, start its services and create a worktree in about five minutes.
group: Getting Started
order: 1
---

## 1. Install

Get the installer for your system from the [download page](/en/download/) or the [Releases page](https://github.com/Bersulang/kovra/releases/latest).

- **Windows 10 / 11**: run `Kovra_<version>_x64-setup.exe`. It installs for the current user only and needs no administrator rights. Because the installer is not code-signed, Windows SmartScreen may show an "Unknown publisher" warning on first run—click **More info**, then **Run anyway**.
- **macOS 12 or later** (one build for Apple silicon and Intel): open `Kovra_<version>_universal.dmg` and drag Kovra into Applications. The app is not notarized by Apple yet, so the first launch says the developer cannot be verified: open **System Settings → Privacy & Security** and click **Open Anyway** near the bottom.

<div class="callout">

Shortcuts in these docs are written for Windows. On macOS, `Ctrl` is `⌘` and `Alt` is `⌥`: `Ctrl+K` is `⌘K`. `Ctrl+C` in a terminal stays `Ctrl+C`.

</div>

## 2. Add a project

Click the **＋** next to **Projects** on the left. Choose one or more repository folders, or a parent folder: Kovra finds the git repositories in it and lets you tick them.

When every repository is recognized, that is all. Otherwise the same dialog lets you choose how to start it, enter a **Custom Command**, or select **Do not run this repository**. See [Add a Project](/en/docs/add-project/).

## 3. Start the services

Open the project on the left. It has two entries:

- **Main directory**: the copy of the code you normally work in;
- **Worktrees**: the other copies of the same repositories, one per task.

Open **Main directory**. Every service has one line. Click ▷ at the end of a line to start it, or **Start All** at the top right. A running service shows its port, how long it has been running, and how its memory and CPU develop.

Click a line to see its output, and press `Esc` to go back. Services run in a real terminal; the **Terminal** tab next to the output takes your commands.

## 4. Create a worktree

To work on another branch at the same time, open **Worktrees** and click **New Worktree**, or press `Ctrl+N`.

- Enter a name;
- Tick the repositories this task will change;
- Choose the branch each of them starts from. The default is the main branch.

Kovra creates a worktree and a new branch for every ticked repository. Click ▷ to start the services in it; their ports step aside by themselves. See [New Worktree](/en/docs/new-environment/).

Worktrees made by Claude Code, Codex or your own `git worktree` command show up on this page too.

## What to read next

- [Core Concepts](/en/docs/concepts/): project, repository, service, main directory and worktree;
- [Ports & Service Links](/en/docs/ports-and-links/): how ports are given out and how services find each other when several copies run;
- [Keyboard Shortcuts](/en/docs/shortcuts/): the common actions on the keyboard.
