import { Check, Ellipsis, FileText, GitCompareArrows, History as HistoryIcon, X } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { closeCompare, closeView } from "../lib/gitactions";
import { viewLabel } from "../lib/gitblame";
import { tabTitle } from "../lib/gitlog";
import type { CompareTab, ViewTab } from "../lib/gitstore";
import type { GitTab } from "../lib/store";
import { useStore } from "../lib/store";
import { MenuButton } from "./Menu";
import { paren, t } from "../lib/i18n";

/**
 * The tabs of the Git page: 提交 / 日志 / 储藏, then the closable ones (compare tabs, file viewers, file histories). When they do not fit they scroll
 * sideways and the "…" menu lists all of them. The tab that is shown is always scrolled into view.
 */
export function GitTabs({ path, tabId, compares, views, stashCount, changeCount }: { path: string; tabId: GitTab; compares: CompareTab[]; views: ViewTab[]; stashCount: number; changeCount: number }) {
  const setGitTab = useStore((s) => s.setGitTab);
  const strip = useRef<HTMLDivElement>(null);
  const [over, setOver] = useState(false);

  useLayoutEffect(() => {
    const el = strip.current;
    if (!el) return;
    const measure = () => setOver(el.scrollWidth > el.clientWidth + 1);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [compares.length, views.length, stashCount, changeCount]);
  useEffect(() => {
    strip.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [tabId, compares.length, views.length]);

  const fixed = [
    ["commit", t("提交"), "Alt+0"],
    ["log", t("日志"), "Alt+9"],
    ["stash", t("储藏与搁置"), ""],
  ] as const;
  const underline = "after:absolute after:inset-x-2 after:bottom-[-1px] after:h-0.5 after:rounded-full after:bg-pine";
  const all = [
    ...fixed.map(([id, label]) => ({ id: id as GitTab, label, icon: null as React.ReactNode, closable: false })),
    ...views.map((tab) => ({ id: `view:${tab.id}` as GitTab, label: viewLabel(tab.file, tab.rev, tab.kind, views.filter((o) => o.id !== tab.id)), icon: tab.kind === "history" ? <HistoryIcon size={13} /> : <FileText size={13} />, closable: true })),
    ...compares.map((tab) => ({ id: `cmp:${tab.id}` as GitTab, label: tabTitle(tab), icon: <GitCompareArrows size={13} />, closable: true })),
  ];
  const close = (id: GitTab) => (id.startsWith("view:") ? closeView(path, id.slice(5)) : closeCompare(path, id.slice(4)));

  const closable = (id: GitTab, label: string, icon: React.ReactNode, testid: string, extra: Record<string, string | undefined> = {}) => {
    const on = tabId === id;
    return (
      <span key={id} className={`relative flex h-8 shrink-0 items-center ${on ? underline : ""}`} data-testid={`${testid}-wrap`}>
        <button
          type="button"
          role="tab"
          aria-selected={on}
          aria-controls="git-tabpanel"
          data-testid={testid}
          title={label}
          {...extra}
          onClick={() => setGitTab(id)}
          onMouseDown={(e) => e.button === 1 && e.preventDefault()}
          onMouseUp={(e) => e.button === 1 && close(id)}
          onAuxClick={(e) => e.button === 1 && close(id)}
          className={`flex h-8 max-w-[220px] items-center gap-1.5 pl-2.5 pr-1 text-[13px] transition-colors ${on ? " text-fg" : "text-muted hover:text-fg"}`}
        >
          <span className="shrink-0" aria-hidden>
            {icon}
          </span>
          <span className="min-w-0 truncate font-mono text-[12px]">{label}</span>
        </button>
        <button type="button" aria-label={t("关闭 {label}", { label })} title={t("关闭（Ctrl+W）")} data-testid={`${testid}-close`} onClick={() => close(id)} className="mr-1 flex h-5 w-5 shrink-0 items-center justify-center rounded text-faint hover:bg-sel hover:text-fg">
          <X size={12} />
        </button>
      </span>
    );
  };

  return (
    <div className="flex h-9 shrink-0 items-end bg-panel pl-3 pr-2" data-testid="git-tabs" data-overflow={over}>
      <div ref={strip} role="tablist" aria-label="Git" className="flex h-9 min-w-0 flex-1 items-end gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        {fixed.map(([id, label, kbd]) => (
          <button
            key={id}
            type="button"
            role="tab"
            id={`git-tab-${id}`}
            aria-selected={tabId === id}
            aria-controls="git-tabpanel"
            data-testid={`git-tab-${id}`}
            data-tip={kbd ? `${label}${paren(kbd)}` : label}
            onClick={() => setGitTab(id)}
            className={`relative h-8 shrink-0 px-3 text-[13px] transition-colors ${tabId === id ? ` text-fg ${underline}` : "text-muted hover:text-fg"}`}
          >
            {label}
            {id === "stash" && stashCount > 0 && (
              <span className="ml-1.5 rounded-full bg-[var(--idle-bg)] px-1.5 text-[11px] leading-[17px] tabular-nums text-faint" data-testid="git-tab-stash-count">
                {stashCount}
              </span>
            )}
            {id === "commit" && changeCount > 0 && (
              <span className="ml-1.5 rounded-full bg-[var(--idle-bg)] px-1.5 text-[11px] leading-[17px] tabular-nums text-faint" data-testid="git-tab-count">
                {changeCount}
              </span>
            )}
          </button>
        ))}
        {views.map((tab) => closable(`view:${tab.id}`, viewLabel(tab.file, tab.rev, tab.kind, views.filter((o) => o.id !== tab.id)), tab.kind === "history" ? <HistoryIcon size={13} /> : <FileText size={13} />, "git-tab-view", { "data-kind": tab.kind, "data-file": tab.file }))}
        {compares.map((tab) => closable(`cmp:${tab.id}`, tabTitle(tab), <GitCompareArrows size={13} />, "git-tab-cmp", { "data-x": tab.x }))}
      </div>
      {over && (
        <MenuButton
          label={t("所有标签")}
          className="mb-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted hover:bg-sel hover:text-fg"
          data-testid="git-tabs-overflow"
          items={all.map((target) => ({ id: String(target.id), label: target.label, icon: tabId === target.id ? <Check size={14} /> : target.icon, onSelect: () => setGitTab(target.id) }))}
        >
          <Ellipsis size={16} />
        </MenuButton>
      )}
    </div>
  );
}
