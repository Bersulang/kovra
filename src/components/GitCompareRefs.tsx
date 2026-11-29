import { ArrowDownUp, Check, TriangleAlert } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { api } from "../lib/api";
import { openCompare } from "../lib/gitactions";
import { refShapeError, refSuggestions, type RefChoice } from "../lib/gittags";
import type { GitDialog } from "../lib/gitstore";
import { useStore } from "../lib/store";
import type { GitRevInfo } from "../lib/types";
import { Button } from "./Button";
import { useDebounced } from "./GitFormParts";
import { Modal } from "./ui";
import { labels, t } from "../lib/i18n";

const KIND: Record<string, string> = labels({ branch: "分支", remote: "远程分支", tag: "标签", commit: "提交" });

/** A text field for a ref with completion (branches, remote branches, tags) and a live check of what it resolves to. */
export function RefField({ label, value, onChange, choices, info, shape, testid, autoFocus }: { label: string; value: string; onChange: (v: string) => void; choices: RefChoice[]; info: GitRevInfo | null; shape: string | null; testid: string; autoFocus?: boolean }) {
  const [open, setOpen] = useState(false);
  const [at, setAt] = useState(0);
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const sug = useMemo(() => refSuggestions(choices, value, 40), [choices, value]);
  const shown = open && sug.length > 0 && !(sug.length === 1 && sug[0].name === value);
  useEffect(() => setAt(0), [value]);
  const pick = (c: RefChoice) => {
    onChange(c.name);
    setOpen(false);
    setTimeout(() => input.current?.focus());
  };
  const status = !value.trim() ? null : shape ? { ok: false, text: shape } : info ? (info.ok ? { ok: true, text: `${KIND[info.kind ?? "commit"]} · ${info.hash} ${info.subject ?? ""}` } : { ok: false, text: info.error ?? t("找不到") }) : { ok: null as boolean | null, text: t("正在检查…") };
  return (
    <div className="relative">
      <label htmlFor={id} className="mb-1 block text-[12px] text-muted">
        {label}
      </label>
      <input
        ref={input}
        id={id}
        role="combobox"
        aria-expanded={shown}
        aria-controls={`${id}-list`}
        aria-invalid={status?.ok === false}
        data-testid={testid}
        autoFocus={autoFocus}
        autoComplete="off"
        spellCheck={false}
        value={value}
        placeholder={t("分支、标签或提交哈希")}
        onChange={(e) => (onChange(e.target.value), setOpen(true))}
        onFocus={() => setOpen(true)}
        onBlur={() => setTimeout(() => setOpen(false), 120)}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return;
          if (e.key === "ArrowDown") (e.preventDefault(), setOpen(true), setAt((a) => Math.min(sug.length - 1, a + 1)));
          else if (e.key === "ArrowUp") (e.preventDefault(), setAt((a) => Math.max(0, a - 1)));
          else if (e.key === "Enter" && shown && sug[at]) (e.preventDefault(), e.stopPropagation(), pick(sug[at]));
          else if (e.key === "Escape" && shown) (e.preventDefault(), e.stopPropagation(), setOpen(false));
        }}
        className={`h-9 w-full rounded-lg border bg-panel px-3 font-mono text-[13px] outline-none focus:border-pine ${status?.ok === false ? "border-err" : "border-line2"}`}
      />
      {shown && (
        <ul id={`${id}-list`} role="listbox" data-testid={`${testid}-list`} className="absolute inset-x-0 top-full z-10 mt-1 max-h-[200px] overflow-y-auto rounded-lg border border-line2 bg-panel py-1 shadow-[var(--pop-shadow)]">
          {sug.map((c, i) => (
            <li key={`${c.kind}:${c.name}`} role="option" aria-selected={i === at} data-testid="ref-option" onMouseDown={(e) => (e.preventDefault(), pick(c))} onMouseEnter={() => setAt(i)} className={`flex h-7 cursor-pointer items-center gap-2 px-3 text-[13px] ${i === at ? "bg-sel" : ""}`}>
              <span className="min-w-0 flex-1 truncate font-mono">{c.name}</span>
              <span className="shrink-0 text-[11px] text-faint">{KIND[c.kind === "branch" ? "branch" : c.kind]}</span>
            </li>
          ))}
        </ul>
      )}
      <div className={`mt-1 flex min-h-[18px] items-center gap-1.5 text-[12px] ${status?.ok === false ? "text-err" : "text-muted"}`} data-testid={`${testid}-status`} role={status?.ok === false ? "alert" : undefined}>
        {status?.ok === true && <Check size={12} className="shrink-0 text-ok" />}
        {status?.ok === false && <TriangleAlert size={12} className="shrink-0" />}
        <span className="min-w-0 truncate">{status?.text}</span>
      </div>
    </div>
  );
}

/** The refs a field can complete (local, remote, tags), and the current branch. */
export function useRefChoices(pid: string, path: string): { choices: RefChoice[]; current: string | null } {
  const [state, setState] = useState<{ choices: RefChoice[]; current: string | null }>({ choices: [], current: null });
  useEffect(() => {
    let alive = true;
    void Promise.all([api.gitBranches(pid, path), api.gitTags(pid, path)])
      .then(([br, tg]) => {
        if (!alive) return;
        setState({
          choices: [...br.local.map((x): RefChoice => ({ name: x.name, kind: "branch" })), ...br.remote.map((x): RefChoice => ({ name: x.name, kind: "remote" })), ...tg.map((x): RefChoice => ({ name: x.name, kind: "tag" }))],
          current: br.current,
        });
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [pid, path]);
  return state;
}

/** What a typed ref resolves to (debounced), its shape error, and whether the check has caught up with the text. */
export function useRefInfo(pid: string, path: string, value: string): { info: GitRevInfo | null; shape: string | null; settled: boolean; ok: boolean } {
  const [info, setInfo] = useState<GitRevInfo | null>(null);
  const d = useDebounced(value.trim(), 180);
  const shape = value.trim() ? refShapeError(value) : null;
  useEffect(() => {
    setInfo(null);
    if (!d || refShapeError(d)) return;
    let alive = true;
    api.gitResolveRef(pid, path, d).then((r) => alive && setInfo(r)).catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [pid, path, d]);
  const settled = d === value.trim();
  return { info, shape, settled, ok: settled && !shape && !!info?.ok };
}

/** 比较分支或提交: two refs, 交换, then the compare tab. */
export function GitCompareRefsDialog({ d, onClose }: { d: Extract<GitDialog, { kind: "compareRefs" }>; onClose: () => void }) {
  const pid = useStore((s) => s.projectId) ?? "";
  const [a, setA] = useState("");
  const [b, setB] = useState("");
  const [choices, setChoices] = useState<RefChoice[]>([]);
  const [ia, setIa] = useState<GitRevInfo | null>(null);
  const [ib, setIb] = useState<GitRevInfo | null>(null);
  useEffect(() => {
    let alive = true;
    void Promise.all([api.gitBranches(pid, d.path), api.gitTags(pid, d.path)])
      .then(([br, tg]) => {
        if (!alive) return;
        setChoices([
          ...br.local.map((x): RefChoice => ({ name: x.name, kind: "branch" })),
          ...br.remote.map((x): RefChoice => ({ name: x.name, kind: "remote" })),
          ...tg.map((x): RefChoice => ({ name: x.name, kind: "tag" })),
        ]);
        // (what was typed meanwhile stays)
        if (br.current) setA((v) => v || br.current!);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [pid, d.path]);
  const da = useDebounced(a.trim(), 180);
  const db = useDebounced(b.trim(), 180);
  const sa = refShapeError(a);
  const sb = refShapeError(b);
  useEffect(() => {
    setIa(null);
    if (!da || refShapeError(da)) return;
    let alive = true;
    api.gitResolveRef(pid, d.path, da).then((r) => alive && setIa(r)).catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [pid, d.path, da]);
  useEffect(() => {
    setIb(null);
    if (!db || refShapeError(db)) return;
    let alive = true;
    api.gitResolveRef(pid, d.path, db).then((r) => alive && setIb(r)).catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [pid, d.path, db]);
  const settled = da === a.trim() && db === b.trim();
  const same = !!a.trim() && a.trim() === b.trim();
  const ok = settled && !sa && !sb && !!ia?.ok && !!ib?.ok && !same;
  const why = same ? t("两边是同一个引用") : !a.trim() || !b.trim() ? t("两边都要填") : sa || sb ? t("有一边的写法不对") : !settled || !ia || !ib ? t("正在检查…") : !ia.ok || !ib.ok ? t("有一边找不到") : undefined;
  const go = () => {
    if (!ok) return;
    onClose();
    openCompare(d.path, "refs", b.trim(), a.trim(), { y: a.trim() });
  };
  return (
    <Modal
      title={t("比较分支或提交")}
      width={560}
      onClose={onClose}
      footer={
        <>
          <span className="flex-1" />
          <Button onClick={onClose}>{t("取消")}</Button>
          <Button variant="primary" data-primary data-testid="compare-refs-ok" disabled={!ok} why={ok ? undefined : why} onClick={go}>
            {t("比较")}
          </Button>
        </>
      }
    >
      <form
        className="space-y-3 px-5 py-4"
        onSubmit={(e) => {
          e.preventDefault();
          go();
        }}
      >
        <RefField label={t("从（旧的一边）")} value={a} onChange={setA} choices={choices} info={ia} shape={a.trim() ? sa : null} testid="compare-ref-a" autoFocus />
        <div className="flex justify-center">
          <Button type="button" variant="soft" data-testid="compare-refs-swap" aria-label={t("交换两边")} title={t("交换两边")} onClick={() => (setA(b), setB(a))}>
            <ArrowDownUp size={14} /> {t("交换")}
          </Button>
        </div>
        <RefField label={t("到（新的一边）")} value={b} onChange={setB} choices={choices} info={ib} shape={b.trim() ? sb : null} testid="compare-ref-b" />
        <p className="m-0 text-[12px] text-faint">{t("显示两边各自独有的提交和文件差异。")}</p>
      </form>
    </Modal>
  );
}
