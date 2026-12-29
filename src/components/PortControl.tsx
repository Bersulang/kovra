import { portClashes } from "../lib/project";
import { serviceLabel } from "../lib/status";
import { useStore } from "../lib/store";
import { list, t } from "../lib/i18n";

/** Say it after services were added (nothing is changed: the ports are the ones the projects are configured with). */
export function warnPortClashes() {
  const st = useStore.getState();
  const main = st.view?.environments.find((e) => e.is_main);
  for (const c of portClashes(main?.services ?? [])) {
    const names = list(c.services.map((x) => serviceLabel(x, main!.services)));
    st.notify(t("{names} 的默认端口都是 {port}，不能同时运行。在其中一个的设置里换个端口", { names, port: c.port }), "error");
  }
}
