// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMemoryCompositionBus } from "@/ui/workbench/contracts";

const {
  mockGetProject,
  mockListActionItems,
  mockProjectGitChanges,
  projectIntegrations,
  extensionRegistry,
} = vi.hoisted(() => ({
  mockGetProject: vi.fn(),
  mockListActionItems: vi.fn(),
  mockProjectGitChanges: vi.fn(),
  projectIntegrations: [] as Array<Record<string, unknown>>,
  extensionRegistry: { revision: 0, listeners: new Set<() => void>() },
}));

vi.mock("@/ui/design/primitives", () => ({
  Button: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) =>
    React.createElement("button", props, children),
}));

vi.mock("@/ui/extensions/host", async (importOriginal) => ({
  isActionItemDone: (await importOriginal<typeof import("@/ui/extensions/host")>()).isActionItemDone,
  isActionItemOpen: (await importOriginal<typeof import("@/ui/extensions/host")>()).isActionItemOpen,
  // The board gesture intent and the done-kind resolution are real (board feature successor).
  NO_DONE_COLUMN: (await importOriginal<typeof import("@/ui/extensions/host")>()).NO_DONE_COLUMN,
  boardIntentCurrent: (await importOriginal<typeof import("@/ui/extensions/host")>()).boardIntentCurrent,
  captureBoardIntent: (await importOriginal<typeof import("@/ui/extensions/host")>()).captureBoardIntent,
  dispatchBoardGesture: (await importOriginal<typeof import("@/ui/extensions/host")>()).dispatchBoardGesture,
  doneColumnOf: (await importOriginal<typeof import("@/ui/extensions/host")>()).doneColumnOf,
  useActionColumnScopes: (await importOriginal<typeof import("@/ui/extensions/host")>()).useActionColumnScopes,
  useActionColumnsRevision: (await importOriginal<typeof import("@/ui/extensions/host")>()).useActionColumnsRevision,
  __actionColumnsTest: (await importOriginal<typeof import("@/ui/extensions/host")>()).__actionColumnsTest,
  builtInActionColumns: (await importOriginal<typeof import("@/ui/extensions/host")>()).builtInActionColumns,
  addProjectPlanComment: vi.fn(),
  createExtensionStorage: () => ({
    readText: () => "repo-1",
    writeText: vi.fn(),
    subscribe: () => () => {},
  }),
  getProject: mockGetProject,
  getProjectPlanComments: vi.fn(async () => ({ comments: [], open_count: 0 })),
  listActionItems: mockListActionItems,
  listRegisteredProjectIntegrations: () => projectIntegrations,
  projectGitChanges: mockProjectGitChanges,
  registeredExtensionsRevision: () => extensionRegistry.revision,
  subscribeRegisteredExtensions: (listener: () => void) => {
    extensionRegistry.listeners.add(listener);
    return () => extensionRegistry.listeners.delete(listener);
  },
  updateActionItem: vi.fn(),
}));

import * as host from "@/ui/extensions/host";
import { ProjectCodingPanelsSurface } from "./ProjectCodingPanelsSurface";

function codingContract() {
  return {
    identity: { surfaceId: `panels-${Math.random()}`, kind: "extension" },
    params: { projectId: "p1", sessionId: "s1" },
    capabilities: {
      project: { available: true, projectId: "p1" },
      session: { available: true, sessionId: "s1" },
      scaffold: {
        available: true,
        associations: [],
        getScaffold: () => null,
        invokeScaffold: vi.fn(),
      },
      workspace: { available: false },
    },
    bus: sharedBus,
  };
}

const sharedBus = createMemoryCompositionBus("coding-panels-test");

describe("ProjectCodingPanelsSurface", () => {
  afterEach(() => {
    cleanup();
  });

  beforeEach(() => {
    projectIntegrations.splice(0);
    extensionRegistry.revision = 0;
    extensionRegistry.listeners.clear();
    mockGetProject.mockReset();
    mockListActionItems.mockReset();
    mockProjectGitChanges.mockReset();
    vi.mocked(host.updateActionItem).mockReset();
    mockGetProject.mockResolvedValue({
      id: "p1",
      name: "Project",
      resources: [
        {
          id: "repo-1",
          kind: "folder",
          label: "Repo",
          path: "/repo",
          project_id: "p1",
          role: "primary",
          trust_level: "trusted",
        },
      ],
    });
    mockListActionItems.mockResolvedValue({ items: [] });
    mockProjectGitChanges.mockResolvedValue({
      base_ref: "HEAD",
      branch: "main",
      changes: [],
      diff: null,
      diff_truncated: false,
      error: null,
      repo_path: "/repo",
      selected_path: null,
      updated_at: 1,
    });
  });

  it("does not restart git inspection when the workbench provides an equivalent new contract object", async () => {
    const { rerender } = render(
      <ProjectCodingPanelsSurface
        chat={null}
        contract={codingContract() as any}
        extension={{ id: "lens.projects" } as any}
        pane={{ params: { projectId: "p1", sessionId: "s1" } } as any}
        surface={{ id: "project-coding-panels" } as any}
        updateParams={vi.fn()}
      />,
    );

    await screen.findByText("0 files · main");
    expect(mockProjectGitChanges).toHaveBeenCalledTimes(1);

    rerender(
      <ProjectCodingPanelsSurface
        chat={null}
        contract={codingContract() as any}
        extension={{ id: "lens.projects" } as any}
        pane={{ params: { projectId: "p1", sessionId: "s1" } } as any}
        surface={{ id: "project-coding-panels" } as any}
        updateParams={vi.fn()}
      />,
    );

    await waitFor(() => expect(screen.getByText("0 files · main")).toBeTruthy());
    expect(mockProjectGitChanges).toHaveBeenCalledTimes(1);
  });

  function ticket(id: string, title: string, sessionId = "s1") {
    return {
      id,
      title,
      description: "",
      status: "todo",
      priority: "medium",
      owner: "human",
      sessionId,
      linkedSessionIds: [],
      egregoreProjectId: "p1",
      metadata: {},
      updatedAt: 1,
    };
  }

  function actionBoardSource(source: Record<string, unknown>) {
    return {
      extension: { id: "lens.action-board" },
      integration: {
        id: "action-board",
        contract: "lens.project-action-board",
        version: 1,
        title: "Action Board",
        goToLabel: "Go to Action Board",
        Render: () => null,
        open: () => ({ extensionId: "lens.action-board", surfaceId: "action-board", params: {} }),
        actionItems: source,
      },
    };
  }

  function panels(sessionId = "s1") {
    const contract = codingContract();
    contract.params = { projectId: "p1", sessionId };
    contract.capabilities.session = { available: true, sessionId };
    return (
      <ProjectCodingPanelsSurface
        chat={null}
        contract={contract as any}
        extension={{ id: "lens.projects" } as any}
        pane={{ params: { projectId: "p1", sessionId } } as any}
        surface={{ id: "project-coding-panels" } as any}
        updateParams={vi.fn()}
      />
    );
  }

  it("reads session tickets through the official Action Board source and follows its notifications", async () => {
    let snapshot = [ticket("t1", "First ticket")];
    const listeners = new Set<() => void>();
    const refresh = vi.fn(async () => snapshot);
    projectIntegrations.push(
      actionBoardSource({
        getSnapshot: () => snapshot,
        subscribe: (listener: () => void) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        refresh,
      }),
    );

    render(panels());
    expect(await screen.findByText("First ticket")).toBeTruthy();

    snapshot = [ticket("t1", "First ticket"), ticket("t2", "Made elsewhere")];
    act(() => {
      for (const listener of listeners) listener();
    });

    expect(await screen.findByText("Made elsewhere")).toBeTruthy();
    expect(refresh).toHaveBeenCalledOnce();
    expect(mockListActionItems).not.toHaveBeenCalled();
  });

  it("drops a tickets refresh held across a session change", async () => {
    const held: Array<(items: unknown[]) => void> = [];
    let current: unknown[] = [];
    projectIntegrations.push(
      actionBoardSource({
        getSnapshot: () => current,
        subscribe: () => () => undefined,
        refresh: () => new Promise<unknown[]>((resolve) => held.push(resolve)),
      }),
    );
    const view = render(panels("s1"));
    await waitFor(() => expect(held).toHaveLength(1));

    view.rerender(panels("s2"));
    await waitFor(() => expect(held).toHaveLength(2));
    current = [ticket("t2", "Second session ticket", "s2")];
    await act(async () => {
      held[1]([ticket("t2", "Second session ticket", "s2")]);
    });
    expect(await screen.findByText("Second session ticket")).toBeTruthy();

    await act(async () => {
      held[0]([ticket("t1", "Stale first session ticket", "s2")]);
    });
    expect(screen.queryByText("Stale first session ticket")).toBeNull();
    expect(screen.getByText("Second session ticket")).toBeTruthy();
  });

  it("drops a tickets refresh held across an Action Board source change", async () => {
    let releaseStale: (items: unknown[]) => void = () => undefined;
    projectIntegrations.push(
      actionBoardSource({
        getSnapshot: () => [],
        subscribe: () => () => undefined,
        refresh: () =>
          new Promise<unknown[]>((resolve) => {
            releaseStale = resolve;
          }),
      }),
    );
    render(panels());
    await screen.findByText("Loading tasks");

    projectIntegrations.splice(0);
    projectIntegrations.push(
      actionBoardSource({
        getSnapshot: () => [ticket("t2", "Current source ticket")],
        subscribe: () => () => undefined,
        refresh: async () => [ticket("t2", "Current source ticket")],
      }),
    );
    act(() => {
      extensionRegistry.revision += 1;
      for (const listener of extensionRegistry.listeners) listener();
    });
    expect(await screen.findByText("Current source ticket")).toBeTruthy();

    await act(async () => {
      releaseStale([ticket("t1", "Stale source ticket")]);
    });
    expect(screen.queryByText("Stale source ticket")).toBeNull();
    expect(screen.getByText("Current source ticket")).toBeTruthy();
  });

  it("keeps a refresh failure visible with the same message", async () => {
    projectIntegrations.push(
      actionBoardSource({
        getSnapshot: () => [],
        subscribe: () => () => undefined,
        refresh: async () => {
          throw new Error("action list unavailable");
        },
      }),
    );
    render(panels());
    expect(await screen.findByText("action list unavailable")).toBeTruthy();
  });

  it("shows no tickets and no error while the Action Board integration is absent", async () => {
    render(panels());
    expect(await screen.findByText("No assigned tickets or active plan steps.")).toBeTruthy();
    expect(screen.queryByText(/Could not load action items/)).toBeNull();
    expect(mockListActionItems).not.toHaveBeenCalled();
  });

  // Lane controls (board feature successor): completing a ticket here goes to
  // its board's done-KIND column, resolved BEFORE the task_list mirror.
  describe("completing a session ticket", () => {
    async function completeFirst(columns: ReturnType<typeof host.builtInActionColumns> | null) {
      if (columns) host.__actionColumnsTest.publish(columns);
      else host.__actionColumnsTest.reset();
      const snapshot = [ticket("t1", "First ticket")];
      projectIntegrations.push(actionBoardSource({ getSnapshot: () => snapshot, subscribe: () => () => {}, refresh: async () => snapshot }));
      const contract = codingContract();
      const invokeScaffold = vi.fn(async ({ operation }: { operation: string }) =>
        operation === "add" ? { message: "Added t9: First ticket" } : { success: true });
      contract.capabilities.scaffold.invokeScaffold = invokeScaffold as never;
      render(
        <ProjectCodingPanelsSurface
          chat={null}
          contract={contract as any}
          extension={{ id: "lens.projects" } as any}
          pane={{ params: { projectId: "p1", sessionId: "s1" } } as any}
          surface={{ id: "project-coding-panels" } as any}
          updateParams={vi.fn()}
        />,
      );
      await screen.findByText("First ticket");
      const box = screen.getByText("First ticket").closest("label")!.querySelector("input")!;
      act(() => box.click());
      return invokeScaffold;
    }

    it("writes the board's done-kind column (a re-kinded board: shipped, not the literal done)", async () => {
      const result = host.builtInActionColumns("p1");
      const invokeScaffold = await completeFirst({
        ...result,
        columns: result.columns.flatMap((column) => column.id !== "done"
          ? [column]
          : [{ ...column, kind: "active" as const }, { ...column, id: "shipped", name: "Shipped" }]),
      });
      await waitFor(() => expect(host.updateActionItem).toHaveBeenCalledTimes(1));
      expect(vi.mocked(host.updateActionItem).mock.calls[0]![0]).toBe("t1");
      expect(vi.mocked(host.updateActionItem).mock.calls[0]![1]).toMatchObject({ status: "shipped" });
      expect(invokeScaffold).toHaveBeenCalled();
    });

    it("with no done-kind column read, refuses before mirroring anything and says why", async () => {
      const invokeScaffold = await completeFirst(null);
      expect(await screen.findByText(host.NO_DONE_COLUMN)).toBeTruthy();
      expect(invokeScaffold).not.toHaveBeenCalled();
      expect(host.updateActionItem).not.toHaveBeenCalled();
    });
  });

  // Board successor 2 (Bob 2026-11-24): the panel reads every shown
  // ticket's board BEFORE filtering open ones, and filters again when a kind
  // arrives; the done kind and the owner are checked again after the
  // task_list mirror; a partial mirror is reported as it is.
  describe("completion by kind, after the mirror", () => {
    function mount(snapshot: ReturnType<typeof ticket>[], invokeScaffold: ReturnType<typeof vi.fn>) {
      projectIntegrations.push(actionBoardSource({ getSnapshot: () => snapshot, subscribe: () => () => {}, refresh: async () => snapshot }));
      const contract = codingContract();
      contract.capabilities.scaffold.invokeScaffold = invokeScaffold as never;
      render(
        <ProjectCodingPanelsSurface
          chat={null}
          contract={contract as any}
          extension={{ id: "lens.projects" } as any}
          pane={{ params: { projectId: "p1", sessionId: "s1" } } as any}
          surface={{ id: "project-coding-panels" } as any}
          updateParams={vi.fn()}
        />,
      );
    }
    const rekinded = () => {
      const base = host.builtInActionColumns("p1");
      return { ...base, columns: base.columns.map((column) => (column.id === "done" ? { ...column, kind: "active" as const } : column)) };
    };

    it("a ticket whose column turns out open once the board is read is shown then", async () => {
      host.__actionColumnsTest.reset();
      mount([{ ...ticket("t1", "In a re-kinded column"), status: "done" }], vi.fn());
      await screen.findByText("0 files · main");
      expect(screen.queryByText("In a re-kinded column")).toBeNull();
      act(() => host.__actionColumnsTest.publish(rekinded()));
      expect(await screen.findByText("In a re-kinded column")).toBeTruthy();
    });

    it("a column re-kinded during the mirror is no completion: the board is not written", async () => {
      host.__actionColumnsTest.publish(host.builtInActionColumns("p1"));
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const invokeScaffold = vi.fn(async ({ operation }: { operation: string }) => {
        if (operation === "add") { await gate; return { message: "Added t9: First ticket" }; }
        return { success: true };
      });
      mount([ticket("t1", "First ticket")], invokeScaffold);
      await screen.findByText("First ticket");
      act(() => screen.getByText("First ticket").closest("label")!.querySelector("input")!.click());
      await waitFor(() => expect(invokeScaffold).toHaveBeenCalled());
      act(() => host.__actionColumnsTest.publish(rekinded()));
      await act(async () => release());
      await waitFor(() => expect(screen.getByText(/done kind/)).toBeTruthy());
      expect(host.updateActionItem).not.toHaveBeenCalled();
    });

    it("a partial mirror is reported as it is, and the added task_list entry is removed again", async () => {
      host.__actionColumnsTest.publish(host.builtInActionColumns("p1"));
      const invokeScaffold = vi.fn(async ({ operation }: { operation: string }) =>
        operation === "add" ? { message: "Added t9: First ticket" } : operation === "update_status" ? { success: false, message: "locked" } : { success: true });
      mount([ticket("t1", "First ticket")], invokeScaffold);
      await screen.findByText("First ticket");
      act(() => screen.getByText("First ticket").closest("label")!.querySelector("input")!.click());
      await waitFor(() => expect(screen.getByText(/task_list/)).toBeTruthy());
      expect(invokeScaffold.mock.calls.map(([call]) => call.operation)).toEqual(["add", "update_status", "remove"]);
      expect(screen.getByText(/task_list/).textContent).toMatch(/removed/);
      expect(host.updateActionItem).not.toHaveBeenCalled();
    });
    it("independent: a refused resolved rollback never claims the entry removed", async () => {
      host.__actionColumnsTest.publish(host.builtInActionColumns("p1"));
      const invokeScaffold=vi.fn(async ({operation}:{operation:string})=>operation==="add"?{message:"Added t9: First ticket"}:{success:false,message:"locked"});
      mount([ticket("t1","First ticket")],invokeScaffold);
      await screen.findByText("First ticket");
      act(()=>screen.getByText("First ticket").closest("label")!.querySelector("input")!.click());
      await waitFor(()=>expect(screen.getByText(/task_list entry/)).toBeTruthy());
      expect(screen.getByText(/task_list entry/).textContent).not.toMatch(/was removed again/);
    });
    it("independent: source moves a ticket P1 to P2 during add; the old checkbox must not mark P2 done", async () => {
      host.__actionColumnsTest.publish(host.builtInActionColumns("p1"));
      let release!:()=>void;
      let notify!:()=>void;
      let snapshot=[ticket("t1","First ticket")];
      const gate=new Promise<void>(r=>release=r);
      const invokeScaffold=vi.fn(async({operation}:{operation:string})=>{if(operation==="add"){await gate;return {message:"Added t9: First ticket"}}return {success:true}});
      projectIntegrations.push(actionBoardSource({getSnapshot:()=>snapshot,subscribe:(f:()=>void)=>{notify=f;return ()=>{}},refresh:async()=>snapshot}));
      const contract=codingContract();
      contract.capabilities.scaffold.invokeScaffold=invokeScaffold as never;
      render(<ProjectCodingPanelsSurface chat={null} contract={contract as any} extension={{id:"lens.projects"} as any} pane={{params:{projectId:"p1",sessionId:"s1"}} as any} surface={{id:"project-coding-panels"} as any} updateParams={vi.fn()}/>);
      await screen.findByText("First ticket");
      act(()=>screen.getByText("First ticket").closest("label")!.querySelector("input")!.click());
      await waitFor(()=>expect(invokeScaffold).toHaveBeenCalled());
      act(()=>{snapshot=[{...snapshot[0]!,egregoreProjectId:"p2"}];notify()});
      expect(screen.queryByText("First ticket")).toBeNull();
      await act(async()=>release());
      expect(host.updateActionItem).not.toHaveBeenCalled();
    });
    it("independent: a session-linked No project ticket reads the unscoped board", async () => {
      const {createTestRuntime}=await import("@/runtime/implementations/testRuntime");
      const {installLensRuntime}=await import("@/runtime/LensRuntimeProvider");
      const ai=createTestRuntime().actionItems;
      const listColumns=vi.fn(async(s:string)=>host.builtInActionColumns(s));
      installLensRuntime(createTestRuntime({actionItems:{...ai,listColumns}}));
      const snapshot=[{...ticket("t1","Loose ticket"),egregoreProjectId:""}];
      mount(snapshot,vi.fn());
      await screen.findByText("Loose ticket");
      await waitFor(()=>expect(listColumns).toHaveBeenCalled());
      expect(listColumns.mock.calls.map(([s])=>s)).toContain("");
    });
  });
});
