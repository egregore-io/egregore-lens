# Chat Pane Binding Contract — standard-contract spec

Status: SPEC IN PROGRESS (2026-07-06)
Tracker row: C13 in /home/developer/Projects/egregore-lens/docs/contracts/00-index.md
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
  target: { mode: "session", target: "harbor" },
  bindingRef: {
    subject: {
      kind: "lens.plugins.nexus.agent",
      id: "harbor",
      label: "harbor",
    },
    title: "harbor",
  },
  metadata: { mode: "session" },
};
```

`target` is durable carrier data. It must be a plain, acyclic object whose property values are JSON-compatible: strings, finite numbers, booleans, null, arrays, and plain objects only. Functions, symbols, class instances, Dates, Maps, Sets, cyclic graphs, `undefined`, and values that would be dropped or changed by JSON serialization are invalid. Core validates this shape generically, before dedupe, hashing, persistence, or native-boundary serialization, and rejects invalid bindings fail-closed.

## 1. Resolver id law

- Built-in Egregore resolvers use `egregore.*`, including `egregore.session` and `egregore.agent`.
- Plugin resolvers use their plugin namespace, such as `lens.nexus.conversation`.
- A resolver id is globally unique.
- Registering a duplicate resolver id fails loud.
- Unknown resolver ids and registered resolvers that cannot resolve a binding leave the pane mounted but unresolved; neither falls back to the active global session.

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

## 6. Out of scope

This contract does not define Nexus thread target fields, auxiliary lane target fields, archived chat policy, or PACT transcript storage. Those remain owned by their provider or runtime contracts.
