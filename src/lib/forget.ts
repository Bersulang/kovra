// What the window keeps about a service, forgotten: its environment or project was deleted, and a new one may get the same key.
import { logStore } from "./logmodel";
import { useStore } from "./store";

export function forgetServices(keys: string[]) {
  const gone = new Set(keys);
  gone.forEach((k) => logStore.clear(k));
  useStore.setState((st) => ({ svcTerms: Object.fromEntries(Object.entries(st.svcTerms).filter(([k]) => !gone.has(k))) }));
}
