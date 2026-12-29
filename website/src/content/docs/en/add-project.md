---
title: Add a Project
description: Select repository folders, confirm how Kovra starts each service, and add your project.
group: Guides
order: 1
---

Adding a project in Kovra takes two steps: pick your folders and confirm any repositories that couldn't be detected automatically.

## Select repositories

You can:

- Select multiple repository folders at once; or
- Select a parent folder—Kovra scans it for Git repositories and lists them for you to check.

## Detection

Kovra only reads files in your repositories to determine how to start them and never modifies those files. See [Supported Stacks](/en/docs/stacks/) for recognized stacks and detection rules.

- **All repositories detected**: Setup completes immediately with no extra confirmation.
- **Some repositories undetected**: In the same dialog, you can choose a startup preset, enter a **Custom Command**, or select **Do not run this repository**.

<div class="callout">

In a **Custom Command**, write `{{port}}` where the port goes. Kovra fills in the port of the main directory or of each worktree at launch, so several copies can run at once. See [Ports & Service Links](/en/docs/ports-and-links/) for details.

</div>

## Pre-start preparation

Before starting a service, Kovra runs lightweight setup steps to avoid immediate startup failures:

- If `node_modules` is missing, Kovra installs dependencies using the package manager detected from the lockfile (see [Supported Stacks](/en/docs/stacks/)).
- If a Python project is missing a virtual environment and has `uv.lock` or `poetry.lock`, Kovra runs the corresponding sync command.

You can turn this off in the project settings (**Install dependencies before a start**), which you open from the menu of the project.

## Adding services later

Choose **Add Service** in the menu of the project: add another repository, or another service in one you already have. The start command comes from the detected services, the `package.json` scripts and the Python entry files, or you write your own.
