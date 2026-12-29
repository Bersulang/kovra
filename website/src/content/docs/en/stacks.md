---
title: Supported Stacks
description: Built-in launchers Kovra detects automatically, their default ports, and how ports are passed to each process.
group: Reference
order: 1
---

When you add a project, Kovra inspects the files in each repository to detect the launcher and assemble the start command. The tables below list all built-in launchers. `{{port}}` stands for the port given to the service; the main directory and every worktree have their own.

## Java

| Launcher | Default Port | How Port Is Passed |
|---|---|---|
| Spring Boot · Maven / Gradle | 8080 | Env var `SERVER_PORT`; default port read from `server.port` |
| Quarkus · Maven / Gradle | 8080 | Env var `QUARKUS_HTTP_PORT` |
| Micronaut | 8080 | Env var `MICRONAUT_SERVER_PORT` |

Spring Boot, Quarkus, and Micronaut are detected from dependencies in `pom.xml` or `build.gradle(.kts)`.

## Python

| Launcher | Default Port | How Port Is Passed |
|---|---|---|
| Django | 8000 | CLI argument (`runserver`) |
| FastAPI | 8000 | CLI argument |
| Flask | 5000 | CLI argument (`run --port`) |
| Streamlit | 8501 | CLI argument (`--server.port`) |
| ASGI · Uvicorn | 8000 | CLI argument (`--port`) |
| Python script (`run.py` / `main.py`) | Read from entry file | Reads the port env var from the entry file, e.g. `os.environ.get("XXX_PORT", "8001")` uses `XXX_PORT` |

<div class="callout">

If a **Python script** hardcodes its port in the entry file—such as `uvicorn.run(app, port=8000)`—the service is marked as **single-instance only**. See [Ports & Service Links](/en/docs/ports-and-links/).

</div>

A repository is detected as a Python script if the root contains `run.py`, or contains `main.py` without a declared web framework.

Python runtime selection is determined by project files:

- `uv.lock` present: `uv run`
- `poetry.lock` present: `poetry run`
- `Pipfile` present: `pipenv run`
- `.venv` or `venv` present: Python inside the virtual environment
- None of the above: `python` (`python3` on Unix)

Dependencies are read from `pyproject.toml`, `requirements*.txt`, or `Pipfile`.

## JavaScript / TypeScript

| Launcher | Default Port | How Port Is Passed |
|---|---|---|
| Vite | 5173 | CLI argument (`--port`); also reads the value and port env var of `server.port` in `vite.config.*` |
| Next.js | 3000 | CLI argument (`-p`) |
| Nuxt | 3000 | CLI argument (`--port`) |
| Vue CLI | 8080 | CLI argument (`--port`) |
| Angular | 4200 | CLI argument (`--port`) |
| Astro | 4321 | CLI argument (`--port`) |
| Create React App | 3000 | Env var `PORT` |
| Remix | 3000 | Env var `PORT` |
| Umi | 8000 | Env var `PORT` |
| NestJS | 3000 | Env var `PORT` |
| Node service | 3000 | Env var `PORT`; uses custom env var if found in entry file, e.g. `process.env.API_PORT \|\| 8001` |

Node-based launchers are detected from `package.json` dependencies. Node projects with a `dev` or `start` script are also detected as a Node service.

**Package manager** is detected by lockfile:

- `pnpm-lock.yaml`: pnpm
- `yarn.lock`: yarn
- `bun.lockb` or `bun.lock`: bun
- None of the above: npm

You can choose which `package.json` script to run from the dropdown in service settings.

## Other Languages

| Launcher | Default Port | How Port Is Passed |
|---|---|---|
| Go (`go run .`) | 8080 | Env var `PORT` |
| ASP.NET Core (`dotnet run`) | 5000 | CLI argument (`--urls`) |
| Ruby on Rails (`bin/rails server`) | 3000 | CLI argument (`-p`) |
| PHP Laravel (`php artisan serve`) | 8000 | CLI argument (`--port=`) |
| Rust (actix-web / axum / rocket / warp, `cargo run`) | 8080 | Env var `PORT` |

## Other Cases

**Multi-module Maven / Gradle & monorepos**: When the repository root is not a runnable app itself, Kovra scans subdirectories for runnable submodules or subprojects and registers each as a service.

**Custom command**: Use this for stacks without a built-in launcher. Selecting it reveals the command input field. Use `{{port}}` in the command where the port goes.

**Detection is strictly read-only**—Kovra never writes to your repositories during scanning.
