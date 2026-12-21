// @vitest-environment jsdom
// The Decisions tab's "Needs you" panel through the REAL path: the fake
// backend behind lensElectron sends `action_items_changed` frames on the
// global agui channel, the real decoder and global bridge dispatch the
// window event, the Action Board store's one listener re-reads each
// subscribed owner through the real runtime binding, the real Action Board
// contribution supplies the source, the real host door binds the reader and
// the real host hook and panel render it. The extension registry is scripted
// so the provider can be retired mid-read.
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { StrictMode, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LENS_ACTION_ITEMS_REFRESH_EVENT } from "@/lib/protocol";
import type { ProjectDecisionsScope } from "@/ports";
import { useGlobalAguiBridge } from "@/stores/session/sessions/runtime/useGlobalAguiBridge";
import { createActionBoardProjectIntegration } from "@/ui/extensions/action-board/ActionBoardProjectIntegration";
import { ProjectNeedsYouPanel } from "@/ui/extensions/projects-dashboard/ProjectNeedsYouPanel";
import { useProjectOpenDecisions } from "@/ui/extensions/projects-dashboard/useProjectOpenDecisions";
import { ProjectsNeedsBadge } from "@/ui/extensions/projects-dashboard/ProjectsNeedsBadge";
import type { WaitingAgentRequest } from "@/ports/attention";
import { registerWaitingAgentSource } from "@/stores/attention";
import type { ProjectMeta } from "@/ports";
import { installLensRuntime, LensRuntimeProvider } from "../LensRuntimeProvider";
import { createTestRuntime } from "../implementations/testRuntime";
import type { ActionDecisionsListResult } from "../implementations/tauriDomains";
import { createFakeActionItemsBackend, domainActionItemsRuntime } from "./__tests__/fakeActionItemsBackend";

const registry = vi.hoisted(() => ({
  integrations: [] as unknown[],
  revision: 0,
  listeners: new Set<() => void>(),
}));
const navigation = vi.hoisted(() => ({ to: vi.fn() }));

vi.mock("@/ui/extensions/host", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/ui/extensions/host")>()),
  listRegisteredProjectIntegrations: () => registry.integrations,
  registeredExtensionsRevision: () => registry.revision,
  useNavigation: () => navigation,
  subscribeRegisteredExtensions: (listener: () => void) => {
    registry.listeners.add(listener);
    return () => registry.listeners.delete(listener);
  },
}));

const backend = createFakeActionItemsBackend();

function Bridge({ children }: { children?: ReactNode }) {
  useGlobalAguiBridge();
  return <>{children}</>;
}

function Tab({ scope }: { scope: ProjectDecisionsScope }) {
  return <ProjectNeedsYouPanel decisions={useProjectOpenDecisions(scope)} projectId={scope.kind === "project" ? scope.projectId : undefined} />;
}

const p1: ProjectDecisionsScope = { kind: "project", projectId: "p1" };
const p2: ProjectDecisionsScope = { kind: "project", projectId: "p2" };

function registerBoard() {
  registry.integrations.splice(0, Infinity, {
    extension: { id: "lens.action-board" },
    integration: createActionBoardProjectIntegration(),
  });
  registry.revision += 1;
  for (const listener of [...registry.listeners]) listener();
}

function unregisterBoard() {
  registry.integrations.splice(0);
  registry.revision += 1;
  for (const listener of [...registry.listeners]) listener();
}

function seed(count: number, projectId = "p1", title = "Question") {
  return Array.from({ length: count }, (_, index) =>
    backend.seedDecision({
      title: `${title} ${index + 1}`,
      project_id: projectId,
      options: [{ label: "Ship now" }, { label: "Wait" }],
      recommended_key: "a",
    }),
  );
}

async function flush() {
  await act(async () => {
    for (let round = 0; round < 4; round += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

const runtime = () => createTestRuntime({ actionItems: domainActionItemsRuntime() });

beforeEach(() => {
  backend.reset();
  window.localStorage.clear();
  backend.install();
  installLensRuntime(runtime());
  registry.listeners.clear();
  registerBoard();
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

afterEach(async () => {
  cleanup();
  await flush();
  vi.restoreAllMocks();
  delete window.lensElectron;
});

describe("Needs you through the real path", () => {
  const request: WaitingAgentRequest = {
    key: "permission", kind: "command", title: "Run the checks", openedAtMs: 1, projectId: null,
    agent: { name: "Ray", harnessLabel: "Codex" },
    control: {
      id: "permission", key: "permission", purpose: "tool_permission", targetId: "ray", sessionId: "ray-exact",
      audience: "user", instructions: "Run the checks", placement: "dock", allowedActions: ["allow"],
      metadata: {}, resolution: null, respond: vi.fn(async () => {}),
    },
  };

  it("counts decisions and all waiting offers at the Projects icon with no lane or Center mounted", async () => {
    const [decision] = seed(1);
    let rows = [request];
    let refresh = () => {};
    const unbind = registerWaitingAgentSource({
      getSnapshot: () => rows,
      subscribe: (notify) => { refresh = notify; return () => {}; },
    });
    const projects = [{
      id: "p1", name: "Lens", status: "active", updated_at: Date.now(), created_at: Date.now(), session_count: 0,
    }] as ProjectMeta[];
    try {
      render(<Bridge>
        <ProjectsNeedsBadge homePaneId={null} projects={projects} sessions={[]}>
          {(count) => count > 0 && <span data-testid="projects-badge">{count}</span>}
        </ProjectsNeedsBadge>
      </Bridge>);
      await waitFor(() => expect(screen.getByTestId("projects-badge").textContent).toBe("2"));
      act(() => { rows = []; refresh(); });
      expect(screen.getByTestId("projects-badge").textContent).toBe("1");
      await act(async () => {
        await backend.invoke("projects.action_decision_withdraw", { id: decision.id, expected_revision: 1 });
      });
      await waitFor(() => expect(screen.queryByTestId("projects-badge")).toBeNull());
    } finally {
      act(unbind);
    }
  });

  it("keeps the project's requests above its open decisions and removes requests after a source settlement", async () => {
    seed(1);
    const other = { ...request, key: "other", title: "Other project's check", projectId: "p2" };
    let rows = [{ ...request, projectId: "p1" }, other];
    let refresh = () => {};
    const unbind = registerWaitingAgentSource({
      getSnapshot: () => rows,
      subscribe: (notify) => { refresh = notify; return () => {}; },
    });
    try {
      render(<Bridge><Tab scope={p1} /></Bridge>);
      const decision = await screen.findByRole("article", { name: "D-1 Question 1" });
      const panel = within(screen.getByRole("region", { name: "Needs you" }));
      expect(panel.getByRole("img", { name: "2 need you" })).toBeTruthy();
      const waiting = panel.getByRole("region", { name: "Agents waiting" });
      expect(waiting.compareDocumentPosition(decision) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(within(waiting).getByRole("button", { name: /Run the checks/ })).toBeTruthy();
      expect(panel.queryByRole("button", { name: /Other project's check/ })).toBeNull();

      act(() => { rows = [other]; refresh(); });
      expect(screen.queryByRole("region", { name: "Agents waiting" })).toBeNull();
      expect(screen.getByRole("article", { name: "D-1 Question 1" })).toBe(decision);
    } finally {
      act(unbind);
    }
  });

  it("follows create and withdraw frames through the bridge", async () => {
    seed(1);
    render(
      <Bridge>
        <Tab scope={p1} />
      </Bridge>,
    );
    await screen.findByRole("article", { name: "D-1 Question 1" });
    await act(async () => {
      await backend.invoke("projects.action_decision_create", { title: "Move PM copy?", project_id: "p1" });
    });
    await screen.findByRole("article", { name: "D-2 Move PM copy?" });
    expect(screen.getByRole("img", { name: "2 open decisions" })).toBeTruthy();
    const first = [...backend.decisions.values()][0];
    await act(async () => {
      await backend.invoke("projects.action_decision_withdraw", { id: first.id, expected_revision: 1 });
    });
    await waitFor(() => expect(screen.queryByRole("article", { name: "D-1 Question 1" })).toBeNull());
    expect(screen.getByRole("img", { name: "1 open decision" })).toBeTruthy();
    // Only this project's open first page and its decided page were ever read.
    const reads = backend.state.calls.filter((call) => call.command === "projects.action_decisions_list");
    const allowed = new Set([
      JSON.stringify({ project_id: "p1", state: "open", limit: 5 }),
      JSON.stringify({ project_id: "p1", state: "decided", limit: 100 }),
    ]);
    expect(reads.every((call) => allowed.has(JSON.stringify(call.args)))).toBe(true);
    expect(reads.some((call) => JSON.stringify(call.args) === JSON.stringify({ project_id: "p1", state: "open", limit: 5 }))).toBe(true);
  });

  it("shows the backend's true total and '+N more', never a count of loaded rows", async () => {
    seed(7);
    seed(2, "p2", "Elsewhere");
    render(
      <Bridge>
        <Tab scope={p1} />
      </Bridge>,
    );
    await screen.findByRole("img", { name: "7 open decisions" });
    expect(screen.getAllByRole("article")).toHaveLength(5);
    expect(screen.getByText("+2 more")).toBeTruthy();
    expect(screen.queryByText(/Elsewhere/)).toBeNull();
  });

  it("never shows a held answer for the previous project after a scope switch", async () => {
    seed(1, "p1", "Only p1");
    seed(1, "p2", "Only p2");
    backend.state.holdDecisionReads = true;
    const view = render(
      <Bridge>
        <Tab scope={p1} />
      </Bridge>,
    );
    await flush();
    view.rerender(
      <Bridge>
        <Tab scope={p2} />
      </Bridge>,
    );
    await flush();
    backend.state.holdDecisionReads = false;
    act(() => backend.releaseHeldDecisionReads());
    await screen.findByRole("article", { name: "D-2 Only p2 1" });
    await flush();
    expect(screen.queryByText("Only p1 1")).toBeNull();
  });

  it("never shows a replaced runtime's held answer", async () => {
    seed(1, "p1", "From R1");
    backend.state.holdDecisionReads = true;
    const initialRuntime = runtime();
    const replacementPage: ActionDecisionsListResult = { decisions: [], counts: { open: 0, decided: 0, withdrawn: 0 }, has_more: false, next_cursor: null };
    const replacementRuntime = createTestRuntime({ actionItems: { ...domainActionItemsRuntime(), listDecisions: vi.fn(async () => replacementPage) } });
    const view = render(
      <LensRuntimeProvider runtime={initialRuntime}>
        <Tab scope={p1} />
      </LensRuntimeProvider>,
    );
    await flush();
    view.rerender(
      <LensRuntimeProvider runtime={replacementRuntime}>
        <Tab scope={p1} />
      </LensRuntimeProvider>,
    );
    await screen.findByText("No open decisions");
    backend.state.holdDecisionReads = false;
    act(() => backend.releaseHeldDecisionReads());
    await flush();
    expect(screen.queryByText("From R1 1")).toBeNull();
    expect(screen.getByText("No open decisions")).toBeTruthy();
  });

  it("keeps a failed refresh visibly stale and tells confirmed zero from unknown", async () => {
    backend.state.failDecisionList = new Error("projects.action_decisions_list: database is locked");
    render(
      <Bridge>
        <Tab scope={p1} />
      </Bridge>,
    );
    await screen.findByRole("alert");
    expect(screen.getByRole("img", { name: "Open decisions unknown" })).toBeTruthy();
    expect(screen.queryByText("No open decisions")).toBeNull();

    backend.state.failDecisionList = null;
    act(() => screen.getByRole("button", { name: "Retry" }).click());
    await screen.findByText("No open decisions");
    expect(screen.queryByRole("img", { name: /^\d+ open decision/ })).toBeNull();

    seed(3);
    act(() => {
      window.dispatchEvent(new CustomEvent(LENS_ACTION_ITEMS_REFRESH_EVENT, { detail: { kind: "decision" } }));
    });
    await screen.findByRole("img", { name: "3 open decisions" });

    backend.state.failDecisionList = new Error("projects.action_decisions_list: Backend offline");
    await act(async () => {
      await backend.invoke("projects.action_decision_create", { title: "Follow-up decision", project_id: "p1" });
    });
    await screen.findByRole("img", { name: "3 open decisions, not current" });
    expect(screen.getAllByRole("article")).toHaveLength(3);
    expect(screen.queryByText("No open decisions")).toBeNull();
  });

  it("goes unavailable when the Action Board is retired mid-read, and never renders the late rows", async () => {
    seed(1, "p1", "Late row");
    backend.state.holdDecisionReads = true;
    render(
      <Bridge>
        <Tab scope={p1} />
      </Bridge>,
    );
    await flush();
    act(() => unregisterBoard());
    await screen.findByText("Decisions are not available in this window.");
    backend.state.holdDecisionReads = false;
    act(() => backend.releaseHeldDecisionReads());
    await flush();
    expect(screen.queryByText("Late row 1")).toBeNull();
    expect(screen.getByText("Decisions are not available in this window.")).toBeTruthy();
  });

  it("leaves exactly one store listener under StrictMode and none after teardown", async () => {
    const add = vi.spyOn(window, "addEventListener");
    const remove = vi.spyOn(window, "removeEventListener");
    const active = () =>
      add.mock.calls.filter(([name]) => name === LENS_ACTION_ITEMS_REFRESH_EVENT).length -
      remove.mock.calls.filter(([name]) => name === LENS_ACTION_ITEMS_REFRESH_EVENT).length;
    const view = render(
      <StrictMode>
        <Bridge>
          <Tab scope={p1} />
        </Bridge>
      </StrictMode>,
    );
    await flush();
    expect(active()).toBe(1);
    view.unmount();
    expect(active()).toBe(0);
    const reads = backend.state.calls.length;
    window.dispatchEvent(new CustomEvent(LENS_ACTION_ITEMS_REFRESH_EVENT, { detail: { kind: "decision" } }));
    await flush();
    expect(backend.state.calls.length).toBe(reads);
  });

  it("retains same-source known board counts across closing Projects Center without claiming stale counts", async () => {
    const { ProjectsHome } = await import("@/ui/extensions/projects-dashboard/ProjectsHome");
    const unscopedTicket = {
      id: "host-unscoped",
      ref: "T-901",
      title: "Host: verify handoff",
      description: "Now: READY.",
      status: "todo",
      egregoreProjectId: "",
      assignee: { type: "user", id: "operator" },
      origin: { type: "agent", id: "scribe" },
      metadata: {},
      createdAt: 10,
      updatedAt: 20,
    };
    let rejectFresh = false;
    let resolveFresh!: (items: typeof unscopedTicket[]) => void;
    let refreshCall = 0;
    let snapshot: typeof unscopedTicket[] = [];
    type BoardSource = NonNullable<ReturnType<typeof createActionBoardProjectIntegration>["actionItems"]>;
    const customSource = {
      getSnapshot: () => snapshot,
      subscribe: () => () => {},
      refresh: () => {
        refreshCall += 1;
        if (refreshCall === 1) {
          snapshot = [unscopedTicket];
          return Promise.resolve([unscopedTicket]);
        }
        return new Promise<typeof unscopedTicket[]>((resolve, reject) => {
          resolveFresh = (items) => {
            snapshot = items;
            resolve(items);
          };
          if (rejectFresh) reject(new Error("Board offline"));
        });
      },
      readStatus: () => (rejectFresh ? { state: "stale" as const, error: "Board offline" } : { state: "current" as const }),
    } as unknown as BoardSource;
    registry.integrations.splice(0, Infinity, {
      extension: { id: "lens.action-board" },
      integration: {
        ...createActionBoardProjectIntegration(),
        actionItems: customSource,
      },
    });
    registry.revision += 1;
    for (const listener of [...registry.listeners]) listener();

    const { useProjectActionItems } = await import("@/ui/extensions/projects-dashboard/useProjectActionItems");
    function HomeAndBadge({ open }: { open: boolean }) {
      const { actions, actionsUnavailable } = useProjectActionItems(customSource);
      return (
        <>
          {open && (
            <ProjectsHome
              projects={[]}
              actions={actions}
              actionsUnavailable={actionsUnavailable}
              actionItemsSource={customSource}
              projectsLoaded
              homePaneId="home-pane"
              onOpenProject={() => {}}
              onOpenItem={() => {}}
            />
          )}
          <ProjectsNeedsBadge homePaneId={open ? "home-pane" : null} projects={[]} sessions={[]}>
            {(count) => <span data-testid="handoff-badge">{count}</span>}
          </ProjectsNeedsBadge>
        </>
      );
    }

    const view = render(<Bridge><HomeAndBadge open /></Bridge>);
    await waitFor(() => expect(screen.getByTestId("handoff-badge").textContent).toBe("1"));

    // Close Projects Center while the closed-Center reader's fresh refresh is still pending.
    view.rerender(<Bridge><HomeAndBadge open={false} /></Bridge>);
    expect(screen.getByTestId("handoff-badge").textContent).toBe("1");

    // Once the fresh refresh resolves with an update, the badge updates; if it fails/turns stale, it drops.
    await act(async () => resolveFresh([]));
    await waitFor(() => expect(screen.getByTestId("handoff-badge").textContent).toBe("0"));

    // Seed a known count of 1 again while open, then turn stale/failed on handoff -> must not keep stale 1.
    refreshCall = 0;
    view.rerender(<Bridge><HomeAndBadge open /></Bridge>);
    await waitFor(() => expect(screen.getByTestId("handoff-badge").textContent).toBe("1"));
    rejectFresh = true;
    view.rerender(<Bridge><HomeAndBadge open={false} /></Bridge>);
    await waitFor(() => expect(screen.getByTestId("handoff-badge").textContent).toBe("0"));
  });

  it("refuses to retain a HomeSnapshot count from a different source and treats known current empty snapshots as empty", async () => {
    const { ProjectsHome } = await import("@/ui/extensions/projects-dashboard/ProjectsHome");
    const { useProjectActionItems } = await import("@/ui/extensions/projects-dashboard/useProjectActionItems");
    type BoardSource = NonNullable<ReturnType<typeof createActionBoardProjectIntegration>["actionItems"]>;
    const unscopedTicket = {
      id: "host-src-a",
      ref: "T-902",
      title: "Host: from source A",
      description: "Now: READY.",
      status: "todo",
      egregoreProjectId: "",
      assignee: { type: "user", id: "operator" },
      origin: { type: "agent", id: "scribe" },
      metadata: {},
      createdAt: 10,
      updatedAt: 20,
    };
    let snapA: typeof unscopedTicket[] = [unscopedTicket];
    const sourceA = {
      getSnapshot: () => snapA,
      subscribe: () => () => {},
      refresh: () => Promise.resolve([...snapA]),
      readStatus: () => ({ state: "current" as const }),
    } as unknown as BoardSource;
    let resolveB!: (items: typeof unscopedTicket[]) => void;
    const sourceB = {
      getSnapshot: () => [],
      subscribe: () => () => {},
      refresh: () => new Promise<typeof unscopedTicket[]>((r) => { resolveB = r; }),
      readStatus: () => ({ state: "current" as const }),
    } as unknown as BoardSource;

    const setRegisteredSource = (src: BoardSource) => {
      registry.integrations.splice(0, Infinity, {
        extension: { id: "lens.action-board" },
        integration: { ...createActionBoardProjectIntegration(), actionItems: src },
      });
      registry.revision += 1;
      for (const listener of [...registry.listeners]) listener();
    };

    setRegisteredSource(sourceA);
    function View({ homeSource, open }: { homeSource: BoardSource; open: boolean }) {
      const { actions, actionsUnavailable } = useProjectActionItems(homeSource);
      return (
        <>
          {open && (
            <ProjectsHome
              projects={[]}
              actions={actions}
              actionsUnavailable={actionsUnavailable}
              actionItemsSource={homeSource}
              projectsLoaded
              homePaneId="home-pane"
              onOpenProject={() => {}}
              onOpenItem={() => {}}
            />
          )}
          <ProjectsNeedsBadge homePaneId={open ? "home-pane" : null} projects={[]} sessions={[]}>
            {(count) => <span data-testid="source-badge">{count}</span>}
          </ProjectsNeedsBadge>
        </>
      );
    }

    const view = render(<Bridge><View homeSource={sourceA} open /></Bridge>);
    await waitFor(() => expect(screen.getByTestId("source-badge").textContent).toBe("1"));

    // Register a DIFFERENT source B in the badge while HomeSnapshot is still stamped with source A ->
    // badge must refuse source A's count both while open-handoff occurs and after closing!
    setRegisteredSource(sourceB);
    view.rerender(<Bridge><View homeSource={sourceA} open /></Bridge>);
    expect(screen.getByTestId("source-badge").textContent).toBe("0");
    view.rerender(<Bridge><View homeSource={sourceA} open={false} /></Bridge>);
    expect(screen.getByTestId("source-badge").textContent).toBe("0");
    await act(async () => resolveB([]));

    // Known current empty snapshot on source A stays empty on remount even if sourceA previously had 1 item.
    view.unmount();
    snapA = [];
    setRegisteredSource(sourceA);
    render(<Bridge><View homeSource={sourceA} open={false} /></Bridge>);
    expect(screen.getByTestId("source-badge").textContent).toBe("0");
  });
});
