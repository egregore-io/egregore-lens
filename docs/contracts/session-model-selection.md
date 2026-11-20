# Session Model Selection Contract

Status: DEFINED (2026-07-23)
Tracker row: C33 in [00-index.md](./00-index.md)

## Decision

Lens reuses the shared chat `ModelChip` to select a model for one exact live
Nexus session. Lens owns desired UI state only. Nexus owns the target-supplied
catalog, native harness mechanics, validation, configured prompt admission,
and native acknowledgement.

The portable `lens_nexus.Nexus` client exposes two provider-neutral calls:

```python
catalog = await nexus.sessions.bind(agent_id, session_id).models()
receipt = await nexus.sessions.bind(agent_id, session_id).prompt(
    text,
    client_message_id=client_message_id,
    model_selection=selection,
)
```

Lens contains no Claude/Codex/OpenCode/Hermes model adapter, model list, native
apply command, or harness switch. The existing per-harness model authority
introduced at `88b3d82a` is superseded and must be removed.

## Identity and state

Selection state is keyed by all three canonical bindings:

1. canonical Gateway identity;
2. stable agent id; and
3. runtime session id.

Display name is never identity. A Gateway change, stable-id change, runtime
session replacement, or missing exact binding invalidates the cached catalog,
desired choice, and reported active choice. State is never migrated by name.

For each exact key Lens may store:

- `catalog`: latest target-returned catalog and revision;
- `desired`: the user's current choice for a future submit;
- `reportedActive`: the last selection reported in a completed Nexus receipt
  from native acknowledgement.

Lens does not persist a server-side selection revision or infer native active
state from the requested value.

## Catalog and picker

- `ChatProfileAddOnCapability.listModelGroups()` supplies a session-scoped
  catalog to the existing `ModelChip`.
- Chats without that capability keep the current global provider picker
  unchanged.
- Model identifiers and option values come only from the exact target session.
- The chat picker remains enabled while a turn is active because a changed
  choice applies only to a later prompt.
- Unknown, unavailable, malformed, stale, empty, or unsupported catalogs never
  become selectable UI.
- Lens may normalize target descriptors into existing `ProviderGroup` display
  types, but cannot add provider ids, model ids, or harness-specific behavior.

## Atomic submit

At submit, Lens freezes the current desired
`{catalogRevision, modelId, options, expectedSessionId, expectedRuntimeId,
expectedAdapterGeneration}` with the exact text and `clientMessageId`, then
makes **one** prompt call. The three expected-identity fields come directly
from the exact-session catalog and are never inferred or rewritten by Lens.
Lens does not call apply before or after prompt.

A later picker change cannot rewrite an already queued prompt. Two same-text
prompts remain distinct by `clientMessageId`; two runtime sessions cannot share
state or acknowledgement.

## Queue, failure, retry, and active truth

Durable queue acceptance and native configured-turn completion are different
boundaries:

- immediate queue acceptance may clear the composer according to existing
  chat behavior;
- it does not update `reportedActive` and is not native success;
- a proven rejection before native admission may restore/preserve the exact
  frozen draft or present a retry with valid correlation semantics;
- a generic failed durable command is not proof of that rejection. A lost ACK,
  timeout, or uncertain terminal preserves the original text, selection, and
  client identity for inspection; it cannot create a fresh-ID `retryDraft`;
- a claimed pre-admission apply rejection must prove zero native prompt
  submission. Error text or a synthetic fixture's error code does not establish
  that proof;
- a completed receipt updates `reportedActive` only from Nexus's
  `appliedModel` result, which itself comes from native acknowledgement;
- Lens observes the exact terminal receipt as a session-stream mutation bound
  by exact session and command identity, with caller-scoped client correlation;
  completed carries `result`, failed carries typed
  `error`, and neither may be reconstructed from the request;
- the requested selection is never treated as proof;
- `desired` remains until the user changes it, even when reported active is
  older or a queued prompt fails.

Handled acknowledgement uncertainty may consume only the captured submission,
never a newer draft or its attachments. It does not update `reportedActive` or
claim native acceptance. Reconnect may replay the existing pending identity;
validated terminal evidence retires that operation without enabling an automatic
new-ID retry. An already claimed model retry cannot roll back into another
actionable retry merely because its acknowledgement was lost. These are the
same delivery-evidence rules as C26, not a second model-delivery mechanism.
Authentication replacement revokes old actionable client claims while retaining
frozen selections for inspection. It does not clear desired/catalog/native model
state or let an old same-client-ID result settle the new caller's submission.

## Ownership boundary

Portable client:

- owns generic authenticated Gateway calls and wire models;
- imports no Lens integration package or harness module;
- contains no provider/model literals.

Lens Nexus integration backend:

- owns host authentication and bridge marshalling only;
- does not discover or apply models itself;
- exposes no renderer-callable apply command.

Lens UI:

- owns desired choice and failure/retry affordance;
- reuses `ModelChip` and existing chat contract;
- does not infer native success.

Nexus:

- owns exact-session catalog and configured prompt;
- owns all native headed adapters and admission locks;
- owns applied acknowledgement truth in the completed receipt.

## Enforcement gates

Promotion to ENFORCED requires:

1. same display name with different stable ids stays isolated;
2. one stable agent with two runtime sessions stays isolated;
3. Gateway switch invalidates state;
4. selection during an active turn applies only to later frozen prompts;
5. two same-text concurrent prompts cannot cross selection or receipt;
6. stale catalog/rebind fails before native mutation;
7. proven pre-admission apply rejection submits zero native prompt and preserves
   exact retry UX; generic failure/uncertainty cannot manufacture retry safety;
8. completed receipt, not queue acceptance/request echo, updates active state;
9. global provider picker behavior remains unchanged outside Nexus sessions;
10. portable client contains no hardcoded model ids or harness imports;
11. visible acceptance passes for every headed built-in Nexus reports
    selectable.

Automated gates 1–10 are exercised by the exact-lane runtime/resolver tests,
the shared composer and configured-submit suites, the portable Python boundary
tests, and `plugins/lens.nexus/ui/sessionModelAcceptance.test.ts`. The contract
remains **DEFINED** until gate 11 passes against the frozen headed Nexus
candidate; automated evidence alone must not promote it to ENFORCED.
