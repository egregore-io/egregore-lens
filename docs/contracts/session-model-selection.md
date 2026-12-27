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

- `catalog`: validated July configured-prompt catalog, or `null`;
- `acpCatalog`: native configuration and display projection from a valid v1 catalog, when supplied;
- `nativeSwitch`: a pending or uncertain v1 configuration request, fenced to its runtime;
- `desired`: the user's current choice for a future submit;
- `reportedActive`: the last selection reported in a completed Nexus receipt
  from native acknowledgement.

Lens does not persist a server-side selection revision or infer native active
state from the requested value.

## Catalog and picker

### Closed model chip

`ChatProfileAddOnCapability` accepts an optional provider-neutral field:

```ts
presentation?: { label?: string; title: string; readOnly: boolean; catalogWarning?: string; selectionError?: string };
```

`ModelChip` displays the supplied human label and keeps the opaque ID for
selection. The provider's title describes the evidence. When the next-turn
choice differs, the title identifies both that choice and the available
current evidence. Only a response-reported observation from the bound live
runtime supports “Running”. Configuration, turn selection, and an applied
receipt each describe a different fact.

A response or turn observation identifies the model. If the same runtime's
catalog also supplies effort for that model, the title describes the effort
in a separate sentence as configured. A friendly name for an observation
must come from the observed runtime. A receipt name must also match the
receipt's catalog revision and adapter generation. When the catalog cannot
be matched to the owner, the chip uses the opaque model ID. A next-turn
choice uses the same label in the chip and its title.

`readOnly` renders a label with the supplied title and no dropdown or
switch action. A failed catalog read preserves any independently known
model label. The closed chip shows a warning icon whose safe, provider-supplied
reason is available on hover and keyboard focus. The warning belongs to the
current owner and clears on recovery. Loading and an absent model report
do not by themselves produce warnings. Providers omitting `presentation`
retain their existing chip and picker behavior.

A native catalog marked `native_model_configuration_unverified` offers no
switch choices even when selectors are advertised. Its read-only chip explains
on hover that model switching is disabled until verified for that agent.

If a catalog fetch fails transiently, the chip stays read-only with a
warning until another catalog fetch succeeds. An in-flight native choice
shows the selected model and effort without a status label or warning.
Failed or uncertain native mutations show only independently known model and
effort, without presenting the attempted choice as active.

### Installed Gateway v1

`GET /api/v1/sessions/:sessionId/models?agentId=:agentId` checks the exact
agent and session, then projects the native ACP configuration. At Nexus
`4afeb8506232`, the route is in `gateway/src/routes/api/v1/$.ts:276` and
the projection is called at line 300. The source types and projection are
in `gateway/src/server/acp/session.ts:33` and `:47`. The response contains
the following fields. Only `models` can be omitted at the top level.

| Field | Wire value |
| --- | --- |
| `version` | Integer literal `1`. |
| `binding` | Object with required nonempty strings `agentId`, `runtimeId`, `sessionId`. There is no adapter generation. |
| `backend` | `acp`, `headed`, or `unsupported`. |
| `revision` | Integer from 0 through 9007199254740991, inclusive. |
| `availability` | `available` when a model selector exists or native `models` is truthy, otherwise `unsupported`. |
| `reason` | `null` when available. Otherwise `headed_config_unsupported` for a headed backend or `native_model_catalog_unavailable`. |
| `configOptions` | Raw native configuration array. Defaults to `[]` when the native session has no such array. |
| `selectors` | Objects from `configOptions` with `category === "model"`, in native order. |
| `configured` | One object per selector. `configId` copies its `id` and `value` copies its `currentValue`. Missing native keys are omitted on the wire. Explicit nulls survive. |
| `models` | Optional native JSON passed through verbatim, including explicit `null`. The legacy native object carries `currentModelId` and `availableModels[]` with `modelId`, `name` and optional description. |
| `reportedActive` | Always `null`. Configured values alone cannot identify the model that produced a response. |
| `methods` | String array of offered native methods. An empty array offers no way to switch through this Gateway. |

Native options have a string `id` and `name`, plus optional nullable
`category`, `description`, and `_meta`. A `type: "select"` carries a
string `currentValue` and an `options` array. Entries have `value` and
`name`, with optional nullable `description` and `_meta`. Grouped entries
have `group`, `name`, `options`, and optional nullable `_meta`. Boolean
options carry `type: "boolean"` and a boolean `currentValue`. A reasoning
selector's choices and current effort live in `configOptions`. ACP defines
`thought_level` for this category. Gateway and Core fixtures also use the
category-less IDs `reasoning` and `effort`.

Native definitions and fixtures in the same Nexus revision:

- `core/crates/nexus-contracts/schema/acp-v1/schema.json:2964` (option),
  `:3065` (effort), `:3081` (choices), `:3132` (groups), `:3170` (select),
  and `:3193` (boolean).
- `gateway/src/routes/api/v1/sessionAcp.test.ts:10` and `:76` (grouped
  models, configured choice, and reasoning). Lens uses this source for
  `plugins/lens.nexus/tests/fixtures/session-model-catalog-acp.json`.
- `core/crates/nexus-agent/tests/acp_session_config.rs:1192` (effort) and
  `core/crates/nexus/tests/fixtures/model_reporting/native.json:156`
  (legacy native models).

The only model-changing method is `session/set_config_option`, using the
native config ID and value. `session/set_mode` changes mode and
`session/cancel` cancels. Legacy native models are read-only. The Gateway
requires configure authority for a setter. See `docs/rest-api.md:128`,
`:147`, and `:162` in Nexus.

The original v1 reader stored `catalog: null` and displayed this projection
read-only. The native configuration path below adds switching through the
methods advertised by the exact session. It never uses the workspace picker
or the July configured-prompt protocol as a fallback.

The readable catalog can name an observed model even with an empty
`methods` array. Lens uses an unambiguous name from the model selectors or
legacy native models and falls back to the observed ID if names conflict.

Headed Claude inherits the default native state with revision 0, null native
session, and no methods. Its model projection has empty configuration arrays
and omits `models`. A current model name or effort for this session needs a
separate daemon report. See `core/crates/nexus/src/daemon/pty_supervisor.rs:1523`,
`core/crates/nexus-pty/src/lib.rs:108`, and the headed case in
`gateway/src/routes/api/v1/sessionAcp.test.ts:125`.

### Current Gateway v1 compatibility (r8a)

At Nexus `d91b89e3`, `gateway/src/server/acp/session.ts` extends the same v1
projection. Lens accepts the current shape as well as the older null-report
shape above:

- `reportedActive` is null or native evidence with `kind` (`configured` or
  `responseReported`), nonempty `modelId` and `source`, a safe integer
  `observedAt`, and optional effort/native observation metadata. A report is
  not a configured-prompt apply receipt and cannot grant submit authority.
- `availability` also admits `unavailable`; `reason` is string or null.
- Headed catalogs may include `modelCatalog` (source and native model options,
  with effort choices), `modelSwitch` delivery facts and `reportedActiveReason`.
  The portable client retains those fields without treating a requested or
  sent switch as confirmation.

Both the portable Python client and renderer accept non-null reports and
continue to reject malformed report fields. The shared r8a source-shaped
fixture is `plugins/lens.nexus/tests/fixtures/session-model-catalog-r8a.json`.
This compatibility repair does not itself enable the v1 switching controls;
those remain subject to the native acknowledgement and exact-binding rules.

### Native v1 configuration

The shared picker uses only unambiguous choices from the exact v1 catalog.
For headed sessions, choices come from `modelCatalog.options` only when
`_nexus/session/queue_model_switch` is offered. For ACP, choices come from
model-category select options only when `session/set_config_option` is
offered. Legacy `availableModels` alone never grants a setter. Unavailable, unsupported, ambiguous or absent choices remain read-only. A
native `globalDefaultRisk` and its original `note` survive the Python
bridge unchanged, though per Operator's  decision the UI omits the
`/model` global-default warning from both the closed chip title and the open
model picker.

The shared model menu prefers the space above the composer, with native
collision fallback. Its search stays visible and the list shrinks to the
available height with its own scrollbar; the outer menu must not clip
unreachable model rows below the viewport.

Every native model row carries an opaque source-owned `catalogOffer`. The
shared picker forwards that exact row's value in `ModelSelection`, including
across a provider/profile rerender. Lens validates the offer against the
current exact binding, runtime, revision and offered model/config/efforts.
The offer also includes a native binding incarnation when supplied. A menu
displayed for an old runtime or native owner cannot select the same model ID
on a replacement binding. Missing or stale native offers are refused; global
workspace providers can omit the optional field and retain their existing
behavior.

`nexus.configure_model` captures Gateway, agent, session, runtime and catalog
revision. The portable `BoundSession.configure_model` refreshes the catalog,
checks that binding/revision, the captured optional `nativeBindingId`, and
the offered method/model/effort, then makes
one native JSON-RPC configuration call. The Gateway does not provide an
atomic revision compare-and-set: the read fence rejects stale UI choices,
while native dispatch still owns current binding and value validation.

A headed request queues the native model/optional offered effort. An ACP
request changes one exact model `configId`/value. It preserves the separate
native reasoning selector; the shared workspace effort defaults are never
sent as a second mutation. Neither route sends a prompt, changes a saved
Lens profile, or manufactures an atomic model-plus-prompt transaction.

The RPC result distinguishes `acknowledged`, `rejected`, and `unknown`, but
its error status alone does not prove provider refusal. The explicit local
pre-dispatch refusal (null method and code `-32602`) proves “Model change not
sent.” Generic JSON-RPC errors (including `-32602` with a method), transport
errors, and malformed replies remain unconfirmed unless stronger correlated
evidence is available. Unknown outcomes are never retried automatically, and
a pending or uncertain request blocks a duplicate choice in the same lane.

The picker binds a headed request only from the mutation's own validated
JSON-RPC result: `nativeRequest {bindingId, requestId, modelId, effort?}`.
The direct result's root and requested binding IDs must agree. Shared latest
requested/confirmed facts never establish ownership, even for the same model.
Native confirmation must match that owned binding/request ID, requested model
and explicit effort. A native owner change retires the old operation without
claiming success or replaying it; reused counters on a new owner cannot match.
Legacy replies without this correlation remain unconfirmed. When the direct
receipt arrives, Lens immediately reconciles matching terminal evidence
already retained in the current catalog; no extra read is required.

The daemon applies an idle switch immediately and queues a busy switch until
verified idle. Lens sends the choice once and shows the chosen model and
explicit effort while the request is pending.
In-flight choices stay locked against duplicate dispatch. The chosen values
are presentation only. Actual reported model and usage remain separate.

A failed or uncertain mutation returns the picker to independently known model
and effort. The composer shows a short, accessible reason beside the picker,
including in the open menu or phone sheet. The profile derives `selectionError`
from the current lane’s own switch facts. A new pick or confirmation clears
the previous notice. Dismissal, the next send or eight seconds also hide
the notice without changing the operation. A fresh report from the same
headed runtime can retire an uncertain request when its model and any
requested effort match. Compare against the report at selection, including
the native choice ID or unambiguous alias. A first mismatch establishes a new baseline. A later mismatch
shows the current value once, even after the earlier notice expires, and offers an explicit new attempt only
while the same offer is available. Partial sends stay fenced. No timer
retries a mutation. Local gesture errors belong to that lane and attempt.
Only safe, fixed messages reach the picker. An explicit pre-dispatch revision
refusal from `configure_model` or `configure_option` carries the optional
`refusalReason` value `catalog_changed` with rejected status, null method and
error code -32602. Lens asks the user to reopen the picker and never resends.

Internal outcome and retry fences remain distinct: an owned terminal
`notSent` fact, or an owned legacy `rejected` fact with `model_command_not_sent`,
allows an explicit new choice. If a sent step was already observed, an unsent
later step is unconfirmed and must not be retried. Only correlated refusal from
a native/provider producer establishes provider rejection.

ACP configured-state confirmation comes only from that setter's own native
`configOptions` response: a unique model selector whose actual config ID,
current value and offered choice match the request. It is returned as
`configured {configId, value}`. A newer shared catalog alone cannot settle
this caller's operation. Neither proof is accepted on rejected/unknown RPC
results, and a direct receipt from a different captured owner is unknown. Requested/sent facts and RPC
acknowledgement alone never confirm a switch or downgrade an already observed
native refusal or proven not-sent outcome, including on a late transport failure. ACP configuration is evidence
of configured state, not of a response using that model. Model observations
and configured-prompt apply receipts remain separate types. Late results
cannot replace a newer runtime or retire another request. While mounted,
confirmation shares at most twenty one-second catalog checks per exact binding
and pending request, across main/side seats and unmount/remount. An owned wait
continues at five-second intervals through long turns, with the ordinary budget
resuming after the wait. An unmounted request pauses its schedule and retains
its spent budget and pending operation across an ordinary pane release. Gateway,
agent/session, runtime and native-owner replacement retain their existing
invalidation fences. Reconnect and model-report revision changes refresh independently.
No confirmation read replays the mutation. Mounted exact conversations load the
catalog and continue those bounded confirmation reads even when focus belongs
to an adjacent inspector or another pane; keyboard focus grants no model
authority and is not a catalog readiness condition.

The automated tests cover native catalog admission, exact source/identity
fences, acknowledged/rejected/unknown classification, duplicate prevention,
late-runtime results, fresh confirmation and the real shared picker. Real
binary checks per harness/mode remain required before release; in particular,
agy switching stays unapproved until an operator-approved authenticated
private fixture verifies its native behavior. Unit fixtures are not that
verification.

### Native session options (non-model door)

The model picker carries a separate door for the current model's other
native options, shown under the model list: reasoning levels first (as a
discrete Effort slider), then any other non-model select such as an ACP mode (split
into a Permissions menu chip and, when offered, a Plan mode switch with a
composer plan bar). Model writability and option
writability are independent. A read-only model list (no offered model
choices, an unverified switch, a pending switch) never disables a writable
option, and a writable option never enables model switching. When the model
is read-only and at least one option is writable, the picker opens with the
model rows disabled and its read-only reason shown as text; with no writable
option the chip stays a closed label.

The slider has one stop per offered level, ranked without changing IDs.
Its track is wordless. The current label is available to assistive technology
and on interaction. A drag previews locally; only release on the same offer
can commit. Cancellation and disabled stops never dispatch. Arrow keys skip
disabled stops. The profile composer and profile settings use the same
control with their own options, never as substitutes for a session catalog.

- Headed catalogs (Codex app-server) offer per-model `efforts`; a level is
  sent through the existing native model door with that model's own offer.
  Claude's headed catalog reports no efforts, so the column says effort
  cannot be set from Lens.
- ACP catalogs offer each non-model `select` config option (for example
  `thought_level`, `mode`). Model selectors and booleans are excluded.
  `nexus.configure_option` captures Gateway, agent, session, runtime and
  catalog revision; the portable `BoundSession.configure_option` refreshes
  the catalog, requires backend `acp`, the advertised
  `session/set_config_option`, exactly one matching non-model select and an
  offered value, then makes one JSON-RPC call. Availability gates the two
  doors separately: `available` opens both, while the Gateway's model-only
  `unavailable`/`native_model_configuration_unverified` keeps the model door
  shut and leaves advertised non-model options writable. Every other
  unavailable or unsupported state keeps options read-only. Results classify as for model
  configuration; unknown outcomes are never retried.

Every displayed option carries an opaque offer identity: a catalog load
number that never repeats in the page, Gateway, exact agent/session, native
runtime, catalog revision, option ID and offered values. The load number
retires a rendered control across source changes that return to the same
wire tuple (Gateway A, B, then A again) and across ordinary reloads. Each
published catalog is also bound to the store source epoch it was read under:
an option is admitted only while that epoch is still the proven one
(connected, no pending replacement authority, roster read under it). A
same-Gateway operator or auth change therefore retires cached offers at the
switch itself, before any catalog re-read. Every async session-model
result passes one fence: catalog read success or failure, model reply
(success, rejection or transport failure) and option reply may change state
only while the source epoch they started under is still the proven one, and
every catalog write goes through the one stamped publication. A late result
from a retired viewer publishes nothing, leaves the newer viewer's catalog,
error state and offers untouched, and retires its own model operation
without claiming success or rejection; its outcome is reported as unknown
and never retried. A model switch begun under a retired viewer does not lock
the newer viewer's options.

All of these go through one admission rule, `admit(captured, current)`:
the captured proof (the source epoch a catalog was read, a switch began or a
request started under) must equal the current proof, and both must be
positive. A missing, null or pending proof never matches anything, not even
another missing proof. Admission points: catalog read success and failure,
model offer before dispatch, model reply (success, rejection, transport
failure) and its catalog, option offer before dispatch, the in-flight switch
lock on options, and option reply and its catalog. Nothing dispatches and
nothing publishes while proof is pending; a model choice retained from an
earlier viewer's catalog is refused before any RPC, like an option. Model
choice offers carry the same full identity as option offers, including the
per-read load stamp, and both are admitted by `admitOffer`, which requires
the clicked offer's own key in the current catalog and that catalog's read
epoch to pass `admit`. An identical re-read, under the same or another
viewer, therefore retires every earlier model and option control. The rendered control passes that offer with the pick, and admission
rechecks it against the current catalog. A control displayed for an earlier
runtime or revision cannot write to a replacement that reuses the same IDs;
it is refused with no IPC, and the current control issues at most one call.
The open "/" command list follows its input every frame while open, so a
floating pane moved by position alone carries the list with it.
A pending native model switch locks the options with that reason.

The visible reasoning row orders known IDs by level (including Low, Medium,
High, Extra High, Max), irrespective of the harness's array order. Unknown
levels follow in the order advertised. Sorting changes presentation only,
never the advertised choices, labels, selected ID, or native offer.

The closed chip names the current reasoning level after the model. Per
Operator's  decision, neither the closed chip tooltip (`presentation.title`)
nor the open model picker renders a global-default `/model` warning banner
(`choiceNote` was removed); only status warnings (`catalogWarning`) keep the
warning banner and chip icon.

### Unversioned configured-prompt catalog

Lens continues to accept the July shape with its top-level binding, adapter
generation and catalog revision. Only this shape supplies the authority for
the frozen prompt below. An explicit unknown version is a catalog read error.
A changed payload under the same runtime, adapter generation and revision
invalidates that catalog. Replays of the rejected generation retain the
fixed invalid-catalog warning. A valid new revision restores the catalog
and clears the warning.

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
- exposes only the provider-neutral, exact-bound native configuration door
  above; it contains no harness model discovery or direct terminal writes.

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
