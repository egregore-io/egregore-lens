# Chat Pane Binding Contract — standard-contract spec

## Authored mentions
On desktop and phone, Nexus channel and DM inputs and their block-answer
fields use C40's mention grammar and chips. At Send only the author's text
and answers are routing input, never generated quotes, headers or attachment
metadata. One primary send carries the combined message. Its accepted
receipt permits one additional Nexus DM per unique live mentioned agent not
already addressed, with only the authored text. No additional send on
refusal, uncertain receipt, or changed authority. Missing or ambiguous names
are reported separately; secondary errors do not retry the primary.
Agent session inputs (including their peeks) stay literal under .

Status: SPEC IN PROGRESS (2026-07-06)
Tracker row: C13 in docs/contracts/00-index.md
Origin: side-chat panes mirrored the active chat because pane identity was inferred from ambient session state or mutable params instead of an explicit chat target.
> Hub: [00-index.md](./00-index.md)

## 0. Decision — what owns this seam

Chat pane identity is resolver-owned. A workbench pane may render chat without being an Egregore runtime session. `sessionId` is one possible resolved backing, not the identity of every chat pane.

Core owns the carrier and resolver registry:

```ts
type ChatPaneBinding = Readonly<{
  resolverId: string;
  target: Readonly<Record<string, unknown>>;
  bindingRef?: ChatBindingRef;
  metadata?: Readonly<Record<string, unknown>>;
}>;

type ChatBindingRef = Readonly<{
  scope?: BindingRefNode;
  subject: BindingRefNode;
  title?: string;
}>;

type BindingRefNode = Readonly<{
  kind: string;
  id: string;
  role?: string;
  label?: string;
}>;
```

Resolvers own target meaning. Core may route by `resolverId`, compare bindings by generic stable serialization, and ask the registered resolver for resolved backing. Core must not branch on plugin target fields.

Generic pane provenance is defined separately by C16
([pane-context-binding.md](./pane-context-binding.md)).

- `target` remains resolver-owned opaque input. Core validates durability but never branches on provider target fields.
- `bindingRef` is a generic reference describing what the pane is bound to. Core may parse its shape for display, inspection, and diagnostics, but must not branch on plugin-specific `kind` semantics.
- `metadata` is durable advisory context. It is not pane identity unless a future contract explicitly promotes a field.
- Pane identity and dedupe use `resolverId + target`, not `bindingRef` or `metadata`.
- `kind` values in `bindingRef` are namespaced strings. `lens.plugins.nexus.agent`, `lens.plugins.nexus.thread`, and `lens.plugins.nexus.dm` are Nexus abstractions, not core Lens abstractions.
- Generic pane provenance belongs to `PaneContextBinding`. If a pane carries
  both `chatBinding` and `paneContextBinding`, chat execution identity still
  comes only from `chatBinding`. Pane context may describe subject, purpose,
  scope, and origin, but it cannot retarget chat.

```ts
const nexusThreadBinding: ChatPaneBinding = {
  resolverId: "lens.nexus.conversation",
  target: { mode: "thread", target: "egregore-lens" },
  bindingRef: {
    subject: {
      kind: "lens.plugins.nexus.thread",
      id: "egregore-lens",
      label: "#egregore-lens",
    },
    title: "#egregore-lens",
  },
  metadata: { mode: "thread" },
};

const nexusAgentBinding: ChatPaneBinding = {
  resolverId: "lens.nexus.conversation",
  target: { mode: "session", target: "editor" },
  bindingRef: {
    subject: {
      kind: "lens.plugins.nexus.agent",
      id: "editor",
      label: "editor",
    },
    title: "editor",
  },
  metadata: { mode: "session" },
};
```

`target` is durable carrier data. It must be a plain, acyclic object whose property values are JSON-compatible: strings, finite numbers, booleans, null, arrays, and plain objects only. Functions, symbols, class instances, Dates, Maps, Sets, cyclic graphs, `undefined`, and values that would be dropped or changed by JSON serialization are invalid. Core validates this shape generically, before dedupe, hashing, persistence, or native-boundary serialization, and rejects invalid bindings fail-closed.

### Mermaid diagrams
Files Read and chat render Mermaid fences lazily as non-interactive SVG images.
Copy retains the original text. Enlargement scrolls within the block. Unsupported
configuration, malformed diagrams and render failures show source with an error.

### Whole-message actions
A writable chat declares its whole-message action with
`ChatIdentityContract.messageAction`. Omit it for the default Quote
(regular, agent and direct chats); channel adapters declare Reply
explicitly. Flat row presentation does not identify a channel. Each row
offers at most the declared action, independently of Copy and per-item
answers. Read-only chats do not acquire an action from a row renderer.

Quote attaches the message text to the existing composer tray without
changing the draft. Channel Reply keeps the exact producer message ID in
the existing `Replying to …, message …:` Markdown anchor. It does not create
a separate server-side thread. Both actions are bound to the exact source
visit when the chat supplies a source witness: retained rows on a
replacement Gateway cannot contribute, and an outgoing message carrying a
quote or a reply is fenced to that source. Previously sent quotes and replies
still render on every surface.

### Settled message accessory
A chat owner may supply `ChatMessageAccessoryContext` beside Copy. The
optional renderer receives the role, author kind if present, and settled message body, excluding reply
and quote cards and attachment metadata. It grants no composer, reply or
execution authority. Without a provider, rows stay unchanged.

One Play/Stop button beside Copy reads the full settled assistant reply,
including agent channel and DM posts. No paragraph controls or menu shortcut.
Read prose, list items, table cells and code in source order. Highlight only
the sounding block with a subtle fill. Human, notice, system and tool rows
never offer playback. One successor may synthesize ahead; Stop cancels both.
The realtime peer drains PCM independently of playback (60 seconds maximum
per turn), so a later transcript cannot discard frames waiting on the client.
Visibility may pre-connect one short-lived desktop Codex realtime peer without
message text or microphone access. Only an explicit click selects a binding and
sends plain text by name and revision to `model_speak` in sentence order,
at most 240 characters per segment. `model_pull` returns bounded WAV
frames or progress, never a whole-message blob. Audio is unlocked on tap
and scheduled on the playback clock. Stop, replacement and disposal retire
pending replies and release playback. Only the managed Kokoro default can
prefer Codex realtime; cold or failed starts use Kokoro without replaying audio.
Codex receives delimited passage data. Final assistant transcripts are checked
after streaming: over 5% word edits or missing text disables Codex read-aloud
for this Lens provider session, without logging content or replaying heard audio.
Shutdown retires active, connecting and idle peers and their child processes.
Only failure of the resulting route shows “Voice unavailable”.

## 1. Resolver id law

- Built-in Egregore resolvers use `egregore.*`, including `egregore.session` and `egregore.agent`.
- Plugin resolvers use their plugin namespace, such as `lens.nexus.conversation`.
- A resolver id is globally unique.
- Registering a duplicate resolver id fails loud.
- Unknown resolver ids and registered resolvers that cannot resolve a binding leave the pane mounted but unresolved; neither falls back to the active global session.

### Ownership and lifetime (enforced at registration)

- **Host stamp.** A plugin registers resolvers only through `ctx.chatPlane.registerResolver(resolver)`. The plugin host builds that plane with the activation's resolver lifetime (`createChatPaneBindingResolverLifetime(pluginId, activation)`, issued by the registry; a lifetime the registry did not create is refused) and stamps every registration with `{pluginId, activation}`. The caller supplies only the resolver: extra arguments and any owner-like fields on the resolver are ignored, and the plane gives the plugin no handle on the lifetime. The stamp is read from the registry (`getChatPaneBindingResolverRegistration(id)` returns `{id, owner, ready}`), never by calling `resolve`.
- **Read once, then check.** The host reads the resolver's `id` and `resolve` exactly once each. Only then does it check admission, so a getter that retires the activation is refused. Later resolutions call the captured function and never re-read the plugin's properties.
- **Lifetime: register versus use.** The lifetime is the host's, one per activation, and is kept apart from the host's activation generation, so revoking it never suppresses the host's own error publication. While the activation is activating the plugin may register, but its resolvers serve no backing (`ready: false`, resolution returns `null` without calling them). The host marks the lifetime ready immediately before it publishes the activation as ready; only then do they resolve. The host revokes the lifetime synchronously, before awaiting any plugin code, when the activation ends in any way: deactivation or disable (before the plugin's cleanup, which may be missing, throw or never settle), a retry or re-activation that replaces it (a retry never runs the old cleanup), an activation failure (first step of the failure path, including a failure after registration), and supersession. Revocation closes admission (a retained plane throws "cannot be registered by a retired activation") and removes exactly that lifetime's entries, so a retired owner is never returned, never resolves, and never blocks a same-id successor, which registers without the HMR swap.
- **Retry order.** A retry revokes the outgoing lifetime before it publishes `idle`, so an activation subscriber (they run inline) never sees ready backing from the old activation, and a subscriber that throws cannot prevent the revocation. Each activation reads the module's default export once and publishes that same object as ready.
- **Activation order.** When a new activation loads the SAME plugin object as earlier activations (a reload that returns the same module), it calls `activate()` only after that object's outstanding host-driven work has finished: an `activate()` still running together with the host cleanup that follows it, and any cleanup in progress (after supersession, failure or deactivation; each cleanup records itself when it starts). A shared `deactivate()` (one module object that keeps its current disposer in a module variable, as `lens.nexus` does) therefore cannot run after the successor registered and dispose the successor, and the cleanup is not skipped. A different plugin object (a new module instance) does not wait: its module state is its own, and the late old cleanup still runs and touches only the old entries (pinned by `interopRegistration.test.tsx`). A ready activation replaced by a retry is not cleaned up by the host (unchanged), so its successor does not wait. This is an object-identity guarantee for the same plugin id and the same plugin object; it is not a guarantee that different JavaScript objects cannot share external state.
- **Wait bound.** A same-object successor waits at most 10 s, measured from when it actually starts waiting (after its own load). This is a UI wait bound: it does not cancel the predecessor, it is not a timeout on ordinary activation (an activation with no outstanding predecessor work is never bounded), and it never lets the successor start anyway. On expiry only the still-current waiter publishes one visible error, "The previous plugin instance hasn't finished. Retry after it finishes, or restart Lens."; a waiter superseded while waiting publishes nothing. The timed-out run never activated, so the host calls no cleanup for it; the predecessor's late completion does not resume or activate it and does not overwrite the error or any newer status (the predecessor's own host cleanup still runs). An explicit retry after the predecessor settles activates normally; a retry before then waits again under the same bound. Revocation stays immediate throughout.
- **Resolution.** A plugin resolver's result is used only when the lifetime is still ready after the call returns and the entry was not replaced or disposed during the call; otherwise the result is dropped and resolution is `null`. Built-in resolution is unchanged.
- **Namespace.** A plugin resolver id must be `<pluginId>.<name>`, where `name` is non-empty and contains no dot. The owner is therefore the id without its last segment, and nested plugin ids (`lens.a` and `lens.a.b`) never share a namespace. An id in another plugin's namespace, a nested name, the bare plugin id, a prefix-only match (`lens.ab.x` for `lens.a`) or a built-in id is refused. Both the stamp and the namespace apply; the prefix alone is not ownership.
- **Refusal.** Every refusal throws a `[plugin-gate] <pluginId>: chat pane binding resolver …` error before anything is written. A plugin that does not contain it fails its activation loudly (gate-error panel).
- **Duplicates.** A duplicate id fails loud, including an id a built-in registration already holds; the first registration stays. Under the dev HMR swap a plugin may replace only its own earlier registration.
- **Disposal.** Each registration is its own registry entry, and its disposer removes only that entry, at most once. A disposer from a previous activation, one called again, or a revoked lifetime revoked again never removes a successor, even a successor that registered the same resolver object.
- **Built-in registration** (`registerChatPaneBindingResolver`, or a chat plane created without a lifetime) is unchanged: unowned (`owner: null`, always `ready`), no namespace fence, fail-loud duplicates, HMR replacement, resolution as before. Its disposer follows the same one-entry, at-most-once rule.
- **Restore is unchanged.** Registration-time admission does not change restore policy. A restored binding is checked by shape (I6) as before, and an unknown resolver id (unregistered, revoked, in an unloaded plugin's namespace, or not namespaced at all) stays mounted unresolved (I7).
- **Not covered.** A plugin that imports the core registry directly bypasses the ctx door; the UI import-boundary audit owns that. No production surface reads `resolveChatPaneBinding` yet, so the readiness gate changes no shipped path today.
- **Enforcement.** `src/ui/workbench/protocol/chatPaneBinding.ts` (`createChatPaneBindingResolverLifetime`, `registerOwnedChatPaneBindingResolver`, `getChatPaneBindingResolverRegistration`, `resolveChatPaneBinding`), `src/plugin/chat-plane.ts` (`createChatPlaneContract(lifetime?)`), `src/plugin/registerManifestPlugins.tsx` (`resolverLifetimes`, `revokeResolverLifetime` from `ensureActivated`, its failure path and `deactivateManifestPlugin`; `markReady` before the ready publication); tests `chatPaneBinding.test.ts`, `chat-plane.test.ts`, `registerManifestPlugins.test.tsx` (real host: failed activation with a retained plane, a held unload, retirement and replacement during resolve, an unassisted retry, registering while activating, the idle subscriber during a retry (including one that throws), a single default-export read, overlapping activations of one shared module object whose deactivate calls its module-level current disposer, and held predecessor cleanups; the real `lens.nexus` test shows registration only, since its jsdom activation ends at the interop step).

## 2. Surface and pane carrier law

`chatBinding` is structural identity and may be carried by:

- `SurfaceOpenInput`
- `SurfaceInstance`
- `WorkbenchPane`
- plugin `SurfaceRenderProps`
- `ChatContract.core.identity`

When `chatBinding` is present, workbench dedupe and derived surface ids use it. When absent, core must not infer identity from `activeSession`. The singleton primary chat path, meaning the root main chat, is the only unbound native chat exception and may remain unbound and sessionless. Other native chat panes without `chatBinding` are independent drafts unless `sessionId` is explicitly present.

## 3. Plugin law

Core never names a plugin resolver target shape. A plugin may register a resolver through `ctx.chatPlane`, may open one of its declared surfaces with a `chatBinding`, and may read that binding from render props. The plugin remains responsible for mapping the target to its own data reads and submit handler.

## 4. Invariants

I1. `SurfaceOpenInput.chatBinding` is classified by the C8 open-input policy before shipping.

I2. `SurfaceInstance.chatBinding` is classified by the C1 rehydration schema before shipping.

I3. `surfaceOpenInputFromInstance` preserves `chatBinding`.

I4. `surfaceToPane` and plugin lazy surface props preserve `chatBinding`.

I5. `openSurface` focuses an existing surface only when the existing surface has the same binding. Same extension surface id with a different binding opens a distinct pane.

I6. Invalid or non-durable `chatBinding.target` values are rejected before persistence, dedupe, hashing, or native-boundary serialization.

I7. Unknown resolver ids and unresolved backing from registered resolvers never become `sessionId: activeSession`, including registered resolvers that return null or no backing.

I8. Nexus side chat opens use `chatBinding` and do not retarget an existing mounted pane by global browser events.

I9. If `chatBinding.bindingRef` and `paneContextBinding.subject` or
`paneContextBinding.scope` describe the same role, their durable `kind` and
`id` must agree. Conflicts fail loud before render.

## 5. Exact Nexus briefs

Nexus session briefs retain explicit Gateway, agent and runtime-session identity
when opened from an exact session pane. A roster rename changes the displayed
label, not the captured target. Another agent taking the old name cannot become
the inspected runtime. Persisted brief parameters retain that binding; a
different Gateway does not supply runtime evidence to the old brief.
Lifecycle actions recheck the captured binding at invocation and use the
stable agent ID, not a potentially reused display name. Exact live artifact
views use the same session lane. The legacy durable-artifact endpoint accepts
only a name: exact briefs do not read that name-bound endpoint or inherit its
cache until an exact-source artifact API exists. This limitation does not
hide tool outputs in the transcript or change recorded history.

### Claude Code no-op reply
In an exact Claude Code session, hide the visible assistant text only when a
completed turn's whole visible reply trims to `No response requested.`.
Keep tool rows, recorded messages, and token usage unchanged. An unfinished
or incomplete reply, a longer reply, other harnesses, DMs, and channels are
not subject to this display rule.

### Exact agent side chats (opened from a project)

An agent's chat opened from a project (C35 side targets) is a
`nexus-side-chat` tab with a name-free binding:
`{resolverId: "lens.nexus.conversation", target: {mode: "session",
gatewayUrl, agentId, sessionId}, bindingRef: {subject: {kind:
"lens.plugins.nexus.agent", id: agentId, label: <name>}, title: <name>}}`.

- **Identity.** Exactly those four target keys; the name is never in the
  target. A rename therefore never changes the tab's id, dedupe or restore;
  a new runtime session of the same agent is another identity and another
  tab, and the old tab stays on its session.
- **Tuple agreement.** The conversation reads its authority from params, so
  the plugin builds binding and params from one value, and the side chat
  renders nothing (no history read, observer, composer or controls; one
  short "Unavailable" status) when the params' `mode`, `gatewayUrl`,
  `agentId` or `sessionId` differ from the binding's, when params carry an
  agent-viewpoint `me`, or when a `lens.nexus.conversation` binding is
  neither this form nor the older name-bearing form. The check runs on every
  render, so it covers a restored tab. `target`, `view` and `projectId` are
  display or provenance params, not identity.
- **Name.** The tab follows the agent's current name, read by the exact ids
  from a roster of the captured Gateway only; it updates the `target`
  display param and the title, never the binding.
- **Inspect.** The tab-inspect gesture compares the exact params too, so two
  tabs of agents sharing a display name never both react.
- **Restore.** Unchanged (I6, I7): the binding is checked by shape; the
  resolver is not consulted by the side chat, so a restored tab whose
  resolver is unknown or retired stays mounted and renders from its agreeing
  params, captured Gateway rules included (C35 receiver).
- **Older bindings.** Name-bearing side chats (`openSideChat`) are
  unchanged.

### Exact thread side chats (opened from a project)

A linked thread opened from a project is a `nexus-side-chat` tab bound to
its Gateway and exact name: `{resolverId: "lens.nexus.conversation", target:
{mode: "thread", gatewayUrl, target: <name>}, bindingRef: {subject: {kind:
"lens.plugins.nexus.thread", id: <name>, label: "#<name>"}, title: "#
<name>"}}`.

- **Identity.** Exactly those three target keys. The name IS the identity:
  the Gateway exposes no other thread identifier, so a renamed thread is
  another identity (the old tab's reads fail by name) and a thread deleted
  and re-created under the same name is not told apart. The same name on
  another Gateway is another tab.
- **Classification.** A `lens.nexus.conversation` binding with mode
  `thread` that carries a `gatewayUrl` key is this form or `malformed`; the
  older name-only thread binding (no `gatewayUrl`) is unchanged.
- **Pair agreement.** The side chat renders nothing (one short
  "Unavailable" status, no history read or composer) when params' `mode`,
  `gatewayUrl` or `target` differ from the binding's, or params carry `me`,
  `agentId` or `sessionId`. `projectId` is provenance. The check runs on
  every render, so it covers a restored tab.
- **Name.** Never retitled: the name is the identity.
- **Restore.** Unchanged (I6, I7), and the conversation applies the C35
  receiver rule for threads (captured Gateway only).

## 6. Out of scope

This contract does not define Nexus thread target fields beyond the exact project form in §5, auxiliary lane target fields, archived chat policy, or PACT transcript storage. Those remain owned by their provider or runtime contracts.

## Lane control requests

 reuses the control request renderer and responder in the workbench
attention toast and Projects Needs you rows. Those seats suppress countdowns
and pane shortcuts. URL elicitations expose a sign-in link and use the same
guarded responder for confirmation or decline. Offer replacement unmounts
the previous offer's controls and drafts.
Permission toasts show the intersection of provider options and allowed control
actions in provider order, with their original scope labels. Session grants
must be offered explicitly; never infer them from persistent grants.

A plugin conversation can supply `addOns.controlRequests.requests` and an optional `addOns.controlRequests.settledNotice` through its chat plane. The composer shows unresolved entries for its bound session (with a queue pager when multiple requests wait) and a quiet auto-retiring settled line once no pending request remains. Each control row and action button is keyed by its full offer identity (including gateway, agent, session, runtime, stream incarnation, offer sequence, request ID, and monotonic open instance) and guarded against held pointer/keyboard press releases across request replacement or reconnect reuse, so settling or replacing one request can never leak drafts or activate its replacement without a fresh press. Each entry owns its action labels, optional tones/shortcuts, deadline, expandable details, optional structured form prompt (`kind: "form"`, `formPrompt` fields supporting single-select, multi-select, paired `_other` text companions, boolean, text, and number inputs with per-request draft isolation and required/non-empty Accept gating), submission state and responder. Multi-question sets carry an explicit `formPrompt.layout = "questions"` signal (shared between chat and Needs you) and render one question per page—grouping unpaired `<id>_other` write-in companions onto their base question page—using the shared keyboard-safe `AuxActionCardPager` with page state and held-press guards keyed by exact `${key}\0${requestId}` identity, Enter advancing with focus moved to the next page's control, and user focus preserved outside the card; single-question cards and ordinary multi-field MCP forms (`layout: "form"` or omitted) remain unpaged with all fields and submit visible immediately. Keyboard shortcuts `1`–`4` fire only when no text input or dialog is focused and stay scoped to the owning pane. A click passes the offered action ID (and structured `content` payload for form accepts) to that responder. The provider must verify that the captured request, lane and source still match before delivering the answer. Native sessions continue to consume the session control store.

A Codex form displays “Codex gave up waiting” only for `expired` with
`resolvedBy: "timeout"`. A dismissal with `resolvedBy: "native"` displays the
neutral “Resolved in Codex.” An unrecognized resolution source also receives
neutral wording. Valid `nativeEvidence` is shown in plain language through
hover or details only. The card's label and tone follow the settlement. Other
forms and permissions resolved by a native or unrecognized source show a
neutral settled notice with no actions.

The timeout and neutral resolution cards share the late-answer path. A late
answer uses the ordinary message composer after verifying that the exact
offer is still present and the composer can send to its Gateway, agent,
session and runtime. The message mentions a timeout only for an `expired` /
`timeout` settlement. A neutral resolution sends a follow-up without
attributing who answered. The card offers only Dismiss
when continuation data is missing or unknown, any field is secret, or the
composer cannot send. All panes share the offer's in-flight claim and remove
the card after a send or dismissal.

## Composer command catalog

A plugin conversation can supply `addOns.commands` with a lane-specific
command catalog. The shared composer opens it for a leading slash or through
the add menu. Enter submits an exact catalog name with optional trailing
spaces through the normal composer submission path. While browsing or
completing a partial name, Enter inserts the highlighted enabled command
followed by a space. Tab continues to insert the highlighted enabled command.
Enabled entries can provide a draft hint. Disabled entries expose their reason.
An entry with `acceptsAttachments: false` sends the full draft to the owning
conversation's submit or steer handler, including selected attachments, so the
handler can refuse the command and preserve the draft even after image
capability changes.
The owning conversation retains its lane's execution authority.

Nexus `/compact` refuses drafts with attachments and preserves their text and
attachments. The exact Gateway, agent and runtime session share one held request
and waiter across panes and remounts. Requested and compacting requests block
another submit. A new submit can replace a failed request and clears its failure
line. The request dispatches once on live turn-end evidence newer than the
baseline captured at submission. Status reads leave that baseline intact. For
the same native owner, a newer non-idle
observation from the live stream or a current status read vetoes older idle
proof. Only live idle at a revision newer than the veto can release the hold.
Observer loss leaves the request held while the binding remains valid. To
associate a native episode with the request, Lens requires an explicitly manual
live start received on that lane after dispatch. Bare requests use the guarded
compact IPC dispatch as their baseline. Early observations are provisional and
the lane remains reserved until the request's own reply. A successful reply can
settle a request using an early completion or refusal. A pre-dispatch failure
or explicit IPC rejection takes precedence, cancels any queued pre-write
command cleanly so reconnect cannot emit a late write, restores the draft, and
offers resend while surfacing the cleaned rejection reason visibly alongside
`"Could not compact"` (retaining hover `title` for the full text). Once a
command write is attempted or sent on the observe socket, a lost reply (observer
disconnect or command timeout) is never treated as a clean rejection: Lens
retains the original `clientCommandId` correlation, surfaces an explicit
unconfirmed notice alongside `"Compact status unconfirmed"` (retaining hover
`title` for the full reason), does not restore the draft, and never permits a
fresh-ID resend.
Note requests also require caller-bound prompt admission. The observer processes
prompt failures and compaction starts in source order within a batch. A failed
or cancelled prompt before an owned start marks the request failed, including a
terminal `-32011`. After association, the episode's operation ID and source
survive observer gaps. Its terminal event can settle the request as the first
event after recovery on the same lane. A recovered snapshot can re-establish
its display. An unidentified native start, such as a triggerless Codex start,
remains a lane observation. The correlated Codex command reply releases the
composer request. Queue inspection keeps the original prompt identity and its
delivery evidence.

Keyed `nexus.compaction` events use `started`, `ended` and `cleared`. Lens also
accepts `unknown`, `cancelled`, `expired` and `retired` as clear phases. A keyed
clear removes the matching active strip and transcript row. A clear for the
request's own episode marks it failed when it carries a non-empty `detail`
string. Lens trims the detail and caps it at 500 characters, surfaces the
cleaned failure reason visibly alongside `"Could not compact"` (retaining hover
`title` for the full text), and restores the command with a resend control. A clear
without detail returns the request to idle. Automatic episodes and recovered
snapshots drive the compaction strip. Nexus suppresses a prompt echo only when
its text and client message ID match the request dispatched on that lane.
Saved history also treats a keyed `cleared` as terminal and ignores a later
`ended` for that operation.

## Outgoing delivery on the owning row
For a channel post, Lens mounts a renderer-only outgoing row on the exact
Gateway, channel incarnation and source visit before the write settles. The
Gateway keeps the canonical ID and echoes the opaque client nonce only in the
authenticated author's history. That echo can arrive before the write receipt;
either order uses the same row key and position, and only the canonical echo
marks delivery. The renderer's placement record is never a history anchor or
an entry in the kept copy. A proved refusal can retry the same row with the
same idempotency key; an ambiguous result is shown as unconfirmed without a
retry. A replaced source or channel cannot inherit the send.

An owning adapter may show a locally submitted user message immediately as a
presentation row. Queue receipts and delivery confirmations only change its
status; the adapter keeps the same visual row identity and placement. This
projection is not a canonical transcript entry or a queue mutation. The
renderer supports `sent`, `delivered`, `unconfirmed`, and `failed` on that row;
`sent` here means a local submission, not producer-confirmed delivery. Only
the owning adapter supplies its recorded delivery proof.

`retryOutgoing(rowId)` is offered only for a proved, retryable failure with a
stable presentation row ID. The source must recheck its exact lane, operation,
and current viewer before admitting it. An unconfirmed outcome never opens a
fresh send. The retry keeps the row and must not consume the current draft.

## Transcript reveal

Nexus uses the same skeleton and fade for cold and cached opens, pane
restoration and replacement windows after reconnect. The mounted transcript
measures behind it. For online Gateway sessions, wait for this visit’s
latest history merge on the same lane, including an unchanged page.
The merge and layout share one deadline. A late merge updates the visible
rows without covering them again. Wait for aligned rows, stable geometry and the final
scroll position across two frames, bounded to 600 ms once mounted. Reduced
motion swaps directly. Live updates and older pages leave the chat visible.
The composer remains usable throughout. Gather hands over a message already
visible in the opening chat, so that first handoff skips the skeleton.

Following readers return to the newest row. Deliberately detached readers
return to their retained turn and offset with the unread count intact. A
message link takes precedence. A resize or layout adjustment cannot detach
a following reader. Hidden panes consume no short-page fills. On reveal or
reflow, check for an underfilled viewport without waiting for a scroll.
Paging up expands from the currently mounted window, including live appends.

## Reading during streaming

The shared message view follows a newly opened conversation to its latest
row. Once the reader moves away from the bottom, the view stays detached.
Neither incoming tokens, submitted rows, layout measurements nor a shorter
document imply an intent to follow. The reader can return to the actual
bottom or choose **Jump to latest**. This applies to both desktop and touch
input, including momentum after release. See `tests/browser/chat-follow.mjs`.

## Composer event routing

`lens:composer-set-draft` and `lens:composer-focus` route to one exact owning,
displayed composer instance rather than broadcasting to every mounted composer
sharing a `sessionId` or `surfaceId`.

- Each mounted `ChatPanel` (and `FloatingChatOverlay`) owns a unique
  `composerInstanceId` provided through `ChatComposerOwnerProvider` and shared
  between its transcript history actions (`editMessage`, `branchFromMessage`)
  and its mounted `ComposerInput`.
- `editMessage` captures the originating `sessionId`, `navigationEpoch`, task,
  and target user turn before awaiting `stopSend`, and revalidates all of them
  before mutating live turn state or emitting draft events. On the `edit_rerun`
  branch path it targets the exact returned branch session ID and epoch. Events
  emitted by edit/branch set `targetRequired: true` so a lost target never
  degrades into an unscoped broadcast.
- Only displayed composer instances (connected, not `hidden`, `inert`, or
  `aria-hidden="true"`, not `display: none` or `visibility: hidden`, and not
  occluded underneath an active `.lens-tile-maximized-layer`) may accept draft
  or focus events.
- When an explicit `composerInstanceId` is present, only that displayed
  instance (still matching any supplied `sessionId`, `chatId`, and `surfaceId`)
  may accept the event. When a session/surface-only target matches multiple
  displayed composers (such as a same-session split), deterministic tie-breaking
  selects a single owner (maximized layer, active focus, active tile frame,
  primary scope, most recent interaction, then mount order).
- Deferred `requestAnimationFrame` focus revalidates exact ownership and
  display state when the callback executes, not only when scheduling it.

## Global permission attention

Needs You, inline chat controls and the waiting overlay share one authenticated
permissions snapshot per renderer. No mounted chat, roster membership, online
status or specific harness is required for local requests. A fresh snapshot
supersedes pending rows; preserve an in-flight answer only for the same offer.
Never replay an answer after a gap, change of authority or reconnect.

## Draft edit actions
On phones with speech input, an empty idle draft replaces the disabled
Send icon in place with Record. Recording exposes Stop. Text, attachments,
pending sends and session Stop retain their normal actions.
The shared desktop composer accepts an optional `draftAction` beside Send for a
writable, store-backed draft. A captured selection belongs to that displayed
composer and that draft's exact text and revision. A replacement is a normal
text edit, not a send, an attachment or a command. An intervening edit (even
edit-and-undo), submission, owner change or hidden composer invalidates it.

Nexus supplies a microphone action. Phone dictation defaults to Android SpeechRecognizer
or browser SpeechRecognition, started on the tap without a model probe. Interim words
preview only; the final transcript is inserted raw. The draft guard
still applies. No implicit switch to another audio provider.
Until Stop, a natural recognizer end or silence restarts the same provider.
Retain confirmed words across attempts, never interim guesses. Cancel or
background discards the recording. On service failure keep confirmed words
with an interruption notice. No elapsed-time limit on phone recognition.

On desktop or with High quality selected on phone, a tap captures the draft, obtains a
registry entry for speech-to-text and only after `model_ready` requests microphone access.
The local tracked supervisor can return a warming indication on binding.
While warming, both controls show “Voice starting…” and repeat only the
binding check for up to 15 minutes. Cancel or a changed binding stops the
operation. Do not capture, queue or replay media while warming. Continue
the original tap once ready. Fresh profiles use the desktop supervisor;
an explicitly saved list, including an empty list, overrides these defaults.
The plugin binds `model_listen` to the model name and revision. Ordered
`model_upload` frames stream as recorded. Finishing, or reaching 60 seconds,
requests `model_finish`; only a current draft may accept the final result.
Managed Whisper receives terminology and up to 800 characters of recent prose
from the originating conversation. Only explicit Send of a dictated draft tags
the primary session prompt or bus message with `metadata.origin = "voice"`
and `voiceContext` (cue “sorry”, up to 1024 characters each before, in and after
the captured selection). Gateway owns cleanup at send time. Ordinary typed
sends omit this metadata. Dictation never submits the draft.
Cancel, unmount or backgrounding discards capture and invalidates late results.
Background interruption, including during warm-up, leaves a visible retry
prompt on the mounted composer. Recording requires a fresh tap.
Audio stays transient, with a 6 MiB binary limit.
The operator reviews the inserted text and sends it separately.

## Desktop renderer recovery

Each visible Electron workbench sends an independent 500 ms main-frame heartbeat.
After two seconds of silence the main process requests a best-effort JS stack.
Only bounded symbols and source coordinates enter `lens.renderer.watchdog`.
After eight seconds it restarts an isolated renderer through the window's existing
crash recovery path. Shared processes get only a view reload. Hidden windows,
quit, debugging and unsafe drafts inhibit recovery. A main-loop pause resets the
observation window. A second restart requires one minute of healthy heartbeats.

Session storage holds at most 65,536 UTF-16 units of unsent text per draft,
scoped to its window and conversation. Restore never transmits content or
replays an action. Attachments, in-flight actions, failed storage and ambiguous
draft identity veto automatic recovery while active. Only draft IDs and veto
flags cross watchdog IPC.

CI runs `node scripts/check-hot-paths.cjs` against the committed inventory and
base commit. Remove fixed entries with `--prune`. Dynamic JSON is conservatively
flagged because its size is unknown at review time. Run `npm run test:renderer-perf`
for the production Chromium stress fixture. Each measured phase must have zero
tasks longer than 50 ms and p95 input-to-paint below 100 ms. The second animation
frame estimates the previous frame's presentation time.
