# Nexus Python Client Boundary Contract

Status: ENFORCED (2026-07-22)
Tracker row: C32 in [00-index.md](./00-index.md)
Design:
[Nexus Plugin SDK-Shaped Internals](../superpowers/specs/nexus-plugin-sdk-shaped-internals-design.md)

## Decision

The bundled Nexus plugin contains two Python packages with a one-way
dependency:

```text
lens_nexus_plugin -> lens_nexus -> Nexus Gateway
```

`lens_nexus` is a portable, async-first Nexus service client and the incubator
for the future `egregore.nexus` package. `lens_nexus_plugin` is the Lens
integration built on that client.

## Portable package ownership

### Gateway-only recording ownership (2026-10-06)

The Nexus plugin may persist bounded, viewer-scoped display copies in its own
storage directory. C28 defines agent-lane hydration and reconciliation. Recording
reads, native cursors and live observations continue to use the Gateway client.
A display copy confers no input, queue or recording authority.

#### Plain agent-hook observations (2026-10-10)

The forward hook path records `nexus.recording.hook.v1`, not a fabricated
processing handoff. Its exact version-1 payload contains the Gateway/agent/session
binding, configured callback `generation`, and an `event` with protocol
`nexus.agent-hook/v1`, `invocationId`, exact agent/runtime/session binding and
`document: {kind, data}`. The source observes output before the volatile Core
append; the observation does not prove that Core stored anything or completed
a turn. No Core receipt, prepared-result digest or source cursor is invented.

Lens accepts an inline `payload.event` or the unchanged chunk manifest plus
Gateway-verified `entry.hook`. Gateway owns native fragment order/digest checking;
Lens validates the event, exact binding, portable JSON and schema without native
I/O. Internal `nexus.recording.hook.chunk.v1` fragments are not viewport rows.
The whole source document, empty values and metadata remain available to the
recording/log readers under a distinct `nexus-hook:v1:` evidence identity.
This includes read-only `kind: "compaction"` observations in inline and
Gateway-expanded hook records. Dedicated compaction documents require a
non-empty string `operationId` and a `phase` of `started`, `ended` or `cleared`.
Legacy `thinking` records retain their existing replay rules. In saved-history
replay, a keyed `cleared` removes the matching compaction marker and prevents
a later `ended` for the same operation from rendering a success marker.
 excludes raw saved records from the conversation transcript entirely;
it does not remove or rewrite those records. No tool-success, queue, activity or
input/control state is inferred. Old source-evidence and processing records
remain explicitly supported reads, never adopted as the new write target.

Hook service health is exactly `{version: 1, mode: "hook", binding, state, error}`;
it has no destination field. `configured`, `waiting`, `active` and `stopped`
require null error; stopped remains visible. `retryable`, `terminal` and
`unavailable` require a 1–80-character lowercase/underscore public error code.
Health is not native commit evidence; invalid health cannot hide verified history.
Existing Gateway authentication and input/control paths remain unchanged, with
no local writer or history fallback. Source tests do not certify installation,
live hook delivery, complete capture, or restart recovery.

Enforcement: `lens_nexus_plugin/tests/test_gateway_recording_hook.py` and
`ui/recordingEvidenceHook.test.tsx`, alongside the existing source/processing
reader regressions.

#### Direct optional processing evidence (2026-10-10)

The earlier processing producer is a configured Gateway-owned direct destination,
not an SDK event subscriber. After the authoritative Core disposition, Gateway
hands the exact original/resolved processing document to the separate PACT
integration. Generic handoff acceptance is not a native commit; optional
recording failure cannot hold or replay the main agent write/delivery. Lens
neither starts that process nor owns its recovery.

Lens reads both explicitly versioned historical `nexus.recording.evidence.v1`
and new `nexus.recording.processing.v1` entries through the same authenticated,
exact-session SDK history resource. New entries retain the processing work and
generation, full runtime binding, original document, resolved document, actual
Core disposition and destination identity. They do not manufacture the old
source/boot/cursor envelope. A chunked native manifest remains unchanged in
`entry.record`; Gateway supplies its checked reconstruction separately in
`entry.processing`. Lens never reads native chunks or files itself.

Producer compatibility follows the frozen generic
`processing.producers.v1.json` at `c61d407849225b6345a680ad43b34febdecf326e`.
A plan requires `text` (string), `entries` (list), or both; every present field
validates independently. Both are content-editable only with exact presence
preserved. Tool `id` is any portable string, including empty/whitespace/control
content, not a Nexus authority token; optional `tool` must be a string when
present. Tool id/name/status, Claude `content` and all other metadata remain
read-only. Only the existing `title`/`input`/`output` mask is editable, without
adding or dropping those fields. Turn-end accepts portable metadata entirely
read-only, with no inferred outcome. `handlerApplied` remains strictly boolean;
false requires unchanged original/resolved documents. Exact Nexus identities,
portable-number/depth limits and neutral inline/chunked evidence remain gated.
The recorder's handoff/read gates and Lens page validator share these rules;
hash-pinned producer-fixture tests do not certify installed or live activation.

Direct health is separate from native commit evidence. A `mode:direct` status
contains version 1, the exact binding, destination identity/generation, state
and error. Service-owned `configured`, `waiting` and `active` with null error
are not subscriber pauses and do not assert native completion. `stopped` stays
visible; `retryable`, `terminal` and `unavailable` require a bounded public error
code. Invalid health cannot claim readiness or hide successfully read history.

This is an additive reader contract, not proof of installation or Core hook
attachment. Existing histories are not rewritten/adopted. Input/control and
read authentication remain unchanged. The prepared-result digest is
not interpreted as a PACT receipt, provider success or permission to send input.

The recording read path is `lens_nexus_plugin -> egregore.nexus -> Gateway`.
Gateway supervises the separately packaged PACT recorder. Lens loads the
bundled Python SDK lazily for exact-session history/status reads. The build
uses the locked Nexus Git archive of `sdk/python/src` and `sdk/python/LICENSE`
from the sibling repository or `LENS_BUNDLE_NEXUS_SDK_ZIP`. Packaging verifies
the source commit, content digest and imports in the bundled interpreter. Older
installations without that module can use `egregore_nexus`. The SDK's
`egregore` namespace alone does not enable the Chat runtime. Missing SDK,
Gateway configuration, scoped bearer, unsupported endpoints, or recorder health
produce visible unavailability, never local recording or local-history fallback.
`LENS_NEXUS_RECORDING_MODE` is retired: unset, `local`, and other stale values
cannot select another path. Backend status reports only `recordingMode: gateway`.
The renderer rejects missing/unsupported recording capability before issuing a
history request, while live observation and input/control remain independent.
Unavailable recording must not suppress subsequent live rows or turn/queue
state. Non-evidence rows retain live-aggregate provenance metadata; no
session-level indicator is shown for it (removed 2026-11-21), and message bodies
and tool names are unaltered. Raw saved evidence has no conversation row or
count; legacy renderer keys return no content for cached rows.
This source change does not install packages, activate a service, move data,
migrate existing history, or change send/steer/interrupt/queue controls.

The integration never constructs `PactRecorder`, accesses `host.pact` or the
sessions space, or imports `artifact_reader`. The manifest declares no PACT
engine provision, recording data space or local PACT event capability. Neither
the roster nor the UI starts a local recording subscription. Artifact-group
reads are explicitly unavailable until Gateway defines that resource; failures
are surfaced through the plugin failure door, not interpreted as empty history.

Each SDK read captures the canonical Gateway URL, its bearer, stable agent id,
and exact session id. Credentials stay backend-only. The bridge argument includes
`expectedGatewayUrl`, `agentId`, and `sessionId`; display name is presentation.
The SDK checks exact response binding headers/body and uses bounded HTTP pages.
The adapter discards results when Gateway/auth changes during a read. Renderer
reads are fenced by Gateway/auth epoch and exact lane, including pagination.

Roster reads explicitly request `includeOffline=true`. A durable offline
agent retains its stable agent id and exact session for saved-history and
session lookup after restart; absence from the online-only roster is not proof
that this binding was removed. Presence does not grant live control authority:
active-agent inventory still filters offline members, and history entry still
requires the exact Gateway, agent and session binding.

The Agents rail, directory and dashboard count only agent candidates. Exclude
human and service kinds, human IDs, human harnesses and system-tier rows.
A missing or literal `other` harness needs a concrete agent harness on the
same node, agent and session. Preserve named custom harnesses and offline agents.
Channel membership, history and identity administration retain the full roster.

History and recording health are independent: a stopped/error/gap writer does
not hide committed evidence. Mounted exact lanes poll bounded history/status
every two seconds after the prior read finishes; released/disposed lanes stop.
No local `nexus:pact` event is required for Gateway durability refresh.
Explicit session entry/Retry history refreshes backend capability before
verifying the selected runtime and reading history. A recovered capability
restarts mounted-lane polling without an unrelated roster event. This check
cannot redirect the captured lane to another Gateway or survive disposal/auth
replacement; ordinary two-second polling does not refresh the whole roster.

#### Read authentication and failure recovery (2026-10-06 correction)

The Lens backend obtains a separate recording-read credential through existing
Gateway authentication endpoints. The generic SDK remains bearer-only. This
credential is held in process memory, never renderer state, generic plugin
storage, or the bearer used for input/control. Its exact scopes are
`message:read` and `agent:read`; inherited identity tier grants no additional
scope. Read readiness must not mark the composer write-authenticated.

Existing exact-scoped bearer or human-cookie/CSRF authority exchanges through
`POST /api/v1/auth/tokens`. Rejection stays visible: there is no anonymous or
operator-bootstrap fallback from a denied exchange. Configured credentials with
missing or foreign provenance likewise cannot authorize unsigned bootstrap.
Only absent (`None`) credential material is unsigned; configured empty or
malformed material is an error. Gateway token-management dispatch must reject
unresolved explicit credentials before local-operator fallback. Automatic
exchange must not be activated with a Gateway that lacks this guard.

Unsigned bootstrap is restricted to the already-selected trusted local Gateway
from normal configuration/discovery. Loopback alone is not identity proof.
Credential-free `GET /api/login` must attest local/local-operator mode and an
identity; credential-free `GET /api/v1/whoami` must match its name/project and
local-operator human identity. Only then may the backend request the two read
scopes at `/api/v1/auth/operator-token` using that returned identity. All calls
remain on the captured canonical endpoint, reject redirects, and revalidate the
Gateway selection/auth generation before accepting results. An arbitrary server
returning these markers is not a new trust source.

The access lifetime is fifteen minutes and the requested refresh lifetime is
one hour. The refresh deadline is fixed for the family; an access token issued
near that deadline can remain valid for up to fifteen minutes after it. Refresh
is single-flight, rotates both secrets, and preserves the exact read scopes.
An old refresh secret is consumed before sending; ambiguous
failure never replays it. Explicit recovery must revalidate original authority
before obtaining another family, not widen scope or replay commands. Mint
admission is bounded to eight attempts per rolling hour per backend process,
including stale/ambiguous attempts. Discarded results are not server revocation;
unused orphan families expire at the server, and process restart resets the
local admission budget. No persistent credential store is introduced.

Compatibility is explicit: a supplied generic read-only bearer lacking mint
authority cannot be exchanged automatically. Denial requires authentication
through the supported authority rather than passing broad or unverified scopes
to the recording reader. Ordinary input/control credential handling is unchanged.

A failed history read pauses automatic durable polling only for its current
mounted lane/source generation, with one notification per incident and a
retained inline error. Other lanes, verified rows, live observation and controls
continue. Successful explicit Retry revalidates source/runtime and resumes
polling; stale completions cannot pause a successor or clear its loading state.
These correction requirements do not certify host activation or provisioning.

Enforcement: `lens_nexus_plugin/tests/test_gateway_recording.py` (actual generic
SDK with fake HTTP, no native dependency) and `ui/gatewayRecording.test.tsx`
(projection, exact scope, polling lifecycle, stale response, immutable identity).
The authentication correction is covered by `tests/test_recording_auth.py` in
that plugin package; `ui/runtimeHistoryPollingFailure.test.ts` covers the
lane-specific pause, shared-error ownership and explicit recovery controls.
SDK tests require the SDK on the test interpreter's import path; no
production fallback or runtime dependency installation is performed.

`lens_nexus` may own only:

- canonical Gateway discovery and explicit Gateway configuration;
- authentication material and request construction;
- typed HTTP and WebSocket transports;
- Nexus wire/domain models and typed service errors;
- resource clients for identities, members, agents, threads, messages,
  sessions, and events;
- stable session targeting and bounded correlation/replay state.

The package may depend on the Python standard library, its HTTP/WebSocket
libraries, and its own modules. It must be importable and usable without
constructing a Lens backend host.

## Integration package ownership

### Local operator connection (2026-11-20)

A fresh Lens profile may connect without a password to its selected local
Gateway using the Gateway's operator-token API. Loopback is necessary but is
not authentication: unsigned `/api/login` must report local/local-operator
mode and unsigned `/api/v1/whoami` must agree on the human operator identity
and project before bootstrap. The operator name comes from Gateway, never an
inherited agent identity or a renderer-supplied name.

Automatic control authentication applies only when no explicit credential
material is configured. Empty, malformed, foreign or rejected credentials
never trigger unsigned bootstrap. Nonlocal mode retains the sign-in path.
Requests stay on the selected canonical Gateway, refuse redirects and ambient
HTTP credentials, and revalidate source/auth ownership before accepting a
reply. No native message or control command is automatically replayed.

The control credential lives in backend memory and is separate from the
recording-read family. It uses explicit messaging/control scopes, not an
administrative wildcard. Refresh is single-flight and rotates both secrets;
an ambiguous refresh is not replayed. Expired or retired credentials cannot
advertise sending readiness. Source or explicit-auth replacement retires the
old control authority. Neither token nor refresh secret crosses into renderer
state, plugin interop results, diagnostic messages or persistent plugin storage.

The requested scopes are `message:read`, `message:send`, `agent:read`,
`agent:configure`, `agent:lifecycle`, `agent:launch`, `thread:read`,
`thread:write` and `search:read`. `agent:launch` authorizes
`POST /api/v1/agents`. The separate `agent:lifecycle` scope covers kill,
evict and delete through `DELETE /api/v1/agents/:id`. The credential
excludes `admin:*`. Operations
requiring other scopes remain subject to Gateway denial; this is not an
administrative bootstrap. Access lifetime is fifteen minutes, refresh-family
lifetime one hour, with a separate eight-mints-per-hour process budget.
Status may expose the proven local operator name/project while current control
authority is ready, together with the opaque `sourceGeneration` admission
witness. These are presentation and fencing facts, not renderer credentials.
The first-boot UI waits for status and skips the password wizard only when
current connected/write-authenticated local-operator proof is present.

### Lifecycle source-generation admission witness
`status` and `login` return the backend's current opaque `sourceGeneration`
witness so the renderer can bind confirmation consent and roster freshness to
one concrete Gateway/credential incarnation — including across same-Gateway
explicit sign-ins where the Gateway URL and public operator fields do not
change. Explicit `login()` rotates `_session_source_generation` before
installing replacement credentials (`nexus_human` / `nexus_csrf`), and tracks
in-flight sign-ins (`_login_in_progress`). Agent lifecycle mutations
(`kill_agent`, `evict_agent`, `delete_agent`) enforce a dispatch-boundary guard
alongside captured Gateway URL and HTTP auth headers right before outbound
`DELETE /api/v1/agents/:id` dispatch (with no awaits between the final check
and HTTP dispatch), refusing any request whose sign-in is in progress or whose
`sourceGeneration`, Gateway, or operator no longer matches the captured
admission witness.

For exact-session retirement, `lens_nexus` preserves HTTP `4xx` status codes and
parsed nested/flat `error_code` values in `_get` without invalidating Gateway
health. `is_session_not_retained_error` matches strictly HTTP `410` with
`code == "session_not_retained"` (never generic `404`, `502`, or uncoded text),
and `queue_snapshot` / `submission_recovery` return typed
`sessionNotRetained: true` with `retiredReason: "session_not_retained"` fenced
by `sourceGeneration` so the renderer can retire only that exact
`(gateway, agentId, sessionId)` lane without marking Nexus offline.

Recording reads retain their independent `message:read` and `agent:read`
credentials and cannot enable sending. This connection path does not change
Gateway policy, grant source-management authority, or replace authentication
for remote Gateways.

`lens_nexus_plugin` owns:

- Lens `BackendHost` registration and bridge request/response schemas;
- plugin storage, sign-in affordances, and renderer-facing status;
- Lens event and transcript projections;
- read-only Gateway recording evidence presentation and viewport policy,
  never recording ownership or native history access;
- terminal attachment and subprocess lifecycle;
- harness-specific model, command, and presentation policy.

## Invariants

1. `lens_nexus` never imports `lens`, `lens_nexus_plugin`, PACT/Pactree,
   pytauri, terminal-process helpers, renderer projections, or harness-policy
   modules.
2. `lens_nexus_plugin` may import `lens_nexus`; the reverse dependency is a
   contract failure.
3. Portable models describe Nexus wire or domain values. Lens invoke argument
   wrappers and renderer result shapes remain in the integration package.
4. Every service call uses the Gateway boundary. Neither package opens a Nexus
   database directly.
5. A bound session uses the canonical Gateway plus stable agent id and expected
   session id. Display name alone is never execution authority.
6. Moving code across this boundary must preserve existing command names, JSON
   aliases, authentication, typed failures, replay, queue, and session-binding
   behavior.
7. The plugin manifest points at the integration package. No permanent
   compatibility re-export may disguise a reversed dependency.
8. PACTBIN2 and terminal failures remain independent from ordinary Gateway
   client operations.

### Lane working-state ownership
On local restore a bare run bracket around a delivery receipt cannot start
the working indicator. When the observed queue reports no active turn and
there is no live activity, a replayed start provides no evidence of work.
This rule applies independently of the launcher environment. Restored messages
still populate the transcript.

Once an exact session has a stamped native owner/revision observation, that
observation owns both directions of the lane's working state. Accepted
`verifiedIdle` clears it even without assistant text or a `RUN_FINISHED`;
a newer `nativeOpen` starts it again. Bare run brackets and legacy activity
corrections cannot reopen or finish that owned lane or invalidate its native
activity read. Unknown/unavailable evidence does not imply idle, and stale or
foreign observations remain rejected. A delayed "no active turn" steer refusal
settles that operation, not the current stamped lane's activity. Ownerless peers
keep their existing run brackets and refusal correction. A completed tool alone
is not a turn-end signal. This controls the
working indicator only; row settlement and input/control authority stay with
their existing owners. An exact local offline roster entry with a confirmed
stopped runtime or no match in a complete fleet suppresses the composer's
working indicator without settling a turn or changing queue authority.

While that observation is only `unknown`, a roster entry for the same exact
session that is `busy` with `turnActive: true` also counts as a running turn,
for the working line, Stop and the Agent Brief. `verifiedIdle` always outranks
the roster. From Send until that turn is reported, an open chat shows a
"Working" cue that offers no Stop. A newer turn end, a failed or cancelled
send, a lost Gateway, a needed sign-in or a quiet Nexus retires the cue.

### Weekly allowance notifications

`nexus.notify_quota` receives a provider, a threshold message and a stable event
ID from the Lens usage monitor. Agent notices use fixed inclusive remaining
allowance steps of 50, 25, 10 and 5 percent, independently of the dashboard's
configurable coloring thresholds. Each account retains the highest crossed
step and weekly window in SQLite across refreshes and Lens restarts. A first
reading below several steps emits only the lowest current step; recovering
above it never re-arms a step already crossed during that window.

Countdown text, observation time and second-level reset timestamp drift do not
create an event. A known period rolls only after a quota observation reaches
its anchored reset and the provider reports a later reset beyond the poll interval; a briefly
missing reset does not prove a new period. Initially undated observations use
a persisted seven-day fallback that requires a post-boundary observation;
wall-clock passage alone cannot reuse a cached reading as a new crossing.
Learning an actual reset within that interval preserves crossing history.
Owner retirement still removes the retired login's marks.

The v3 upgrade preserves legacy pending IDs and acknowledged crossings. The
frozen countdown bounds the original issue time; a later retry cannot move it.
Exact observations/history identify eligible origins, excluding observations
already replaced before every feasible issue time. Revision is an upper bound
on polls (other writes also increment it), so coalesced histories are treated
as incomplete rather than assuming the latest surviving reading was original.

The one-time policy for irretrievably ambiguous rounded boundaries favors no
duplicate: treat that boundary as already covered by the existing event, keep
its UUID/text if pending, and stay silent if acknowledged. This can omit that
one boundary notice on upgrade when its original precision was lost; deeper
steps still notify. Demonstrably above-boundary origins do not consume a later
true crossing. Legacy custom warnings proven above 50% are retired. Retained
attempt/observation times anchor undated legacy windows before another poll can
replace that evidence.

An unacknowledged crossing keeps its exact ID/text through retries and recovery;
it represents the crossing, not a new current reading. A deeper new step or a
new weekly window supersedes it. Acknowledged crossings never re-arm on recovery.
The plugin uses its captured local Gateway and
write credentials to read the current member roster. It addresses each online
or busy agent on the subscription’s harness by stable agent ID. OpenCode Go
and GLM use the OpenCode harness. The portable messages client posts to
`/api/v1/notifications` with source `lens.usage` and an idempotency key derived
from the event, provider and recipient. Lens marks delivery complete after
the Gateway acknowledges every target with a message ID. A missing target,
changed Gateway authority or partial delivery leaves the event pending.

## Enforcement

### Agent-launch options (2026-09-15)

The existing `nexus.agent_launch` adapter uses authenticated `POST /api/v1/agents`
for Claude, Codex, Antigravity (`agy`), OpenCode and Hermes. It preserves explicit `headless` mode and the optional
`initialPrompt` string through the Gateway's strict schema to `admin.spawn`.
An omitted mode retains the daemon's headed default. Project and display role
remain Lens metadata written after launch, not new runtime authority. There is
no direct-store fallback, mode downgrade, second prompt submission, or automatic
retry when the Gateway rejects a launch. Older Gateways require an update before
using these options; a response is not proof of native turn completion.

The regression and rollout evidence is tracked in
[the launch-options plan](../superpowers/plans/2026-09-15-nexus-agent-launch-options.md).

C32 is enforced by:

- `plugins/lens.nexus/tests/test_package_boundaries.py`, which scans the
  portable import graph and rejects integration-owned source files;
- `plugins/lens.nexus/tests/test_client.py`, which imports and exercises
  `Nexus` without a Lens host;
- `plugins/lens.nexus/tests/test_sdk_parity.py`, which freezes the extracted
  fake-Gateway route surface;
- `src-tauri/src-python/lens/plugin/tests/test_plugin_host.py`, which loads the
  real manifest and asserts the exact registered command set;
- the complete Lens Nexus Python, renderer, typecheck, schema, and production
  build gates.

## Out of scope

- publishing `egregore.nexus`;
- changing Gateway or daemon behavior;
- model selection and command-affordance behavior;
- changing PACTBIN2 or terminal semantics.

### Local terminal identity exception (C18, )

Terminal attach is local daemon work, independent of Gateway availability.
The existing daemon-backed, read-only Nexus CLI resolves local agent/runtime
identity without a second store owner or Gateway request. The terminal adapter
bounds its response and execution time and preserves existing caller credentials.
It never uses a name-based revive command. C18 defines its local-origin fence,
exact runtime checks and authenticated UDS stream. No Gateway read/write or
recording authority follows from this local terminal capability.

## Terminal control requests

For local requests on a global-lane Gateway the authenticated snapshot
(`GET /api/v1/permissions`) supersedes the per-session watch eligibility below.
The plugin projects one `hook_requests_global` snapshot on connection and after
members/events `permissions` invalidations or a lane gap. Never infer a grant
from the event. Backend-issued per-offer witnesses bind answers to the same
authenticated source and exact current request. Peer lanes and older Gateways
retain the following legacy watch protocol.

The Python client binds the authenticated Gateway session and validates ACP request, settlement and snapshot envelopes (`session/request_permission` and `elicitation/create` including `mode: "form"` `requestedSchema` payloads, failing closed when an explicit inner `params.sessionId` conflicts with the outer lane session). The plugin owns watches (auto-watching live `agy` and `claude` lanes on the authenticated Gateway, and live `codex` lanes only with exact headed app-server transport evidence: the snapshot's runtime row with the same `agentId` and `runtimeId` equal to the member's `sessionId` must be active, live and carry `transport: "codex-appserver"` or the fresh headed combination `harness: "codex"` and `transport: "pty"`; a headless `acp`, missing, inactive, offline or mismatched row grants no background watch because headless Codex ACP approvals are brokered by AcpEngine. The fleet store reads that evidence on each roster refresh from `GET /api/v1/runtimes` through the `runtimes` command, bound to the same `expectedGatewayUrl` (and recovery viewer) as members and threads, capped at 512 rows; a failed or malformed read yields no rows, so codex lanes get no background watch while mounted lanes still watch. Mounted lanes are strictly prioritized over background auto-watches at the 64-watch capacity ceiling) and forwards validated frames over the declared hook-requests event capability. A stream gap, disconnect or retired binding clears its pending requests. Reconnect requires a fresh snapshot. An HTTP snapshot is a standalone read.

A reply names the watch, Gateway, agent, session, runtime, stream incarnation, offer sequence, request and method. The adapter verifies the live backend-observed offer identity (`runtimeId`, `streamIncarnation`, `offerSeq`) before admitting a reply and again before recording any post-await receipt, so a stale reply from an earlier incarnation or sequence can neither dispatch against nor retire a replacement offer sharing the same `requestId`. A terminal-first conflict (`409 already_settled`) supplies the winning receipt, and HTTP `503` (`persistence_failed` or `request_detached`) resolves that single matching offer as `delivery_unknown` ("Check the terminal") without corrupting other queued or replacement requests. Permission bodies, form schemas, and form answers stay out of transcript recording and persistent UI state and are scrubbed on settlement.

Gateway owns per-agent Auto-approve, including its default ON policy. Lens
reads and changes the local agent policy only through operator GET/PUT
`/api/v1/agents/:agentId/permissions/auto-approve`. The settings switch
binds to the authenticated source revision and rereads after a reset.
An unavailable policy is not a grant. Lens never approves from a local set.
A forbidden global snapshot is logged and surfaced, never treated as a
legacy Gateway. Scoped rules retain their separate evidence requirements.

The Gateway settles a Codex question as `expired` with `resolvedBy: "timeout"`
when it can attribute the dismissal to Codex's timer. This attribution requires
the same tracker to cover the full interval from ask to settlement with no
meaningful key input. When the question resolves in Codex and the cause is
unknown, the Gateway emits `dismissed` with `resolvedBy: "native"`. Consumers
accept unrecognized resolution source strings and present them neutrally.
Other forms and permissions with native or unrecognized sources get a
non-actionable settled notice.

A settlement can include `nativeEvidence` with boolean `trackerContinuous`,
nullable booleans `keyInputAfterAsk` and `emptyAnswers`, and finite, nonnegative
`elapsedMs`. A `null` key observation means typing evidence was unavailable.
`emptyAnswers: null` means answers were not reported. `emptyAnswers: true`
means the reported answers were empty. Focus, mouse and terminal protocol
replies do not count as key input. Consumers ignore a malformed evidence object
and retain the settlement. Evidence is diagnostic and never changes the
settlement or authorizes a reply.

A timed-out or neutrally resolved Codex form can keep its displayed question
heading and a bounded in-memory form projection for the
[late-answer card](./chat-pane-binding.md#lane-control-requests). The projection
carries field IDs, labels, option values and labels, secrecy flags and the
structure needed to render the fields. It drops defaults, descriptions, raw
schema and answer content. A late answer uses the ordinary message path and
leaves the settled request intact.

### Workbench attention
The main workbench activates providers declaring `events:hook-requests`
without requiring a rendered plugin surface. This declaration enables one
optional `ctx.waitingAgentRequests.bind` source and one optional
`ctx.waitingAgentRequests.bindHealth` source per activation. The host
admits each source after the activation checks and retires its projection
and responders with the activation. On desktop, status discovery starts alongside listener registration.
The authenticated roster read requires the identified Gateway. Hook watches
and permission publication still require a registered listener.
Roster presence values reporting that a lane is waiting for input keep an
otherwise eligible background watch active.

For agent health (`bindHealth`), Nexus projects visible non-human roster
members only when the store's roster matches its current viewer/Gateway
(`rosterEpoch === sourceEpoch` and no replacement authority announced) and
presence reports a setup/sign-in screen
(`needs_setup`, `setup_required`, `needs_login`, `login_required`,
`needs_sign_in` → `"setup"`) or a live agent not reading input (`unreachable`,
`not_responding`, `unresponsive` → `"unreachable"`). Plain `offline` and
internal `egregore` members are excluded. Each `(gatewayUrl, agentId, kind)`
alert retains the first-seen `sinceMs` timestamp while that state persists,
clears immediately when a replacement authority is announced, the member
recovers, or the Gateway disconnects, and offers a read-only `open` action
(omitted when `sessionId` is missing/blank) that revalidates current authority,
live alert presence, and exact `(agentId, sessionId)` before opening that
agent's own session lane (without claiming to open the terminal directly or
answering on the user's behalf).

The Nexus hook store remains the authority for the frontend's live offers.
The in-lane composer and the global attention source share the same
permission and elicitation adapters, including URL elicitations. Submission
from every seat verifies the same live offer before dispatch. The attention
snapshot includes pending offers only. A settlement from Lens, the terminal,
or policy removes the request from the toast, Projects counts, and agent
waiting indicators as soon as the watch applies it. Reconnect rebuilds from
an authoritative snapshot and keeps at most one display entry per live offer.
The attention surfaces show elapsed wait. The Gateway owns any deadline.

Nexus supplies Lens project attribution from the approval-rule offer when
present. Other offers carry the request's exact Gateway and agent ID for the
host's runtime-link lookup. The roster project is a Nexus namespace. Lane
opening uses the approval-rule project or the Lens project matched by the host.

Context previews use bounded, exact-lane history where it is available to
the current viewer. Untimestamped saved records are labeled as recent context.
Missing steps or messages are omitted. A context preview
never supplies identity, routing authority, or approval rule evidence.

## Lens-owned approval rules

The authenticated Gateway is responsible for attesting the project, stable tool identity and complete executable action for each eligible permission request via the optional top-level `ruleContext` (`projectId`, `toolId`, optional `mcpServer`/`mcpTool`, `actionDigest`, `provenance: "native_hook" | "native_acp"`). The Gateway may omit `ruleContext` (for example on PTY-detected `agy` prompts); Lens preserves its absence and never fabricates it from display text. Requests without verifiable evidence require an operator decision. Display titles, chat navigation, terminal text and partial tool inputs cannot authorize a rule.

The operator can authorize an exact match for one Gateway, operator identity, agent, harness, project, tool and action. A match can select a single currently offered one-time allow option. Other requests remain pending. The plugin checks its current authenticated session, live request and enabled rule before sending the same structured Gateway response used for a manual decision.

Only a confirmed first-winner response can create a rule or mark an automatic answer as successful. A terminal-first conflict belongs to the winning responder. An uncertain delivery stays uncertain. Lens persists the authorized selectors and bounded usage receipts in the plugin's private store. It excludes prompt bodies and form answers. Switching off or deleting a rule prevents subsequent matches.

### Untimed requests (no-timer fix)

A request carries both `deadlineMs` and `deadlineAtMs`, or neither (absent or `null`). One with neither is untimed: it waits until it is answered, with no countdown and no automatic expiry in Lens. A one-sided pair, or a value that is not a non-negative safe integer, is refused at the wire by both the TypeScript reader (`readHookRequest` returns `null`) and the Python model (`_Open` raises a `ValueError`). The plugin never guesses a missing half.

Untimed requests stay eligible for approval rules. A rule use still needs a bounded claim window, because the one-shot usage receipt and the in-memory attempt both expire by it. For an untimed request only, that window is `createdAtMs + 10 minutes`. It applies to automatic rule answers alone: it never limits a manual answer and is never shown as a countdown. It is anchored to the request's own creation time, so every re-offer of the same request gets the same window and the receipt-pruning floor keeps holding. An untimed request older than the window is answered by hand. Timed requests keep their own `deadlineAtMs` as the window.

### Idle Gateway transport loss
The plugin's shared topic WebSocket reports a local `gateway_connection`
signal with its exact `gatewayUrl` and `state: disconnected` when a connection
attempt fails or an unstopped stream ends, even without application messages.
Intentional reader shutdown emits no loss signal. Existing heartbeat and
reconnect backoff own transport liveness; no additional frontend polling is
introduced.

The backend fences callbacks by the active reader instance and Gateway/auth
source generation. Reuse requires the same source generation. The frontend
ignores foreign or malformed loss signals; a matching signal requests the
existing singleflight status read. A socket failure alone never marks the
Gateway offline, authorizes writes, or retires a viewer. Confirmed status
continues through the existing retained-view outage/recovery path, preserving
channels, lane messages and unsent drafts without submitting them.

Enforcement: topic socket EOF and real isolated loopback disconnect tests,
reader replacement/auth-generation gates, store status-confirmation controls,
and mounted idle-loss/draft/recovery checks.

### Agent job-role metadata merge patch
`nexus.set_agent_job_role` addresses an agent strictly by durable `agentId`
and writes a narrow recursive merge patch to `PATCH /api/v1/agents/:agentId/metadata`:
`{"metadata": {"role": "<roleId>"}}` to assign or
`{"metadata": {"role": null}}` to clear. Lens never fetches and
rewrites the full metadata bag, so sibling metadata keys (including launch
tags under `metadata.lens.*`) are preserved by the daemon's recursive merge. Pairing requires a Gateway
build that forwards recursive metadata merges (do not ship this Lens write
shape against an older replacement-semantics Gateway). Enforcement:
`test_agent_job_role.py`, `jobRolesSettings.test.ts`,
`AgentDetailsPeek.test.tsx`, `RailSection.contextMenu.test.tsx`, and
`runtime.test.ts`.

### Operator runtime lifecycle
A successful status read only confirms retrieval. A terminal failed command
must surface through the host error notification with the requested action,
target and safe reason. The busy reason covers a turn or prompt holding input.
An HTTP success must never imply the agent restarted.

`AgentsResource.submit_lifecycle` and `AgentsResource.lifecycle_status` (exposed
through `nexus.agent_lifecycle_submit` and `nexus.agent_lifecycle_status`)
implement Nexus's exact-target operator lifecycle contract (`POST
/api/v1/agents/:agentId/lifecycle` with strict `{sessionId, action}` JSON body,
optional bounded `Idempotency-Key` header, and HTTP `202` generic receipt; `GET
/api/v1/agents/:agentId/lifecycle/:commandId?sessionId=...` with exact target
validation and `extra="forbid"` bounded `RuntimeLifecycleStatus`). Both commands
and `status.agentLifecycleAuthorized` fail closed unless the requester is proved
to be a human Admin principal with absent `agentId`, consistent dotted
`entityKind` (`local.human`/`external.human`/`trusted.human` or bare `human`),
and `agent:lifecycle` or `admin:*` scope (via verified local-operator control
credentials or `/api/v1/whoami`), enforce captured
Gateway/operator/`sourceGeneration` zero-await dispatch fences, preserve
`supervisionReport`, `stoppedAt`, `incarnation`, and `incarnationRevision` on
fleet and live WebSocket runtime rows (retaining stopped rows by default), and
strictly validate optional `reboundIncarnation` (forbidden on `stop`) and
`memory` (`process_tree_rss` available or bounded unavailable reason, never
fabricating zero bytes). Enforcement: `test_agent_lifecycle.py`,
`agentLifecycle.test.ts`, and `RailSection.lifecycle.test.tsx`.
The rail clears a failed command on a fresh canonical idle or turn transition, a newer in-context receipt on that lane, or explicit dismissal of that exact failure. Lens logs the clearing reason and command ID.

## First chat

A pending Nexus activation reserves the landing page for the greeting.
Projects is the fallback when Nexus is disabled or activation fails. The
project list waits for discovery. A cancelled automatic sign-in keeps the
draft, stops automatic delivery and offers Sign in or Choose another.

Why a message got no answer is read in one place (`readRefusal`) and said in one
sentence (`sayRefusal`): a used-up limit, a refused, expired or missing key or sign-in,
no credit, no way to the provider, or the program's own reason. A start may be refused
with it (Nexus 0.3.1) or the first turn fails after the agent has started (0.3.2). That
turn is not a delivery event. Where Nexus owns the turns, as for every agent without a window,
`turn_failure` carries its `turnError`, live and from the replayed turn; without an owner
`turn_active` does, with `turnFailed`. The tail read has `turnError` for a reader that came
later (`turnFailure` in the stream store, until another turn opens). After RUN_ERROR Nexus sends
no word of idle, only an `unknown` observation: the failure itself ends the turn. Snapshots and
turn events race and the revision goes up within one turn, so after a failure `nativeOpen` opens
a turn only once the owner has said that the failed one is over (a later observation that is not
open), or RUN_STARTED has come (`turnGoesOn` until then). An agent that ended with its turn shows
"Session stopped" with Resume in place of the notice. Both sources for one turn
make one notice. A turn somebody stopped is no failure. Used-up free models are said as
such; a time is named only when Nexus gives one.

`RefusalNotice` stands at the message box, the same on the opening page and in the chat it
becomes: a key where this computer's own Nexus takes keys, a sign-in, another model, and
Try again. In the chat, Try again asks the person's last unanswered message in the same
session, as often as it takes, on the model chosen since. A try that never left keeps its
message ID; one that Nexus took needs a new one, because Nexus answers a repeated ID with
its first result. Nexus records every try; the chat shows the message once
(`oncePerQuestion`), but after a restart of Lens each recorded try stands there.

A provider limit reported for the requested harness and launch session
keeps the original message and offers Try again or Choose another. Without
a reset hint, Lens suggests trying again in a few minutes. It never retries
automatically. Before reusing a name, refresh the original Gateway and
require the exact local offline reservation for the refused launch with
no matching runtime, or a free name. Only Nexus owns reservation cleanup.
A generic timeout or HTTP error does not prove a provider refusal.

On Send, the chat immediately shows the operator message and the docked
composer in the same column as the live session. No launch announcements
enter the transcript. The working cue indicates a pending request without
claiming native activity or offering Stop. Further Sends appear in order
and wait for the original Gateway and exact session. Retry keeps them
separate from both the initial prompt and the unsent draft. A failed
request stays in the chat with a plain explanation and an explicit retry.
While that notice is visible, editing remains available and Send is blocked.
Retry waits for any outstanding acceptance check. The first unprojected send
failure returns that message and the entire unsent tail to the draft in order.

The live composer says Message followed by the agent name. A new session
shows its program until the model is known and reserves the [project row](composer-working-directory.md)
from Send. The pending and live message use the same width. Only the newly
launched session inherits the pending cue until a reply, turn end or failure.
Native activity replaces the cue without duplicating it.
Fallback history may arrive before a live answer. An exact live session
does not show a recording label unless following history or in a stream
error. An accepted live answer clears the fallback flag for that lane.

When Nexus is active, the empty workspace and New agent show an unsent
draft. Deactivation restores the Projects fallback. A fresh roster supplies
name exclusions. The authenticated Gateway reports installed and launchable
harnesses via GET /api/v1/harnesses/availability. Only a missing route on
older versions permits manual selection without discovery. Unknown sign-in
state makes no claim about credentials. While the initial roster is
unavailable Lens shows Getting ready and refreshes automatically. Manual
retry appears after one minute. Reconnection preserves the draft.
First start and the program name in New chat share one keyboard-accessible
menu. New chat marks the current choice and distinguishes missing programs
from launchable ones. On an authorized local Gateway, choosing a missing
program uses the first-start installer. Switching keeps the editable draft
and never counts as Send.
On Linux and Windows the local landing shows the editable name and one
Choose one menu at first paint. Checking and installation status appear
inside each row. Inventory updates preserve the open menu. Cancelling
automatic sign-in hides roles and project creation and offers a primary
Sign in action and a separate Choose another action. The trusted main frame reads only presence flags for fixed
executable names via lens:first-programs. Electron checks executable files on
the launch PATH and in per-user program directories (including Windows .exe/.cmd
shims, %APPDATA%\npm, @opencode/cli native binaries, and %LOCALAPPDATA%\Programs)
without running them. While unresolved or inaccessible, the status is unknown.
Presence authorizes neither a launch
nor an installation and implies no sign-in. A choice made during startup
is shown immediately. Only after fresh local roster and availability checks
may that choice select a launchable program or start its supported installer.
Explicit executable overrides take priority. An incomplete search cannot
prove absence. Nexus replaces all early labels on discovery. If it misses a
program shown as installed, Lens rechecks once after the probe cache expires
before acting on that choice. Installation requires a source generation. An
explicitly selected installed program on an older local Gateway may launch
against the same known URL without a generation.
A different known Gateway or source generation cancels the pending choice.
The local landing composer accepts a single editable Send at first paint.
It waits for the current roster and discovery, then continues once or moves
the draft to the program chooser. A changed known source cancels the Send.

OpenCode keys go through GET, POST check, PUT and DELETE on
/api/v1/accounts/opencode/keys, and are never stored by Lens. A 404 on
exactly the list path is an older Nexus and hides every key control; a 409 with
`opencode_not_installed` offers the installation instead. Changes use
the local operator's admin client, name the source the person was looking at,
and are never sent again after a lost answer. The key is a masked argument
(`SecretStr`); errors use fixed words and never repeat an answer from Nexus, and
only the verdict of the check decides the sentence. Remove names one credential
and never a sign-in. Phones cannot use these commands.

After Lens installed OpenCode, the page that starts a chat waits for one answer:
an account, a key, or the free models. The question is kept per Gateway until it
is answered. It is left out on an older Nexus, where keys may not be read, and
where OpenCode already has a key or a sign-in. An account sign-in is offered only
when `accounts/login/harnesses` lists a mode for OpenCode that needs no terminal.

A start refused for a missing key or sign-in (`signInRefusal`: Nexus's named
reason, else the operator action itself) is said in the opened chat with a way on.
OpenCode gets "Add a key" where Nexus takes keys, and beside it a sign-in that
needs no terminal; every other program gets its sign-in. The key opens the same
question, for this visit only and also when OpenCode has a key, with the message
back in the box. A refused message goes out by itself only after a sign-in and only
where an explicit headless Send was refused; in every other case it returns to the
box. A phone or another computer's Gateway gets a sentence and no sign-in button.

Send issues one agent_launch against the displayed Gateway and source
generation. The initial prompt includes the message. Navigation, starter
buttons, and editing a draft have no launch effect. Failures remain visible.
A refused launch keeps the editable message and offers Try again after a
fresh roster confirms absence. A confirmed missing executable or incompatible
ACP manifest may leave an offline name with no runtime. Only then may Lens
suggest a replacement for a generated name before explicit retry. While the result is uncertain, Try again
only checks for acceptance. After a timeout Lens checks automatically for
90 seconds. A single live local member, matching active runtime, matching
harness and exact original operator prompt on that session's live tail
allow opening it on the original source. Lens never resubmits the prompt
during recovery. Unsent edits remain in the composer. An acknowledged launch must never be retried on
roster or navigation failure. Try again reopens only its exact session.

A headless start is answered only after the whole first answer. Until then the page
is the opened chat (`FirstChatOpening`): the message in its final place, the working
line and a usable model picker. The picker shows the model of the launch and offers
Nexus's list for the program. It is there from the first paint of the page on, wherever
the message box is: without a list it reads "Default model", claims nothing, and opens to
one line that says why (`noModels`; `presentation.explains` in the opened chat).
A model chosen there goes to the exact session before the chat opens and before any
message typed meanwhile, for at most five seconds; the launch keeps its own model. A
wait that runs out is no failed start: the chat stays as it is during the check above.
A sent start belongs to its Gateway address and person, not to a source generation:
Nexus renews itself during a cold start, and its answer is still followed to the exact
agent and session, also by a page that takes the first one's place at once. On another
Gateway the chat is not opened; the page says where the agent was started. An answer
that was lost is checked for like one that took too long. A message sent before the
programs are known waits in the opened chat and is started once; a Nexus that was
replaced before that gives it back with the reason.
`data-opening-exchange` keeps the message at the top while the answer goes in below, and
the working line leaves with the frame that draws the answer. An answer that arrives
whole is read from its start. `tests/browser/first-chat-landing.mjs` measures this.

A build with an explicit nonblank LENS_BUNDLE_NEXUS_DIR selects the Nexus
workspace even for prealpha-dev packages. Serving a development checkout
and prealpha builds without that setting retain their native chat flag.

The Electron main process allows the full camera opening once per run in the
first main window. Reloads, crash recovery and additional windows skip automatic
play. First and returning starts both use the full sequence and
wait before the flash for a painted page, including the visible rail roster
and pins, and visible panes. Surfaces mark pending content while loading or
positioning a transcript. Hidden tabs do not participate. A rendered error
or empty state counts. The lit name holds with compositor motion until ready.
The opening ends within eight seconds, extended to twenty seconds from
launch when a visible chat or landing is waiting for the bundled Nexus.
A restored local chat waits for history even after the roster arrives.
Only a successful history read can establish an empty chat. While waiting,
show loading in place of missing rows, model and agents. A failed read
keeps its error state. After dismissal the bound local chat shows its composer and available
history. Messages submitted during restore wait for the authenticated,
matching local session. Attachments stay unavailable until reconnection.
A failed check returns messages to the draft. A single explicit retry can
restart a failed supervised Nexus before refreshing the roster. Adopted
services remain under external control.
After eight seconds a waiting local composer can explain the connection delay.
Repeated starting events cannot extend the initial twenty-second wait.
A disconnected local chat offers Try again to refresh the configured Gateway.
A disconnected roster without cached agents stops spinning after startup.
A pending roster request on a connected Gateway continues loading.
A saved bundled address gets the full twenty seconds before a connection
warning even if the supervisor is adopting a previous process. Other machines
retain their normal connection warnings. The ring glides
to the visible rail mark or fades in place without one. On later starts the underlying
page receives input as soon as the reveal begins. The opening never navigates.
The workbench mounts concurrently. On first start the shutter waits for a painted landing
page with program discovery and any required installer inventory resolved.
The first automatic opening consumes clicks and keys through its last frame.
A key or pointer press skips later starts and Settings replay. Reduced motion
suppresses both automatic play and replay. Settings → Appearance → Layout
can replay the opening without changing the active page or the boot flag.
The real greeting accepts name edits during discovery and installation.
Only an untouched provisional suggestion changes on a roster collision.
A slow frame before the shutter halves the rosette samples. The 4.6 second
sequence uses every display frame and measures its destination before moving.
The light theme brightens at the single flash. The opening releases its frame
and input handlers on exit. The older mark glint and harness sequence
are reserved for the first workspace landing outside desktop. A saved layout or legacy rail preference
selects the rail destination on upgrade. Later New agent views start still.
Typing ends the introduction. Reduced motion and unavailable local storage
both suppress it.

The first chat role is a display label and prompt guidance. When
`displayRoleOnly` is true, the launch may tag `metadata.lens.role`, but the
role cannot select a configuration bundle, grant access, or change stored
role assignments. The project name supplies launch metadata. With or
without a project, the role adds one plain sentence to the first prompt.
First chat and its Advanced dialog omit skill directives because Gateway
does not attest to the skills available in the launched session. Selecting
or editing a role never creates an agent. Explicit inline project creation
uses the Projects runtime.

First chat prefers headless ACP for every installed harness reporting that
mode. If only headed launch is available the page uses it. Advanced lists
the available modes and permits an explicit headed choice. Without
discovery, the default is still ACP, with manual mode selection. Unknown
sign-in state displays no prompt. A signed-out OpenCode user may send
without signing in. Otherwise a known sign-in requirement offers Accounts
before a headless launch. A failed ACP authentication in the bound local
chat offers harness sign-in separately from Gateway authentication. A timeout alone never indicates a sign-in failure.

A signed-out harness or setup refusal offers the existing Accounts sign-in
dialog for that harness. OpenCode and Hermes identify the Lens terminal tab
before opening it. Signing in alone preserves the draft. An explicit headless Send interrupted
by authentication may continue once on successful sign-in for the same
source, name, harness, project, role and unchanged text. Never launch a
second agent for a name present on the refreshed roster. Only after
a proven harness refusal may a fresh suggestion replace an automatic
name occupied by one offline local member of that harness without a
runtime. If the same local agent ID observed at refusal is now live,
open the fresh session with the draft focused and never replay the prompt.
Keep user-entered names for explicit correction. A changed draft,
an unresolved launch or a changed authority requires operator review.

The Gateway allows 90 seconds for a cold launch. Lens waits 100 seconds
for launch HTTP, 105 in the Python scheduler, 110 in Electron and 115
on mobile. After twenty seconds the pending cue reads “Still working on it”.

Reconnect preserves the draft and the focused composer. When a launch answer is lost, a fresh
roster from the same Gateway must be checked before another launch.
Automatic opening motion waits for harness discovery. The background
ripple rests during typing, after sending, while hidden and with reduced motion.

## Program installation

Bundled Linux Lens owns supported installations on the local desktop.
The operator selects a program once. The bridge accepts only the named
action and checks the same Gateway and source generation as the inventory.
A private PTY runs fixed commands. The bridge resolves the current OpenCode
release, checks the published package SHA-512, then runs the official
installer with its verified binary under the desktop user. Existing installs
skip the download. A successful version check and Nexus availability are
both required for launch. OpenCode free models skip sign-in.
For a locally initiated Claude, Codex or Antigravity installation, Accounts
handles browser sign-in after discovery. Lens opens a validated vendor URL
once in an isolated in-memory Electron view in the current window. The main
process owns the guest and clears its session on close. Only explicit
Google embedded-user-agent refusal permits opening the original validated
sign-in URL in the normal browser. Maker pages always stay inside Lens.
Lens restores focus on verified success. A changed source or edited
intent cancels automatic delivery. Only measured progress
and safe local output may appear in the optional read-only log. Cancel
stops the worker and releases temporary files. No terminal is exposed.

For other hosts Nexus owns the job. Lens reads the supported list and
current jobs from GET /api/v1/harnesses/installations. On hosts without an installer the chooser
explains the limitation after selection. Only an unsupported program or
a failed explicit retry offers a separate maker link, hidden while offline.
Following it starts read-only availability checks until detection or dismissal. Selection starts the job.
The start, cancel, retry and code actions are explicit local operator
POSTs bound to the current Gateway and source generation. Only start
omits the job ID. A lost response never causes an automatic second POST.

Sign-in URLs and codes stay on the local HTTP path. Paired clients cannot
invoke installation commands. Fleet events carry progress only and may
omit intermediate revisions. A job retains its ID across retries.

With no launchable program the first page asks “What do you like to use?”
and offers supported programs alphabetically, with no selection. A local
user can queue one message and edit it through installation. On readiness
one page can consume that intent, refresh availability and submit the
unchanged draft once for the same program and source. A failed install
leaves the draft editable. Returning to a running job never starts another.

Unknown future harnesses are ignored in inventories and availability until
Lens has a corresponding launcher. On sign-in, Choose another cancels
the current job. A ready job keeps its editable message until availability
reports a launchable program. Retry of that check only repeats discovery.
