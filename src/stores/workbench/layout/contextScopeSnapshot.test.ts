import { describe, expect, it } from "vitest";
import { createDefaultLayout, createIdFactory, openSurface } from "@/ui/workbench/protocol/layoutReducer";
import { markNavDriven } from "@/ui/workbench/contracts/conformanceGate";
import { contextScopeSnapshotFromLayoutState } from "./contextScopeSnapshot";

const projectScope = {
  mode: "scope" as const,
  scope: { kind: "lens.project", id: "project-a" },
};

describe("contextScopeSnapshotFromLayoutState", () => {
  it("reads only the main-region active surface", () => {
    const ids = createIdFactory(0);
    const withMain = openSurface(
      createDefaultLayout(ids),
      {
        kind: "chat",
        title: "Project chat",
        regionAffinity: "main",
        navProvenance: markNavDriven("to"),
        sessionId: "session-a",
        contextScopeBinding: projectScope,
      },
      ids,
    ).state;
    const withRight = openSurface(
      withMain,
      {
        kind: "chat",
        title: "Right chat",
        regionAffinity: "right",
        sessionId: "wrong-session",
        contextScopeBinding: {
          mode: "scope",
          scope: { kind: "lens.project", id: "wrong-project" },
        },
      },
      ids,
    ).state;

    expect(contextScopeSnapshotFromLayoutState(withRight).activeMainSurface).toEqual({
      surfaceId: withRight.regions.main.activeSurfaceId,
      contextScopeBinding: projectScope,
      sessionRef: { kind: "egregore.session", id: "session-a" },
    });
  });

  it("returns no active main surface when the main surface has no context", () => {
    const ids = createIdFactory(0);
    const state = openSurface(
      createDefaultLayout(ids),
      {
        kind: "settings",
        title: "Settings",
        regionAffinity: "main",
        navProvenance: markNavDriven("to"),
      },
      ids,
    ).state;

    expect(contextScopeSnapshotFromLayoutState(state).activeMainSurface).toBeUndefined();
  });
});
