// @vitest-environment jsdom
import { setBriefButtonSeat } from "@/ui/workbench/frame/briefSeat";
import {
  act,
  cleanup,
  render,
  screen,
  fireEvent,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { AgentTools } from "./AgentTools";
import type { NexusUi } from "./runtime";
import { registerInboxOpener } from "./inboxHeaderSlot";
import { useBundledBoardIntegration } from "@/ui/features/projects/bundledBoard";
import { registerTicketOpener } from "@/plugin/ticketOpenDoor";
vi.mock("@/ui/features/projects/bundledBoard", () => ({
  useBundledBoardIntegration: vi.fn(),
}));
const ui = {
  sessionStream: {
    subscribe: () => () => {},
    getSnapshot: () => ({ rows: new Map() }),
    getArtifactRevision: () => 0,
  },
} as unknown as NexusUi;
const click = (name: string) =>
  fireEvent.click(screen.getByRole("button", { name }));
const brief = vi.fn();
function tools(session: string, node = "local") {
  const laneKey = JSON.stringify(["gateway", "agent", session, node]);
  return (
    <AgentTools
      key={laneKey}
      details={<div>Exact session details</div>}
      source={{ laneKey, ui, offline: false, openBrief: brief }}
      owner={session}
      member={{
        agentId: "agent",
        name: "Designer",
        agent: "codex",
        sessionId: session,
        role: null,
        presence: "online",
        currentWork: null,
      }}
      runtime={null}
    />
  );
}
afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.mocked(useBundledBoardIntegration).mockReset();
  vi.restoreAllMocks();
});
it("restores visibility, order, pin and collapsed state per session and node", async () => {
  const view = render(tools("one"));
  click("Session tools");
  click("Pin tools");
  click("Edit tools");
  click("Hide Outputs");
  click("Move up · Inbox");
  click("Done");
  expect(screen.queryByText("Outputs")).toBeNull();
  view.rerender(tools("two"));
  expect(screen.queryByText("Unpin tools")).toBeNull();
  expect(screen.queryByRole("dialog")).toBeNull();
  click("Session tools");
  expect(screen.getByText("Outputs")).toBeTruthy();
  view.rerender(tools("one", "remote"));
  expect(screen.queryByRole("dialog")).toBeNull();
  view.rerender(tools("one"));
  expect(screen.getByRole("button", { name: "Unpin tools" })).toBeTruthy();
  expect(screen.queryByText("Outputs")).toBeNull();
  expect(
    screen
      .getByText("Inbox")
      .compareDocumentPosition(screen.getByText("Subagents")) &
      Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  click("Collapse tools");
  view.unmount();
  render(tools("one"));
  expect(screen.queryByRole("dialog")).toBeNull();
  click("Session tools");
  click("Edit tools");
  click("Restore defaults");
  click("Done");
  expect(screen.getByText("Outputs")).toBeTruthy();
});
it("opens the bound inbox and brief without selecting another session", () => {
  const open = vi.fn();
  const remove = registerInboxOpener("two", open);
  try {
    render(tools("two"));
    click("Session tools");
    click("Inbox");
    expect(open).toHaveBeenCalledTimes(1);
    click("Session tools");
    click("Outputs");
    expect(brief).toHaveBeenCalledTimes(1);
  } finally {
    remove();
  }
});

it("opens details inside tools and uses only the current pane's brief action", () => {
  const press = vi.fn();
  setBriefButtonSeat({ surfaceId: "one", active: true, onPress: press });
  try {
    const view = render(tools("one"));
    click("Session tools");
    click("Agent details");
    expect(screen.getByText("Exact session details")).toBeTruthy();
    fireEvent.click(screen.getByText("Session tools"));
    click("Session brief");
    expect(press).toHaveBeenCalledTimes(1);
    view.rerender(tools("two"));
    brief.mockClear();
    click("Session tools");
    click("Session brief");
    expect(brief).toHaveBeenCalledOnce();
    expect(press).toHaveBeenCalledTimes(1);
  } finally {
    setBriefButtonSeat(null);
  }
});

it("shows only this agent's open assignments, active first, and tracks Board changes", async () => {
  const row = (n: number, status = "todo", id = "agent") => ({
    id: "id-" + n,
    ref: "T-" + n,
    title: "Task " + n,
    status,
    updatedAt: n,
    assignee: { id },
    egregoreProjectId: "local",
  });
  let rows = [
    row(1, "in_progress"),
    row(2),
    row(3),
    row(4),
    row(5, "done"),
    row(6, "cancelled"),
    row(7, "todo", "other"),
    { ...row(8), idea: true },
    { ...row(9), archivedAt: 10 },
  ];
  const listeners = new Set<() => void>();
  let state = "current";
  const actionItems = {
    getSnapshot: () => rows,
    subscribe: (fn: () => void) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    readStatus: () => ({ state }),
    refresh: vi.fn(async () => rows),
  };
  vi.mocked(useBundledBoardIntegration).mockReturnValue({
    actionItems,
  } as never);
  const open = vi.fn(() => "rail" as const);
  const remove = registerTicketOpener(open);
  try {
    render(tools("one"));
    expect(actionItems.refresh).not.toHaveBeenCalled();
    await act(async () => click("Session tools"));
    expect(screen.getAllByText(/^T-/).map((el) => el.textContent)).toEqual([
      "T-1",
      "T-4",
      "T-3",
    ]);
    click("Show all 4 tickets");
    expect(screen.getByText("Task 2")).toBeTruthy();
    click("Show fewer");
    click("Pin tools");
    fireEvent.click(screen.getByText("Task 1"));
    expect(open).toHaveBeenCalledWith(
      "id-1",
      "rail",
      expect.any(HTMLButtonElement),
      undefined,
    );
    rows = [row(1, "done")];
    act(() => listeners.forEach((fn) => fn()));
    expect(screen.getByText("No open tickets")).toBeTruthy();
    state = "stale";
    act(() => listeners.forEach((fn) => fn()));
    expect(screen.getByText("Tickets unavailable")).toBeTruthy();
    click("Collapse tools");
    expect(listeners.size).toBe(0);
  } finally {
    remove();
  }
});

it("adds tickets once to saved layouts and respects hiding them per session", () => {
  const key = 'lens.nexus.session-tools.["gateway","agent","one","local"]';
  localStorage.setItem(
    key,
    JSON.stringify({ expanded: true, order: ["outputs", "shell"] }),
  );
  const view = render(tools("one"));
  expect(screen.getByText("Current tickets")).toBeTruthy();
  expect(screen.queryByText("Inbox")).toBeNull();
  click("Edit tools");
  click("Hide Current tickets");
  click("Done");
  view.unmount();
  render(tools("one"));
  expect(screen.queryByText("Current tickets")).toBeNull();
});

it("offers no Shell where Lens cannot start one, not in the list and not among the tools to add", () => {
  vi.stubGlobal("lensElectron", { localShells: false });
  try {
    render(tools("no-shell"));
    click("Session tools");
    expect(screen.getByText("Outputs")).toBeTruthy();
    expect(screen.queryByText("Open Shell")).toBeNull();
    click("Edit tools");
    expect(screen.queryByText("Shell")).toBeNull();
  } finally {
    vi.unstubAllGlobals();
  }
});
