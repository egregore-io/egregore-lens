# Plugin discovery and invocation

Status: Implemented in source; live desktop verification pending.
Owner: Lens kernel; domain interfaces belong to their provider plugins.
Registry: [00-index.md](./00-index.md)

Plugins can discover installed plugins and invoke explicitly exported operations.
The host authorizes each call against the caller's declared dependency and the
user's persisted access decision. Opening another plugin's UI is an operation,
not permission to read its private state or invoke its backend namespace.

## Manifest declarations

A provider declares versioned interfaces in `interop.exports`. Each operation
has an ID, title, description, effect (`read`, `change`, `open`, or `execute`),
permission title/description, input/output schemas, and a `frontend` or `backend`
handler. Contracts use `contractId` and a positive integer `majorVersion`.

A consumer declares `interop.dependencies`, naming either `pluginId` or
`provider: "select"`, plus the contract/version, requested operations, feature,
reason, and whether that dependency is required. These declarations describe
access; they do not grant it. A selected provider receives its own scoped grant.

```json
{
  "capabilities": ["plugins:invoke"],
  "interop": {
    "dependencies": [{
      "pluginId": "lens.nexus",
      "contractId": "lens.nexus.chat",
      "majorVersion": 1,
      "feature": "Open an agent conversation",
      "reason": "Let the user choose a Nexus conversation beside this workspace.",
      "required": false,
      "operations": ["open"]
    }]
  }
}
```

Discovery separately requires `plugins:discover` and user approval. Invocation
requires `plugins:invoke`. Exporting an operation does not require either
consumer capability. Existing `ctx.backend.invoke` remains own-namespace only.

## Public plugin door

```ts
const page = await ctx.plugins.list({ cursor });
// Only from an explicit feature-level "Review access" button:
await ctx.plugins.reviewAccess({ pluginId: "lens.nexus" });

const result = await ctx.plugins.invoke({
  pluginId: "lens.nexus",
  contract: "lens.nexus.chat",
  version: 1,
  operation: "open",
  args: {},
}, { signal });

await ctx.plugins.bind("example.documents", 1, "read", async (args, context) => {
  // context: trusted callerPluginId, cooperative signal, remaining deadlineMs.
  return readDocument(args, context.signal);
});
```

`list` returns `{items, nextCursor}` with installed identity, status, and declared
interfaces; it does not expose leases, credentials, or private state. Unavailable
providers remain visible. Invocation does not install, enable, or silently switch
providers, and it never opens an approval prompt as a side effect.
Frontend providers become callable after their normal Lens surface or command
activation has bound the interface. A cold provider returns `unavailable`;
granting access alone does not activate it. Backend/sidecar boot declarations
do not implicitly authorize eager frontend activation.

`reviewAccess({pluginId}): Promise<void>` opens Settings → Plugins → the exact
caller/provider pair through the kernel's existing navigation bridge. The
actual caller is captured by its plugin context; callers cannot supply another
consumer identity. It requires `plugins:invoke` and a declared dependency.
A fixed declared provider may be missing, so its missing-provider review remains
reachable. A `provider: "select"` target must match installed export metadata:
contract ID, major version, and every requested operation of a dependency.
This private metadata check does not require `plugins:discover` or discovery
approval and exposes no catalog to the caller. Invalid, undeclared, retired, or
unavailable caller/shell targets reject; retirement or shell replacement during
metadata lookup prevents late navigation.
Ordinary navigation/session updates within the same mounted shell retain that
binding and use its latest callbacks; they are not shell retirement.

This is navigation only: no grant, decision mutation, provider activation,
operation execution, automatic approval dialog, or retry. Call it from an
explicit **Review access** user action, never automatically from an invocation
failure. Resolution acknowledges the navigation request, not access approval
or guaranteed rendering. Existing core Allow/Deny/Revoke controls remain the
only decision affordances. Pair state is bounded Settings UI state, not a new
route or authorization store: Back clears it, repeated requests reopen it, and
manual section changes clear it. Global history retains the existing Settings
takeover semantics, not pair-specific history entries.

`PluginInteropError` and the known-code union `PluginInteropErrorCode` are public
imports from `@lens/plugin` (safe implementation module `interopError.ts`). The
private adapter throws that same class. Its `code` retains unknown future host
strings; consumers must handle an unknown code conservatively, never as approval
or proof that an operation did not run. `outcomeUnknown` is preserved, including
lost admission/result replies. No private broker, leases, management APIs, or
transport are exported with the error class. Older Lens kernels without
`reviewAccess` cannot provide this shortcut; consumers must not replace it with
private imports or automatic invocation retries.

Frontend bindings must exactly match declared frontend operations. Python
providers use `host.export_operation(contract, version, operation, handler)`;
the handler receives JSON arguments and an invocation context whose
`cancelled` event is cooperative. Missing, duplicate, or undeclared bindings
fail the plugin's registration rather than creating a callable private door.

## User controls

The plugin overview says **Uses**, followed by dependencies such as Nexus.
**View interfaces** opens a separate consumer-to-provider details view.
That view lists only the interfaces and operations this consumer requests,
including purpose, effect, version, required/optional status and access state.
Provider details also show **Used by** relationships.

Access states are `pending`, `allow`, `deny`, and `revoke`. Only `allow`
authorizes a call. Allow/Deny/Revoke changes host-owned state; it never executes
an operation. Interface-wide decisions expand to the current requested
operation set, not a wildcard over future operations.

Grants live in Lens's `plugin-interop/authority.sqlite3`, outside plugin storage.
They bind caller/provider installation identities and the consumed access
descriptor. Changed schemas, permissions, effects, handlers, or dependency
meaning require review. Unrelated exports and cosmetic version changes do not
expand or invalidate the granted operation. Removal/reinstallation or source
replacement retires the corresponding identity and grants.

## Authority and invocation lifetime

The host supplies opaque caller and provider-owner leases to private kernel
adapters. Plugin contexts receive scoped closures, never management access or
another plugin's lease. Caller identity cannot be supplied in operation args.
The host rechecks declarations, grants, availability and exact ownership at
admission, dispatch, completion, and result disclosure.

Frontend work follows host admission, provider-owned dispatch, provider-owned
settlement and original-caller result retrieval. Backend work goes through the
same broker. A consumer cannot complete a provider's operation.
The private host result command returns a bounded pending/completed response;
it does not occupy an Electron command worker while a provider runs. The public
API still returns one promise and performs no mutation retries.

Cancellation, revocation, timeout or retirement stops new disclosure and signals
cooperative cancellation. It cannot undo an already performed effect or force
arbitrary application code to stop. Dispatched work retains its capacity until
it actually settles. A permanently hung handler can exhaust its bounded slots;
the broker does not free them and pretend the work stopped. Failed calls are
not automatically retried or replayed. `outcomeUnknown` identifies failures
after dispatch; it is not evidence that an effect was rejected.

## Limits and validation

- Request and result: 64 KiB each, measured as UTF-8 JSON.
- Concurrent invocations: 16 globally, 4 per caller; 2 MiB reserved aggregate.
- Invocation deadline: 15 seconds; settlement may outlive it without disclosure.
- Catalog: at most 256 installations; metadata pages at most 192 KiB.
- Manifest: at most 256 KiB; operation descriptor at most 64 KiB.

The supported schema subset is defined in
[`src/plugin/schema/README.md`](../../src/plugin/schema/README.md). It supports
typed objects, arrays, scalars, required properties, enums and bounded ranges;
unknown keywords and references are rejected. JSON values have finite portable
numbers, integral magnitude no greater than `2^53 - 1`, no negative zero,
bounded depth and node count, and no reserved prototype keys. No remote schema
resolution or lossy serialization is permitted.
The complete host response envelope must also survive the existing desktop
serialization and compaction policy unchanged. Unsupported array/depth/line
shapes fail explicitly rather than return a truncated successful result; the
64 KiB byte limit alone is not a promise that every JSON shape is transportable.

Typical errors distinguish denied access, missing capability, unavailable
provider, undeclared operation, invalid input/output, capacity, cancellation,
timeout and retirement. User-facing management must surface these states
without exposing raw credentials, tokens or provider exceptions.

## Trust boundary and non-goals

Lens plugins currently share a trusted process. The scoped API and host checks
prevent accidental or sanctioned-door authority confusion; they are not an OS
sandbox against arbitrary hostile code that imports kernel internals.

This contract does not provide a generic event bus, durable work queue, replay,
agent launch authority, credential sharing, or automatic cross-plugin storage
access. A provider remains responsible for its domain's authorization and
runtime identity. An open-chat acknowledgment means UI navigation only, not
agent existence, message delivery, permission to send/stop, or a chat transcript.

## Nexus chooser interface

Nexus exports `lens.nexus.chat@1`, operation `open`. Its input is an object with
optional `suggestedName` (at most 128 characters); extra properties are refused.
The name is a visible hint, never an agent identity or instruction to launch.
The output is `{ "status": "requested" }`: Nexus requested its own chooser
through its navigation door. This does not certify that a pane rendered.

The human selects the conversation in Nexus. Agent selection captures the
exact agent ID, session ID and Gateway; a missing tuple, old name-only selection
or changed Gateway requires reselection rather than silently adopting a
same-named agent. A launch receipt without that tuple leaves the chooser open
for explicit selection. Existing human thread and DM controls remain Nexus's
responsibility, not operations granted to the consumer.

## Video range proposals

The separate optional `lens.nexus.range@1` contract is restricted to
`lens.video`. A grant for chat navigation grants none of these operations.
`editors` (read) lists eligible local non-human Nexus agents (at most 32) under
a write-authenticated Gateway so the operator can choose any active agent.
On an explicit send gesture, `prepare` (read) resolves the selected local agent
(by `agentId`, `preferredName`, or first online local agent) and returns a
two-minute one-shot target token with `(agentId, name, sessionId)`.
The operator confirms the agent, skill, session, and text before `dispatch`
(execute). Nexus consumes the target once, rechecks the exact tuple, and uses
the existing exact-session prompt journal. No launch, media, filesystem access,
or automatic retry. A receipt confirms queue admission, not completion.

`proposal` (read) accepts only an opaque ID from a confirmed submission.
Nexus retains the Gateway, agent, and session binding in its own storage
across restarts for one hour. It never replays a send on activation.
While the agent works, `proposal` returns `{ proposal: "", state, activity }`
with a bounded (<=240 char) status summary from the latest post-dispatch hook
or tool event so the operator can watch progress live. Once a matching
structured reply containing `returnId` appears, it returns only that validated
JSON payload (`state: "ready"`), never a raw transcript.
Video polls while the submitted note is selected, validates the proposal
against project, revision, comment, and half-open frame interval, and requires
separate acceptance. After expiry use manual handoff.
Video owns range notes inside its plugin data space, not file-line comments.

## Linked-plugin development

The dev server retains strict filesystem serving. It adds only realpath-resolved
linked plugin roots under `plugins/` whose directory name matches their manifest
ID; it does not allow a home directory or disable `fs.strict`. CodeMirror and
Lezer packages are deduplicated with the host so linked editors share module
identity. This development support grants no runtime interop access and is not
live desktop or provider acceptance evidence.

### Interrupted renderer registration

The kernel may retry a transport failure during bootstrap, frontend binding or
activation on the same live handle. Retry only the interrupted registration
step, at most ten times with exponential delay from 250 ms to 5 s. Retirement
cancels the delay. A revoked or replaced lease, denial or invalid binding
remains an error. Record stage, plugin id, attempt and next delay without
payloads or leases. This does not retry plugin code, invocation or dispatch.
