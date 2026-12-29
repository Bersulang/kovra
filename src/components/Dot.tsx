import { useLayoutEffect, useRef, type HTMLAttributes } from "react";
import { signal } from "../lib/motion";
import type { DotTone } from "../lib/status";

/** The status dot: green running, turning amber starting, amber partly, red crashed, hollow not running. A change is told once on the dot itself. */
export function Dot({ tone, className = "", ...rest }: { tone: DotTone } & HTMLAttributes<HTMLSpanElement>) {
  const ref = useRef<HTMLSpanElement>(null);
  const was = useRef(tone);
  useLayoutEffect(() => {
    if (was.current === tone) return;
    was.current = tone;
    if (ref.current) signal(ref.current, tone);
  }, [tone]);
  return <span {...rest} ref={ref} aria-hidden className={`dot ${className}`} data-tone={tone} />;
}
