/** The agent programs Nexus knows, and how it speaks with each. Read from the Nexus this Lens is built for. */
export type AgentProgram = Readonly<{
  id: string; name: string; sign: string;
  /** What Nexus starts when the agent has no window. Null: it cannot run that way. */
  headless: Readonly<{ command: string; adapter: string | null }> | null;
  headed: Readonly<{ goesIn: "paste" | "server"; comesBack: string; where: string }>;
  note?: string;
}>;
export const AGENT_PROGRAMS: readonly AgentProgram[] = [
  { id: "claude", name: "Claude Code", sign: ">", headless: { command: "claude-agent-acp", adapter: "claude-agent-acp" }, headed: { goesIn: "paste", comesBack: "its hook events and its transcript file", where: "harness/claude/src/native" }, note: "On Windows, Claude Code runs headless only, because its terminal hooks are not carried over yet." },
  { id: "codex", name: "Codex", sign: "›", headless: { command: "codex-acp", adapter: "codex-acp" }, headed: { goesIn: "server", comesBack: "the events its app server streams", where: "harness/codex/src/app_server" } },
  { id: "agy", name: "Antigravity", sign: "▸", headless: { command: "agy acp", adapter: null }, headed: { goesIn: "paste", comesBack: "its hooks.jsonl log and its transcript file", where: "harness/antigravity/src/native" }, note: "On Windows, Antigravity runs headless only, because its terminal hooks are not carried over yet." },
  { id: "opencode", name: "OpenCode", sign: "┃", headless: { command: "opencode acp --print-logs", adapter: null }, headed: { goesIn: "paste", comesBack: "the events of a small plugin running inside OpenCode", where: "harness/opencode/src" }, note: "OpenCode 2 and newer run headless only." },
  { id: "hermes", name: "Hermes", sign: "❯", headless: { command: "hermes acp --accept-hooks", adapter: null }, headed: { goesIn: "paste", comesBack: "the events of its own gateway", where: "harness/hermes/src" } },
  { id: "pi", name: "Pi", sign: "$", headless: null, headed: { goesIn: "paste", comesBack: "the text on its terminal screen, because Pi offers no hooks, transcript or plugin", where: "nexus/src/harness_registry.rs" }, note: "Pi runs only inside a terminal. Its permission prompts appear on that screen, where Nexus cannot see or forward them." },
];
