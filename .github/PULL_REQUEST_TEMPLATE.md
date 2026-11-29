## 改动说明 / What changed

<!-- 做了什么，为什么 / What and why. 关联的 issue：Closes # -->

## 检查清单 / Checklist

- [ ] 提交说明遵循 Conventional Commits / Commits follow Conventional Commits
- [ ] `cargo clippy --all-targets -- -D warnings` 与 `cargo test` 通过
- [ ] `npm run build`、`npm run test:logic`、`npm run check:ui` 通过
- [ ] 测试使用临时的 `KOVRA_HOME`，没有读写真实数据目录 / Tests use a temporary `KOVRA_HOME`
- [ ] 新增的界面文字走 `t("中文")`，并补了 `src/lib/i18n/en-*.ts` 里的英文 / New UI strings use `t()` with English added
- [ ] 界面有改动时附了截图 / Screenshots attached for UI changes
