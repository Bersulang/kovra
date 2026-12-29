---
title: Ports & Service Links
description: How ports are given out when several copies run at once, how to pin a port manually, and how services automatically connect to each other.
group: Guides
order: 3
---

Running multiple branches side by side usually breaks in two ways: port collisions and services failing to find each other. This page explains how Kovra handles both.

## Port allocation

- **Main directory**: Uses the project's default configured ports.
- **Worktrees**: Each service starts from its default port and steps by 10 to find a free port—for example `8001`, then `8011`, `8021`, and so on. Once assigned, the port stays the same for that worktree. Ports given to your other Kovra projects are skipped too.

Two services with the same default port in the main directory (two Vite apps on `5173`, for example) can't run at the same time. Kovra tells you when you add the project but doesn't change anything by itself. Give one of them another port in its service settings.

<div class="callout">

Kovra checks the port again right before starting a service to verify it is actually free. If another program holds the port, Kovra says which one, and you decide whether to end it or to start on another port.

</div>

## Pin a port manually

There is one place for the port: open the service, choose **Service Settings** in the ⋯ menu, and find it next to the start command. In a worktree the change applies to that worktree only.

- Must be between `1` and `65535`;
- Cannot collide with another service in the same project;
- If the port is already in use by another program or below `1024`, Kovra shows a warning but still allows saving.

Automatic allocation never overwrites or claims a port you pinned manually.

The field always shows the port the service really uses. When a program ignores the port Kovra gave it and listens on another one, Kovra finds the real port and shows that.

## Single-instance services

Some services hardcode their port and cannot accept one externally. Only one copy of them can run at a time. They are listed in the main directory and in the worktrees like any other service, and you can start either copy; when the other one is running, Kovra asks whether to stop it first.

To run several copies at once, let the program read its port from an environment variable or an argument, or write your own command in the service settings with `{{port}}` where the port goes.

## Passing ports to services

Kovra passes the assigned port using whichever mechanism the service expects:

- **Environment variables**: For example, `SERVER_PORT` for Spring Boot or `PORT` for Node services.
- **CLI arguments**: For example, `vite --port` or `flask run --port`, via `{{port}}` in the start command.

See [Supported Stacks](/en/docs/stacks/) for how each stack receives its port.

## Service-to-service links

Frontends typically need to know the backend's address, such as a dev server proxy target. Kovra scans these files to discover which environment variable points to which service:

- `.env*`
- `vite.config.*`
- `application*.yml`
- Python entry files

For example, `env.VITE_API_PROXY_TARGET || 'http://127.0.0.1:8001'` is detected as `VITE_API_PROXY_TARGET` pointing to the `api` service. When several variables hold the address of a service, such as an API URL and a WebSocket URL, each of them is detected. A value in a `.env*` file counts before a default in the code.

Kovra looks for links when you add a project, a repository or a service. It doesn't change links that are already saved. To scan the whole project again, open the main directory and choose **Find connections between services again** in the ⋯ menu at the top right.

At startup, Kovra sets that variable to the actual address of the target service **in the same worktree**, or in the main directory when the worktree has no such service. The variables it set are listed under **Filled in by Kovra** in the service settings. Anything it cannot detect is left untouched.

<div class="callout">

Kovra only injects environment variables—it **never modifies your files**, nor does it load or inject your repository's `.env` file.

</div>

## Where requests really go

When a proxy target is hard-coded in a file such as `vite.config`, Kovra can't change it, and a frontend may keep calling the backend of another copy. On Windows, Kovra looks at which local ports a running service is really connected to.

- If the worktree has its own copy of that service but the requests go elsewhere, its line says **Talks to another worktree**. When Kovra finds the hard-coded address, it names the file and line.
- If the worktree has no such service and the requests go to the main directory, that is normal and nothing is shown.

Only requests that were really made are noticed: open the page and use it for a moment. This isn't available on macOS yet.

## Merge modes: `append` and `replace`

Service links support two merge modes:

- **`append`**: When the original value is a comma-separated list of URLs, Kovra keeps the existing entries and appends the address in this worktree.
- **`replace`**: In all other cases, Kovra replaces the entire value with the address in this worktree.

When not specified, Kovra infers the mode from the variable's original value in your project files. To set it explicitly, specify `mode: append` or `mode: replace` in the project file. If the computed value matches the original value, Kovra skips injecting it.

## Environment variable precedence

When the same variable is defined in multiple places, later sources override earlier ones:

1. System environment variables;
2. The service's `profile` (`SPRING_PROFILES_ACTIVE`);
3. Service links;
4. The port variable;
5. The service's `env` settings: what you write explicitly wins;
6. `KOVRA_ENV` and `KOVRA_PORT`.

See [Project File YAML Reference](/en/docs/project-file/) for configuration syntax.
