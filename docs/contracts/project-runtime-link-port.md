# Project runtime-link write port

Overview ranks current holds by HOLD count, then recency. Recent reports
uses the project's reports collection. Its phone list is a Back/Forward
destination, not a desktop tab; report links open Nerve Center pages.

Status: Implemented in source; running-app verification pending.
Owner: Projects (storage, host door, dashboard). Providers own the targets and
sources they link.
Registry: [00-index.md](./00-index.md) (row C35)

## Board settings

Projects consumes optional Board capabilities through the runtime port.
board.close_policy_get/set applies to a project. board.sync_config_get/set
is scoped by plugin id, not by the currently selected project. Mode is a
preference; a null replica status does not prove replication. Unattributed
work remains an operator audit across projects until explicitly linked or
dismissed; the visible project is not evidence of ownership.

A project integration can declare that it writes runtime links (for example a
Nexus thread or agent linked to a project). Projects owns persistence. The
provider owns choosing and validating a target and its source. This contract
defines the door between the two: the manifest declaration, the host-built
writer handed to the integration's `Render`, the identity stamped on every
write, bounded results, retirement, and the widened `open` seat.

## Storage identity

A runtime link row is
`{id, project_id, kind, source, target_id, role, metadata, created_at,
updated_at, provider_id, integration_id}`.

- `kind` and `role` are tokens matching `[a-z0-9][a-z0-9._-]{0,63}`.
- `source` and `target_id` are opaque locators of 1 to 512 Unicode code points,
  not blank, with no control characters (Unicode category Cc). Storage keeps
  them exactly as given. It never trims, case-folds or rewrites them. A
  `source` locates a target, such as a Gateway URL. It is never a credential
  and never proof of authorization.
- `metadata` is a bounded flat map of primitive values. It cannot carry owner
  fields.
- The identity of a scoped link is `(project_id, kind, source, target_id)`. A
  partial unique index enforces it where `source IS NOT NULL`.
- Legacy rows have `source`, `provider_id` and `integration_id` set to `NULL`.
  They are never backfilled, deduplicated or rewritten.

## Two write paths

| Path | Runtime verbs | Stamp | Remove scope | Result |
|---|---|---|---|---|
| Trusted Projects API | `projects.addRuntimeLink`, `projects.removeRuntimeLink` | none (rows stay unstamped) | any row of the project, by `(project_id, id)` | `ProjectDetail` |
| Scoped provider door | `projects.addScopedRuntimeLink`, `projects.removeScopedRuntimeLink` | `{provider_id, integration_id}` | only a row with the same project, id and owner | bounded receipt |

Both remove paths converge on one delete core that also maintains the
project manager designation ([C41](./project-manager-designation.md)) in
the same transaction, with one `projects_changed` after commit that carries
`project_manager: {change, revision}` only when the designation changed.
Only the trusted remove accepts the optional `promotion` evidence
(`projects.removeRuntimeLink(projectId, linkId, {promotion?})`); the scoped
remove has no such field, so removing the project manager's link through
the provider door always leaves it unset (recorded as vacated). Owner and not-found rules
and refusal texts are unchanged.

The same delete core revokes the removed link's unused reply capabilities
([C39](./comment-threads.md), `target_deleted`) in the same transaction. The
order is: find and authorise the row; a read-only proof of the reply
capabilities table; the project manager step; the revocation; the row delete
and the project timestamp; commit; best-effort credential-file cleanup; the
one `projects_changed`. The proof, not the revocation, comes before the
project manager step: when the reply capabilities table cannot be proven, the
remove is refused with `comment store unavailable: reply capabilities cannot
be proven, so the runtime link was not removed` before any write. The result
shapes are unchanged.

A scoped add that collides on identity with another owner's row or an
unstamped row writes nothing and is refused. A duplicate of the provider's own
row keeps `id` and `created_at`, refreshes `updated_at`, and replaces `role` or
`metadata` only when the request supplies them.

Plugins never call either verb. The only door a plugin gets is the
`runtimeLinkActions` prop described below. No window event, backend namespace
call or `ctx` member reaches runtime link storage.

## Declared gate

A `contributes.projectIntegrations[]` entry declares the capability in its
manifest:

```json
{ "id": "nexus", "contract": "lens.project-nexus", "version": 1,
  "title": "Agents and channels", "goToLabel": "Open",
  "runtimeLinks": { "write": ["nexus-agent", "nexus-thread"] } }
```

`write` is non-empty and unique, and every kind follows the storage token
rule. Both manifest gates (TypeScript and Python) reject any other
`runtimeLinks` field. Without `runtimeLinks` the integration stays read-only.

## Adapter filtering

The kernel adapter (`src/plugin/registerManifestPlugins.tsx`,
`makeLazyProjectIntegration`) is the single place where render props reach a
manifest integration.

- It reads the declared kinds from the validated manifest closure, never from
  the plugin's binding. It carries them on the registered contribution as
  `runtimeLinkWrite: { kinds }`.
- `ProjectIntegrationBinding` omits `runtimeLinkWrite`, so `bind()` cannot
  declare it. A value smuggled in at runtime is ignored, because the adapter
  builds the contribution itself.
- It strips `runtimeLinkActions` from the props of every integration that did
  not declare the capability, even when the host passes one.
- For a declaring integration it passes a fenced wrapper, never the host's
  object (see Retirement).

The Projects Bento adds a second check. It forwards `runtimeLinkActions` only
when the contribution carries `runtimeLinkWrite`. Bundled integrations
registered without a manifest, such as Action Board, never declare the
capability and stay read-only.

## Provider stamp

The host stamps every scoped write with
`{provider_id: <plugin id>, integration_id: <integration id>}`. It takes both
from the extension registry entry of the rendered integration, never from the
caller. The add and remove inputs have no owner, project or kind-list fields.
Extra properties on the argument objects are ignored and never reach storage.

The stamp records durable product-data ownership. It is not installation
identity: it survives a reinstall of the same plugin. It is not an
authorization grant either. A provider gets the door only while its manifest
declares the capability, its activation is current, and the project view it
was built for is still showing.

## Kind fence

`add` refuses a kind outside the declared `write` list with
`kind_not_declared`, before anything is sent. Storage stays generic and does not
know which kinds a provider declared. The fence is host-side, which is
acceptable under the C34 trusted-process model.

## Requests

```ts
type ProjectRuntimeLinkActions = Readonly<{
  add(input: { kind: string; source: string; targetId: string;
               role?: string; metadata?: Record<string, string | number | boolean | null> }):
    Promise<RuntimeLinkResult>;
  remove(input: { id: string }): Promise<RuntimeLinkResult>;
}>;
```

The host reads each known field exactly once into locals and validates all of
them before anything else. Only then does it check that the project view and
activation are still current; that check is the last step, and the storage
call follows it in the same synchronous turn. A provider getter that retires
the view while its field is being read therefore gets `retired` with
`committed: false`, and storage is never called. `remove` reads its `id` the
same way. It checks `source` and `targetId` on the
raw strings: non-blank, at most 512 code points, no Cc control characters. It
does not parse or normalise them. A Gateway URL is stored exactly as the
provider sent it. Checks that belong to the provider stay with the provider.
For example, Nexus rejects a decorated Gateway URL (userinfo, query or
fragment) before it calls `add`. `role` must be a token, and `metadata` must be
a flat object of finite primitives with no owner keys. `remove` takes a link id
(1 to 128 characters, no surrounding whitespace, no control characters).

## Bounded results

Results are a discriminated union. Nothing is thrown for an expected outcome.

```ts
type RuntimeLinkResult =
  | { status: "committed"; receipt: RuntimeLinkReceipt }
  | RuntimeLinkRefusal;
type RuntimeLinkReceipt = {
  id: string; kind: string; source: string; targetId: string;
  role: string; createdAt: number; updatedAt: number;
};
type RuntimeLinkRefusal =
  | { status: "refused"; code: "retired"; committed: boolean; message: string }
  | { status: "refused";
      code: "kind_not_declared" | "invalid" | "owner_conflict" | "not_found"
          | "unavailable" | "unknown";
      message: string };
```

| Code | Meaning | Committed |
|---|---|---|
| `kind_not_declared` | Kind outside the manifest list | no, nothing sent |
| `invalid` | Host or storage validation refused the request | no |
| `owner_conflict` | Identity held by another owner or an unstamped row | no |
| `not_found` | Remove matched no row of this project and owner (another provider's row, a legacy row, another project's row or an unknown id) | no |
| `retired` | Project view or activation no longer current | `committed` field |
| `unavailable` | The host could not send (no backend bridge), or storage refused a remove before writing anything because the link's reply capabilities could not be proven ([C39](./comment-threads.md)) | no |
| `unknown` | Timeout or transport loss after dispatch | unknown |

A committed add or remove returns exactly the seven receipt fields. A removal
returns the receipt of the removed link. The bridge carries errors as messages,
so the host recognises the stable storage refusal texts, for example the
`runtime_link_owner_conflict` message. On remove only, the exact
sentence `comment store unavailable: reply capabilities cannot be proven, so
the runtime link was not removed`, after the bridge's envelope prefixes are
stripped from a bridge-carried error, maps to `unavailable` with its own
message, checked before the generic invalid texts; a partial or embedded
match, any other comments text, a transport failure and a failed readback
after a commit do not qualify for this `unavailable` mapping. The other
existing stable classifiers are unchanged and still apply to such texts (for
example, a text the generic classifier already reads as invalid stays
invalid). It maps any other failure
after dispatch to `unknown`. `unknown` is never reported as committed or as not
committed, and the host never retries it.

After a commit, while the project view is still current, the host reads the
project detail again through the dashboard's sequenced detail reader. The
provider sees the change through the existing `runtimeLinks` read prop. The
reader serves every detail read of the dashboard (hydration, runtime-link
readbacks, folder and session refreshes). It numbers each read when the read
starts and applies a result only if it is newer than the last applied read and
its project view is still the one shown. An older hydration that resolves late
can never replace a newer committed readback, and a read for an earlier view
applies nothing.

## Retirement

Two fences apply, and each one checks before the call and again before
returning:

- **Project view.** The dashboard derives a view token during render (a new
  object per project change, so project 1 to 2 to 1 never revives the first
  view's writer). It publishes the token at commit time, from an insertion
  effect in a fence component that is the first child of the surface. Writers
  built for an earlier view compare against the published token when they are
  called. React's commit order makes this hold before any integration code
  runs in that commit. In the mutation phase siblings are processed in order,
  so the fence's insertion effect runs before any layout cleanup in the
  integration subtree that follows it. On unmount, deletion runs destroy
  functions parent-first in tree order, so the fence's cleanup runs before the
  subtree's cleanups. Every layout setup runs after the mutation phase. A
  render that never commits runs no effect and retires nothing.
- **Activation.** The adapter captures the ready activation. Retry and
  deactivation replace or drop it. Deactivation counts from the moment it
  starts. The adapter's fenced writer first reads every caller-supplied field
  exactly once into a plain, getter-free snapshot. Only then does it check
  the activation, and it calls the host with the snapshot. The host reads the
  snapshot, checks the project view and dispatches to storage in the same
  synchronous turn. Both fences are therefore confirmed after extraction and
  with no await before the storage call. A getter that unregisters the plugin
  gets `retired` with `committed: false`, and there is no write and no
  refresh.

Disposition:

- A fence that fails before dispatch returns `retired` with `committed: false`
  and makes no storage call.
- A storage receipt that arrives after retirement returns `retired` with
  `committed: true`. The host does not refresh or apply the stale project and
  drops the provider data in the receipt.
- A definite non-commit refusal that arrives after retirement becomes
  `retired` with `committed: false`.
- `unknown` stays `unknown`.

## Open seat

`open(input)` now takes
`{ projectId, selectedId, runtimeLinks? }`. The host passes its current
`runtimeLinks` for `projectId`. The field is optional, so existing providers
compile unchanged.

- **Runtime link selection (the Nexus slot).** `selectedId` is a link id. The
  host calls `open` only when that id belongs to a link of the rendered
  project. Otherwise Go-to is disabled and nothing opens. Selecting a row
  (the provider's `onSelect`, a click or Enter/Space on its button) also
  calls `open` once for that link at once. From a row only a side
  acknowledgement counts: a main target is not navigated, so a row never
  moves the dashboard out of the centre; `null` was already reported. The
  Go-to button keeps its behaviour. Item selection is unchanged and opens
  nothing on select.
- **Item selection (the Action Board slot).** This is unchanged: `selectedId`
  is an item id and Action Board's `open` behaves as before.
- **Provider not ready.** The adapter opens the provider's first declared
  surface with `{projectId}` only. It never forwards `selectedId` as a target,
  so an unavailable provider never opens a substitute.

The dashboard also passes only links whose `project_id` matches the rendered
project. This applies to both `Render` and `open`.

## Open admission

The kernel adapter (`makeLazyProjectIntegration`) admits a ready provider's
`open` result before any caller sees it. The provider's own `open`
(`ProjectIntegrationBinding.open`) still always returns a target. The host's
seat (`ProjectIntegrationContribution.open`) returns the admitted main
target, the host's acknowledgement of a side open (see "Side targets"), or
`null`. The plugin's port copy gains only the optional `chatBinding`.

- **Read once into plain values.** The host reads `extensionId`, `surfaceId`,
  `params` and `title` exactly once each, enumerates `params` keys once and
  reads each key once. It builds a new plain target and does not keep the
  provider's object. A getter that throws, or a throwing key enumeration, is
  contained. A getter that changes between reads cannot change the result,
  because there is no second read.
- **Currency at every step.** From host state only, the exact activation and
  binding the call started with are checked four times: (1) before the
  provider is touched at all (during a held unload the activation is still
  published as ready although its generation is gone, so the provider is
  neither read nor called), (2) after the `open` method is acquired and
  before it is invoked, (3) after the call returns and before its result is
  inspected, and (4) after every field of the target has been read. A
  provider that unloads, retries or re-activates its plugin, or rebinds its
  integration through a retained ctx, at any of those points is refused.
- **Shape.** `extensionId` must be the provider's own plugin id. `surfaceId`
  must be one of its declared surfaces. Without a `chatBinding` it must be a
  main surface: such a target feeds canonical navigation. With a
  `chatBinding` it is a side target, admitted only as described under "Side
  targets" below. `params` is an object of at most 32 own
  enumerable entries, each with a name of 1 to 64 and a string value of at
  most 4096 JavaScript string-length units (UTF-16 code units, not code
  points). These are open-time params for this navigation request; they are
  not the surface's persistence allowlist (`restorableParams`), which this
  seat neither checks nor changes. The title follows the existing title rule
  below; an unusable title (not a string, or blank) is display-only and is
  dropped, not refused.
- **Refusal.** A ready provider that is retired at any check, whose binding
  or `open` cannot be read or is missing, whose `open` throws or returns
  nothing (null, undefined, a non-object), or whose target cannot be read or
  fails any rule above gets exactly one host-owned visible failure through
  the failure-surfacing path (`surfaceUserActionError`, area `plugins`,
  action `<pluginId>:projectIntegrations.open`), and the seat returns `null`.
  The report is a host-created `Error` with a fixed reason and the manifest's
  own ids only: a thrown value is never passed on, formatted, logged or kept
  (so a revoked Proxy, a Symbol or an object whose `message` or `toString`
  throws cannot break reporting), and nothing the provider supplied (an
  extension or surface id, a param name or value) is echoed into the report
  or the log. Both callers, the dashboard Bento and the Fleet, then
  open nothing, record no history and report nothing more. A ready
  provider's output never falls back to the provider's home.
- **Unchanged.** The not-ready fallback (the provider's first declared surface
  with `{projectId}` only) is exactly as before. A valid main target produces
  the same canonical navigation request as before.

## Side targets (the side-chat unit)

A ready provider may answer `open` with a side target: one of its OWN
declared `right`-slot surfaces plus a `chatBinding` (C13). The host opens
it in the right panel itself and acknowledges; nothing else is admitted.

- **Extraction.** `chatBinding` is read exactly once with the other fields,
  before check (4), and copied into new frozen plain values: each own key
  enumerated once and read once; only plain objects, arrays, strings,
  finite numbers, booleans and null; at most 4 nesting levels counting the
  binding itself, at most 64 values, and at most 2048 bytes of UTF-8 for the
  complete serialized binding. The walk stops as soon as a bound is passed
  (string and key lengths are counted while walking; a UTF-16 unit is never
  more than one UTF-8 byte smaller), so oversized input costs bounded work.
  The copy must then pass the C13 shape rule (`isChatPaneBinding`). This cap
  applies to this new ingress only; restored C13 bindings are not re-checked
  against it.
- **Admission.** The surface's declared slot must be `right`; a binding on a
  main or bottom surface is refused. Every param name must be in that
  surface's `restorableParams`, so a restored tab has exactly the params it
  was opened with. The binding's resolver must be registered, ready, and
  host-stamped with this plugin and its CURRENT activation (C13 §1), read
  from the registry and never by calling the resolver. A right-slot surface
  without a binding is still refused.
- **Open.** After admission the adapter calls the host door
  (`openProjectIntegrationSide`, `src/plugin/projectIntegrationSideOpen.ts`),
  bound by the mounted `PluginNavBridge` to the layout. The door opens the
  surface with its binding in the right panel as its own tab (C13 I5).
  If the same declared surface and exact binding already exist in the
  workbench, the host selects that tab in its current region or raises its
  floating pane, restores a hidden region if needed, and briefly highlights
  the visible frame (the expanded copy when the target itself is expanded).
  It never opens a duplicate or moves the user's pane. A right
  tab still takes the new title, params and `bindingRef`; other placements
  retain their existing state. A fresh side open leaves main navigation
  untouched; selecting an existing main tab uses the normal main focus path.
- **Acknowledgement.** The seat returns `{status: "opened" | "refocused",
  surfaceId}` (`ProjectIntegrationSideOpenAck`), created only by the host.
  Opened versus refocused is read from the last rendered layout. Refusal
  stays `null` with the one host-owned report, for a fixed reason: no
  workbench mounted, a surface the workbench cannot place in the right
  panel, or a layout that did not open or cannot reveal it. A different
  surface or binding occupying the derived ID is refused and reported,
  not retargeted.
- **Callers.** The dashboard Bento's Go-to button and the Fleet click treat
  an acknowledgement as done and navigate nothing; a main target still
  navigates exactly as before; `null` still opens and reports nothing more.
- A declared reference kind can confirm a bound chat as
  `{ sideChat: target }`. Its manifest must name that same right-slot
  surface. The host applies the same target admission and tab lookup as
  this open seat. A Nexus agent chip and its Fleet row therefore focus
  the same tab for the same Gateway, agent and session.
- Project-bound Board owners, Activity actors and named agent chips open a
  unique live Fleet member through the official integration. The host reads
  trusted Projects links, including unstamped ones, without giving a
  reference-kind plugin access to them. A stamped member’s owner can provide
  a rich preview for its exact link. The chip, preview and context menu
  all open through Fleet. A saved recipient restricts the
  match to its stored project, link kind, source and target.
- Stored comment authors resolve through the host's official Fleet integration
  and its current link ID. This path accepts trusted Projects links with no
  provider stamp and rejects mismatched ownership stamps. The scoped-reference
  plugin door still receives only the links stamped by its own provider.
  [C40](./comment-threads-ui.md) specifies the historical author match.
- **Not covered.** Moving a side tab to the centre and back is a separate,
  not yet designed host seam.

## Open target title

`ProjectIntegrationOpenTarget` has an optional `title` (for example the
opened agent's current name). It is display only. It is not part of the
target's identity, source fences, navigation dedupe or permissions. Both
open consumers, the dashboard panel and the Fleet click, turn an `open`
result into the canonical navigation request through
`projectIntegrationViewRef`. The host bounds the title to plain text:
control characters become spaces, whitespace collapses, and it is capped at
120 code points. The rule lives in the neutral module
`src/ports/extensions/projectIntegrationTitle.ts`, shared by the plugin host
and the dashboard (`projectIntegrationNavigation.ts` re-exports it); the host
does not depend on the dashboard. The adapter applies the rule when it admits
the target, and applying it again in `projectIntegrationViewRef` changes
nothing. A blank or absent title adds nothing, so the surface keeps
its own label exactly as before. Action Board supplies none. Canonical
navigation keeps the title out of `viewRefKey`. Like any opened pane title
it is kept in the pane's layout state, and nothing new stores it. The
not-ready fallback and every unavailable `open` carry no title. The Nexus
provider returns `conversationTitle("session", <current name>)`, the same
formatter as its own open. A mounted centre pane is not retitled when the
agent is renamed later, the same as for the plugin's own opens. The Nexus
side-chat tab opened from a project follows the agent's current name (C13
§5); its identity does not change.

## Legacy links

Legacy unstamped links stay in storage untouched and reach providers through
`runtimeLinks`. A link with no source remains unresolved until relinked. An
unstamped link with a valid source may resolve and open. The provider offers
no Unlink control for either. Its scoped `remove` refuses them as `not_found`.

### Amendment 7.5 · External channels (T-986)

In the project rail and Control Center, a live external channel has no Actions
button and no Unlink. An eligible operator may still select Delete channel
from its context menu. Confirmation rechecks the captured project, Gateway,
source epoch and durable thread identity. This deletes the channel on
the Gateway without requesting removal of an external project link. Agent
roles and manager actions remain independent of the link's origin.

## Nexus provider

`lens.nexus` declares `runtimeLinks.write: ["nexus-agent", "nexus-thread"]`.
Its plugin-local port copy (`plugins/lens.nexus/ui/plugin-api.ts`) mirrors the
types in this note.

- **Source.** The connected `status.gatewayUrl`, exactly as the store reports
  it. Before `add`, the provider checks the raw string. It must be non-blank,
  at most 512 code points, with no control characters or whitespace, no
  userinfo (`@` in the authority), no `?` and no `#`, an http(s) scheme and a
  local Gateway host. It is never parsed into a different string.
- **Agent link.** `{kind: "nexus-agent", source, targetId: agentId,
  metadata: {label: <current name>}}`. Only roster members with a durable
  `agentId` are offered. An id is never derived from a name or a session id.
- **Resolution.** A link resolves only when `source` equals the connected
  Gateway URL and exactly one visible member has `agentId === target_id`.
  Otherwise it is unavailable: another Gateway, not connected, missing, or
  ambiguous. It is never matched by name. A null source is unresolved and has
  no open or remove. A resolved row shows the member's current name and
  presence. The stored label is used only for rows that cannot be resolved.
- **Remove.** Unlink is offered only on rows stamped
  `lens.nexus`/`nexus`. Unstamped rows written through the trusted path stay
  listed as "Linked outside this panel". A `not_found` refusal reads "This link
  was not created here and can't be removed from this panel." No result is
  retried.
- **Open.** `selectedId` is a link id, resolved from the `runtimeLinks` of the
  open input. It must belong to `projectId` and be a Nexus kind. An agent link
  captures the member's current `sessionId` and returns a side target:
  `nexus-side-chat` (slot `right`) with `{mode: "session", target: <current
  name>, agentId, sessionId, gatewayUrl, projectId}`, the title
  `conversationTitle("session", <current name>)`, and the exact binding
  `{resolverId: "lens.nexus.conversation", target: {mode: "session",
  gatewayUrl, agentId, sessionId}, bindingRef: {subject: {kind:
  "lens.plugins.nexus.agent", id: agentId, label: <name>}, title: <name>}}`
  (C13 §5). The host opens it as the agent's own right-panel tab and the
  dashboard stays in the centre; opening the same exact agent session again
  refocuses that tab. A link made outside this panel (unstamped) opens the
  same way; it only lacks Unlink. A thread link that resolves (see Threads
  below) returns the same side surface with the thread's exact pair. In any
  other case `open` returns `nexus` with `{projectId}` only. A tab that is
  already open keeps its session (a new session of the agent is another
  identity and another tab). Opening never launches, revives, attaches a
  terminal or sends. The first-thread fallback for unmatched selections is
  removed.
  `nexus-side-chat` declares `projectId` as a restorable param
  (provenance, not identity).
- **Receiver (requirement, implemented).** A session conversation whose
  surface params carry a non-empty `gatewayUrl` is bound to the CAPTURED
  `{gatewayUrl, agentId, sessionId}`, for the pane, its history, composer and
  every control, including after the connected Gateway changes.
  - The captured URL travels on the lane authority
    (`NexusSessionLaneAuthority.gatewayUrl`, kept by normalisation). The same
    value is validated and sent: `expectedGatewayUrl` on `session_transcript`,
    prompt, steer, interrupt, queue mutations and command execution
    (`captureSessionMutation`), `gateway` on `queue_dismiss`,
    `submission_recovery`, `queue_snapshot` and `observe_tail`
    (`sessionBackendArgs`), and `gatewayUrl` on `runtime_watch`. The lane key,
    conversation identity, observer, recording-gap lane and the brief opened
    from the lane use the captured URL too. `models`, `observe_tail` and
    `commands` additionally send `expectedGatewayUrl` through
    `sessionReadArgs`; existing `gateway` arguments are preserved.
  - The pane works only while the store is connected to exactly that URL.
    Otherwise it renders "This conversation is linked on another Gateway
    (<url>). Reconnect to that Gateway to use it." (or a not-connected
    variant) with no history read, no observer, no composer, no controls and
    no lane claim. It never resolves an agent by name on the connected
    roster. Runtime reads and mutations for such a lane refuse before
    dispatch. A source-named read whose connection moves meanwhile is
    discarded, and history results are fenced by the captured source.
  - When the Gateway changes while the pane is open, the observer is
    released (`observe_stop` with the captured Gateway), late results are
    dropped, the composer goes and a pending send cannot reach the new
    Gateway. Reconnecting to the captured Gateway reloads the pane. It never
    rebinds to another source. The pane stays on its captured session.
  - Panes without a `gatewayUrl` param behave as before and follow the
    connected Gateway.
  - Backend fences: `session_transcript`, prompt, steer, interrupt, queue
    mutations, `command` (execution), `queue_dismiss`, `submission_recovery`,
    `queue_snapshot` and `runtime_watch` refuse a mismatched source.
    `observe_tail`, `models` and `commands` (the catalog read) accept
    `expectedGatewayUrl` too. Each compares that selector against the one
    resolved portable client before model binding, observer acquisition or
    catalog access. Observer/catalog readers use that checked URL. The model
    HTTP adapter carries the captured Gateway and auth into the existing
    outgoing-request check: a later HTTP-client resolution to another URL or
    credential refuses before sending. The inspected request is sent without
    redirects. Omission preserves legacy callers;
    explicit null, blank and non-string selectors are rejected. Trailing
    slashes compare as in the existing session mutation routes. Linked
    callers send the selector: frontend currency checks and the older
    `gateway` argument are not substitutes. Explicit malformed live-read
    authority, or an exact session absent from the roster, refuses without
    falling back to the display name. Exact recorded-history reads remain
    independently available when that roster entry is absent.
  - Command catalogs and pending discovery belong to the exact Gateway,
    agent and session plus an owner token. The existing history source epoch
    retires owners on Gateway/recording-source changes, replacement source
    generation and sign-in; removal of the exact roster session also retires
    them. Returning to the same URL or session does not revive an old owner.
    Late successes, failures and finalizers cannot change replacement state.
    Claiming a lane or sending may request fresh discovery, but retirement
    does not replay user input. Until a current catalog arrives, existing
    slash-text passthrough behaviour remains. The composer passes the same
    captured authority for both prompt and structured-command routing.
- **Threads.** A thread's only Gateway identifier is its NAME (the Gateway
  keeps names unique and does not expose its internal thread id), so a
  thread link is `{kind: "nexus-thread", source, targetId: <exact name>,
  metadata: {label: <name>}}`.
  - **Link control.** The header button “Link an agent or channel” opens a
    searchable picker with Agents and Channels sections. Each header shows its
    matching count and stays above its own scrolling rows. Both sections start
    open and remember their folds locally. Searching opens the results and
    leaves an empty line and zero count for a section without matches.
    Up and Down move through eligible rows across sections. Enter or the
    horizontal arrows operate a focused header. Each section sorts by name.
    Links already on this project and Gateway are checked and
    disabled. Choosing a row closes the picker and makes one scoped `add`
    call after rechecking the Gateway and target. Gateway failures disable
    the button with the reason on hover.
  - **Resolution.** On the same source only, to the one listed thread whose
    name equals `target_id` exactly (never a near or case-folded name).
    Otherwise unavailable: "Linked on another Gateway", "Not on this
    Gateway" (also a renamed thread: relink it), "Nexus is not connected".
    A null source stays unresolved. The resolved row is a keyboard-reachable
    button that opens the link by ID from either its name or its member count.
    The name uses the available width and has a full-name tooltip. Only a
    provider-stamped row offers Unlink in its actions menu (amendment 7.5). An unresolved or unavailable row shows the
    reason on hover and offers no open action.
  - **Open.** `nexus-side-chat` with `{mode: "thread", target: <name>,
    gatewayUrl, projectId}`, the title `conversationTitle("thread", <name>)`
    and the binding `{resolverId: "lens.nexus.conversation", target: {mode:
    "thread", gatewayUrl, target: <name>}, bindingRef: {subject: {kind:
    "lens.plugins.nexus.thread", id: <name>, label: "#<name>"}, title:
    <title>}}` (C13 §5). All four params were already restorable. One tab
    per Gateway + name; opening it again refocuses that tab.
  - **Receiver.** A thread pane whose params carry a non-empty `gatewayUrl`
    (only this open makes one) is bound to that Gateway like a session pane:
    history and posts send `expectedGatewayUrl`, nothing is read while
    another Gateway (or none) is connected (the same linked-elsewhere
    banner, no composer), a read that settles after the connection moved is
    dropped, and reconnecting to the captured Gateway reloads. It claims no
    lane, so the name-only thread brief and members scope are not reachable
    from it. The side chat refuses params that disagree with an exact thread
    binding (`mode`, `gatewayUrl`, `target`, or any `me`, `agentId`,
    `sessionId`).
  - **Backend fences.** `thread_history`, `thread_metadata`, `threads`,
    `post`, `create_thread`, `rename_thread`, `delete_thread`,
    `add_thread_member`, `remove_thread_member` and `set_thread_description`
    accept `expectedGatewayUrl` (`NexusThreadHistoryArgs` for history, so
    `dm_history` takes no selector it would ignore). Omission keeps the
    legacy ambient path; explicit null, blank and non-string selectors are
    rejected; trailing slashes compare as in the session routes. With a
    selector the route resolves once, compares, and then runs on a sibling
    client over a CAPTURED transport: every request carries the captured
    Gateway and auth into the existing outgoing-request check (a later
    resolution to another URL or credential refuses before sending, as a
    scope change), and every read re-checks after its body is read that the
    source and credentials are unchanged, discarding the result otherwise.
    The description update reads and patches through that one client, so a
    metadata bag read on one source is never written to another. A lost
    post response is reported once, never retried. A fenced history read
    checks the selector before touching its push topic, records the topic
    for that Gateway only and starts the topic reader on the captured URL
    and auth with no second resolution; an ambient members refresh never
    replays it on another Gateway, and the reader is reused only for the
    same URL, topics and credentials.
  - **Limits.** The fence proves the same Gateway URL, not the same thread:
    a thread deleted and re-created under the same name on the same Gateway
    is not told apart. Push events carry no Gateway (the topic is a name),
    so they only trigger a fenced re-read. The picker's list is the store's
    last read, which is not source-stamped; a link to a name that is not on
    its Gateway only ever reads through the fenced routes. A very long name
    can exceed the 2 KiB side-binding cap (names to about 300 ASCII
    characters fit with the longest Gateway); the host then refuses the
    open with its one visible failure. The plugin's own thread experience
    outside projects (no `gatewayUrl` param) is unchanged.

## Rail unread marks

The Nexus provider's linked rows (channels and agents, in the Projects bar
and the Overview widget) show what arrived since the operator last had that
conversation open. The Gateway has no unread feed and keeps no reader
position (its thread list carries `name`, `members` and `lastAt` only; no
thread id, count or latest message id), so the plugin keeps it.

- **Marks.** A count pill when the count is exact, a dot when it is not
  (hover: "At least N" when a lower bound is known), nothing when the truth
  is not known. The row's accessible name carries "N unread" or "unread".
  Unknown is never zero and never read.
- **Store.** `rail-read-marks.sqlite3` in the plugin's storage directory
  (created 0600), table `read_marks(viewer, conversation, kind, anchor,
  seen)`. The viewer is a private digest of the normalized Gateway URL and
  the PROVED local operator (name and project); explicit credentials or an
  unproved operator get no marks and record none. The conversation is a
  channel's exact name or an agent's exact `(agentId, sessionId)`; another
  session of the same agent is another chat. A channel's anchor is its
  newest shown message (`messageId`, `when`); an agent chat's is the
  saved-history `(rootId, revision)` it showed. At most 256 conversations
  per viewer, the least recently seen dropped. An older anchor never
  replaces a newer one (a replaced saved-history root starts again).
- **First sight.** `read_viewers(viewer, since)` keeps when the rail first
  saw each viewer (at most 64, the oldest dropped with their marks). The
  first time the rail learns of a conversation for a viewer it stores a
  BASELINE anchor (`source = 'baseline'`, only where no anchor exists, never
  over a seen one; not a read by the operator, and opening the conversation
  replaces it): a channel's newest message, or the `origin` (before its
  first message) when every message in its newest page is later than
  `since`, so a channel created since is unread from its first message; an
  agent chat's saved-history head, or the `origin` when it has no saved
  history yet. Nothing is stored when the history is unreadable or the
  operator is not proved.
- **`nexus.rail_seen`** (`NexusRailSeenArgs`: `expectedGatewayUrl`, `kind`,
  then `name`, `messageId`, `when` or `agentId`, `sessionId` and either
  `rootId`, `revision` or `atHead: true`; with `atHead` the backend reads
  the chat's saved-history head, one record, and records that). Source-fenced like the thread routes; the Gateway,
  credentials and operator captured at the start are re-checked inside the
  write transaction, otherwise nothing is stored (`recorded: false`).
- **`nexus.rail_unread`** (`NexusRailUnreadArgs`: `expectedGatewayUrl`, up
  to 64 `threads` and 32 `agents`) answers one `NexusRailMark` per
  conversation (`state` read, unread or unknown; `count` exact or null;
  `atLeast`; `reason`). Read through the captured client; refused if the
  Gateway, credentials or operator moved during the reads. A channel with
  an anchor is read as its newest page of 50, once per change of its
  `lastAt` (cached per viewer and conversation, at most 256 entries,
  forgotten when it is seen again): exact while the anchor message is in
  the page, counting only messages after it that are not the operator's
  own; a full page of newer messages with no anchor is a dot; an anchor
  that is not where it must be (deleted, or another channel under a reused
  name, since the Gateway exposes no thread id) is unknown. With no anchor
  yet the same read places the baseline (above). Messages in the same
  millisecond are ordered by the page (oldest first), never by their ids:
  a baseline or a shown message in a tie is the later one, and only an
  EARLIER message proves the page reaches back past the anchor. A message
  without a positive integer time makes the mark unknown; a stored anchor
  that does not parse is skipped and overwritten by the next mark. An
  agent's chat
  is read as the newest 40 records of its exact saved history: a dot when a
  record after the anchor revision is the agent's own text output
  (`agent.output` text, hook text, or an `agent.update` text occurrence),
  read when the page reaches back with none, unknown on a gap, a replaced
  root or a page that does not reach back. Saved history keeps text in
  chunks, so an agent chat never has a count. With no anchor yet the same
  read places the baseline.
- **Tracker.** `RailUnreadTracker` (`ui/railUnread.ts`, one per `NexusUi`)
  asks only on change: a newly tracked row, a changed `lastAt` or message
  revision for a channel, an agent's presence leaving `busy` (after 2 s),
  the window coming back, and a 30 s poll of the channels while the window
  is visible and focused; agents are never polled. Answers are bound to the
  source (Gateway, operator and the store's source epoch) and to each
  conversation's seen revision; a late answer for another source, or for a
  conversation seen or on screen meanwhile, is dropped. What is on screen
  is keyed by source and conversation, so #Nexus on one Gateway never
  hides #Nexus on another. State is held only for tracked rows.
- **Seen.** A conversation surface on screen in a visible, focused Lens
  window shows no mark for its conversation and records its newest shown
  channel message (rows read bound to the connected Gateway) or the
  saved-history head its lane applied, debounced. Leaving a live agent chat
  (unmount, window blur or hidden) records `atHead`, since saved history
  lags the live stream that already showed the agent's text; a lane only
  following saved history keeps the exact head it applied. Not attended, no
  proved operator, rows from another or an unknown Gateway, or no saved
  history shown: nothing is recorded.
- **Limits.** A message added with exactly the channel's previous latest
  time is not noticed until the next change. Text an agent writes in the
  instant between the operator leaving its chat and the head read is
  counted as seen. A channel linked long after the rail's first sight is
  baselined at its newest message then (what it received before is not
  counted), unless its whole newest page is newer than that first sight.

## Fleet source

A project's Fleet lists its native sessions and, beside them, the runtime
links that providers declare as Fleet members (for example linked agents).

- **Declaration.** A manifest entry declares
  `"fleet": { "kinds": [...], "label": "..." }`. The kinds use the storage token
  rule and the label is 1 to 64 characters. The adapter reads it from the
  validated manifest and carries it on the contribution as `fleetDeclaration`.
  `ProjectIntegrationBinding` omits that field, and a binding cannot declare
  it. Without a declaration there is no Fleet source, whatever the binding
  supplies. The write capability still comes only from `runtimeLinks.write`.
  The declaration is a manifest field and not a binding field because the
  host must list linked entries while the provider is not active or has
  failed. At that point no binding exists.
- **Source.** The binding supplies
  `fleet: { getSnapshot(links), subscribe(listener), refresh(links) }`, the
  same triple as `actionItems`. The HOST passes in the captured project's
  current links of the declared kinds on every read. The provider projects
  them over its existing store and keeps no per-project state, second poller
  or persisted live state. Rows are
  `{linkId, label, state: "online" | "offline" | "unavailable" | "unresolved",
  detail?}`. The adapter exposes a lazy source before activation: `getSnapshot`
  returns `null` until a ready binding exists, and `refresh` activates the
  plugin. A refresh that resolves after its activation was replaced returns
  the current source's snapshot instead.
- **Host.** `useProjectLinkedFleet` iterates the official integrations in a
  fixed order. It never names a provider. It reads `getSnapshot(links)` during
  render and re-reads after a notification or a settled refresh. It refreshes
  once per capture of (project, link identity fields, registry revision), and
  it retires notifications and refreshes from an earlier capture. A change to
  only non-identity fields (a label or a role) keeps the capture, so there is
  no resubscribe and no refresh. The provider and the stored-label fallback
  always receive the CURRENT link values. Each provider is isolated: a
  synchronous throw from `subscribe` or `refresh`, a rejected refresh, a throw
  from `getSnapshot` or a throwing cleanup marks only that provider as
  failing. Its links fall back to stored labels, and other providers and the
  native rows are unaffected. The adapter's lazy source applies the same
  isolation across activations: a binding whose `subscribe` threw projects
  `null` until a later activation binds a new source.
  `buildProjectFleetLinkMembers` admits only rows whose `linkId` is a link of
  the rendered project with a declared kind. Foreign and unknown ids are
  ignored, and a link claimed by an earlier integration is not listed twice.
  Read visibility does not depend on the owner stamp, so links written
  through the trusted path are listed. A null source is always `unresolved`
  and is not opened. If the provider cannot project (no source, `null`, a
  throw or a rejected refresh), the links are listed from `metadata.label`,
  or the declared label, and marked "<registered provider title> unavailable"
  and not live. Native rows are unaffected.
- **Rows.** `ProjectFleetMember` is a discriminated union of
  `{kind: "session"}` (unchanged native rows) and `{kind: "link"}` rows. A link
  row shows the provider's `detail` when given, otherwise the declared label.
  Presence is the status dot. A state word ("offline", "unavailable",
  "unresolved", "<provider> unavailable") appears only when the state is not
  online. A link row has no `SessionMeta`. It never reaches the native focus, launch or
  profile controls. Its click calls the integration's `open` with
  `{projectId, selectedId: linkId, runtimeLinks}`. `online` is presence, not
  work, so link rows never count toward running or idle. Thread links are not
  declared as Fleet kinds and never appear.
- **Refresh.** The backend's `emit_change` sends `projects_changed` only as
  an AG-UI `CUSTOM` event on the global `agui` channel. No dedicated
  `projects_changed` transport channel exists, so `runtime.events.subscribe`
  on that name never fires. The app's one global AG-UI consumer
  (`useGlobalAguiBridge`, via `decodeRuntimeEvent` → `projects.changed`)
  re-dispatches it as the window event `LENS_PROJECTS_REFRESH_EVENT`
  (`src/lib/protocol.ts`), with the change payload as `detail`. This is the
  same seam that carries `sessions_changed` as `lens:sessions-refresh`. The
  project rail's Fleet (`useProjectRuntimeLinks`) and `useProjectFleet` listen
  to that event. They re-read when its `detail.id` is their project or is
  absent. Both fence late results: only the newest read started for the
  project still shown applies. A link added or removed through the panel, or
  by any other surface, therefore shows without a project switch.
- **Nexus.** `lens.nexus` declares `fleet: {kinds: ["nexus-agent"], label:
  "Nexus agent"}`. Its source maps each link through the same resolution as
  its panel. Live presence (online or busy) is `online`. A roster that
  reports `offline` is `offline`. Another presence, another Gateway, no
  connection, or a missing or ambiguous agent is `unavailable`. A null source
  is `unresolved`. `detail` is the EXACT resolved member's harness, worded
  like the members-list chip (`harnessKind(member.agent)`, e.g. "claude"). It
  is absent when the member reports no harness or the link does not resolve.
  `refresh` is the store's own refresh.
- **Overview current work.** An exact online Fleet row may include the
  provider's `currentWork` text. The host admits up to 128 code points of
  plain text, ignores blank or malformed values, and omits this field for
  unavailable or offline rows. Presence and execution activity retain their
  separate meanings. Display text grants no routing or execution authority.
- **Detail mark (Amendment 1).** A row may carry `detailMark`, the shared
  bounded presentation mark of C36 (`{id ≤ 64, label ≤ 80, tooltip ≤ 40,
  emphasis: "normal" | "muted"}`, code points), so every admitted mark is
  finite. The host reads it once, inside the validator's containment, when
  the row is admitted (`buildProjectFleetLinkMembers`): a malformed,
  over-long or throwing mark is dropped on its own; its row, its plain detail
  and every other row, native or from another provider, stay. The rail row and the
  dashboard Fleet widget render it through the same renderer
  (`src/ui/workbench/chrome/header/PresentationMark.tsx`) in place of the
  detail text, which stays its fallback for an id outside the host registry
  of shipped provider marks (`isProviderLogoId`, exact ids). The dot, the
  non-online state word, the row's title, and its click and keyboard
  behaviour are unchanged. Both rows are named `"<label>, <detail or kind
  label>, <state>"`, so the state is read exactly once while the word stays
  visible (the dashboard widget gained the rail's explicit name for this). The
  mark is informational: no button, no tab stop of its own, and its tooltip
  (the existing tooltip primitive) shows on hover and while the row has focus;
  Escape dismisses it for that episode even while the row stays focused. Nexus sets it only for claude
  (`claude-code`), codex and opencode, with the same evidence and roster
  provenance as the header (label "<Harness>, online|offline|status
  unknown", tooltip "Online" | "Offline" | "Status unknown", muted unless
  online or busy); a row that does not resolve, or whose roster was not read
  from the link's source, has no mark.
- **Agent working directories ([C44](./project-workspace-links.md)).** The
  source may also supply `workdirs(links): Promise<{linkId, path}[] |
  null>`, a binding field like the rest of `fleet` (a provider must be able
  to supply it), read only by the host and only on demand: the project
  page's branch list calls it when it opens and on Refresh, with the
  project's links of the declared kinds; no poller, no cache, no event.
  The adapter's lazy source forwards it to the CURRENT activation's source
  after activating the plugin, returns `null` when the binding has no such
  method, and returns `null` for a read that resolves after its activation
  was replaced. The host admits only rows whose `linkId` is one of the
  links it passed (the first per link), with an absolute path of at most
  4096 units and no control characters; a provider that rejects or throws
  is isolated. A path is evidence of where the target's current session was
  started, not proof it still works there, and the host never matches by
  name. **Nexus** implements it for exactly resolved `nexus-agent` links
  (same Gateway, one member with that `agentId` and a session; at most 32
  per call): it reads the agent's runtime rows through its existing
  `agent_runtimes` command (Gateway `GET /api/v1/runtimes`, field `cwd`),
  uses the member's current session row, else the Gateway's `active` row,
  reports only an absolute `cwd`, and drops rows when the store moved to
  another Gateway during the read. It returns `null` when it has no backend
  door.

## Comment delivery

Action Board sends a comment to a linked agent through the existing project
integration. The provider receives the complete C39 envelope as the body of
an ordinary operator message and returns the bus receipt. The provider
transports the body verbatim. The C39 encoder owns its contents.
[C39](./comment-threads.md) · [C40](./comment-threads-ui.md)

- **Binding.** `ProjectIntegrationBinding.commentDelivery?: {send(input)}`
  with `input = {link, message, idempotencyKey}` (frozen plain data) and a
  `ProjectCommentDeliveryResult`: `{status: "accepted", messageId}` (the
  bus's receipt), `{status: "refused", reason}` (nothing was sent) or
  `{status: "unknown", reason}` (it may have been sent; a retry with the same
  key is safe).
- **Host adapter** (`makeLazyCommentDelivery` in `registerManifestPlugins.tsx`).
  Offered on the contribution only for an integration with a manifest Fleet
  declaration, and only for its Fleet kinds (the linked agents; a binding
  cannot widen it). Before the provider is touched it refuses a link of
  another kind, a blank or over-long message (20,000 characters) and a key
  outside `^[A-Za-z0-9._:-]{1,128}$`. Sending activates the plugin (as a
  Fleet refresh does), then calls the current activation's bound send with a
  frozen copy of the request. Not ready, no bound delivery, or replaced before
  the call: refused with a fixed host reason naming the plugin ("<name> is
  not connected.", "<name> cannot send comments.", "<name> was restarted;
  nothing was sent."). A throw or rejection after the call is `unknown` with a
  fixed reason (no provider value kept). The answer is read once: only
  `accepted` with a message id (≤ 256, no control characters) is a receipt;
  any other shape is `unknown`; a provider's reason is folded to one line and
  bounded to 300 characters.
- **Nexus provider** (`sendProjectNexusComment`, `ProjectNexusIntegration.tsx`).
  A `nexus-agent` link resolves by its exact `agentId` in the roster of the
  link's own connected Gateway (names never match; any presence: the bus
  holds a DM for an offline agent, and presence stays a display state). It
  refuses in the Fleet's words: "Only linked agents receive comments",
  "Unresolved source — relink required", "Nexus is not connected", "Linked
  on another Gateway", "Not on this Gateway" (the store is refreshed once
  before a refusal). Then `NexusUi.sendAgentDm` invokes the plugin backend's
  `nexus.dm_agent {agentId, name, message, idempotencyKey,
  expectedGatewayUrl: link.source}`: the existing operator send path
  (portable client, `_IntegrationTransport`, `_post_json`, the plugin's
  operator auth) as `POST /api/v1/messages {to: {verb: "dm", agentId, name},
  body, idempotencyKey}`, sent only while connected to exactly that Gateway.
  The Gateway's `messageId` is the receipt. 4xx or a refused connection is
  `refused` (the Gateway's error words kept); a lost answer, a timeout, a
  5xx or an acknowledgement without a message id is `unknown`. No Nexus
  daemon or Gateway change: the route, `agentId` addressing and idempotency
  keys are the Gateway's documented REST write path.

**Standalone Editor files (T-1034).** A Fleet-declared provider may additionally
bind `commentDelivery.fileOwners`, a live roster and send door scoped to the
standalone file-owner workflow. The host validates and rechecks the endpoint
against the current activation before sending. Nexus rechecks the connected,
write-authorized Gateway and exact stable agent ID plus node (or explicit
local), then uses the same `nexus.dm_agent` and receipt types as linked sends.
This door creates no project links and grants no membership or project
comment authority. The C39 backend owns file scope, admission, and dispatch
identity.

The recipient runs the command embedded in the C39 envelope to post a reply
directly to the Lens thread store. Nexus handles the outgoing DM only.

The bundled Action Board names its independent task surface in
`ProjectIntegrationContribution.taskDiscussionSurfaceId`. This host-only
field lets the workbench accept a qualified open for that surface with
`taskRef` and `threadRef` through the existing extension-open capability.
The host constructs the local discussion binding for that pair. Its identity
and reply destination survive changes to the selected board task, project
or agent. See the [comment tile and task tab contract](./comment-threads-ui.md#sending-to-an-agent).

## Decisions source (Needs you)

The Projects dashboard shows the user's OPEN decisions
([C43](./action-board-decisions.md)) without importing Action Board code.
The Action Board provides a read-only `decisions` source on its existing
project integration; Projects never resolves a runtime for it and never
listens to the change event itself.

- **Types** (`ProjectIntegrationPort.ts`). `ProjectDecisionsScope` is
  `{kind: "all"}` or `{kind: "project", projectId}`.
  `ProjectDecisionsOwner` is a frozen `{scope, limit, readFirstPage()}`
  built by the HOST: `readFirstPage` takes no argument and reads the first
  page of OPEN decisions in that scope with that page size, so a provider
  cannot widen the scope, the state or the page. `ProjectDecisionsSnapshot`
  is `loading`, `failed` (no read has succeeded: the count is unknown, with
  the backend's words), or `current`/`stale` with the page's
  `decisions` as the backend returned them, `openTotal` (that SAME
  response's `counts.open`, the backend's true total for the scope),
  `readAt` and, when `stale`, the error. `ProjectDecisionsSource` is
  `{subscribe(owner, listener), getSnapshot(owner), refresh(owner)}`:
  `getSnapshot` is `null` for an owner that is not subscribed and never
  another owner's data; `refresh` asks for one more coalesced read.
- **Host-only.** `decisions?` is a field of the contribution and is
  omitted from `ProjectIntegrationBinding`, so `bind()` cannot declare it;
  the adapter builds each contribution field by field, so a value smuggled
  into a binding never reaches the registry (pinned by
  `registerManifestPlugins.test.tsx`, "project integration decisions source
  is host-only"). Only the bundled Action Board supplies it
  (`createActionBoardProjectIntegration`). A wave-2 manifest migration of
  the Action Board would lose the field until a reviewed door forwards it;
  the dashboard then shows decisions as unavailable.
- **Ownership.** The owner object IS the generation: a new runtime binding,
  scope or registry capture is a new object, never matched by value, so a
  scope 1 -> 2 -> 1 never revives 1. A new owner starts at `loading` and
  never inherits a predecessor's rows or total.
- **Read door.** `useOpenDecisionsReader()` (`src/stores/extensions/extensionRuntime.ts`,
  re-exported by `src/ui/extensions/host.ts`) returns a reader bound to the
  runtime the hook resolved, like `useProjectsListReader`: it never
  re-resolves the installed runtime, its identity is stable per binding, it
  is `null` with no runtime or no `actionItems.listDecisions`, and it sends
  `{project_id?, state: "open", limit}` for the first page. Project Overview and
  Projects Center owners supply `readNextPage(cursor)` for the same scope and state. The host puts
  it in the owner; the Action Board never calls `getLensRuntime()`.
- **Provider side** ([C38](./action-board-cache-events.md)). The store keeps
  one in-memory state per owner object; reads are single-flight per owner
  with one trailing read and are triggered only by subscribe, refresh and
  the store's one change listener; a released owner's late answer is
  dropped; a failed re-read keeps the last rows, total and read time as
  `stale`.
- **Host: the Decisions tab.** A project page's tab strip follows the
  Project view order below (`projectDashboardTabs.ts`; same roles, roving
  tabindex, arrow, Home and End keys; selection is view state, not
  persisted or restored, so a project switch or remount starts at
  Overview). Projects Center has no tab strip. Its local page header shows the
  title, active-project count, New project, search and refresh (T-501); working status, the duplicate Needs
  you count and the local side-panel toggle are omitted. Shared H0/T-308 header
  controls and agent/chat surfaces keep their existing controls. Its queue and project cards share a
  project-scoped reader for each active project. `useProjectOpenDecisions` runs once per project
  visit at the surface, so the tab's count chip is read while the tab is
  not selected through the SAME owner the panel uses, which also feeds the
  Overview's Needs you rail widget (no second read path): a number only for a confirmed count above zero, nothing for a
  confirmed zero, `?` when unknown or not current, and the tab is named
  "Decisions, 3 open", "Decisions, none open", "Decisions, open count
  unknown" or "Decisions, open count not current".
- **Host hook** (`useProjectOpenDecisions.ts`). It captures the official
  Action Board contribution (`officialProjectIntegration`, owner id
  `lens.action-board`; no other contribution's `decisions` is read) per
  registry revision, reading `decisions` and `activation` once each; it
  gets the reader from the host door and builds the frozen owner (page
  size `NEEDS_YOU_PAGE_SIZE`, 5 by default). All project tabs and Projects Center
  read 100 at a time and follow store-issued cursors before publishing rows.
  Retiring the owner stops continuation reads. No source, no reader, no scope or an
  activation that is present but not `ready` is `unavailable` without a
  subscription. Currency (the registry still holds the captured
  contribution and it is ready, host state only) is checked before
  `subscribe`, on every notification and before Retry; notifications after
  cleanup are ignored.
- **Admission** (`projectDecisions.ts`). The host reads each snapshot field
  once into plain frozen values and refuses: another owner's snapshot, an
  unknown state, more rows than the page, a row that is not `open`, of
  another project or with no project in project scope, an empty id, an
  alias that is not `D-<n>`, more than eight options, a total that is not
  an integer at least the row count, a non-finite read time, a failure or
  stale snapshot without words, and any throwing getter.
- **Faults.** A throw from `subscribe`, `getSnapshot` or `refresh`, or a
  refused snapshot, makes the panel `unavailable` and is reported ONCE per
  owner: `surfaceUserActionError(new Error("[projects] Action Board
  decisions source <fixed reason>."), {area: "projects.decisions", action:
  "lens.action-board:decisions.read", message: "Could not show decisions",
  details: {reason}, toast: false})`, no provider value. A backend refusal
  is a `failed` or `stale` snapshot, shown and never reported.
- **Panel** (`ProjectNeedsYouPanel.tsx`, in the dashboard's console-panel
  family `projectsConsolePanel.tsx`). Header "Needs you", meta "decisions ·
  oldest first", a count chip (`StatusBadge`, named "7 open decisions",
  "7 open decisions, not current" or "Open decisions unknown"; hidden for a
  confirmed zero) and, when stale, a history-icon button ("Not current,
  last read 14:02. Retry", described by the backend's words). Cards on the
  Needs attention row grid: the `D-<n>` alias, the title (`h3`, one line,
  ellipsis), the age (`time`), the options as chips named "(a) Ship now,
  recommended" (star icon and colour, never colour alone) and a closed
  `Disclosure` "Details · N options" holding the asker, the full time, the
  plain-text context, every option with its description and the
  recommendation (scrollable above 20rem). The card's `actions` grid area
  is empty: no write affordance of any kind. States: loading (status),
  confirmed zero (a single "Needs you 0" heading with "Nothing needs you"
  and the reason decisions cannot arrive yet on hover), failed (alert "Couldn't read
  decisions." with Retry), stale (rows and the last total kept, dimmed),
  unavailable (alert "Decisions are not available in this window.").
  "+N more" is `openTotal` minus the rows of the same snapshot, plain text
  with its explanation (the full Decisions list is not built).

### Project Overview ticket review

The bundled Action Board supplies `ticketReview` to the Projects host.
Its `Description` component renders the same Markdown as an open ticket.
Its `save` operation accepts changes to status, assignee and scheduled
start, the displayed project id, ticket timestamp, runtime visit and an
optional Updates note. The host checks the original contribution and
runtime visit again before dispatch. Manifest plugin bindings exclude this
door. All ticket writes go through the Action Board store.

The Overview's Needs you count and rows come from one project-scoped
Actionables projection. A question qualifies when the latest entry in
an open thread on an open ticket addresses the person and they have not
answered since. Missing sources give a lower bound. The queue and header
exclude the same pending actions throughout their Undo interval.
Overview initially shows five pending entries, retaining Undo receipts.
The full Needs you tab has no preview cap. Ready and Ready for Operator
are operator handoffs even with an agent assignee. Ready for PM is not.
Only an operator-ready ticket offers Accept. Home counts separate Ready
from ordinary review. Overview uses the assignee and time in status,
admitted decisions and actual HOLD records, never inferred review failures.

## Project tab (manifest-declared integration tabs)

A manifest plugin may declare an optional `projectTab: { "label": string }`
(trimmed non-empty, at most 32 characters, no control characters) on its
`contributes.projectIntegrations[]` entry.

- **Host-owned declaration.** The adapter copies `Object.freeze({ label })`
  from the validated manifest onto `ProjectIntegrationContribution.projectTab`.
  `projectTab` is omitted from `ProjectIntegrationBinding`, so a binding can
  never add, remove or rename a project tab.
- **Tab placement.** The project page appends one tab per registered
  integration that declares `projectTab` after its built-in tabs
  (after Threads), keyed
  generically by `(extension.id, integration.id)` with no extension-specific
  branches in core.
- **Rendering & isolation.** Selecting the tab mounts the integration's
  existing `Render` component in `mode="expanded"` inside a
  `RegionErrorBoundary` keyed per project, under the integration's activation
  state, with the project's filtered `runtimeLinks` and its manifest-gated
  `runtimeLinkActions`. Selecting a link calls `open` through the existing
  host admission (side targets open in the right panel while the project page
  stays in the centre).

The Nexus integration labels its project tab **Agents**. It reuses the Fleet
rows, manager menu, link picker and Unlink with Undo. Scheduled jobs expands
the project’s [loops](./nexus-loops.md). Hosts without the project launch
context keep the existing loops view.

Only the manager provider receives the optional `agentLaunch` context in the
expanded view. It contains the displayed project name, eligible working
folders, the Threads filter callback and up to three recent task discussions
with project-scoped open callbacks. A null discussion list means unavailable.
The context also accepts an optional one-shot request to
open Link existing or the launch form. A thread can supply editable text
for the first instruction. With `dialogOnly`, the integration mounts only
the launch dialog above the originating tab and consumes its request on
close. Changing project or tab retires the request. Schedules belong to
Jobs alone. Opening the form never starts a session.

Launch requires explicit review. The original project, folder, Gateway
and source generation must still match at submission. The Nexus launch
receipt, project link and each optional channel membership have separate
outcomes. A follow-up requires the returned session, its local agent id
and a live roster. Rechecking an uncertain launch reads the roster only.
Retrying one failed join rechecks the captured channel id and never
launches again. Display names alone cannot establish session identity.

## Project view (the Action Board tab)

A project page's strip is `Overview | Tasks | Decisions | Needs you |
Nerve Center | Coding/Files | Settings | Threads`, then registered integrations.
Tasks keeps the `action-board` route and Settings keeps `roles` for deep links.
Needs you reuses the Overview queue with its project and visit fences.
Coding/Files hosts the project folders and branch controls; Settings hosts the
existing purpose, instructions and roles editors. Neither owns runtime state.
The Tasks tab shows the REAL Action Board of that project, provided
through the port; Projects still imports no Action Board code.

- **Port.** `ProjectView?: ComponentType<ProjectIntegrationProjectViewProps>`
  on the contribution, with props `{projectId, projectName, projectIcon?, projectColor?, openItemId?}`
  (`projectName`, `projectIcon` and `projectColor` supply display identity;
  `openItemId` requests a ticket when the tab opens). It is host-only: omitted from `ProjectIntegrationBinding`, and
  the adapter builds contributions field by field, so a manifest binding's
  value never reaches the registry (pinned in `registerManifestPlugins.test.tsx`).
  Only the bundled Action Board supplies it (`ActionBoardProjectView`).
- **Host.** The tab reads the official Action Board contribution through
  the same `useProjectDependency` readiness as its Overview panel and
  mounts `ProjectView` inside a `RegionErrorBoundary` (reset per project);
  without a ready contribution or a `ProjectView` it says "The Action Board
  is not available in this window." with an install/enable hint. The project page owns vertical scrolling when the columns fit. A board wider
  than its slot scrolls on both axes within the visible height, with sticky
  headers and a reachable horizontal scrollbar. The tab includes every card.
  Track tabs stay on one horizontal line.
- **Go to.** When the contribution has a `ProjectView`, the Overview
  panel's "Go to Action Board" selects the tab and hands it the panel's
  selected task (`ProjectIntegrationBento` `onGoTo`); it calls no `open`
  and navigates nowhere. Choosing the tab directly hands it nothing. Without
  a `ProjectView`, Go to opens the provider's surface as before.
- **Ticket activation (T-314 / T-510).** The Action Board panel and project tab open
  tickets in the right rail. A selected row stays collapsed. A project tab
  receiving `openItemId` opens the ticket once after its project data arrives.
  The optional `openThreadId` selects that ticket's discussion in the rail.
  Ctrl/Cmd-click, middle click and explicit overlay commands request the popup.
  Outside Action Board surfaces (T-510/T-1300), a plain click on a `T-<n>` chip
  or a project ticket (including activity, preview and thread rows)
  dismisses hover peeks and opens the reading-width 2-column dimmed
  `ActionBoardTicketPopup` modal with `"Go to Action Board"` in its header,
  keeping subsequent inner `T-<n>` clicks in that outside-board modal. Inside
  Action Board, an ordinary link from a board- or rail-originated ticket popup
  reveals the linked ticket in the rail and dismisses the popup, including when
  the board is closed. Explicit popup navigation keeps the destination in the
  popup.
- **Panel views.** `HeaderControls?: ComponentType<ProjectIntegrationHeaderControlsProps>`
  (`{projectId, projectName?, mode}`) on the contribution is drawn by the bento in its
  header between its title (or the expand control, for a host that keeps
  expand and collapse) and Go to, inside a
  `RegionErrorBoundary`. It is host-only like `ProjectView` (omitted from
  the binding; the adapter builds contributions field by field; pinned).
- **Board projections.** The Overview widget shows a compact project list.
  New opens the project's ticket creation form in the right rail.
  Its Open board action opens the project's full tab. The tab offers List,
  Board and Calendar and owns its view choice. The list shows each ticket
  once in its own group, including subtasks. Parent crumbs preserve the
  relationship across status, assignee and priority groups. Quick filters
  use the actual ticket and discussion records.
- **Provider.** Project and Overview instances share the persisted board
  store. Each instance keeps its own selection. Ticket landings carry the
  ticket identity and any requested discussion to the workbench's right rail.

## Project Overview at a glance

T-1138 replaces the T-348 layout on desktop and phone. The sticky project dock
contains Projects, a project switcher, Control Center (the Overview route),
Nerve Center, Threads, contributed tabs including Agents, the create
menu and Settings. The create menu keeps Tasks, Decisions, Needs you, files,
reports, Statistics and the desktop layout switch accessible. Statistics
provides its own breadcrumb. Stable route IDs and project ownership remain
unchanged. At narrow widths the dock wraps and secondary labels become icons.

The theme picker is available only in Project settings. Each center keeps its own layout.
Horizon leads with the latest review or active ticket, a blocked ticket if
present, tracked progress, current work, activity and linked agents. The
progress meter aggregates all named tracks and labels the first three rings.
Full track breakdowns, including unassigned tickets, remain in Project
details. Recently closed and Folders follow. Needs you remains visible for
pending requests and active receipts. Project details retains the counts,
project manager, full activity reader, reports and metrics. Customized
widgets use the saved order and sizes. The header and the panels share
the project’s actionable and Fleet reads. An unavailable count shows a dash.
Local session membership comes from the native catalog. Its running flag and
active task ID come from the registered turn for that session ID. A running turn
takes precedence over an awaiting-assistant chat head. Registering or retiring a
local turn refreshes the roster. Pending or failed reads leave the local count
unknown. A superseded read cannot add rows to the current visit.
The blocked and in-review totals use the board’s story and standalone-ticket counting rule.
Each track uses the same column definitions. If any counted ticket in a track
has an unknown column kind, the row shows Partial and gives the known counts
and the number of unknowns in its description. A column refresh restores its
progress fraction. Other tracks continue to show their own progress.
Open decisions page through the whole project for this view. Section actions
carry the identity of their owning project, ticket, discussion or runtime
link. The board, Fleet provider and runtime remain the data owners.

The selected project's default Overview includes its Folders panel with a
Link folder action. The panel opens automatically when empty. It uses the same visit-scoped
folder writers and native picker as Widget layout (C44). The all-projects
list has no implicit folder destination.

The official board's ticket review writer accepts the window decision metadata,
schedule and note in the same version-checked update. Undo of an answered
decision takes the revision returned by the answer. A tab change replaces
the paged reader. On return to Overview within five seconds, its current
reopen writer can use the receipt from the same project visit, runtime and
board contribution. A new visit or writer retires the receipt.

The projects-dashboard extension keeps a single header and tab strip mounted.
Control Center, Nerve Center, Action Board, Jobs and Threads share a scrolling content frame.
Projects routes project, tab, page, ticket and thread destinations through the
registered pane subview adapter for deep links and Back and Forward. Project Wiki
owns pages. Action Board embeds its registered project view and retains its
ticket authority. Jobs renders the registered Nexus integration in expanded mode
without an agent launch request. It shows project schedules with an All jobs
link to the global catalog. Linked agents open through the manager integration in Control
Center. Settings edits each tab’s appearance in the current project only.

The compact Activity card resolves local comment placeholders and Threads
contributors through the host’s project-scoped `useOperatorIdentity` hook.
A confirmed local comment without a verified operator displays “You”. An
unattributed closure has no identity chip. The compact caption uses only the
project’s linked ticket reference and title. Comment bodies remain in the
discussion and the full activity feed.

Each project opens its saved Control Center theme, defaulting to Horizon.
The global `overview:layout:v1` value is ignored. Users may explicitly
inspect the widget layout for the current visit. Its visibility and rail
settings apply there only. Switching tabs or projects restores the theme.

### What changed

The bounded `project_activity_list`
read also accepts `overview: "key" | "everything"`. Overview renders
**What changed** with at most six rows initially. See all expands the list in
place and Load older continues its project/mode cursor. Key includes
moves into review, done or waiting columns, held/passed verdicts, explicit
build-ready reports, shipped work, local operator comments and decision
events, and created tickets currently marked urgent. Creation-time priority
is not recorded. Column-move history records destination IDs. When only the
current column mapping is known, the row names the recorded destination and
its present kind. An auto transition at the same ticket's persisted completion
instant represents the completion once and retains the recorded author.
Agent comments on the project’s tickets can report a leading PASS, HOLD, or
READY. Key and Everything retain the comment’s identity, ticket, author and
text, with the corresponding verdict, hold or ready mark. An affirmative
build-ready update is classified from its reporting sentence, so subsequent
restart notes and questions remain visible as context.
Creation batches use the exact stored `(origin.type, origin.id)` for person
and agent origins. Display labels and identifier case never establish shared
identity; a missing or blank identifier leaves the creation unbatched. Everything
also includes routine events and discussion
replies. Identity is taken from the stored author, including system-authored
updates. Both modes fold changes of the same recorded kind and operation (including
assignment versus unassignment) from the same actor on at least three
distinct tickets in the same five-minute window. Notes, starts and status
moves keep separate groups even when the display verb is shared. Aggregation
and Key filtering precede cursor pagination. A batch row has
`target_kind: "batch"`, a project-scoped `batch_id` and distinct-ticket
`batch_size`. Its disclosure pages actual ticket references through the
same read with `batch_id`; no batch writes, new log, or history copy.
Regular ticket, decision and thread references retain their original
destination. Omitted `overview` preserves the existing activity stream.

## Overview widgets (Widget layout)

Widget layout is a widget dashboard (the owner's chosen prototype C, "focus
+ rail"). The Projects dashboard owns the layout, the widget frames and
their order; a contributed widget draws only its inside through this port,
and Projects still imports no Action Board or Nexus code.

- **Project header.** New session is the primary action. Project Wiki and
  Coding mode are secondary. More project actions contains All projects,
  Edit (when available) and Concierge. At header widths of 44rem or less,
  the menu also contains the two secondary actions. The Nerve center path
  copy and Open folder share a left-aligned footer group.
- **Widgets** (`projectOverviewWidgets.ts`, all shown by default), in
  reading and focus order by slot: `top` the stat strip; `main` the Action
  Board, `below` Trackers and Activity, then `rail` Needs you, Agents and
  channels, Repos and Metrics. The header, the tab strip and the Nerve center
  footer are not widgets.
- **Edit mode.** An "Edit widgets" button at the end of the tab row (the
  Overview tab only) toggles it ("Done editing" while on); it is view state,
  and choosing another tab or project ends it. In edit mode every widget
  shows a Remove control at the end of its header ("Remove <title>
  widget"; for a contributed widget the bento's `headerEnd`), and an "Add
  widget" tray below the widgets lists the removed ones in page order
  ("Add <title> widget", its glyph and a plus), or "All shown". Removing
  moves focus to the widget's Add button; adding it back moves focus to its
  Remove button. Leaving edit mode hides the controls and keeps the layout.
  Removing a widget unmounts its contents. When only one column remains,
  it takes the available width.
- **Saved layout.** Projects stores the hidden widget IDs under
  `overview:hidden:v1:<projectId>` in its `projects-dashboard` local storage
  namespace. A new project starts with all eight widgets. Missing or
  unreadable preferences restore the defaults. Unknown and duplicate IDs
  are ignored. An unsuccessful write leaves the current Overview editable.
  Adding a widget restores its original position. Projects stores the preferred
  rail width under `overview:rail-width:v1` in the same namespace, shared by
  all projects in the browser profile.
- **Layout** (`ProjectOverview.tsx`, `projects-dashboard.css`). A container
  query on the Overview places the rail beside the main column, with Trackers
  and Activity underneath the main column. Drag the separator or use its
  left and right arrow keys to resize the rail between 256 and 560px.
  Double-click restores the 416px default. At 56rem of Overview width or
  less the rail follows the full main column, including Trackers and
  Activity, and the separator disappears. A rail containing only the
  narrow-screen Agents fallback reserves no space and has no resize handle
  while that fallback is hidden. The page reserves its scrollbar
  gutter so branch expansion preserves both column edges.
  The compact widgets sit side by side where they fit, without horizontal
  scrolling. Agents stack above Channels at every rail width. Each widget
  places its heading and count on the left and its controls on the right.
  Main and rail headers share their top edge, line height and heading style.
  Thin rules separate adjacent rail widgets. Empty host widgets keep a
  single header with a mark, hover explanation and any available controls.
  A dash denotes unavailable data, a zero denotes a confirmed empty state.
  A channel hover card opens once its current Gateway supplies the channel name,
  member count and latest messages. A successful empty history shows “No messages yet.”
  Pending, failed or stale reads leave the row without a card. Each plugin
  activation owns its preview results, including reads still in flight.
- **Contributed widgets.** The bento without `onToggle` is a fixed form:
  the integration's title is the section's `h2` heading (the section is
  named by it), there is no expand control and Escape is left to the
  content. The Action Board renders `expanded` in the main slot (its view
  switch and Go to in the header); Agents and channels renders `summary` in
  the rail with an icon-only Open button named for its destination. A host
  that passes `onToggle` keeps the expand control and the Escape collapse.
- **Stat strip.** Running sessions, Open actions, Draft plans and Actions
  total form a left-aligned, borderless row. Each bold value precedes its
  label. Zero and unknown (a dash) use the secondary text token. The remove
  button's space is reserved in both edit states. Open and total exclude
  cancelled actions from the official `actionItems` source, and open
  excludes completed actions. Draft plans comes from the project status
  digest. Running uses the digest's project total and the fleet's observed
  running sessions, including the active session's in-flight state and
  excluding the concierge.
- **Trackers.** The project's plans as the status digest already reads them
  (kind `plans`, at most eight; slug, title, status, open comment count),
  one row each (document glyph, title, a comment glyph and count only when
  above zero, the status as a chip); a row opens the Project Wiki at that
  plan (`{projectId, kind: "plans", slug}`). An empty heading shows zero
  with "No trackers" on hover. On a project switch, the Overview shows plans only when the
  digest belongs to that project. The same project-ID check applies to
  detail data and links passed to providers.
- **Activity.** Two halves inside the one Activity widget:
  1. *Working now* (top): active members across both native Egregore sessions
     (running or waiting) and provider-linked agents (`kind: "link"`, e.g.
     Nexus-linked agents reporting live `activity: "working" | "waiting"` or
     actively working on an assigned in-progress/waiting project ticket; idle,
     offline, unavailable, unresolved and concierge members are never shown).
     Each row shows the member's avatar (identicon), name (with subagent glyph
     for child/worker sessions), live state (`working` or `waiting on Operator`),
     and the ticket chip (`T-<n>`) where the Action Board store knows it
     (clicking the chip opens the ticket in the right rail via `openTaskTab`;
     clicking the row opens the session or linked agent). When nobody is
     working right now, the Working now section is omitted without collapsing
     or hiding the recent stream underneath.
  2. *Recent activity stream* (underneath): read directly from existing
     `ui-cache.sqlite3` tables via `projects.project_activity_list` (no new
     event log table) with deterministic keyset cursor pagination
     `(created_at DESC, source_kind ASC, id DESC)`, default page size 50 (max
     100), and server-side filtering by agent/actor and kind. Includes ticket
     updates (manual + lighter auto status/assignee changes), tickets created
     and closed, decisions asked/answered/changed/reopened/withdrawn,
     discussions opened (ticket-scoped and project-level), and documents/links
     added (when T-269 tables are present). Rows are grouped by local day
     (`Today`, `Yesterday`, or formatted date) and show actor avatar, kind
     mark, single-line summary, ref chip (`T-<n>`, `D-<n>`, `TH-<n>`), and
     relative time with exact timestamp on hover. Clicking a ticket-associated
     row opens the ticket in the right rail; clicking a decision or project
     thread navigates to the project's Decisions or Threads tab. Refreshes
     quietly on `action_items_changed` and `comment_threads_changed` with no
     notifications.
- **Needs you** in the rail reuses the Decisions tab's pieces
  (`NeedsYouAdornment`, `NeedsYouBody`) from the same owner; in the rail
  the alias sits beside a title of up to two lines with the options under
  it, the age stays on the tab. Both views use the same single-line empty
  heading for a confirmed zero.
- **Metrics.** While project telemetry is unavailable, the rail shows a
  single dash with the three unreported metrics on hover. The Metrics tab
  retains the individual metrics. Its 24-hour token label counts the same
  non-archived sessions for this project as the sidebar, using
  `runtime.sessions.list()`. A failed or pending catalog read omits the
  denominator.

## Native agent sessions in more than one project (T-33)

Ruling 1 (Operator, 2026-12-02): one agent session may belong to several
projects, and linking never moves it. A native Lens session keeps its one
home (`session_ui.project_id`, changed only by Move to project / Remove from
project). Every further project membership is a runtime link written by the
Projects host itself through the **trusted** path (no provider stamp):

- `kind` `lens-session`, `source` `lens`, `target_id` the session id,
  `metadata.label` the session title when linked; `role` defaults.
- Writers: the project bar's link chooser (Sessions group, through the host
  context `ProjectLinkPickerHostContext` that the bar provides around the
  provider's rail view), and the session row menu (Link to this project,
  Link to project, Unlink from this project).
- Readers: the project bar lists them under Sessions beside the project's own
  sessions, each with its home project and an Unlink control; Unlink removes
  only the link row and offers Undo (link again). A link whose session is
  archived or gone is not shown. Storage stays generic: no provider writes or
  reads `lens-session`, and every provider filters to its own kinds.
- Cross-project hints: the bar reads each live project's detail once (again
  when `projects_changed` names it) and names the other projects holding the
  same `(kind, source, target_id)` as "also in …"; for a session its home
  project is named too.
- Not yet: the Control Center's own Overview and Fleet counts read only
  sessions whose home is the project.

## Not covered

- Previewing a linked thread inside the project panel (it opens in the
  right panel instead), and stable thread identity beyond the name.
- Linking from the chat surface (a project picker on a conversation) and the
  embedded full chat inside a project. A Nexus agent or channel row in the
  global Nexus rail has no "Link to this project": the scoped writer exists
  only inside the project integration view.
- Storage enforcement of declared kinds.
- Verification in the running desktop app. Unit and component tests cover the
  behaviour in this note.

## Enforcement

- Manifest gate: `src/plugin/schema/lens-plugin-manifest.schema.json`
  (`projectIntegrationRuntimeLinks`, `runtimeLinkKind`), the generated TS/Python
  validators, and shared fixtures `src/plugin/schema/fixtures/*runtime-links*`.
  A Python test pins the kind pattern to the storage rule.
- Adapter: `src/plugin/registerManifestPlugins.tsx` (`fenceRuntimeLinkActions`,
  `isCurrentActivation`, `makeLazyProjectIntegration`, open admission in
  `readProviderOpenTarget` and `openReadyProvider`; side targets through
  `resolverOwnedByCurrentActivation` and the door in
  `src/plugin/projectIntegrationSideOpen.ts`: `copyBoundedChatBinding`,
  `openProjectIntegrationSide`, `openDeclaredSideSurface`, bound by
  `PluginNavBridge`), tested in
  `src/plugin/__tests__/registerManifestPlugins.test.tsx` (including both
  callers through the real adapter and real navigation: no navigation, no
  history call, one report and no uncaught click error on refusal; today's
  request for a valid main open; a side target opened, refocused and
  retitled without a duplicate, another identity in its own tab, the binding
  read once, the 2048/2049-byte boundary and UTF-8 counting, the depth
  bound, every side refusal with no tab and no navigation, an unowned
  built-in resolver never called, retirement during the open, no mounted
  workbench, a floated tab refused rather than duplicated, and both callers
  navigating nowhere on an acknowledgement). The callers' `null` and
  acknowledgement handling is in `ProjectIntegrationBento.tsx` and
  `useProjectLinkedFleet.ts` (+ tests).
- Host: `src/ui/extensions/projects-dashboard/projectRuntimeLinkActions.ts`
  (+ test), `ProjectIntegrationBento.tsx` (+ test) and
  `ProjectsDashboardSurface.tsx` (`ProjectVisitFence`,
  `useSequencedProjectDetail`; `ProjectsDashboardSurface.navigation.test.tsx`
  covers descendant layout cleanup and setup, unmount, ABA, an uncommitted
  render, and late hydration).
- Types: `src/ports/extensions/ProjectIntegrationPort.ts`.
- Decisions source: provider `subscribeDashboardDecisions`,
  `readDashboardDecisions`, `refreshDashboardDecisions` in
  `src/ui/extensions/action-board/actionBoardStore.ts`, supplied by
  `ActionBoardProjectIntegration.tsx`; door `useOpenDecisionsReader`
  (`src/stores/extensions/extensionRuntime.ts`, `host.ts`). Tests:
  `src/runtime/agui/dashboardDecisionsSource.test.ts`,
  `src/stores/extensions/openDecisionsReader.test.tsx`, the adapter pin in
  `registerManifestPlugins.test.tsx`.
- Project view: port `ProjectIntegrationProjectViewProps`/`ProjectView`;
  provider `ActionBoardProjectView` (`ActionBoardSurface.tsx`); host
  `ProjectActionBoardTab` (`ProjectsDashboardSurface.tsx`) and
  `ProjectIntegrationBento.tsx` `onGoTo` (tests:
  `src/runtime/agui/actionBoardProjectTab.test.tsx`,
  `ProjectsDashboardSurface.navigation.test.tsx`,
  `ProjectIntegrationBento.test.tsx`, `projectDashboardTabs.test.ts`, the
  adapter pin). Cards expanding in place: `ActionBoardProjectIntegration.tsx`
  (`usePanelTask`), `ActionBoardDetailPanel` (`ActionBoardSurface.tsx`),
  the bento's Escape (tests: `src/runtime/agui/actionBoardOverviewPanel.test.tsx`,
  `ProjectIntegrationBento.test.tsx`, `ProjectsDashboardSurface.navigation.test.tsx`).
  Panel views: port `ProjectIntegrationHeaderControlsProps`/`HeaderControls`;
  `ActionBoardPanelHeaderControls` (`ActionBoardProjectIntegration.tsx`),
  `readOverviewPanelView`/`writeOverviewPanelView` (`actionBoardStore.ts`),
  `ActionBoardViewToggles` (`ActionBoardSurface.tsx`), the bento header (tests:
  `ProjectIntegrationBento.test.tsx`, `actionBoardOverviewPanel.test.tsx`,
  the adapter pin in `registerManifestPlugins.test.tsx`).
- Overview widgets: `projectOverviewWidgets.ts`, `ProjectOverview.tsx`,
  `useProjectDependency.ts`, `ProjectIntegrationBento.tsx` (fixed form) and
  `projects-dashboard.css` (tests: `ProjectsDashboardSurface.navigation.test.tsx`
  "the Overview's widgets", `ProjectIntegrationBento.test.tsx` "in an Overview
  slot", `projects-dashboard.responsive.test.ts`).
- Decisions tab: `src/ui/extensions/projects-dashboard/useProjectOpenDecisions.ts`,
  `projectDecisions.ts`, `ProjectNeedsYouPanel.tsx`, `projectsConsolePanel.tsx`,
  `projectDashboardTabs.ts`, `ProjectsDashboardSurface.tsx` (tests:
  `useProjectOpenDecisions.test.tsx`, `projectDecisions.test.ts`,
  `ProjectNeedsYouPanel.test.tsx`, `projectDashboardTabs.test.ts`,
  `ProjectsDashboardSurface.navigation.test.tsx`,
  `projects-dashboard.responsive.test.ts` and the real path
  `src/runtime/agui/dashboardNeedsYou.test.tsx`).
- Fleet: manifest `fleet` (schema `projectIntegrationFleet`, both generated
  gates, fixtures `*project-integration-fleet*`), adapter
  `makeLazyProjectFleet`, host `projectFleet.ts`
  (`buildProjectFleetLinkMembers`), `useProjectLinkedFleet.ts`,
  `useProjectFleet.ts`, `ProjectDashboardWidgets.tsx` and the project rail's
  `ProjectsRailSections.tsx` (tests: `projectFleet.test.ts`,
  `useProjectLinkedFleet.test.tsx`, `ProjectDashboardWidgets.fleet.test.tsx`,
  `rail/projectFleetRail.test.tsx`, `registerManifestPlugins.test.tsx`).
  Agent working directories: `workdirs` on the port and the adapter's lazy
  source, host admission `admitWorkdirs` (`repoBranchesModel.ts`) and the
  reader `readAgentWorkdirs` (`repoBranches.tsx`), Nexus
  `projectNexusAgentWorkdirs` (tests: `registerManifestPlugins.test.tsx`
  "working-directory reads", `ProjectNexusIntegration.test.tsx`,
  `repoBranchesModel.test.ts`, `repoBranches.test.tsx`).
- Nexus provider: `plugins/lens.nexus/ui/ProjectNexusIntegration.tsx` and
  `plugins/lens.nexus/ui/exactAgentSideChat.ts`
  (`ProjectNexusIntegration.test.tsx`; `projectNexusOpen.test.tsx` renders the
  opened target through the real side chat and conversation surface;
  `exactAgentSideChat.test.tsx` pins the identity, the 2 KiB fit, manifest
  parity, tuple agreement on restore, retitle and the inspect scope;
  `exactThreadSideChat.test.tsx` pins the thread pair, its fit and manifest
  parity, pair agreement on restore, and the side conversation's fenced
  reads and posts, linked-elsewhere state, reload and absent lane;
  `projectFleetSideChat.manifest.test.tsx` opens and refocuses a linked
  thread through the real manifest, activation and adapter). Thread route
  fences: `plugins/lens.nexus/lens_nexus_plugin/backend.py`
  (`_source_client`, `_captured_source`, `_check_captured_source`, the
  captured `_IntegrationTransport`, `_topics_for`, `_ensure_captured_topic`)
  and `bridge_models.py`, tested in `test_backend_routes.py` (bearer and
  cookie, real HTTP transport mocked only: foreign and changed sources with
  zero requests, post-read discard, one client for the description update,
  no retry, topic carry-over and reader authority).
- Rail unread marks: `plugins/lens.nexus/lens_nexus_plugin/read_marks.py`
  and the `rail_unread` / `rail_seen` commands in `backend.py`, tested in
  `lens_nexus_plugin/tests/test_rail_read_marks.py` (the mark rules, the
  store's viewer keys, monotonic anchors, in-transaction identity check and
  bound, and both commands through the captured transport with only HTTP
  faked); the tracker in `ui/railUnread.test.ts`; the rows in
  `ui/railUnreadMarks.test.tsx`; recording from the real conversation
  surface in `ui/railUnreadSeen.test.tsx`.
- Comment delivery: adapter `makeLazyCommentDelivery` and
  `readCommentDeliveryResult` (`registerManifestPlugins.test.tsx`, "project
  integration comment delivery": activation and a frozen receipt, offered
  only with a Fleet declaration and only for its kinds, malformed requests
  refused before the provider, a missing bound delivery, a throw, a
  rejection and unreadable answers as `unknown`, bounded reasons); Nexus
  provider `sendProjectNexusComment` and `NexusUi.sendAgentDm`
  (`plugins/lens.nexus/ui/projectNexusCommentDelivery.test.ts`, through the
  real `NexusUi` with only `ctx.backend.invoke` faked); backend verb
  `nexus.dm_agent` (`lens_nexus_plugin/tests/test_comment_dm.py`, through
  the real `_IntegrationTransport` and `_post_json` with only the HTTP client
  faked) and SDK `messages.dm_agent` (`tests/test_resources.py`).


The bundled Action Board integration provides a host-only `TrackData` seat
for the project Overview. It subscribes to the same C38 track cache as the
board and supplies the current track list and read status to its child.
The Overview filters by project, counts stories and standalone tickets using
C37 column kinds, omits dropped tickets and archived tracks, and groups
unassigned tickets under No track. This seat exposes no mutation methods.
### Projects Center ticket review

The official bundled Action Board contribution can expose `ticketReview`
to the Projects host. Its `Description` component renders the same Markdown
as an open ticket. Its `save` operation accepts review changes to status,
assignment, schedule, or review metadata (install windows and C47 mock-ups),
the displayed project’s id and ticket’s
`updatedAt`, an optional Updates note, and the displayed runtime visit.
The host checks that the captured contribution still owns the door before
dispatch. The Action Board store sends the write and applies its result to
its existing cache. Its host-only authoritative item witness identifies the
exact rows from a successful C38 read on the installed runtime visit. Consumers
such as C47 do not arm a write from a stale, missing, or retired witness.
The field is excluded from manifest plugin bindings.

### Agents waiting (T-480)

Projects Center shows pending agent offers in an **Agents waiting** group
and read-only roster health alerts in an **Agent health** group above
**Decisions, reviews and tickets**. The project Overview and Needs you panels
show the pending offers scoped to that project. Project membership uses the
provider's authoritative Lens project attribution or, when attribution is
absent, a current (non-retired) runtime link matching the project ID, kind,
source, and target ID. Both projection and retained lane-open callbacks
revalidate that currentness: retired or failed link captures clear the project
mark and count, and retained callbacks open the exact lane globally without
stale project provenance. Membership drives project counts and marks. The global
queue and toast show a project mark for an unattributed offer only when every
active project's runtime links are current and prove a unique match (revalidated
at activation; if any active project's links are pending, retired, or fail, or
more than one matches, the offer stays unaffiliated globally while confirmed
per-project membership remains intact). A project-scoped row opens the lane
with that project's ID as provenance. Unattributed offers without a link stay
available globally and open the lane without project provenance.

Agent rows use the amber request-kind mark, agent and harness marks, and
compact project mark. Each row opens its request controls and available
context in place. Answer and See it in Needs you from the global toast are keyed
and press-guarded to the active offer so a held press never navigates to a
replacement offer, and land on the exact offer in Projects Center using a
transient focus intent. That intent has no effect on execution or persisted
layout.

**Agent health** rows surface setup/sign-in and unreachable roster alerts in the
Projects Center global queue with an **Open** control (omitted when the member
lacks a valid `sessionId`) that opens the agent's own session lane (from which
an attach-capable lane can switch to its terminal; nothing is answered from the
health row).

Unscoped tickets assigned to the person with no project (`egregoreProjectId`
empty, `"Action Board"` scope `""`) appear in the Projects Center global queue
alongside project-scoped needs; ticket details share the board-shape parser for
the **Now** and **Left** summary (including dated headers such as `Now
(date):`), install-window classification (`install` vs `do`) and metadata, and
offer **Done** / **Open** (or **Go** / **Later** / **Open** for install
tickets, plus **Send back** for reviews).

The Projects icon counts pending agent offers plus agent health alerts plus
the Projects Center Actionables total (including both active-project and
unscoped no-project board needs). The queue and badge (`ProjectsNeedsBadge` /
`ProjectsNeedsBadgeReader` when Projects Center is unmounted) use the same
decision, review, and unscoped-ticket projection, including its handling of
incomplete reads and pending writes. When the Action Board is unavailable or
stale (even with zero active projects), the mounted global queue marks itself
partial (`unknown`) rather than reporting `"Nothing needs you"`, and closing
Projects Center retains the known board count across the same-source reader
handoff until the fresh read settles (never retaining stale or failed counts).

### Project presentation and themes

Project widgets use `PanelSurface` and `SectionHeaderCount`. A ticket
disclosure uses `TicketPresenter` and a native `StyledRow` button. Its
project supplies the title, controls, selection and action handlers.
Event badges use `activityTone` and the shared status badge paint so the
same review or blocked event follows the current theme in both feeds.
The decision popup uses the centered `DialogFrame`, names the decision,
and returns keyboard focus to the surviving opener when dismissed.

Projects Center retains the shared Action Board install-window rule when merged
with the v6 Board. Its home mounts the live Usage strip once, after the project
cards; the usage sheet remains scoped to the Projects pane.

T-348 uses the shared `SectionHeaderCount` widget variant, flush `PanelSurface`,
quiet header actions and metrics-row typography. Activity expands in place
from six rows in both At a glance and Widget layout. Waiting-column events
use warning ink; blocked events retain danger. The embedded v6 Board reserves
a discussion/subtask-count track at medium and narrow widths so metadata stays
on the ticket line. Shared presentation source matches T-360 `2ec3f557`, with
`SectionHeader` native header support from `440223ae`.

Projects home uses Portfolio. A cover, title or arrow goes directly to the
project. Its counts provide a separate preview. Returning restores filters,
scroll and focus. Home keeps its own appearance across projects. Each
project can customize the two centers independently under [C44](./project-workspace-links.md#center-themes-t-1138).
Agent counts derive from the same project links as the project view. A
pending request belongs to its original project and runtime visit.
Home lists pinned projects first, then most recent observed activity within
each group (project, ticket, decision, session and activity timestamps).
Pins are an extension storage preference. Filtering the global ticket and
decision queue by request kind never changes the total or agent alerts.

**Unattributed** is global only. With the bundled Action Board available,
its authoritative ticket witness current and the optional runtime list door
present, Home requests the Board's default post-grace queue on mount and
on the Home minute tick. No project is inferred from a displayed path.
The ticket picker uses witnessed IDs, not aliases; link and dismiss require
the optional resolution door, the original runtime visit and the same witness
at gesture dispatch. The Board owns the result: Home rereads after resolution.

## Project statistics

Overview and its Metrics controls open Statistics inside the selected project.
Back restores Overview. Opening, refreshing or changing the 7/14-day range
reads one [Board snapshot](./action-board-store.md#project-statistics-snapshot)
through the Projects runtime. Discard responses for an earlier project,
period or visit. A failed read offers Retry and never becomes a zero count.

The usage panel accepts only Nexus Proxy measurements attributable to this
project and interval. Agent and account counters have no such breakdown.
Show unavailable requests, tokens and cost with an explanation until the
proxy reports those measurements. Never infer spend from a quota or balance.

### Page components from Fleet

An official integration with a declared Fleet can also declare read-only
`pageComponents` on that same integration. The host obtains the handle,
version and source from the validated manifest. A binding cannot grant
access. Version 1 projects only the provider's existing Fleet rows for the
captured project and declared link kinds. No additional interop operation,
project selection, history or write method is exposed. Missing, incompatible
or disabled providers leave the rest of the document readable. The renderer
and syntax are defined by [C45](./nerve-center.md#installed-page-handles).
