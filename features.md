# Features

Committed work and the architecture it implies. This is the roadmap, not
a wishlist — items here are decisions, not requests.

`wishlist.md` keeps speculative or one-off framework asks. When something
moves from idea to commitment, it lives here.

---

## The framing: a workspace for the LLM

Lens isn't a chat UI with an inspector. It's a **window into the LLM's
workspace** — the same workspace the LLM operates in, that the user can
co-occupy and collaborate inside.

A workspace has:

- **One cwd** — every app in the workspace points at it (Shell, FileManager, future Editor/Browser/etc.)
- **One environment** — shell, env vars, runtime, language toolchain
- **One backend** — where the workspace physically lives (local subprocess, SSH host, Docker container, sandbox VFS)
- **A set of mounted scaffolds** — the apps available inside this workspace
- **Persistent state** — notes the LLM wrote, files it opened, commands it ran, decisions it took notes on
- **Two occupants** — the LLM and the user, both reading and writing the same surface

This is the unifying concept everything below derives from. Scaffolds,
backends, IPS, session persistence, bidirectional UI — they're all
primitives for *the workspace*, not standalone features.

The agent's contract stays the same regardless of where the workspace
lives. `shell_execute("ls")` works on the user's laptop, on a remote
SSH host, inside a Docker container, in CI. Where it runs is a
deployment decision; what it does is the agent's contract.

---

## In progress

### 1. Scaffold backend protocol — *where the workspace lives*

**Status:** approved · in progress
**Why:** the workspace's *location* should be a swappable concern, not
hardcoded into each scaffold. Today `Shell.execute` is glued to
`subprocess.Popen` — workspace = "wherever Python is running."

#### Phase 1 — Shell, two backends

Default: `SubprocessBackend` (today's behavior, identity refactor).
Lens defaults to `TauriShellBackend` for desktop deployments — gives us
native shell + permission allowlist + streaming.

- [ ] `egregore.core.context_scaffolds.builtins.shell_scaffold.backends.ShellBackend` protocol: `run(command, cwd, timeout) -> CommandResult`
- [ ] Extract existing subprocess code into `SubprocessBackend`
- [ ] `Shell.__init__(..., backend: Optional[ShellBackend] = None)` — defaults to `SubprocessBackend()` so existing usage is unchanged
- [ ] `Shell.execute` delegates to `self._backend.run(...)`; `state.command_history.append(...)` happens here, in one place
- [ ] Lens: `tauri-plugin-shell` in `Cargo.toml` + `capabilities/default.json` allowlist
- [ ] Lens: Rust command `lens_shell_run(command, cwd, timeout)` calling `tauri-plugin-shell`
- [ ] Lens: `TauriShellBackend` invoking that command via `app_handle`
- [ ] Lens: `_make_shell()` mounts `Shell(backend=TauriShellBackend(app_handle))`

#### Phase 2 — Streaming output

Live stdout/stderr in the user's terminal panel as the process runs.
Scaffold's `command_history.append(...)` still happens once on completion,
so the LLM view is unchanged.

- [ ] Rust command emits per-chunk events tagged with `command_id`
- [ ] Frontend Shell panel listens; transient buffer until final `CommandResult` lands
- [ ] Frontend reconciles buffer against `command_history` on snapshot

#### Phase 3 — Other backends (where else the workspace can live)

Each is a single-file backend; zero changes to scaffold or agent code.
This is the payoff of getting the protocol right.

- [ ] `SSHBackend` — workspace lives on a remote machine
- [ ] `DockerExecBackend` — workspace lives inside a container, sandboxed
- [ ] `KubectlExecBackend` — workspace lives in a pod, for ops/SRE agents
- [ ] `WSLBackend` — Windows host, WSL workspace (also unblocks Windows support)
- [ ] `MockBackend` — canned results for tests, no host shell required
- [ ] `RestrictedBackend` — wraps any backend with an allowlist regex

#### Phase 4 — Generalize the pattern

Once Shell proves the seam, lift it for other effectful scaffolds. Each
scaffold's "where it runs" becomes a backend.

- [ ] `FileManagerBackend` — local FS, S3, Git remote, SFTP, in-memory VFS for tests
- [ ] `InternalNotesBackend` — in-memory, persistent disk, vector store, cross-session sync
- [ ] (future) `BrowserBackend` — Playwright, Selenium, Tauri webview

#### Design constraints (don't violate these)

- **Protocol stays minimal.** v1 is `run(command, cwd, timeout) -> CommandResult`. Add streaming/env/working-dir-change semantics only when a second backend forces the real shape into view. Premature abstraction here is more expensive than late.
- **Document the contract once, freeze it.** `cwd` semantics, `timeout` semantics, blocking vs streaming — pick a shape that fits `SubprocessBackend`, document deviations per-backend, never bend the protocol to one backend's quirks.
- **The default backend has zero ergonomic cost.** `Shell()` with no args keeps working exactly as today.

---

### 2. AgentState as workspace state — *finishing the IPS circuit*

**Status:** half-wired · finish-the-circuit work
**Why:** the workspace needs a single source of truth for shared state.
`AgentState` (`egregore/core/agent/state.py`) is that source — it has a
canonical `cwd: Optional[str]` + a generic `store` dict with source
attribution. **Shell writes to it. FileManager doesn't read from it.**
When the user (or agent) `cd`'s in Shell, FileManager's tree drifts.

This is the proof that the IPS isn't decorative — scaffolds genuinely
share workspace state via it.

- [ ] `FileManagerScaffold` reads `self.agent.state.cwd` when available, falls back to `self.state.working_dir`
- [ ] Lens's snapshot serializer prefers `agent.state.cwd` over scaffold-local working_dir
- [ ] Document the convention in scaffold docstrings: **`agent.state.cwd` is workspace-level truth; scaffold-local is the override**
- [ ] Stretch: a `WorkspaceState` view on top of `AgentState` that exposes only the workspace-relevant fields (cwd, env, …) for clarity

---

### 3. Workspace persistence — *the workspace survives the app close*

**Status:** planned, depends on `Agent.from_session` round-trip
**Why:** an IDE workspace persists across launches. So should the LLM's.
Reopen Lens and the same scaffolds are mounted, the same notes are
there, the same files are open, the same shell history is available.

This is mostly a matter of finishing the existing `from_session` work in
the framework. Lens triggers it on app close + restore.

- [ ] Egregore: finish `Agent.from_session` round-trip (currently TODO in the framework)
- [ ] Egregore: schema versioning on `ContextSnapshot` so old workspaces survive framework upgrades
- [ ] Lens: persist scaffold mount selection + provider + per-scaffold opened state (open files in FileManager, viewport position in Shell, etc.)
- [ ] Lens: workspace selector — multiple named workspaces, like VS Code

---

### 4. Workspace declaration — *workspaces as configurable artifacts*

**Status:** planned
**Why:** today scaffolds are mounted imperatively in `lens/__init__.py`.
Once workspaces are real, you should be able to declare one in a config
file the way you'd declare a `devcontainer.json` or a `Dockerfile`.

```yaml
# .lens/workspace.yaml (illustrative)
name: egregore-dev
backend: tauri-shell           # or: ssh: user@host, docker: image
cwd: ~/Projects/egregore-v2
scaffolds:
  - shell
  - internal_notes
  - file_manager:
      linters: [pyright]
provider: openai:gpt-5.4
```

Workspaces become commit-able, shareable, reproducible.

- [ ] Workspace config schema (Pydantic model)
- [ ] `Workspace.load(path)` — Lens reads `.lens/workspace.yaml` if present
- [ ] Per-repo defaults check into git; user-level defaults in `~/.config/lens/`

---

## In progress (continued)

### 5. IDE-shaped workspace layout — *the surface matches the concept*

**Status:** v1 shipped · v2 deferred (drag/dock)
**Why:** "a workspace for agents and humans" is the thesis. The UI should
read as a workspace, not a chat client with side panels. Each scaffold
lives in the region that fits its shape — file manager on the left like
an explorer, terminal at the bottom, sidebar-shaped scaffolds on the right.

#### v1 (shipped)

- [x] CSS-grid layout: left / center (chat) / right / bottom + logs drawer
- [x] Each region toggleable from the topbar (`◧ Left  ◨ Right  ◓ Bottom  Logs`)
- [x] Each region resizable via drag gutter (mouse-drag, mouse-up commits)
- [x] Region visibility + sizes persisted to `localStorage["lens.layout"]`
- [x] Default scaffold-region map by type:
      `file_manager → left`, `shell → bottom`, `internal_notes / task_list → right`
- [x] Multiple scaffolds in same region stack vertically with PanelShell chrome
- [x] Inspector pulled out of the workspace grid entirely — it's a debugger view, not workspace content. Lives as a floating `InspectorWindow` toggleable from the topbar (separate "Inspector | Logs" toggle group).
- [x] Modal expand still works regardless of region

#### v2 (deferred)

- [ ] Drag-and-drop scaffolds between regions (DnD, drop zones, validation)
- [ ] Tabs within a region (multiple scaffolds, only one visible at a time)
- [ ] Bottom dock tab strip for Shell / Logs / task monitors: the layout model
      already supports bottom-region `tabSurfaceIds`, but the bottom dock chrome
      only renders the active `TileFrame`. Add visible switch/close affordances
      before relying on `placement: "tab"` for bottom surfaces.
- [ ] Inspector window: drag the title bar to move, drag corner to resize, dock to bottom/left/right
- [ ] Open Inspector in a separate Tauri window (true OS-level secondary window)
- [ ] Floating / detached scaffold panels (popout windows)
- [ ] User-defined region layouts (workspace presets — "coding", "research", "ops")

---

## Done

- [x] `data_manager.list_models(provider, include_deprecated, include_litellm)` — model dropdown sources from egregore, merges curated + LiteLLM catalog
- [x] `data_manager.refresh_catalog()` — public async refresh, called at Lens startup so newer models (gpt-5.x family) appear without waiting for the lazy trigger
- [x] Scaffold descriptions injected into agent system instructions (Lens-side via `LensAgent._compose_instructions`; framework lift TBD)
- [x] FileManager structured tree in snapshot (Lens-side workaround for `FileManagerScaffold.render` not auto-treeing)
- [x] Token usage in topbar (cumulative + last-turn delta from `agent.usage` and `agent.thread.current.usage`)
- [x] Bidirectional scaffold operations — `invoke_scaffold(type, op, params)` lets the user mutate scaffold state, LLM sees it on next turn
- [x] FileManager click-to-open: tree clicks call `file_manager.read({path})`, open files show inline content preview, `✕` calls `file_manager.close({path})`
- [x] Three-pane layout: chat / scaffolds / inspector, plus collapsible logs drawer; each scaffold expandable to modal
- [x] Frontend log bridge: Python `logging.Handler` forwards records to a "log" Tauri event; root + egregore + lens loggers hooked at module import
