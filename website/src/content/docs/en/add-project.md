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

In a **Custom Command**, use `{{port}}` as a placeholder for the port assigned to the service in each environment. If your command doesn't take a port argument, set the **Port environment variable** to the variable your program reads instead. See [Ports & Service Links](/en/docs/ports-and-links/) for details.

</div>

## Pre-start preparation

Before starting a service, Kovra runs lightweight setup steps to avoid immediate startup failures:

- If `node_modules` is missing, Kovra installs dependencies using the package manager detected from the lockfile (see [Supported Stacks](/en/docs/stacks/)).
- If a Python project is missing a virtual environment and has `uv.lock` or `poetry.lock`, Kovra runs the corresponding sync command.

You can disable this behavior in project settings.
