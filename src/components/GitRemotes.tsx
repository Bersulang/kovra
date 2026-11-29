import { KeyRound, Pencil, Plus, TextCursorInput, Trash2, TriangleAlert } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { api } from "../lib/api";
import { hasCredentials, remoteNameError, remoteUrlError, stripCredentials } from "../lib/gittags";
import { ask, runSync, useGitUi, type GitDialog } from "../lib/gitstore";
import { useStore } from "../lib/store";
import type { GitRemoteInfo } from "../lib/types";
import { Button } from "./Button";
import { Err, useDebounced } from "./GitFormParts";
import { FieldError, Modal, TextInput } from "./ui";
import { sep, t, tr } from "../lib/i18n";

const msg = (e: unknown) => String(e instanceof Error ? e.message : e);

type Mode = { kind: "add" } | { kind: "edit"; name: string } | { kind: "rename"; name: string } | null;

function CredWarn({ url, onStrip }: { url: string; onStrip: (u: string) => void }) {
  if (!hasCredentials(url)) return null;
  return (
    <div className="flex items-start gap-2 rounded-lg border border-[var(--warn-bd,var(--line2))] bg-[var(--warn-bg,var(--panel2))] px-3 py-2 text-[12px]" role="status" data-testid="remote-cred-warn">
      <KeyRound size={14} className="mt-0.5 shrink-0 text-warn" />
      <span className="min-w-0 flex-1">
        {t("地址里带着用户名和密码（或令牌），它会明文写进仓库的 .git/config。建议去掉，改用 Git Credential Manager 或 SSH 密钥登录。")}
      </span>
      <Button className="!h-6 shrink-0" data-testid="remote-cred-strip" onClick={() => onStrip(stripCredentials(url))}>
        {t("去掉")}
      </Button>
    </div>
  );
}

/** 管理远程仓库: list, add, change the address, rename, remove. Nothing keeps a credential. */
export function GitRemotesDialog({ d, onClose }: { d: Extract<GitDialog, { kind: "remotes" }>; onClose: () => void }) {
  const pid = useStore((s) => s.projectId) ?? "";
  const notify = useStore((s) => s.notify);
  const [list, setList] = useState<GitRemoteInfo[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [mode, setMode] = useState<Mode>(null);
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [push, setPush] = useState("");
  const [fetchAfter, setFetchAfter] = useState(true);
  const [busy, setBusy] = useState(false);
  const [fail, setFail] = useState<string | null>(null);
  const [remote, setRemote] = useState<{ name_error: string | null; url_error: string | null } | null>(null);
  const bump = useGitUi((s) => s.bump);

  const load = useCallback(() => {
    api
      .gitRemotes(pid, d.path)
      .then((l) => (setList(l), setError(null)))
      .catch((e) => setError(msg(e)));
  }, [pid, d.path]);
  useEffect(load, [load]);

  const names = (list ?? []).map((r) => r.name);
  const ignore = mode?.kind === "rename" ? mode.name : undefined;
  const localName = mode?.kind === "add" || mode?.kind === "rename" ? remoteNameError(name, names, ignore) : null;
  const localUrl = mode?.kind === "add" || mode?.kind === "edit" ? remoteUrlError(url) : null;
  const pushErr = mode?.kind === "edit" && push ? remoteUrlError(push) : null;
  const dn = useDebounced(name, 200);
  const du = useDebounced(url, 200);
  useEffect(() => {
    if (!mode) return setRemote(null);
    let alive = true;
    api
      .gitRemoteCheck(pid, d.path, mode.kind === "edit" ? null : dn, mode.kind === "rename" ? null : du, ignore ?? null)
      .then((r) => alive && setRemote(r))
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [pid, d.path, mode, dn, du, ignore]);

  const begin = (m: Mode) => {
    setMode(m);
    setFail(null);
    if (m?.kind === "add") (setName(names.includes("origin") ? "" : "origin"), setUrl(""), setPush(""));
    else if (m) {
      const r = list?.find((x) => x.name === m.name);
      setName(m.name);
      setUrl(r?.url ?? "");
      setPush(r?.push_url ?? "");
    }
  };
  const nameShown = localName ?? remote?.name_error ?? null;
  const urlShown = localUrl ?? pushErr ?? remote?.url_error ?? null;
  const settled = (mode?.kind === "add" ? dn === name && du === url : mode?.kind === "rename" ? dn === name : du === url) && !!remote;
  const invalid = mode?.kind === "add" ? !!nameShown || !!urlShown || !name || !url : mode?.kind === "rename" ? !!nameShown || !name || name === mode.name : !!urlShown || !url;

  const submit = async () => {
    if (!mode || busy || invalid || !settled) return;
    setBusy(true);
    setFail(null);
    try {
      if (mode.kind === "add") {
        const o = await api.gitRemoteAdd(pid, d.path, name, url);
        notify(t("已添加远程仓库 {name}{p1}", { name: o.name, p1: o.credentials ? t("（地址里带着凭据，建议去掉）") : "" }));
        if (fetchAfter) void runSync("fetch", d.path);
      } else if (mode.kind === "rename") {
        const o = await api.gitRemoteRename(pid, d.path, mode.name, name);
        notify(t("已把 {name} 改名为 {name2}，{branches} 个远程分支和本地分支的上游设置一起改了", { name: mode.name, name2: o.name, branches: o.branches }));
      } else {
        const o = await api.gitRemoteSetUrl(pid, d.path, { name: mode.name, url, push_url: push === (list?.find((x) => x.name === mode.name)?.push_url ?? "") ? null : push });
        notify(t("已修改 {name} 的地址{p1}", { name: o.name, p1: o.credentials ? t("（地址里带着凭据，建议去掉）") : "" }));
      }
      setMode(null);
      load();
      bump();
      useGitUi.getState().bumpLog();
    } catch (e) {
      setFail(msg(e));
    } finally {
      setBusy(false);
    }
  };

  const remove = async (r: GitRemoteInfo) => {
    const ok = await ask({
      title: t("删除远程仓库 {name}？", { name: r.name }),
      body: t("会删掉 {name} 和它的 {branches} 个远程分支引用，服务器上的分支不受影响。{p2}", { name: r.name, branches: r.branches, p2: r.tracking.length ? t("\n{trackingCount} 个本地分支（{p1}{p2}）会失去上游设置。", { trackingCount: r.tracking.length, p1: r.tracking.slice(0, 4).join(sep()), p2: r.tracking.length > 4 ? "…" : "" }) : "" }),
      confirmLabel: t("删除"),
      danger: true,
    });
    if (!ok) return;
    try {
      const o = await api.gitRemoteRemove(pid, d.path, r.name);
      notify(t("已删除远程仓库 {name}，{branches} 个远程分支引用一起删掉了", { name: o.name, branches: o.branches }));
      load();
      bump();
      useGitUi.getState().bumpLog();
    } catch (e) {
      notify(msg(e), "error");
    }
  };

  const form = mode && (
    <form
      className="space-y-3 border-t border-line bg-panel2 px-5 py-4"
      data-testid="remote-form"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <div className="text-[13px] ">{mode.kind === "add" ? t("添加远程仓库") : mode.kind === "rename" ? t("改名：{name}", { name: mode.name }) : t("修改地址：{name}", { name: mode.name })}</div>
      {mode.kind !== "edit" && (
        <div>
          <label className="mb-1 block text-[12px] text-muted" htmlFor="remote-name">
            {t("名称")}
          </label>
          <TextInput id="remote-name" data-testid="remote-name" autoFocus value={name} invalid={!!nameShown && name !== ""} onChange={(e) => setName(e.target.value)} placeholder="origin" spellCheck={false} />
          <FieldError>{name ? nameShown : null}</FieldError>
          {mode.kind === "rename" && <p className="m-0 mt-1 text-[12px] text-faint">{tr("改名后，{name}/* 这些跟踪分支和本地分支的上游设置会一起改成新名称。", { name: mode.name })}</p>}
        </div>
      )}
      {mode.kind !== "rename" && (
        <>
          <div>
            <label className="mb-1 block text-[12px] text-muted" htmlFor="remote-url">{tr("地址{p0}", { p0: mode.kind === "edit" ? t("（获取地址）") : "" })}</label>
            <TextInput id="remote-url" data-testid="remote-url" autoFocus={mode.kind === "edit"} value={url} invalid={!!urlShown && url !== ""} onChange={(e) => setUrl(e.target.value)} placeholder={t("https://github.com/team/repo.git 或 git@github.com:team/repo.git")} spellCheck={false} className="font-mono !text-[12px]" />
            <FieldError>{url ? urlShown : null}</FieldError>
          </div>
          {mode.kind === "edit" && (
            <div>
              <label className="mb-1 block text-[12px] text-muted" htmlFor="remote-push">
                {t("推送地址（可空：和获取地址一样）")}
              </label>
              <TextInput id="remote-push" data-testid="remote-push" value={push} onChange={(e) => setPush(e.target.value)} spellCheck={false} className="font-mono !text-[12px]" />
            </div>
          )}
          <CredWarn url={url} onStrip={setUrl} />
          {mode.kind === "edit" && push && <CredWarn url={push} onStrip={setPush} />}
        </>
      )}
      {mode.kind === "add" && (
        <label className="flex cursor-pointer items-center gap-2 text-[13px]">{tr("{input}添加后立即获取", { input: <input type="checkbox" data-testid="remote-fetch" checked={fetchAfter} onChange={(e) => setFetchAfter(e.target.checked)} className="h-3.5 w-3.5 accent-[var(--accent)]" /> })}</label>
      )}
      {fail && <Err>{fail}</Err>}
      <div className="flex justify-end gap-2">
        <Button type="button" data-testid="remote-cancel" onClick={() => setMode(null)}>
          {t("取消")}
        </Button>
        <Button type="submit" variant="primary" data-testid="remote-ok" busy={busy} disabled={invalid || !settled}>
          {mode.kind === "add" ? t("添加") : t("保存")}
        </Button>
      </div>
    </form>
  );

  return (
    <Modal
      title={t("管理远程仓库")}
      width={720}
      onClose={onClose}
      footer={
        <>
          <Button data-testid="remote-add" onClick={() => begin({ kind: "add" })} disabled={!list || mode?.kind === "add"}>
            <Plus size={14} /> {t("添加…")}
          </Button>
          <span className="flex-1" />
          <Button variant="primary" data-primary onClick={onClose}>
            {t("完成")}
          </Button>
        </>
      }
    >
      {error ? (
        <div className="p-5">
          <Err>{error}</Err>
        </div>
      ) : !list ? (
        <div className="p-5 text-[13px] text-muted" aria-busy>
          {t("正在读取…")}
        </div>
      ) : (
        <>
          {list.length === 0 ? (
            <div className="px-5 py-8 text-center text-[13px] text-muted" data-testid="remote-empty">
              {t("这个仓库还没有远程仓库。点下面的「添加…」填一个地址。")}
            </div>
          ) : (
            <ul className="m-0 list-none p-0" data-testid="remote-list" aria-label={t("远程仓库")}>
              {list.map((r) => (
                <li key={r.name} data-testid="remote-row" data-name={r.name} className="flex items-start gap-3 border-b border-line px-5 py-2.5">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <b className="text-[13px]">{r.name}</b>
                      <span className="rounded border border-line px-1.5 text-[11px] leading-[17px] text-muted">{tr("{branches} 个远程分支", { branches: r.branches })}</span>
                      {r.credentials && (
                        <span className="inline-flex items-center gap-1 rounded border border-[var(--warn-bd,var(--line2))] px-1.5 text-[11px] leading-[17px] text-warn" data-testid="remote-cred-badge" data-tip={t("地址里带着用户名和密码（或令牌）")}>
                          <TriangleAlert size={11} /> {t("带凭据")}
                        </span>
                      )}
                    </div>
                    <div className="mt-0.5 truncate font-mono text-[12px] text-muted" title={r.url}>
                      {r.url}
                    </div>
                    {r.push_url && (
                      <div className="truncate font-mono text-[12px] text-faint" title={r.push_url}>{tr("推送：{push_url}", { push_url: r.push_url })}</div>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center">
                    <Button variant="icon" aria-label={t("修改 {name} 的地址", { name: r.name })} title={t("修改地址")} data-testid="remote-edit" onClick={() => begin({ kind: "edit", name: r.name })}>
                      <Pencil size={14} />
                    </Button>
                    <Button variant="icon" aria-label={t("重命名 {name}", { name: r.name })} title={t("重命名")} data-testid="remote-rename" onClick={() => begin({ kind: "rename", name: r.name })}>
                      <TextCursorInput size={14} />
                    </Button>
                    <Button variant="icon" aria-label={t("删除 {name}", { name: r.name })} title={t("删除")} data-testid="remote-remove" className="hover:!text-err" onClick={() => void remove(r)}>
                      <Trash2 size={14} />
                    </Button>
                  </div>
                </li>
              ))}
            </ul>
          )}
          {form}
        </>
      )}
    </Modal>
  );
}
