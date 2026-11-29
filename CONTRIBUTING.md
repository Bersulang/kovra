# 参与贡献 Kovra

**English summary**: fork the repo, create a branch, open a pull request. Set up Node.js (LTS), Rust (stable) and WebView2, run `npm install` and `npm run dev:app` (it keeps its data in `~/.kovra-dev`, so it never touches an installed Kovra's `~/.kovra`). Before a PR, run the checks listed under "提交 PR 前的检查" below; tests must use a temporary `KOVRA_HOME`. UI strings are written as `t("中文")` with the English in `src/lib/i18n/en-*.ts` (see `src/lib/i18n/README.md`). Use Conventional Commits. When reporting a bug, attach the output of Settings → About → Copy Diagnostics (设置 → 关于 → 复制诊断信息).

感谢你愿意帮忙。小修复可以直接提 PR；较大的改动或新功能，建议先开一个 issue 聊一下方向。

## 开发环境

- Node.js（LTS）和 npm
- Rust（stable，通过 [rustup](https://rustup.rs) 安装）和 git
- Windows：Visual Studio C++ Build Tools 与 WebView2，见 [Tauri 前置依赖](https://tauri.app/start/prerequisites/)

```bash
npm install
npm run dev:app        # 开发模式：前端热更新，Rust 改动自动重编译重启
```

`npm run dev:app` 的数据放在 `~/.kovra-dev`，不会碰安装版 Kovra 的 `~/.kovra`，可以和安装版同时运行。

## 项目结构

| 目录 | 内容 |
|---|---|
| `src/` | 前端：React 19 + TypeScript + Tailwind v4；界面文字的翻译在 `src/lib/i18n/` |
| `src-tauri/` | 后端：Rust（Tauri 2）：进程管理、端口分配、技术栈识别（`src/launchers.rs`）、Git 等 |
| `scripts/` | 逻辑测试、界面检查、端到端、截图等脚本 |
| `website/` | 官网与用户文档（kovra.link） |
| `docs/screenshots/` | README 用到的截图 |

## 提交 PR 前的检查

```bash
cd src-tauri && cargo clippy --all-targets -- -D warnings && cargo test && cd ..
npm run build
npm run test:logic
npm run check:ui
npm run e2e          # 端到端：会启动真实应用，改动涉及运行时行为时再跑
```

- 测试只用系统临时目录，并通过 `KOVRA_HOME` 指向临时目录，不要让测试读写真实的数据目录。
- 界面有改动时，用 `npm run screenshot` 更新 `docs/screenshots/`。

## 界面文字（i18n）

界面文字都走 `t("中文")`，中文原文就是 key；对应的英文写在 `src/lib/i18n/en-*.ts`。漏写英文会是类型错误，`npx tsc --noEmit -p .` 能列出来。占位符、带数字的复数、同字多义的写法见 [src/lib/i18n/README.md](src/lib/i18n/README.md)。

## 分支与提交

1. Fork 本仓库，从最新的 `main` 拉一个分支，比如 `feat/…`、`fix/…`、`docs/…`。
2. 一个提交只做一件事，提交说明使用 [Conventional Commits](https://www.conventionalcommits.org/)：`feat: …`、`fix: …`、`docs: …`、`refactor: …`、`test: …`、`chore: …`。标题说清做了什么，正文写为什么和影响面。
3. 推到你的 fork，向 `main` 提 PR，按模板勾选检查项。

## 报告 Bug

请在 [Issues](https://github.com/Bersulang/kovra/issues) 里使用 Bug 模板，并附上：

- **设置 → 关于 → 复制诊断信息** 的内容；
- 复现步骤、期望的结果和实际的结果。

安全相关的问题请不要公开提 issue，见 [SECURITY.md](SECURITY.md)。

## 发布

仅维护者。更新包的签名私钥只在仓库 Secrets（`TAURI_SIGNING_PRIVATE_KEY`、`TAURI_SIGNING_PRIVATE_KEY_PASSWORD`）和维护者的密码管理器里，不在仓库里。

1. 在 `package.json`、`src-tauri/tauri.conf.json`、`src-tauri/Cargo.toml` 里改版本号，并在 `src/lib/changelog.ts`（及英文 `src/lib/i18n/en-changelog.ts`）加上这一版的条目，提交。
2. 推送标签：`git tag vX.Y.Z && git push origin vX.Y.Z`。
3. `.github/workflows/release.yml` 会构建、签名，并创建带安装包和 `latest.json` 的草稿 Release；检查后点发布，应用内的更新检查才会看到它。
4. 没有 CI 时可用 `npm run release` 在本机做同样的事（需要 `TAURI_SIGNING_PRIVATE_KEY` 环境变量），产物在 `release/`。

## 许可证

向本项目提交的代码按 [MIT](LICENSE) 许可。
