# Composer Slash Commands and Skills

Per-agent `/` command and skill discovery, composition, recent tracking, and
routing in the shared composer (`ChatAddOnsContract.commands`).

## Discovery Roots (`lens_nexus_plugin.agent_skills`)

Discovery is 100% read-only and bounded (`4 KiB` max read per file, `128` max
entries, no symlink escapes outside the scanned root, and no symlink loops).
For an unknown or empty harness, discovery returns `[]`.

- **`claude`**:
  - `project`: `<cwd>/.claude/skills/*/SKILL.md`, `<cwd>/.claude/commands/*.md`, `<cwd>/.agents/skills/*/SKILL.md`
  - `user`: `~/.claude/skills/*/SKILL.md`, `~/.claude/commands/*.md`, `~/.agents/skills/*/SKILL.md`
  - `plugin`: `~/.claude/plugins/**/skills/*/SKILL.md` (bounded depth `<= 4`)
- **`codex`**:
  - `project`: `<cwd>/.codex/skills/*/SKILL.md`, `<cwd>/.agents/skills/*/SKILL.md`
  - `user`: `~/.codex/skills/*/SKILL.md`, `~/.agents/skills/*/SKILL.md`
- **`agy` / `antigravity`**:
  - `project`: `<cwd>/.agents/skills/*/SKILL.md`, `<cwd>/.gemini/skills/*/SKILL.md`
  - `user`: `~/.agents/skills/*/SKILL.md`, `~/.gemini/skills/*/SKILL.md`
  - `plugin`: `~/.gemini/antigravity-cli/builtin/skills/*/SKILL.md`
- **`opencode`**:
  - `project`: `<cwd>/.opencode/skills/*/SKILL.md`, `<cwd>/.agents/skills/*/SKILL.md`
  - `user`: `~/.opencode/skills/*/SKILL.md`, `~/.config/opencode/skills/*/SKILL.md`, `~/.agents/skills/*/SKILL.md`
- **`hermes`**:
  - `project`: `<cwd>/.hermes/skills/*/SKILL.md`
  - `user`: `~/.hermes/skills/*/SKILL.md`

If `cwd` is absent or not an existing directory, project roots are skipped while
user and plugin roots still scan cleanly.

## Local-Gateway Scope Fence

`session_skills` and `discover_agent_skills` only scan local filesystem roots
when `gatewayUrl` is `None`/empty or loopback (`127.0.0.1`, `localhost`,
`::1`). Any remote or unparseable gateway URL fails closed to `[]` so host
skills never leak onto remote agents.

On the renderer side (`NexusUi`), `session_skills` results are cached with a
short TTL (`15s`) keyed by `${gatewayUrl}|${harness}|${cwd}` and fenced by
`historySourceEpoch` and exact member/session liveness. Switching agents or
gateways retires stale reads so agent A's skills never appear in agent B's
composer.

## Precedence & Deduplication

Items are merged and deduplicated case-insensitively by lowercase `name` with
precedence:

1. `/compact` (preserving `compactSupport`, `compactHint`, `acceptsAttachments: false`, disabled reason, and Codex no-note hint)
2. Gateway `commandCatalog.commands` (filtering out internal-only verbs such as `send_now`)
3. Harness built-in slash commands (`builtin`)
4. Discovered skills: `project` > `user` > `plugin`

## Recent Persistence

Selected items (`onSelect`) are persisted in `ctx.storage` under
`composerRecentCommands:v1`, bounded to the last 5 command names per
`${agentId || harness}` key. When the `/` query is empty and at least one item
has `recent: true`, the menu renders `Recent` and `All` group headers with
recent items hoisted first.

## Routing Determinism & Failure Behavior

- `/compact` continues through its T-395 handler (`onCompact` / `compactLane`).
- Structured Gateway catalog commands with valid positional string arguments
  route as one `nexus.command` envelope.
- Discovered skills and other harness slash commands pass cleanly as plain text
  `/${name} ...` via `prompt` for the harness to interpret.
- If the backend lacks `session_skills` or returns an error, the UI fails open
  to `[]` and still exposes `/compact`, Gateway catalog commands, and harness
  built-ins.

Gates: `test_agent_skills.py`, `composerCommands.test.ts`,
`ComposerInput.commands.test.tsx`.
