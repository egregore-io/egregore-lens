// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const noopAsync = async () => {};
const neverResolve = () => new Promise<never>(() => {});
const unlistenFn = () => {};
const onEventAsync = async (_handler: unknown) => unlistenFn;

const stubRuntime = {
  info: { kind: "test" as const },
  capabilities: {
    supportsBackendBridge: false,
    supportsAgentExecution: false,
    supportsSessionPersistence: false,
    supportsScaffoldInvocation: false,
    supportsShellScaffold: false,
    supportsWorkspaceFiles: false,
    supportsExternalEditor: false,
    supportsFloatingWindows: false,
    supportsNativeWindowControls: false,
    supportsFolderPicker: false,
    supportsDisplayShapeIndex: false,
    supportsMcpServer: false,
    supportsRuntimeLogs: false,
  },
  agents: {
    list: neverResolve,
    get: neverResolve,
    save: neverResolve,
    delete: neverResolve,
    resolve: neverResolve,
    getSettings: neverResolve,
    updateSettings: neverResolve,
  },
  chat: {
    initAgent: neverResolve,
    sendMessage: neverResolve,
    continueSession: neverResolve,
    stopSend: neverResolve,
    respondControl: neverResolve,
    injectMessage: neverResolve,
    getMessages: neverResolve,
    getContext: neverResolve,
    getContextExplorerSnapshot: neverResolve,
  },
  sessions: {
    list: async () => [],
    getDetails: neverResolve,
    save: neverResolve,
    load: neverResolve,
    clearCurrent: neverResolve,
    create: neverResolve,
    reserveBranch: neverResolve,
    rename: neverResolve,
    generateTitle: neverResolve,
    archive: neverResolve,
    delete: neverResolve,
    listRewindSnapshots: neverResolve,
    resolveRewindTargetForMessage: neverResolve,
    rewind: neverResolve,
    appendEvent: neverResolve,
    listEvents: neverResolve,
    listToolTimelineEvents: neverResolve,
    getPactStream: neverResolve,
    getUiHydration: async () => ({ state: null }),
    upsertUiState: neverResolve,
    upsertSurfaceState: neverResolve,
    upsertUiRow: neverResolve,
    replaceUiRows: neverResolve,
  },
  projects: {
    list: neverResolve,
    get: neverResolve,
    create: neverResolve,
    update: neverResolve,
    delete: neverResolve,
    addResource: neverResolve,
    removeResource: neverResolve,
    linkRuntime: neverResolve,
    unlinkRuntime: neverResolve,
    linkWork: neverResolve,
    unlinkWork: neverResolve,
    listTracks: neverResolve,
    createTrack: neverResolve,
    updateTrack: neverResolve,
    deleteTrack: neverResolve,
    listDocuments: neverResolve,
    readDocument: neverResolve,
    writeDocument: neverResolve,
    deleteDocument: neverResolve,
    renameDocument: neverResolve,
    listDecisions: neverResolve,
    createDecision: neverResolve,
    decideDecision: neverResolve,
    listComments: neverResolve,
    createComment: neverResolve,
    replyComment: neverResolve,
    resolveComment: neverResolve,
    listActivity: neverResolve,
    listNeeds: neverResolve,
  },
  profiles: {
    list: async () => [],
    get: neverResolve,
    getActive: neverResolve,
    save: neverResolve,
    resolve: async () => ({
      matched_profile_id: "stub",
      bundle: {
        name: "Stub",
        call_mode: "plan",
        scaffolds: [],
        mcp_servers: [],
      },
    }),
    apply: neverResolve,
    rename: neverResolve,
    delete: neverResolve,
    getInstructions: neverResolve,
    updateInstructions: neverResolve,
    listScaffoldProfiles: async () => [],
    getActiveScaffoldProfile: neverResolve,
    getScaffoldProfile: neverResolve,
    saveScaffoldProfileBundle: neverResolve,
    applyScaffoldProfile: neverResolve,
    deleteScaffoldProfile: neverResolve,
  },
  providers: {
    list: neverResolve,
    getSubscriptionUsage: neverResolve,
  },
  scaffolds: {
    list: neverResolve,
    invoke: neverResolve,
    getState: neverResolve,
    listStates: neverResolve,
    listSessionTools: neverResolve,
    getSchemas: neverResolve,
    getConfigs: neverResolve,
    updateConfigs: neverResolve,
  },
  workspace: {
    readFile: neverResolve,
    readTree: neverResolve,
    openDefaultApplication: neverResolve,
    openExternalEditor: neverResolve,
    exportConversation: neverResolve,
  },
  display: {
    getToolUiDebugDump: neverResolve,
    getLensUiProjection: neverResolve,
    getLensUiProjectionWindow: neverResolve,
    getPactStream: neverResolve,
    indexDisplayShape: neverResolve,
    getWindow: neverResolve,
    hydratePactViewport: neverResolve,
    recordLayoutMeasurements: neverResolve,
  },
  windows: {
    pickFolderPath: neverResolve,
    runNativeWindowCommand: noopAsync,
  },
  events: {
    subscribe: onEventAsync,
    onToken: onEventAsync,
    onToolEvent: onEventAsync,
    onOverseerEvent: onEventAsync,
    onSessionUiRowUpsert: onEventAsync,
    onDisplayShapeUpdated: onEventAsync,
    onSnapshot: onEventAsync,
    onTurnComplete: onEventAsync,
    listen: onEventAsync,
  },
};

vi.mock("@/runtime", async (importActual) => {
  const actual = await importActual<typeof import("@/runtime")>();
  return {
    ...actual,
    useLensRuntime: () => stubRuntime,
    installLensRuntime: actual.installLensRuntime,
    getLensRuntime: () => stubRuntime,
  };
});

import React from "react";
import { act, cleanup, renderHook } from "@testing-library/react";
import { LayoutStoreProvider, useLayoutPort } from "@/stores/workbench/layout";
import { SettingsProvider } from "@/stores/workbench/appChrome";
import { WorkbenchEngineProvider } from "@/stores/workbench/engine";
import { WindowStoreProvider } from "@/stores/workbench/windows";
import { SessionStoreProvider } from "@/stores/session/sessions";
import { NavigationProvider, useNavigation } from "@/stores/workbench/navigation/NavigationProvider";
import { registerBundledExtension } from "@/stores/extensions/extensionHost";
import { surfaceIdsInTree } from "@/ui/workbench/protocol";
import { openTaskTab, openTaskTabReplacing, registerTaskDiscussionResolver } from "./taskDiscussionSideOpen";

function FullProviderWrapper({ children }: { children: React.ReactNode }) {
  return (
    <WorkbenchEngineProvider>
      <WindowStoreProvider>
        <SessionStoreProvider>
          <LayoutStoreProvider>
            <SettingsProvider>
              <NavigationProvider>{children}</NavigationProvider>
            </SettingsProvider>
          </LayoutStoreProvider>
        </SessionStoreProvider>
      </WindowStoreProvider>
    </WorkbenchEngineProvider>
  );
}

function registerBoardFixture() {
  return registerBundledExtension(
    {
      id: "lens.action-board",
      name: "Action Board",
      description: "Action Board regression fixture",
      status: "installed",
      Icon: () => null,
    },
    (host) => {
      host.surfaces.register({
        id: "action-board",
        label: "Action Board",
        description: "Board",
        preferredChrome: "main",
        preferredSlot: "main",
        headerInset: "offset",
        restorableParams: ["filter", "project", "view"],
        Render: () => null,
      });
      host.surfaces.register({
        id: "action-board-task",
        label: "Action Board task",
        description: "Ticket tab",
        listed: false,
        preferredChrome: "inspector",
        preferredSlot: "right",
        regionClaim: "shared",
        restorableParams: ["taskRef", "threadRef"],
        Render: () => null,
      });
      host.surfaces.register({
        id: "action-board-detail",
        label: "Action",
        description: "Legacy exclusive detail companion",
        listed: false,
        preferredChrome: "inspector",
        preferredSlot: "right",
        regionClaim: "exclusive",
        companionOf: "action-board",
        Render: () => null,
      });
    },
    { source: "manifest" },
  );
}

describe("Action Board rail ticket open regression", () => {
  let disposeResolver: (() => void) | null = null;

  beforeEach(() => {
    localStorage.clear();
    disposeResolver = registerTaskDiscussionResolver();
  });

  afterEach(() => {
    disposeResolver?.();
    disposeResolver = null;
    cleanup();
    localStorage.clear();
  });

  it("filter switch -> ticket click opens once in the right rail with zero floating windows, and later clicks swap the single rail tab", async () => {
    const extension = registerBoardFixture();
    try {
      const { result } = renderHook(
        () => ({ layout: useLayoutPort(), navigation: useNavigation() }),
        { wrapper: FullProviderWrapper },
      );

      // 1. Initial Action Board open leaves the right rail closed and never auto-opens action-board-detail.
      act(() => {
        result.current.navigation.to({
          kind: "extension-surface",
          extensionId: "lens.action-board",
          extensionSurfaceId: "action-board",
          params: { filter: "all" },
          title: "Action Board",
        });
      });
      expect(result.current.layout.state.regions.right.mode).toBe("closed");
      expect(
        Object.values(result.current.layout.state.surfaces).some(
          (surface) => surface.extensionSurfaceId === "action-board-detail",
        ),
      ).toBe(false);

      // 2. Switching a rail filter/view updates params on the already-mounted board without re-opening action-board-detail.
      act(() => {
        result.current.navigation.to({
          kind: "extension-surface",
          extensionId: "lens.action-board",
          extensionSurfaceId: "action-board",
          params: { filter: "agent" },
          title: "Action Board",
        });
      });
      const mainSurface =
        result.current.layout.state.surfaces[
          result.current.layout.state.regions.main.activeSurfaceId ?? ""
        ];
      expect(mainSurface?.params).toMatchObject({ filter: "agent" });
      expect(result.current.layout.state.regions.right.mode).toBe("closed");
      expect(result.current.layout.state.floating).toEqual([]);

      // 3. Clicking the first ticket opens it once in the right rail with zero floating windows.
      let railTab: string | null = null;
      act(() => {
        railTab = openTaskTabReplacing(result.current.layout, "T-11", null);
      });
      expect(railTab).toBeTruthy();
      expect(result.current.layout.state.floating).toEqual([]);
      expect(result.current.layout.state.regions.right.mode).toBe("open");
      const rightIdsAfterFirst = surfaceIdsInTree(result.current.layout.state.regions.right.tree);
      expect(rightIdsAfterFirst).toHaveLength(1);
      expect(result.current.layout.state.surfaces[rightIdsAfterFirst[0]!]).toMatchObject({
        extensionId: "lens.action-board",
        extensionSurfaceId: "action-board-task",
        title: "T-11",
      });
      expect(
        Object.values(result.current.layout.state.surfaces).some(
          (surface) => surface.extensionSurfaceId === "action-board-detail",
        ),
      ).toBe(false);

      // 4. Another filter switch preserves the open rail ticket tab instead of clobbering it with action-board-detail.
      act(() => {
        result.current.navigation.to({
          kind: "extension-surface",
          extensionId: "lens.action-board",
          extensionSurfaceId: "action-board",
          params: { filter: "human" },
          title: "Action Board",
        });
      });
      expect(result.current.layout.state.floating).toEqual([]);
      expect(surfaceIdsInTree(result.current.layout.state.regions.right.tree)).toEqual(rightIdsAfterFirst);

      // 5. Clicking a second ticket swaps the single right-rail tab in place with zero floating windows.
      let swappedTab: string | null = null;
      act(() => {
        swappedTab = openTaskTabReplacing(result.current.layout, "T-12", railTab);
      });
      expect(swappedTab).toBeTruthy();
      expect(result.current.layout.state.floating).toEqual([]);
      const rightIdsAfterSecond = surfaceIdsInTree(result.current.layout.state.regions.right.tree);
      expect(rightIdsAfterSecond).toHaveLength(1);
      expect(result.current.layout.state.surfaces[rightIdsAfterSecond[0]!]).toMatchObject({
        extensionId: "lens.action-board",
        extensionSurfaceId: "action-board-task",
        title: "T-12",
      });
      expect(
        Object.values(result.current.layout.state.surfaces).filter(
          (surface) => surface.extensionSurfaceId === "action-board-task",
        ),
      ).toHaveLength(1);
    } finally {
      await extension.dispose();
    }
  });

  it("releases an open exclusive action-board-detail in the right rail so clicking a ticket never floats a window", async () => {
    const extension = registerBoardFixture();
    try {
      const { result } = renderHook(
        () => ({ layout: useLayoutPort(), navigation: useNavigation() }),
        { wrapper: FullProviderWrapper },
      );

      // Open Action Board, then simulate a legacy exclusive action-board-detail actively OPEN in the right rail.
      act(() => {
        result.current.navigation.to({
          kind: "extension-surface",
          extensionId: "lens.action-board",
          extensionSurfaceId: "action-board",
          params: {},
          title: "Action Board",
        });
        result.current.layout.openSurface({
          kind: "extension",
          surfaceId: "legacy-action-board-detail",
          extensionId: "lens.action-board",
          extensionSurfaceId: "action-board-detail",
          regionAffinity: "right",
          regionClaim: "exclusive",
          companionOf: { extensionId: "lens.action-board", extensionSurfaceId: "action-board" },
          exit: { kind: "close-surface", surfaceId: "legacy-action-board-detail" },
          title: "Action",
        });
      });
      expect(result.current.layout.state.regions.right.mode).toBe("open");
      const openRight = surfaceIdsInTree(result.current.layout.state.regions.right.tree);
      expect(result.current.layout.state.surfaces[openRight[0]!]?.extensionSurfaceId).toBe(
        "action-board-detail",
      );

      // Clicking a ticket closes action-board-detail and opens the ticket in the right rail (never floating).
      let firstTab: string | null = null;
      act(() => {
        firstTab = openTaskTabReplacing(result.current.layout, "T-21", null);
      });
      expect(result.current.layout.state.floating).toEqual([]);
      expect(result.current.layout.state.regions.right.mode).toBe("open");
      const afterFirst = surfaceIdsInTree(result.current.layout.state.regions.right.tree);
      expect(afterFirst).toHaveLength(1);
      expect(result.current.layout.state.surfaces[afterFirst[0]!]).toMatchObject({
        extensionSurfaceId: "action-board-task",
        title: "T-21",
      });

      // Second click swaps that single right-rail tab cleanly.
      act(() => {
        openTaskTabReplacing(result.current.layout, "T-22", firstTab);
      });
      expect(result.current.layout.state.floating).toEqual([]);
      const afterSecond = surfaceIdsInTree(result.current.layout.state.regions.right.tree);
      expect(afterSecond).toHaveLength(1);
      expect(result.current.layout.state.surfaces[afterSecond[0]!]).toMatchObject({
        extensionSurfaceId: "action-board-task",
        title: "T-22",
      });
    } finally {
      await extension.dispose();
    }
  });

  it("releases a parked action-board-detail even when right.previousTree also holds another surface", async () => {
    const extension = registerBoardFixture();
    try {
      const { result } = renderHook(
        () => ({ layout: useLayoutPort(), navigation: useNavigation() }),
        { wrapper: FullProviderWrapper },
      );

      // Open Action Board with a legacy exclusive action-board-detail in right, then seed right.previousTree
      // with both action-board-detail and a sibling Files tab (parked.length === 2).
      act(() => {
        result.current.navigation.to({
          kind: "extension-surface",
          extensionId: "lens.action-board",
          extensionSurfaceId: "action-board",
          params: {},
          title: "Action Board",
        });
        result.current.layout.openSurface({
          kind: "extension",
          surfaceId: "legacy-parked-action-board-detail",
          extensionId: "lens.action-board",
          extensionSurfaceId: "action-board-detail",
          regionAffinity: "right",
          regionClaim: "exclusive",
          companionOf: { extensionId: "lens.action-board", extensionSurfaceId: "action-board" },
          exit: { kind: "close-surface", surfaceId: "legacy-parked-action-board-detail" },
          title: "Action",
        });
      });
      act(() => {
        const state = result.current.layout.state;
        const detailId = surfaceIdsInTree(state.regions.right.tree)[0]!;
        const filesId = "files-parked-sibling";
        result.current.layout.restoreLayout({
          ...state,
          surfaces: {
            ...state.surfaces,
            [filesId]: {
              id: filesId,
              kind: "files",
              title: "Files",
              regionAffinity: "right",
              closePolicy: "close-leaf",
              regionClaim: "shared",
            },
          },
          regions: {
            ...state.regions,
            right: {
              ...state.regions.right,
              mode: "closed",
              tree: null,
              activeSurfaceId: null,
              previousTree: {
                id: "leaf-parked-pair",
                type: "leaf",
                surfaceId: detailId,
                tabSurfaceIds: [detailId, filesId],
              },
            },
          },
        });
      });
      expect(result.current.layout.state.regions.right.mode).toBe("closed");

      // Clicking a ticket releases the parked exclusive companion and opens in right with zero floating windows.
      act(() => {
        openTaskTabReplacing(result.current.layout, "T-25", null);
      });
      expect(result.current.layout.state.floating).toEqual([]);
      expect(result.current.layout.state.regions.right.mode).toBe("open");
      const rightIds = surfaceIdsInTree(result.current.layout.state.regions.right.tree);
      expect(
        rightIds.some(
          (id) =>
            result.current.layout.state.surfaces[id]?.extensionSurfaceId === "action-board-task" &&
            result.current.layout.state.surfaces[id]?.title === "T-25",
        ),
      ).toBe(true);
      expect(
        Object.values(result.current.layout.state.surfaces).some(
          (surface) => surface.extensionSurfaceId === "action-board-detail",
        ),
      ).toBe(false);
    } finally {
      await extension.dispose();
    }
  });

  it("does not evict an unrelated exclusive occupant in the right rail", async () => {
    const extension = registerBoardFixture();
    const codingExt = registerBundledExtension(
      {
        id: "lens.test.exclusive",
        name: "Exclusive Test",
        description: "Unrelated exclusive right-rail occupant",
        status: "installed",
        Icon: () => null,
      },
      (host) => {
        host.surfaces.register({
          id: "exclusive-rail",
          label: "Exclusive Rail",
          description: "Non-board exclusive surface",
          listed: false,
          preferredChrome: "inspector",
          preferredSlot: "right",
          regionClaim: "exclusive",
          Render: () => null,
        });
      },
      { source: "manifest" },
    );
    try {
      const { result } = renderHook(
        () => ({ layout: useLayoutPort() }),
        { wrapper: FullProviderWrapper },
      );

      act(() => {
        result.current.layout.openSurface({
          kind: "extension",
          surfaceId: "exclusive-rail-test",
          extensionId: "lens.test.exclusive",
          extensionSurfaceId: "exclusive-rail",
          regionAffinity: "right",
          regionClaim: "exclusive",
          exit: { kind: "close-surface", surfaceId: "exclusive-rail-test" },
          title: "Exclusive Rail",
        });
      });

      act(() => {
        openTaskTab(result.current.layout, "T-31", "rail");
      });

      // Unrelated exclusive occupant remains intact in right rail (preserving takeover contract).
      const rightIds = surfaceIdsInTree(result.current.layout.state.regions.right.tree);
      expect(
        rightIds.some(
          (id) => result.current.layout.state.surfaces[id]?.extensionSurfaceId === "exclusive-rail",
        ),
      ).toBe(true);
    } finally {
      await codingExt.dispose();
      await extension.dispose();
    }
  });

  it("keeps right rail and bottom drawer intact across Action Board, app page, and chat, and opens shared detail beside tabs", async () => {
    const extension = registerBundledExtension(
      {
        id: "lens.action-board",
        name: "Action Board",
        description: "Action Board keep-rail regression fixture",
        status: "installed",
        Icon: () => null,
      },
      (host) => {
        host.surfaces.register({
          id: "action-board",
          label: "Action Board",
          description: "Board",
          preferredChrome: "main",
          preferredSlot: "main",
          headerInset: "offset",
          restorableParams: ["filter", "project", "view"],
          Render: () => null,
        });
        host.surfaces.register({
          id: "action-board-detail",
          label: "Action",
          description: "Shared detail editor",
          listed: false,
          preferredChrome: "inspector",
          preferredSlot: "right",
          regionClaim: "shared",
          companionOf: "action-board",
          Render: () => null,
        });
      },
      { source: "manifest" },
    );
    try {
      const { result } = renderHook(
        () => ({ layout: useLayoutPort(), navigation: useNavigation() }),
        { wrapper: FullProviderWrapper },
      );

      let rightChatId = "";
      let rightFilesId = "";
      let bottomTerminalId = "";
      const activeMainSurface = () => {
        const mainId = result.current.layout.state.regions.main.activeSurfaceId ?? "";
        return result.current.layout.state.surfaces[mainId];
      };
      act(() => {
        result.current.navigation.to({ kind: "session", sessionId: "main-session" });
      });
      expect(activeMainSurface()?.kind).toBe("chat");
      act(() => {
        rightChatId = result.current.layout.openSurface({
          kind: "chat",
          regionAffinity: "right",
          placement: "tab",
          title: "Right Chat",
          params: { sessionId: "right-session" },
        });
        rightFilesId = result.current.layout.openSurface({
          kind: "files",
          regionAffinity: "right",
          placement: "tab",
          title: "Files",
        });
        bottomTerminalId = result.current.layout.openSurface({
          kind: "terminal",
          regionAffinity: "bottom",
          placement: "tab",
          title: "Terminal",
        });
        result.current.layout.resizeRegion("right", 0.37);
        result.current.layout.resizeRegion("bottom", 0.28);
        result.current.layout.focusSurface(rightFilesId);
      });

      const assertUnchanged = () => {
        const { right, bottom } = result.current.layout.state.regions;
        expect(right.mode).toBe("open");
        expect(surfaceIdsInTree(right.tree)).toEqual([rightChatId, rightFilesId]);
        expect(right.activeSurfaceId).toBe(rightFilesId);
        expect(right.size).toBe(0.37);
        expect(bottom.mode).toBe("open");
        expect(surfaceIdsInTree(bottom.tree)).toEqual([bottomTerminalId]);
        expect(bottom.size).toBe(0.28);
      };

      assertUnchanged();

      // Open Action Board in main: right rail & bottom drawer stay untouched with no detail auto-open.
      act(() => {
        result.current.navigation.to({
          kind: "extension-surface",
          extensionId: "lens.action-board",
          extensionSurfaceId: "action-board",
          params: { filter: "all" },
          title: "Action Board",
        });
      });
      expect(activeMainSurface()?.extensionSurfaceId).toBe("action-board");
      assertUnchanged();
      expect(
        Object.values(result.current.layout.state.surfaces).some(
          (surface) => surface.extensionSurfaceId === "action-board-detail",
        ),
      ).toBe(false);

      // Navigate to an app page: right rail & bottom drawer stay untouched.
      act(() => {
        result.current.navigation.to({ kind: "app-page", page: "agents" });
      });
      assertUnchanged();

      // Return to chat in main: confirm chat is actually active and side regions stay untouched.
      act(() => {
        result.current.navigation.to({ kind: "session", sessionId: "main-session" });
      });
      expect(activeMainSurface()?.kind).toBe("chat");
      assertUnchanged();

      // Re-open Action Board and explicitly open shared detail: added next to existing tabs.
      act(() => {
        result.current.navigation.to({
          kind: "extension-surface",
          extensionId: "lens.action-board",
          extensionSurfaceId: "action-board",
          params: {},
          title: "Action Board",
        });
        result.current.layout.openSurface({
          kind: "extension",
          extensionId: "lens.action-board",
          extensionSurfaceId: "action-board-detail",
          regionAffinity: "right",
          regionClaim: "shared",
          companionOf: { extensionId: "lens.action-board", extensionSurfaceId: "action-board" },
          title: "Action",
        });
      });
      const rightAfterDetail = result.current.layout.state.regions.right;
      expect(rightAfterDetail.mode).toBe("open");
      const detailIds = surfaceIdsInTree(rightAfterDetail.tree);
      expect(detailIds).toHaveLength(3);
      expect(detailIds.slice(0, 2)).toEqual([rightChatId, rightFilesId]);
      expect(result.current.layout.state.surfaces[detailIds[2]!]?.extensionSurfaceId).toBe(
        "action-board-detail",
      );
      // Each tab kind keeps its own width (layoutReducer.ts): the new detail tab uses 0.3,
      // and focusing Files again restores its 0.37 width.
      expect(rightAfterDetail.size).toBe(0.3);
      act(() => {
        result.current.layout.focusSurface(rightFilesId);
      });
      expect(result.current.layout.state.regions.right.size).toBe(0.37);
    } finally {
      await extension.dispose();
    }
  });

  it("keeps right-rail tabs when opening a Nexus page (row 2) and opens Files in right rail beside a fresh Action Board (row 5)", async () => {
    const boardExt = registerBoardFixture();
    const nexusExt = registerBundledExtension(
      {
        id: "lens.nexus",
        name: "Nexus",
        description: "Nexus companion regression fixture",
        status: "installed",
        Icon: () => null,
      },
      (host) => {
        host.surfaces.register({
          id: "nexus",
          label: "Nexus",
          description: "Nexus main page",
          preferredChrome: "main",
          preferredSlot: "main",
          headerInset: "offset",
          Render: () => null,
        });
        host.surfaces.register({
          id: "nexus-pane",
          label: "Agents on the bus",
          description: "Exclusive companion",
          preferredChrome: "inspector",
          preferredSlot: "right",
          regionClaim: "exclusive",
          companionOf: "nexus",
          Render: () => null,
        });
      },
      { source: "manifest" },
    );
    try {
      const { result } = renderHook(
        () => ({ layout: useLayoutPort(), navigation: useNavigation() }),
        { wrapper: FullProviderWrapper },
      );

      let rightFilesId = "";
      let rightChatId = "";
      act(() => {
        rightFilesId = result.current.layout.openSurface({
          kind: "files",
          regionAffinity: "right",
          placement: "tab",
          title: "Files",
        });
        rightChatId = result.current.layout.openSurface({
          kind: "chat",
          regionAffinity: "right",
          placement: "tab",
          title: "Side Chat",
          params: { sessionId: "side-session-row2" },
        });
      });

      // Row 2: opening a Nexus page leaves right-rail tabs intact and never opens nexus-pane.
      act(() => {
        result.current.navigation.to({
          kind: "extension-surface",
          extensionId: "lens.nexus",
          extensionSurfaceId: "nexus",
          params: { view: "dashboard" },
          title: "Nexus",
        });
      });
      expect(result.current.layout.state.regions.right.mode).toBe("open");
      expect(surfaceIdsInTree(result.current.layout.state.regions.right.tree)).toEqual([
        rightFilesId,
        rightChatId,
      ]);
      expect(
        Object.values(result.current.layout.state.surfaces).some(
          (surface) => surface.extensionSurfaceId === "nexus-pane",
        ),
      ).toBe(false);

      // Row 5: close right rail, open Action Board fresh (no ticket clicked), then open Files in right rail -> docked in right, never floating.
      act(() => {
        result.current.layout.closeRegion("right");
        result.current.navigation.to({
          kind: "extension-surface",
          extensionId: "lens.action-board",
          extensionSurfaceId: "action-board",
          params: {},
          title: "Action Board",
        });
      });
      expect(result.current.layout.state.regions.right.mode).toBe("closed");
      act(() => {
        result.current.layout.openSurface({
          kind: "files",
          regionAffinity: "right",
          placement: "tab",
          title: "Files",
        });
      });
      expect(result.current.layout.state.floating).toEqual([]);
      expect(result.current.layout.state.regions.right.mode).toBe("open");
      expect(surfaceIdsInTree(result.current.layout.state.regions.right.tree)).toContain(rightFilesId);
    } finally {
      await nexusExt.dispose();
      await boardExt.dispose();
    }
  });

  it("parks existing right-rail tabs when an exclusive surface claims the right rail and restores them on close", async () => {
    const exclusiveExt = registerBundledExtension(
      {
        id: "lens.test.park-exclusive",
        name: "Park Exclusive Test",
        description: "Verifies exclusive opens park shared tabs instead of dropping them",
        status: "installed",
        Icon: () => null,
      },
      (host) => {
        host.surfaces.register({
          id: "exclusive-takeover",
          label: "Exclusive Takeover",
          description: "Claims the right rail",
          listed: false,
          preferredChrome: "inspector",
          preferredSlot: "right",
          regionClaim: "exclusive",
          Render: () => null,
        });
      },
      { source: "manifest" },
    );
    try {
      const { result } = renderHook(
        () => ({ layout: useLayoutPort() }),
        { wrapper: FullProviderWrapper },
      );

      let rightFilesId = "";
      let rightChatId = "";
      let exclusiveId = "";
      act(() => {
        rightFilesId = result.current.layout.openSurface({
          kind: "files",
          regionAffinity: "right",
          placement: "tab",
          title: "Files",
        });
        rightChatId = result.current.layout.openSurface({
          kind: "chat",
          regionAffinity: "right",
          placement: "tab",
          title: "Side Chat",
          params: { sessionId: "side-session-park" },
        });
        result.current.layout.focusSurface(rightFilesId);
      });

      act(() => {
        exclusiveId = result.current.layout.openSurface({
          kind: "extension",
          surfaceId: "exclusive-park-test",
          extensionId: "lens.test.park-exclusive",
          extensionSurfaceId: "exclusive-takeover",
          regionAffinity: "right",
          regionClaim: "exclusive",
          exit: { kind: "close-surface", surfaceId: "exclusive-park-test" },
          title: "Exclusive Takeover",
        });
      });
      const afterExclusive = result.current.layout.state;
      expect(afterExclusive.regions.right.activeSurfaceId).toBe(exclusiveId);
      expect(surfaceIdsInTree(afterExclusive.regions.right.previousTree ?? null)).toEqual([
        rightFilesId,
        rightChatId,
      ]);
      expect(afterExclusive.surfaces[rightFilesId]).toBeDefined();
      expect(afterExclusive.surfaces[rightChatId]).toBeDefined();

      // Closing the exclusive surface keeps the parked tabs and restores them on reopen.
      act(() => {
        result.current.layout.closeSurface(exclusiveId);
      });
      expect(result.current.layout.state.regions.right.mode).toBe("closed");
      expect(surfaceIdsInTree(result.current.layout.state.regions.right.previousTree ?? null)).toEqual([
        rightFilesId,
        rightChatId,
      ]);
      act(() => {
        result.current.layout.restoreRegion("right");
      });
      expect(result.current.layout.state.regions.right.mode).toBe("open");
      expect(surfaceIdsInTree(result.current.layout.state.regions.right.tree)).toEqual([
        rightFilesId,
        rightChatId,
      ]);
      expect(result.current.layout.state.regions.right.activeSurfaceId).toBe(rightFilesId);

      // Re-opening exclusive and hiding the right rail (closeRegion) also keeps the parked shared tabs.
      act(() => {
        exclusiveId = result.current.layout.openSurface({
          kind: "extension",
          surfaceId: "exclusive-park-hide-test",
          extensionId: "lens.test.park-exclusive",
          extensionSurfaceId: "exclusive-takeover",
          regionAffinity: "right",
          regionClaim: "exclusive",
          exit: { kind: "close-surface", surfaceId: "exclusive-park-hide-test" },
          title: "Exclusive Takeover",
        });
      });
      act(() => {
        result.current.layout.closeRegion("right");
      });
      expect(result.current.layout.state.regions.right.mode).toBe("closed");
      expect(surfaceIdsInTree(result.current.layout.state.regions.right.previousTree ?? null)).toEqual([
        rightFilesId,
        rightChatId,
      ]);
      expect(result.current.layout.state.regions.right.previousActiveSurfaceId).toBe(rightFilesId);
      expect(result.current.layout.state.surfaces[rightFilesId]).toBeDefined();
      expect(result.current.layout.state.surfaces[rightChatId]).toBeDefined();
      act(() => {
        result.current.layout.restoreRegion("right");
      });
      expect(result.current.layout.state.regions.right.mode).toBe("open");
      expect(surfaceIdsInTree(result.current.layout.state.regions.right.tree)).toEqual([
        rightFilesId,
        rightChatId,
      ]);
      expect(result.current.layout.state.regions.right.activeSurfaceId).toBe(rightFilesId);

      // Whole-screen exit restoring a closed right rail also keeps parked shared tabs over an exclusive surface.
      act(() => {
        const mainId = result.current.layout.state.regions.main.activeSurfaceId!;
        result.current.layout.maximizeSurface(mainId);
      });
      act(() => {
        const current = result.current.layout.state;
        const exclusiveSurfaceId = "exclusive-park-fullscreen-test";
        const parkedTree = current.regions.right.previousTree ?? current.regions.right.tree;
        result.current.layout.restoreLayout({
          ...current,
          maximized: current.maximized?.wholeScreenRestore
            ? {
                ...current.maximized,
                wholeScreenRestore: {
                  ...current.maximized.wholeScreenRestore,
                  rightMode: "closed" as const,
                },
              }
            : current.maximized,
          surfaces: {
            ...current.surfaces,
            [exclusiveSurfaceId]: {
              id: exclusiveSurfaceId,
              kind: "extension",
              extensionId: "lens.test.park-exclusive",
              extensionSurfaceId: "exclusive-takeover",
              regionAffinity: "right",
              closePolicy: "close-leaf",
              regionClaim: "exclusive",
              exit: { kind: "close-surface", surfaceId: exclusiveSurfaceId },
              title: "Exclusive Takeover",
            },
          },
          regions: {
            ...current.regions,
            right: {
              ...current.regions.right,
              mode: "open",
              tree: { id: "leaf-excl-fs", type: "leaf", surfaceId: exclusiveSurfaceId },
              activeSurfaceId: exclusiveSurfaceId,
              previousTree: parkedTree,
              previousActiveSurfaceId: rightFilesId,
            },
          },
        });
      });
      act(() => {
        result.current.layout.restoreMaximizedSurface();
      });
      expect(result.current.layout.state.regions.right.mode).toBe("closed");
      expect(surfaceIdsInTree(result.current.layout.state.regions.right.previousTree ?? null)).toEqual([
        rightFilesId,
        rightChatId,
      ]);
      expect(result.current.layout.state.regions.right.previousActiveSurfaceId).toBe(rightFilesId);
      expect(result.current.layout.state.surfaces[rightFilesId]).toBeDefined();
      expect(result.current.layout.state.surfaces[rightChatId]).toBeDefined();
    } finally {
      await exclusiveExt.dispose();
    }
  });
});
