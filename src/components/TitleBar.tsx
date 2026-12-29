import { useEffect, useState } from "react";
import { t } from "../lib/i18n";
import { closeWindow, hasWindowControls, minimize, startDragging, toggleMaximize, watchMaximized } from "../lib/window";

/** Mouse down on empty bar space drags the window, a double click maximises / restores it (buttons and fields are left alone). */
export function dragProps() {
  if (!hasWindowControls) return {};
  return {
    onMouseDown: (e: React.MouseEvent) => {
      if (e.button !== 0 || (e.target as Element).closest("button, input, a, [role=menuitem], [data-nodrag]")) return;
      if (e.detail === 2) void toggleMaximize();
      else void startDragging();
    },
  };
}

const WC = "flex h-10 w-[46px] items-center justify-center text-fg outline-none hover:bg-[var(--wc-hover)] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--focus)]";

export function WindowControls() {
  const [max, setMax] = useState(false);
  useEffect(() => watchMaximized(setMax), []);
  return (
    <div className="ml-1 flex shrink-0" data-testid="window-controls" role="group" aria-label={t("窗口控制")}>
      <button type="button" aria-label={t("最小化")} title={t("最小化")} data-testid="wc-min" onClick={() => void minimize()} className={WC}>
        <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden>
          <path d="M0 5.5h10" stroke="currentColor" strokeWidth="1" fill="none" />
        </svg>
      </button>
      <button type="button" aria-label={max ? t("还原") : t("最大化")} title={max ? t("还原") : t("最大化")} data-testid="wc-max" data-state={max ? "maximized" : "normal"} onClick={() => void toggleMaximize()} className={WC}>
        {max ? (
          <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden>
            <path d="M2.5 2.5V.5h7v7h-2M.5 2.5h7v7h-7z" stroke="currentColor" strokeWidth="1" fill="none" />
          </svg>
        ) : (
          <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden>
            <rect x="0.5" y="0.5" width="9" height="9" stroke="currentColor" strokeWidth="1" fill="none" />
          </svg>
        )}
      </button>
      <button type="button" aria-label={t("关闭")} title={t("关闭")} data-testid="wc-close" onClick={() => void closeWindow()} className={`${WC} hover:!bg-[var(--wc-close-hover)] hover:!text-white`}>
        <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden>
          <path d="M0 0l10 10M10 0L0 10" stroke="currentColor" strokeWidth="1" fill="none" />
        </svg>
      </button>
    </div>
  );
}
