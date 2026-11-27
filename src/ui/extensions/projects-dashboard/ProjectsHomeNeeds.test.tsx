// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { installLensRuntime } from "@/runtime";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import { projectActionables, type PersistedActionItem, type ProjectMeta } from "@/ui/extensions/host";
import { normalizeActionItem } from "../action-board/actionBoardModel";
import { needsYouReason } from "../action-board/actionBoardListModel";
import { TaskDescription } from "../action-board/ActionBoardTaskOpen";
import type { ProjectOpenDecisions } from "./useProjectOpenDecisions";
import {
  buildProjectsHomeNeeds,
  ProjectsHomeNeedDetail,
  ProjectsHomeNeeds,
  ProjectsHomeNeedsProvider,
} from "./ProjectsHomeNeeds";

const columns = vi.hoisted(() => ({ done: "finished" as string | null, active: "building" as string | null }));
beforeEach(() => { columns.done = "finished"; columns.active = "building"; });
const update = vi.hoisted(() => vi.fn());
const integrations = vi.hoisted(() => vi.fn());
beforeEach(() =>
  integrations.mockReturnValue([
    {
      extension: { id: "lens.action-board" },
      integration: {
        id: "action-board",
        contract: "lens.project-action-board",
        version: 1,
        ticketReview: { Description: TaskDescription, save: update },
      },
    },
  ]),
);
const comments = vi.hoisted(() => ({ subjectKey: (s: { kind: string; taskId?: string; decisionId?: string }) => s.taskId ?? s.decisionId, listThreads: vi.fn(async () => ({threads: [], olderThreads: null})), listRecipients: vi.fn(async () => []), listEntries: vi.fn(), appendComment: vi.fn(), subscribe: () => () => {} }));
vi.mock("@/ports/comments/runtimeCommentsPort", async (original) => ({
  ...(await original<object>()),
  useRuntimeCommentsPort: () => comments,
}));
vi.mock("@/ui/extensions/host", async (original) => ({
  ...(await original<object>()),
  listRegisteredProjectIntegrations: integrations,
  doneColumnOf: () => columns.done,
  firstActionColumnOfKind: () => columns.active ? ({ id: columns.active }) : null,
  dispatchBoardGesture: (_intent: unknown, write: () => unknown) => Promise.resolve(write()),
}));
const project = { id: "p", name: "Lens" } as ProjectMeta;
const ticket = {
  id: "t",
  ref: "T-1",
  title: "Layouts",
  description: "Review the columns.",
  status: "in_review",
  assignee: { type: "user", id: "owner" },
  origin: { type: "agent", id: "triage" },
  egregoreProjectId: "p",
  updatedAt: 3000,
  createdAt: 1000,
} as PersistedActionItem;
const decision = {
  id: "d",
  ref: "D-5",
  projectId: "p",
  title: "Choose a layout",
  context: "Pick one",
  options: [{ key: "A", label: "Compact", description: "Fits more columns", recommended: true }],
  createdAt: 2000,
  askedBy: { type: "agent", id: "triage", label: "triage" },
  revision: 2,
} as const;
const answer = vi.fn(),
  reopen = vi.fn();
const decisions = {
  view: { state: "current", openTotal: 1, decisions: [decision] },
  answer,
  reopen,
} as unknown as ProjectOpenDecisions;

function needs(tickets = [ticket], threads: Parameters<typeof projectActionables>[0]["discussions"] = []) {
  const items = projectActionables({
    projectId: "p",
    now: 9000,
    tickets,
    discussions: threads,
    decisions: [decision],
  });
  return buildProjectsHomeNeeds({ project, items, tickets, decisions });
}
function view(rows = needs(), pane?: string) {
  const onOpenItem = vi.fn();
  const result = render(
    <ProjectsHomeNeedsProvider rows={rows} onOpenItem={onOpenItem}>
      <ProjectsHomeNeeds scope="queue" />
      {pane && (
        <aside>
          <ProjectsHomeNeedDetail itemKey={pane} />
        </aside>
      )}
    </ProjectsHomeNeedsProvider>,
  );
  return { ...result, onOpenItem };
}
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.clearAllMocks();
});

it("shares the actionables rule, opens only one row, shows six and lets a row open in the item rail", () => {
  const tickets = Array.from({ length: 7 }, (_, i) => ({ ...ticket, id: "t" + i, title: "Layout " + i }));
  const { onOpenItem } = view(
    needs([...tickets, { ...ticket, title: "Elsewhere", assignee: { type: "user", id: "agent" } }]),
  );
  expect(screen.queryByText("Elsewhere")).toBeNull();
  expect(screen.queryByText("Layout 6")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /show 2 more/i }));
  fireEvent.click(screen.getByRole("button", { name: /Lens, Layout 6/i }));
  expect(screen.getByText("Review the columns.")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: /Lens, Choose a layout/i }));
  expect(screen.queryByText("Review the columns.")).toBeNull();
  expect(screen.getByText("Fits more columns")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: /Open Choose a layout in the side panel/i }));
  expect(onOpenItem).toHaveBeenCalledWith(needs()[0].key);
});

it("records a decision choice and undoes it at the revision the writer returned, even after its row disappears", async () => {
  answer.mockResolvedValue({ ok: true, revision: 3 });
  reopen.mockResolvedValue({ ok: true });
  const rows = needs();
  const { rerender } = view(rows);
  fireEvent.click(screen.getByRole("button", { name: /Lens, Choose a layout/ }));
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: /Compact/ }));
  });
  expect(answer).toHaveBeenCalledWith(decision, { kind: "option", key: "A" });
  rerender(
    <ProjectsHomeNeedsProvider rows={rows.filter((row) => row.title !== decision.title)} onOpenItem={vi.fn()}>
      <ProjectsHomeNeeds scope="queue" />
    </ProjectsHomeNeedsProvider>,
  );
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
  });
  expect(reopen).toHaveBeenCalledWith({ id: "d", ref: "D-5", revision: 3 });
});

it("cancels a ticket acceptance before it closes discussions, commits it once after leaving, and fences the displayed ticket", async () => {
  vi.useFakeTimers();
  const rows = needs();
  const { unmount } = view(rows, rows.find((row) => row.title === ticket.title)!.key);
  fireEvent.click(within(screen.getByRole("complementary")).getByText("Accept"));
  fireEvent.click(within(screen.getByRole("complementary")).getByText("Undo"));
  await act(() => vi.advanceTimersByTimeAsync(5001));
  expect(update).not.toHaveBeenCalled();
  fireEvent.click(within(screen.getByRole("complementary")).getByText("Accept"));
  unmount();
  await vi.advanceTimersByTimeAsync(5001);
  expect(update).toHaveBeenCalledExactlyOnceWith(
    "t",
    { status: "finished" },
    expect.objectContaining({ expectedProjectId: "p", expectedUpdatedAt: 3000 }),
    expect.any(Number),
  );
});

it("sends the ticket and its reason back in a single write", async () => {
  vi.useFakeTimers();
  view();
  fireEvent.click(screen.getByRole("button", { name: "Lens, Layouts" }));
  fireEvent.click(screen.getByText("Send back"));
  fireEvent.change(screen.getByRole("textbox", { name: /reason/i }), { target: { value: "Fix spacing" } });
  fireEvent.click(screen.getByRole("button", { name: /submit reason/i }));
  await act(() => vi.advanceTimersByTimeAsync(5001));
  expect(update).toHaveBeenCalledWith(
    "t",
    { status: "building", assignee: { type: "user", id: "triage" } },
    { expectedProjectId: "p", expectedUpdatedAt: 3000, updateNote: "Fix spacing" },
    expect.any(Number),
  );
});

it("shows the real discussion and appends its reply once the undo window expires", async () => {
  const thread = {
    taskId: "t",
    threadId: "th",
    state: "open",
    latest: {
      id: "e",
      preview: "How many?",
      author: { kind: "agent", label: "Triage" },
      createdAt: 3000,
      addressedToPerson: true,
    },
  };
  comments.listEntries.mockResolvedValue({
    entries: [{ id: "e", author: { kind: "agent", label: "Triage" }, body: "How many columns?", createdAt: 3000 }],
  });
  view(needs([{ ...ticket, assignee: { type: "user", id: "triage" } }], [thread]));
  fireEvent.click(screen.getByRole("button", { name: "Lens, Layouts" }));
  expect(await screen.findByText("How many columns?")).toBeTruthy();
  vi.useFakeTimers();
  fireEvent.change(screen.getByRole("textbox", { name: /reply/i }), { target: { value: "Three" } });
  fireEvent.click(screen.getByRole("button", { name: /submit reply/i }));
  expect(comments.appendComment).not.toHaveBeenCalled();
  await act(() => vi.advanceTimersByTimeAsync(5001));
  expect(comments.appendComment).toHaveBeenCalledWith("th", "Three");
});

it("renders a real archive candidate and undoes its store operation", async () => {
  const undo = vi.fn(),
    keep = vi.fn().mockResolvedValue(undo);
  const rows = buildProjectsHomeNeeds({
    project,
    items: [],
    tickets: [],
    decisions,
    archive: { project, quietDays: 6, lastActivityAt: 10000, keep, archive: vi.fn() },
  });
  view(rows);
  fireEvent.click(screen.getByRole("button", { name: "Lens, Archive Lens?" }));
  expect(screen.getByText(/Last activity 6 days ago/)).toBeTruthy();
  await act(async () => {
    fireEvent.click(screen.getByText("Keep"));
  });
  await act(async () => {
    fireEvent.click(screen.getByText("Undo"));
  });
  expect(keep).toHaveBeenCalledTimes(1);
  expect(undo).toHaveBeenCalledTimes(1);
});

it("identifies install work from the canonical action and stores a chosen later window", async () => {
  vi.useFakeTimers();
  view(needs([{ ...ticket, status: "todo", description: "**Now:** Install the approved update." }]));
  fireEvent.click(screen.getByRole("button", { name: "Lens, Layouts" }));
  fireEvent.click(screen.getByText("Later"));
  fireEvent.change(screen.getByLabelText("Next install window"), { target: { value: "2099-01-02T18:00" } });
  fireEvent.click(screen.getByRole("button", { name: /save window/i }));
  await act(() => vi.advanceTimersByTimeAsync(5001));
  expect(update).toHaveBeenCalledWith(
    "t",
    expect.objectContaining({ scheduledStart: expect.stringContaining("2099-01-02") }),
    expect.anything(),
    expect.any(Number),
  );
});

it("identifies the project, author and reference in the right panel and folds the inline item on Escape", () => {
  const rows = needs();
  view(rows, rows.find((row) => row.ref === "D-5")!.key);
  const panel = within(screen.getByRole("complementary"));
  expect(panel.getByRole("heading", { name: "Choose a layout" })).toBeTruthy();
  expect(panel.getByText("D-5")).toBeTruthy();
  expect(panel.getByText("Lens")).toBeTruthy();
  expect(panel.getByText("triage")).toBeTruthy();
  const toggle = screen.getByRole("button", { name: "Lens, Layouts" });
  fireEvent.click(toggle);
  fireEvent.keyDown(screen.getByText("Accept"), { key: "Escape" });
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(document.activeElement).toBe(toggle);
});

it("a row displayed before a runtime change cannot dispatch into the replacement", async () => {
  vi.useFakeTimers();
  view();
  fireEvent.click(screen.getByRole("button", { name: "Lens, Layouts" }));
  installLensRuntime(createTestRuntime());
  fireEvent.click(screen.getByRole("button", { name: "Accept" }));
  await act(() => vi.advanceTimersByTimeAsync(5001));
  expect(update).not.toHaveBeenCalled();
});

it("uses the board's markdown and suppresses ticket actions without an official review writer", async () => {
  const rows = needs([{ ...ticket, description: "**Now:** Review layouts" }]);
  view(rows, rows.find((row) => row.ref === "T-1")!.key);
  const panel = within(screen.getByRole("complementary"));
  expect((await panel.findByText("Now:")).tagName).toBe("STRONG");
  cleanup();
  integrations.mockReturnValue([]);
  view();
  fireEvent.click(screen.getByRole("button", { name: "Lens, Layouts" }));
  expect(screen.queryByRole("button", { name: "Accept" })).toBeNull();
});

it.each(["Go", "Later"])("%s records an install-window decision while preserving the work and independent questions", async action => {
  vi.useFakeTimers();
  const initialWindow = "2099-01-02T18:00";
  const laterWindow = "2099-01-04T20:00";
  const install = { ...ticket, status: "todo", scheduledStart: initialWindow, scheduledEnd: "2099-01-02T18:45",
    metadata: { keep: true }, description: "**Now:** Install the approved update." };
  view(needs([install]));
  fireEvent.click(screen.getByRole("button", { name: "Lens, Layouts" }));
  fireEvent.click(screen.getByRole("button", { name: action }));
  if (action === "Later") {
    fireEvent.change(screen.getByLabelText("Next install window"), { target: { value: laterWindow } });
    fireEvent.click(screen.getByRole("button", { name: "Save window" }));
  }
  await act(() => vi.advanceTimersByTimeAsync(5001));
  expect(update).toHaveBeenCalledOnce();
  const [, patch, options] = update.mock.calls[0];
  const saved = { ...install, ...patch };
  expect(saved.status).toBe("todo");
  expect(saved.metadata.keep).toBe(true);
  expect(saved.scheduledStart).toBe(action === "Later" ? laterWindow : initialWindow);
  expect(saved.scheduledEnd).toBe(action === "Later" ? "2099-01-04T20:45" : install.scheduledEnd);
  expect(options).toMatchObject({ expectedProjectId: "p", expectedUpdatedAt: ticket.updatedAt, updateNote: expect.any(String) });
  const deadline = new Date(laterWindow).getTime();
  const read = (now: number, current = saved) => projectActionables({ now, projectId: "p", tickets: [current], discussions: [], decisions: [] });
  const cached = normalizeActionItem(saved)!;
  expect(needsYouReason(cached, null, deadline - 1)).toBeNull();
  expect(needsYouReason(cached, null, deadline)).toBe(action === "Later" ? "owner" : null);
  expect(read(deadline - 1)).toEqual([]);
  expect(read(deadline)).toHaveLength(action === "Later" ? 1 : 0);
  expect(read(deadline - 1, { ...saved, scheduledStart: "2100-01-01T00:00" })).toHaveLength(1);
  const discussion = { taskId: ticket.id, threadId: "th", state: "open",
    latest: { id: "e", preview: "Back up first?", author: { kind: "agent" }, createdAt: 3000, addressedToPerson: true } };
  expect(projectActionables({ now: deadline - 1, projectId: "p", tickets: [saved], discussions: [discussion], decisions: [] }))
    .toMatchObject([{ kind: "discussion", action: "answer" }]);
});

it("uses shared section, count, decision controls and empty state in the queue", () => {
  const { unmount } = view();
  const queue = screen.getByRole("region", { name: /Needs you/i });
  expect(queue.querySelector(".lens-panel-surface")).toBeTruthy();
  const ticketRow = within(queue).getByRole("button", {name: "Lens, Layouts"});
  expect(ticketRow.classList.contains("lens-styled-row")).toBe(true);
  expect(ticketRow.closest(".lens-ticket-presenter")?.getAttribute("data-variant")).toBe("row");
  expect(ticketRow.closest(".lens-ticket-presenter")?.getAttribute("role")).toBeNull();
  expect(queue.querySelector(".lens-section-header-count .lens-chip")?.textContent).toBe("2");
  fireEvent.click(within(queue).getByRole("button", {name: "Lens, Choose a layout"}));
  expect(within(queue).getByRole("button", {name: /Compact/}).classList.contains("lens-button")).toBe(true);
  expect(within(queue).getByText("A").classList.contains("lens-keyboard-hint")).toBe(true);
  expect(within(queue).getByRole("textbox", {name: "Answer"}).classList.contains("lens-input")).toBe(true);
  unmount();
  view([]);
  expect(screen.getByText("Nothing needs you").closest(".lens-empty-state")).toBeTruthy();
});

it.each(["accept", "return"] as const)("refuses a retired %s destination when the Undo window ends", async kind => {
  vi.useFakeTimers();
  view(needs());
  fireEvent.click(screen.getByRole("button", { name: "Lens, Layouts" }));
  if (kind === "accept") fireEvent.click(screen.getByText("Accept"));
  else {
    fireEvent.click(screen.getByText("Send back"));
    fireEvent.change(screen.getByRole("textbox", { name: /reason/i }), { target: { value: "Fix spacing" } });
    fireEvent.click(screen.getByRole("button", { name: /submit reason/i }));
  }
  columns[kind === "accept" ? "done" : "active"] = null;
  await act(() => vi.advanceTimersByTimeAsync(5001));
  expect(update).not.toHaveBeenCalled();
});

it("offers Discuss for tickets and decisions without acting on either", async () => {
  view();
  fireEvent.click(screen.getByRole("button", { name: /Lens, Choose a layout/ }));
  fireEvent.click(screen.getByRole("button", { name: "Discussion" }));
  expect(await screen.findByRole("textbox", { name: "Reply or ask on D-5" })).toBeTruthy();
  expect(comments.listThreads).toHaveBeenLastCalledWith(expect.objectContaining({ kind: "decision", decisionId: "d", projectId: "p" }), expect.anything());
  fireEvent.click(screen.getByRole("button", { name: /Lens, Layouts/ }));
  fireEvent.click(screen.getByRole("button", { name: "Discussion" }));
  expect(await screen.findByRole("textbox", { name: "Reply or ask on T-1" })).toBeTruthy();
  expect(comments.listThreads).toHaveBeenLastCalledWith(expect.objectContaining({ kind: "task", taskId: "t" }), expect.anything());
  expect(answer).not.toHaveBeenCalled(); expect(update).not.toHaveBeenCalled();
});
