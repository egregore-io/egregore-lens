// @vitest-environment jsdom
// The Decisions tab's "Needs you" panel through the REAL path: the fake
// backend behind lensElectron sends `action_items_changed` frames on the
// global agui channel, the real decoder and global bridge dispatch the
// window event, the Action Board store's one listener re-reads each
// subscribed owner through the real runtime binding, the real Action Board
// contribution supplies the source, the real host door binds the reader and
// the real host hook and panel render it. Only the extension registry is
// scripted (so the provider can be retired mid-read).
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { StrictMode, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LENS_ACTION_ITEMS_REFRESH_EVENT } from "@/lib/protocol";
import type { ProjectDecisionsScope } from "@/ports";
import { useGlobalAguiBridge } from "@/stores/session/sessions/runtime/useGlobalAguiBridge";
import { createActionBoardProjectIntegration } from "@/ui/extensions/action-board/ActionBoardProjectIntegration";
import { ProjectNeedsYouPanel } from "@/ui/extensions/projects-dashboard/ProjectNeedsYouPanel";
import { useProjectOpenDecisions } from "@/ui/extensions/projects-dashboard/useProjectOpenDecisions";
import { installLensRuntime, LensRuntimeProvider } from "../LensRuntimeProvider";
import { createTestRuntime } from "../implementations/testRuntime";
import type { ActionDecisionsListResult } from "../implementations/tauriDomains";
import { createFakeActionItemsBackend, domainActionItemsRuntime } from "./__tests__/fakeActionItemsBackend";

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

function Tab({ scope }: { scope: ProjectDecisionsScope }) {
  return <ProjectNeedsYouPanel decisions={useProjectOpenDecisions(scope)} />;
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
    const r1 = runtime();
    const r2Page: ActionDecisionsListResult = { decisions: [], counts: { open: 0, decided: 0, withdrawn: 0 }, has_more: false, next_cursor: null };
    const r2 = createTestRuntime({ actionItems: { ...domainActionItemsRuntime(), listDecisions: vi.fn(async () => r2Page) } });
    const view = render(
      <LensRuntimeProvider runtime={r1}>
        <Tab scope={p1} />
      </LensRuntimeProvider>,
    );
    await flush();
    view.rerender(
      <LensRuntimeProvider runtime={r2}>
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
      await backend.invoke("projects.action_item_create", { item: { id: "t1", title: "A task", metadata: {} } });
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
});
