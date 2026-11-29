import { useEffect, useState } from "react";

/** `value`, but only after it stayed the same for `ms`. */
export function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

/** git's refusal (or any error) inside a dialog. */
export const Err = ({ children }: { children: React.ReactNode }) => (
  <div role="alert" className="whitespace-pre-line rounded-xl border border-[var(--err-bd)] bg-[var(--err-bg)] px-3.5 py-2.5 text-[13px] text-err [overflow-wrap:anywhere]">
    {children}
  </div>
);
