---
title: Ports & Service Links
description: How ports are allocated across parallel environments, how to pin a port manually, and how services automatically connect to each other.
group: Guides
order: 3
---

Running multiple branches side by side usually breaks in two ways: port collisions and services failing to find each other. This page explains how Kovra handles both.

## Port allocation

- **Main environment**: Uses the project's default configured ports.
- **Other environments**: Each service starts from its default port and steps by 10 to find a free port—for example `8001`, then `8011`, `8021`, and so on. Once assigned, the port stays fixed for that environment. Ports given to your other Kovra projects are skipped too.

Two services with the same default port in the main environment (two Vite apps on `5173`, for example) can't run at the same time. Kovra marks this next to the port but doesn't change anything by itself. Give one of them another port.

<div class="callout">

Kovra checks the port again right before starting a service to verify it is actually free. If another program is holding the port, Kovra shows a clear warning.

</div>

## Pin a port manually

To assign a specific port to a service in an environment, click its port in the service page header or the Overview list and enter a number in the popover:

- Must be between `1` and `65535`;
- Cannot collide with another environment or service in the same project;
- If the port is already in use by another program or below `1024`, Kovra shows a warning but still allows saving.

Automatic allocation never overwrites or claims a port you pinned manually.

## Single-instance services

Some services hardcode their port and cannot accept one externally. Kovra marks these as **single-instance**: all other environments borrow the main environment's instance rather than starting a separate one.

If Kovra detected the wrong default port for a service, you can change it in service settings.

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

Kovra looks for links when you add a project, a repository or a service. It doesn't change links that are already saved. To scan the whole project again, use **Rescan** in the project settings.

At startup, Kovra sets that variable to the actual address of the target service **in the same environment**. Anything it cannot detect is left untouched.

<div class="callout">

Kovra only injects environment variables—it **never modifies your files**, nor does it load or inject your repository's `.env` file.

</div>

## Where requests really go

When a proxy target is hard-coded in a file such as `vite.config`, Kovra can't change it, and a frontend may keep calling another environment's backend. On Windows, Kovra looks at which local ports a running service is really connected to and shows them on the service's row in the overview, for example `→ backend/api · Main`.

- If the environment runs its own copy of that service but the requests go to another environment, you get a warning. When Kovra finds the hard-coded address, it names the file and line.
- If the environment has no such service and uses the one in the main environment, that is normal and there is no warning.
- The environment variables button on the service page opens the full list of **Actual Requests**.

Only requests that were really made show up: open the page and use it for a moment. This isn't available on macOS yet.

## Merge modes: `append` and `replace`

Service links support two merge modes:

- **`append`**: When the original value is a comma-separated list of URLs, Kovra keeps the existing entries and appends the current environment's address.
- **`replace`**: In all other cases, Kovra replaces the entire value with the current environment's address.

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
