# 更新日志 / Changelog

格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)。完整更新日志见 / Also at <https://kovra.link/changelog/>。

## [1.1.0] - 2026-11-30

macOS 版 / Kovra for macOS.

### 新增 / Added

- macOS 版：原生毛玻璃窗口、菜单栏和红绿灯，同时支持 Apple 芯片和 Intel
  Kovra for macOS: a native glass window, the menu bar and traffic lights, for Apple silicon and Intel
- macOS 上同样有外部进程、端口、CPU / 内存和开机自启，Kovra 退出或崩溃时也不留下进程
  External processes, ports, CPU / memory and start at login on macOS too, and no processes left behind when Kovra exits or crashes

### 改进 / Improved

- zsh 终端集成：识别每条命令的开始、结束和退出码
  zsh shell integration: where each command starts and ends, and its exit code

## [1.0.0] - 2026-11-28

首个公开版本 / First public release.

### 新增 / Added

- 为每份 git 工作树开一套环境：端口自动错开，服务自动连通
  An environment for every git worktree: ports kept apart, services wired to each other
- 进程总览、集中日志、外部进程管理和接近 IDEA 的 Git 工具
  A process overview, logs in one place, external process handling and an IDEA-like Git tool

[1.1.0]: https://github.com/Bersulang/kovra/releases/tag/v1.1.0
[1.0.0]: https://github.com/Bersulang/kovra/releases/tag/v1.0.0
