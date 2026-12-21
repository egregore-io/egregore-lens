// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { StrictMode, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LENS_PROJECTS_NEEDS_BADGE_EVENT } from "@/lib/protocol";
import type { ProjectMeta } from "@/ports";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import {
  createFakeActionItemsBackend,
  domainActionItemsRuntime,
} from "@/runtime/agui/__tests__/fakeActionItemsBackend";
import { useGlobalAguiBridge } from "@/stores/session/sessions/runtime/useGlobalAguiBridge";
import { createActionBoardProjectIntegration } from "@/ui/extensions/action-board/ActionBoardProjectIntegration";
import { ProjectsNeedsBadge } from "./ProjectsNeedsBadge";

const registry = vi.hoisted(() => ({
  integrations: [] as unknown[],
  revision: 0,
  listeners: new Set<() => void>(),
}));

vi.mock("@/ui/extensions/host", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/ui/extensions/host")>()),
  listRegisteredProjectIntegrations: () => registry.integrations,
  registeredExtensionsRevision: () => registry.revision,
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

function registerOfficialBoard() {
  registry.integrations.splice(0, Infinity, {
    extension: { id: "lens.action-board" },
    integration: createActionBoardProjectIntegration(),
  });
  registry.revision += 1;
  for (const listener of [...registry.listeners]) listener();
}

function makeFourteenProjects(): ProjectMeta[] {
  const list: ProjectMeta[] = [];
  for (let i = 1; i <= 14; i += 1) {
    const id = `p${i}`;
    backend.seedProject({ id, name: `Project ${i}`, status: "active" });
    list.push({
      id,
      name: `Project ${i}`,
      status: "active",
      created_at: 1000,
      updated_at: 1000,
      session_count: 0,
    });
  }
  return list;
}

const FAN_OUT_COMMANDS = new Set([
  "projects.action_decisions_list",
  "comments.task_summaries",
  "comments.threads_list",
  "projects.get_project",
  "projects.action_columns_list",
  "projects.project_activity_list",
  "projects.project_manager_get",
  "projects.action_items_list",
  "board.items_list",
]);

async function flush() {
  await act(async () => {
    for (let round = 0; round < 4; round += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  });
}

beforeEach(() => {
  backend.reset();
  backend.install();
  installLensRuntime(createTestRuntime({ actionItems: domainActionItemsRuntime() }));
  registry.listeners.clear();
  registerOfficialBoard();
});

afterEach(async () => {
  cleanup();
  await flush();
  vi.restoreAllMocks();
  delete window.lensElectron;
});

describe("ProjectsNeedsBadge pushed count", () => {
  it("hydrates with 1 single RPC across 14 active projects, updates live with 0 extra RPCs, and never fans out", async () => {
    const projects = makeFourteenProjects();
    backend.seedDecision({ project_id: "p1", title: "Ship patch?" });
    backend.seedDecision({ project_id: "p7", title: "Rollout now?" });

    render(
      <Bridge>
        <ProjectsNeedsBadge homePaneId={null} projects={projects} sessions={[]}>
          {(count) => <span data-testid="badge">{count}</span>}
        </ProjectsNeedsBadge>
      </Bridge>,
    );

    await waitFor(() => expect(screen.getByTestId("badge").textContent).toBe("2"));
    await flush();

    // Exactly ONE badge count read across 14 active projects, ZERO per-project fan-out RPCs.
    expect(backend.state.calls.filter((c) => c.command === "projects.needs_badge_count")).toHaveLength(1);
    expect(backend.state.calls.filter((c) => FAN_OUT_COMMANDS.has(c.command))).toEqual([]);

    // Live mutation pushes count=3 directly with ZERO follow-up reads.
    await act(async () => {
      await backend.invoke("projects.action_decision_create", { project_id: "p12", title: "Cut rc?" });
    });
    await waitFor(() => expect(screen.getByTestId("badge").textContent).toBe("3"));
    expect(backend.state.calls.filter((c) => c.command === "projects.needs_badge_count")).toHaveLength(1);
    expect(backend.state.calls.filter((c) => FAN_OUT_COMMANDS.has(c.command))).toEqual([]);

    // Reconnect gap resync triggers ONE single badge count read (still ZERO per-project fan-out).
    act(() => {
      window.dispatchEvent(new CustomEvent(LENS_PROJECTS_NEEDS_BADGE_EVENT, { detail: { resync: true, reason: "reset" } }));
    });
    await flush();
    expect(screen.getByTestId("badge").textContent).toBe("3");
    expect(backend.state.calls.filter((c) => c.command === "projects.needs_badge_count")).toHaveLength(2);
    expect(backend.state.calls.filter((c) => FAN_OUT_COMMANDS.has(c.command))).toEqual([]);
  });

  it("ignores stale lower-revision pushes, accepts post-restart resync revisions, and cleans up under StrictMode", async () => {
    const projects = makeFourteenProjects();
    let count = 4;
    let revision = 10;
    const getNeedsBadgeCount = vi.fn(async () => ({
      count,
      decisions: count,
      tickets: 0,
      revision,
    }));
    installLensRuntime(
      createTestRuntime({
        actionItems: {
          ...domainActionItemsRuntime(),
          getNeedsBadgeCount,
        },
      }),
    );

    const add = vi.spyOn(window, "addEventListener");
    const remove = vi.spyOn(window, "removeEventListener");
    const activeListeners = () =>
      add.mock.calls.filter(([name]) => name === LENS_PROJECTS_NEEDS_BADGE_EVENT).length -
      remove.mock.calls.filter(([name]) => name === LENS_PROJECTS_NEEDS_BADGE_EVENT).length;

    const view = render(
      <StrictMode>
        <ProjectsNeedsBadge homePaneId={null} projects={projects} sessions={[]}>
          {(value) => <span data-testid="badge">{value}</span>}
        </ProjectsNeedsBadge>
      </StrictMode>,
    );

    await waitFor(() => expect(screen.getByTestId("badge").textContent).toBe("4"));
    expect(activeListeners()).toBe(1);

    // Older out-of-order revision must be ignored.
    act(() => {
      window.dispatchEvent(
        new CustomEvent(LENS_PROJECTS_NEEDS_BADGE_EVENT, {
          detail: { id: "projects", count: 99, decisions: 99, tickets: 0, revision: 9 },
        }),
      );
    });
    expect(screen.getByTestId("badge").textContent).toBe("4");

    // Newer revision applies with 0 RPCs.
    const callsBefore = getNeedsBadgeCount.mock.calls.length;
    act(() => {
      window.dispatchEvent(
        new CustomEvent(LENS_PROJECTS_NEEDS_BADGE_EVENT, {
          detail: { id: "projects", count: 5, decisions: 5, tickets: 0, revision: 11 },
        }),
      );
    });
    expect(screen.getByTestId("badge").textContent).toBe("5");
    expect(getNeedsBadgeCount).toHaveBeenCalledTimes(callsBefore);

    // Simulated bridge restart: revision resets to 1 on resync -> must be accepted!
    count = 2;
    revision = 1;
    act(() => {
      window.dispatchEvent(
        new CustomEvent(LENS_PROJECTS_NEEDS_BADGE_EVENT, {
          detail: { resync: true, reason: "reset" },
        }),
      );
    });
    await waitFor(() => expect(screen.getByTestId("badge").textContent).toBe("2"));
    expect(getNeedsBadgeCount).toHaveBeenCalledTimes(callsBefore + 1);

    view.unmount();
    expect(activeListeners()).toBe(0);
  });
});
