# User action facts

Status: ENFORCED

Lens exposes user intent as a bounded, versioned fact stream. The stream is a
projection for consumers such as an LLM context adapter; it is not a second
execution runtime and does not itself inject anything into model context.

## Contract

`lens.user_action.v1` carries a stable `action_id`, `area`, `action`, `phase`,
timestamp, optional session/surface identity, a typed target, and bounded
JSON-safe details. Phases are `intent`, `started`, `succeeded`, `failed`, and
`cancelled`.

`subscribeUserActions` is the framework-neutral consumer door over a private,
module-owned event bus. Global DOM events are not accepted as action facts.
`useUserActionSubscription` is its React hook. Runtime or LLM adapters may
subscribe and decide whether a fact contributes to Egregore context; UI code
must never inject directly into a prompt.

Only explicit human-action boundaries call `emitUserAction` or
`runTrackedUserAction`. Generic async error handling, refreshes, hydration, and
background work do not synthesize human intent.

## Invariants

1. One execution attempt keeps one `action_id` from intent through exactly one
   terminal phase. A retry is a new attempt with a new id.
2. Confirmed durable mutations emit `started` and exactly one terminal phase.
3. Cancelled confirmations emit `cancelled` and perform no mutation.
4. Details are capped at 2 KiB and use a closed metadata-key allowlist. File
   contents, prompts, drafts, arbitrary labels, exception messages, and secrets
   never ride the fact. The complete fact is capped at 8 KiB.
5. Session and target identity are explicit when available; current UI
   selection is never inferred as execution authority.
6. Consumers subscribe through the canonical door. Forged global DOM events
   are ignored; the private bus is not a second runtime API.
7. Action facts describe human interaction. Runtime events, PACT, scaffolds,
   and durable stores remain authoritative for what actually happened.

## File editor application

Entering edit mode emits `file.edit` intent. Typing remains local. Cancelling
emits `cancelled`. Confirming Save routes one compare-and-set `edit_exact`
through Egregore's `file_manager` scaffold. The frontend `action_id` becomes
the stable PACT filesystem operation id; successful replay cannot execute the
write twice. `started` is followed by `succeeded` or `failed`. A disk-content
conflict blocks the mutation and emits `failed`.
