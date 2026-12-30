// @vitest-environment jsdom
/**
 * NavigationProvider unit tests.
 *
 * The "throws outside provider" test renders with NO wrapper so `useNavigation`
 * throws its own guard before any port is touched.
 *
 * The "empty stack" test mounts the full provider chain:
 *   WorkbenchEngineProvider > WindowStoreProvider >
 *   LayoutStoreProvider > SettingsProvider >
 *   SessionStoreProvider > NavigationProvider
 *
 * A minimal stub runtime is installed via vi.mock so the deep
 * infrastructure (session/profile calls) mounts without a live backend.
 * No port interfaces are mocked — only the runtime infrastructure.
 */
import { vi, describe, expect, it, beforeEach, afterEach } from "vitest";
import { EXEMPT_LAYOUT_BOOTSTRAP } from "@/ui/workbench/contracts/conformanceGate";
import { resetExtensionSubViewsForTests, takeExtensionSubViewRequest } from "./extensionSubView";

// ── minimal stub runtime ──────────────────────────────────────────────────────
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
    create: neverResolve,
    get: neverResolve,
    update: neverResolve,
    listDocs: neverResolve,
    readDoc: neverResolve,
    writeDoc: neverResolve,
    promoteDoc: neverResolve,
    indexDocs: neverResolve,
    readDashboardLayout: neverResolve,
    writeDashboardLayout: neverResolve,
    openWorkspaceFolder: neverResolve,
    gitChanges: neverResolve,
    statusDigest: neverResolve,
    ensureConciergeSession: neverResolve,
    getComments: neverResolve,
    addComment: neverResolve,
    replyComment: neverResolve,
    resolveComment: neverResolve,
    addResource: neverResolve,
    updateResource: neverResolve,
    removeResource: neverResolve,
    setSessionProject: neverResolve,
  },
  actionItems: {
    list: neverResolve,
    create: neverResolve,
    update: neverResolve,
    delete: neverResolve,
  },
  themes: {
    list: neverResolve,
    readThemeLook: neverResolve,
    readSnippetCss: neverResolve,
    openFolder: neverResolve,
  },
  profiles: {
    list: async () => [],
    getManagerSnapshot: neverResolve,
    save: neverResolve,
    saveBundle: neverResolve,
    saveCurrentBundle: neverResolve,
    get: neverResolve,
    getActive: async () => ({
      profile_id: "stub",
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

// Mock the runtime module so every useLensRuntime() call in the provider chain
// returns our stub. This is NOT mocking a port — it is mocking the infrastructure
// layer that backs all ports.
vi.mock("@/runtime", async (importActual) => {
  const actual = await importActual<typeof import("@/runtime")>();
  return {
    ...actual,
    useLensRuntime: () => stubRuntime,
    installLensRuntime: actual.installLensRuntime,
    getLensRuntime: () => stubRuntime,
  };
});

// ─────────────────────────────────────────────────────────────────────────────

import { act, render, renderHook } from "@testing-library/react";
import React from "react";
import {
  LayoutStoreProvider,
  openAsTabInMain,
  useLayoutPort,
} from "@/stores/workbench/layout";
import { SettingsProvider } from "@/stores/workbench/appChrome";
import {
  WorkbenchEngineProvider,
} from "@/stores/workbench/engine";
import { WindowStoreProvider } from "@/stores/workbench/windows";
import { SessionStoreProvider } from "@/stores/session/sessions";
import { NavigationProvider, useNavigation } from "./NavigationProvider";
import { registerBundledExtension } from "@/stores/extensions/extensionHost";
import { createDefaultLayout, createIdFactory, openSurface, surfaceIdsInTree } from "@/ui/workbench/protocol";
import { deserializeLayout, serializeLayout, TILING_LAYOUT_STORAGE_KEY } from "@/stores/workbench/layout/persistence";

function FullProviderWrapper({ children }: { children: React.ReactNode }) {
  return (
    <WorkbenchEngineProvider>
      <WindowStoreProvider>
        <SessionStoreProvider>
          <LayoutStoreProvider>
            <SettingsProvider>
              <NavigationProvider>
                {children}
              </NavigationProvider>
            </SettingsProvider>
          </LayoutStoreProvider>
        </SessionStoreProvider>
      </WindowStoreProvider>
    </WorkbenchEngineProvider>
  );
}

class NavigationGuardBoundary extends React.Component<
  { children: React.ReactNode },
  { message: string | null }
> {
  state = { message: null };

  static getDerivedStateFromError(error: unknown) {
    return { message: error instanceof Error ? error.message : String(error) };
  }

  render() {
    if (this.state.message !== null) {
      return <output data-testid="navigation-error">{this.state.message}</output>;
    }
    return this.props.children;
  }
}

function NavigationConsumer() {
  useNavigation();
  return null;
}

describe("useNavigation", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("restores the same Files pane when navigating Back and Forward to the center editor", () => {
    const { result } = renderHook(() => ({
      navigation: useNavigation(),
      layout: useLayoutPort(),
    }), { wrapper: FullProviderWrapper });
    let filesId = "";
    act(() => {
      filesId = result.current.layout.openSurface({
        kind: "files", regionAffinity: "right", placement: "tab",
      });
      result.current.layout.closeRegion("right");
      result.current.navigation.to({ kind: "app-page", page: "agents" });
    });
    act(() => result.current.navigation.to({ kind: "files" }));
    expect(result.current.layout.state.regions.main.activeSurfaceId).toBe(filesId);
    expect(result.current.navigation.canGoBack).toBe(true);
    act(() => result.current.navigation.back());
    expect(result.current.navigation.canGoForward).toBe(true);
    act(() => result.current.navigation.forward());
    const state = result.current.layout.state;
    expect(state.regions.main.activeSurfaceId).toBe(filesId);
    expect(Object.values(state.surfaces).filter((surface) => surface.kind === "files").map((surface) => surface.id)).toEqual([filesId]);
  });

  describe("throws when used outside the provider", () => {
    // React (in development mode) re-throws errors through jsdom's synthetic
    // event system, which prints them to the test output via console.error AND
    // via window's unhandled-error pathway. Silence both for this test only so
    // the suite output is pristine; the assertion itself is not weakened.
    let originalOnError: typeof window.onerror;
    let suppressExpectedWindowError: (event: ErrorEvent) => void;
    beforeEach(() => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      originalOnError = window.onerror;
      window.onerror = () => true; // return true = suppress jsdom's default stderr print
      suppressExpectedWindowError = (event) => {
        event.preventDefault();
      };
      window.addEventListener("error", suppressExpectedWindowError);
    });
    afterEach(() => {
      vi.restoreAllMocks();
      window.onerror = originalOnError;
      window.removeEventListener("error", suppressExpectedWindowError);
    });

    it("throws", () => {
      const { getByTestId } = render(
        <NavigationGuardBoundary>
          <NavigationConsumer />
        </NavigationGuardBoundary>,
      );

      expect(getByTestId("navigation-error").textContent).toMatch(
        /NavigationProvider/,
      );
    });
  });

  it("exposes back/forward disabled on an empty stack", () => {
    const { result } = renderHook(() => useNavigation(), {
      wrapper: FullProviderWrapper,
    });
    expect(result.current.canGoBack).toBe(false);
    expect(result.current.canGoForward).toBe(false);
  });

  it("records the real session when a draft new chat is minted on first send", () => {
    const { result } = renderHook(() => useNavigation(), {
      wrapper: FullProviderWrapper,
    });

    act(() => {
      result.current.record({ kind: "session", sessionId: "old-session" });
    });
    expect(result.current.canGoBack).toBe(false);

    act(() => {
      window.dispatchEvent(
        new CustomEvent("lens:new-chat-created", {
          detail: { sessionId: "created-session" },
        }),
      );
    });

    expect(result.current.canGoBack).toBe(true);
    expect(result.current.canGoForward).toBe(false);
  });

  it("opens declared right-rail companions when realizing a main extension surface", async () => {
    const extension = registerBundledExtension(
      {
        id: "lens.test.nav-companion",
        name: "Nav Companion",
        description: "Navigation companion test",
        status: "installed",
        Icon: () => null,
      },
      (host) => {
        host.surfaces.register({
          id: "nexus",
          label: "Nexus",
          description: "Dashboard",
          preferredChrome: "main",
          preferredSlot: "main",
          headerInset: "offset",
          Render: () => null,
        });
        host.surfaces.register({
          id: "nexus-pane",
          label: "Nexus Pane",
          description: "Members",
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

      act(() => {
        result.current.navigation.to({
          kind: "extension-surface",
          extensionId: "lens.test.nav-companion",
          extensionSurfaceId: "nexus",
          params: { view: "dashboard" },
        });
      });

      const mainSurface =
        result.current.layout.state.surfaces[
          result.current.layout.state.regions.main.activeSurfaceId ?? ""
        ];
      const rightSurface =
        result.current.layout.state.surfaces[
          result.current.layout.state.regions.right.activeSurfaceId ?? ""
        ];

      expect(mainSurface).toMatchObject({
        kind: "extension",
        extensionId: "lens.test.nav-companion",
        extensionSurfaceId: "nexus",
      });
      expect(result.current.layout.state.regions.right.mode).toBe("open");
      expect(rightSurface).toMatchObject({
        kind: "extension",
        extensionId: "lens.test.nav-companion",
        extensionSurfaceId: "nexus-pane",
        companionOf: {
          extensionId: "lens.test.nav-companion",
          extensionSurfaceId: "nexus",
        },
      });
      expect(result.current.layout.state.activeSurfaceId).toBe(mainSurface?.id);
    } finally {
      await extension.dispose();
    }
  });

  it("round-trips main extension surfaces through Back and Forward", async () => {
    const extension = registerBundledExtension(
      {
        id: "lens.test.nav-roundtrip",
        name: "Nav Roundtrip",
        description: "Navigation roundtrip test",
        status: "installed",
        Icon: () => null,
      },
      (host) => {
        host.surfaces.register({
          id: "dashboard",
          label: "Dashboard",
          description: "Dashboard",
          preferredChrome: "main",
          preferredSlot: "main",
          headerInset: "offset",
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

      act(() => {
        result.current.navigation.to({
          kind: "extension-surface",
          extensionId: "lens.test.nav-roundtrip",
          extensionSurfaceId: "dashboard",
          params: { view: "one" },
        });
      });
      act(() => {
        result.current.navigation.to({
          kind: "extension-surface",
          extensionId: "lens.test.nav-roundtrip",
          extensionSurfaceId: "dashboard",
          params: { view: "two" },
        });
      });

      expect(activeMainParams(result.current.layout.state)).toEqual({
        view: "two",
      });

      act(() => {
        result.current.navigation.back();
      });
      expect(activeMainParams(result.current.layout.state)).toEqual({
        view: "one",
      });

      act(() => {
        result.current.navigation.forward();
      });
      expect(activeMainParams(result.current.layout.state)).toEqual({
        view: "two",
      });
    } finally {
      await extension.dispose();
    }
  });

  it("reconciles navigation when an existing main extension surface regains focus", async () => {
    const extension = registerBundledExtension(
      {
        id: "lens.test.nav-focus-reconcile",
        name: "Nav Focus Reconcile",
        description: "Navigation focus reconcile test",
        status: "installed",
        Icon: () => null,
      },
      (host) => {
        host.surfaces.register({
          id: "conversation",
          label: "Conversation",
          description: "Conversation",
          preferredChrome: "main",
          preferredSlot: "main",
          headerInset: "offset",
          restorableParams: ["target"],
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

      act(() => {
        result.current.navigation.to({
          kind: "extension-surface",
          extensionId: "lens.test.nav-focus-reconcile",
          extensionSurfaceId: "conversation",
          params: { target: "bianca" },
          title: "bianca",
        });
      });

      const extensionSurfaceId = result.current.layout.state.regions.main.activeSurfaceId;
      expect(extensionSurfaceId).toBeTruthy();

      // r2.1: a plain open replaces main's shown thing; the
      // session's chat is opened as a tab in main (deliberately), so the
      // extension surface stays in main beside it to regain focus.
      act(() => {
        openAsTabInMain(() => {
          result.current.navigation.to({
            kind: "session",
            sessionId: "session-1",
          });
        });
      });

      expect(activeMainKind(result.current.layout.state)).toBe("chat");

      act(() => {
        result.current.layout.focusSurface(extensionSurfaceId!);
      });
      await act(async () => {
        await nextAnimationFrame();
      });

      act(() => {
        result.current.navigation.back();
      });

      expect(activeMainKind(result.current.layout.state)).toBe("chat");
    } finally {
      await extension.dispose();
    }
  });

  // (replaces "restores a moved unbound main extension surface from
  // the right rail ... to main"): one instance per thing; navigation focuses
  // the open surface where it lives and refreshes its params there.
  it("focuses a moved unbound main extension surface in the right rail via direct navigation.to and refreshes its requested params there", async () => {
    const extension = registerBundledExtension(
      {
        id: "lens.test.nav-rail-restore",
        name: "Nav Rail Restore",
        description: "Navigation rail restore test",
        status: "installed",
        Icon: () => null,
      },
      (host) => {
        host.surfaces.register({
          id: "cli-proxy",
          label: "CLI Proxy",
          description: "CLI Proxy",
          preferredChrome: "main",
          preferredSlot: "main",
          headerInset: "offset",
          restorableParams: ["section"],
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

      act(() => {
        result.current.navigation.to({
          kind: "extension-surface",
          extensionId: "lens.test.nav-rail-restore",
          extensionSurfaceId: "cli-proxy",
          params: { section: "usage" },
        });
      });

      const cliProxyId = result.current.layout.state.regions.main.activeSurfaceId;
      expect(cliProxyId).toBeTruthy();

      act(() => {
        result.current.layout.moveSurface(cliProxyId!, "right");
      });
      await act(async () => {
        await nextAnimationFrame();
      });
      expect(result.current.layout.state.regions.right.activeSurfaceId).toBe(cliProxyId);
      expect(result.current.layout.state.regions.main.activeSurfaceId).not.toBe(cliProxyId);

      act(() => {
        result.current.navigation.to({
          kind: "extension-surface",
          extensionId: "lens.test.nav-rail-restore",
          extensionSurfaceId: "cli-proxy",
          params: { section: "accounts" },
        });
      });

      const after = result.current.layout.state;
      expect(after.regions.right.activeSurfaceId).toBe(cliProxyId);
      expect(after.activeSurfaceId).toBe(cliProxyId);
      expect(after.surfaces[cliProxyId!]?.regionAffinity).toBe("right");
      expect(after.surfaces[cliProxyId!]?.params).toEqual({ section: "accounts" });
      expect(after.regions.main.activeSurfaceId).not.toBe(cliProxyId);
      expect(
        Object.values(after.surfaces).filter((s) => s.extensionSurfaceId === "cli-proxy"),
      ).toHaveLength(1);
    } finally {
      await extension.dispose();
    }
  });

  // (replaces "moves a bound channel already open in the right rail to
  // main"): the open channel is focused where it lives, never moved or copied.
  it("focuses a bound channel already open in the right rail where it is, without duplicating or corrupting a bound legacy main conversation", async () => {
    const extension = registerBundledExtension(
      {
        id: "lens.nexus",
        name: "Nexus",
        description: "Nexus test extension",
        status: "installed",
        Icon: () => null,
      },
      (host) => {
        host.surfaces.register({
          id: "nexus-conversation",
          label: "Nexus",
          description: "Nexus conversation",
          preferredChrome: "main",
          preferredSlot: "main",
          headerInset: "under",
          presentation: "chat",
          restorableParams: ["mode", "target", "gatewayUrl", "threadId", "agentId", "sessionId"],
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

      const channelBinding = {
        resolverId: "lens.nexus.conversation",
        target: {
          mode: "thread",
          gatewayUrl: "http://127.0.0.1:4100",
          target: "Nexus",
          threadId: "t_nexus_1",
        },
      };
      const legacySessionBinding = {
        resolverId: "lens.nexus.conversation",
        target: {
          mode: "session",
          gatewayUrl: "http://127.0.0.1:4100",
          agentId: "a_legacy",
          sessionId: "s_legacy",
        },
      };

      // Open #Nexus as a bound tab in the right rail + a bound legacy main conversation.
      let rightChannelId = "";
      act(() => {
        rightChannelId = result.current.layout.openSurface({
          kind: "extension",
          extensionId: "lens.nexus",
          extensionSurfaceId: "nexus-conversation",
          regionAffinity: "right",
          placement: "tab",
          title: "# Nexus",
          params: {
            mode: "thread",
            target: "Nexus",
            gatewayUrl: "http://127.0.0.1:4100",
            threadId: "t_nexus_1",
          },
          chatBinding: channelBinding,
        });
        result.current.layout.openSurface({
          kind: "extension",
          extensionId: "lens.nexus",
          extensionSurfaceId: "nexus-conversation",
          surfaceId: "extension:lens.nexus:nexus-conversation:main",
          regionAffinity: "main",
          placement: "tab",
          navProvenance: EXEMPT_LAYOUT_BOOTSTRAP,
          title: "legacy-agent",
          params: {
            mode: "session",
            target: "legacy-agent",
            gatewayUrl: "http://127.0.0.1:4100",
            agentId: "a_legacy",
            sessionId: "s_legacy",
          },
          chatBinding: legacySessionBinding,
        });
      });

      expect(result.current.layout.state.surfaces[rightChannelId]?.regionAffinity).toBe("right");

      // Clicking a #Nexus channel reference chip (unbound) must NOT corrupt the legacy bound surface.
      act(() => {
        openAsTabInMain(() => {
          result.current.navigation.to({
            kind: "extension-surface",
            extensionId: "lens.nexus",
            extensionSurfaceId: "nexus-conversation",
            params: { mode: "thread", target: "Nexus" },
            title: "# Nexus",
          });
        });
      });
      const legacySurface =
        result.current.layout.state.surfaces["extension:lens.nexus:nexus-conversation:main"];
      expect(legacySurface?.params?.mode).toBe("session");
      expect(legacySurface?.chatBinding).toEqual(legacySessionBinding);
      const chipSurfaceId = result.current.layout.state.regions.main.activeSurfaceId!;
      expect(chipSurfaceId).not.toBe("extension:lens.nexus:nexus-conversation:main");
      expect(result.current.layout.state.surfaces[chipSurfaceId]?.chatBinding).toBeUndefined();

      // Clicking #Nexus in the left rail (bound) focuses the existing right-rail tab where it is.
      act(() => {
        result.current.navigation.to({
          kind: "extension-surface",
          extensionId: "lens.nexus",
          extensionSurfaceId: "nexus-conversation",
          params: {
            mode: "thread",
            target: "Nexus",
            gatewayUrl: "http://127.0.0.1:4100",
            threadId: "t_nexus_1",
          },
          title: "# Nexus",
          chatBinding: channelBinding,
        });
      });

      expect(result.current.layout.state.regions.right.activeSurfaceId).toBe(rightChannelId);
      expect(result.current.layout.state.activeSurfaceId).toBe(rightChannelId);
      expect(result.current.layout.state.surfaces[rightChannelId]?.regionAffinity).toBe("right");
      expect(
        Object.values(result.current.layout.state.surfaces).filter(
          (s) => s.chatBinding && JSON.stringify(s.chatBinding) === JSON.stringify(channelBinding),
        ),
      ).toHaveLength(1);
      expect(result.current.layout.state.surfaces[rightChannelId]?.params).toEqual({
        mode: "thread",
        target: "Nexus",
        gatewayUrl: "http://127.0.0.1:4100",
        threadId: "t_nexus_1",
      });
      expect(result.current.layout.state.surfaces[rightChannelId]?.chatBinding).toEqual(channelBinding);
    } finally {
      await extension.dispose();
    }
  });

  it("review: reselecting the same restored unbound channel is not a new history stop", async () => {
    const extension = registerBundledExtension(
      { id: "lens.nexus", name: "Nexus", description: "Nexus test extension", status: "installed", Icon: () => null },
      (host) => host.surfaces.register({
        id: "nexus-conversation", label: "Nexus", description: "Nexus conversation", preferredChrome: "main",
        preferredSlot: "main", headerInset: "under", presentation: "chat",
        restorableParams: ["mode", "target"], Render: () => null,
      }),
      { source: "manifest" },
    );
    const ids = createIdFactory();
    const chipParams = { mode: "thread", target: "Ops" };
    const opened = openSurface(createDefaultLayout(ids), {
      kind: "extension", extensionId: "lens.nexus", extensionSurfaceId: "nexus-conversation",
      surfaceId: "extension:lens.nexus:nexus-conversation:main",
      regionAffinity: "main", placement: "tab", navProvenance: EXEMPT_LAYOUT_BOOTSTRAP,
      title: "# Ops", params: chipParams,
    }, ids);
    const persisted = serializeLayout(opened.state);
    expect(deserializeLayout(persisted)?.surfaces[opened.surfaceId].chatBinding).toBeDefined();
    window.localStorage.setItem(TILING_LAYOUT_STORAGE_KEY, persisted);
    const hook = renderHook(() => ({ layout: useLayoutPort(), navigation: useNavigation() }), { wrapper: FullProviderWrapper });
    try {
      expect(hook.result.current.navigation.canGoBack).toBe(false);
      act(() => hook.result.current.navigation.to({
        kind: "extension-surface", extensionId: "lens.nexus", extensionSurfaceId: "nexus-conversation",
        params: chipParams, title: "# Ops",
      }));
      // the restore kept main's shown tab (the channel); the root
      // chat beside it was not tabbed in deliberately and left the layout.
      expect(surfaceIdsInTree(hook.result.current.layout.state.regions.main.tree)).toEqual([opened.surfaceId]);
      expect(hook.result.current.navigation.canGoBack).toBe(false);
    } finally {
      hook.unmount();
      window.localStorage.removeItem(TILING_LAYOUT_STORAGE_KEY);
      await extension.dispose();
    }
  });

  it("preserves and refreshes a collision-remapped unbound pane across float and subsequent chip reopen", async () => {
    const extension = registerBundledExtension(
      { id: "lens.nexus", name: "Nexus", description: "Nexus test extension", status: "installed", Icon: () => null },
      (host) => {
        host.surfaces.register({
          id: "nexus-conversation", label: "Nexus", description: "Nexus conversation", preferredChrome: "main",
          preferredSlot: "main", headerInset: "under", presentation: "chat",
          restorableParams: ["mode", "target", "gatewayUrl", "agentId", "sessionId"], Render: () => null,
        });
        host.surfaces.register({
          id: "review-home", label: "Review Home", description: "Separate center view", preferredChrome: "main",
          preferredSlot: "main", headerInset: "offset", presentation: "view", Render: () => null,
        });
      },
      { source: "manifest" },
    );

    try {
      const { result } = renderHook(
        () => ({ layout: useLayoutPort(), navigation: useNavigation() }),
        { wrapper: FullProviderWrapper },
      );

      const legacySessionBinding = {
        resolverId: "lens.nexus.conversation",
        target: {
          mode: "session",
          gatewayUrl: "http://127.0.0.1:4100",
          agentId: "a_legacy",
          sessionId: "s_legacy",
        },
      };

      act(() => {
        result.current.layout.openSurface({
          kind: "extension",
          extensionId: "lens.nexus",
          extensionSurfaceId: "nexus-conversation",
          surfaceId: "extension:lens.nexus:nexus-conversation:main",
          regionAffinity: "main",
          placement: "tab",
          navProvenance: EXEMPT_LAYOUT_BOOTSTRAP,
          title: "legacy-agent",
          params: {
            mode: "session",
            target: "legacy-agent",
            gatewayUrl: "http://127.0.0.1:4100",
            agentId: "a_legacy",
            sessionId: "s_legacy",
          },
          chatBinding: legacySessionBinding,
        });
      });

      // Open unbound chip -> collides with bound deterministic ID -> remapped to fresh surface ID.
      act(() => {
        openAsTabInMain(() => {
          result.current.navigation.to({
            kind: "extension-surface",
            extensionId: "lens.nexus",
            extensionSurfaceId: "nexus-conversation",
            params: { mode: "thread", target: "Ops" },
            title: "# Ops",
          });
        });
      });

      const remappedId = result.current.layout.state.regions.main.activeSurfaceId!;
      expect(remappedId).not.toBe("extension:lens.nexus:nexus-conversation:main");
      expect(result.current.layout.state.surfaces[remappedId]?.chatBinding).toBeUndefined();

      // Float the collision-remapped unbound pane.
      act(() => {
        result.current.layout.floatSurface(remappedId);
      });
      expect(result.current.layout.state.floating.map((o) => o.ref.surfaceId)).toEqual([remappedId]);
      expect(surfaceIdsInTree(result.current.layout.state.regions.main.tree)).not.toContain(remappedId);

      // Reopen via another unbound chip -> must reuse, focus, and refresh the floated remapped pane
      // without creating a duplicate or touching the bound legacy surface.
      act(() => {
        result.current.navigation.to({
          kind: "extension-surface",
          extensionId: "lens.nexus",
          extensionSurfaceId: "nexus-conversation",
          params: { mode: "thread", target: "Dev" },
          title: "# Dev",
        });
      });

      expect(result.current.layout.state.floating.map((o) => o.ref.surfaceId)).toEqual([remappedId]);
      expect(result.current.layout.state.activeSurfaceId).toBe(remappedId);
      expect(result.current.layout.state.surfaces[remappedId]?.params).toEqual({
        mode: "thread",
        target: "Dev",
      });
      expect(result.current.layout.state.surfaces[remappedId]?.title).toBe("# Dev");
      const unboundNexusSurfaces = Object.values(result.current.layout.state.surfaces).filter(
        (s) =>
          s.kind === "extension" &&
          s.extensionId === "lens.nexus" &&
          s.extensionSurfaceId === "nexus-conversation" &&
          !s.chatBinding,
      );
      expect(unboundNexusSurfaces.map((s) => s.id)).toEqual([remappedId]);
      expect(
        result.current.layout.state.surfaces["extension:lens.nexus:nexus-conversation:main"]?.chatBinding,
      ).toEqual(legacySessionBinding);
      // Center Back (and Forward) must restore the center entry without rewriting the independent float.
      act(() => result.current.navigation.to({
        kind: "extension-surface", extensionId: "lens.nexus", extensionSurfaceId: "review-home",
        params: {}, title: "Review Home",
      }));
      const activeCenter = () => {
        const state = result.current.layout.state;
        return state.surfaces[state.regions.main.activeSurfaceId ?? ""];
      };
      expect(activeCenter()?.extensionSurfaceId).toBe("review-home");
      expect(result.current.navigation.canGoBack).toBe(true);
      act(() => result.current.navigation.back());
      expect(result.current.layout.state.surfaces[remappedId]?.params?.target).toBe("Dev");
      expect(result.current.navigation.canGoForward).toBe(true);
      expect(activeCenter()?.params?.target).toBe("Ops");
      const restoredCenterId = activeCenter()?.id;
      expect(restoredCenterId).toBeTruthy();
      expect(restoredCenterId).not.toBe(remappedId);

      act(() => result.current.navigation.forward());
      expect(result.current.layout.state.surfaces[remappedId]?.params?.target).toBe("Dev");
      expect(activeCenter()?.extensionSurfaceId).toBe("review-home");

      // Repeated Back reuses the restored center surface (zero duplicate tabs) and leaves float untouched.
      act(() => result.current.navigation.back());
      expect(activeCenter()?.id).toBe(restoredCenterId);
      expect(activeCenter()?.params?.target).toBe("Ops");
      expect(result.current.layout.state.surfaces[remappedId]?.params?.target).toBe("Dev");
    } finally {
      await extension.dispose();
    }
  });

  it("delivers a history sub-view to the restored tiled seat, not the separately floated seat", async () => {
    const extensionId = "lens.review-subviews";
    const extension = registerBundledExtension(
      { id: extensionId, name: "Review", description: "Review", status: "installed", Icon: () => null },
      (host) => {
        for (const id of ["center", "other"]) {
          host.surfaces.register({
            id, label: id, description: id, preferredChrome: "main",
            preferredSlot: "main", headerInset: "offset", presentation: "view",
            restorableParams: ["projectId"], Render: () => null,
          });
        }
      },
      { source: "manifest" },
    );
    const hook = renderHook(
      () => ({ layout: useLayoutPort(), navigation: useNavigation() }),
      { wrapper: FullProviderWrapper },
    );
    const main = () => hook.result.current.layout.state.regions.main.activeSurfaceId;
    const center = { kind: "extension-surface" as const, extensionId, extensionSurfaceId: "center", params: { projectId: "p1" } };
    try {
      act(() => hook.result.current.navigation.to(center));
      const floated = main()!;
      act(() => hook.result.current.navigation.record({ ...center, surfaceId: floated, subView: { tab: "threads" } }));
      act(() => hook.result.current.layout.floatSurface(floated));
      act(() => hook.result.current.navigation.to({ ...center, extensionSurfaceId: "other" }));
      act(() => hook.result.current.navigation.back());
      const restored = main()!;
      expect(hook.result.current.layout.state.surfaces[restored]?.extensionSurfaceId).toBe("center");
      expect(restored).not.toBe(floated);
      expect(takeExtensionSubViewRequest(extensionId, "center", (params) => params.projectId === "p1", restored))
        .toEqual({ subView: { tab: "threads" } });
    } finally {
      hook.unmount();
      resetExtensionSubViewsForTests();
      window.localStorage.removeItem(TILING_LAYOUT_STORAGE_KEY);
      await extension.dispose();
    }
  });

  it("restores center history without rewriting a floated name-only Nexus conversation fallback", async () => {
    const extension = registerBundledExtension(
      { id: "lens.nexus", name: "Nexus", description: "Nexus test extension", status: "installed", Icon: () => null },
      (host) => {
        host.surfaces.register({
          id: "nexus-conversation", label: "Nexus", description: "Nexus conversation", preferredChrome: "main",
          preferredSlot: "main", headerInset: "under", presentation: "chat",
          restorableParams: ["mode", "target", "gatewayUrl", "agentId", "sessionId"], Render: () => null,
        });
        host.surfaces.register({
          id: "review-home", label: "Review Home", description: "Separate center view", preferredChrome: "main",
          preferredSlot: "main", headerInset: "offset", presentation: "view", Render: () => null,
        });
      },
      { source: "manifest" },
    );

    try {
      const { result } = renderHook(
        () => ({ layout: useLayoutPort(), navigation: useNavigation() }),
        { wrapper: FullProviderWrapper },
      );

      // Navigate center to unbound #Ops, then to separate view review-home.
      act(() => {
        result.current.navigation.to({
          kind: "extension-surface",
          extensionId: "lens.nexus",
          extensionSurfaceId: "nexus-conversation",
          params: { mode: "thread", target: "Ops" },
          title: "# Ops",
        });
      });
      const initialOpsId = result.current.layout.state.regions.main.activeSurfaceId!;
      act(() => {
        result.current.navigation.to({
          kind: "extension-surface",
          extensionId: "lens.nexus",
          extensionSurfaceId: "review-home",
          params: {},
          title: "Review Home",
        });
      });
      // Close the initial unbound center pane and mount a floated name-only bound #Ops pane
      // (the layout name-only fallback path in findCrossRegionMatch).
      act(() => {
        result.current.layout.closeSurface(initialOpsId);
        const floatedBoundId = result.current.layout.openSurface({
          kind: "extension",
          extensionId: "lens.nexus",
          extensionSurfaceId: "nexus-conversation",
          regionAffinity: "right",
          placement: "tab",
          title: "Ops Floating",
          params: { mode: "thread", target: "Ops" },
          chatBinding: {
            resolverId: "lens.nexus.conversation",
            target: { mode: "thread", channel: "Ops" },
          },
        });
        result.current.layout.floatSurface(floatedBoundId);
      });
      const floatedId = result.current.layout.state.floating[0]!.ref.surfaceId;
      expect(result.current.layout.state.surfaces[floatedId]?.title).toBe("Ops Floating");

      // Center Back restores #Ops in center without touching or focusing the floated name-only pane.
      act(() => result.current.navigation.back());
      const state = result.current.layout.state;
      const activeCenter = state.surfaces[state.regions.main.activeSurfaceId ?? ""];
      expect(activeCenter?.params?.target).toBe("Ops");
      expect(activeCenter?.id).not.toBe(floatedId);
      expect(state.surfaces[floatedId]?.title).toBe("Ops Floating");
      expect(state.floating.map((o) => o.ref.surfaceId)).toEqual([floatedId]);
      expect(result.current.navigation.canGoForward).toBe(true);
    } finally {
      await extension.dispose();
    }
  });
});

function activeMainParams(
  layout: ReturnType<typeof useLayoutPort>["state"],
): Record<string, unknown> | undefined {
  const activeId = layout.regions.main.activeSurfaceId;
  return activeId ? layout.surfaces[activeId]?.params : undefined;
}

function activeMainKind(
  layout: ReturnType<typeof useLayoutPort>["state"],
): string | undefined {
  const activeId = layout.regions.main.activeSurfaceId;
  return activeId ? layout.surfaces[activeId]?.kind : undefined;
}

function nextAnimationFrame(): Promise<void> {
  return new Promise((resolve) => {
    window.requestAnimationFrame(() => resolve());
  });
}
