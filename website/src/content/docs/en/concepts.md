---
title: Core Concepts
description: What project, repository, service, main directory and worktree mean, and how they relate.
group: Getting Started
order: 2
---

A few words come up again and again in Kovra. Once they are clear, the other pages are easy to read.

| Concept | Meaning |
|---|---|
| **Project** | One or more git repositories you develop together. A frontend, a backend and an auth repository, or just one repository. |
| **Repository** | One git repository of a project. |
| **Service** | A program to run from a repository, such as a frontend dev server or an API. |
| **Main directory** | The folders of the repositories themselves: the copy of the code you normally work in. |
| **Worktree** | Another copy of the same repositories, made by `git worktree`. Changing it doesn't touch the main directory. When a task spans several repositories, their worktrees are kept together under one name. |

These are the two entries of every project on the left: **Main directory** and **Worktrees**.

## Which repositories a worktree has

A worktree has only the repositories its task changes. If you change only the frontend, it has only the frontend, and only the frontend is started.

For the other repositories the copy in the main directory is used: when the frontend needs a backend and the worktree has none, the address points to the backend of the main directory.

## Where worktrees come from

1. **Found by themselves**: Kovra recognizes worktrees made by any tool, in any place, and lists them under **Worktrees**.
2. **Created in Kovra**: see [New Worktree](/en/docs/new-environment/).
3. **Adjusted by you**: the menu of a worktree lets you choose the directory of each repository, rename it, or hide it from the list.

Kovra remembers which directory each repository uses, not the branch name. Switching branches inside a worktree never regroups it, renames it or loses what is running.

## Ports and links

The main directory uses the default ports of your project. Services in a worktree get a free port and keep it. Links follow the worktree too: the frontend of a worktree talks to the backend of the same worktree. See [Ports & Service Links](/en/docs/ports-and-links/).

## "env" on the command line and in the project file

`--env` on the command line, `envs` in the project file and the variable `KOVRA_ENV` all mean "the main directory or one of the worktrees".
