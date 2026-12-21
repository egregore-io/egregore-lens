// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import { installLensRuntime } from "@/runtime";
import type { WaitingAgentRequest } from "@/ports/attention";
import { TaskDescription } from "../action-board/ActionBoardTaskOpen";
import type { ProjectOpenDecisions } from "./useProjectOpenDecisions";
import type { PersistedActionItem, ProjectDetail } from "@/ui/extensions/host";
import type { ProjectTaskCommentThread } from "@/ports/comments/CommentsPort";
import { OverviewNeeds, ProjectNeedsTab, useOverviewNeeds } from "./OverviewNeeds";

const save = vi.hoisted(() => vi.fn());
const official = vi.hoisted(() => vi.fn());
const waiting = vi.hoisted(() => ({ rows: [] as WaitingAgentRequest[], publish: () => {} }));
const comments = vi.hoisted(() => ({
  subjectKey: (s: { kind: string; taskId?: string; decisionId?: string }) => s.taskId ?? s.decisionId,
  listThreads: vi.fn<() => Promise<{ threads: unknown[]; olderThreads: number | null }>>(async () => ({ threads: [], olderThreads: null })),
  listRecipients: vi.fn(async () => []),
  listRecipientContext: vi.fn<() => Promise<{ recipients: unknown[]; repliers: unknown[] }>>(async () => ({ recipients: [], repliers: [] })),
  listEntries: vi.fn(),
  appendComment: vi.fn(),
  subscribe: () => () => {},
}));
vi.mock("@/ui/extensions/host", async (original) => {
  const { useSyncExternalStore } = await import("react");
  const subscribe = (notify: () => void) => {
    waiting.publish = notify;
    return () => { waiting.publish = () => {}; };
  };
  const snapshot = () => waiting.rows;
  return {
    ...(await original<object>()),
    listRegisteredProjectIntegrations: official,
    doneColumnOf: () => "finished",
    firstActionColumnOfKind: () => ({ id: "building" }),
    dispatchBoardGesture: (_: unknown, dispatch: () => unknown) => dispatch(),
    useWaitingAgentRequests: () => useSyncExternalStore(subscribe, snapshot),
  };
});
vi.mock("@/ports/comments/runtimeCommentsPort", async (original) => ({
  ...(await original<object>()),
  useRuntimeCommentsPort: () => comments,
}));
const ticket = {
  id: "one",
  ref: "T-1",
  title: "Review package",
  description: "**Now:** Check the release.",
  egregoreProjectId: "p",
  status: "oversight_ready",
  createdAt: 1000,
  updatedAt: 2000,
  assignee: { type: "user", id: "operator" },
  origin: { type: "agent", id: "triage" },
} as PersistedActionItem;
const decision = {
  id: "which",
  ref: "D-2",
  title: "Choose a window",
  projectId: "p",
  context: "When should we run?",
  options: [{ key: "A", label: "Tonight", description: "After hours" }],
  askedBy: { type: "agent", id: "worker", label: "Worker" },
  createdAt: 1000,
  revision: 1,
};
const answer = vi.fn(),
  reopen = vi.fn();
const choices = {
  view: { state: "current", openTotal: 1, decisions: [decision] },
  answer,
  reopen,
} as unknown as ProjectOpenDecisions;
const base = {
  projectId: "p",
  detail: { project: { id: "p", name: "Nexus" } } as ProjectDetail,
  actions: [ticket],
  decisions: choices,
  actionsUnavailable: false,
  discussionThreads: [] as ProjectTaskCommentThread[],
};
function Panel(props: Parameters<typeof useOverviewNeeds>[0]) {
  const needs = useOverviewNeeds(props);
  return (
    <>
      <span data-testid="header-count">
        {needs.count}
        {needs.unknown && "+"}
      </span>
      <OverviewNeeds needs={needs} />
    </>
  );
}
beforeEach(() => {
  comments.listThreads.mockReset().mockResolvedValue({ threads: [], olderThreads: null });
  comments.listRecipients.mockReset().mockResolvedValue([]);
  comments.listRecipientContext.mockReset().mockResolvedValue({ recipients: [], repliers: [] });
  comments.appendComment.mockReset();
  installLensRuntime(createTestRuntime());
  official.mockReturnValue([
    {
      extension: { id: "lens.action-board" },
      integration: {
        id: "action-board",
        contract: "lens.project-action-board",
        version: 1,
        ticketReview: { Description: TaskDescription, save },
      },
    },
  ]);
});
afterEach(() => {
  cleanup();
  waiting.rows = [];
  vi.clearAllMocks();
  vi.useRealTimers();
});

it("caps the Overview at five asks, not counting Undo, and keeps the full tab open", () => {
  vi.useFakeTimers();
  const actions = Array.from({ length: 7 }, (_, i) => ({
    ...ticket, id: String(i), ref: "T-" + i, updatedAt: 2000 + i,
  }));
  const page = render(<Panel {...base} actions={actions} />);
  const packages = () => screen.getAllByRole("button", { name: /Review package/ });
  expect(packages()).toHaveLength(4); // one decision plus four tickets
  expect(screen.getByTestId("header-count").textContent).toBe("8");
  fireEvent.click(screen.getByRole("button", { name: "Show all 8" }));
  expect(packages()).toHaveLength(7);
  fireEvent.click(packages()[6]!);
  fireEvent.click(screen.getByText("Accept"));
  fireEvent.click(screen.getByRole("button", { name: "Show fewer" }));
  expect(packages()).toHaveLength(4);
  fireEvent.click(screen.getByText("Undo"));
  page.rerender(<ProjectNeedsTab {...base} actions={actions} />);
  expect(packages()).toHaveLength(7);
  expect(screen.queryByRole("button", { name: /Show all/ })).toBeNull();
});

it("puts the exact project's amber agent requests above decisions and removes them on settlement", () => {
  const openLane = vi.fn();
  const request: WaitingAgentRequest = {
    key: "permit-local", kind: "command", title: "Run local checks", openedAtMs: 1000, projectId: null,
    runtimeLink: { kind: "nexus.agent", source: "https://gateway.example", targetId: "ray" },
    agent: { name: "Ray", harnessLabel: "Claude" },
    openLane,
    control: {
      id: "permit-local", key: "permit-local", purpose: "tool_permission",
      targetId: "ray", sessionId: "ray-current", audience: "user", instructions: "Run local checks",
      placement: "dock", allowedActions: ["allow"], metadata: {}, resolution: null, respond: vi.fn(async () => {}),
    },
  };
  const other = {
    ...request,
    key: "other",
    title: "Other gateway",
    runtimeLink: { ...request.runtimeLink!, source: "https://other.example" },
  };
  waiting.rows = [request, other];
  const detail = {
    ...base.detail,
    runtime_links: [{
      project_id: "p", id: "link-ray", kind: "nexus.agent", source: "https://gateway.example",
      target_id: "ray", role: "member", created_at: 1, updated_at: 1, metadata: {},
      provider_id: "lens.nexus", integration_id: "nexus",
    }],
  };
  render(<Panel {...base} detail={detail} />);
  const panel = within(screen.getByRole("region", { name: "Needs you" }));
  const agents = panel.getByRole("heading", { name: /Agents waiting/ });
  const decisions = panel.getByRole("heading", { name: /Decisions, reviews and tickets/ });
  expect(agents.compareDocumentPosition(decisions) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(panel.getByRole("img", { name: "Wants to run a command" }).classList.contains("lens-waiting-kind")).toBe(true);
  expect(panel.getByTitle("Nexus").classList.contains("lens-waiting-project")).toBe(true);
  expect(panel.queryByText("Other gateway")).toBeNull();
  expect(screen.getByTestId("header-count").textContent).toBe("3");
  fireEvent.click(panel.getByRole("button", { name: "Open in the side panel" }));
  expect(openLane).toHaveBeenCalledExactlyOnceWith("p");
  act(() => {
    waiting.rows = [other];
    waiting.publish();
  });
  expect(panel.queryByRole("heading", { name: /Agents waiting/ })).toBeNull();
  expect(panel.getByRole("heading", { name: /Decisions, reviews and tickets/ })).toBeTruthy();
  expect(screen.getByTestId("header-count").textContent).toBe("2");
  act(() => {
    waiting.rows = Array.from({ length: 6 }, (_, i) => ({
      ...request, key: "r" + i, openedAtMs: 6 - i, title: "Request " + i,
    }));
    waiting.publish();
  });
  expect(panel.getAllByText(/^Request /)).toHaveLength(5);
  expect(panel.queryByText("Request 0")).toBeNull();
  expect(panel.queryByText("Choose a window")).toBeNull();
  fireEvent.click(panel.getByRole("button", { name: "Show all 8" }));
  expect(panel.getAllByText(/^Request /)).toHaveLength(6);
  expect(panel.getByRole("button", { name: /Choose a window/ })).toBeTruthy();
});

it("drops retired project provenance when clicking a retained Open in the side panel after unlink", () => {
  const openLane = vi.fn();
  const request: WaitingAgentRequest = {
    key: "permit-unlink", kind: "command", title: "Run local checks", openedAtMs: 1000, projectId: null,
    runtimeLink: { kind: "nexus.agent", source: "https://gateway.example", targetId: "ray" },
    agent: { name: "Ray", harnessLabel: "Claude" },
    openLane,
    control: {
      id: "permit-unlink", key: "permit-unlink", purpose: "tool_permission",
      targetId: "ray", sessionId: "ray-current", audience: "user", instructions: "Run local checks",
      placement: "dock", allowedActions: ["allow"], metadata: {}, resolution: null, respond: vi.fn(async () => {}),
    },
  };
  waiting.rows = [request];
  const detail = {
    ...base.detail,
    runtime_links: [{
      project_id: "p", id: "link-ray", kind: "nexus.agent", source: "https://gateway.example",
      target_id: "ray", role: "member", created_at: 1, updated_at: 1, metadata: {},
      provider_id: "lens.nexus", integration_id: "nexus",
    }],
  };
  const view = render(<Panel {...base} detail={detail} />);
  const btn = screen.getByRole("button", { name: "Open in the side panel" });
  const propsKey = Object.keys(btn).find((k) => k.startsWith("__reactProps$"))!;
  const retainedOnClick = (btn as unknown as Record<string, { onClick: () => void }>)[propsKey]!.onClick;
  view.rerender(<Panel {...base} detail={{ ...base.detail, runtime_links: [] }} />);
  retainedOnClick();
  expect(openLane).toHaveBeenCalledExactlyOnceWith();
});

it("lists only the project's genuine asks with a single inline expansion, renders the description, and returns focus on Escape", async () => {
  render(
    <Panel
      {...base}
      actions={[ticket, { ...ticket, id: "else", title: "Other project", egregoreProjectId: "else" }]}
    />,
  );
  const list = within(screen.getByRole("region", { name: "Needs you" }));
  expect(screen.getByTestId("header-count").textContent).toBe("2");
  expect(list.queryByText("Other project")).toBeNull();
  const row = list.getByRole("button", { name: /T-1 Review package/ });
  fireEvent.click(row);
  expect((await list.findByText("Now:")).tagName).toBe("STRONG");
  fireEvent.click(list.getByRole("button", { name: /D-2 Choose a window/ }));
  expect(list.queryByText("Accept")).toBeNull();
  expect(list.getByText("After hours")).toBeTruthy();
  fireEvent.keyDown(list.getByText("Tonight"), { key: "Escape" });
  expect(document.activeElement).toBe(list.getByRole("button", { name: /D-2 Choose a window/ }));
});

it("updates the queue and header together; Undo cancels the ticket action and a subsequent approval commits once after leaving", async () => {
  vi.useFakeTimers();
  const { unmount } = render(<Panel {...base} />);
  const open = () => fireEvent.click(screen.getByRole("button", { name: /T-1 Review package/ }));
  open();
  fireEvent.click(screen.getByText("Accept"));
  expect(screen.getByTestId("header-count").textContent).toBe("1");
  fireEvent.click(screen.getByText("Undo"));
  expect(screen.getByTestId("header-count").textContent).toBe("2");
  await act(() => vi.advanceTimersByTimeAsync(5001));
  expect(save).not.toHaveBeenCalled();
  expect(screen.queryByText("Accept")).toBeNull();
  open();
  fireEvent.click(screen.getByText("Accept"));
  unmount();
  await vi.advanceTimersByTimeAsync(5001);
  expect(save).toHaveBeenCalledExactlyOnceWith(
    "one",
    { status: "finished" },
    { expectedProjectId: "p", expectedUpdatedAt: 2000 },
    expect.any(Number),
  );
});

it("answers and undoes a stored decision at its confirmed revision even when the store removes its open row", async () => {
  answer.mockResolvedValue({ ok: true, revision: 2 });
  reopen.mockResolvedValue({ ok: true });
  const { rerender } = render(<Panel {...base} />);
  fireEvent.click(screen.getByRole("button", { name: /D-2 Choose a window/ }));
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: /Tonight/ }));
  });
  expect(answer).toHaveBeenCalledWith(decision, { kind: "option", key: "A" });
  rerender(
    <Panel
      {...base}
      decisions={{ ...choices, view: { state: "current", decisions: [], openTotal: 0, readAt: 2000 } }}
    />,
  );
  expect(screen.getByTestId("header-count").textContent).toBe("1");
  await act(async () => {
    fireEvent.click(screen.getByText("Undo"));
  });
  expect(reopen).toHaveBeenCalledWith({ id: "which", ref: "D-2", revision: 2 });
});

it("shows install scheduling only for an actual install request", async () => {
  vi.useFakeTimers();
  render(
    <Panel {...base} actions={[{ ...ticket, status: "todo", description: "**Now:** Install this package" }]} />,
  );
  fireEvent.click(screen.getByRole("button", { name: /T-1 Review package/ }));
  expect(screen.getByText("Go")).toBeTruthy();
  fireEvent.click(screen.getByText("Later"));
  fireEvent.change(screen.getByLabelText("Next install window"), { target: { value: "2099-03-02T17:20" } });
  fireEvent.click(screen.getByText("Save window"));
  await act(() => vi.advanceTimersByTimeAsync(5001));
  expect(save).toHaveBeenCalledWith(
    "one",
    expect.objectContaining({ scheduledStart: "2099-03-02T17:20" }),
    expect.objectContaining({ expectedUpdatedAt: 2000 }),
    expect.any(Number),
  );
});

it("renders a real thread via CommentThreads and saves its reply", async () => {
  const task = { ...ticket, assignee: { type: "user", id: "triage" } } as PersistedActionItem;
  const thread = {
    taskId: "one",
    threadId: "thread",
    state: "open",
    latest: {
      id: "entry",
      createdAt: 2000,
      author: { kind: "agent", label: "Worker" },
      preview: "Window?",
      addressedToPerson: true,
    },
  } as ProjectTaskCommentThread;
  comments.listThreads.mockResolvedValue({
    threads: [{
      thread: { id: "thread", alias: "TH-1", state: "open", title: null, subjectAlias: "T-1", entryCount: 1, createdAt: 2000, closedAt: null },
      entries: [{ id: "entry", alias: "TH-1#1", number: 1, threadId: "thread", author: { kind: "agent", label: "Worker" }, provenance: "relay", body: "Which window?", createdAt: 2000, delivery: [] }],
      olderEntries: null,
    }],
    olderThreads: null,
  });
  comments.appendComment.mockResolvedValue({
    id: "entry-2", alias: "TH-1#2", number: 2, threadId: "thread", author: { kind: "user", label: "User" }, provenance: "local", body: "Tonight", createdAt: 3000, delivery: [],
  });
  render(<Panel {...base} actions={[task]} discussionThreads={[thread]} />);
  fireEvent.click(screen.getByRole("button", { name: /T-1 Review package/ }));
  expect(await screen.findByText("Which window?")).toBeTruthy();
  fireEvent.change(screen.getByRole("textbox", { name: "Comment on TH-1" }), { target: { value: "Tonight" } });
  fireEvent.click(screen.getByRole("button", { name: "Save comment" }));
  await waitFor(() => expect(comments.appendComment).toHaveBeenCalledWith("thread", "Tonight"));
});

it("keeps an unread or stale source distinct from a clear project", () => {
  const { rerender } = render(
    <Panel {...base} actions={[]} decisions={{ ...choices, view: { state: "loading" } }} />,
  );
  expect(screen.getByTestId("header-count").textContent).toBe("0+");
  expect(screen.queryByText(/Nothing needs you/)).toBeNull();
  rerender(
    <Panel
      {...base}
      actions={[]}
      decisions={{ ...choices, view: { state: "stale", decisions: [], openTotal: 0, readAt: 1 } }}
    />,
  );
  expect(screen.getByTestId("header-count").textContent).toBe("0+");
  rerender(
    <Panel
      {...base}
      actions={[]}
      decisions={{ ...choices, view: { state: "current", decisions: [], openTotal: 0, readAt: 1 } }}
    />,
  );
  expect(screen.getByText("Nothing needs you in Nexus")).toBeTruthy();
});

it.each(["Go", "Later"])("%s persists the install disposition and keeps the header aligned with the read-back request", async action => {
  vi.useFakeTimers();
  const start = "2099-06-30T20:00";
  const later = "2099-07-02T09:00";
  const install = { ...ticket, status: "todo", description: "**Now:** Install the package.", scheduledStart: start,
    scheduledEnd: "2099-06-30T20:30", metadata: {keep: true} };
  vi.setSystemTime(new Date(later).getTime() - 60_000);
  const view = render(<Panel {...base} actions={[install]} />);
  fireEvent.click(screen.getByRole("button", {name: "T-1 Review package"}));
  fireEvent.click(screen.getByRole("button", {name: action}));
  if (action === "Later") {
    fireEvent.change(screen.getByLabelText("Next install window"), {target: {value: later}});
    fireEvent.click(screen.getByRole("button", {name: "Save window"}));
  }
  await act(() => vi.advanceTimersByTimeAsync(5001));
  const [, patch, options] = save.mock.calls[0];
  const saved = {...install, ...patch};
  expect(saved.status).toBe("todo");
  expect(saved.metadata.keep).toBe(true);
  expect(saved.scheduledEnd).toBe(action === "Later" ? "2099-07-02T09:30" : install.scheduledEnd);
  expect(options).toMatchObject({expectedUpdatedAt: ticket.updatedAt, expectedProjectId: "p", updateNote: expect.any(String)});
  view.rerender(<Panel {...base} actions={[saved]} />);
  expect(screen.queryByRole("button", {name: "T-1 Review package"})).toBeNull();
  expect(screen.getByTestId("header-count").textContent).toBe("1");
  await act(() => vi.advanceTimersByTimeAsync(55_000));
  expect(screen.getByTestId("header-count").textContent).toBe(action === "Later" ? "2" : "1");
});

it("uses the shared Needs you frame, count, answer controls and empty state", () => {
  const page = render(<Panel {...base} />);
  const panel = screen.getByRole("region", {name: "Needs you"});
  expect(panel.classList.contains("lens-panel-surface")).toBe(true);
  const ticketRow = within(panel).getByRole("button", {name: "T-1 Review package"});
  expect(ticketRow.classList.contains("lens-styled-row")).toBe(true);
  expect(ticketRow.closest(".lens-ticket-presenter")?.getAttribute("data-variant")).toBe("row");
  expect(ticketRow.closest(".lens-ticket-presenter")?.getAttribute("role")).toBeNull();
  expect(panel.querySelector(".lens-section-header-count .lens-chip")?.textContent).toBe("2");
  fireEvent.click(within(panel).getByRole("button", {name: "D-2 Choose a window"}));
  expect(within(panel).getByRole("button", {name: /Tonight/}).classList.contains("lens-button")).toBe(true);
  expect(within(panel).getByText("A").classList.contains("lens-keyboard-hint")).toBe(true);
  expect(within(panel).getByRole("textbox", {name: "Answer"}).classList.contains("lens-input")).toBe(true);
  page.rerender(<Panel {...base} actions={[]} decisions={{ ...choices, view: {state: "current", decisions: [], openTotal: 0, readAt: 1} }}/>);
  expect(screen.getByText("Nothing needs you in Nexus").closest(".lens-empty-state")).toBeTruthy();
});

it("opens inline discussion on either kind without answering or accepting", async () => {
  render(<Panel {...base} actions={[ticket]} />);
  fireEvent.click(screen.getByRole("button", { name: /D-2 Choose a window/ }));
  fireEvent.click(screen.getByRole("button", { name: "Discussion" }));
  expect(await screen.findByRole("textbox", { name: "Reply or ask on D-2" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: /T-1 Review package/ }));
  expect(await screen.findByRole("textbox", { name: "Start a comment thread" })).toBeTruthy();
  expect(save).not.toHaveBeenCalled();
});

it("keeps a ticket row draft across collapse and fences it on runtime replacement", async () => {
  const { rerender } = render(<Panel {...base} actions={[ticket]} />);
  const toggle = screen.getByRole("button", { name: /T-1 Review package/ });
  fireEvent.click(toggle);
  fireEvent.change(await screen.findByRole("textbox", { name: "Start a comment thread" }), {
    target: { value: "Overview draft" },
  });
  fireEvent.click(toggle);
  expect(screen.queryByRole("textbox", { name: "Start a comment thread" })).toBeNull();
  fireEvent.click(toggle);
  expect((await screen.findByRole("textbox", { name: "Start a comment thread" }) as HTMLTextAreaElement).value).toBe("Overview draft");
  installLensRuntime(createTestRuntime());
  rerender(<Panel {...base} actions={[ticket]} />);
  expect((await screen.findByRole("textbox", { name: "Start a comment thread" }) as HTMLTextAreaElement).value).toBe("");
});
