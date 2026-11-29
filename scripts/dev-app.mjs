// `npm run dev:app`: run the app with hot reload, next to an installed Kovra.
// Uses its own data directory (~/.kovra-dev, or KOVRA_HOME if already set) so it
// never touches the installed app's projects, and the single-instance guard (keyed on
// the default data directory) does not send it to the installed window.
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";

const home = process.env.KOVRA_HOME || path.join(os.homedir(), ".kovra-dev");
console.log(`[dev:app] KOVRA_HOME=${home}`);

// Run the npm CLI through node directly: no shell, so arguments are passed as-is.
const npmCli = process.env.npm_execpath;
const args = ["run", "tauri", "dev", "--", ...process.argv.slice(2)];
const child = spawn(npmCli ? process.execPath : "npm", npmCli ? [npmCli, ...args] : args, {
  stdio: "inherit",
  shell: !npmCli,
  env: { ...process.env, KOVRA_HOME: home },
});
child.on("exit", (code) => process.exit(code ?? 0));
