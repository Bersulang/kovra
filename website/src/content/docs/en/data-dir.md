---
title: Data Directory
description: Where Kovra stores settings, project definitions, and logs, and how to relocate it with KOVRA_HOME.
group: Reference
order: 3
---

Kovra stores all its data in a single data directory. Its location is controlled by the `KOVRA_HOME` environment variable and defaults to `~/.kovra`.

```
~/.kovra/
  settings.json                             # Application settings
  projects/<id>.yaml                        # Project definitions (managed via UI or edited manually)
  logs/<project>/<env>/<repo>__<service>.log  # Per-service log files
```

## Contents

- **`settings.json`**: Application settings including theme, language, window close behavior, terminal font size, and default shell.
- **`settings.damaged.json`**: Only there if `settings.json` was damaged; holds its old contents.
- **`projects/`**: One YAML file per project. See [Project YAML Reference](/en/docs/project-file/).
- **`logs/`**: Per-service logs. Each start writes a new log file and keeps the 3 most recent archives. See [Logs & Terminal](/en/docs/logs-and-terminal/).

## Changing the Location

Set the `KOVRA_HOME` environment variable to another directory to make Kovra store its data there. This is useful for keeping isolated setups, such as for testing.

Kovra inspects your repositories in read-only mode; it only writes to disk when creating a worktree for a new environment and copying the local config files you selected.
