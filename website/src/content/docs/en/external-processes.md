---
title: Ports & Other Programs
description: See who holds each port, find processes started outside Kovra that hold ports or run in the background, and decide whether to end them or take them over.
group: Guides
order: 5
---

Processes started outside Kovra can still get in your way:

- Processes left behind after closing a terminal in VS Code;
- Services that AI tools started in the background;
- Programs that hold a port, so a new service can't start.

Kovra cannot read their output, so it does three things: **find them, end them, and take them over**.

## Where to see them

- Open **Processes** on the left and click the port icon at the top right. The page lists the port of every service with the process that holds it, and below that the processes that belong to this project but were not started by Kovra.
- A service you started in your own terminal appears in the main directory or worktree list like any other, with the name of the program that started it. Click **Restart with Kovra** to see its output here.
- The command palette (`Ctrl+K`) has **Kill Process on Port…**: type a port number to look it up.

Before anything is ended, Kovra asks and lists every process that goes with it.

## How detection works

Kovra inspects the process table, command lines, working directories, and listening ports to infer which processes belong to your project.

<div class="callout warn">

Detection is **best-effort, not guaranteed**. Kovra cannot read output from external programs, so some processes may be missed or falsely matched:

- Running debugger processes launched directly by VS Code or Cursor (without an intermediate shell) may be missed;
- Processes running as Administrator or under another user do not expose their command line or working directory, so they are only listed if they listen on a service port;
- 32-bit processes do not expose their working directory;
- Other tools listening on a port (such as another editor's language server) may be listed by mistake;
- Unrelated processes whose parent has exited but whose command line happens to contain the project path may be listed by mistake.

</div>

This feature works on Windows and macOS. On macOS, Kovra only looks at the current user's processes.

## Take over

**Take Over** ends the process and lets Kovra start the service on the same port. From then on its output, restart and stop are in Kovra. Only a process that holds the port of a service can be taken over; the others can only be ended.
