import { Check, ChevronDown, Search } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { isImeKey } from "../lib/keys";
import { anchorOf, Popup } from "./popup";
import { t } from "../lib/i18n";

export interface SelectOption {
  value: string;
  label: ReactNode;
  /** plain text for searching and typing a letter (default: the label when it is a string) */
  text?: string;
  /** small grey text at the right of the option */
  hint?: string;
  /** a heading line appears whenever the group changes */
  group?: string;
  disabled?: boolean;
}

interface Props {
  value: string;
  onChange: (value: string) => void;
  options: SelectOption[];
  id?: string;
  "aria-label"?: string;
  className?: string;
  invalid?: boolean;
  disabled?: boolean;
  placeholder?: string;
  /** monospace text (branches, paths, variable names) */
  mono?: boolean;
  /** true / false, or "auto": a search box once there are more than 8 options */
  searchable?: boolean | "auto";
  loading?: boolean;
  /** what the closed box shows when it should differ from the option's label */
  display?: ReactNode;
  /** the option under the pointer or the keyboard while the list is open, `null` once it closes (a live preview) */
  onActive?: (value: string | null) => void;
}

const textOf = (o: SelectOption) => o.text ?? (typeof o.label === "string" ? o.label : o.value);

/**
 * The one drop-down of the app (looks like the branch drop-down). Keyboard: Up / Down / Home / End move, Enter picks,
 * Esc closes, letters jump to the next option that starts with them (or filter, with a search box).
 */
export function Select({ value, onChange, options, id, className = "", invalid, disabled, placeholder = t("请选择…"), mono, searchable = "auto", loading, display, onActive, ...aria }: Props) {
  const [open, setOpen] = useState(false);
  const btn = useRef<HTMLButtonElement>(null);
  const listId = useId();
  const withSearch = searchable === true || (searchable === "auto" && options.length > 8);
  const cur = options.find((o) => o.value === value);

  const close = (focus = true) => {
    setOpen(false);
    onActive?.(null);
    if (focus) setTimeout(() => btn.current?.focus({ preventScroll: true }));
  };
  const onBtnKey = (e: React.KeyboardEvent) => {
    if (["ArrowDown", "ArrowUp", "Enter", " "].includes(e.key)) {
      e.preventDefault();
      setOpen(true);
    }
  };

  return (
    <>
      <button
        ref={btn}
        id={id}
        type="button"
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-invalid={invalid || undefined}
        aria-label={aria["aria-label"]}
        data-value={value}
        disabled={disabled}
        onClick={() => setOpen((o) => !o)}
        onKeyDown={onBtnKey}
        className={`sel-btn flex h-7 w-full items-center gap-2 rounded-md border bg-panel px-2.5 text-left text-[13px] outline-none transition-colors disabled:opacity-50 ${
          invalid ? "border-[var(--err-fg)]" : open ? "border-pine" : "border-line2 hover:border-[var(--line-strong)]"
        } ${className}`}
      >
        <span className={`min-w-0 flex-1 truncate ${mono ? "font-mono" : ""} ${cur || display ? "" : "text-faint"}`}>{display ?? cur?.label ?? placeholder}</span>
        <ChevronDown size={14} className={`shrink-0 text-muted transition-transform ${open ? "rotate-180" : ""}`} />
      </button>
      {open && btn.current && (
        <SelectList
          listId={listId}
          anchorEl={btn.current}
          options={options}
          value={value}
          mono={mono}
          withSearch={withSearch}
          loading={loading}
          onActive={onActive}
          onPick={(v) => {
            onChange(v);
            close();
          }}
          onClose={close}
        />
      )}
    </>
  );
}

function SelectList({
  listId,
  anchorEl,
  options,
  value,
  mono,
  withSearch,
  loading,
  onActive,
  onPick,
  onClose,
}: {
  listId: string;
  anchorEl: HTMLElement;
  options: SelectOption[];
  value: string;
  mono?: boolean;
  withSearch: boolean;
  loading?: boolean;
  onActive?: (value: string | null) => void;
  onPick: (v: string) => void;
  onClose: (focus?: boolean) => void;
}) {
  const [query, setQuery] = useState("");
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q ? options.filter((o) => textOf(o).toLowerCase().includes(q)) : options;
  }, [options, query]);
  const enabled = shown.filter((o) => !o.disabled);
  const [active, setActive] = useState(() => Math.max(0, options.filter((o) => !o.disabled).findIndex((o) => o.value === value)));
  const typed = useRef({ s: "", at: 0 });
  const box = useRef<HTMLDivElement>(null);
  const anchor = useMemo(() => anchorOf(anchorEl), [anchorEl]);
  const activeValue = enabled[Math.min(active, Math.max(enabled.length - 1, 0))]?.value;

  useEffect(() => {
    if (!withSearch) box.current?.focus({ preventScroll: true });
  }, [withSearch]);
  useEffect(() => {
    box.current?.querySelector('[data-active="true"]')?.scrollIntoView({ block: "nearest" });
  }, [activeValue, shown]);
  useEffect(() => {
    onActive?.(activeValue ?? null);
  }, [activeValue]); // eslint-disable-line react-hooks/exhaustive-deps

  const move = (to: number) => setActive(Math.min(Math.max(to, 0), Math.max(enabled.length - 1, 0)));
  const jump = (ch: string) => {
    const now = Date.now();
    const seq = typed.current;
    seq.s = now - seq.at > 700 ? ch : seq.s + ch;
    seq.at = now;
    const from = seq.s.length === 1 ? active + 1 : active;
    const list = enabled.map((o, i) => ({ o, i }));
    const hit = [...list.slice(from), ...list.slice(0, from)].find(({ o }) => textOf(o).toLowerCase().startsWith(seq.s.toLowerCase()));
    if (hit) setActive(hit.i);
  };

  const onKey = (e: React.KeyboardEvent) => {
    if (isImeKey(e.nativeEvent)) return;
    if (e.key === "ArrowDown") (e.preventDefault(), move(active + 1));
    else if (e.key === "ArrowUp") (e.preventDefault(), move(active - 1));
    else if (e.key === "Home" && !withSearch) (e.preventDefault(), move(0));
    else if (e.key === "End" && !withSearch) (e.preventDefault(), move(enabled.length - 1));
    else if (e.key === "Enter" || (e.key === " " && !withSearch)) {
      e.preventDefault();
      if (activeValue != null) onPick(activeValue);
    } else if (e.key === "Tab") {
      e.preventDefault();
      onClose();
    } else if (!withSearch && e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      jump(e.key);
    }
  };

  return (
    <Popup anchor={anchor} onClose={() => onClose(true)} matchWidth ignore={anchorEl} panelRef={box} tabIndex={-1} onKeyDown={onKey} className="max-w-[440px] !overflow-hidden">
      {withSearch && (
        <div className="flex items-center gap-2 border-b border-line px-2.5 py-2">
          <Search size={14} className="shrink-0 text-muted" />
          <input
            autoFocus
            aria-label={t("搜索")}
            value={query}
            onChange={(e) => (setQuery(e.target.value), setActive(0))}
            placeholder={t("搜索")}
            className="h-6 min-w-0 flex-1 bg-transparent text-[13px] outline-none placeholder:text-faint"
          />
        </div>
      )}
      <div id={listId} role="listbox" className="max-h-[min(320px,50vh)] overflow-y-auto py-1">
        {loading && <div className="px-3 py-2 text-[13px] text-muted">{t("正在读取…")}</div>}
        {!loading && shown.length === 0 && <div className="px-3 py-2 text-[13px] text-muted">{t("没有匹配的选项")}</div>}
        {shown.map((o, i) => {
          const heading = o.group && o.group !== shown[i - 1]?.group;
          const isActive = o.value === activeValue && !o.disabled;
          return (
            <div key={o.value + i}>
              {heading && <div className="px-3 pb-0.5 pt-1.5 text-[11px]  tracking-wide text-faint">{o.group}</div>}
              <div
                role="option"
                aria-selected={o.value === value}
                aria-disabled={o.disabled || undefined}
                data-value={o.value}
                data-active={isActive || undefined}
                onMouseMove={() => !o.disabled && setActive(enabled.findIndex((x) => x.value === o.value))}
                onClick={() => !o.disabled && onPick(o.value)}
                className={`mx-1 flex cursor-pointer items-center gap-2 rounded-md px-2.5 py-1 text-[13px] ${o.disabled ? "cursor-not-allowed text-faint" : ""} ${isActive ? "bg-accent-bg2" : ""}`}
              >
                <span className="flex h-4 w-4 shrink-0 items-center justify-center">{o.value === value && <Check size={14} className="text-accent" />}</span>
                <span className={`min-w-0 flex-1 truncate ${mono ? "font-mono" : ""} ${o.value === value ? "font-semibold" : ""}`}>{o.label}</span>
                {o.hint && <span className="shrink-0 text-[11px] text-muted">{o.hint}</span>}
              </div>
            </div>
          );
        })}
      </div>
    </Popup>
  );
}

/** Branch names for a Select: local branches first, then remote ones (`origin/…`), each under its heading. */
export function branchOptions(names: string[], opts: { current?: string | null; extra?: Record<string, string> } = {}): SelectOption[] {
  const uniq = [...new Set(names.filter(Boolean))];
  const isRemote = (n: string) => /^(origin|upstream)\//.test(n);
  const mk = (n: string, group: string): SelectOption => ({ value: n, label: n, group, hint: n === opts.current ? t("当前") : opts.extra?.[n] });
  return [...uniq.filter((n) => !isRemote(n)).map((n) => mk(n, t("本地分支"))), ...uniq.filter(isRemote).map((n) => mk(n, t("远程分支")))];
}
