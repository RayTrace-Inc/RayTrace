// The coding agents a sandbox terminal can start (`raytrace connect --claude`,
// `--codex`, `--gemini`, or `--opencode`): their names, and their command lines
// inside the sandbox, without approval prompts, because the sandbox contains them.
export const AGENTS = {
  claude: { name: 'Claude Code', command: 'claude --dangerously-skip-permissions' },
  codex: { name: 'Codex', command: 'codex --dangerously-bypass-approvals-and-sandbox' },
  gemini: { name: 'Gemini CLI', command: 'gemini --yolo' },
  aider: { name: 'Aider', command: 'aider --edit-format diff-func --yes-always' },
};
