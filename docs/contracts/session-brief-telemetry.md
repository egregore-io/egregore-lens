# Session brief telemetry

Status: IN BUILD. Owner: Reviewer. Requirement: Operator, 2026-09-10.

The brief is a projection, not a telemetry source. Nexus's canonical runtime
report supplies model evidence, scoped usage, effective context and account
allowance through the existing Gateway path. Generic shared components accept
display data; only the Nexus plugin understands the Nexus wire schema.

## Invariants

1. Preserve capability, availability and observation separately. No observation
   is zero unless native data explicitly reports zero.
2. Preserve category-specific provenance and timestamps. A connection becoming
   live does not make cached observations fresh. Reconnect requires a canonical
   snapshot. Inactive observer evidence is historical.
3. Usage is a replacement snapshot for its native scope/counter/reset identity.
   Never sum repeats or overlapping input/cache/reasoning fields into totals.
   `lastResponse` explicitly means the latest reported native response sample,
   displayed as **Last response**, not turn-identified or session-cumulative
   usage. It does not require or invent a native turn ID, reset, or model. Its
   stable counter ID describes provenance, not an instruction to accumulate.
   `lastPrompt`, displayed as **Last prompt**, instead means the reported
   per-active-prompt aggregate, which may span multiple native responses. It
   likewise replaces without requiring or inventing a native turn ID. The two
   scopes must never be conflated or silently mapped to session-cumulative.
   Duplicate, lower and zero samples replace under existing report-revision
   ordering; zero remains observed and no counters remains invalid. Existing
   `turn` still requires its native turn ID. Unknown scopes are rejected, never
   defaulted to cumulative accounting. Composer usage-limit windows remain a
   separate account-quota projection.
4. Context is effective current context, not lifetime usage. Per-value native,
   derived and estimated provenance remains visible. Do not invent a capacity.
5. Quota belongs to the reported provider/account and native window. Missing
   account identity forbids cross-session aggregation. No inferred cost.
6. Bind state to public gateway, agent and runtime identity. Use the canonical
   report revision; never expose private observer tokens. Reject stale frames,
   invalidate replacement, and fence late reads across disconnect/reconnect.
7. Numeric/Unicode validation matches the canonical Rust schema. Preserve native
   over-limit values and valid signed-safe timestamps beyond Date's range.
8. Reuse composer controls: the ring shows context remaining; its popover shows
   usage-limit windows and reset times. Here “usage” means native allowance,
   not cumulative token totals. Account limits remain account-scoped even when
   inspected from an agent. For a local session, the composer uses the latest
   proxy reading for its explicit account reference from the local fleet. It
   retains the reading's provenance and the selected session's own context.
   After a window resets, hide its number until a new reading arrives. Show
   whole percentages, reported model groups and the age of readings older
   than fifteen minutes. When canonical `runtime.snapshot` `telemetry.quota`
   has no observed windows for an exact live bound Nexus session whose harness/provider
   is known (`claude`, `codex`, `agy`, `opencode-go`, `glm`), the composer popover
   may fall back to Lens's already-mounted `UsagePort` (`useUsage()`) store for
   enabled, signed-in (`auth_state === "ok"`) accounts matching that exact
   vendor, **explicitly labelled `Account-wide` (`Account-wide · not per agent`)**.
   If multiple accounts are signed in for that vendor, list all of them clearly
   labelled (`Account 1`, `Account 2`) without guessing per-agent attribution;
   mark stale or failed-refresh readings `Last known`. This fallback adds no
   new vendor polling and never alters canonical `context` or the composer ring
   fill. Use existing tokens and keyboard-accessible controls.
   In the full composer, native and supplied telemetry occupy the same trailing
   control group beside Send, after the flexible spacer.
9. Preserve the existing Compact operation, captured-binding guards and failure
   handling. Telemetry adds no automatic action or local runtime authority.
10. The composer model chip uses the exact live runtime report, with the same
    response / turn selection / configured precedence as the brief. Its generic
    profile seat carries an optional `activeModelDescription` for the evidence
    qualifier. Missing, disconnected, stopped or replaced runtime evidence must
    not revive a cached model. A report is display evidence, never a selectable
    catalog or native application acknowledgement; model choices still require
    the exact-session catalog. Catalog read errors are distinct from an empty list.
11. The shared model chip accepts optional `activeModelBrand` display metadata
    for existing provider/harness artwork. Nexus preserves the selected observation's
    provider id, or the exact bound runtime's harness when that observation omits
    a provider. This is branding only, never inferred provider/model routing.
    Model ids remain opaque and unchanged. A different desired model cannot inherit
    the active model's brand; its artwork comes from its own catalog group.
    Missing live model evidence clears the corresponding brand. Both session kinds
    reuse the same composer, tokens and logo registry; unknown brands have no invented logo.

12. The open usage popover names the account the session runs on. Only the exact
    runtime’s observed `accountLoginHandle` establishes “Running as”. Match it to one
    same-harness account by handle, otherwise show the handle alone. Without it, say
    “Running account not reported”. A unique current assignment for the agent and
    harness is then a separate “Set to” note, never the running account. Warn when a
    known configured handle differs. Clear both on reassignment, source replacement or
    disconnect. Do not look up remote sessions in the local account roster. A remote
    session’s login comes only from a live row of its own node, never from the runtime
    watch, which does not carry the node. Limits taken
    from Lens’s own sign-ins always carry their account’s name: they cannot be matched
    to the session’s login.

## Gates

The generic chat `telemetry` input is optional: omitted preserves legacy house
subscription behavior; present preserves exact-session `context` and canonical
`quota` precedence without adding new polling. When canonical `runtime.snapshot`
`telemetry.quota` carries no observed windows (`Not reported` / `Not supported`),
an explicit `usageVendor` from a live exact runtime allows `TelemetryUsageRing`
to display existing `UsagePort` signed-in vendor accounts labelled
`Account-wide · not per agent`; unknown, disconnected, stale or non-session lanes
omit `usageVendor` and render honest `Not reported` / `Not supported` with zero
cross-vendor leakage. Supplied native-display percentages take precedence over
token ratios; stale or missing context has no current ring fill. Cumulative
accounting remains a distinct data category, not a prediction of how many prompts
remain.

Canonical fixture roundtrip and invalid-value tests; reducer duplicate/order/
reset/replacement/reconnect cases; component unavailable/provenance/overage and
disclosure tests; Python bridge preservation; Lens production build; actual
brief UI smoke; producer-to-display evidence. Until the final gates pass this
contract is not labeled live-enabled.

### Additive scope compatibility

The `runtime.last-response-usage.json` fixture is byte-identical to Nexus's
contract fixture (SHA256
`554817355c7de2cfff7f3e4ab5ec8ed49b2developer95b2b1a60bee3053f3b4e9b5ce`).
The separate `runtime.last-prompt-usage.json` fixture matches Nexus SHA256
`24939980078b4b476f6ca8fe0deae64a86e8d3fef4ca48f4b4471cf974a21cd7`.
The pre-update Python SDK/bridge and snapshot parser reject this unknown scope;
an unsupported scope rejects a whole canonical snapshot, not just its usage row.
Producer enablement therefore requires compatible loaded consumers. Source
tests are not evidence that a running old backend/renderer has been reloaded.

## Live transport seat (implemented; final native/UI gates open)

The portable Nexus SDK owns a read-only runtime snapshot WebSocket client.
It uses the existing `/api/agui/ws` and captured Gateway-scoped authentication;
it does not open a conversation or launch a harness. Each connection subscribes
with a fresh ID, accepts only its exact agent/subscription and increasing local
sequence, and rehydrates without `afterSeq`. A disconnected socket or invalid
frame clears availability; `runtime.unavailable` is not empty success.

The Lens integration owns watch/unwatch lifetimes and a declared generic
`events:runtime-snapshot` bridge stream. It registers its renderer listener
before starting the watch, fences old callbacks by watch/source identity, stops
on auth/Gateway replacement, and releases on unmount. No telemetry is routed
through fleet, conversation, or developer-event metadata. This adapter is a
projection of the single canonical Gateway source, not a second runtime bus.

The event subscription exposes a readiness promise for actual native listener
registration. Older hosts without that acknowledgement stay REST Snapshot-only.
New watches use unique IDs, preserve the durable report high-water mark across
same-binding reconnects, and require a new full snapshot before restoring
availability. Backend reader closure (including authentication invalidation)
reacquires current credentials with a fresh watch after a one-second delay;
unmount/replacement cancels that retry. A rejected watch command is cleaned up
and cannot publish late frames. UI emission failure cannot interrupt revocation
of the remaining readers.

Connected means the canonical snapshot transport is available, not that every
native category is fresh. Stopped/inactive observers remain Stale. Unavailable,
Disconnected and Awaiting snapshot retain only labeled history. An authoritative
empty snapshot removes prior values; REST cannot refill that absence. No native
observation renders Unverified/Not reported, never a fabricated zero.

The hero also separates connectivity from cached roster presence. Unavailable,
disconnected, pending hydration and authoritative runtime absence use the neutral
presentation state `unknown` with an explicit connectivity label and, when
available, `last reported busy/online/offline`. This does not set durable presence
to offline or idle. A connected source with a present runtime retains the normal
reported presence display.

## Composer-to-Brief Live-Fact Parity
Both the agent Composer and `AgentBrief` project live session state from the
same canonical stores (`runtimeSnapshot`, `sessionModels`, `sessionStream`, and
`hookRequests`) through shared pure rules (`telemetryBrief.ts` and
`briefLiveFacts.ts`):

- **Model, effort & switch state**: follows the `responseReported -> turnSelected -> configured`
  precedence aligned with `createNexusSessionModelProfile`, surfaces catalog
  reasoning effort and active/rejected switch status separately, and never
  fabricates a running model from local desired picks when disconnected,
  stopped, or absent.
- **Context & allowance**: projects live `context` numbers (`used`, `max`,
  `remainingPercent`, provenance) and account allowance states from
  `buildComposerTelemetry`; when disconnected, unavailable, awaiting snapshot, or
  stale, live context gauges and numbers clear fail-closed and retain only
  explicitly labeled history in `TelemetrySummary`.
- **Lane activity, queue & requests**: projects active compaction (trigger and
  waiting message count, or `"Not reported by harness"` for no-signal
  harnesses), pending queue counts, waiting approval/question requests, and
  active turn status for the exact bound `(agentId, sessionId)` lane only.
- **Uniform current-evidence veto**: a single authoritative current-evidence
  gate governs `liveAvailable`, hero running state, model, context, compaction,
  queue counts, waiting requests, turn activity, and live-status cues together.
  Positive contradictory lifecycle evidence—disconnected/unavailable/invalid
  source, `awaitingSnapshot`, `ready` with authoritative runtime absence,
  stopped/inactive/mismatched exact runtime (`active === false`, `stoppedAt != null`,
  or non-live runtime presence), or an offline roster member—vetoes all cached
  stream/queue/request activity without fabricating completion or mutating
  historical telemetry/transcript rows. When the host does not support runtime
  watches (`runtimePhase === undefined` and `runtime == null`) on a connected,
  live roster lane, legacy lane projections remain intact.
