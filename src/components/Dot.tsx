import type { HTMLAttributes } from "react";
import type { DotTone } from "../lib/status";

/** The status dot: green running, pulsing yellow starting, yellow partly, red crashed, hollow not running. */
export function Dot({ tone, className = "", ...rest }: { tone: DotTone } & HTMLAttributes<HTMLSpanElement>) {
  return <span {...rest} aria-hidden className={`dot ${className}`} data-tone={tone} />;
}
