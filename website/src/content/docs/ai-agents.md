---
title: AI 编程工具
description: 用 kovra 命令行和 MCP，让 Claude Code、Codex、Cursor 这类 AI 编程工具查看和重启 Kovra 运行的服务、读它们的日志。
group: 使用
order: 4.5
---

AI 编程工具负责写代码，Kovra 负责运行代码。改完代码以后，agent 需要知道服务有没有起来、监听哪个端口、报了什么错。

`kovra` 命令行从正在运行的 Kovra 里读出这些事实，告诉 agent。它看到的和窗口里显示的一样，不做猜测。同样的能力也以 MCP 服务器的方式提供。

## 安装

- **Windows**：安装 Kovra 时，`kovra` 会被加入当前用户的 PATH。安装后新打开一个终端，或者重启 AI 编程工具，就能直接运行 `kovra`。
- **macOS**：安装包暂时还没有附带命令行。

在 Kovra 里，设置 → AI 工具 显示命令行装在哪里、在不在 PATH 中，以及本地接口是否在运行。

`kovra` 只是一个客户端。Kovra 应用要开着，命令才有结果。

## 命令

| 命令 | 作用 |
|---|---|
| `kovra status` | 当前工作树的服务：状态、端口和地址 |
| `kovra projects`（或 `kovra ls`） | 所有项目和它们的主目录、工作树；项目文件读不出来的会附上原因 |
| `kovra start [服务] [--wait]` | 启动全部服务或一个服务。加 `--wait` 等到就绪 |
| `kovra stop [服务]` | 停止全部服务或一个服务，等到它们都停下 |
| `kovra restart [服务] [--wait]` | 重启全部服务或一个服务。加 `--wait` 等到就绪 |
| `kovra wait [服务]` | 等到服务就绪。崩溃或超时会报错 |
| `kovra logs [服务]` | 服务这次运行的日志 |
| `kovra env [服务]` | 服务的命令、目录、端口、地址和环境变量 |
| `kovra mcp` | 以 MCP 服务器运行（stdin/stdout） |

不写服务时，命令作用于这个工作树（或主目录）里的全部服务。`logs` 和 `env` 只看一个服务：里面只有一个服务时可以省略，有多个时会列出可选的服务。

服务可以写成 `repo/service`、服务名或仓库名。

`logs` 的选项：

- `--errors`：只看错误行；
- `-n, --lines <行数>`：最后多少行，1 到 5000，默认 200；
- `--all-runs`：包括之前几次运行，默认只看这次运行。

`--timeout <秒>` 设置 `wait` 和 `start`/`restart --wait` 的超时，1 到 600 秒，默认 60 秒。

所有命令都可以加：

- `--json`：输出 JSON，适合程序读取；
- `-p, --project <id 或名称>`：指定项目，不给 `-e` 时是它的主目录；
- `-e, --env <id 或名称>`：指定工作树；主目录写 `main`；
- `--cwd <目录>`：按这个目录找工作树。

完整说明见 `kovra --help` 和 `kovra help <命令>`。

## 怎样找到工作树

不给 `-p` 和 `-e` 时，`kovra` 按当前目录来找：当前目录在哪个工作树里，就是哪个；在仓库本身的目录里，就是主目录。目录嵌套时，取最深的那个。目录是经由符号链接或目录联接进入的也能找到。

隐藏的工作树不能这样操作：在里面运行 `kovra` 会报错，并指出是哪一个。先在项目设置里重新显示它，或者用 `-p`、`-e` 指定别的。

所以在一个工作树的目录里运行 `kovra status`，看到的就是这个工作树的服务。当前目录不属于任何项目时，`kovra` 会报错，并列出所有项目。

## 退出码

| 退出码 | 含义 |
|---|---|
| `0` | 成功 |
| `1` | 失败：服务崩溃、启动被拒绝，或者没有在运行 |
| `2` | 用法错误，或者找不到项目、工作树、服务 |
| `3` | Kovra 没有运行 |
| `4` | 等待超时 |

## 接入 AI 编程工具

`kovra mcp` 让 AI 编程工具以 MCP 的方式使用同样的能力。在你用的工具里运行下面的命令。

**Claude Code**

```sh
claude mcp add --scope user kovra -- kovra mcp
```

**Codex**

```sh
codex mcp add kovra -- kovra mcp
```

**Cursor**：写入 `~/.cursor/mcp.json`。

```json
{ "mcpServers": { "kovra": { "command": "kovra", "args": ["mcp"] } } }
```

接入后，工具会看到 `kovra_status`、`kovra_projects`、`kovra_start`、`kovra_stop`、`kovra_restart`、`kovra_wait`、`kovra_logs` 和 `kovra_env`。

一个调用在等待服务就绪时，工具可以同时发起别的调用，也可以取消它。

## 给 agent 的说明

把下面这段话放进仓库的 `AGENTS.md` 或 `CLAUDE.md`，agent 就知道服务由 Kovra 管理。设置 → AI 工具 里也可以复制它。

```markdown
## 开发服务（Kovra）

这个仓库的开发服务由 Kovra 运行：每个 git 工作树一套，各用各的端口。

- 不要自己启动开发服务器（`npm run dev`、`python manage.py runserver` 等）。Kovra 已经在运行它们，再启动一份会和它们抢端口。
- `kovra status`：这个工作树的服务，以及它们的状态、端口和地址。
- `kovra restart <服务> --wait`：让改动生效，并等到服务就绪。
- `kovra logs <服务> --errors`：这次运行的错误输出。
- `kovra env <服务>`：服务运行时用的命令、端口和环境变量。

加 `--json` 可以得到机器可读的输出。退出码：0 成功，1 失败或崩溃，2 用法错误或找不到，3 Kovra 没有运行，4 等待超时。
```

Kovra 不会自己改你的仓库。这段话要你自己放进去。

## 安全

- 本地接口只监听 `127.0.0.1`，别的机器连不上。
- 每次请求都要带令牌。令牌在 Kovra 每次启动时重新生成，写在数据目录的 `agent-api.json` 里（见 [数据目录](/docs/data-dir/)），Kovra 退出时删除。
- 不会结束外部进程。端口被别的程序占着时，启动会被拒绝，并列出占用的进程。
- 不会写你的仓库。命令行只能查看和启停 Kovra 管理的服务，和在窗口里操作一样。
