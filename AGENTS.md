# AGENTS.md

Field manual for coding agents working in `egregore-lens` and reasoning
about its sibling runtime, `../egregore-v2`.

Never add `Co-Authored-By` lines or any Codex/AI attribution to git commits.

## North Star

This is not a chat app.

Egregore + Lens is an agentic operating environment:

- `egregore-v2` is the runtime substrate: PACT, agents, session runners,
  provider threads, scaffolds, tools, workflows, hooks/events, auxiliaries,
  storage, and execution semantics.
- `egregore-lens` is the inhabited workbench: desktop shell, surfaces,
  projects, agents, profiles, context explorer, marketplace/extensions,
  Action Board, and every affordance that lets a human inspect and steer the
  runtime.

The user is not merely sending messages. The user and agent are co-occupying
a durable workspace where files, shell, notes, tasks, memory, profiles,
auxiliary peers, branches, and workflows are live runtime material.

The sacred rule:

> Lens may project, organize, and control Egregore runtime state. Lens must not
> invent a second runtime.

## The Rabbit Hole

Read the system through these claims:

1. **The prompt is a DOM, not a log.** PACT is a structured, addressable,
   temporal context tree. Chat is one projection over that tree.
2. **Scaffolds are organs, not panels.** Shell, files, notes, and tasks are
   live context levers. They render into the prompt, expose operations, and
   mutate the next turn's cognitive substrate.
3. **A session is a runtime lane, not a selected tab.** A turn belongs to the
   `session_id` that started it. Switching Lens UI selection must never move
   or steal execution authority.
4. **Events are facts. Caches are shadows.** Runtime events, PACT traces,
   provider requests, scaffold mutations, and session artifacts are the
   source. UI rows and display caches are rebuildable projections.
5. **Profiles describe topology.** Provider/model/settings are only part of a
   profile. A profile also chooses instructions, scaffolds, auxiliary refs,
   execution policy, and the shape of cognition.
6. **Auxiliaries are internal cognitive functions.** Overseer, Context Pager,
   Tool Curator, and future peers are not "coworkers in a chat room." They are
   organs inside one distributed Egregore.
7. **Workflows are agency grammar.** Egregore workflows are not just DAGs.
   They preserve `>>` composition, decisions, loops, shared state, signatures,
   controllers, events, retries, and future distributed execution.
8. **Extensions are runtime-native surfaces.** A Lens extension should expose
   or coordinate real workspace/runtime state. If it needs persistent state,
   it must get a real store before it gets real product affordances.
9. **Action Board is the first work operating surface.** It is Lens's own
   task/action substrate, not Linear with nicer paint. It is where human work,
   agent work, schedule, project context, review gates, and background runs
   meet.

If a proposed change makes these claims less true, stop and rethink the layer.

## Truth Ladder

When debugging or designing, ask which layer is the truth:

```text
1. Egregore runtime semantics
   Agent, SessionRunner, PACT, ProviderThread, tools, scaffolds, workflows,
   hooks/events, auxiliaries.

2. Egregore durable artifacts
   PACT transaction traces, context history, provider requests/responses,
   session runner facts, future .pact files.

3. Lens bridge adapters
   pytauri/Electron IPC, SessionRuntime handle, LensAgent wrapper, event
   projection, profile projection.

4. Lens persistent product state
   Lens sessions metadata, profile presets, Action Board store, extension
   layout/pinning, UI event store.

5. Lens UI projections
   React state, chat rows, tool chips, context explorer panes, scaffold
   panels, board views, cached rows.

6. Prototypes
   HTML sketches and mock data. Useful for product feel; never authoritative.
```

Move down this ladder for presentation. Move up it for truth.

## Canonical Plan Map

Do not work from vibes alone. Check the relevant plan first.

### Lens Canon

- `docs/README.md` — public orientation for Lens as an agentic workspace suite.
- `docs/architecture.md` — current UI -> IPC -> bridge -> Egregore flow.
- `docs/runtime-model.md` — session/profile/scaffold/event/persistence model.
- `docs/egregore-primitives.md` — how PACT, session runners, scaffolds,
  profiles, auxiliaries, forks, and provider threads surface in Lens.
- `docs/contracts/00-index.md` — contract registry and prime law. Start here
  before touching workbench, plugin, chat, surface, navigation, rail, header,
  footer, wire, or lifecycle seams.
- `docs/contracts/*.md` — ratified contracts. Behavior that violates them is
  a bug; new load-bearing seams need a contract before implementation.
- `docs/action-board-extension-plan.md` — current Action Board plan. Treat
  this as canonical for the extension direction.
- `features.md` — committed roadmap and architecture decisions.
- `wishlist.md` — framework asks Lens has discovered while integrating.
- `DESIGN.md` — visual/design guidance.
- `prototypes/` — exploratory sketches only.

### Egregore Canon

In the sibling repo:

- `../egregore-v2/AGENTS.md` — framework repo rules and test expectations.
- `../egregore-v2/README.md` — prompt-as-DOM thesis.
- `../egregore-v2/docs/core-concepts/*.mdx` — public explanation of PACT,
  agents, messaging, providers, context management, and scheduling.
- `../egregore-v2/internal/plans/index.md` — active roadmap and plan index.
- `../egregore-v2/internal/plans/completed-plans.md` — completed work.

Deep-plan anchors:

- Session authority:
  `internal/plans/egregore-session-runner-authority-plan.md`
- Message queue:
  `internal/plans/session-runner-message-queue-plan.md`
- Native PACT storage:
  `internal/plans/pact-file-format/`
- Lens/session store alignment:
  `internal/plans/lens-session-store-plan.md`
- Peer/Overseer substrate:
  `internal/plans/root-overseer-peer-auxiliary-base-plan.md`
- Archive/event scaffolds:
  `internal/plans/archive-scaffold-plan.md`
- Workflow future:
  `internal/plans/emergent-workflow-engine-plan.md`
  and `internal/plans/graph-driven-execution.md`
- Validation gaps:
  `internal/plans/workflow-behavior-tests-plan.md`
  and `internal/plans/hook-behavior-tests-plan.md`

Older documents in `../egregore-v2/internal/docs/` can explain strategic
intent, but implementation should follow the active `internal/plans/` files.

## Layer Ownership

### Egregore v2 Owns

- `Agent`, `AgentSession`, `SessionRunner`, `SessionRunnerRegistry`.
- PACT/context tree, coordinates, selectors, render lifecycle, TTL, ODI,
  snapshots, traces, rewind, forkable storage, and future `.pact` format.
- Provider runtime: `ProviderThread`, message/content blocks, provider
  translation, usage/token accounting, model/provider capabilities.
- Tool loop: declarations, execution groups, tool/scaffold result pairing,
  retention, hooks, interruption, streaming orchestration.
- Scaffolds as context components: state, render, operation declarations,
  approval policies, notifications, viewport semantics.
- Workflows: `Sequence`, nodes, decisions, parallelism, loops, shared state,
  controllers, reporting, validation, and future Emergent runtime.
- Auxiliary runtime primitives: Root Overseer, PeerAuxiliary, Context Pager,
  Tool Curator, Retagger, archive/event scaffolds.
- Runtime-level event semantics.

If Lens wants to expose one of these and Egregore lacks the primitive, add a
framework ask to `wishlist.md` or implement the primitive in `egregore-v2`.
Do not make a permanent Lens-only runtime substitute.

### Egregore Lens Owns

- Desktop shell, Tauri/Electron hosts, pytauri bridge, Rust `shell_run`.
- React surfaces, layout tree, modes, pages, settings, marketplace,
  extension management, projects rail, agents page, context explorer windows.
- IPC facade and event subscription glue.
- Lens profile UX and projection into Egregore profile dictionaries.
- Lens session metadata, UI event cache, chat/surface projection caches, and
  app data path conventions.
- Scaffold UI counterparts and direct user operation affordances.
- Product-level extensions such as Action Board.
- Review gates, pinning/layout, connected app UX, and human-facing workflow
  affordances.

Lens may own product state that is not Egregore runtime state, such as Action
Board action items or extension layout. But if that state becomes model-visible
or execution-driving, it must enter Egregore through explicit runtime
primitives: scaffold/context contribution, workflow input, session queue item,
or event/archive surface.

## Core Invariants

Do not violate these:

1. **No split execution authority.** Egregore `SessionRunner` owns session
   execution. Lens `SessionRuntime` is a handle/adapter.
2. **No current-tab authority.** UI selection is not runtime ownership.
3. **No cache as context truth.** UI caches can hydrate UI, not model context,
   unless an Egregore plan explicitly blesses that path.
4. **No fake extensions.** Mock prototypes are fine in `prototypes/`; real
   extension affordances require persisted state and contribution wiring.
5. **No flattened chat model.** Visible chat rows are projections over PACT,
   provider/thread/session artifacts, and event rows.
6. **No scaffold-as-widget thinking.** User panel actions should mutate the
   Egregore scaffold through `invoke_scaffold`, not a parallel panel state.
7. **No profile mutation time travel.** Saved profiles are presets. Sessions
   keep applied snapshots/timelines.
8. **No auxiliary-as-normal-chat assumption.** Auxiliaries are subordinate
   runtime branches/functions with private substrate and explicit
   intervention channels.
9. **No workflow flattening.** Preserve Egregore workflow semantics:
   composition, signatures, loops, route decisions, shared state,
   controllers, hooks, retries, and event records.
10. **No prototype truth.** Prototype HTML can inspire interaction patterns;
    it cannot define data authority.

## Runtime Flow In Lens

The main path:

```text
React surface
  -> src/ports/*
  -> src/stores/*
  -> src/transport/bridge/*
  -> src/lib/ipc.ts
  -> pytauri or Electron invoke
  -> lens.bridge command registry
  -> bridge_parts/*
  -> LensAgent / SessionRuntime adapter
  -> egregore.Agent / SessionRunner
  -> PACT + scaffolds + tools + provider runtime
  -> events/artifacts
  -> Lens projection/cache/surfaces
```

Key frontend files:

- `src/app/App.tsx`
- `src/lib/ipc.ts`
- `src/ports/`
- `src/stores/`
- `src/transport/bridge/`
- `src/ui/workbench/`
- `src/ui/features/`
- `src/ui/scaffolds/index.ts`

Key backend files:

- `src-tauri/src/lib.rs`
- `src-tauri/src/main.rs`
- `electron/main.cjs`
- `electron/preload.cjs`
- `src-tauri/src-python/lens/bridge.py`
- `src-tauri/src-python/lens/electron_bridge.py`
- `src-tauri/src-python/lens/schemas.py`
- `src-tauri/src-python/lens/bridge_parts/session_runner.py`
- `src-tauri/src-python/lens/bridge_parts/sessions.py`
- `src-tauri/src-python/lens/bridge_parts/profiles.py`
- `src-tauri/src-python/lens/bridge_parts/scaffolds.py`
- `src-tauri/src-python/lens/bridge_parts/agents.py`
- `src-tauri/src-python/lens/agent_wrapper.py`
- `src-tauri/src-python/lens/runtime_registry.py`
- `src-tauri/src-python/lens/event_store.py`
- `src-tauri/src-python/lens/ui_cache.py`
- `src-tauri/src-python/lens/scaffold_cache.py`
- `src-tauri/src-python/lens/context_serializer.py`
- `src-tauri/src-python/lens/context_artifact_reader.py`

## Data And Storage

Lens data root:

```text
$LENS_DATA_HOME
$XDG_DATA_HOME/egregore-lens
~/.local/share/egregore-lens
```

Important Lens paths:

- `sessions/` — Lens/Egregore session directories, metadata, manifests,
  saved artifacts.
- `cache/session-events.sqlite3` — durable UI event stream.
- `cache/ui-cache.sqlite3` — projected UI rows.
- `cache/` — scaffold display cache payloads and patches.
- `profiles/`, `scaffold_profiles/`, `current/` — profile state.
- `logs/lens.log` — backend log.

Future direction from Egregore:

- `.pact` is the canonical PACT substrate, not compressed JSON.
- Python and Lens are consumers of Rust-owned PACT truth.
- Hot queries should hit indexes and compact records before hydrating full
  text.
- Legacy full-tree snapshot paths should not be preserved as new runtime
  architecture.

## IPC Rules

When adding/changing a Lens command:

1. Add/update Pydantic schema in `src-tauri/src-python/lens/schemas.py`.
2. Implement in a `bridge_parts/*.py` shard.
3. Register in `src-tauri/src-python/lens/commands/*.py`.
4. Add TypeScript function/types in `src/lib/ipc.ts`.
5. Route through a domain transport bridge, store adapter, and public port.

Events should carry ownership metadata:

- `session_id`
- `task_id`
- `sequence`
- `kind`
- `runtime_id`
- `actor_role`, when relevant

Long-running work must not block IPC. A send enqueues/starts work and returns
an id; token/tool/snapshot/session/turn-complete events tell the UI what
happened.

## Scaffolds Across The Boundary

Current Lens-known Egregore scaffolds:

- `shell`
- `file_manager`
- `internal_notes`
- `task_list`

To add scaffold-backed capability:

1. Decide whether the scaffold primitive belongs in `egregore-v2`.
2. Expose the scaffold/operations there if needed.
3. Register Lens metadata/config in
   `src-tauri/src-python/lens/bridge_parts/scaffolds.py`.
4. Add a React surface under `src/ui/scaffolds/`.
5. Register it in `src/ui/scaffolds/index.ts`.
6. Route user mutations through `invoke_scaffold`.

Viewport/history behavior should prefer reusable Egregore scaffold primitives
such as the planned `ViewportMixin`/`ArchiveScaffold` shapes, not bespoke Lens
pagination semantics that the model cannot see.

## Action Board: First Real Extension

Canonical plan: `docs/action-board-extension-plan.md`.

Action Board is Lens-owned product state, but it is designed to hand work to
Egregore intentionally.

It is:

- a persisted action item store,
- a staging area for unassigned captured/synced work,
- four projections over one store: List, Kanban, Calendar, Projects,
- a review gate for agent work,
- a bridge between human planning and background Egregore execution.

It is not:

- Linear,
- a mock kanban,
- an automatic agent runner,
- a replacement for Egregore workflows/session queues,
- a pile of React component state.

Initial fields and operations belong in Lens. Background execution should use
Egregore primitives:

- session runner queue,
- workflow inputs/runs,
- scaffold/context contribution,
- event/archive scaffolds,
- future Overseer/Context Pager routing.

Connected sources such as TickTick, Linear, Google Tasks, calendars, and notes
sync into local normalized action items. External systems may own their source
records; Lens owns local execution tags, project/session/repo links, review
state, run state, and logs.

Rule of thumb:

```text
Action item lifecycle/UI/store      -> Lens
Agent execution semantics           -> Egregore
Run/review/product policy bridge     -> Lens calling Egregore explicitly
```

## Extension Philosophy

Extensions should be surfaces over real substrate:

- If it views running frontend servers, it needs discovery/state for actual
  processes and URLs.
- If it offers notebooks, it needs a real notebook scaffold/surface boundary.
- If it shows agents/projects, it should project real session runners,
  saved agents, projects, and branches.
- If it offers software engineering mode, it should compose Graphify, agents,
  files, shell, Action Board, workflows, and review surfaces around real
  runtime state.
- If it orchestrates pipelines, it should sit over Egregore/Emergent workflow
  definitions and run records.
- If it views PowerPoint artifacts, it should inspect real generated/imported
  artifacts.
- If it offers design mode, it should be a themed mode/surface family over
  actual design artifacts and agent workflows.

## Where A Change Belongs

Use this split:

- PACT coordinates/selectors/traces/context history/retention/rewind:
  `egregore-v2`.
- Provider semantics/model capabilities/token accounting/provider routing:
  mostly `egregore-v2`; Lens may add UI and pseudo-provider UX.
- Tool loop/scaffold declarations/result pairing/hooks/events:
  `egregore-v2`.
- Session execution/queue/stop/continue/runner locks:
  `egregore-v2`, with Lens adapter updates.
- Desktop shell/pages/surfaces/layout/extension UI:
  `egregore-lens`.
- IPC/Tauri/Electron/app data/UI cache/windowing:
  `egregore-lens`.
- Profile UX/presets:
  Lens; runtime profile semantics belong in Egregore.
- Scaffold UI panels:
  Lens; scaffold state/operations/rendering belong in Egregore.
- Action Board store/views/sync/review UX:
  Lens; background agent execution substrate belongs in Egregore.
- Workflow pipeline surface:
  Lens UI over Egregore/Emergent workflow definitions and run records.

When uncertain, ask: "Would a headless Egregore runtime need this to be true?"
If yes, it belongs in Egregore. If no, ask: "Is this how a human sees or
steers the runtime?" If yes, it belongs in Lens.

## Commands

Lens:

```bash
npm run dev
npm run build
npm run tauri:dev
npm run electron:dev
npm run electron:start
python -m unittest discover src-tauri/src-python/lens/tests
```

Egregore:

```bash
poetry run pytest
make test-core
make test-providers
make test-unit
make test-integration
make test-functional
make test-e2e
make test-all
```

Run targeted checks first. For cross-repo changes, run the relevant Egregore
tests plus Lens build or Lens Python tests.

## Working Practices

- Use `rg`/`rg --files`.
- Preserve dirty worktree changes you did not make.
- This repo often contains active prototype and planning work; do not clean it
  up unless asked.
- Keep TypeScript wire types and Python Pydantic schemas aligned.
- Keep event payloads bounded; large truth belongs in artifacts/indexes and is
  projected/windowed into UI.
- Avoid "temporary" Lens runtime substitutes. They harden fast.
- Prefer small adapters over new abstractions unless a real boundary demands
  one.
- Before changing a contracted seam, read `docs/contracts/00-index.md` and the
  specific linked contract; update the contract/index in the same commit if
  behavior changes.
- Add tests around runtime/projection/schema/session/profile behavior.
- Do not commit generated caches: `__pycache__`, `.pytest_cache`, `dist`,
  `target`, local data dirs.

## Review Checklist

Before calling work done:

- Did I choose the right repo/layer?
- Did I read the relevant plan?
- Did I preserve Egregore as runtime authority?
- Did I avoid treating UI selection as execution ownership?
- Did runtime calls/events carry `session_id` and `task_id` where needed?
- Did I avoid turning a cache/prototype into source of truth?
- Did I keep Action Board/extension state real if I exposed real affordances?
- Did I preserve profile snapshot semantics?
- Did I run the smallest useful validation?


Launch subagents. Output only the modified or requested code block. Do not provide line-by-line explanations, setup guides, introductory, concluding remarks, or markdown commentary unless explicitly asked. Adopt an ultra-concise, high-density communication style.
