import { describe, expect, it, vi } from "vitest";

import {
  createDefaultLayout,
  createIdFactory,
  type SurfaceInstance,
  type SurfaceInstanceStateDefinition,
  type WorkbenchLayoutState,
} from "@/ui/workbench/protocol";
import {
  createSurfaceStateStore,
  type SurfaceStateDefinitionResolver,
} from "./surfaceStateSlice";

function surface(
  id: string,
  over: Partial<SurfaceInstance> = {},
): SurfaceInstance {
  return {
    id,
    kind: "files",
    title: id,
    closePolicy: "close-region-if-last",
    regionAffinity: "right",
    ...over,
  };
}

function layoutWith(...surfaces: SurfaceInstance[]): WorkbenchLayoutState {
  const layout = createDefaultLayout(createIdFactory());
  return {
    ...layout,
    surfaces: Object.fromEntries(
      surfaces.map((candidate) => [candidate.id, candidate]),
    ),
  };
}

function resolver(
  definition: SurfaceInstanceStateDefinition | null,
): SurfaceStateDefinitionResolver {
  return () => definition;
}

describe("surface state slice", () => {
  it("creates every layout surface exactly once before any renderer needs it", () => {
    const create = vi.fn(({ surface, regionId }) => ({
      owner: surface.id,
      regionId,
      nested: { ready: true },
    }));
    const store = createSurfaceStateStore();
    const layout = layoutWith(surface("files-right"));

    store.getState().reconcile(layout, resolver({ create }));
    store.getState().reconcile(layout, resolver({ create }));

    expect(create).toHaveBeenCalledTimes(1);
    expect(store.getState().records["files-right"]).toMatchObject({
      initial: {
        owner: "files-right",
        regionId: "right",
        nested: { ready: true },
      },
      snapshot: {
        owner: "files-right",
        regionId: "right",
        nested: { ready: true },
      },
      surfaceKey: "native:files",
    });
  });

  it("isolates state by SurfaceInstance id", () => {
    const store = createSurfaceStateStore();
    store.getState().reconcile(
      layoutWith(surface("files-right"), surface("files-main", {
        regionAffinity: "main",
      })),
      resolver({ create: ({ surface }) => ({ owner: surface.id, count: 0 }) }),
    );

    store.getState().patch("files-right", { count: 1 });

    expect(store.getState().records["files-right"]?.snapshot).toEqual({
      owner: "files-right",
      count: 1,
    });
    expect(store.getState().records["files-main"]?.snapshot).toEqual({
      owner: "files-main",
      count: 0,
    });
  });

  it("retains records that remain reachable and disposes removed ids once", () => {
    const dispose = vi.fn();
    const definition: SurfaceInstanceStateDefinition = {
      create: () => ({ openPaths: [] }),
      dispose,
    };
    const store = createSurfaceStateStore();
    const firstLayout = layoutWith(surface("files-right"));
    const movedLayout = layoutWith(
      surface("files-right", { regionAffinity: "main" }),
    );
    const closedLayout = layoutWith();

    store.getState().reconcile(firstLayout, resolver(definition));
    store.getState().patch("files-right", { openPaths: ["/a.ts"] });
    const retained = store.getState().records["files-right"];
    store.getState().reconcile(movedLayout, resolver(definition));

    expect(store.getState().records["files-right"]).toBe(retained);
    expect(store.getState().records["files-right"]?.snapshot).toEqual({
      openPaths: ["/a.ts"],
    });

    store.getState().reconcile(closedLayout, resolver(definition));
    store.getState().reconcile(closedLayout, resolver(definition));

    expect(dispose).toHaveBeenCalledTimes(1);
    expect(dispose).toHaveBeenCalledWith({ openPaths: ["/a.ts"] });
    expect(store.getState().records["files-right"]).toBeUndefined();
  });

  it("resets one record to its immutable initial snapshot", () => {
    const store = createSurfaceStateStore();
    store.getState().reconcile(
      layoutWith(surface("files-right"), surface("files-main")),
      resolver({ create: ({ surface }) => ({ owner: surface.id, count: 0 }) }),
    );
    store.getState().patch("files-right", { count: 7 });
    store.getState().patch("files-main", { count: 9 });

    store.getState().reset("files-right");

    expect(store.getState().records["files-right"]?.snapshot).toEqual({
      owner: "files-right",
      count: 0,
    });
    expect(store.getState().records["files-main"]?.snapshot).toEqual({
      owner: "files-main",
      count: 9,
    });
  });

  it("deeply freezes initial and patched snapshots", () => {
    const store = createSurfaceStateStore();
    store.getState().reconcile(
      layoutWith(surface("files-right")),
      resolver({ create: () => ({ nested: { paths: ["/a.ts"] } }) }),
    );

    const initial = store.getState().records["files-right"]?.snapshot;
    expect(Object.isFrozen(initial)).toBe(true);
    expect(Object.isFrozen(initial?.nested)).toBe(true);
    expect(Object.isFrozen((initial?.nested as { paths: string[] }).paths)).toBe(
      true,
    );

    store.getState().patch("files-right", { nested: { paths: ["/b.ts"] } });
    const patched = store.getState().records["files-right"]?.snapshot;
    expect(Object.isFrozen(patched)).toBe(true);
    expect(Object.isFrozen(patched?.nested)).toBe(true);
  });

  it("rejects malformed or oversized state without changing any record", () => {
    const store = createSurfaceStateStore();
    store.getState().reconcile(
      layoutWith(surface("files-right")),
      resolver({ create: () => ({ count: 1 }) }),
    );
    const before = store.getState().records;

    const malformed = Object.create({ inherited: true }) as Record<
      string,
      unknown
    >;
    malformed.count = 2;
    expect(() =>
      store.getState().patch("files-right", malformed as never),
    ).toThrow(/plain JSON objects/i);
    expect(store.getState().records).toBe(before);

    expect(() =>
      store
        .getState()
        .patch("files-right", { payload: "x".repeat(65_537) }),
    ).toThrow(/exceeds 65536 bytes/i);
    expect(store.getState().records).toBe(before);
    expect(store.getState().records["files-right"]?.snapshot).toEqual({
      count: 1,
    });

    expect(() =>
      store.getState().reconcile(
        layoutWith(surface("files-right"), surface("files-main")),
        (candidate) =>
          candidate.id === "files-main"
            ? { create: () => ({ payload: "x".repeat(65_537) }) }
            : { create: () => ({ count: 1 }) },
      ),
    ).toThrow(/exceeds 65536 bytes/i);
    expect(store.getState().records).toBe(before);
    expect(store.getState().records["files-main"]).toBeUndefined();
  });

  it("disposes provisional records when a later initializer aborts reconciliation", () => {
    const dispose = vi.fn();
    const store = createSurfaceStateStore();

    expect(() =>
      store.getState().reconcile(
        layoutWith(surface("files-right"), surface("files-main")),
        (candidate) =>
          candidate.id === "files-right"
            ? { create: () => ({ ready: true }), dispose }
            : { create: () => ({ payload: "x".repeat(65_537) }) },
      ),
    ).toThrow(/exceeds 65536 bytes/i);

    expect(store.getState().records).toEqual({});
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(dispose).toHaveBeenCalledWith({ ready: true });
  });

  it("reports dispose failures but still forgets closed state", () => {
    const report = vi.spyOn(console, "error").mockImplementation(() => {});
    const store = createSurfaceStateStore();
    store.getState().reconcile(
      layoutWith(surface("files-right")),
      resolver({
        create: () => ({ dirty: true }),
        dispose: () => {
          throw new Error("dispose failed");
        },
      }),
    );

    store.getState().reconcile(layoutWith(), resolver(null));
    store.getState().reconcile(layoutWith(), resolver(null));

    expect(store.getState().records["files-right"]).toBeUndefined();
    expect(report).toHaveBeenCalledTimes(1);
    expect(report.mock.calls[0]?.[0]).toMatch(/surface state dispose failed/i);
    report.mockRestore();
  });

  it("persists projects-dashboard and project-document snapshots per pane id across restarts without leaking to new siblings", () => {
    const dashOne = surface("dash-1", {
      kind: "extension",
      extensionId: "lens.projects",
      extensionSurfaceId: "projects-dashboard",
      regionAffinity: "main",
      params: { projectId: "proj-lens" },
    });
    const dashTwo = surface("dash-2", {
      kind: "extension",
      extensionId: "lens.projects",
      extensionSurfaceId: "projects-dashboard",
      regionAffinity: "right",
      params: { projectId: "proj-nexus" },
    });
    const docTab = surface("doc-1", {
      kind: "extension",
      extensionId: "lens.projects",
      extensionSurfaceId: "project-document",
      regionAffinity: "right",
      params: { projectId: "proj-lens", kind: "plans", slug: "t-605-video-editing" },
    });

    const beforeRestart = createSurfaceStateStore();
    beforeRestart
      .getState()
      .reconcile(layoutWith(dashOne, dashTwo, docTab), resolver(null));

    beforeRestart.getState().patch("dash-1", {
      dashboardPlace: {
        projectId: "proj-lens",
        tab: "nerve-center",
        section: "plans",
        page: "plans:t-605-video-editing",
      },
      documentReader: {
        projectId: "proj-lens",
        kind: "plans",
        slug: "t-605-video-editing",
        sectioned: true,
        chapterId: "open-questions-for-host",
      },
    });
    beforeRestart.getState().patch("dash-2", {
      dashboardPlace: {
        projectId: "proj-nexus",
        tab: "nerve-center",
        page: "docs:architecture",
      },
      documentReader: {
        projectId: "proj-nexus",
        kind: "docs",
        slug: "architecture",
        sectioned: false,
        chapterId: "routing",
      },
    });
    beforeRestart.getState().patch("doc-1", {
      documentReader: {
        projectId: "proj-lens",
        kind: "plans",
        slug: "t-605-video-editing",
        sectioned: true,
        chapterId: "milestone-2",
      },
    });

    const serialized = beforeRestart.getState().serializePersistedSnapshots();
    const parsed = JSON.parse(serialized) as {
      byId: Record<string, unknown>;
      byKey: Record<string, unknown>;
    };
    expect(Object.keys(parsed.byId).sort()).toEqual(["dash-1", "dash-2", "doc-1"]);
    expect(parsed.byKey["extension:lens.projects:projects-dashboard"]).toBeUndefined();
    expect(parsed.byKey["extension:lens.projects:project-document"]).toBeUndefined();

    // Simulate Lens restart with the 3 restored panes PLUS a newly opened sibling pane.
    const newSibling = surface("dash-3", {
      kind: "extension",
      extensionId: "lens.projects",
      extensionSurfaceId: "projects-dashboard",
      regionAffinity: "right",
      params: { projectId: "proj-lens" },
    });
    const afterRestart = createSurfaceStateStore();
    afterRestart.getState().loadPersistedSnapshots(serialized);
    afterRestart
      .getState()
      .reconcile(layoutWith(dashOne, dashTwo, docTab, newSibling), resolver(null));

    expect(afterRestart.getState().records["dash-1"]?.snapshot).toEqual({
      dashboardPlace: {
        projectId: "proj-lens",
        tab: "nerve-center",
        section: "plans",
        page: "plans:t-605-video-editing",
      },
      documentReader: {
        projectId: "proj-lens",
        kind: "plans",
        slug: "t-605-video-editing",
        sectioned: true,
        chapterId: "open-questions-for-host",
      },
    });
    expect(afterRestart.getState().records["dash-2"]?.snapshot).toEqual({
      dashboardPlace: {
        projectId: "proj-nexus",
        tab: "nerve-center",
        page: "docs:architecture",
      },
      documentReader: {
        projectId: "proj-nexus",
        kind: "docs",
        slug: "architecture",
        sectioned: false,
        chapterId: "routing",
      },
    });
    expect(afterRestart.getState().records["doc-1"]?.snapshot).toEqual({
      documentReader: {
        projectId: "proj-lens",
        kind: "plans",
        slug: "t-605-video-editing",
        sectioned: true,
        chapterId: "milestone-2",
      },
    });
    expect(afterRestart.getState().records["dash-3"]?.snapshot).toEqual({});
  });

  it("publishes reconciled layout and records before invoking dispose or file-path listeners", async () => {
    const { subscribeSurfaceActiveFilePaths, resetSurfaceActiveFilePathsForTest } = await import(
      "@/ui/workbench/wholeScreen/eligibility"
    );
    resetSurfaceActiveFilePathsForTest();
    const store = createSurfaceStateStore();
    const observedDuringNotify: Array<{ hasLayout: boolean; hasRecord: boolean }> = [];
    const observedDuringDispose: Array<{ hasRecord: boolean }> = [];

    const unsub = subscribeSurfaceActiveFilePaths(() => {
      const s = store.getState();
      observedDuringNotify.push({
        hasLayout: Boolean(s.layout?.surfaces["files-sync"]),
        hasRecord: Boolean(s.records["files-sync"]),
      });
    });

    try {
      const filesLayout = layoutWith(surface("files-sync"));
      store.getState().reconcile(
        filesLayout,
        resolver({
          create: () => ({ activePath: "/tmp/doc.md" }),
          dispose: () => {
            observedDuringDispose.push({
              hasRecord: Boolean(store.getState().records["files-sync"]),
            });
          },
        }),
      );
      expect(observedDuringNotify).toEqual([{ hasLayout: true, hasRecord: true }]);

      store.getState().reconcile(layoutWith(), resolver(null));
      expect(observedDuringDispose).toEqual([{ hasRecord: false }]);
      expect(observedDuringNotify[observedDuringNotify.length - 1]).toEqual({
        hasLayout: false,
        hasRecord: false,
      });
    } finally {
      unsub();
      resetSurfaceActiveFilePathsForTest();
    }
  });

  it("flushes current active file paths when subscribers re-entrantly mutate records during reconcile, patch, reset, or hydrate", async () => {
    const { getSurfaceActiveFilePath, resetSurfaceActiveFilePathsForTest } = await import(
      "@/ui/workbench/wholeScreen/eligibility"
    );
    resetSurfaceActiveFilePathsForTest();
    const store = createSurfaceStateStore();

    const unsub = store.subscribe((state) => {
      const path = state.records.sync?.snapshot.activePath;
      if (path === "/initial.md") {
        state.patch("sync", { activePath: "/latest.png" });
      } else if (path === "/intermediate.md") {
        state.patch("sync", { activePath: "/after-patch.png" });
      } else if (path === "/hydrated-first.md") {
        state.patch("sync", { activePath: "/after-hydrate.png" });
      }
    });

    try {
      store.getState().reconcile(
        layoutWith(surface("sync")),
        resolver({ create: () => ({ activePath: "/initial.md" }) }),
      );
      expect(store.getState().records.sync?.snapshot.activePath).toBe("/latest.png");
      expect(getSurfaceActiveFilePath("sync")).toBe("/latest.png");

      store.getState().patch("sync", { activePath: "/intermediate.md" });
      expect(store.getState().records.sync?.snapshot.activePath).toBe("/after-patch.png");
      expect(getSurfaceActiveFilePath("sync")).toBe("/after-patch.png");

      store.getState().hydrate("sync", { activePath: "/hydrated-first.md" });
      expect(store.getState().records.sync?.snapshot.activePath).toBe("/after-hydrate.png");
      expect(getSurfaceActiveFilePath("sync")).toBe("/after-hydrate.png");

      // Resetting back to /initial.md triggers the subscriber to re-patch to /latest.png.
      store.getState().reset("sync");
      expect(store.getState().records.sync?.snapshot.activePath).toBe("/latest.png");
      expect(getSurfaceActiveFilePath("sync")).toBe("/latest.png");
    } finally {
      unsub();
      resetSurfaceActiveFilePathsForTest();
    }
  });

  it("re-reads live records per entry when a file-path listener patches a sibling surface mid-flush", async () => {
    const {
      getSurfaceActiveFilePath,
      subscribeSurfaceActiveFilePaths,
      resetSurfaceActiveFilePathsForTest,
    } = await import("@/ui/workbench/wholeScreen/eligibility");
    resetSurfaceActiveFilePathsForTest();
    const store = createSurfaceStateStore();

    let patchedSecond = false;
    const unsub = subscribeSurfaceActiveFilePaths(() => {
      if (!patchedSecond && getSurfaceActiveFilePath("files-one") === "/old.md") {
        patchedSecond = true;
        store.getState().patch("files-two", { activePath: "/new.png" });
      }
    });

    try {
      store.getState().reconcile(
        layoutWith(surface("files-one"), surface("files-two")),
        resolver({ create: () => ({ activePath: "/old.md" }) }),
      );
      expect(store.getState().records["files-two"]?.snapshot.activePath).toBe("/new.png");
      expect(getSurfaceActiveFilePath("files-two")).toBe("/new.png");
    } finally {
      unsub();
      resetSurfaceActiveFilePathsForTest();
    }
  });
});
