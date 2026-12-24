import { useStore } from "../lib/store";
import type { EnvironmentInfo } from "../lib/types";
import { ProcessHome } from "./ProcessHome";
import { ServicePage } from "./ServicePage";
import { UnreadableBar } from "./Unreadable";

/**
 * The main area: the process table of every environment (the home page), or the page of the process
 * that was chosen in it. Every environment remembers which of them it showed last.
 */
export function Main({ env }: { env: EnvironmentInfo }) {
  const { sel, unreadable, projectId } = useStore();
  const broken = unreadable.find((u) => u.id === projectId);
  const cur = sel[env.id] ?? "";
  const service = cur.startsWith("s:") ? env.services.find((s) => s.key === cur.slice(2)) : undefined;
  return (
    <main className="flex h-full min-w-0 flex-1 flex-col overflow-hidden">
      {broken && <UnreadableBar p={broken} />}
      {service ? <ServicePage key={service.key} env={env} s={service} /> : <ProcessHome />}
    </main>
  );
}
