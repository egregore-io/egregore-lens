# Framework wishlist (Egregore)

Things Lens wants from Egregore. Items move out of this file *only* when a
Lens feature genuinely needs them. Speculative items stay here.

## Active needs (blocking Lens features)

- [ ] **Scaffold-state event firing** — verify Shell.execute, FileManager mutations, etc. actually update `scaffold.state` when called via the agent's tool path. Lens snapshots don't reflect tool invocations even though the assistant message clearly contains a tool call. (Open issue: see screenshot — Shell shows 0 commands after a `find` was invoked.)
- [ ] `agent.context.reset()` — clean API to wipe the active turn for "new conversation" button
- [ ] `Agent.from_session()` round-trip — required for app restart persistence
- [ ] Sqlite-backed `ContextHistory` or `LocalStorage` — JSON-per-snapshot will not scale

## Blocking Nexus history follow-up (2026-09-07)

- [ ] **Public bounded PACTBIN2 message writer/importer.** Installed pactree
  `ContextTree.from_file` reconstructs the ledger; `seal_staged` appends native
  transactions but still holds history-sized state. `open_extension_writer`
  cannot author message components and can replay the ledger during maintenance.
  Lens needs the existing PACT authority to support bounded append/import plus
  an atomic source-identity/checkpoint extension in the same transaction, so
  interrupted native-transcript recovery can deduplicate on reopen. No parallel
  Lens history store or format change is proposed. Until supported, the large
  existing-session recording guard remains and missing native history is not
  claimed recovered. See the September 7 Nexus PACTBIN2 repair plan and C28.

## Wanted (no blocking feature yet)

- [ ] Cleaner scaffold imports — `from egregore.scaffolds import Shell, InternalNotes, FileManager` (currently `from egregore.core.context_scaffolds.builtins.shell_scaffold import Shell` etc., split across three import paths). Lens hits this in `lens/__init__.py` scaffold registry.
- [ ] Public scaffold registry / discovery — `egregore.list_builtin_scaffolds()` returning `{id, label, description, factory}` so apps don't have to maintain their own registry.
- [ ] **`FileManagerScaffold.tree()` operation or auto-tree on render.** The scaffold ships with a `TreeGenerator` but never invokes it — `render()` only returns FileBlocks for explicitly opened files. So an empty FileManager renders as `[No files open]` to the LLM, missing the working-dir layout. Lens currently computes the tree client-side via `TreeGenerator(cwd)` at snapshot time as a workaround.
- [ ] **Auto-augment system instructions with mounted-scaffold descriptions.** Without it the LLM sees `<shell>` / `<internal_notes>` XML in its system block but no explanation of what they are or which tools mutate them. Lens does this in `LensAgent._compose_instructions` — would be cleaner as a framework feature so every consumer benefits.
- [ ] **Runtime `force` turn primitive.** Cancel/stop the active stream or task at a safe boundary, commit the partial context produced so far, then send the new user message from that committed context. This is distinct from `impose`, which preempts at the next yield without abandoning active work.
- [ ] `agent.events()` shape stabilization for UI consumers
- [ ] Per-message usage hook for token-cost UI
- [ ] Schema versioning on `ContextSnapshot` so old sessions survive framework upgrades
- [ ] Public `agent.context.tree()` returning the same shape as `context_serializer.serialize_context()`

## Bugs / smells observed while building Lens

- `Agent.__del__` cancels asyncio tasks — likely problematic in long-lived processes
- `asyncio.run` inside `ThreadPoolExecutor` in `agent.call(async_tools=True)` is a footgun
- Debug `print` statements in `MessageScheduler`, `context_registry`, PACT ops
- Silent `except: pass` in 25 files — need at least logged-with-context

## Done

- [x] `data_manager.list_models(provider=None, include_deprecated=False)` — needed for the model dropdown to source from Egregore instead of a hardcoded list.
- [x] `data_manager.list_models(include_litellm=True)` — merges hand-curated provider JSONs with the LiteLLM canonical catalog so fresh models (gpt-5.x family, claude-sonnet-4 variants, etc.) appear without waiting for someone to manually update `supported/<provider>/models.json`.
- [x] `data_manager.refresh_catalog()` — public async method to force-refresh the LiteLLM catalog at startup. The existing `_refresh_litellm_data()` was lazy and only fired during agent boot, so the catalog could be months stale before any UI ever saw it.
