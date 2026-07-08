import { describe, expect, it } from "vitest";
import { surfaceToPane } from "@/ui/workbench/surfaces/surfacePaneBridge";
import {
  createDefaultLayout,
  createIdFactory,
  dockFloatingSurface,
  floatSurface,
  openSurface,
  restoreRegion,
  setSurfaceContextScopeBinding,
  splitSurface,
} from "./layoutReducer";
import { surfaceOpenInputFromInstance, type SurfaceInstance } from "./tiling";
import type { ContextScopeBinding } from "./contextScopeBinding";

const ctx: ContextScopeBinding = {
  mode: "fixed",
  target: { kind: "egregore.session", id: "session-a" },
};

const base = (over: Partial<SurfaceInstance> = {}): SurfaceInstance => ({
  id: "s1",
  kind: "context",
  title: "Context",
  closePolicy: "close-leaf",
  regionAffinity: "right",
  ...over,
});

describe("context scope binding pass-through", () => {
  it("surfaceOpenInputFromInstance copies contextScopeBinding", () => {
    expect(
      surfaceOpenInputFromInstance(base({ contextScopeBinding: ctx }))
        .contextScopeBinding,
    ).toEqual(ctx);
  });

  it("surfaceOpenInputFromInstance omits contextScopeBinding when absent", () => {
    expect("contextScopeBinding" in surfaceOpenInputFromInstance(base())).toBe(
      false,
    );
  });

  it("surfaceToPane copies contextScopeBinding onto the WorkbenchPane", () => {
    expect(surfaceToPane(base({ contextScopeBinding: ctx }), true).contextScopeBinding).toEqual(ctx);
  });

  it("context scope does not fabricate chat routing on derived pane input", () => {
    const surface = base({ contextScopeBinding: ctx });
    expect(surfaceToPane(surface, true).chatBinding).toBeUndefined();
    expect(surfaceOpenInputFromInstance(surface).chatBinding).toBeUndefined();
  });
});

describe("context scope binding survives real reducer derivation paths", () => {
  it("splitSurface preserves contextScopeBinding on the new leaf", () => {
    const ids = createIdFactory();
    const layout = restoreRegion(createDefaultLayout(ids), "right", ids);
    const opened = openSurface(
      layout,
      { kind: "context", regionAffinity: "right", contextScopeBinding: ctx },
      ids,
    );
    const source = opened.state.surfaces[opened.surfaceId]!;

    const split = splitSurface(
      opened.state,
      opened.surfaceId,
      "row",
      surfaceOpenInputFromInstance(source),
      ids,
    );

    expect(split.surfaceId).not.toBe(opened.surfaceId);
    expect(split.state.surfaces[split.surfaceId]!.contextScopeBinding).toEqual(
      ctx,
    );
  });

  it("floatSurface -> dockFloatingSurface preserves context on the moved instance", () => {
    const ids = createIdFactory();
    const layout = restoreRegion(createDefaultLayout(ids), "right", ids);
    const opened = openSurface(
      layout,
      { kind: "context", regionAffinity: "right", contextScopeBinding: ctx },
      ids,
    );

    const floated = floatSurface(opened.state, opened.surfaceId, ids);
    expect(floated.surfaces[opened.surfaceId]!.contextScopeBinding).toEqual(
      ctx,
    );
    const overlayId = floated.floating[0]!.id;

    const docked = dockFloatingSurface(floated, overlayId, "right", ids);

    expect(docked.surfaces[opened.surfaceId]!.contextScopeBinding).toEqual(ctx);
  });

  it("clears stale contextScopeBinding when an existing surface is reopened without context", () => {
    const ids = createIdFactory(0);
    const opened = openSurface(
      restoreRegion(createDefaultLayout(ids), "right", ids),
      { kind: "explorer", regionAffinity: "right", contextScopeBinding: ctx },
      ids,
    );

    const reopened = openSurface(
      opened.state,
      { kind: "explorer", regionAffinity: "right" },
      ids,
    );

    expect(reopened.surfaceId).toBe(opened.surfaceId);
    expect(
      reopened.state.surfaces[reopened.surfaceId]!.contextScopeBinding,
    ).toBeUndefined();
  });
});

describe("context scope binding morph", () => {
  it("morphs a surface from fixed to scope binding through the explicit operation", () => {
    const ids = createIdFactory(0);
    const opened = openSurface(
      createDefaultLayout(ids),
      {
        kind: "context",
        title: "Ctx",
        contextScopeBinding: {
          mode: "fixed",
          target: { kind: "egregore.session", id: "session-a" },
        },
      },
      ids,
    );
    const next = setSurfaceContextScopeBinding(opened.state, opened.surfaceId, {
      mode: "scope",
      scope: { kind: "lens.project", id: "project-a" },
    });
    expect(next.surfaces[opened.surfaceId]!.contextScopeBinding).toEqual({
      mode: "scope",
      scope: { kind: "lens.project", id: "project-a" },
    });
  });

  it("clears the binding when morphed to undefined", () => {
    const ids = createIdFactory(0);
    const opened = openSurface(
      createDefaultLayout(ids),
      {
        kind: "context",
        title: "Ctx",
        contextScopeBinding: {
          mode: "fixed",
          target: { kind: "egregore.session", id: "session-a" },
        },
      },
      ids,
    );
    const next = setSurfaceContextScopeBinding(
      opened.state,
      opened.surfaceId,
      undefined,
    );
    expect(next.surfaces[opened.surfaceId]!.contextScopeBinding).toBeUndefined();
  });

  it("rejects invalid morph bindings", () => {
    const ids = createIdFactory(0);
    const opened = openSurface(
      createDefaultLayout(ids),
      { kind: "context", title: "Ctx" },
      ids,
    );
    expect(() =>
      setSurfaceContextScopeBinding(opened.state, opened.surfaceId, {
        mode: "scope",
        scope: { kind: "lens.project", id: "p1", sessionId: "illegal" },
      } as never),
    ).toThrow(/Invalid contextScopeBinding/);
  });

  it("rejects a morph that conflicts with the surface chat binding", () => {
    const ids = createIdFactory(0);
    const opened = openSurface(
      createDefaultLayout(ids),
      {
        kind: "context",
        title: "Ctx",
        chatBinding: {
          resolverId: "nexus",
          target: { mode: "thread", target: "session-a" },
          bindingRef: {
            subject: { kind: "egregore.session", id: "session-a" },
          },
        },
      },
      ids,
    );

    expect(() =>
      setSurfaceContextScopeBinding(opened.state, opened.surfaceId, {
        mode: "fixed",
        target: { kind: "egregore.session", id: "session-b" },
      }),
    ).toThrow(/conflicts with chatBinding subject/);
  });

  it("preserves terminalBinding across surfaceOpenInputFromInstance and surfaceToPane", () => {
    const terminalBinding = {
      endpoint: {
        providerId: "lens.plugins.nexus.terminal",
        endpointId: "agent:harbor",
        title: "harbor",
        writable: true,
      },
    } as const;
    const surface = base({ kind: "terminal", terminalBinding });

    expect(surfaceOpenInputFromInstance(surface).terminalBinding).toEqual(
      terminalBinding,
    );
    expect(surfaceToPane(surface, true).terminalBinding).toEqual(terminalBinding);
  });

  it("terminalBinding does not fabricate chat routing on the derived pane input", () => {
    const surface = base({
      kind: "terminal",
      terminalBinding: {
        endpoint: {
          providerId: "lens.plugins.nexus.terminal",
          endpointId: "agent:harbor",
        },
      },
    });

    expect(surfaceOpenInputFromInstance(surface).chatBinding).toBeUndefined();
    expect(surfaceToPane(surface, true).chatBinding).toBeUndefined();
  });
});
