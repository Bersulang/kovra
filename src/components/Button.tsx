import { LoaderCircle } from "lucide-react";
import type { ButtonHTMLAttributes, ReactNode } from "react";

type Variant = "primary" | "outline" | "soft" | "icon";

const base =
  "inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-md text-[13px] transition-colors duration-[var(--dur-1)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--focus)] disabled:opacity-45";

const variants: Record<Variant, string> = {
  primary: "h-7 border border-accent bg-accent text-[var(--on-accent)] hover:bg-accent-hover disabled:hover:bg-accent",
  outline: "h-7 border border-line2 bg-panel hover:bg-hover disabled:hover:bg-panel",
  soft: "h-7 border border-line2 bg-panel hover:bg-hover disabled:hover:bg-panel",
  icon: "h-7 w-7 border border-transparent text-muted hover:bg-hover hover:text-fg disabled:hover:bg-transparent disabled:hover:text-muted",
};

export function Spinner({ size = 14, className = "" }: { size?: number; className?: string }) {
  return <LoaderCircle size={size} className={`spin shrink-0 ${className}`} aria-hidden />;
}

/**
 * `busy`: a spinner in place of the icon and no second click while it runs.
 * `why`: shown on hover when the button is disabled (a disabled button never says nothing).
 * `kbd`: the shortcut shown in the tooltip.
 */
export function Button({
  variant = "outline",
  square = false,
  className = "",
  busy = false,
  why,
  kbd,
  title,
  disabled,
  children,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { ref?: React.Ref<HTMLButtonElement>; variant?: Variant; square?: boolean; busy?: boolean; why?: string; kbd?: string; children?: ReactNode }) {
  const pad = variant === "icon" ? "" : square ? "w-7 px-0" : "px-3";
  const off = disabled || busy;
  const tip = disabled && why ? why : title;
  const btn = (
    <button
      type="button"
      data-kbd={kbd}
      {...rest}
      disabled={off}
      aria-busy={busy || undefined}
      data-primary={variant === "primary" ? "" : undefined}
      data-btn={variant}
      title={disabled && why ? undefined : title}
      className={`${base} ${variants[variant]} ${pad} ${busy ? "!cursor-progress !opacity-100 [&>svg:not(.spin)]:hidden" : ""} ${disabled && why ? "pointer-events-none" : ""} ${className}`}
    >
      {busy && <Spinner size={13} />}
      {children}
    </button>
  );
  // a disabled button gets no pointer events: the wrapper carries the explanation
  return disabled && why ? (
    <span data-tip={tip} className="inline-flex">
      {btn}
    </span>
  ) : (
    btn
  );
}
