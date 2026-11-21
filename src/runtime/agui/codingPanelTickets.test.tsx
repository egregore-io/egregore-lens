// @vitest-environment jsdom
// The coding panel's Tasks read tickets from the official Action Board
// integration source. Ported from the review witness
// /tmp/bob-action-cce140a-review/regression.test.tsx (tests 1 and 2),
// inverted to the corrected behaviour: a failed backend read keeps the last
// loaded tickets but says so, and a failing source never takes down the
// coding panel. The store, host storage and runtime functions are real; the
// backend is the fake behind lensElectron.
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectActionItemsSource } from "@/ports";
import { useGlobalAguiBridge } from "@/stores/session/sessions/runtime/useGlobalAguiBridge";
import { createMemoryCompositionBus } from "@/ui/workbench/contracts";
import { EMPTY_DRAFT } from "@/ui/extensions/action-board/actionBoardModel";
import { createActionBoardProjectIntegration } from "@/ui/extensions/action-board/ActionBoardProjectIntegration";
import { refreshActionBoardItems } from "@/ui/extensions/action-board/actionBoardStore";
import { ProjectCodingPanelsSurface } from "@/ui/extensions/projects-dashboard/ProjectCodingPanelsSurface";
import { installLensRuntime } from "../LensRuntimeProvider";
import { createTestRuntime } from "../implementations/testRuntime";
import * as domain from "../implementations/tauriDomains";
import type { PersistedActionItem } from "../implementations/tauriDomains";
import { createFakeActionItemsBackend } from "./__tests__/fakeActionItemsBackend";

const registry = vi.hoisted(() => ({ integrations: [] as unknown[] }));

// Registry, project detail, git and comments are not under test.
vi.mock("@/ui/extensions/host", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/ui/extensions/host")>()),
  getProject: vi.fn(async () => ({ id: "p1", name: "Project", resources: [] })),
  getProjectPlanComments: vi.fn(async () => ({ comments: [], open_count: 0 })),
  listRegisteredProjectIntegrations: () => registry.integrations,
  projectGitChanges: vi.fn(),
  registeredExtensionsRevision: () => 0,
  subscribeRegisteredExtensions: () => () => undefined,
}));

const backend = createFakeActionItemsBackend();

function ticket(id: string, title: string): PersistedActionItem {
  return {
    ...EMPTY_DRAFT,
    id,
    title,
    sessionId: "s1",
    egregoreProjectId: "p1",
    createdAt: 1,
    updatedAt: 1,
    metadata: {},
  } as PersistedActionItem;
}

function Bridge({ children }: { children?: ReactNode }) {
  useGlobalAguiBridge();
  return <>{children}</>;
}

function panels() {
  const contract = {
    identity: { surfaceId: "coding-panels", kind: "extension" },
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
    bus: createMemoryCompositionBus("coding-panels-tickets"),
  };
  return (
    <Bridge>
      <ProjectCodingPanelsSurface
        chat={null}
        contract={contract as never}
        extension={{ id: "lens.projects" } as never}
        pane={{ params: contract.params } as never}
        surface={{ id: "project-coding-panels" } as never}
        updateParams={vi.fn()}
      />
    </Bridge>
  );
}

function useSource(actionItems: ProjectActionItemsSource) {
  registry.integrations.splice(0, Infinity, {
    extension: { id: "lens.action-board" },
    integration: { ...createActionBoardProjectIntegration(), actionItems },
  });
}

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

beforeEach(() => {
  backend.reset();
  window.localStorage.clear();
  backend.install();
  installLensRuntime(
    createTestRuntime({
      actionItems: {
        list: domain.listActionItems,
        create: domain.createActionItem,
        update: domain.updateActionItem,
        delete: domain.deleteActionItem,
      },
    }),
  );
  registry.integrations.splice(0, Infinity, {
    extension: { id: "lens.action-board" },
    integration: createActionBoardProjectIntegration(),
  });
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

afterEach(async () => {
  cleanup();
  await flush();
  vi.restoreAllMocks();
  delete window.lensElectron;
});

describe("coding panel tickets from the Action Board source", () => {
  it("keeps the last loaded tickets visible as stale when the backend read fails, and clears it on recovery", async () => {
    backend.table.set("t1", ticket("t1", "Stale cached ticket"));
    await refreshActionBoardItems();
    backend.state.failList = new Error("Backend offline");

    render(panels());

    await waitFor(() => expect(screen.getByText(/Backend offline/)).toBeTruthy());
    expect(screen.getByText("Stale cached ticket")).toBeTruthy();
    expect(screen.getByText(/Backend offline/).closest('[data-tone="danger"]')).toBeTruthy();

    backend.state.failList = null;
    backend.table.set("t2", ticket("t2", "Fresh ticket"));
    act(() => backend.emitFrame("action_items_changed", { id: "t2", created: true }));
    await flush();
    await flush();

    expect(screen.getByText("Fresh ticket")).toBeTruthy();
    expect(screen.queryByText(/Backend offline/)).toBeNull();
  });

  it("survives a source whose getSnapshot throws and says the tickets are unavailable", async () => {
    useSource({
      getSnapshot: () => {
        throw new Error("Action Board source failed");
      },
      subscribe: () => () => undefined,
      refresh: async () => [],
    });
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    expect(() => render(panels())).not.toThrow();
    await flush();

    expect(screen.getByText("Tasks")).toBeTruthy();
    expect(screen.getByText("Changes")).toBeTruthy();
    expect(screen.getByText(/Action Board source failed/)).toBeTruthy();
  });

  it("survives a source whose subscribe, refresh and cleanup throw", async () => {
    useSource({
      getSnapshot: () => [ticket("t1", "Snapshot ticket")],
      subscribe: () => {
        throw new Error("subscribe failed");
      },
      refresh: () => {
        throw new Error("refresh failed");
      },
    });
    const view = render(panels());
    await flush();

    expect(screen.getByText("Tasks")).toBeTruthy();
    expect(screen.getByText(/refresh failed/)).toBeTruthy();

    useSource({
      getSnapshot: () => [],
      subscribe: () => () => {
        throw new Error("cleanup failed");
      },
      refresh: async () => [],
    });
    view.unmount();
    const remount = render(panels());
    await flush();
    expect(() => remount.unmount()).not.toThrow();
  });
});
