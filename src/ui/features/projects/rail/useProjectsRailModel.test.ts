// @vitest-environment jsdom
/**
 * Focused tests for useProjectsRailModel session-navigation rerouting.
 *
 * All port hooks are mocked so renderHook needs no provider stack.
 * The only behaviour under test: openSession("id") calls
 *   navigation.to({ kind: "session", sessionId: "id" })
 * rather than the legacy chat.selectSession.
 */
import { vi, describe, it, expect, beforeEach, afterEach } from "vitest";
import { renderHook, act } from "@testing-library/react";
import type { ProjectMeta, SessionMeta } from "@/ports";
import { markNavDriven } from "@/ui/workbench/contracts/conformanceGate";

// Hoisted spies so tests can assert the backend persistence calls the rail
// model makes through archivePort (archive + archive-then-delete).
const railDataSpies = vi.hoisted(() => ({
  archiveSession: vi.fn(async () => ({}) as SessionMeta),
  deleteSession: vi.fn(async () => true),
  setSessionArchivedVirtual: vi.fn(),
  setSessions: vi.fn(),
}));
const extensionSpies = vi.hoisted(() => ({
  getExtensionSurface: vi.fn(),
  openExtensionSurface: vi.fn(),
}));
const overlaySpies = vi.hoisted(() => ({
  openOverlay: vi.fn(),
}));

// ── mock all port/store hooks ──────────────────────────────────────────────────

const mockSelectSession = vi.fn();
const mockNewChat = vi.fn();

vi.mock("@/stores/session/sessions", () => ({
  useChatPort: () => ({
    ready: true,
    sessionId: "active-session",
    selectSession: mockSelectSession,
    newChat: mockNewChat,
    chatHydrationStatus: "idle",
    overseerStatus: null,
    activeSessionMeta: null,
  }),
}));

vi.mock("@/stores/workbench/appChrome", () => ({
  useSettings: () => ({}),
}));

vi.mock("@/stores/workbench/layout", () => ({
  useLayoutPort: () => ({
    state: {
      regions: { main: { activeSurfaceId: null } },
      surfaces: {},
    },
    replaceRegionSurface: vi.fn(),
    openSurface: vi.fn(),
    focusSurface: vi.fn(),
  }),
}));

const mockOpenContributionPane = vi.fn();

vi.mock("@/stores/workbench/windows", () => ({
  usePaneNavigation: () => ({
    closeActivePaneIfContributionId: vi.fn(),
    openContributionPane: mockOpenContributionPane,
    closeActivePane: vi.fn(),
    activePane: null,
  }),
  useWindowPort: () => ({
    activePane: null,
    panes: [],
  }),
}));

vi.mock("@/stores/extensions", () => ({
  getExtensionSurface: extensionSpies.getExtensionSurface,
  listRegisteredProjectIntegrations: () => [],
  useOpenExtensionSurface: () => extensionSpies.openExtensionSurface,
}));

vi.mock("@/stores/toasts", () => ({
  toast: vi.fn(),
}));

vi.mock("@/stores/workbench/overlays/overlayStore", () => ({
  openOverlay: overlaySpies.openOverlay,
}));

vi.mock("@/ui/workbench/protocol", () => ({
  APP_PANE_CONTRIBUTION_IDS: ["settings", "extensions", "agents", "profiles", "scaffolds"],
  activePaneContributionIdForState: () => null,
}));

vi.mock("../projectRailFolders", () => ({
  pickFolderPath: vi.fn(),
}));

vi.mock("../projectRailSlots", () => ({
  useProjectRailSlots: () => ({
    activeRailSlot: null,
    activeSurfaceKey: null,
    surfaces: [],
  }),
}));

vi.mock("../usePinnedSessions", () => ({
  usePinnedSessions: () => ({
    isPinned: () => false,
    togglePin: vi.fn(),
    removePin: vi.fn(),
  }),
}));

vi.mock("./useProjectRailData", () => ({
  useProjectRailData: () => ({
    archivePort: {
      listSessions: async () => [],
      generateSessionTitle: async () => ({ id: "s1", title: "t" }),
      archiveSession: railDataSpies.archiveSession,
      deleteSession: railDataSpies.deleteSession,
    },
    projects: [],
    projectsError: null,
    refresh: async () => {},
    sessions: [],
    sessionsError: null,
    sessionsLoading: false,
    setProjectsError: vi.fn(),
    setSessionArchivedVirtual: railDataSpies.setSessionArchivedVirtual,
    setSessions: railDataSpies.setSessions,
    setSessionsError: vi.fn(),
  }),
}));

vi.mock("./extensionSurfaceClaim", () => ({
  surfaceContributionIsExclusive: () => false,
  runRailSurfaceOpen: (opts: {
    isExclusive: boolean;
    openExtensionSurface: () => string | null;
    closePage: () => void;
  }) => {
    const paneId = opts.openExtensionSurface();
    if (!opts.isExclusive) opts.closePage();
    return paneId;
  },
}));

vi.mock("../projectRailUtils", () => ({
  buildSessionTree: () => [],
  collectAncestorSessionIds: () => new Set<string>(),
  findProjectByName: () => null,
  groupByProvider: () => [],
  normalizeProjectName: (n: string) => n,
  projectFolderResourceInput: () => null,
  isPlaceholderSessionTitle: () => false,
  traceProjectsRail: vi.fn(),
}));

vi.mock("./projectRailScope", () => ({
  activeProjectIdForRail: () => null,
  buildActiveProjectRailScope: () => null,
  projectsDashboardHomeActive: () => false,
  recentProjectSessionsForRail: () => ({ limit: 5, total: 0, visible: [] }),
}));

// ── mock useNavigation ─────────────────────────────────────────────────────────

const mockTo = vi.fn();
const mockRecord = vi.fn();
const mockReconcile = vi.fn();
const mockFocusMainChat = vi.fn();

vi.mock("@/stores/workbench/navigation/NavigationProvider", () => ({
  useNavigation: () => ({
    to: mockTo,
    record: mockRecord,
    back: vi.fn(),
    forward: vi.fn(),
    reconcile: mockReconcile,
    focusMainChat: mockFocusMainChat,
    canGoBack: false,
    canGoForward: false,
    marketplaceNav: { activePage: null, canGoBack: false, canGoForward: false },
  }),
}));

// ── import AFTER mocks ─────────────────────────────────────────────────────────

import { useProjectsRailModel } from "./useProjectsRailModel";

// ── tests ──────────────────────────────────────────────────────────────────────

describe("useProjectsRailModel session navigation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // newChat resets to a draft (no backend session) and returns void.
    mockNewChat.mockReturnValue(undefined);
  });

  it("records a session navigation when a session rail item is chosen", () => {
    const { result } = renderHook(() => useProjectsRailModel());

    act(() => {
      result.current.openSession("s9");
    });

    expect(mockTo).toHaveBeenCalledWith({ kind: "session", sessionId: "s9" });
  });

  it("does not call the legacy chat.selectSession directly for rail session open", () => {
    const { result } = renderHook(() => useProjectsRailModel());

    act(() => {
      result.current.openSession("s9");
    });

    expect(mockSelectSession).not.toHaveBeenCalled();
  });
});

describe("useProjectsRailModel new-chat navigation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // newChat resets to a draft (no backend session) and returns void; the
    // session is minted on the first send.
    mockNewChat.mockReturnValue(undefined);
  });

  it("calls chat.newChat when startNewChat is invoked", async () => {
    const { result } = renderHook(() => useProjectsRailModel());

    await act(async () => {
      result.current.startNewChat();
    });

    expect(mockNewChat).toHaveBeenCalledWith({ projectId: null });
  });

  it("focuses the main chat (draft) after newChat", async () => {
    const { result } = renderHook(() => useProjectsRailModel());

    await act(async () => {
      result.current.startNewChat();
    });

    // newChat resets to a draft (no session); focusMainChat displaces the
    // current main surface so the empty composer is shown.
    expect(mockFocusMainChat).toHaveBeenCalledTimes(1);
  });

  it("does not call navigation.to with a fabricated session id", async () => {
    const { result } = renderHook(() => useProjectsRailModel());

    await act(async () => {
      result.current.startNewChat();
    });

    // to() must not be called with a session ref during new-chat; the session
    // is minted on the first send, and focusMainChat shows the draft.
    const sessionCalls = mockTo.mock.calls.filter(
      (c) => c[0]?.kind === "session",
    );
    expect(sessionCalls).toHaveLength(0);
  });

  it("passes the project id when starting a new project chat", async () => {
    const { result } = renderHook(() => useProjectsRailModel());

    const project = {
      id: "proj-42",
      name: "My Project",
      created_at: 0,
      updated_at: 0,
      session_count: 0,
    } satisfies ProjectMeta;
    await act(async () => {
      result.current.startNewChat(project);
    });

    expect(mockNewChat).toHaveBeenCalledWith({ projectId: "proj-42" });
  });
});

describe("useProjectsRailModel rail search", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("opens the session-search overlay when rail Search is invoked", () => {
    const { result } = renderHook(() => useProjectsRailModel());

    act(() => {
      result.current.openSessionSearch();
    });

    expect(overlaySpies.openOverlay).toHaveBeenCalledWith({
      kind: "session-search",
    });
  });
});

describe("useProjectsRailModel app-page navigation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    extensionSpies.getExtensionSurface.mockReturnValue(null);
  });

  it("calls navigation.to with app-page ref when extensions pane is opened", () => {
    const { result } = renderHook(() => useProjectsRailModel());

    act(() => {
      result.current.openAppPane("extensions");
    });

    expect(mockTo).toHaveBeenCalledWith({ kind: "app-page", page: "extensions" });
    expect(mockOpenContributionPane).not.toHaveBeenCalled();
  });

  it("calls navigation.to with marketplace ref when profiles pane is opened", () => {
    const { result } = renderHook(() => useProjectsRailModel());

    act(() => {
      result.current.openAppPane("profiles");
    });

    expect(mockTo).toHaveBeenCalledWith({
      kind: "marketplace",
      page: "profiles",
      subView: { kind: "catalog" },
    });
    expect(mockOpenContributionPane).not.toHaveBeenCalled();
  });
});

describe("useProjectsRailModel extension-surface navigation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    extensionSpies.getExtensionSurface.mockReturnValue({
      surface: {
        preferredChrome: "main",
        preferredSlot: "main",
        restorableParams: ["view"],
      },
    });
  });

  it("routes rail extension-surface opens through navigation.to with restorable params", () => {
    const { result } = renderHook(() => useProjectsRailModel());

    act(() => {
      result.current.openRailSurface("lens.action-board", "action-board", {
        view: "kanban",
      });
    });

    expect(mockTo).toHaveBeenCalledWith({
      kind: "extension-surface",
      extensionId: "lens.action-board",
      extensionSurfaceId: "action-board",
      params: { view: "kanban" },
    });
    expect(extensionSpies.openExtensionSurface).not.toHaveBeenCalled();
  });

  it("self-realizes transient params while recording only restorable params", () => {
    extensionSpies.getExtensionSurface.mockReturnValue({
      surface: {
        preferredChrome: "main",
        preferredSlot: "main",
        restorableParams: ["projectId"],
      },
    });
    extensionSpies.openExtensionSurface.mockReturnValue("pane-1");
    const { result } = renderHook(() => useProjectsRailModel());

    act(() => {
      result.current.openRailSurface(
        "lens.projects",
        "projects-dashboard",
        { edit: "1", projectId: "p1" },
        { chrome: "main", slot: "main", title: "Control Center" },
      );
    });

    expect(mockTo).not.toHaveBeenCalled();
    expect(extensionSpies.openExtensionSurface).toHaveBeenCalledWith(
      "lens.projects",
      "projects-dashboard",
      { edit: "1", projectId: "p1" },
      {
        chrome: "main",
        navProvenance: markNavDriven("record"),
        slot: "main",
        title: "Control Center",
      },
    );
    expect(mockRecord).toHaveBeenCalledWith({
      kind: "extension-surface",
      extensionId: "lens.projects",
      extensionSurfaceId: "projects-dashboard",
      params: { projectId: "p1" },
    });
  });
});

describe("useProjectsRailModel archive + delete persistence", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const session = (id: string): SessionMeta =>
    ({ id, title: id, created_at: 0, updated_at: 0 }) as unknown as SessionMeta;

  it("persists archive to the backend, not just an optimistic local update", () => {
    const { result } = renderHook(() => useProjectsRailModel());
    act(() => {
      result.current.handleSetSessionArchived(session("arch-1"), true);
    });
    expect(railDataSpies.archiveSession).toHaveBeenCalledWith("arch-1", true);
  });

  it("delete archives-then-deletes (backend rejects deleting a live session)", async () => {
    const { result } = renderHook(() => useProjectsRailModel());
    act(() => {
      result.current.handleDeleteSession(session("del-1"));
    });
    await act(async () => {
      await vi.runAllTimersAsync();
    });
    expect(railDataSpies.archiveSession).toHaveBeenCalledWith("del-1", true);
    expect(railDataSpies.deleteSession).toHaveBeenCalledWith("del-1");
  });
});
