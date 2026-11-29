# Interface language

Kovra's interface is in Chinese and English (设置 → 通用 → 语言: 中文 / English; the first start follows the system language). Chinese is the source
language: **the Chinese text is the key**, and the files here hold its English.

## Frontend

```ts
import { t, tr } from "../lib/i18n";

t("推送")                                   // "推送" / "Push"
t("已复制 {hash}", { hash })                // placeholders are {name}
tr("将 {b} 删除", { b: <b>{name}</b> })     // text that holds elements
```

- `t(key, vars?)` returns a string; `tr(key, vars)` returns something to render (elements stay elements).
- The key type is the set of keys of `en.ts`: a Chinese text without an English entry is a **type error**, so
  `npx tsc --noEmit -p .` lists every text that still needs translating.
- `{name}` placeholders must be the same on both sides (`scripts/logic.i18n.test.mjs` checks it). A name that is not in
  `vars` stays as written, so help texts can show `{{port}}` literally.
- When the English depends on a number or needs another word order, the entry is a function of the placeholders:
  `"{n} 个文件": (v) => plural(v.n, "file")`.
- One Chinese word with two English senses gets a context suffix: `t("删除§状态")` shows 删除 in Chinese and “Deleted”
  in English, while `t("删除")` is “Delete”.
- Module-level tables are built once, before the language is known: write them with `labels({ ... })` (each property
  reads its text when used), or as functions.
- Small helpers in `i18n.ts`: `sep()` / `list()` for `、` vs `, `, `paren()` for `（…）`, `colon()`, `sentences()`,
  `locale()` for dates.
- The language is set by `useLanguage()` in `App.tsx` while the root renders; a `useMemo` that builds text adds `lang()`
  to its dependencies.

### Where a new text goes

Add the entry to the file of its area: `en-app.ts` (frame, projects, environments, external processes), `en-proc.ts`
(logs, menus, process table), `en-ui.ts` (service pages, settings, sidebar), `en-git1/2/3.ts` (Git page), `en-lib.ts`
(texts put together in `src/lib`), `en-changelog.ts` (the changelog and a few shared words). The changelog
(`src/lib/changelog.ts`) stores keys and is shown through `t()`.

English style: short, plain developer English. Git words follow the English JetBrains IDEs: Checkout, Cherry-pick,
Rollback, Shelve, Stash, Update Project, Push, Fetch.

### The demo

The browser demo (`npm run dev`, `src/lib/mock*.ts`) is Chinese unless the page asks for `?lang=en` (or `?lang=system`).
Its data is written `ZE("中文", "English")` (`src/lib/mockl.ts`).

## Backend

Texts the backend hands to the interface (errors, port checks, notifications, the tray menu) sit side by side where they
are made:

```rust
tr!("这个终端已经关闭", "This terminal is closed")              // &'static str
trf!("分支 {name} 不存在", "Branch {name} does not exist")      // String, like format!
```

The language follows the `language` setting (`src-tauri/src/i18n.rs`: applied at start and on every save; `system`
reads the OS language). Tests never apply one, so they read Chinese.
