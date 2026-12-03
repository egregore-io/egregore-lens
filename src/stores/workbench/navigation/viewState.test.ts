import { describe, expect, it } from "vitest";
import { deriveViewState, type DeriveViewStateInput } from "./viewState";
import type { WorkbenchLayoutState, SurfaceInstance } from "@/ui/workbench/protocol/tiling";
import type { ViewRef } from "./viewRef";

const surface = (over: Partial<SurfaceInstance>): SurfaceInstance => ({
  id: "s",
  kind: "chat",
  title: "",
  closePolicy: "close-leaf",
  regionAffinity: "main",
  ...over,
});

function layout(
  surfaces: SurfaceInstance[],
  activeSurfaceId = surfaces[0]?.id ?? "",
  mainActiveSurfaceId?: string,
): WorkbenchLayoutState {
  const stubRegion = (id: import("@/ui/workbench/protocol/tiling").RegionId) =>
    ({
      id,
      mode: "open",
      capabilities: { close: false, collapse: false, resize: false, tile: false },
      tree: null,
      activeSurfaceId: null,
      size: 0,
    }) as import("@/ui/workbench/protocol/tiling").RegionLayout;
  const mainRegion = {
    ...stubRegion("main"),
    activeSurfaceId: mainActiveSurfaceId ?? activeSurfaceId,
  };
  return {
    schemaVersion: 2,
    activeRegionId: "main",
    activeSurfaceId,
    regions: {
      left: stubRegion("left"),
      main: mainRegion,
      right: stubRegion("right"),
      bottom: stubRegion("bottom"),
    },
    surfaces: Object.fromEntries(surfaces.map((s) => [s.id, s])),
    floating: [],
    maximized: null,
  };
}

// A paramPolicy that allows nothing — for tests that don't need durable params.
const noParams = (_ref: ViewRef): readonly string[] => [];

// A paramPolicy that allows specific keys per ref kind/id.
function allowPolicy(
  allowed: readonly string[],
): (ref: ViewRef) => readonly string[] {
  return () => allowed;
}

const base: Omit<DeriveViewStateInput, "layout"> = {
  activeSessionId: null,
  activeTakeoverViewId: null,
  activePage: null,
  marketplaceSubView: null,
  paramPolicy: noParams,
};

describe("deriveViewState", () => {
  it("session — chat surface in main + active session", () => {
    const result = deriveViewState({
      ...base,
      layout: layout([surface({ id: "s1", kind: "chat" })]),
      activeSessionId: "sess-1",
    });
    expect(result.ref).toEqual({ kind: "session", sessionId: "sess-1" });
    expect(result.surfaceIds).toEqual(["s1"]);
  });

  it("session — no main surface + active session", () => {
    const result = deriveViewState({
      ...base,
      layout: layout([]),
      activeSessionId: "sess-2",
    });
    expect(result.ref).toEqual({ kind: "session", sessionId: "sess-2" });
    expect(result.surfaceIds).toEqual([]);
  });

  it("null — chat surface owns main but no active session", () => {
    const result = deriveViewState({
      ...base,
      layout: layout([surface({ id: "s1", kind: "chat" })]),
      activeSessionId: null,
    });
    expect(result.ref).toBeNull();
    expect(result.surfaceIds).toEqual([]);
  });

  it("extension-surface — extension surface owns main, no takeover, primitive params allowed", () => {
    const result = deriveViewState({
      ...base,
      paramPolicy: allowPolicy(["projectId", "count", "flag"]),
      layout: layout([
        surface({
          id: "s-ext",
          kind: "extension",
          extensionId: "my-ext",
          extensionSurfaceId: "surface-a",
          params: { projectId: "proj-1", count: 2, flag: true },
        }),
      ]),
    });
    expect(result.ref).toEqual({
      kind: "extension-surface",
      extensionId: "my-ext",
      extensionSurfaceId: "surface-a",
      params: { projectId: "proj-1", count: 2, flag: true },
    });
    expect(result.surfaceIds).toEqual(["s-ext"]);
  });

  it("extension-surface — a sub-view seat is named on every view, its default one included (C-005 split)", () => {
    const ext = layout([
      surface({ id: "cc-second", kind: "extension", extensionId: "lens.projects", extensionSurfaceId: "projects-dashboard", params: { projectId: "p1" } }),
    ]);
    const seat = (id: string) => id === "cc-second";
    const atDefault = deriveViewState({ ...base, paramPolicy: allowPolicy(["projectId"]), layout: ext, extensionSubView: () => null, extensionSubViewSeat: seat });
    expect(atDefault.ref).toEqual({
      kind: "extension-surface",
      extensionId: "lens.projects",
      extensionSurfaceId: "projects-dashboard",
      params: { projectId: "p1" },
      surfaceId: "cc-second",
    });
    const atThreads = deriveViewState({ ...base, paramPolicy: allowPolicy(["projectId"]), layout: ext, extensionSubView: () => ({ tab: "threads" }), extensionSubViewSeat: seat });
    expect(atThreads.ref).toMatchObject({ subView: { tab: "threads" }, surfaceId: "cc-second" });
    // A surface without a seat stays as before: no surfaceId.
    const plain = deriveViewState({ ...base, paramPolicy: allowPolicy(["projectId"]), layout: ext, extensionSubView: () => null, extensionSubViewSeat: () => false });
    expect(plain.ref).not.toHaveProperty("surfaceId");
  });

  it("terminal — terminal surface owns main with a binding", () => {
    const terminalBinding = {
      endpoint: {
        providerId: "lens.plugins.nexus.terminal",
        endpointId: "agent:harbor",
        title: "harbor",
        writable: true,
      },
    };
    const result = deriveViewState({
      ...base,
      layout: layout([
        surface({
          id: "s-term",
          kind: "terminal",
          title: "harbor terminal",
          terminalBinding,
        }),
      ]),
    });
    expect(result.ref).toEqual({
      kind: "terminal",
      terminalBinding,
      title: "harbor terminal",
    });
    expect(result.surfaceIds).toEqual(["s-term"]);
  });

  it("extension-surface — strips non-primitive params even if declared", () => {
    const result = deriveViewState({
      ...base,
      paramPolicy: allowPolicy(["name", "nested", "arr"]),
      layout: layout([
        surface({
          id: "s-ext",
          kind: "extension",
          extensionId: "my-ext",
          extensionSurfaceId: "surface-b",
          params: { name: "hello", nested: { x: 1 }, arr: [1, 2] },
        }),
      ]),
    });
    expect(result.ref).toEqual({
      kind: "extension-surface",
      extensionId: "my-ext",
      extensionSurfaceId: "surface-b",
      params: { name: "hello" },
    });
  });

  it("null — malformed extension surface missing extensionSurfaceId records no entry", () => {
    const result = deriveViewState({
      ...base,
      layout: layout([
        surface({ id: "s-ext", kind: "extension", extensionId: "my-ext" }), // no extensionSurfaceId
      ]),
    });
    expect(result.ref).toBeNull();
    expect(result.surfaceIds).toEqual([]);
  });

  it("null — extension surface missing extensionId records no entry", () => {
    const result = deriveViewState({
      ...base,
      layout: layout([
        surface({ id: "s-ext", kind: "extension", extensionSurfaceId: "surf" }), // no extensionId
      ]),
    });
    expect(result.ref).toBeNull();
  });

  it("takeover wins over main extension surface and carries params", () => {
    const result = deriveViewState({
      ...base,
      paramPolicy: allowPolicy(["projectId", "sessionId"]),
      layout: layout([
        surface({
          id: "s-ext",
          kind: "extension",
          extensionId: "coding-ext",
          extensionSurfaceId: "coding-surface",
          params: { projectId: "proj-x", sessionId: "sess-y" },
        }),
      ]),
      activeTakeoverViewId: "view-coding",
    });
    expect(result.ref).toEqual({
      kind: "takeover",
      viewDefId: "view-coding",
      params: { projectId: "proj-x", sessionId: "sess-y" },
    });
    expect(result.surfaceIds).toEqual(["s-ext"]);
  });

  it("takeover wins over chat surface and uses empty params", () => {
    const result = deriveViewState({
      ...base,
      layout: layout([surface({ id: "s-chat", kind: "chat" })]),
      activeTakeoverViewId: "view-settings",
    });
    expect(result.ref).toEqual({
      kind: "takeover",
      viewDefId: "view-settings",
      params: {},
    });
    expect(result.surfaceIds).toEqual(["s-chat"]);
  });

  it("takeover wins even when activePage is also set", () => {
    const result = deriveViewState({
      ...base,
      layout: layout([surface({ id: "s-chat", kind: "chat" })]),
      activeTakeoverViewId: "view-settings",
      activePage: "extensions",
    });
    expect(result.ref).toEqual({
      kind: "takeover",
      viewDefId: "view-settings",
      params: {},
    });
  });

  it("app-page — non-marketplace page", () => {
    const result = deriveViewState({
      ...base,
      layout: layout([]),
      activePage: "extensions",
    });
    expect(result.ref).toEqual({ kind: "app-page", page: "extensions" });
    expect(result.surfaceIds).toEqual([]);
  });

  it("app-page — agents", () => {
    const result = deriveViewState({
      ...base,
      layout: layout([]),
      activePage: "agents",
    });
    expect(result.ref).toEqual({ kind: "app-page", page: "agents" });
  });

  it("marketplace — profiles with explicit subView", () => {
    const result = deriveViewState({
      ...base,
      layout: layout([]),
      activePage: "profiles",
      marketplaceSubView: { kind: "agent", profileId: "p-1" },
    });
    expect(result.ref).toEqual({
      kind: "marketplace",
      page: "profiles",
      subView: { kind: "agent", profileId: "p-1" },
    });
    expect(result.surfaceIds).toEqual([]);
  });

  it("marketplace — scaffolds defaults subView to catalog when null", () => {
    const result = deriveViewState({
      ...base,
      layout: layout([]),
      activePage: "scaffolds",
      marketplaceSubView: null,
    });
    expect(result.ref).toEqual({
      kind: "marketplace",
      page: "scaffolds",
      subView: { kind: "catalog" },
    });
  });

  it("null — non-chat/non-extension main surface, no active session", () => {
    const result = deriveViewState({
      ...base,
      layout: layout([surface({ id: "s1", kind: "shell" })]),
    });
    expect(result.ref).toBeNull();
    expect(result.surfaceIds).toEqual([]);
  });

  it("null — empty layout, no session, no page, no takeover", () => {
    const result = deriveViewState({
      ...base,
      layout: layout([]),
    });
    expect(result.ref).toBeNull();
    expect(result.surfaceIds).toEqual([]);
  });

  it("picks the active surface when multiple main surfaces exist", () => {
    const s1 = surface({ id: "s1", kind: "extension", extensionId: "e1", extensionSurfaceId: "es1" });
    const s2 = surface({ id: "s2", kind: "extension", extensionId: "e2", extensionSurfaceId: "es2" });
    const result = deriveViewState({
      ...base,
      layout: layout([s1, s2], "s2"),
    });
    expect(result.ref).toMatchObject({ kind: "extension-surface", extensionId: "e2" });
    expect(result.surfaceIds).toEqual(expect.arrayContaining(["s1", "s2"]));
    expect(result.surfaceIds).toHaveLength(2);
  });

  it("uses MAIN REGION activeSurfaceId, not global activeSurfaceId, when focus is in another region", () => {
    // Main region has a chat surface (s-main); global focus is on a surface in the
    // right region (s-right, not in main). Without the fix, s-right would be the
    // "active main surface" because it matches activeSurfaceId — giving the wrong
    // ViewRef (null, since s-right isn't in main). The fix reads regions.main first.
    const sMain = surface({ id: "s-main", kind: "chat", regionAffinity: "main" });
    const sRight = surface({ id: "s-right", kind: "chat", regionAffinity: "right" });
    // Global activeSurfaceId points at s-right (focus is there).
    // regions.main.activeSurfaceId points at s-main (the main region's own record).
    const l = layout([sMain, sRight], "s-right", "s-main");
    const result = deriveViewState({
      ...base,
      layout: l,
      activeSessionId: "sess-main",
    });
    // Should derive session from the MAIN region's surface (s-main), not null.
    expect(result.ref).toEqual({ kind: "session", sessionId: "sess-main" });
  });

  // ---- ALLOWLIST (fail-closed) tests ----

  it("declared extension surface: only declared params enter history (drops transients)", () => {
    // paramPolicy declares only "projectId" as durable.
    // "edit" and "detail" are transient; "anythingElse" is unknown non-empty.
    // All three must be stripped under fail-closed allowlist.
    const result = deriveViewState({
      ...base,
      paramPolicy: allowPolicy(["projectId"]),
      layout: layout([
        surface({
          id: "s-ext",
          kind: "extension",
          extensionId: "lens.projects",
          extensionSurfaceId: "projects-dashboard",
          params: { projectId: "p1", edit: "1", detail: "1", anythingElse: "x" },
        }),
      ]),
    });
    expect(result.ref).toEqual({
      kind: "extension-surface",
      extensionId: "lens.projects",
      extensionSurfaceId: "projects-dashboard",
      params: { projectId: "p1" },
    });
  });

  it("undeclared extension surface: preserves ZERO non-identity params (fail-closed)", () => {
    // paramPolicy returns [] — unknown surface. Even non-empty params are dropped.
    const result = deriveViewState({
      ...base,
      paramPolicy: noParams,
      layout: layout([
        surface({
          id: "s-ext",
          kind: "extension",
          extensionId: "unknown-ext",
          extensionSurfaceId: "unknown-surface",
          params: { foo: "bar" },
        }),
      ]),
    });
    expect(result.ref).toEqual({
      kind: "extension-surface",
      extensionId: "unknown-ext",
      extensionSurfaceId: "unknown-surface",
      params: {},
    });
  });

  it("Action Board: route params survive, transients drop", () => {
    // Action Board declares filter/project/projectId/q/view as durable.
    const actionBoardPolicy = allowPolicy(["filter", "project", "projectId", "q", "view"]);
    const result = deriveViewState({
      ...base,
      paramPolicy: actionBoardPolicy,
      layout: layout([
        surface({
          id: "s-ab",
          kind: "extension",
          extensionId: "lens.action-board",
          extensionSurfaceId: "action-board",
          params: {
            filter: "today",
            project: "My Project",
            projectId: "proj-123",
            q: "search-term",
            view: "kanban",
            detail: "1", // transient — must be dropped
          },
        }),
      ]),
    });
    expect(result.ref).toEqual({
      kind: "extension-surface",
      extensionId: "lens.action-board",
      extensionSurfaceId: "action-board",
      params: {
        filter: "today",
        project: "My Project",
        projectId: "proj-123",
        q: "search-term",
        view: "kanban",
      },
    });
  });

  it("Coding Mode takeover: keeps projectId + sessionId, drops transient edit", () => {
    // Takeover params come from the extension surface params while the takeover
    // is active. Policy declares projectId + sessionId as the durable keys.
    const codingPolicy = allowPolicy(["projectId", "sessionId"]);
    const result = deriveViewState({
      ...base,
      paramPolicy: codingPolicy,
      layout: layout([
        surface({
          id: "s-coding",
          kind: "extension",
          extensionId: "lens.projects",
          extensionSurfaceId: "project-coding",
          params: { projectId: "proj-1", sessionId: "sess-1", edit: "1" },
        }),
      ]),
      activeTakeoverViewId: "coding",
    });
    expect(result.ref).toEqual({
      kind: "takeover",
      viewDefId: "coding",
      params: { projectId: "proj-1", sessionId: "sess-1" },
    });
  });

  it("extension-surface formerly-transient 'edit' param is stripped by fail-closed allowlist (projects dashboard)", () => {
    // Projects dashboard declares only ["projectId"] as durable — "edit" is not in the
    // allowlist so it's stripped (same result as the old denylist, new mechanism).
    const result = deriveViewState({
      ...base,
      paramPolicy: allowPolicy(["projectId"]),
      layout: layout([
        surface({
          id: "s-ext",
          kind: "extension",
          extensionId: "projects-ext",
          extensionSurfaceId: "dashboard",
          params: { projectId: "p1", edit: "1" },
        }),
      ]),
    });
    expect(result.ref).toEqual({
      kind: "extension-surface",
      extensionId: "projects-ext",
      extensionSurfaceId: "dashboard",
      params: { projectId: "p1" },
    });
  });

  it("extension-surface 'detail' param dropped by fail-closed allowlist (Action Board)", () => {
    // Action Board declares filter/project/projectId/q/view but NOT "detail".
    const result = deriveViewState({
      ...base,
      paramPolicy: allowPolicy(["filter", "project", "projectId", "q", "view"]),
      layout: layout([
        surface({
          id: "s-ext",
          kind: "extension",
          extensionId: "projects-ext",
          extensionSurfaceId: "action-board",
          params: { projectId: "p1", detail: "1" },
        }),
      ]),
    });
    expect(result.ref).toMatchObject({
      kind: "extension-surface",
      params: { projectId: "p1" },
    });
  });

  it("extension-surface: undeclared params emptied to '' are also dropped (fail-closed catches them too)", () => {
    // Old rule: drop params emptied to "". New rule: drop anything not allow-listed.
    // Both produce the same result for a declared-nothing surface.
    const result = deriveViewState({
      ...base,
      paramPolicy: allowPolicy(["projectId"]),
      layout: layout([
        surface({
          id: "s-ext",
          kind: "extension",
          extensionId: "projects-ext",
          extensionSurfaceId: "dashboard",
          params: { projectId: "p1", reveal: "" },
        }),
      ]),
    });
    expect(result.ref).toMatchObject({
      kind: "extension-surface",
      params: { projectId: "p1" },
    });
  });
});
