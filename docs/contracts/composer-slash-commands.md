# Composer Slash Commands and Skills

Per-agent `/` and `$` command/skill discovery, composition, recent tracking,
and harness-specific invocation in the shared composer
(`ChatAddOnsContract.commands`).

## Discovery Roots (`lens_nexus_plugin.agent_skills`)

Discovery is 100% read-only and bounded (`4 KiB` max read per file, `128` max
entries, `512` max scanned entries per directory, `512` max visited plugin
directories, no symlink escapes outside the scanned root, and no symlink loops).
For an unknown or empty harness, discovery returns `[]`.

### Repository Ancestor Discovery

When `cwd` is an existing directory, project roots are discovered by walking
`cwd` upward toward the repository root (detected by a `.git` directory or a
`.git` worktree file), stopping at the repository root or before crossing the
user home boundary (`~`) or filesystem root:

- **Git repository / worktree**: walks `[cwd, parent, ..., repo_root]` in
  closest-first order. Closer directories override ancestor directories, and
  directories strictly above `repo_root` are never scanned as project roots.
- **Non-git directory**: scans only `cwd` (does not walk ancestors above `cwd`).
- **Missing / invalid `cwd`**: skips project roots while user and plugin roots
  still scan cleanly.

Per-harness roots:

- **`claude`**:
  - `project` (each dir in `[cwd, ..., repo_root]`): `.claude/skills/*/SKILL.md`, `.claude/commands/*.md`, `.agents/skills/*/SKILL.md`
  - `user`: `~/.claude/skills/*/SKILL.md`, `~/.claude/commands/*.md`, `~/.agents/skills/*/SKILL.md`
  - `plugin`: `~/.claude/plugins/**/skills/*/SKILL.md` (bounded depth `<= 4`)
- **`codex`**:
  - `project` (each dir in `[cwd, ..., repo_root]`): `.codex/skills/*/SKILL.md`, `.agents/skills/*/SKILL.md`
  - `user`: `~/.codex/skills/*/SKILL.md`, `~/.agents/skills/*/SKILL.md`
- **`agy` / `antigravity`**:
  - `project` (each dir in `[cwd, ..., repo_root]`): `.agents/skills/*/SKILL.md`, `.gemini/skills/*/SKILL.md`
  - `user`: `~/.agents/skills/*/SKILL.md`, `~/.gemini/skills/*/SKILL.md`
  - `plugin`: `~/.gemini/antigravity-cli/builtin/skills/*/SKILL.md`
- **`opencode`**:
  - `project` (each dir in `[cwd, ..., repo_root]`): `.opencode/skills/*/SKILL.md`, `.agents/skills/*/SKILL.md`
  - `user`: `~/.opencode/skills/*/SKILL.md`, `~/.config/opencode/skills/*/SKILL.md`, `~/.agents/skills/*/SKILL.md`
- **`hermes`**:
  - `project` (each dir in `[cwd, ..., repo_root]`): `.hermes/skills/*/SKILL.md`
  - `user`: `~/.hermes/skills/*/SKILL.md`

## Local-Gateway Scope Fence

`session_skills` and `discover_agent_skills` only scan local filesystem roots
when the effective Gateway URL is `None`/empty or loopback (`127.0.0.1`,
`localhost`, `::1`). On the backend, `session_skills` resolves the effective
Gateway against `self._configured_gateway()` so a caller cannot bypass a
configured remote Gateway by omitting or spoofing `expectedGatewayUrl`. Any
remote or unparseable Gateway URL fails closed to `[]` so host skills never leak
onto remote agents.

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
3. Headed-only (`pty` / `tmux`) harness built-in slash commands (`builtin`) where natively supported
4. Discovered skills: closer `project` ancestor (`cwd` > ... > `repo_root`) > `user` > `plugin`

## Per-Harness Invocation & Built-In Gating

Each `ChatComposerCommand` carries optional `displayPrefix?: "/" | "$"` (default
`"/"`) and `insertText?: string` (default `` `/${name} ` ``) so selection,
display, and insertion match what the target harness actually executes:

- **`claude`**:
  - Skills (`project` / `user` / `plugin`) and `.claude/commands/*.md`: display
    `/<name>`, insert `` `/${name} ` ``.
  - Built-ins: `/compact` (T-395), live Gateway `commandCatalog` commands, plus
    Claude native PTY built-ins (`/review`, `/clear`, `/model`, `/status`,
    `/init`, `/cost`, `/context`, `/doctor`, `/mcp`) **only** on headed
    transports (`pty` / `tmux`). Non-PTY/headless lanes never advertise
    unverified PTY-only built-ins as runnable.
- **`codex`**:
  - Skills (`project` / `user` / `plugin`): display `$<name>` (`displayPrefix: "$"`),
    insert `` `$${name} ` `` (per OpenAI's Codex explicit dollar-mention syntax).
    Typing `/` in the composer opens the unified menu (including `/compact` and
    `$skill` entries), and typing `$` opens and filters `$`-prefixed skills.
  - Built-ins: `/compact` (T-395 app-server compaction) + live Gateway
    `commandCatalog` commands only. Unverified TUI-only slash commands
    (`/clear`, `/diff`, `/mcp`, `/init`, `/status`, `/model`, `/review`) are not
    advertised because Nexus `CodexHarness` rejects unmapped `/` commands.
- **`agy` (`antigravity`)**:
  - Built-ins: `/compact` (T-395), live Gateway `commandCatalog` commands, plus
    headed (`pty` / `tmux`) AGY built-in slash commands (`/plan`, `/goal`,
    `/schedule`, `/browser`, `/grill-me`, `/teamwork`, `/learn`, `/boost`).
  - Skills (`project` / `user` / `plugin`): insert `` `Use the ${name} skill: ` ``
    so progressive-disclosure `SKILL.md` skills activate explicitly without
    relying on unverified `/<skill>` parsing.
- **`opencode` & `hermes`**:
  - Built-ins: `/compact` (preserving its exact `compactSupport` disabled
    reason) + live Gateway `commandCatalog` commands only; no speculative
    unverified built-in slash commands.
  - Skills (`project` / `user` / `plugin`): insert `` `Use the ${name} skill: ` ``.

## Recent Persistence

Selected items (`onSelect`) are persisted in `ctx.storage` under
`composerRecentCommands:v1`, bounded to the last 5 command names per
`${agentId || harness}` key. When the `/` (or `$`) query is empty and at least
one item has `recent: true`, the menu renders `Recent` and `All` group headers
with recent items hoisted first.

## Routing Determinism & Failure Behavior

- `/compact` continues through its T-395 handler (`onCompact` / `compactLane`).
- Structured Gateway catalog commands with valid positional string arguments
  route as one `nexus.command` envelope.
- Selecting a command or skill inserts `command.insertText ?? `/${command.name} ``
  and routes through the lane's single prompt path (`/${name} ...` for Claude,
  `$${name} ...` for Codex, `Use the ${name} skill: ...` for AGY/OpenCode/Hermes).
- If the backend lacks `session_skills` or returns an error, the UI fails open
  to `[]` and still exposes `/compact`, Gateway catalog commands, and eligible
  built-ins.

Gates: `test_agent_skills.py`, `composerCommands.test.ts`,
`ComposerInput.commands.test.tsx`.
