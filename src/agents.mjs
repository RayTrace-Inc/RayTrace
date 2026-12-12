// The coding agents a sandbox terminal can start (`raytrace connect --claude`,
// `--codex`, `--gemini`, `--opencode`, or `--hermes`): their names, and their
// command lines inside the sandbox, without approval prompts, because the sandbox contains them.
export const AGENTS = {
  claude: { name: 'Claude Code', command: 'claude --dangerously-skip-permissions' },
  codex: { name: 'Codex', command: 'codex --dangerously-bypass-approvals-and-sandbox' },
  gemini: { name: 'Gemini CLI', command: 'gemini --yolo' },
  opencode: { name: 'OpenCode', command: 'opencode --auto' },
  hermes: { name: 'Hermes Agent', command: 'hermes chat' },
  aider: { name: 'Aider', command: 'aider --no-auto-commits' },
};
