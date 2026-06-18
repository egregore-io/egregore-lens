# Chat Simulator — Design Spec

> **Goal:** replay **real PACT conversations** into the live chat UI with **no Python backend**, so we can author/record conversations and test chat behavior (rendering, tool chips, components, reasoning, multi-turn virtualization, and the interactive affordances: copy/edit/branch/rewind/control-requests).
> **Non-goals:** running a real agent; testing Python; a bespoke conversation DSL (PACT is the format).

## Key finding — a "PACT conversation" is a `LensProjectionWindow`

`runtime.sessions.getPactStream(sessionId, …)` returns a **`LensProjectionWindow`** (`src/lib/types.ts`, `schema: "pact.stream.v1"`). Its `rows[]` are the display-shape rows the chat renders from:

```ts
{ row_id, session_id, seq, kind: "message" | "tool_call",
  payload: { message?: ChatMessage; tool_call?: ToolCallChip },
  created_at_ms, updated_at_ms }
```

That object **is** the recordable/authorable unit. There is no separate `pactree` TS type to model on the frontend — the projection window is the contract.

## The render seam (pure, frontend-only — verified)

```
getPactStream → LensProjectionWindow
  → chatRowsFromPactStream()         src/stores/session/sessions/displayShape/pactStreamRows.ts   (pure)
  → chatRowsToState()                src/stores/session/sessions/displayShape/chatRowCache.ts      (pure)
  → buildChatStream()                (messages + toolCalls + auxiliaries → ChatStreamRow[])
  → buildCodexTurns()                src/ui/features/chat/history/turnBuilder.ts                   (pure)
  → chatPortToContract()             src/ui/features/chat/lens-copilot/adapters/chatPortContract.ts
  → <LensChatHistory contract={…}>   the live renderer
```

**Reference implementation already in the repo:** `src/ui/workbench/AuxLaneSmokeHarness.tsx` builds a `LensProjectionWindow` via a `pactStream()` factory and serves it through a `createTestRuntime({ sessions: { getPactStream: … } })` override. The simulator is a generalization of this harness.

## Architecture

1. **Simulator runtime** — `createTestRuntime({ … overrides })` whose `sessions.getPactStream` returns the chosen PACT fixture (plus the minimal `profiles.getActive` / `sessions.*` overrides the smoke harness already demonstrates). `info.kind: "replay"` (the reserved enum value).
2. **PACT fixtures** — serialized `LensProjectionWindow` JSON, **recorded** from real sessions and/or hand-authored for edge cases. Stored under `tests/fixtures/pact/*.json`.
3. **Harness route** — `?chat-sim=<fixtureId>` in `src/app/App.tsx` mounts the real `ChatSurface` (inside the session providers) under the simulator runtime + fixture. Doubles as a **dev tool** (eyeball any conversation) and the **Playwright target**. Shares the same backend-free harness the non-chat FE tests need (one harness, two uses).

## Phase A — committed PACT hydration (proven; zero new infra)

The conversation renders **fully committed** (non-streaming): mount → `loadPactStreamChatRows` → the pure chain → `LensChatHistory`.

- **New code:** none structural — a fixture loader + the `?chat-sim` route + recorded fixtures. The pattern is proven by `AuxLaneSmokeHarness`.
- **Unblocks (tracker CHAT rows):** transcript rendering, tool-call group/expand/raw-payload, reasoning/thought folds, multi-turn **virtualization** (many turns), and the **interactive** affordances that act on already-committed rows (copy, tool-row menus, aux-bubble inspect, rewind/branch button *enablement*).
- **NOT in Phase A — `lens.component` registry rendering.** `chatRowsFromPactStream` accepts only `message`/`tool_call` rows; components are stored separately from **live AG-UI CUSTOM `lens.component` events** (keyed by `pact_id`, via `addAguiComponent`). To cover components in Phase A, the fixture needs a **component sidecar** that preloads the component store; otherwise component rendering lands in Phase B.

## Phase B — streamed PACT replay (follow-on; new pieces)

To get token-by-token streaming (and cover the path that broke after the cutover), replay the PACT as AG-UI frames on `agui:<sid>`:

- **Injection seam (corrected):** the live readers subscribe by calling **`nativeListen(...)` directly**, NOT through `runtime.events`. `useSessionRuntimeEventSubscriptions` listens on `nativeListen(aguiChannel(sessionId))` (`:145`) and `useGlobalAguiBridge` on `nativeListen(GLOBAL_AGUI_CHANNEL)` (`:30`) — `runtime/transports/nativeEvents.ts`, a no-op outside Tauri. **A sim-runtime `events` override does NOT reach them.**
- **New code:** (1) `pactRowToAguiFrames(row) → BaseEvent[]` re-emitter (message → `RUN_STARTED`/`TEXT_MESSAGE_*`/`RUN_FINISHED`; tool → `TOOL_CALL_*`; component → `CUSTOM lens.component`); (2) a **`nativeListen` test dispatcher** — an in-memory emit in `nativeEvents.ts` the player pumps frames through, for the per-session `agui:<sid>` **and** the global `agui` channel. (Cleaner long-term alternative: route both readers through `runtime.events.listen` so the runtime owns the AG-UI seam — a refactor of the live path, riskier, defer.) `onRunFinish` still calls `refreshFromPact`, so Phase A's `getPactStream` fixture is a prerequisite.
- **Unblocks:** live streaming, stick-to-bottom at the 50-row threshold, reasoning bracket arriving live, `lens.component` rendering (CUSTOM events), `RUN_FINISHED` PACT-commit, run-error rendering, queued-message + stop, **and control-requests** (see below).
- **Gap:** no `pactRowToAguiFrames`, no `nativeListen` test dispatcher, no `createReplayRuntime`; `"replay"` kind reserved but unbuilt.

## Fixture strategy — record real PACT (the authentic source)

- **Record:** add a tiny capture (a dev command or a one-liner that JSON-stringifies a live `getPactStream` response) → save under `tests/fixtures/pact/<name>.json`. These are **golden** conversations straight from the real backend — immune to hand-authoring drift.
- **Author:** for edge cases (error turns, huge transcripts, exotic components) hand-write a `LensProjectionWindow` following the `AuxLaneSmokeHarness` template.
- A fixture is valid for **both** phases: Phase A reads it via `getPactStream`; Phase B also derives the AG-UI frame sequence from it.

## Test layers

- **jsdom component (vitest):** mount `ChatSurface`/`LensChatHistory` under the sim runtime + a fixture; assert rows/turns render. Extends the existing `createStaticLensCopilotContract` tests with real PACT data. Fast.
- **Playwright behavior:** load `?chat-sim=<fixture>`; assert the transcript + drive interactions (expand tool, open component, rewind, answer a control-request) + assert `window.__lensInteractions`. The behavior tier the tracker's CHAT rows depend on.

## Open decisions / risks

- **Control-requests (corrected):** they do NOT use `events.onSessionEvent`. They are **global AG-UI CUSTOM `control.request` / `control.resolved` facts on the `agui` channel**, consumed by `useGlobalAguiBridge`; answering a card calls `runtime.chat.respondControl` (`controlRequests.ts:176`). So the sim's `nativeListen` dispatcher must feed the **global** channel, and the sim runtime must stub `chat.respondControl` (and can emit the matching `control.resolved` to close the card).
- **User-send in streamed mode:** in Phase B, a test that *sends* a message needs the sim runtime's `chat.sendMessage` to trigger the next scripted assistant run. Decide: fixtures are turn-indexed and `sendMessage` advances to the next turn.
- **Fixture drift (corrected):** a `schema` assertion is NOT enough — `chatRowsFromPactStream` **silently skips** malformed rows (`if (!rowId || !kind || !payload) return;`), so a drifted fixture can render a partial/empty transcript while still passing schema. The loader/test must assert **row counts** (N input rows → N `ChatUiRow`s, zero silent drops) plus key per-row fields, so drift fails loudly.

## Phased task list

**Phase A**
- [ ] `createSimulatorRuntime(fixture)` wrapper over `createTestRuntime` (kind `"replay"`); unit-test it returns the fixture from `getPactStream`.
- [ ] `?chat-sim=<id>` route in `App.tsx` mounting `ChatSurface` under it.
- [ ] Record 2-3 real PACT fixtures (simple turn, tool-call turn, multi-turn) → `tests/fixtures/pact/`.
- [ ] jsdom test: each fixture renders the expected turns/chips, with a **row-count assertion** (input rows == rendered rows, no silent drops). Components are Phase B unless a component sidecar is added.
- [ ] Playwright test: `?chat-sim` renders + an interaction (tool expand) works.

**Phase B**
- [ ] `pactRowToAguiFrames(row)` re-emitter + unit tests (mirror `aguiReader.test.ts`).
- [ ] **`nativeListen` test dispatcher** — in-memory emit in `nativeEvents.ts` for `agui:<sid>` + global `agui`; the player pumps frames through it (a sim `events` override does NOT reach the readers).
- [ ] `chat.sendMessage` plays the next turn (instant | streamed); `chat.respondControl` stub + emit `control.resolved`.
- [ ] Playwright: streamed render + stick-to-bottom + `RUN_FINISHED` commit + run-error + answer a control-request.
