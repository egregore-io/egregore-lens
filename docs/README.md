# Egregore Lens Documentation

Egregore Lens is an agentic workspace suite for building, steering, and collaborating with AI agents.

It is not a chat wrapper. Lens gives agents a persistent workspace: shell, files, notes, tasks, profiles, auxiliary peers, and structured context all live together as runtime state. The user can inspect and edit that state directly, while the agent can act through the same surfaces.

The goal is to make agent work feel like a real coworking environment: durable, inspectable, steerable, and powerful enough to stand beside Codex and Claude Code, while exposing deeper control over context and runtime behavior.

This `/docs` tree is the public-facing orientation layer for Lens. Internal handoffs and implementation notes remain under `internal/docs` and `internal/plans`.

## Start Here

- [Egregore Primitives In Lens](egregore-primitives.md) explains the runtime substrate that makes Lens different: PACT, context history, provider threads, scaffolds, tools, profiles, auxiliaries, and forks.
- [Architecture](architecture.md) explains the runtime layers and how control flows from UI to agent.
- [Runtime Model](runtime-model.md) explains sessions, profiles, scaffolds, events, and persistence.
- [Workbench And Chat Rebuild](migration/workbench-chat-rebuild/01-architecture-target.md) is the multi-document migration plan for the better chat interface, reusable UI kit, docked/floating window multiplexer, and extension architecture.
- [Extensions](extensions.md) explains bundled extensions, extension surfaces, drawer/rail/header contributions, theming, and assistant patterns.
- [Action Board Assistant](action-board-assistant.md) documents the aided capture assistant profile, JSON contract, and extension integration pattern.
- [Development](development.md) explains setup, commands, data locations, and common debugging paths.

## What Lens Is

Lens is an agentic work suite, not a transcript with buttons around it. Its comparison class is Codex, Claude Code, and the emerging coworker-style IDE: software where humans and agents share a durable operating environment.

In Lens, the workspace is made of runtime surfaces the user and agent can both use:

- `shell` gives agents command execution with persistent cwd and visible history.
- `file_manager` gives agents bounded active file context and visible edits/diffs.
- `internal_notes` gives agents durable working memory across file closes and turns.
- `task_list` gives agents explicit multi-step plan state.
- profiles, auxiliaries, forks, and context explorer surfaces let the user shape the agent topology and inspect the runtime lane.

These are not disconnected UI widgets. They are Egregore context components and runtime artifacts that render into the model context, expose operations, persist across turns, and remain visible/mutable from the Lens UI.

## What Makes Lens Different

- PACT-backed structured context makes chats, tool calls, scaffold state, snapshots, and branches inspectable runtime artifacts rather than an append-only transcript.
- Live scaffolds make shell, files, notes, and tasks part of the agent's operating environment, not separate side panels.
- Auxiliary peers such as overseers are part of the runtime topology: profiles can describe a main agent plus peer roles instead of only provider/model settings.
- Context explorer, fork, and replay surfaces expose the lifecycle of prompt material, provider requests, runtime events, and branchable session history.
- Profiles capture workspace topology: provider, model, call mode, instructions, scaffold profile, runtime limits, and auxiliary attachments.

## How It Works

Lens combines a React workspace shell, a Tauri desktop host, a pytauri Python bridge, and the Egregore runtime from `../egregore-v2`.

## Repository Map

```text
.
├── src/                         React frontend, workbench, features, ports
│   ├── workbench/               Pane protocol, chrome, routing, layout frames
│   ├── stores/                  Frontend state/port adapters
│   ├── ports/                   Public frontend contracts
│   ├── features/                Chat, projects, explorer, context, app pages
│   ├── extensions/              Bundled extension installers and surfaces
│   ├── scaffolds/               Frontend scaffold surfaces and registry
│   ├── transport/bridge/        Renderer bridge boundary over IPC
│   ├── design/                  Shared primitives, patterns, foundations
│   ├── lib/                     IPC client, shared types/utilities
│   └── components/              Shared UI components
├── src-tauri/                   Tauri host, Rust extension, Python bridge package
│   ├── src/                     Rust entrypoints and `shell_run` pyfunction
│   ├── src-python/lens/         Python bridge, commands, LensAgent wrapper
│   ├── gen/                     Generated schemas
│   └── pyproject.toml           Python deps; Egregore path dependencies
├── scripts/                     Dev/build helpers for Tauri, Electron, packaging
├── internal/                    Internal plans, handoffs, prototypes
└── docs/                        This documentation
```

## Runtime Stack

```text
React UI
  -> ports/stores
  -> src/transport/bridge/*
  -> src/lib/ipc.ts
  -> Tauri invoke/events
  -> pytauri Commands registry
  -> lens.bridge / bridge_parts/*
  -> LensAgent wrapper
  -> egregore.Agent
  -> Egregore context tree + scaffolds + provider runtime
```

The Rust layer is intentionally thin. It boots Python through pytauri and exposes a `shell_run` pyfunction so Egregore's shell scaffold can execute child processes owned by the desktop app process tree.

## Current Default Workspace

Lens currently registers these built-in scaffolds in `src-tauri/src-python/lens/bridge_parts/scaffolds.py`:

| ID | Purpose |
| --- | --- |
| `shell` | Persistent shell session, cwd, command history, output viewport |
| `internal_notes` | Durable model working memory |
| `file_manager` | Active files, visible edits/diffs, optional linter hooks |
| `task_list` | Claude Code-style pending/in-progress/completed task tracker |

The default profile mounts all registered scaffolds so a fresh Lens session starts as a full workspace rather than a blank chat.
