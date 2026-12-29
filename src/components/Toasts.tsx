import { ChevronRight, CircleAlert, CircleCheck, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { copyText } from "../lib/clipboard";
import { shortCmd } from "../lib/external";
import { useStore, type ToastItem } from "../lib/store";
import { Dot } from "./Dot";
import { Flip } from "./Flip";
import { sep, t, tr } from "../lib/i18n";

const LIFE = 3000;

/** At the bottom, in the middle, at most three, 3 s each (paused while the pointer is on it). Errors stay until closed. */
export function Toasts() {
  const toasts = useStore((s) => s.toasts);
  return (
    <Flip sig={toasts.map((x) => x.id).join()} className="pointer-events-none fixed bottom-6 left-1/2 z-[90] flex w-[min(420px,calc(100vw-32px))] -translate-x-1/2 flex-col items-stretch gap-2" data-testid="toasts">
      {toasts.map((toast) => (
        <ToastView key={toast.id} t={toast} />
      ))}
    </Flip>
  );
}

function ToastView({ t: toast }: { t: ToastItem }) {
  const dismiss = useStore((s) => s.dismissToast);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const life = toast.life ?? LIFE;
  const left = useRef(life);
  const since = useRef(0);
  const error = toast.kind === "error";
  const crash = toast.kind === "crash";
  const external = toast.kind === "external";
  const [showOut, setShowOut] = useState(false);
  const showOutRef = useRef(false);
  showOutRef.current = showOut;

  const start = () => {
    if (error || showOutRef.current) return;
    since.current = Date.now();
    timer.current = setTimeout(() => dismiss(toast.id), left.current);
  };
  const pause = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    left.current = Math.max(600, left.current - (Date.now() - since.current));
  };
  useEffect(() => {
    start();
    return () => {
      if (timer.current) clearTimeout(timer.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div
      role={error || crash ? "alert" : "status"}
      data-kind={toast.kind}
      data-flip={toast.id}
      onMouseEnter={pause}
      onMouseLeave={start}
      className={`toast pointer-events-auto flex items-start gap-2.5 rounded-xl px-3.5 py-3 text-[13px] shadow-[var(--shadow-2)] ${error ? "bg-[var(--err-bg)] text-err" : "bg-raised text-fg"}`}
    >
      {external ? <Dot tone="ext" className="mt-[6px]" /> : crash ? <Dot tone="bad" className="mt-[6px]" /> : error ? <CircleAlert size={16} className="mt-px shrink-0" /> : <CircleCheck size={16} className="mt-px shrink-0 text-ok" />}
      <span className="min-w-0 flex-1 whitespace-pre-line break-words leading-5">
        <span className={crash || external ? "" : ""}>{toast.text}</span>
        {toast.ext && (
          <span className="mt-0.5 block text-muted" data-testid="toast-ext">
            <span className="font-mono">{toast.ext.cmd ? shortCmd(toast.ext.cmd) : t("无权限读取命令行")}</span>
            {toast.ext.ports.length > 0 && (
              <>{tr("· 监听端口 {span}", { span: <span className="font-mono">{toast.ext.ports.join(sep())}</span> })}</>
            )}
          </span>
        )}
        {!!toast.actions?.length && (
          <span className="mt-2.5 flex gap-1.5">
            {toast.actions.map((a) => (
              <button
                key={a.label}
                type="button"
                data-toast-action={a.label}
                className={`rounded-full border px-3 py-[3px] text-[13px] ${a.primary ? "border-pine bg-pine text-[var(--on-accent)] hover:bg-pine-hover" : "border-line2 hover:bg-hover"}`}
                onClick={() => {
                  a.fn();
                  dismiss(toast.id);
                }}
              >
                {a.label}
              </button>
            ))}
          </span>
        )}
        {toast.output && (
          <span className="mt-1.5 block" data-testid="toast-output">
            <button
              type="button"
              aria-expanded={showOut}
              data-testid="toast-output-toggle"
              onClick={() => {
                setShowOut((v) => !v);
                // reading the output takes longer than 3 seconds: the toast stays while it is open
                pause();
              }}
              className="inline-flex items-center gap-0.5 text-[12px] text-muted hover:text-fg"
            >
              <ChevronRight size={12} className={`transition-transform ${showOut ? "rotate-90" : ""}`} aria-hidden />
              {showOut ? t("收起输出") : t("查看输出")}
            </button>
            {showOut && (
              <>
                <pre className="mt-1 max-h-[200px] overflow-auto whitespace-pre-wrap [overflow-wrap:anywhere] rounded-md border border-line bg-subtle px-2 py-1.5 font-mono text-[12px] leading-[1.5] text-fg" data-testid="toast-output-text">
                  {toast.output}
                </pre>
                <button type="button" onClick={() => void copyText(toast.output!)} className="mt-1 text-[12px] text-muted hover:text-fg">
                  {t("复制输出")}
                </button>
              </>
            )}
          </span>
        )}
        {toast.detail && (
          <>
            {" "}
            <span className="text-muted" data-testid="toast-detail">
              {toast.detail}
            </span>
          </>
        )}
      </span>
      {toast.action && (
        <button
          type="button"
          className="shrink-0 rounded-md border border-line2 px-2.5 py-[3px] text-[13px] hover:bg-hover"
          onClick={() => {
            toast.action!.fn();
            dismiss(toast.id);
          }}
        >
          {toast.action.label}
        </button>
      )}
      <button type="button" aria-label={t("关闭提示")} title={t("关闭")} onClick={() => dismiss(toast.id)} className="-mr-1 shrink-0 rounded-md p-0.5 opacity-60 hover:bg-sel hover:opacity-100">
        <X size={14} />
      </button>
    </div>
  );
}
