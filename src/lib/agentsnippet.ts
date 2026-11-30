// The text 设置 → AI 工具 offers for a repository's AGENTS.md or CLAUDE.md. It is a document the user pastes into their
// repository, not interface text, so it is not run through t(): the section shows the one of the interface language.
// The website's page (website/src/content/docs/ai-agents.md and en/ai-agents.md) carries the same two texts.

export const AGENT_SNIPPET_ZH = `## 开发服务（Kovra）

这个仓库的开发服务由 Kovra 运行：每个 git 工作树一套，各用各的端口。

- 不要自己启动开发服务器（\`npm run dev\`、\`python manage.py runserver\` 等）。Kovra 已经在运行它们，再启动一份会和它们抢端口。
- \`kovra status\`：这个工作树的服务，以及它们的状态、端口和地址。
- \`kovra restart <服务> --wait\`：让改动生效，并等到服务就绪。
- \`kovra logs <服务> --errors\`：这次运行的错误输出。
- \`kovra env <服务>\`：服务运行时用的命令、端口和环境变量。

加 \`--json\` 可以得到机器可读的输出。退出码：0 成功，1 失败或崩溃，2 用法错误或找不到，3 Kovra 没有运行，4 等待超时。
`;

export const AGENT_SNIPPET_EN = `## Dev services (Kovra)

This repository's dev services are run by Kovra: one set per git worktree, each on its own ports.

- Don't start dev servers yourself (\`npm run dev\`, \`python manage.py runserver\`, …). Kovra already runs them, and a second copy would collide on the ports.
- \`kovra status\`: the services of this worktree, with status, ports and URLs.
- \`kovra restart <service> --wait\`: apply your changes and wait until the service is ready.
- \`kovra logs <service> --errors\`: the error output of the current run.
- \`kovra env <service>\`: the command, port and environment variables it runs with.

Add \`--json\` for machine-readable output. Exit codes: 0 ok, 1 failed or crashed, 2 usage or not found, 3 Kovra is not running, 4 timed out.
`;

/** How each AI coding tool is told to start `kovra mcp`: a command to run, or (`file`) what to write into that file. */
export const MCP_SETUP: { id: string; name: string; code: string; file?: string }[] = [
  { id: "claude", name: "Claude Code", code: "claude mcp add --scope user kovra -- kovra mcp" },
  { id: "codex", name: "Codex", code: "codex mcp add kovra -- kovra mcp" },
  { id: "cursor", name: "Cursor", code: '{ "mcpServers": { "kovra": { "command": "kovra", "args": ["mcp"] } } }', file: "~/.cursor/mcp.json" },
];
