// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ComponentType } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RegisteredExtension, SessionMeta } from "@/ports";
import { createTestRuntime, LensRuntimeProvider } from "@/runtime";
import { registerBundledExtension } from "@/stores/extensions/extensionHost";
import "@/stores/extensions/extensionPaneContributions";
import { SessionStoreProvider } from "@/stores/session/sessions";
import { SettingsProvider } from "@/stores/workbench/appChrome";
import { WorkbenchEngineProvider } from "@/stores/workbench/engine";
import { LayoutStoreProvider, useLayoutPort } from "@/stores/workbench/layout";
import { NavigationProvider, useNavigation } from "@/stores/workbench/navigation/NavigationProvider";
import { resetRailShellForTests } from "@/stores/workbench/railShell";
import { WindowStoreProvider } from "@/stores/workbench/windows";
import { buildRailContract, createUnavailableCapabilities, DEFAULT_HEADER_CHROME } from "@/ui/workbench/contracts";
import { ActionBoardRail } from "@/ui/extensions/action-board/ActionBoardRail";
import { ProjectsRail } from "../ProjectsRail";

vi.mock("@/plugin/workspaceTicketsDoor", () => ({
  WorkspaceTicketsSlot: () => null,
  registerWorkspaceTicketsView: () => () => {},
}));

function openFromLauncher(name: string) {
  // Workspace has no launcher; the Action Board tab keeps it in its header.
  if (!screen.queryByRole("button", { name: "Open a tab" })) {
    fireEvent.click(within(screen.getByRole("toolbar", { name: "Rail tabs" })).getByRole("button", { name: "Action Board" }));
  }
  fireEvent.click(screen.getByRole("button", { name: "Open a tab" }));
  const dialog = screen.getByRole("dialog", { name: "Open a tab" });
  return within(dialog).getByRole("button", { name });
}

function selectBoardTab() {
  const dock = within(screen.getByRole("toolbar", { name: "Rail tabs" }));
  if (dock.getByRole("button", { name: "Action Board" }).getAttribute("aria-pressed") === "true") return;
  expect(dock.getByRole("button", { name: "Workspace", pressed: true })).toBeTruthy();
  fireEvent.click(dock.getByRole("button", { name: "Action Board" }));
}

const Icon: ComponentType<{ className?: string }> = ({ className }) => (
  <svg className={className} />
);

function makeSession(overrides: Partial<SessionMeta> & { id: string }): SessionMeta {
  return {
    title: overrides.id,
    provider: "claude",
    scaffolds: [],
    created_at: 100,
    updated_at: 200,
    is_current: false,
    is_running: false,
    project_id: null,
    ...overrides,
  };
}

function mountActionBoardRailHarness(sessions: SessionMeta[]) {
  const baseRuntime = createTestRuntime();
  const listSessions = vi.fn(async () => ({ sessions }));
  const loadSession = vi.fn(async (id: string) => ({
    session_id: id,
    agent_id: "agent-1",
    provider: "claude",
    scaffolds: [],
    running: false,
    snapshot: {
      episode: 1,
      scaffolds: [],
      history: [],
      active: null,
      messages: [
        { id: "m1", role: "user" as const, content: "Hello", timestamp: 150 },
      ],
    },
  }));
  const getPactStream = vi.fn(async (id: string) => ({
    session_id: id,
    mode: "compact" as const,
    revision: 1,
    cycle: 1,
    rows: [],
    has_more_before: false,
  }));
  const listEvents = vi.fn(async () => ({ events: [] }));
  const listToolTimelineEvents = vi.fn(async () => ({ events: [] }));
  const getUiHydration = vi.fn(async () => ({ state: null }));
  const runtime = createTestRuntime({
    sessions: new Proxy(
      {
        list: listSessions,
        load: loadSession,
        getPactStream,
        listEvents,
        listToolTimelineEvents,
        getUiHydration,
      } as unknown as typeof baseRuntime.sessions,
      {
        get(target, prop, receiver) {
          if (Reflect.has(target, prop)) {
            return Reflect.get(target, prop, receiver);
          }
          return Reflect.get(baseRuntime.sessions, prop, baseRuntime.sessions);
        },
      },
    ),
  });

  const refs: {
    layout?: ReturnType<typeof useLayoutPort>;
    nav?: ReturnType<typeof useNavigation>;
  } = {};
  function Probe() {
    refs.layout = useLayoutPort();
    refs.nav = useNavigation();
    return null;
  }

  const unrelatedProjectsContract = buildRailContract({
    id: "left",
    label: "Projects",
    composition: {
      kind: "single",
      pane: { surfaceId: "projects", paneId: "projects", params: {} },
      paneChrome: "none",
      backdrop: "full-rail",
    },
    header: DEFAULT_HEADER_CHROME,
    capabilities: createUnavailableCapabilities("test"),
  });

  render(
    <LensRuntimeProvider runtime={runtime}>
      <WorkbenchEngineProvider>
        <WindowStoreProvider>
          <SessionStoreProvider>
            <LayoutStoreProvider ephemeral>
              <SettingsProvider>
                <NavigationProvider>
                  <Probe />
                  <ProjectsRail railContract={unrelatedProjectsContract} />
                </NavigationProvider>
              </SettingsProvider>
            </LayoutStoreProvider>
          </SessionStoreProvider>
        </WindowStoreProvider>
      </WorkbenchEngineProvider>
    </LensRuntimeProvider>,
  );

  return {
    listSessions,
    loadSession,
    getLayout: () => refs.layout!,
    getNav: () => refs.nav!,
  };
}

describe("opening Action Board keeps conversation navigation reachable and loads session on Chat", () => {
  const registered: RegisteredExtension[] = [];

  afterEach(async () => {
    cleanup();
    resetRailShellForTests();
    while (registered.length > 0) {
      await registered.pop()?.dispose();
    }
  });

  beforeEach(() => {
    resetRailShellForTests();
    registered.push(
      registerBundledExtension(
        {
          id: "lens.action-board",
          name: "Action Board",
          description: "Board",
          status: "installed",
          Icon,
        },
        (host) => {
          host.rail.register({
            id: "action-board-rail",
            label: "Action Board",
            surfaceId: "action-board",
            Render: ActionBoardRail,
          });
          host.surfaces.register({
            id: "action-board",
            label: "Action Board",
            description: "Board",
            preferredChrome: "main",
            preferredSlot: "main",
            headerInset: "offset",
            restorableParams: ["filter", "project", "projectId", "q", "track", "view", "taskRef"],
            Render: () => <div data-testid="action-board-surface">Action Board</div>,
          });
        },
        { source: "legacy-builtin" },
      ),
    );
  });

  it("opens Action Board in the rail tab and loads the latest conversation when Chat is clicked", async () => {
    const { getLayout, getNav, listSessions, loadSession } = mountActionBoardRailHarness([
      makeSession({ id: "sess-latest", title: "Latest session" }),
    ]);

    await waitFor(() => expect(listSessions).toHaveBeenCalled());

    act(() => {
      getNav().to({
        kind: "extension-surface",
        extensionId: "lens.action-board",
        extensionSurfaceId: "action-board",
        params: { filter: "today", view: "list" },
      });
    });

    const layoutOnBoard = getLayout();
    const activeMainOnBoard = layoutOnBoard.state.surfaces[layoutOnBoard.state.regions.main.activeSurfaceId ?? ""];
    expect(activeMainOnBoard?.extensionId).toBe("lens.action-board");
    expect(screen.queryByText("Agent sessions")).toBeNull();
    selectBoardTab();
    // ActionBoardRail uses main's active params rather than the unrelated projects pane params:
    expect(screen.getByRole("button", { name: /Today/ }).getAttribute("data-active")).toBe("true");

    const chatButton = openFromLauncher("Chat");
    fireEvent.click(chatButton);

    await waitFor(() => {
      const layout = getLayout();
      const activeMain = layout.state.surfaces[layout.state.regions.main.activeSurfaceId ?? ""];
      expect(activeMain?.kind).toBe("chat");
      expect(activeMain?.sessionId).toBe("sess-latest");
      expect(loadSession).toHaveBeenCalledWith(
        "sess-latest",
        expect.any(Number),
        expect.any(String),
      );
    });
  });

  it("opens Action Board from the launcher and returns to the active session when Chat is clicked", async () => {
    const { getLayout, getNav, listSessions, loadSession } = mountActionBoardRailHarness([
      makeSession({ id: "sess-active", title: "Active session", updated_at: 200, is_current: true }),
      makeSession({ id: "sess-other", title: "Other session", updated_at: 300 }),
    ]);

    await waitFor(() => expect(listSessions).toHaveBeenCalled());

    act(() => {
      getNav().to({ kind: "session", sessionId: "sess-active" });
    });
    await waitFor(() => {
      expect(loadSession).toHaveBeenCalledWith(
        "sess-active",
        expect.any(Number),
        expect.any(String),
      );
    });

    fireEvent.click(openFromLauncher("Action Board"));
    selectBoardTab();

    await waitFor(() => {
      const layout = getLayout();
      const activeMain = layout.state.surfaces[layout.state.regions.main.activeSurfaceId ?? ""];
      expect(activeMain?.extensionId).toBe("lens.action-board");
      expect(screen.getByRole("button", { name: /All/ }).getAttribute("data-active")).toBe("true");
    });

    const chatButton = openFromLauncher("Chat");
    expect(chatButton.getAttribute("aria-current")).toBeNull();
    fireEvent.click(chatButton);

    await waitFor(() => {
      const layout = getLayout();
      const activeMain = layout.state.surfaces[layout.state.regions.main.activeSurfaceId ?? ""];
      expect(activeMain?.kind).toBe("chat");
      expect(activeMain?.sessionId).toBe("sess-active");
    });
  });
});
