import { Component, useState, type ErrorInfo, type ReactNode } from "react";
import { copyText } from "../lib/clipboard";
import { t } from "../lib/i18n";
import { isMac } from "../lib/platform";
import { hasWindowControls } from "../lib/window";
import { Button } from "./Button";
import { dragProps, WindowControls } from "./TitleBar";

/** The whole window with nothing but a message: what went wrong, what it means and what can be done about it. */
export function PlainScreen({ title, detail, actions, children, testid }: { title: string; detail?: string; actions: ReactNode; children?: ReactNode; testid: string }) {
  return (
    <div className="flex h-full flex-col bg-app" data-testid={testid}>
      <div className="flex h-10 shrink-0 select-none" {...dragProps()}>
        <span className="flex-1" />
        {hasWindowControls && !isMac && <WindowControls />}
      </div>
      <Notice title={title} detail={detail} actions={actions}>
        {children}
      </Notice>
    </div>
  );
}

export function Notice({ title, detail, actions, children }: { title: string; detail?: string; actions: ReactNode; children?: ReactNode }) {
  return (
    <div role="alert" className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 overflow-auto px-8 pb-10 text-center">
      <div className="text-[15px] font-semibold text-err">{title}</div>
      {children && <div className="max-w-[560px] text-[13px] leading-6 text-fg">{children}</div>}
      {detail && <div className="max-w-[560px] select-text whitespace-pre-wrap break-words font-mono text-[12px] text-muted">{detail}</div>}
      <div className="mt-2 flex items-center gap-2">{actions}</div>
    </div>
  );
}

interface Failure {
  error: unknown;
  /** which components it happened in */
  where: string;
}

/**
 * A render that throws takes everything React drew with it, and an empty window with it the only way to control the services. This
 * catches it: `area="page"` around the main area (the sidebar and the title bar stay; going to another page, a new `resetKey`,
 * tries again), without it around the whole window.
 */
export class ErrorBoundary extends Component<{ area?: "page"; resetKey?: string; children: ReactNode }, { failure: Failure | null }> {
  state: { failure: Failure | null } = { failure: null };

  static getDerivedStateFromError(error: unknown) {
    return { failure: { error, where: "" } };
  }

  componentDidCatch(error: unknown, info: ErrorInfo) {
    this.setState({ failure: { error, where: info.componentStack ?? "" } });
  }

  componentDidUpdate(prev: { resetKey?: string }) {
    if (this.state.failure && prev.resetKey !== this.props.resetKey) this.setState({ failure: null });
  }

  render() {
    const { failure } = this.state;
    if (!failure) return this.props.children;
    const { error, where } = failure;
    const text = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    const details = [text, error instanceof Error ? error.stack : null, where.trim() && `Components:\n${where.trimEnd()}`, navigator.userAgent].filter(Boolean).join("\n\n");
    const actions = <FailureActions details={details} />;
    if (this.props.area === "page")
      return (
        <main data-testid="page-error" className="flex h-full min-w-0 flex-1 flex-col bg-panel">
          <Notice title={t("这个页面出错了")} detail={text} actions={actions}>
            {t("服务不受影响，还在运行。可以先去别的页面，或者重新加载界面；自己另外打开的终端会在重新加载时关闭。")}
          </Notice>
        </main>
      );
    return (
      <PlainScreen testid="app-error" title={t("界面出错了")} detail={text} actions={actions}>
        {t("服务不受影响，还在运行。重新加载界面就能继续用；自己另外打开的终端会在重新加载时关闭。")}
      </PlainScreen>
    );
  }
}

function FailureActions({ details }: { details: string }) {
  const [copied, setCopied] = useState<boolean | null>(null);
  return (
    <>
      <Button variant="primary" data-testid="error-reload" onClick={() => window.location.reload()}>
        {t("重新加载")}
      </Button>
      <Button data-testid="error-copy" onClick={async () => setCopied(await copyText(details))}>
        {copied == null ? t("复制详情") : copied ? t("已复制") : t("没能写入剪贴板")}
      </Button>
    </>
  );
}
