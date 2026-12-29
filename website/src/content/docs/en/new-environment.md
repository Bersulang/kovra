---
title: New Worktree
description: What to fill in when creating a worktree, which folders and branches Kovra creates, and how failures are handled.
group: Guides
order: 2
---

When a task changes several repositories, each of them gets another copy of its code, all under one name. Open **Worktrees** and click **New Worktree**, or press `Ctrl+N`.

## Dialog fields

| Field | Description |
|---|---|
| Name | For example `login-redesign`. |
| Repositories to modify | Tick the repositories this task will change. The others are not in the worktree and are not started again; when they are needed, the copy in the main directory is used. |
| Base branch | The branch to create each checked repository's new branch from. Defaults to the main branch; Kovra remembers your last choice. |

## Default directory and branch names

- **Worktree directory**: Created alongside the repository as `<repo>_<name>`.
- **New branch**: Defaults to `feature/<name>`.

You can change the folder and branch name of a repository right in the dialog, for this one time. To change the rule itself, set `dir_pattern` and `branch_pattern` in the project file; see [Project YAML Reference](/en/docs/project-file/).

## Creation process

For each checked repository, Kovra runs `git worktree add -b` to create the worktree and new branch.

It also copies gitignored local configuration files into the new worktree. By default, this includes:

- `.env`, `.env.*`
- `application-local.*`
- `config.local.*`
- `local.settings.json`

Choose which files are taken along under **Files a new worktree brings along** in the project settings.

If any step fails, Kovra rolls back cleanly so no partial state is left behind.

There is one exception: the repository's own `post-checkout` hook fails, for example because git-lfs or node can't be found. The worktree is complete at that point, so Kovra keeps it and tells you which repository's hook failed and what it printed. If you need what the hook was going to do, run it by hand in the worktree.

While a worktree is being created, other projects, the main directory and the existing worktrees stay usable.

## Names

Each worktree also has an id, used on the command line and in the log folders. It is made of the lowercase letters and digits of the name. When two names give the same id, the later one gets `-2`, `-3` and so on.

A name can't be the same as that of an existing worktree, including hidden ones. You can show a hidden worktree again in the project settings.

## Deleting a worktree

Choose **Delete Worktree…** in the menu of the worktree. Kovra stops its services and deletes its folders. The git branches stay. Every repository in it is checked first. In either of these cases it deletes nothing and tells you why:

- There are uncommitted changes. Changes, stashes and unpushed commits inside a submodule count too.
- A folder is locked with `git worktree lock`.

If a program is using a file in one of the folders, Kovra still deletes the folders of the other repositories, and the worktree stays in the list with what is left. Close the program and delete it again. If new files have appeared in the leftover folder, Kovra doesn't delete them; that is up to you.

## How worktrees made elsewhere are grouped

When a task spans several repositories, worktrees created outside Kovra are put under one name by four rules, in this order:

1. Exact same branch name;
2. Same ticket or numeric ID in the branch name (for example, both containing `682`);
3. Same suffix on the worktree directory name (for example, `web_682` and `api_682`);
4. Otherwise, each worktree stands alone.

Detached worktrees are grouped by directory name. In single-repository projects, each worktree stands alone.

If the grouping is wrong, choose **Adjust Repository Folders…** in the menu of the worktree. Your choice is remembered and wins over the rules.
