# ContextScopeBinding Contract - standard-contract spec

Status: SPEC IN PROGRESS (2026-07-08)
Tracker row: C17 in ./00-index.md
Origin: sessions are references, not containers that lock the workbench. Surfaces need explicit scope binding that works in any region without reading ambient session state.
> Hub: [00-index.md](./00-index.md)

## 0. Decision - what owns this seam

`ContextScopeBinding` is the generic execution/read binding for panes,
scaffolds, and future terminal surfaces. It answers "which context may this
surface read from or act on?"

It is distinct from C16 `PaneContextBinding`, which answers "what is this pane
about and where did it come from?" `PaneContextBinding` is provenance.
`ContextScopeBinding` is data/control context.

Core owns carrier fields, durability validation, generic materialization,
resolution, pass-through, and fail-loud compatibility gates. Providers own the
meaning of namespaced `ContextRef.kind` values.

Core may name built-in runtime refs such as `egregore.session`. Core must not
enumerate or branch on plugin-owned refs such as `lens.plugins.*`.

## 1. Derived record

```ts
type ContextRef = Readonly<{
  kind: string;
  id: string;
  label?: string;
  role?: string;
  metadata?: DurableMetadata;
}>;

type ContextScopeBinding =
  | Readonly<{
      mode: "fixed";
      target: ContextRef;
    }>
  | Readonly<{
      mode: "scope";
      scope: ContextRef;
      accepts?: readonly string[];
    }>;

type ContextScopeSnapshot = Readonly<{
  sourceSurfaceId?: string;
  activeMainSurface?: Readonly<{
    surfaceId: string;
    contextScopeBinding?: ContextScopeBinding;
    sessionRef?: ContextRef;
  }>;
}>;

type ContextScopeOpenSpec =
  | Readonly<{ source: "none" }>
  | Readonly<{ source: "active" }>
  | Readonly<{ source: "static"; value: ContextScopeBinding }>;

type DurableMetadata = Readonly<Record<string, unknown>>;
```

`ContextRef.kind` is an opaque namespaced string. Core-owned kinds use the
runtime namespace, for example `egregore.session`. Plugin-owned kinds use their
plugin namespace, for example `lens.plugins.nexus.agent`.

Two `ContextRef` values are the same durable ref iff `kind` and `id` are equal.
`label`, `role`, and `metadata` are descriptive and excluded from equality.

## 2. Modes

`fixed` means the surface is bound directly to `target`. Resolution returns
`target` unchanged.

`scope` means the surface is bound to a sessionless scope, such as a project.
Resolution returns the session ref from the main-region active chat only if:

1. the main region has an active surface;
2. that surface carries a `ContextScopeBinding` for the same scope ref;
3. that surface has a chat/session binding that resolves to
   `{ kind: "egregore.session", id: sessionId }`;
4. `accepts` is absent or includes the resolved session ref kind.

If any condition fails, resolution returns `null`.

Resolution must inspect only the main-region active surface identified by
`state.regions.main.activeSurfaceId`. It must not search all surfaces, inspect
focused panes, use region tab order, read `activeSessionId`, read Nexus
`activeLane`, or infer context from plugin globals.

## 3. Carrier law

`contextScopeBinding` may be carried by:

- `SurfaceOpenInput`
- `SurfaceInstance`
- `WorkbenchPane`
- plugin `SurfaceRenderProps`
- native/floating pane payloads
- pane picker open specifications
- scaffold port inputs

`SurfaceOpenInput.contextScopeBinding` is C8 `per-open` state.
`SurfaceInstance.contextScopeBinding` is C1 persisted optional structural state.

Invalid `contextScopeBinding` fails loud at the carrier door that first observes
it. It must not be silently stripped because stripping pushes consumers toward
legacy ambient fallback.

## 4. Compatibility law

If `ContextScopeBinding`, `chatBinding.bindingRef`, `PaneContextBinding`, or
`SurfaceAssociation` describe the same role, durable `kind + id` refs must
agree. Conflicts fail loud before render or during layout rehydration.

`contextScopeBinding` does not participate in workbench dedupe, tab identity,
navigation identity, or chat execution identity.

## 5. Sessionless context law

A project or other scope must not store a session id as part of the scope ref.
The session is supplied by the active chat inside the scope. This is the
specific bug class in the current Projects coding shape: project context and
session backing are coupled and must be separated by a future Projects
migration.

## 6. Known migration pressure

Projects/coding currently stores session identity inside project context. That
violates this contract's sessionless scope law. The migration is tracked in
`../superpowers/plans/2026-07-08-projects-sessionless-context-followup.md`.
