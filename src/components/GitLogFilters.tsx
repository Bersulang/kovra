import { Calendar, Check, ChevronDown, FolderTree, GitBranch, Tag, User, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { api } from "../lib/api";
import { authorSummary, branchSummary, customRangeError, dateSummary, pathSummary, toggleIn, type DatePreset, type LogFilterState } from "../lib/gitlog";
import type { GitAuthors, GitRef } from "../lib/types";
import { anchorOf, Popup } from "./popup";
import { lang, t } from "../lib/i18n";

type Kind = "branch" | "author" | "date" | "path";

interface Props {
  filter: LogFilterState;
  onChange: (f: LogFilterState) => void;
  refs: GitRef[];
  projectId: string;
  path: string;
  authors: GitAuthors | null;
  loadAuthors: () => void;
}

/** One pill of the toolbar: the summary of what is set, and the popover that sets it. */
function Pill({ kind, label, active, icon, open, onToggle, btnRef }: { kind: Kind; label: string; active: boolean; icon: ReactNode; open: boolean; onToggle: () => void; btnRef: React.RefObject<HTMLButtonElement | null> }) {
  return (
    <button
      ref={btnRef}
      type="button"
      data-testid={`gg-filter-${kind}`}
      data-active={active || undefined}
      aria-haspopup="dialog"
      aria-expanded={open}
      aria-label={t("{p0}过滤：{label}", { p0: { branch: t("分支§种类"), author: t("作者"), date: t("日期"), path: t("路径") }[kind], label })}
      onClick={onToggle}
      className={`inline-flex h-7 max-w-[132px] shrink-0 items-center gap-1 rounded-lg border px-2 text-[12px] transition-colors max-[1000px]:px-1.5 ${active ? "border-pine bg-[var(--ok-bg)] text-fg" : "border-line bg-panel text-muted hover:bg-hover hover:text-fg"} ${open ? "!border-pine" : ""}`}
    >
      <span className="shrink-0 [&>svg]:block" aria-hidden>
        {icon}
      </span>
      <span className="min-w-0 truncate" data-testid={`gg-filter-${kind}-label`}>
        {label}
      </span>
      <ChevronDown size={12} className="shrink-0 opacity-60" aria-hidden />
    </button>
  );
}

const optionCls = (active: boolean) => `flex h-7 w-full cursor-default items-center gap-2 rounded-md px-2 text-left text-[13px] ${active ? "bg-hover" : ""}`;

/** A search box over a list of options (checkboxes): arrows move, Space / Enter toggle, the focus stays in the box. */
function MultiList({ items, query, setQuery, placeholder, label, empty, testid }: { items: { key: string; node: ReactNode; on: boolean; toggle: () => void; text: string }[]; query: string; setQuery: (q: string) => void; placeholder: string; label: string; empty: string; testid: string }) {
  const [active, setActive] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  const q = query.trim().toLowerCase();
  const shown = useMemo(() => items.filter((i) => !q || i.text.toLowerCase().includes(q)), [items, q]);
  useEffect(() => setActive(0), [q]);
  useEffect(() => {
    list.current?.querySelector('[data-active="true"]')?.scrollIntoView({ block: "nearest" });
  }, [active, shown.length]);
  const onKey = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing) return;
    const n = shown.length;
    if (e.key === "ArrowDown" && n) (e.preventDefault(), setActive((a) => (a + 1) % n));
    else if (e.key === "ArrowUp" && n) (e.preventDefault(), setActive((a) => (a + n - 1) % n));
    else if (e.key === "PageDown" && n) (e.preventDefault(), setActive((a) => Math.min(n - 1, a + 6)));
    else if (e.key === "PageUp" && n) (e.preventDefault(), setActive((a) => Math.max(0, a - 6)));
    else if ((e.key === "Enter" || (e.key === " " && !query)) && shown[active]) (e.preventDefault(), shown[active].toggle());
  };
  return (
    <>
      <div className="border-b border-line p-2">
        <input
          autoFocus
          aria-label={label}
          data-testid={`${testid}-search`}
          role="combobox"
          aria-expanded="true"
          aria-controls={`${testid}-list`}
          aria-activedescendant={shown[active] ? `${testid}-o-${shown[active].key}` : undefined}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={onKey}
          placeholder={placeholder}
          className="h-7 w-full rounded-lg border border-line bg-panel px-2 text-[13px] outline-none placeholder:text-faint focus:border-pine"
        />
      </div>
      <div ref={list} id={`${testid}-list`} role="listbox" aria-multiselectable="true" aria-label={label} data-testid={`${testid}-list`} className="max-h-[260px] overflow-y-auto p-1">
        {shown.length === 0 && <div className="px-2 py-3 text-center text-[12px] text-muted">{empty}</div>}
        {shown.map((it, i) => (
          <div key={it.key} id={`${testid}-o-${it.key}`} role="option" aria-selected={it.on} data-active={i === active || undefined} data-testid={`${testid}-option`} data-key={it.key} onMouseMove={() => setActive(i)} onMouseDown={(e) => e.preventDefault()} onClick={it.toggle} className={optionCls(i === active)}>
            <span className={`flex h-[15px] w-[15px] shrink-0 items-center justify-center rounded border ${it.on ? "border-pine bg-pine text-[var(--on-accent)]" : "border-[var(--idle-bd)]"}`}>{it.on && <Check size={11} strokeWidth={3} />}</span>
            {it.node}
          </div>
        ))}
      </div>
    </>
  );
}

function BranchPop({ filter, onChange, refs }: Pick<Props, "filter" | "onChange" | "refs">) {
  const [query, setQuery] = useState("");
  const set = (b: string) => onChange({ ...filter, branches: toggleIn(filter.branches, b) });
  const row = (key: string, name: string, icon: ReactNode, hint?: string) => ({
    key,
    text: name,
    on: filter.branches.includes(key),
    toggle: () => set(key),
    node: (
      <>
        <span className="shrink-0 text-muted [&>svg]:block" aria-hidden>
          {icon}
        </span>
        <span className="min-w-0 flex-1 truncate font-mono text-[12px]" title={name}>
          {name}
        </span>
        {hint && <span className="shrink-0 text-[11px] text-faint">{hint}</span>}
      </>
    ),
  });
  const items = useMemo(() => {
    const by = (kind: GitRef["kind"]) => refs.filter((r) => r.kind === kind).map((r) => r.name).sort((a, b) => a.localeCompare(b));
    return [
      row("HEAD", t("HEAD（当前分支）"), <GitBranch size={13} />, t("预设")),
      ...by("local").map((n) => row(n, n, <GitBranch size={13} />)),
      ...by("remote").map((n) => row(n, n, <GitBranch size={13} className="opacity-60" />, t("远程"))),
      ...by("tag").map((n) => row(n, n, <Tag size={13} />, t("标签"))),
    ];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refs, filter.branches, lang()]);
  return <MultiList items={items} query={query} setQuery={setQuery} placeholder={t("搜索分支、标签")} label={t("分支和标签")} empty={t("没有匹配的分支或标签")} testid="gg-fb" />;
}

function AuthorPop({ filter, onChange, authors, loadAuthors }: Pick<Props, "filter" | "onChange" | "authors" | "loadAuthors">) {
  const [query, setQuery] = useState("");
  useEffect(loadAuthors, [loadAuthors]);
  const set = (e: string) => onChange({ ...filter, authors: toggleIn(filter.authors, e) });
  const has = (e: string) => filter.authors.some((a) => a.toLowerCase() === e.toLowerCase());
  const items = useMemo(() => {
    if (!authors) return [];
    const isMe = (e: string) => !!authors.me && e.toLowerCase() === authors.me.toLowerCase();
    const row = (a: { name: string; email: string; count: number }) => ({
      key: a.email,
      text: `${isMe(a.email) ? t("我 ") : ""}${a.name} ${a.email}`,
      on: has(a.email),
      toggle: () => set(a.email),
      node: (
        <>
          {isMe(a.email) && <span className="shrink-0 rounded bg-[var(--idle-bg)] px-1 text-[11px] text-muted">{t("我")}</span>}
          <span className="min-w-0 flex-1 truncate" title={`${a.name} <${a.email}>`}>
            {a.name} <span className="text-faint">{a.email}</span>
          </span>
          {a.count > 0 && <span className="shrink-0 text-[11px] tabular-nums text-faint">{a.count}</span>}
        </>
      ),
    });
    const rows = authors.authors.map(row);
    const mine = rows.findIndex((r) => isMe(r.key));
    // "我" first (also when the address has no commit in the loaded history)
    if (mine > 0) rows.unshift(...rows.splice(mine, 1));
    if (mine < 0 && authors.me) rows.unshift(row({ name: t("我"), email: authors.me, count: 0 }));
    return rows;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authors, filter.authors, lang()]);
  if (!authors) return <div className="px-3 py-4 text-center text-[12px] text-muted" aria-busy="true">{t("正在读取作者…")}</div>;
  return <MultiList items={items} query={query} setQuery={setQuery} placeholder={t("搜索作者或邮箱")} label={t("作者")} empty={t("没有匹配的作者")} testid="gg-fa" />;
}

const PRESETS: { id: DatePreset; label: string }[] = [
  { id: "none", get label() { return t("不限"); } },
  { id: "1d", get label() { return t("最近 1 天"); } },
  { id: "7d", get label() { return t("最近 7 天"); } },
  { id: "30d", get label() { return t("最近 30 天"); } },
  { id: "custom", get label() { return t("自定义范围…"); } },
];

function DatePop({ filter, onChange }: Pick<Props, "filter" | "onChange">) {
  const group = useRef<HTMLDivElement>(null);
  const err = filter.preset === "custom" ? customRangeError(filter.from, filter.to) : null;
  const onKey = (e: React.KeyboardEvent) => {
    if (e.target instanceof HTMLInputElement) return;
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const i = PRESETS.findIndex((p) => p.id === filter.preset);
    const next = PRESETS[(i + (e.key === "ArrowDown" ? 1 : PRESETS.length - 1)) % PRESETS.length].id;
    onChange({ ...filter, preset: next });
    setTimeout(() => group.current?.querySelector<HTMLElement>('[aria-checked="true"]')?.focus());
  };
  return (
    <div className="p-1" ref={group} onKeyDown={onKey}>
      <div role="radiogroup" aria-label={t("日期范围")}>
        {PRESETS.map((p) => (
          <button key={p.id} type="button" role="radio" aria-checked={filter.preset === p.id} tabIndex={filter.preset === p.id ? 0 : -1} autoFocus={filter.preset === p.id} data-testid={`gg-fd-${p.id}`} onClick={() => onChange({ ...filter, preset: p.id })} className={`${optionCls(false)} hover:bg-hover`}>
            <span className={`flex h-[15px] w-[15px] shrink-0 items-center justify-center rounded-full border ${filter.preset === p.id ? "border-pine bg-pine text-[var(--on-accent)]" : "border-[var(--idle-bd)]"}`}>{filter.preset === p.id && <span className="h-1.5 w-1.5 rounded-full bg-white" />}</span>
            {p.label}
          </button>
        ))}
      </div>
      {filter.preset === "custom" && (
        <div className="space-y-2 border-t border-line px-2 pb-2 pt-2.5" data-testid="gg-fd-custom">
          <label className="flex items-center gap-2 text-[12px] text-muted">
            <span className="w-8 shrink-0">{t("开始")}</span>
            <input type="date" aria-label={t("开始日期")} data-testid="gg-fd-from" value={filter.from} max={filter.to || undefined} onChange={(e) => onChange({ ...filter, from: e.target.value })} className="h-7 min-w-0 flex-1 rounded-lg border border-line bg-panel px-2 text-[13px] text-fg outline-none focus:border-pine" />
          </label>
          <label className="flex items-center gap-2 text-[12px] text-muted">
            <span className="w-8 shrink-0">{t("结束")}</span>
            <input type="date" aria-label={t("结束日期")} data-testid="gg-fd-to" value={filter.to} min={filter.from || undefined} onChange={(e) => onChange({ ...filter, to: e.target.value })} className="h-7 min-w-0 flex-1 rounded-lg border border-line bg-panel px-2 text-[13px] text-fg outline-none focus:border-pine" />
          </label>
          <div className="min-h-[16px] text-[12px] text-err" role={err ? "alert" : undefined} data-testid="gg-fd-error">
            {err}
          </div>
        </div>
      )}
    </div>
  );
}

function PathPop({ filter, onChange, projectId, path }: Pick<Props, "filter" | "onChange" | "projectId" | "path">) {
  const [query, setQuery] = useState("");
  const [files, setFiles] = useState<string[] | null>(null);
  const [active, setActive] = useState(0);
  useEffect(() => {
    let alive = true;
    api
      .gitTrackedPaths(projectId, path)
      .then((l) => alive && setFiles(l))
      .catch(() => alive && setFiles([]));
    return () => {
      alive = false;
    };
  }, [projectId, path]);
  // folders and files of the worktree that match what is typed (nothing typed: the top-level ones)
  const options = useMemo(() => {
    if (!files) return [];
    const dirs = new Set<string>();
    for (const f of files) {
      let at = f.indexOf("/");
      while (at >= 0) {
        dirs.add(f.slice(0, at + 1));
        at = f.indexOf("/", at + 1);
      }
    }
    const q = query.trim().toLowerCase().replace(/\\/g, "/");
    const all = [...[...dirs].sort(), ...files].filter((p) => !filter.paths.includes(p));
    const hit = q ? all.filter((p) => p.toLowerCase().includes(q)) : all.filter((p) => !p.slice(0, -1).includes("/"));
    return hit.slice(0, 8);
  }, [files, query, filter.paths]);
  useEffect(() => setActive(0), [query]);
  const add = (p: string) => {
    const v = p.trim().replace(/\\/g, "/").replace(/^\.\//, "");
    if (!v || filter.paths.includes(v)) return;
    onChange({ ...filter, paths: [...filter.paths, v] });
    setQuery("");
  };
  const onKey = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "ArrowDown" && options.length) (e.preventDefault(), setActive((a) => (a + 1) % options.length));
    else if (e.key === "ArrowUp" && options.length) (e.preventDefault(), setActive((a) => (a + options.length - 1) % options.length));
    else if (e.key === "Tab" && options[active] && query.trim()) (e.preventDefault(), setQuery(options[active]));
    else if (e.key === "Enter") {
      e.preventDefault();
      if (query.trim() && options[active] && (options[active] === query.trim() || options[active].toLowerCase().includes(query.trim().toLowerCase()))) add(options[active]);
      else if (query.trim()) add(query);
    } else if (e.key === "Backspace" && !query && filter.paths.length) onChange({ ...filter, paths: filter.paths.slice(0, -1) });
  };
  return (
    <>
      <div className="border-b border-line p-2">
        <input
          autoFocus
          role="combobox"
          aria-expanded="true"
          aria-controls="gg-fp-list"
          aria-activedescendant={options[active] ? `gg-fp-o-${active}` : undefined}
          aria-label={t("添加路径")}
          data-testid="gg-fp-input"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={onKey}
          placeholder={t("输入目录或文件，Enter 添加")}
          className="h-7 w-full rounded-lg border border-line bg-panel px-2 font-mono text-[12px] outline-none placeholder:font-sans placeholder:text-faint focus:border-pine"
        />
      </div>
      {filter.paths.length > 0 && (
        <div className="flex flex-wrap gap-1 border-b border-line p-2" data-testid="gg-fp-chips">
          {filter.paths.map((p) => (
            <span key={p} data-testid="gg-fp-chip" className="inline-flex max-w-full items-center gap-1 rounded-md border border-line bg-[var(--idle-bg)] py-px pl-1.5 pr-0.5 font-mono text-[12px]">
              <span className="min-w-0 truncate" title={p}>
                {p}
              </span>
              <button type="button" aria-label={t("移除 {p}", { p })} tabIndex={-1} onMouseDown={(e) => e.preventDefault()} onClick={() => onChange({ ...filter, paths: filter.paths.filter((x) => x !== p) })} className="rounded p-0.5 text-faint hover:bg-sel hover:text-fg">
                <X size={11} />
              </button>
            </span>
          ))}
        </div>
      )}
      <div id="gg-fp-list" role="listbox" aria-label={t("工作树里的路径")} data-testid="gg-fp-list" className="max-h-[220px] overflow-y-auto p-1">
        {!files && <div className="px-2 py-3 text-center text-[12px] text-muted">{t("正在读取文件列表…")}</div>}
        {files && options.length === 0 && <div className="px-2 py-3 text-center text-[12px] text-muted">{query.trim() ? t("没有匹配的文件，Enter 按输入的路径过滤") : t("没有更多的路径")}</div>}
        {options.map((p, i) => (
          <div key={p} id={`gg-fp-o-${i}`} role="option" aria-selected={i === active} data-active={i === active || undefined} data-testid="gg-fp-option" onMouseMove={() => setActive(i)} onMouseDown={(e) => e.preventDefault()} onClick={() => add(p)} className={optionCls(i === active)}>
            <FolderTree size={13} className={`shrink-0 text-muted ${p.endsWith("/") ? "" : "opacity-0"}`} aria-hidden />
            <span className="min-w-0 flex-1 truncate font-mono text-[12px]" title={p}>
              {p}
            </span>
          </div>
        ))}
      </div>
    </>
  );
}

/** The filter pills of the log's toolbar: 分支 · 作者 · 日期 · 路径. They apply as soon as they are set. */
export function LogFilters(props: Props) {
  const { filter, authors } = props;
  const [open, setOpen] = useState<Kind | null>(null);
  const refs = { branch: useRef<HTMLButtonElement>(null), author: useRef<HTMLButtonElement>(null), date: useRef<HTMLButtonElement>(null), path: useRef<HTMLButtonElement>(null) };
  const names = useMemo(() => Object.fromEntries((authors?.authors ?? []).map((a) => [a.email, a.name])), [authors]);
  const dateOn = filter.preset !== "none" && !(filter.preset === "custom" && customRangeError(filter.from, filter.to));
  const close = () => {
    const k = open;
    setOpen(null);
    // the focus goes back to the pill (the popup is a portal: nothing else would take it)
    if (k) setTimeout(() => refs[k].current?.focus({ preventScroll: true }));
  };
  const toggle = (k: Kind) => setOpen((o) => (o === k ? null : k));
  const anchor = open && refs[open].current ? anchorOf(refs[open].current!) : null;
  const widths: Record<Kind, string> = { branch: "w-[300px]", author: "w-[320px]", date: "w-[240px]", path: "w-[320px]" };
  const labels: Record<Kind, string> = { branch: t("分支和标签过滤"), author: t("作者过滤"), date: t("日期过滤"), path: t("路径过滤") };
  return (
    <>
      <div className="flex shrink-0 items-center gap-1.5" role="group" aria-label={t("过滤")} data-testid="gg-filters">
        <Pill kind="branch" btnRef={refs.branch} label={branchSummary(filter.branches)} active={filter.branches.length > 0} icon={<GitBranch size={13} />} open={open === "branch"} onToggle={() => toggle("branch")} />
        <Pill kind="author" btnRef={refs.author} label={authorSummary(filter.authors, authors?.me ?? null, names)} active={filter.authors.length > 0} icon={<User size={13} />} open={open === "author"} onToggle={() => toggle("author")} />
        <Pill kind="date" btnRef={refs.date} label={dateSummary(filter)} active={dateOn} icon={<Calendar size={13} />} open={open === "date"} onToggle={() => toggle("date")} />
        <Pill kind="path" btnRef={refs.path} label={pathSummary(filter.paths)} active={filter.paths.length > 0} icon={<FolderTree size={13} />} open={open === "path"} onToggle={() => toggle("path")} />
      </div>
      {open && anchor && (
        <Popup key={open} anchor={anchor} onClose={close} ignore={refs[open].current} role="dialog" aria-label={labels[open]} className={`${widths[open]} max-w-[calc(100vw-16px)] !p-0`}>
          <div data-testid={`gg-filter-pop-${open}`}>
            {open === "branch" && <BranchPop filter={filter} onChange={props.onChange} refs={props.refs} />}
            {open === "author" && <AuthorPop filter={filter} onChange={props.onChange} authors={props.authors} loadAuthors={props.loadAuthors} />}
            {open === "date" && <DatePop filter={filter} onChange={props.onChange} />}
            {open === "path" && <PathPop filter={filter} onChange={props.onChange} projectId={props.projectId} path={props.path} />}
          </div>
        </Popup>
      )}
    </>
  );
}
