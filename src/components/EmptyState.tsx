import { FolderGit2, Plus } from "lucide-react";
import { LogoTile } from "./Logo";
import { Button } from "./Button";
import { t } from "../lib/i18n";

const STEPS = [
  { n: "01", get title() { return t("添加项目"); }, get text() { return t("选仓库所在的文件夹，或包含多个仓库的上级文件夹，剩下的交给 Kovra。"); } },
  { n: "02", get title() { return t("新建环境"); }, get text() { return t("每个环境一套工作树，端口自动错开，没改动的仓库不会被启动。"); } },
  { n: "03", get title() { return t("一键启动"); }, get text() { return t("整套服务一起启动，在同一个窗口里看全部日志。"); } },
];

export function EmptyState({ onCreate }: { onCreate: () => void }) {
  return (
    <main className="flex h-full flex-1 flex-col items-center justify-center overflow-y-auto px-8 py-8">
      <div className="flex w-full max-w-[640px] flex-col items-center text-center">
        <span className="mb-5">
          <LogoTile size={76} />
        </span>
        <div className="mb-2 font-mono text-[11px] tracking-[0.12em] text-muted">WELCOME TO KOVRA</div>
        <h1 className="m-0 text-[24px] font-semibold leading-tight text-fg">{t("同时跑起项目的多份开发副本")}</h1>
        <p className="mb-6 mt-3 max-w-[480px] text-[14px] leading-6 text-muted">
          {t("为一个项目的多个 git 工作树各开一套环境：端口自动错开，服务之间自动连对，日志集中查看。")}
        </p>
        <Button variant="primary" className="!h-8 px-4 text-[13px]" onClick={onCreate}>
          <Plus size={16} /> {t("添加第一个项目")}
        </Button>

        <ol className="m-0 mt-10 grid w-full list-none grid-cols-3 gap-6 p-0 text-left max-[760px]:grid-cols-1">
          {STEPS.map((s) => (
            <li key={s.n} className="border-t border-line pt-3">
              <div className="font-mono text-[11px] text-accent">{s.n}</div>
              <div className="mt-0.5 text-[13px] font-semibold">{s.title}</div>
              <div className="mt-1 text-[12px] leading-5 text-muted">{s.text}</div>
            </li>
          ))}
        </ol>
        <p className="mt-9 flex items-center gap-1.5 text-[12px] text-faint">
          <FolderGit2 size={13} /> {t("添加项目时只读取仓库，不会修改它；只有你点“新建环境”才会创建工作树。")}
        </p>
      </div>
    </main>
  );
}
