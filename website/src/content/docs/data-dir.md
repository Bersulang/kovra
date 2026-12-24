---
title: 数据目录
description: Kovra 把设置、项目和日志保存在哪里，怎样用 KOVRA_HOME 改变位置。
group: 参考
order: 3
---

Kovra 的数据保存在一个数据目录里。位置由环境变量 `KOVRA_HOME` 指定；没有设置时，是用户目录下的 `~/.kovra`。

```
~/.kovra/
  settings.json                 # 应用设置
  projects/<id>.yaml            # 项目定义，界面维护，也可以手工编辑
  logs/<项目>/<环境>/<仓库>__<服务>.log   # 每个服务的日志
```

## 各部分

- **`settings.json`**：应用设置，包括主题、语言、关闭窗口时的行为、终端字体大小、默认 shell。
- **`settings.damaged.json`**：只在 `settings.json` 损坏过时才有，是它原来的内容。
- **`projects/`**：每个项目一个 YAML 文件，格式见 [项目文件 YAML 参考](/docs/project-file/)。
- **`logs/`**：每个服务的日志。每次启动写一个新文件，并保留最近 3 次的归档，详见 [日志与终端](/docs/logs-and-terminal/)。

## 改变位置

设置环境变量 `KOVRA_HOME` 指向另一个目录，Kovra 就会使用那里的数据。它适合在不同的环境里做隔离，比如做测试。

Kovra 对你的仓库只读识别；它只在新建环境时创建工作树，并复制你勾选的本地配置文件。
