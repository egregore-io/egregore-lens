# Chat Pane Binding Contract — standard-contract spec

Status: SPEC IN PROGRESS (2026-07-06)
Tracker row: C13 in /home/user/Projects/egregore-lens/docs/contracts/00-index.md
Origin: side-chat panes mirrored the active chat because pane identity was inferred from ambient session state or mutable params instead of an explicit chat target.
> Hub: [00-index.md](./00-index.md)

## 0. Decision — what owns this seam

Chat pane identity is resolver-owned. A workbench pane may render chat without being an Egregore runtime session. `sessionId` is one possible resolved backing, not the identity of every chat pane.

Core owns the carrier and resolver registry:

```ts
type ChatPaneBinding = {
  resolverId: string;
  target: Record<string, unknown>;
};
```

Resolvers own target meaning. Core may route by `resolverId`, compare bindings by generic stable serialization, and ask the registered resolver for resolved backing. Core must not branch on plugin target fields.

## 1. Resolver id law

- Built-in Egregore resolvers use `egregore.*`, including `egregore.session` and `egregore.agent`.
- Plugin resolvers use their plugin namespace, such as `lens.nexus.conversation`.
- A resolver id is globally unique.
- Registering a duplicate resolver id fails loud.
- Unknown resolver ids leave the pane mounted but unresolved; they do not fall back to the active global session.

## 2. Surface and pane carrier law

`chatBinding` is structural identity and may be carried by:

- `SurfaceOpenInput`
- `SurfaceInstance`
- `WorkbenchPane`
- plugin `SurfaceRenderProps`
- `ChatContract.core.identity`

When `chatBinding` is present, workbench dedupe and derived surface ids use it. When absent, a native chat pane is an independent draft unless `sessionId` is explicitly present.

## 3. Plugin law

Core never names a plugin resolver target shape. A plugin may register a resolver through `ctx.chatPlane`, may open one of its declared surfaces with a `chatBinding`, and may read that binding from render props. The plugin remains responsible for mapping the target to its own data reads and submit handler.

## 4. Invariants

I1. `SurfaceOpenInput.chatBinding` is classified by the C8 open-input policy before shipping.

I2. `SurfaceInstance.chatBinding` is classified by the C1 rehydration schema before shipping.

I3. `surfaceOpenInputFromInstance` preserves `chatBinding`.

I4. `surfaceToPane` and plugin lazy surface props preserve `chatBinding`.

I5. `openSurface` focuses an existing surface only when the existing surface has the same binding. Same extension surface id with a different binding opens a distinct pane.

I6. Unknown plugin resolver targets never become `sessionId: activeSession`.

I7. Nexus side chat opens use `chatBinding` and do not retarget an existing mounted pane by global browser events.

## 5. Out of scope

This contract does not define Nexus thread target fields, auxiliary lane target fields, archived chat policy, or PACT transcript storage. Those remain owned by their provider or runtime contracts.
