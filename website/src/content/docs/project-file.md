---
title: 项目文件 YAML 参考
description: 项目定义文件的结构和每个字段的含义，以及仓库里可选的 .kovra.yaml。
group: 参考
order: 2
---

每个项目对应数据目录里的一个文件：`projects/<id>.yaml`（数据目录见 [数据目录](/docs/data-dir/)）。大多数内容在界面里维护，也可以手工编辑。下面是一个完整的例子：

```yaml
id: shop
name: Shop
repos:
  - name: web
    path: C:/code/web                   # 仓库的主目录
    services:
      web:
        launcher: vite                  # 启动方式；custom 时才有 cmd
        port: 3000                      # 默认端口（主目录用它）
        port_env: VITE_DEV_PORT         # 程序读取端口的环境变量
        script: dev:local               # 可选：运行 package.json 的哪个脚本
        links:                          # 服务之间的连接：这个变量指向哪个服务
          - { env: VITE_API_PROXY_TARGET, service: api/api, auto: true }
  - name: auth
    path: C:/code/auth
    services:
      api: { launcher: custom, cmd: "python run.py", port: 8000 }   # 没有 port_env：端口写死，同时只能跑一份
envs:                                   # 工作树：每一个用哪些目录
  - id: 682-login
    name: 登录改版
    hidden: false
    auto: true                          # 自动归组得到的；手动调整后变为 false
    members: { web: C:/code/web_682, api: null, auth: null }   # null = 不在这个工作树里
ports:                                  # 工作树里的服务的端口，按目录记住
  c:/code/web_682: { web/web: 3010 }
settings:
  dir_pattern: "{repo}_{env}"           # 新建工作树时目录的命名规则
  branch_pattern: "feature/{env}"       # 新建工作树时分支的命名规则
  copy_files: [".env", ".env.*", "application-local.*", "config.local.*", "local.settings.json"]
  auto_prepare: true
```

## 主要字段

| 字段 | 说明 |
|---|---|
| `repos` | 项目的仓库列表。每个仓库有 `name`、`path`（主目录）和 `services`。 |
| `services` | 仓库里的服务，名字作键。 |
| `launcher` | 启动方式，见 [支持的技术栈](/docs/stacks/)。选 `custom` 时使用 `cmd`。 |
| `cmd` | 自定义启动命令。命令里的 `{{port}}` 会替换成主目录或工作树各自的端口。 |
| `port` | 默认端口，主目录使用它。 |
| `port_env` | 程序读取端口的环境变量。有它的服务可以多份运行；没有它且端口写死的，同时只能跑一份。 |
| `script` | 运行 `package.json` 里的哪个脚本。 |
| `links` | 服务之间的连接，见下文。 |
| `envs` | 每个工作树用哪些目录。`members` 中为 `null` 的仓库不在这个工作树里。 |
| `envs[].leftovers` | 删除工作树时没能删掉的目录，由 Kovra 维护，删干净后自动消失。 |
| `ports` | 工作树里服务的端口，按目录记住。 |
| `settings` | 新建工作树的命名规则、要复制的本地配置文件、是否自动准备。 |

服务还可以设置：

- `profile`：Spring 的 profile；
- `env`：额外的环境变量；
- `wait_for`：启动前等待另一个服务，默认不等待；
- `change_port: false`：强制同时只跑一份；
- `ready_log`：就绪时日志中要匹配的内容，只能写在这个文件里。

## 连接 links

每一条连接是 `{ env, service, host?, auto?, mode? }`：

- `env`：要设置的环境变量名；
- `service`：指向的服务，格式为 `仓库/服务`；
- `host`：可选；
- `auto`：是否由 Kovra 自动识别得到；
- `mode`：`append` 或 `replace`。不写时按项目里该变量的原值判断，详见 [端口与服务连接](/docs/ports-and-links/)。

## 仓库里的 `.kovra.yaml`

仓库根目录下可以放一个可选的 `.kovra.yaml`，里面写 `services: { <服务名>: <服务定义> }`，格式与上面相同。团队成员拉下代码后，可以直接使用，它的优先级高于自动识别。

Kovra 不会写入你的仓库。
