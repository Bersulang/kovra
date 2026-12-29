// English of every interface text, keyed by the Chinese (src/lib/i18n.ts). One file per area; a text used in several
// areas is in the first file that needed it (a duplicate key across files is harmless: the later file wins).
import { enApp } from "./en-app.ts";
import { enChangelog } from "./en-changelog.ts";
import { enGit1 } from "./en-git1.ts";
import { enGit2 } from "./en-git2.ts";
import { enGit3 } from "./en-git3.ts";
import { enLib } from "./en-lib.ts";
import { enProc } from "./en-proc.ts";
import { enScene } from "./en-scene.ts";
import { enShell } from "./en-shell.ts";
import { enUi } from "./en-ui.ts";

export const en = {
  ...enApp,
  ...enGit1,
  ...enGit2,
  ...enGit3,
  ...enProc,
  ...enUi,
  ...enScene,
  ...enShell,
  ...enLib,
  ...enChangelog,
};
