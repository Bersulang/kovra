---
title: Quick Start
description: Install Kovra, add your first project, create an environment, and start your services in about five minutes.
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

Open Kovra and choose **Add Project** from the project switcher at the top or from the Command Palette (`Ctrl+K`). Select one or more repository folders, or select a parent folder to have Kovra discover the Git repositories inside for you to pick from.

If all repositories are detected automatically, setup finishes immediately. If any repository cannot be detected, the same dialog lets you choose a startup method, enter a **Custom Command**, or select **Do not run this repository**. See [Add a Project](/en/docs/add-project/) for details.

## 3. Meet the main environment

The main directories of your repositories form the **main environment**—the default setup your project normally runs from. No configuration is needed.

## 4. Create an environment

To work on another branch in parallel, create a new environment: press `Ctrl+N` or select **New Environment** in the Command Palette.

In the dialog:

- Enter an environment name;
- Check the repositories you want to modify in this environment. Unchecked repositories borrow the running instance from the main environment;
- Choose the base branch for each checked repository (defaults to the main branch).

Once confirmed, Kovra creates worktrees and new branches for the selected repositories. See [New Environment](/en/docs/new-environment/) for details.

## 5. Start services

- **Single service**: Open its service page and click **Start** in the header.
- **Entire environment**: Select the environment and press `Ctrl+Shift+S`.

Services run inside real terminals. You can view output on each service page or combined across services on the **Logs** page.

## Next steps

- [Core Concepts](/en/docs/concepts/): Learn what projects, repositories, services, worktrees, and environments are.
- [Ports & Service Links](/en/docs/ports-and-links/): How ports are assigned and how services connect across parallel environments.
- [Keyboard Shortcuts](/en/docs/shortcuts/): Keyboard shortcuts for common actions.
