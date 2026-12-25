# Kovra local API, protocol 1

The running Kovra app answers requests from the `kovra` command line (and, through it, from MCP clients) on the
loopback interface. This file is the contract between the two sides: `src-tauri/src/agentapi/` implements it,
`src-tauri/cli/` uses it. Change both together, and this file with them.

The API reports what Kovra knows, the same facts the window shows. It never guesses. It never writes into a project's
repository, and it never ends processes that Kovra did not start.

## Discovery

When the app starts, it binds a TCP listener to `127.0.0.1:0` (a free port) and writes the **discovery file**
`<home>/agent-api.json`. `<home>` is `KOVRA_HOME` when that is set, and `~/.kovra` otherwise (the same directory as
`projects/` and `settings.json`). The file looks like this:

```json
{ "api": 1, "port": 51234, "token": "<64 hex chars>", "pid": 4242, "app_version": "1.2.0" }
```

- The file is written atomically: a temporary file in the same directory, then a rename. On Unix its mode is `0600`.
- The token is 32 random bytes from the OS (`getrandom`), hex-encoded. It is new on every start.
- On exit (`RunEvent::Exit`) the app deletes the file, but only if it still holds the app's own `pid`.
- A file can be stale after a crash. The CLI treats a refused connection as *Kovra is not
  running*; it does not check the `pid`. If another program has taken the port since, its answer is not one of this
  protocol and the CLI fails with exit code 1. The token it was sent is worthless: every start makes a new one.

## Framing

There is one request per connection:

1. The client connects and writes **one line**: a JSON object followed by `\n`.
2. The server writes **one line** with the JSON response, followed by `\n`, and closes the connection.

The request line may be at most 1 MiB. The server waits at most 10 s for the line to arrive. Anything that is not one
JSON object on one line (an HTTP request from a browser, for example) gets a `bad_request` response and the connection
is closed. The server handles connections concurrently.

## Request

```json
{ "v": 1, "token": "…", "method": "status", "params": { "cwd": "C:\\work\\shop-feature-login" } }
```

- `v` must be `1`. Any other value gets `bad_request`, with a message that names the supported version.
- The token is compared in constant time. A wrong or missing token gets `unauthorized`.
- `params` may be omitted, which is the same as `{}`. Unknown params are ignored.

## Response

On success:

```json
{ "ok": true, "result": { … } }
```

On failure:

```json
{ "ok": false, "error": { "code": "not_found", "message": "…", "details": { … } } }
```

`message` is a complete sentence in the app's interface language (`tr!`). `details` is optional and always an object.

| code             | when                                                                                                                                    | CLI exit |
|------------------|-----------------------------------------------------------------------------------------------------------------------------------------|----------|
| `unauthorized`   | The token is wrong or missing.                                                                                                          | 1        |
| `bad_request`    | Malformed JSON, wrong `v`, an unknown method, or a param of the wrong type or out of range.                                            | 2        |
| `no_environment` | No `project` or `env` was given, and `cwd` is inside no environment's worktree. `details: { cwd, projects: [{id, name}], hidden: {project, id, name} \| null, unreadable: [UnreadableProject] }` | 2 |
| `not_found`      | A named project, environment or service does not exist. `details: { kind: "project"\|"environment"\|"service", name, candidates: [..] }` | 2        |
| `ambiguous`      | A name or an omitted `service` matches several. `details: { kind, name, candidates: [..] }`                                             | 2        |
| `blocked`        | A start was refused. `details: { conflicts: [Conflict], external: [{service, port, pid, name}] }`                                        | 1        |
| `crashed`        | `wait`: a target service crashed, or could not start because a service it waits for failed. `details: { services: [ServiceView], errors: { "<repo/service>": [LogLineView] } }` | 1 |
| `not_running`    | `wait`: a target service is neither running nor on its way (see `wait`). `details: { services: [ServiceView] }`                         | 1        |
| `timeout`        | `wait`: the time ran out. `details: { services: [ServiceView] }`                                                                        | 4        |
| `failed`         | The supervisor returned an error. The message is its text.                                                                              | 1        |
| `internal`       | Anything else (a bug).                                                                                                                  | 1        |

Exit code 3 belongs to the CLI alone: *Kovra is not running*. That covers a missing discovery file and a refused
connection.

## Scope

Most methods act on one **environment**. Its params:

- `project`: a project id, or its name (exact match first, then case-insensitive).
- `env`: an environment id, or its name, in that project. If `env` is given without `project`, every project is
  searched. Two matches give `ambiguous`.
- `cwd`: an absolute path. It is used only when neither `project` nor `env` is given. The environment is the one with a
  member worktree that contains `cwd`; with nested worktrees, the deepest one wins. Paths are compared after
  normalisation (`paths::norm_path`: separators, and case on Windows). Where the folders really are
  (`paths::dir_key`: junctions, symbolic links and short names resolved) counts when that finds nothing, and for a
  worktree nested in the one it finds: that one wins if `cwd` is really inside it. No match gives `no_environment`.
- The worktrees of hidden environments take part in that comparison. When the deepest one belongs to a hidden
  environment, the result is `no_environment` too, and `details.hidden` names it. It is never the environment around it.
- `project` without `env` means the project's main environment.
- A project whose file cannot be read is skipped. Naming it as `project` gives `failed`, with the reason. When `cwd`
  matches nothing, the message and `details.unreadable` say which projects were not searched.

When `service` is given, it selects one service of that environment, tried in this order:

1. `repo/service`, exactly.
2. The service name alone, if exactly one service has that name.
3. The repo name alone, if that repo has exactly one service in the environment.

The same steps are then repeated case-insensitively. No match gives `not_found`, and several matches give `ambiguous`.
Both list `repo/service` candidates.

Methods that need one service (`logs`, `env`) use the environment's only service when `service` is omitted. If the
environment has several services, the result is `ambiguous`, and the candidates list all of them.

Every scoped result carries `project: { id, name }` and `environment: { id, name, is_main, status }`. `status` is one
of `stopped`, `partial`, `running` or `crashed` (`EnvStatus`).

## ServiceView

This is the shape that every method uses for a service:

```json
{
  "name": "web/dev", "repo": "web", "service": "dev", "key": "<project>::<env>::web/dev",
  "status": "running", "ready": true,
  "port": 3010, "url": "http://localhost:3010", "pid": 1234,
  "worktree": "C:\\work\\shop-feature-login\\web", "branch": "feature/login",
  "started_at_ms": 1764460000000, "exited_at_ms": null, "exit_code": null,
  "reason": null, "blocked_by": null, "listening_elsewhere": null,
  "external": null, "error": null,
  "outbound": [
    {
      "port": 8101, "target_key": "<project>::dev::backend/api", "target": "backend/api",
      "target_env": "dev", "target_env_name": "dev", "external": null,
      "last_seen_ms": 1764460001000, "wrong_env": true, "borrowed": false,
      "hardcoded": { "file": "vite.config.ts", "line": 14, "url": "http://localhost:8101", "port": 8101 }
    }
  ]
}
```

- `status` is a `ServiceStatus`: `not_started`, `starting`, `running`, `stopped`, `crashed` or `external`.
- `ready` is `true` when `status` is `running` or `external`. Kovra moves a service from `starting` to `running` only
  once its readiness check has passed: the port is open, or the ready log pattern was printed.
- `external` is `{ pid, name }` while an outside process holds the service's port.
- `error` holds the reason when the service's repository is unusable.
- `outbound` lists where the service's requests actually go: the loopback ports that the processes of its tree hold
  established connections to, each with the process listening there. It is empty while the service is not up, and
  always empty on macOS for now. Kovra reads the connection table every 3 s while its window is visible, and every 15 s
  while it is hidden. A link stays listed for 60 s after it was last seen. Connections to the service's own listening
  ports (inbound), to its own processes and to this API are not listed. Each link has these fields:
  - `port`: the port the requests go to.
  - `target_key`, `target` (`repo/service`), `target_env` (environment id) and `target_env_name`: the Kovra service
    listening there. They are `null` when an outside process listens there.
  - `external` is `{ pid, name }` of that outside process, and `null` for a Kovra service.
  - `last_seen_ms`: when the connection was last seen.
  - `wrong_env` is `true` when the target is another environment's instance of a service that the source's environment
    runs itself. The usual cause is a proxy target written as a literal.
  - `borrowed` is `true` when the source's environment has no such service and uses the main environment's instance.
    That is normal.
  - `hardcoded` is `{ file, line, url, port }` when a `vite.config.*` of the service has a literal proxy target
    (`target: 'http://localhost:8101'` inside `proxy`, with no environment variable around it) on this port. `file` is
    relative to the service's worktree. It is `null` otherwise.
- A field without a value is `null`. The fields are never omitted.

`LogLineView` is `{ "seq": 12, "ts_ms": 1764460000123, "text": "…", "level": "error" | "warn" | null }`. `text` has
the ANSI sequences stripped.

## Methods

### `ping`

There are no params. The result is `{ api: 1, app_version, pid, lang: "zh" | "en" }`. `lang` is the app's resolved
interface language.

### `projects`

There are no params. The result:

```json
{ "projects": [ { "id", "name", "environments": [ { "id", "name", "is_main", "status", "worktrees": [ { "repo", "path", "branch" } ] } ] } ],
  "unreadable": [ { "id", "name", "path", "error" } ] }
```

`unreadable` lists the projects that cannot be used right now, usually because their file has a syntax error. They do
not affect the others. `name` is the project's name when the file still gives it away, and its id otherwise. `path` is
the project file, and `error` is a sentence in the interface language.

### `status`

Takes the scope params. The result is `{ project, environment, services: [ServiceView] }`. The services are in the
order the window lists them.

### `start`

Takes the scope params and an optional `service`. It starts the whole environment (`Supervisor::start_env` with
`force = false` and no external choice) or one service (`Supervisor::start_service`). The call returns as soon as the
start is queued, without waiting for readiness: use `wait` for that.

- On success the result is `{ project, environment, services: [ServiceView] }`, with the state right after the call.
- The start may be refused: a directory conflict with another environment, or a port held by an outside process. The
  error is then `blocked`, its details list the facts, and nothing has been started. The API never ends outside
  processes and never forces a start.

### `stop`

Takes the scope params and an optional `service`. It stops the environment or the service, and returns once they are
inactive (`Supervisor::stop_env` / `stop_service`). The result has the same shape as `start`.

### `restart`

Takes the scope params and an optional `service`. It is a `stop` followed by a `start`, with the same result and the
same errors as `start`.

### `wait`

Takes the scope params, an optional `service`, and `timeout_ms`: default 60000, range 1000 to 600000, `bad_request`
outside that. The targets are the given service, or every service of the environment. The server checks the targets
every 250 ms:

- If every target is `ready`, the result is `{ project, environment, services }`.
- If a target is `crashed`, or has `blocked_by` set, the error is `crashed`. Its details carry the current run's error
  lines of each such service: the same selection as `logs` with `errors: true`, at most 50 lines each.
- A target that is `not_started` or `stopped`, has no pending start, and stays that way for 2 consecutive seconds gets
  `not_running`. The grace period covers the moment between a `start` and its job taking the service.
- If the time runs out, the error is `timeout`, with the current `services`.

### `logs`

Takes the scope params, plus:

- `service`: optional, see *Scope*.
- `lines`: default 200, range 1 to 5000.
- `errors`: default `false`.
- `all_runs`: default `false`.

It classifies every line in the service's in-memory buffer, in order (`agentapi::logclass`, a port of
`src/lib/logmodel.ts` `classify`). A continuation line inherits the level of the line before it. Then it filters:

1. Unless `all_runs` is set, it keeps only the lines of the current run, the lines since the service last started. If
   the service has never run in this session, it keeps everything.
2. With `errors`, it keeps only the lines whose level is `error`.
3. It keeps the last `lines` of what remains.

The result:

```json
{ project, environment, service: ServiceView, lines: [LogLineView], error_count, truncated, log_file }
```

- `error_count` counts the `error` lines after step 1.
- `truncated` is `true` when step 3 dropped lines.
- `log_file` is the path of the full log file on disk, or `null`.

### `env`

Takes the scope params and an optional `service`. It returns what Kovra runs the service with, from
`Supervisor::get_effective_config`:

```json
{ project, environment, service: ServiceView, command, cwd, port, url, vars: [ { name, value, source, from } ], links: [EffectiveLink] }
```

- `source` is `service`, `link`, `kovra` or `generic`.
- `links` are the serialised `EffectiveLink`s, as they are.
- `command` is the runtime's `custom_command` when it is set, and otherwise the command Kovra assembles.
