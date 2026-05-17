# Egregore Primitives In Lens

Lens is an agentic workspace suite built on Egregore's runtime substrate. The product ambition is not to wrap a model in chat chrome; it is to make human-agent work feel like a durable, inspectable operating environment where context, tools, files, shell, memory, profiles, and auxiliary peers are all first-class runtime state.

Egregore supplies the deeper substrate: a persistent context tree, typed PACT components, provider threads, scaffold operations, session runners, profiles, and auxiliary runtimes. Lens turns those primitives into a workspace the user can steer directly.

## Mental Model

Egregore treats an agent run as structured context plus a runtime loop, not as a flat transcript.

```text
User action or model output
  -> typed runtime event
  -> PACT/context mutation
  -> provider thread projection
  -> scaffold/tool operation results
  -> persisted session trace
  -> next render for model and UI
```

Lens sits around that loop. Chat, files, shell, notes, tasks, context explorer, profiles, and forks are different views over the same runtime lane.

## PACT And Context

PACT is Egregore's structured context substrate. It gives conversation and tool state a typed tree shape with persistent identity, selectors, history, and render behavior.

Important implications for Lens:

- Chat rows are a projection, not the source of truth. The source is Egregore's context/session artifacts plus Lens's durable UI event cache.
- Tool calls and scaffold calls are context components, not just logs. They can be rendered, inspected, retained, collapsed, or associated with turns.
- Context explorer surfaces inspect serialized PACT/context artifacts so a developer can reason about the prompt material the agent actually sees.
- Rewind/fork behavior is possible because context has stable nodes, snapshots, transaction traces, and branchable storage rather than only append-only text.
- PACT normalization and native Rust-backed store APIs in Egregore are part of the long-term boundary for scalable context persistence and branching.

Lens should therefore avoid inventing a parallel frontend-only conversation model. It should project Egregore state, let users inspect it, and route mutations back through runtime commands.

## Agents And Provider Threads

An Egregore `Agent` owns the model-facing runtime: provider selection, model settings, instructions, tool/scaffold exposure, context rendering, and persistence hooks. Lens wraps it with `LensAgent` to adapt desktop concerns.

`ProviderThread` is the provider-facing message stream. It is not identical to the Lens chat list:

- Provider threads carry requests, responses, tool-call blocks, and provider-specific artifacts.
- Lens rebuilds visible chat from Egregore provider/thread/session artifacts plus its event cache.
- Provider request counters, outbound AI request counters, retry behavior, and terminal status are runtime metadata that Lens shows in session lists and app chrome.

This distinction matters when a UI view looks stale: the fix is usually to route by `session_id`, inspect runtime events, or rebuild projection from artifacts, not to patch React state in isolation.

## Session Runners

A Lens session corresponds to an Egregore runtime lane. The process-local Lens `SessionRuntime` delegates execution authority to Egregore's `SessionRunner` when an agent is attached.

A runtime lane owns:

- active task and active turn identity,
- stop/continue state,
- event sequencing,
- hydration state,
- the async lock that prevents conflicting sends,
- the attached agent and profile snapshot.

The visible session in the frontend is only selection. Runtime-affecting commands must include `session_id` so background sends, stop requests, scaffold operations, replay, and autosave stay attached to the session that started them.

## Scaffolds As Operational Context

Scaffolds are live context components with state, render output, and `@operation` methods. They are not merely React panels.

Lens currently mounts these Egregore scaffolds by default:

| Scaffold | Runtime role | Lens role |
| --- | --- | --- |
| `shell` | Persistent command session with cwd and command history | Terminal surface and process-control seam through Rust `shell_run` |
| `file_manager` | Bounded active file context with read/edit/write operations and linter hooks | Visible file context, diffs, and code-edit surface |
| `internal_notes` | Durable working memory rendered into future turns | Notes panel and model memory surface |
| `task_list` | Structured plan state rendered into future turns | Planner/status surface |

State moves both ways:

```text
Model chooses operation -> Egregore scaffold method -> scaffold state -> prompt render + Lens snapshot
User edits surface     -> invoke_scaffold IPC       -> scaffold state -> Lens snapshot + next prompt
```

This bidirectionality is the core Lens idea. The user is not just chatting at the agent; the user can directly shape the context substrate the agent will inhabit on the next turn.

## Tools, Scaffold Calls, And The Loop

Egregore's tool loop can make provider-to-tool-to-provider hops within one user turn. Lens exposes settings such as `max_tool_hops`, `max_tool_executions`, call mode, reasoning options, and tool retention through profiles.

During a send:

1. Lens starts a background task and immediately returns a `task_id` to the UI.
2. Egregore renders context, calls the provider, and receives text/tool/scaffold requests.
3. Tool and scaffold results become typed context components.
4. Lens emits token, tool, snapshot, status, and turn-complete events with session/task ownership fields.
5. The session is autosaved and the UI cache/event stream are updated.

The UI should treat these events as runtime facts. It should route them by `session_id`, `task_id`, sequence, kind, and actor rather than by whichever tab happens to be visible.

## Profiles And Projection

Lens has user-facing profile surfaces, but Egregore owns the underlying profile concepts.

- Agent profiles choose provider/model, call mode, instructions, agent settings, scaffold profile, and auxiliary refs.
- Scaffold profiles choose mounted scaffolds, scaffold settings, and scaffold instruction profile text.
- Auxiliary profiles define peer runtimes such as overseers.

`src-tauri/src-python/lens/profile_projection.py` projects Lens profile bundles into Egregore profile dictionaries. Saved profiles are presets. Sessions keep applied profile snapshots so editing a preset does not silently rewrite historical conversations.

## Auxiliary Runtimes

Egregore supports auxiliary profiles for peer runtime roles. Lens currently surfaces these as auxiliary/overseer profiles in the marketplace/settings flows and can attach them through agent settings.

The important distinction is that auxiliaries are runtime participants, not static prompt snippets. Their profile can carry provider/model defaults, instructions, runtime kind, context mode, and concurrency behavior. Lens should expose them as part of the agent topology: main agent plus optional peer roles.

## Forking, Replay, And Continuation

Lens session metadata includes parent/branch/fork fields, and Egregore exposes PACT store fork primitives. The intended model is branchable runtime history:

- continue a stalled turn by replaying the latest authored user message that did not produce an assistant response,
- inspect where a message first appeared in context history,
- resolve rewind targets before or after a message node,
- fork at durable context/history boundaries rather than duplicating only a rendered chat list.

Not every branch/replay UI is final, but documentation and future features should preserve the boundary: branches should come from Egregore context/session history, while Lens provides navigation and projection.

## Lens Boundary

Lens should do three things well:

1. Host Egregore in a desktop process with reliable IPC, persistence locations, and process control.
2. Project Egregore runtime state into useful local UI surfaces.
3. Route user mutations back into Egregore primitives instead of creating disconnected UI-only state.

Egregore remains the runtime authority for context, tools, scaffolds, profiles, sessions, provider calls, and persistence semantics. Lens is the workbench that makes those runtime structures visible, navigable, and steerable.
