---
title: 支持的技术栈
description: Kovra 预置支持的启动方式，每种的默认端口，以及端口怎样传给程序。
group: 参考
order: 1
---

添加项目时，Kovra 根据仓库里的文件识别启动方式，并组装启动命令。下表是预置的启动方式。命令里的 `{{port}}` 表示这个环境分配给服务的端口。

## Java

| 启动方式 | 默认端口 | 端口怎么传 |
|---|---|---|
| Spring Boot · Maven / Gradle | 8080 | 环境变量 `SERVER_PORT`；默认端口读 `server.port` |
| Quarkus · Maven / Gradle | 8080 | 环境变量 `QUARKUS_HTTP_PORT` |
| Micronaut | 8080 | 环境变量 `MICRONAUT_SERVER_PORT` |

Spring Boot、Quarkus、Micronaut 根据 `pom.xml` 或 `build.gradle(.kts)` 中的依赖识别。

## Python

| 启动方式 | 默认端口 | 端口怎么传 |
|---|---|---|
| Django | 8000 | 命令参数（`runserver`） |
| FastAPI | 8000 | 命令参数 |
| Flask | 5000 | 命令参数（`run --port`） |
| Streamlit | 8501 | 命令参数（`--server.port`） |
| ASGI · Uvicorn | 8000 | 命令参数（`--port`） |
| Python 脚本（`run.py` / `main.py`） | 读入口文件 | 读入口文件里的端口变量，例如 `os.environ.get("XXX_PORT", "8001")`，端口变量就是 `XXX_PORT` |

<div class="callout">

**Python 脚本**如果在入口文件里写死了端口，例如 `uvicorn.run(app, port=8000)`，这个服务会被标为**只能运行一份**，见 [端口与服务连接](/docs/ports-and-links/)。

</div>

Python 脚本的识别规则：根目录有 `run.py`；或者有 `main.py`，并且没有声明 Web 框架。

Python 项目的运行方式按文件判断：

- 有 `uv.lock`：用 `uv run`；
- 有 `poetry.lock`：用 `poetry run`；
- 有 `Pipfile`：用 `pipenv run`；
- 有 `.venv` 或 `venv`：用其中的 Python；
- 都没有：直接用 `python`（Unix 上是 `python3`）。

依赖从 `pyproject.toml`、`requirements*.txt` 或 `Pipfile` 读取。

## JavaScript / TypeScript

| 启动方式 | 默认端口 | 端口怎么传 |
|---|---|---|
| Vite | 5173 | 命令参数（`--port`）；会读 `vite.config.*` 里 `server.port` 的值和端口变量 |
| Next.js | 3000 | 命令参数（`-p`） |
| Nuxt | 3000 | 命令参数（`--port`） |
| Vue CLI | 8080 | 命令参数（`--port`） |
| Angular | 4200 | 命令参数（`--port`） |
| Astro | 4321 | 命令参数（`--port`） |
| Create React App | 3000 | 环境变量 `PORT` |
| Remix | 3000 | 环境变量 `PORT` |
| Umi | 8000 | 环境变量 `PORT` |
| NestJS | 3000 | 环境变量 `PORT` |
| Node 服务 | 3000 | 环境变量 `PORT`；入口文件里写了别的变量名就用它，例如 `process.env.API_PORT || 8001` |

Node 系的启动方式根据 `package.json` 里的依赖识别；有 dev、start 脚本的 Node 项目也会被识别为 Node 服务。

**包管理器**按 lockfile 判断：

- `pnpm-lock.yaml`：pnpm；
- `yarn.lock`：yarn；
- `bun.lockb` 或 `bun.lock`：bun；
- 都没有：npm。

`package.json` 里的脚本名，可以在服务设置里从下拉列表中选择。

## 其它语言

| 启动方式 | 默认端口 | 端口怎么传 |
|---|---|---|
| Go（`go run .`） | 8080 | 环境变量 `PORT` |
| ASP.NET Core（`dotnet run`） | 5000 | 命令参数（`--urls`） |
| Ruby on Rails（`bin/rails server`） | 3000 | 命令参数（`-p`） |
| PHP Laravel（`php artisan serve`） | 8000 | 命令参数（`--port=`） |
| Rust（actix-web / axum / rocket / warp，`cargo run`） | 8080 | 环境变量 `PORT` |

## 其它情况

**多模块 Maven / Gradle** 与 **monorepo**：根目录本身不是可运行的应用时，Kovra 会向下找可以启动的子模块或子项目，每个作为一个服务。

**自定义命令**：给未预置的技术栈用。选了它，才会出现命令输入框。命令里写 `{{port}}`，或者填写“端口环境变量”。

**识别只读取仓库文件**，从不写入。
