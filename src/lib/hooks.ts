import { useEffect, useState } from "react";

/** Current time, refreshed every `ms` (drives uptime counters). */
export function useNow(ms = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

/** Whether the keyboard focus is inside a terminal (the shortcuts that would be the shell's own are then the shell's). */
export function useTermFocus(): boolean {
  const [inTerm, set] = useState(false);
  useEffect(() => {
    const check = () => set(!!document.activeElement?.closest?.(".xterm"));
    const later = () => setTimeout(check, 0);
    document.addEventListener("focusin", check);
    document.addEventListener("focusout", later);
    check();
    return () => {
      document.removeEventListener("focusin", check);
      document.removeEventListener("focusout", later);
    };
  }, []);
  return inTerm;
}
