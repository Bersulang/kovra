import { Info, TriangleAlert } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { api } from "../lib/api";
import { runTagDelete, runTagPush } from "../lib/gitadvanced";
import { deleteTagText } from "../lib/gittags";
import { ask, newOpId, type GitDialog } from "../lib/gitstore";
import { useStore } from "../lib/store";
import type { GitTagRemote } from "../lib/types";
import { Button, Spinner } from "./Button";
import { Err } from "./GitFormParts";
import { Modal, Select } from "./ui";
import { sep, t, tr } from "../lib/i18n";

const msg = (e: unknown) => String(e instanceof Error ? e.message : e);

/** 删除标签: the local tag, and the remotes that have a tag of that name (asked first), with a second confirmation for the remote ones. */
export function TagDeleteDialog({ d, onClose }: { d: Extract<GitDialog, { kind: "tagDelete" }>; onClose: () => void }) {
  const pid = useStore((s) => s.projectId) ?? "";
  const [remotes, setRemotes] = useState<GitTagRemote[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const op = useRef(newOpId());
  useEffect(() => {
    let alive = true;
    const id = op.current;
    api
      .gitTagRemotes(pid, d.path, d.name, id)
      .then((r) => alive && setRemotes(r))
      .catch((e) => alive && (setError(msg(e)), setRemotes([])));
    return () => {
      alive = false;
      void api.gitCancel(id).catch(() => undefined);
    };
  }, [pid, d.path, d.name]);
  const tag = deleteTagText(d.name, remotes);
  const picked = [...chosen].filter((r) => tag.withRemote.some((x) => x.remote === r));
  const submit = async () => {
    if (busy || !remotes) return;
    if (picked.length) {
      const ok = await ask({
        title: t("同时从 {p0} 删除标签 {name}？", { p0: picked.join(sep()), name: d.name }),
        body: t("远程上的标签会被删除，不能撤销；已经获取过的人本地仍保留它。"),
        confirmLabel: t("删除本地和远程的标签"),
        danger: true,
      });
      if (!ok) return;
    }
    setBusy(true);
    onClose();
    await runTagDelete(d.path, d.name, picked);
  };
  return (
    <Modal
      title={t("删除标签 {name}", { name: d.name })}
      width={520}
      onClose={onClose}
      footer={
        <>
          <span className="flex-1" />
          <Button onClick={onClose}>{t("取消")}</Button>
          <Button variant="primary" data-primary data-testid="tag-delete-ok" busy={busy} disabled={!remotes} className={picked.length ? "btn-danger" : ""} onClick={() => void submit()}>
            {picked.length ? t("删除本地和远程…") : t("删除")}
          </Button>
        </>
      }
    >
      <div className="space-y-3 px-5 py-4 text-[13px]">
        <p className="m-0">{tag.body}</p>
        {!remotes ? (
          <div className="flex items-center gap-2 text-[13px] text-muted" data-testid="tag-remotes-loading" role="status">
            <Spinner size={13} className="text-pine" /> {t("正在询问远程仓库有没有同名的标签…")}
          </div>
        ) : (
          <>
            {tag.withRemote.length > 0 && (
              <fieldset className="m-0 space-y-1.5 rounded-lg border border-line p-3" data-testid="tag-remote-boxes">
                <legend className="px-1 text-[12px] text-muted">{t("这些远程仓库也有这个标签")}</legend>
                {tag.withRemote.map((r) => (
                  <label key={r.remote} className="flex cursor-pointer items-start gap-2 text-[13px]">
                    <input type="checkbox" data-testid="tag-remote-check" data-remote={r.remote} checked={chosen.has(r.remote)} onChange={(e) => setChosen((c) => (e.target.checked ? new Set(c).add(r.remote) : new Set([...c].filter((x) => x !== r.remote))))} className="mt-0.5 h-3.5 w-3.5 accent-[var(--accent)]" />
                    <span className="min-w-0">{tr("同时从 {b} 删除{p1}", { b: <b className="font-mono">{r.remote}</b>, p1: r.differs && <span className="ml-1 text-warn">{t("（那边的标签指向别的提交）")}</span> })}</span>
                  </label>
                ))}
              </fieldset>
            )}
            {tag.withRemote.length === 0 && tag.unknown.length === 0 && !error && (
              <p className="m-0 flex items-start gap-2 text-[13px] text-muted" data-testid="tag-no-remote">
                <Info size={14} className="mt-0.5 shrink-0" /> {t("远程仓库上没有同名的标签。")}
              </p>
            )}
            {tag.unknown.map((r) => (
              <p key={r.remote} className="m-0 flex items-start gap-2 text-[13px] text-muted" data-testid="tag-remote-unknown">{tr("{triangleAlert} 没能问到 {remote}：{error}", { triangleAlert: <TriangleAlert size={14} className="mt-0.5 shrink-0 text-warn" />, remote: r.remote, error: r.error })}</p>
            ))}
            {error && <Err>{error}</Err>}
          </>
        )}
      </div>
    </Modal>
  );
}

/** 推送标签: choose the remote; the tag is never forced over a different one. */
export function TagPushDialog({ d, onClose }: { d: Extract<GitDialog, { kind: "tagPush" }>; onClose: () => void }) {
  const pid = useStore((s) => s.projectId) ?? "";
  const [remotes, setRemotes] = useState<string[] | null>(null);
  const [remote, setRemote] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let alive = true;
    api
      .gitRemotes(pid, d.path)
      .then((l) => {
        if (!alive) return;
        setRemotes(l.map((r) => r.name));
        setRemote(l.find((r) => r.name === "origin")?.name ?? l[0]?.name ?? "");
      })
      .catch(() => alive && setRemotes([]));
    return () => {
      alive = false;
    };
  }, [pid, d.path]);
  const submit = async () => {
    if (!remote || busy) return;
    setBusy(true);
    onClose();
    await runTagPush(d.path, d.name, remote);
  };
  return (
    <Modal
      title={t("推送标签 {name}", { name: d.name })}
      width={460}
      onClose={onClose}
      footer={
        <>
          <span className="flex-1" />
          <Button onClick={onClose}>{t("取消")}</Button>
          <Button variant="primary" data-primary data-testid="tag-push-ok" busy={busy} disabled={!remote} why={remotes && !remotes.length ? t("这个仓库没有远程仓库") : undefined} onClick={() => void submit()}>
            {t("推送")}
          </Button>
        </>
      }
    >
      <div className="space-y-3 px-5 py-4 text-[13px]">
        <p className="m-0 text-[13px] text-muted">{tr("只推送这一个标签（git push <远程> {name}）。如果远程上已经有同名但指向别处的标签，推送会被拒绝，Kovra 不会强制覆盖它。", { name: d.name })}</p>
        {remotes && remotes.length > 0 && (
          <div>
            <div className="mb-1 text-[12px] text-muted">{t("推送到")}</div>
            <Select aria-label={t("远程仓库")} value={remote} onChange={setRemote} options={remotes.map((r) => ({ value: r, label: r }))} mono className="!h-9" />
          </div>
        )}
        {remotes && !remotes.length && <Err>{t("这个仓库没有远程仓库，先在「⋯ → 管理远程仓库」里添加。")}</Err>}
      </div>
    </Modal>
  );
}
