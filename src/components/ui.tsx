import { Check, X } from "lucide-react";
import { useId, useRef, type InputHTMLAttributes, type ReactNode } from "react";
import { submitOnEnter, useEscape, useFocusTrap } from "../lib/keys";
import { Button } from "./Button";
import { t } from "../lib/i18n";

export { Select, branchOptions, type SelectOption } from "./Select";
export { InfoTip } from "./Tooltip";
export { Spinner } from "./Button";

/** A grey placeholder block (lists show these while they load, never empty space). */
export function Skeleton({ className = "" }: { className?: string }) {
  return <div aria-hidden className={`skeleton rounded-md ${className}`} />;
}

export function Modal({
  title,
  badges,
  onClose,
  children,
  footer,
  width = 640,
  bare,
}: {
  title: ReactNode;
  badges?: ReactNode;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  width?: number;
  /** no title bar or footer: the children draw the whole dialog (its name is `title`, which must then be a string) */
  bare?: boolean;
}) {
  const labelId = useId();
  useEscape(onClose);
  const ref = useRef<HTMLDivElement>(null);
  useFocusTrap(ref);
  return (
    <div className="backdrop fixed inset-0 z-50 flex items-center justify-center bg-[var(--scrim)] p-4" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div
        ref={ref}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby={bare ? undefined : labelId}
        aria-label={bare && typeof title === "string" ? title : undefined}
        onKeyDown={(e) => submitOnEnter(ref.current, e)}
        className="modal flex max-h-full w-full flex-col overflow-hidden rounded-xl bg-raised outline-none"
        style={{ maxWidth: width, boxShadow: "var(--shadow-3)" }}
      >
        {bare ? children : <ModalChrome labelId={labelId} title={title} badges={badges} onClose={onClose} footer={footer}>{children}</ModalChrome>}
      </div>
    </div>
  );
}

function ModalChrome({ labelId, title, badges, onClose, footer, children }: { labelId: string; title: ReactNode; badges?: ReactNode; onClose: () => void; footer?: ReactNode; children: ReactNode }) {
  return (
    <>
        <div className="flex items-center gap-2.5 border-b border-line px-5 py-3.5">
          <h2 id={labelId} className="m-0 text-[14px] font-semibold">
            {title}
          </h2>
          {badges}
          <button type="button" aria-label={t("关闭")} title={t("关闭")} onClick={onClose} className="ml-auto rounded-md p-1 text-muted hover:bg-hover hover:text-fg">
            <X size={16} />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto">{children}</div>
        {footer && <div className="flex flex-wrap items-center gap-2 border-t border-line px-5 py-3 [&>button]:h-8">{footer}</div>}
    </>
  );
}

export function ConfirmDialog({
  title,
  body,
  confirmLabel,
  cancelLabel = t("取消"),
  danger,
  onConfirm,
  onCancel,
}: {
  title: string;
  body: ReactNode;
  confirmLabel: string;
  cancelLabel?: string;
  danger?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <Modal
      title={title}
      onClose={onCancel}
      width={460}
      footer={
        <>
          <span className="flex-1" />
          <Button onClick={onCancel}>{cancelLabel}</Button>
          <Button variant="primary" className={danger ? "btn-danger" : ""} onClick={onConfirm}>
            {confirmLabel}
          </Button>
        </>
      }
    >
      <div className="px-5 py-4 text-[13px] leading-6 text-fg/90">{body}</div>
    </Modal>
  );
}

export const inputCls =
  "h-7 w-full rounded-md border border-line2 bg-panel px-2.5 text-[13px] outline-none placeholder:text-faint focus:border-accent disabled:opacity-50";

export function TextInput({ invalid, className = "", ...rest }: InputHTMLAttributes<HTMLInputElement> & { invalid?: boolean }) {
  return <input {...rest} className={`${inputCls} ${invalid ? "!border-[var(--err-fg)]" : ""} ${className}`} />;
}

export function Toggle({ checked, onChange, label }: { checked: boolean; onChange: (v: boolean) => void; label: string }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      onClick={() => onChange(!checked)}
      className={`relative h-5 w-9 shrink-0 rounded-full transition-colors duration-[var(--dur-2)] ${checked ? "bg-accent" : "bg-[var(--line-strong)]"}`}
    >
      <span className={`absolute top-0.5 h-4 w-4 rounded-full bg-white transition-all duration-[var(--dur-2)] ${checked ? "left-[18px]" : "left-0.5"}`} />
    </button>
  );
}

export function Segmented<T extends string>({ value, options, onChange }: { value: T; options: { value: T; label: string }[]; onChange: (v: T) => void }) {
  return (
    <div role="radiogroup" className="grid rounded-lg bg-[var(--hover)] p-0.5" style={{ gridTemplateColumns: `repeat(${options.length}, 1fr)` }}>
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          role="radio"
          aria-checked={value === o.value}
          onClick={() => onChange(o.value)}
          className={`h-7 rounded-md text-[13px] transition-colors ${value === o.value ? "bg-panel text-fg ring-1 ring-[var(--line2)]" : "text-muted hover:text-fg"}`}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

export function RadioCard({ checked, onSelect, title, desc }: { checked: boolean; onSelect: () => void; title: string; desc?: string }) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={checked}
      onClick={onSelect}
      className={`flex w-full items-start gap-3 rounded-lg border px-3.5 py-2.5 text-left transition-colors ${checked ? "border-accent bg-accent-bg" : "border-line2 bg-panel hover:bg-hover"}`}
    >
      <span className={`mt-0.5 flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-full border ${checked ? "border-pine bg-pine text-white" : "border-[var(--idle-bd)]"}`}>
        {checked && <Check size={12} strokeWidth={3} />}
      </span>
      <span className="min-w-0">
        <span className="block text-[13px] ">{title}</span>
        {desc && <span className="block text-[12px] text-muted">{desc}</span>}
      </span>
    </button>
  );
}

export function FieldError({ children }: { children?: ReactNode }) {
  if (!children) return null;
  return (
    <div role="alert" className="mt-1 text-[12px] text-err">
      {children}
    </div>
  );
}

export function Chip({ children, tone = "idle" }: { children: ReactNode; tone?: "idle" | "ok" | "warn" | "err" | "info" }) {
  const text = {
    idle: "border-line bg-hover text-muted",
    ok: "border-[var(--ok-bd)] bg-[var(--ok-bg)] text-ok",
    warn: "border-[var(--warn-bd)] bg-[var(--warn-bg)] text-warn",
    err: "border-[var(--err-bd)] bg-[var(--err-bg)] text-err",
    info: "border-[var(--info-bd)] bg-info-bg text-info",
  }[tone];
  return <span className={`inline-flex items-center gap-1 whitespace-nowrap rounded-[4px] border px-1.5 py-px text-[11px] ${text}`}>{children}</span>;
}
