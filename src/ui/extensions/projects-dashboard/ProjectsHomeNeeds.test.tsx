// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { installLensRuntime } from "@/runtime";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import {
  projectActionables,
  registerBundledExtension,
  unregisterExtension,
  type PersistedActionItem,
  type ProjectMeta,
} from "@/ui/extensions/host";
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

/**
 *: no sticky membership. The Send names who this one comment goes to and never
 * claims anyone "will receive later comments on this thread" (the retired join hover).
 */
function plainSend<T extends HTMLElement>(send: T, names: string): T {
  // Its accessible name (an icon-only Send has no text of its own).
  expect(send.getAttribute("aria-label") || send.textContent || "").toContain(names);
  expect(send.getAttribute("title") ?? "").not.toMatch(/later comments/);
  return send;
}

/** The test Nexus's Fleet: ray and manager are live agents (sends go to live agents only). */
const LIVE_FLEET = {
  getSnapshot: () => [
    { linkId: "link-ray", label: "ray", state: "online" as const, agentId: "a_ray" },
    { linkId: "link-triage", label: "triage", state: "online" as const, agentId: "a_triage" },
  ],
  subscribe: () => () => undefined,
  refresh: async () => null,
};

const columns = vi.hoisted(() => ({ done: "finished" as string | null, active: "building" as string | null, ready: false }));
const nav = vi.hoisted(() => ({
  openTicketAnywhere: vi.fn<(...args: unknown[]) => "rail" | "popup" | "fallback">(() => "fallback"),
  openReferenceOverlay: vi.fn<(...args: unknown[]) => boolean>(() => true),
  openTaskTab: vi.fn() as ReturnType<typeof vi.fn> | null,
  openTaskTabReplacing: vi.fn() as ReturnType<typeof vi.fn> | null,
}));
beforeEach(() => {
  columns.done = "finished";
  columns.active = "building";
  columns.ready = false;
  nav.openTicketAnywhere.mockReset().mockReturnValue("fallback");
  nav.openReferenceOverlay.mockReset().mockReturnValue(true);
  nav.openTaskTab = vi.fn();
  nav.openTaskTabReplacing = vi.fn();
});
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
const comments = vi.hoisted(() => ({
  subjectKey: (s: { kind: string; taskId?: string; decisionId?: string }) => s.taskId ?? s.decisionId,
  listThreads: vi.fn<() => Promise<{ threads: unknown[]; olderThreads: number | null }>>(async () => ({ threads: [], olderThreads: null })),
  listRecipients: vi.fn(async () => []),
  listRecipientContext: vi.fn<() => Promise<{ recipients: unknown[]; repliers: unknown[] }>>(async () => ({ recipients: [], repliers: [] })),
  listEntries: vi.fn(),
  openThread: vi.fn(),
  appendComment: vi.fn(),
  addRecipient: vi.fn(),
  addressEntry: vi.fn(),
  recordReceipt: vi.fn(),
  subscribe: () => () => {},
}));
beforeEach(() => {
  comments.listThreads.mockReset().mockResolvedValue({ threads: [], olderThreads: null });
  comments.listRecipients.mockReset().mockResolvedValue([]);
  comments.listRecipientContext.mockReset().mockResolvedValue({ recipients: [], repliers: [] });
  comments.listEntries.mockReset();
  comments.openThread.mockReset();
  comments.appendComment.mockReset();
  comments.addRecipient.mockReset();
  comments.addressEntry.mockReset();
  comments.recordReceipt.mockReset();
});
vi.mock("@/ports/comments/runtimeCommentsPort", async (original) => ({
  ...(await original<object>()),
  useRuntimeCommentsPort: () => comments,
}));
vi.mock("@/ui/extensions/host", async (original) => ({
  ...(await original<object>()),
  listRegisteredProjectIntegrations: integrations,
  doneColumnOf: () => columns.done,
  actionColumnsFor: (scope: string) => ({
    columns: columns.ready && scope === "p" ? [{ id: "ready", kind: "review" }] : [],
  }),
  firstActionColumnOfKind: () => columns.active ? ({ id: columns.active }) : null,
  dispatchBoardGesture: (_intent: unknown, write: () => unknown) => Promise.resolve(write()),
  openTicketAnywhere: (...args: unknown[]) => nav.openTicketAnywhere(...args),
  openReferenceOverlay: (...args: unknown[]) => nav.openReferenceOverlay(...args),
  useOpenTaskTabOptional: () => nav.openTaskTab,
  useOpenTaskTabReplacing: () => nav.openTaskTabReplacing,
}));
const project = { id: "p", name: "Lens" } as ProjectMeta;
const ticket = {
  id: "t",
  ref: "T-1",
  title: "Layouts",
  description: "Review the columns.",
  status: "oversight_ready",
  assignee: { type: "user", id: "operator" },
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
    needs([...tickets, { ...ticket, status: "in_review", title: "Elsewhere", assignee: { type: "user", id: "agent" } }]),
  );
  expect(screen.queryByText("Elsewhere")).toBeNull();
  expect(screen.queryByText("Layout 6")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /show 2 more/i }));
  fireEvent.click(screen.getByRole("button", { name: /Lens, Layout 6/i }));
  expect(screen.getByText("Review the columns.")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: /Lens, Choose a layout/i }));
  expect(screen.queryByText("Review the columns.")).toBeNull();
  expect(screen.getByText("Fits more columns")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Open Choose a layout at the side" }));
  expect(onOpenItem).toHaveBeenCalledWith(needs()[0].key);
});

it("expands the home summary in place and keeps the filtered actions reachable", () => {
  render(<ProjectsHomeNeedsProvider rows={needs()} onOpenItem={vi.fn()}>
    <ProjectsHomeNeeds scope="queue" summary />
  </ProjectsHomeNeedsProvider>);
  const row = () => screen.queryByRole("button", { name: "Lens, Layouts" });
  expect(row()).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "See all" }));
  expect(row()).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Show less" }));
  expect(row()).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Needs oversight · 1" }));
  expect(row()).toBeTruthy();
});

it("filters tickets needing oversight and offers Accept only for those tickets on governed boards", () => {
  columns.ready = true;
  view(needs([
    { ...ticket, status: "in_review" },
    { ...ticket, id: "working", title: "Building", status: "in_progress" },
    { ...ticket, id: "ready", title: "Shipped", status: "oversight_ready", assignee: { type: "profile", id: "builder" },
      metadata: { what_changed: "Updated the layout.", how_to_test: "Resize the pane." } },
  ]));
  fireEvent.click(screen.getByRole("button", { name: "Lens, Layouts" }));
  expect(screen.queryByText("Accept")).toBeNull();
  expect(screen.getByText("Open")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Lens, Building" }));
  expect(screen.queryByText("Done")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Needs oversight · 1" }));
  expect(screen.queryByText("Building")).toBeNull();
  expect(screen.queryByText("Layouts")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Lens, Shipped" }));
  expect(screen.getByText("What changed").parentElement?.textContent).toContain("Updated the layout.");
  expect(screen.getByText("How to test").parentElement?.textContent).toContain("Resize the pane.");
  expect(screen.getByText("Accept")).toBeTruthy();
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

it("writes a ticket acceptance immediately with deferred discussion close and Undo restores the saved revision", async () => {
  vi.useFakeTimers();
  update
    .mockResolvedValueOnce({ ...ticket, status: "finished", updatedAt: 4000 })
    .mockResolvedValueOnce({ ...ticket, status: "oversight_ready", updatedAt: 5000 })
    .mockResolvedValueOnce({ ...ticket, status: "finished", updatedAt: 6000 });
  const rows = needs();
  const { unmount } = view(rows, rows.find((row) => row.title === ticket.title)!.key);
  await act(async () => {
    fireEvent.click(within(screen.getByRole("complementary")).getByText("Accept"));
  });
  expect(update).toHaveBeenNthCalledWith(
    1,
    "t",
    { status: "finished" },
    expect.objectContaining({ expectedProjectId: "p", expectedUpdatedAt: 3000, deferDiscussionCloseMs: 5_000 }),
    expect.any(Number),
  );
  await act(async () => {
    fireEvent.click(within(screen.getByRole("complementary")).getByText("Undo"));
  });
  expect(update).toHaveBeenNthCalledWith(
    2,
    "t",
    { status: "oversight_ready" },
    { expectedProjectId: "p", expectedUpdatedAt: 4000, requirePendingDiscussionClose: true },
    expect.any(Number),
  );
  await act(async () => {
    fireEvent.click(within(screen.getByRole("complementary")).getByText("Accept"));
  });
  unmount();
  await act(() => vi.advanceTimersByTimeAsync(5001));
  expect(update).toHaveBeenCalledTimes(3);
  expect(update).toHaveBeenNthCalledWith(
    3,
    "t",
    { status: "finished" },
    expect.objectContaining({ expectedProjectId: "p", expectedUpdatedAt: 3000, deferDiscussionCloseMs: 5_000 }),
    expect.any(Number),
  );
});

it("offers Open ticket when Undo fails because the ticket changed", async () => {
  vi.useFakeTimers();
  update
    .mockResolvedValueOnce({ ...ticket, status: "finished", updatedAt: 4000 })
    .mockRejectedValueOnce(new Error("This ticket changed. Review its latest version and try again."));
  const rows = needs();
  const key = rows.find((row) => row.title === ticket.title)!.key;
  const { onOpenItem } = view(rows, key);
  await act(async () => {
    fireEvent.click(within(screen.getByRole("complementary")).getByText("Accept"));
  });
  await act(async () => {
    fireEvent.click(within(screen.getByRole("complementary")).getByText("Undo"));
  });
  const openTicket = screen.getByRole("button", { name: "Open ticket" });
  fireEvent.click(openTicket);
  expect(onOpenItem).toHaveBeenCalledWith(key);
  fireEvent.click(within(screen.getByRole("complementary")).getByRole("button", { name: "Close" }));
  await act(() => vi.advanceTimersByTimeAsync(5001));
});

it("sends the ticket and its reason back in a single write", async () => {
  vi.useFakeTimers();
  update.mockResolvedValueOnce({ ...ticket, status: "building", updatedAt: 4000 });
  view();
  fireEvent.click(screen.getByRole("button", { name: "Lens, Layouts" }));
  fireEvent.click(screen.getByText("Send back"));
  fireEvent.change(screen.getByRole("textbox", { name: /reason/i }), { target: { value: "Fix spacing" } });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: /submit reason/i }));
  });
  await act(() => vi.advanceTimersByTimeAsync(5001));
  expect(update).toHaveBeenCalledWith(
    "t",
    { status: "building", assignee: { type: "user", id: "triage" } },
    { expectedProjectId: "p", expectedUpdatedAt: 3000, updateNote: "Fix spacing" },
    expect.any(Number),
  );
});

it("shows the real discussion via CommentThreads with recipients and delivers replies", async () => {
  const send = vi.fn(async () => ({ status: "accepted" as const, messageId: "msg-1" }));
  installLensRuntime(createTestRuntime({
    projects: {
      get: async () => ({
        project: { id: "p" },
        runtime_links: [
          {
            id: "link-ray", project_id: "p", kind: "nexus-agent", source: "http://127.0.0.1:4100",
            target_id: "a_ray", role: "pm", created_at: 1, updated_at: 1, metadata: { label: "ray" },
            provider_id: "test.nexus", integration_id: "nexus",
          },
          {
            id: "link-triage", project_id: "p", kind: "nexus-agent", source: "http://127.0.0.1:4100",
            target_id: "a_triage", role: "member", created_at: 1, updated_at: 1, metadata: { label: "triage" },
            provider_id: "test.nexus", integration_id: "nexus",
          },
        ],
      }),
      getManager: async () => ({
        project_id: "p",
        status: "set",
        link: { link_row_id: "link-ray", kind: "nexus-agent", source: "http://127.0.0.1:4100", target_id: "a_ray" },
      }),
    } as never,
  }));
  registerBundledExtension(
    { id: "test.nexus", name: "Test Nexus", description: "Test Nexus", status: "installed", Icon: () => null },
    (host) => {
      host.projectIntegrations.register({
        id: "nexus",
        title: "Nexus",
        goToLabel: "Open Nexus",
        contract: "lens.project-nexus",
        version: 1,
        Render: () => null,
        open: () => null,
        fleetDeclaration: { kinds: ["nexus-agent"], label: "Nexus agent" },
        // a comment is sent only to a LIVE agent, so the linked agents are present.
        fleet: LIVE_FLEET,
        commentDelivery: { send },
      });
    },
  );
  try {
    const discuss = () => fireEvent.click(screen.getByRole("button", { name: /^(Discuss|Thread, .*): Layouts$/ }));
    const thread = {
      taskId: "t",
      threadId: "th",
      state: "open",
      latest: {
        id: "e",
        preview: "How many?",
        author: { kind: "agent", id: "a_triage", label: "Triage" },
        createdAt: 3000,
        addressedToPerson: true,
      },
    };
    comments.listThreads.mockResolvedValue({
      threads: [{
        thread: { id: "th", alias: "TH-1", state: "open", title: null, subjectAlias: "T-1", entryCount: 1, createdAt: 3000, closedAt: null },
        entries: [{ id: "e", alias: "TH-1#1", number: 1, threadId: "th", author: { kind: "agent", id: "a_triage", label: "Triage" }, provenance: "relay", body: "How many columns?", createdAt: 3000, delivery: [] }],
        olderEntries: null,
      }],
      olderThreads: null,
    });
    const registered: Array<{ id: string; projectId: string; kind: string; source: string; targetId: string; label: string; removed: boolean }> = [];
    comments.listRecipientContext.mockImplementation(async () => ({ recipients: [...registered], repliers: [] }));
    comments.appendComment.mockResolvedValue({
      id: "e2", alias: "TH-1#2", number: 2, threadId: "th", author: { kind: "user", label: "User" }, provenance: "local", body: "Three", createdAt: 4000, delivery: [],
    });
    comments.addRecipient.mockImplementation(async () => {
      const row = {
        id: "tr-1", projectId: "p", kind: "nexus-agent", source: "http://127.0.0.1:4100", targetId: "a_ray", label: "ray", removed: false,
      };
      registered.push(row);
      return row;
    });
    comments.addressEntry.mockResolvedValue({
      entryId: "e2",
      entryAlias: "TH-1#2",
      recipients: [{
        snapshotId: "snap-1",
        recipient: { projectId: "p", kind: "nexus-agent", source: "http://127.0.0.1:4100", targetId: "a_ray" },
        label: "ray",
        deliveryState: null,
        message: "[lens] @ray Three",
      }],
    });
    view(needs([{ ...ticket, status: "in_review", assignee: { type: "user", id: "a_ray" } }], [thread]));
    fireEvent.click(screen.getByRole("button", { name: "Lens, Layouts" }));
    discuss();
    expect(await screen.findByText("How many columns?")).toBeTruthy();
    //: the reply goes to the task's owner, its assignee ray, whose chip LEADS the
    // field while writing; the asking agent (manager) is no default (no recipient picker).
    const field = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Comment on TH-1" });
    expect(screen.queryByRole("button", { name: /^Change recipient/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    expect(nav.openReferenceOverlay).toHaveBeenCalledWith({
      kind: "ticket", alias: "T-1", threadRef: "th", from: screen.getByRole("button", { name: "Open" }),
    });
    expect(nav.openTaskTabReplacing).not.toHaveBeenCalled();
    nav.openReferenceOverlay.mockReturnValueOnce(false);
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    expect(nav.openTaskTabReplacing).toHaveBeenCalledWith("T-1", null, "th");
    fireEvent.change(screen.getByRole("textbox", { name: "Comment on TH-1" }), { target: { value: "Three" } });
    await waitFor(() => expect([...field.closest(".lens-comments-mention-field")!
      .querySelectorAll(".lens-comments-mention-ink .lens-comments-mention-chip")]
      .map((chip) => [chip.getAttribute("data-mention"), chip.getAttribute("data-owner")])).toEqual([["ray", "true"]]));
    expect(screen.queryByRole("button", { name: "Send to triage" })).toBeNull();
    fireEvent.click(plainSend(screen.getByRole("button", { name: "Send to ray" }), "ray"));
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    // The owner leads the saved text, so the comment itself says who it goes to.
    expect(comments.appendComment).toHaveBeenCalledWith("th", "@ray Three");
    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      link: expect.objectContaining({ target_id: "a_ray" }),
      message: "[lens] @ray Three",
    }));
    expect(comments.recordReceipt).toHaveBeenCalledWith("snap-1", {
      state: "accepted_by_bus",
      providerId: "test.nexus",
      messageId: "msg-1",
    });
  } finally {
    unregisterExtension("test.nexus");
  }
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
  expect(screen.getByText(/for 6 days/)).toBeTruthy();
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

it("identifies the project and author in the right panel and folds the inline item on Escape", () => {
  const rows = needs();
  view(rows, rows.find((row) => row.ref === "D-5")!.key);
  const panel = within(screen.getByRole("complementary"));
  expect(panel.getByRole("heading", { name: "Choose a layout" })).toBeTruthy();
  expect(panel.queryByText("D-5")).toBeNull();
  expect(panel.getByText(/ · Lens$/)).toBeTruthy();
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
  expect(within(queue).getByRole("button", {name: "Lens, Layouts"}).closest("article")?.className).toBe("lens-need");
  expect(queue.querySelector(".lens-section-header-count .lens-chip")?.textContent).toBe("2");
  fireEvent.click(within(queue).getByRole("button", {name: "Lens, Choose a layout"}));
  expect(within(queue).getByRole("button", {name: /Compact/}).textContent).toContain("triage’s pick");
  expect(within(queue).getByRole("textbox", {name: "Answer or ask triage"}).classList.contains("lens-input")).toBe(true);
  unmount();
  view([]);
  expect(screen.getByText("Nothing needs you").closest(".lens-empty-state")).toBeTruthy();
});

it.each(["accept", "return"] as const)("refuses a retired %s destination before dispatching", async kind => {
  view(needs());
  fireEvent.click(screen.getByRole("button", { name: "Lens, Layouts" }));
  if (kind === "accept") {
    columns.done = null;
    await act(async () => {
      fireEvent.click(screen.getByText("Accept"));
    });
  } else {
    fireEvent.click(screen.getByText("Send back"));
    fireEvent.change(screen.getByRole("textbox", { name: /reason/i }), { target: { value: "Fix spacing" } });
    columns.active = null;
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /submit reason/i }));
    });
  }
  expect(update).not.toHaveBeenCalled();
});

it("offers Discuss for tickets and decisions without acting on either", async () => {
  view();
  fireEvent.click(screen.getByRole("button", { name: /Lens, Choose a layout/ }));
  fireEvent.click(screen.getByRole("button", { name: "Discuss: Choose a layout" }));
  expect(await screen.findByRole("textbox", { name: "Start a comment thread" })).toBeTruthy();
  expect(comments.listThreads).toHaveBeenLastCalledWith(expect.objectContaining({ kind: "decision", decisionId: "d", projectId: "p" }), expect.anything());
  fireEvent.click(screen.getByRole("button", { name: /Lens, Layouts/ }));
  fireEvent.click(screen.getByRole("button", { name: "Discuss: Layouts" }));
  expect(await screen.findByRole("textbox", { name: "Start a comment thread" })).toBeTruthy();
  expect(comments.listThreads).toHaveBeenLastCalledWith(expect.objectContaining({ kind: "task", taskId: "t" }), expect.anything());
  expect(answer).not.toHaveBeenCalled(); expect(update).not.toHaveBeenCalled();
});

it("opens a no-project Needs you ticket in the overlay and falls back only without a host", async () => {
  const unscopedProject = { id: "", name: "Action Board" } as ProjectMeta;
  const noProjectTicket = {
    ...ticket,
    id: "t-556",
    ref: "T-556",
    title: "Send the modmail",
    status: "todo",
    egregoreProjectId: "",
    origin: { type: "user", id: "" },
  } as PersistedActionItem;
  const items = projectActionables({
    projectId: "",
    now: 9000,
    tickets: [noProjectTicket],
    discussions: [],
    decisions: [],
  });
  const rows = buildProjectsHomeNeeds({ project: unscopedProject, items, tickets: [noProjectTicket], decisions });
  installLensRuntime(createTestRuntime());
  view(rows);
  fireEvent.click(screen.getByRole("button", { name: "Action Board, Send the modmail" }));
  fireEvent.click(screen.getByRole("button", { name: "Open" }));
  expect(nav.openReferenceOverlay).toHaveBeenCalledWith(expect.objectContaining({
    kind: "ticket", alias: "T-556", from: screen.getByRole("button", { name: "Open" }),
  }));
  expect(nav.openTicketAnywhere).not.toHaveBeenCalled();
  expect(nav.openTaskTab).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Discuss: Send the modmail" }));
  // No-project ticket honestly tells the user there is no agent to send to.
  expect(await screen.findByText("This task has no project, so there is no agent to send it to.")).toBeTruthy();

  // Without an overlay host or a Board door, use the layout opener.
  nav.openReferenceOverlay.mockReturnValue(false);
  fireEvent.click(screen.getByRole("button", { name: "Open" }));
  expect(nav.openTicketAnywhere).toHaveBeenCalledWith("t-556", "popup", expect.anything());
  expect(nav.openTaskTab).toHaveBeenCalledWith("T-556");

  // Negative/board-present: when a mounted board handles Open, do not open a second rail tab.
  cleanup();
  nav.openTaskTab = vi.fn();
  nav.openTicketAnywhere.mockReturnValue("rail");
  view(rows);
  fireEvent.click(screen.getByRole("button", { name: "Action Board, Send the modmail" }));
  fireEvent.click(screen.getByRole("button", { name: "Open" }));
  expect(nav.openTaskTab).not.toHaveBeenCalled();
});

it("ticket row Reply has no default (not the asking agent, not the PM): an @mention chooses who it goes to, and delivers via C40", async () => {
  const send = vi.fn(async () => ({ status: "accepted" as const, messageId: "msg-2" }));
  installLensRuntime(createTestRuntime({
    projects: {
      get: async () => ({
        project: { id: "p" },
        runtime_links: [
          {
            id: "link-ray", project_id: "p", kind: "nexus-agent", source: "http://127.0.0.1:4100",
            target_id: "a_ray", role: "pm", created_at: 1, updated_at: 1, metadata: { label: "ray" },
            provider_id: "test.nexus", integration_id: "nexus",
          },
          {
            id: "link-triage", project_id: "p", kind: "nexus-agent", source: "http://127.0.0.1:4100",
            target_id: "a_triage", role: "member", created_at: 1, updated_at: 1, metadata: { label: "triage" },
            provider_id: "test.nexus", integration_id: "nexus",
          },
        ],
      }),
      getManager: async () => ({
        project_id: "p",
        status: "set",
        link: { link_row_id: "link-ray", kind: "nexus-agent", source: "http://127.0.0.1:4100", target_id: "a_ray" },
      }),
    } as never,
  }));
  registerBundledExtension(
    { id: "test.nexus", name: "Test Nexus", description: "Test Nexus", status: "installed", Icon: () => null },
    (host) => {
      host.projectIntegrations.register({
        id: "nexus",
        title: "Nexus",
        goToLabel: "Open Nexus",
        contract: "lens.project-nexus",
        version: 1,
        Render: () => null,
        open: () => null,
        fleetDeclaration: { kinds: ["nexus-agent"], label: "Nexus agent" },
        // a comment is sent only to a LIVE agent, so the linked agents are present.
        fleet: LIVE_FLEET,
        commentDelivery: { send },
      });
    },
  );
  try {
    const registered: Array<{ id: string; projectId: string; kind: string; source: string; targetId: string; label: string; removed: boolean }> = [];
    let openedThread: {
      id: string; alias: string; state: "open"; title: null; subjectAlias: string; entryCount: number; createdAt: number; closedAt: null;
    } | null = null;
    comments.listRecipientContext.mockImplementation(async () => ({ recipients: [...registered], repliers: [] }));
    comments.listThreads.mockImplementation(async () => ({
      threads: openedThread ? [{ thread: openedThread, entries: [], olderEntries: null }] : [],
      olderThreads: null,
    }));
    comments.openThread.mockImplementation(async () => {
      openedThread = {
        id: "th-new", alias: "TH-9", state: "open", title: null, subjectAlias: "T-1", entryCount: 0, createdAt: 5000, closedAt: null,
      };
      return openedThread;
    });
    comments.appendComment.mockResolvedValue({
      id: "e-new", alias: "TH-9#1", number: 1, threadId: "th-new", author: { kind: "user", label: "User" }, provenance: "local", body: "Looks good", createdAt: 5001, delivery: [],
    });
    comments.addRecipient.mockImplementation(async () => {
      const row = {
        id: "tr-ray", projectId: "p", kind: "nexus-agent", source: "http://127.0.0.1:4100", targetId: "a_ray", label: "ray", removed: false,
      };
      registered.push(row);
      return row;
    });
    comments.addressEntry.mockResolvedValue({
      entryId: "e-new",
      entryAlias: "TH-9#1",
      recipients: [{
        snapshotId: "snap-ray",
        recipient: { projectId: "p", kind: "nexus-agent", source: "http://127.0.0.1:4100", targetId: "a_ray" },
        label: "ray",
        deliveryState: null,
        message: "[lens] Looks good",
      }],
    });
    view(needs([{ ...ticket, origin: { type: "agent", id: "a_triage" } }]));
    fireEvent.click(screen.getByRole("button", { name: "Lens, Layouts" }));
    fireEvent.click(screen.getByRole("button", { name: "Discuss: Layouts" }));
    // Assigned to a person (no owner among the agents): Save only; neither the asking agent
    // (manager) nor the PM (ray) is a default.
    expect(await screen.findByRole("button", { name: "Save comment" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Send to / })).toBeNull();
    // slice 3: no recipient picker; no owner chip leads the field.
    expect(screen.queryByRole("button", { name: /^Change recipient/ })).toBeNull();
    const field = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Start a comment thread" });
    const inField = () => [...field.closest(".lens-comments-mention-field")!
      .querySelectorAll(".lens-comments-mention-ink .lens-comments-mention-chip")]
      .map((chip) => [chip.getAttribute("data-mention"), chip.getAttribute("data-owner")]);
    fireEvent.change(field, { target: { value: "Looks good" } });
    expect(inField()).toEqual([]);

    // Mentioning ray sends this comment to ray, and it is actually delivered to ray.
    fireEvent.change(field, { target: { value: "Looks good @ra" } });
    field.setSelectionRange(14, 14);
    fireEvent.change(field, { target: { value: "Looks good @ra" } });
    fireEvent.keyDown(field, { key: "Enter" });
    expect(field.value).toBe("Looks good @ray ");
    expect(inField()).toEqual([["ray", null]]);
    fireEvent.click(plainSend(screen.getByRole("button", { name: "Send to ray" }), "ray"));
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      link: expect.objectContaining({ target_id: "a_ray" }),
      message: "[lens] Looks good",
    }));
    expect(comments.recordReceipt).toHaveBeenCalledWith("snap-ray", {
      state: "accepted_by_bus",
      providerId: "test.nexus",
      messageId: "msg-2",
    });
  } finally {
    unregisterExtension("test.nexus");
  }
});

it("preserves unsent draft and recipient choice across ticket/install row collapse and inspector switch, and fences runtime/subject replacement", async () => {
  const send = vi.fn(async () => ({ status: "accepted" as const, messageId: "msg-3" }));
  const makeProjectsRuntime = () => ({
    projects: {
      get: async () => ({
        project: { id: "p" },
        runtime_links: [
          {
            id: "link-ray", project_id: "p", kind: "nexus-agent", source: "http://127.0.0.1:4100",
            target_id: "a_ray", role: "pm", created_at: 1, updated_at: 1, metadata: { label: "ray" },
            provider_id: "test.nexus", integration_id: "nexus",
          },
          {
            id: "link-triage", project_id: "p", kind: "nexus-agent", source: "http://127.0.0.1:4100",
            target_id: "a_triage", role: "member", created_at: 1, updated_at: 1, metadata: { label: "triage" },
            provider_id: "test.nexus", integration_id: "nexus",
          },
        ],
      }),
      getManager: async () => ({
        project_id: "p",
        status: "set",
        link: { link_row_id: "link-ray", kind: "nexus-agent", source: "http://127.0.0.1:4100", target_id: "a_ray" },
      }),
    } as never,
  });
  installLensRuntime(createTestRuntime(makeProjectsRuntime()));
  registerBundledExtension(
    { id: "test.nexus", name: "Test Nexus", description: "Test Nexus", status: "installed", Icon: () => null },
    (host) => {
      host.projectIntegrations.register({
        id: "nexus",
        title: "Nexus",
        goToLabel: "Open Nexus",
        contract: "lens.project-nexus",
        version: 1,
        Render: () => null,
        open: () => null,
        fleetDeclaration: { kinds: ["nexus-agent"], label: "Nexus agent" },
        // a comment is sent only to a LIVE agent, so the linked agents are present.
        fleet: LIVE_FLEET,
        commentDelivery: { send },
      });
    },
  );
  try {
    const t1 = { ...ticket, id: "t1", ref: "T-1", title: "Layouts", origin: { type: "agent", id: "a_triage" } } as PersistedActionItem;
    const t2 = {
      ...ticket,
      id: "t2",
      ref: "T-2",
      title: "Install update",
      status: "todo",
      description: "**Now:** Install the release.",
      origin: { type: "agent", id: "a_triage" },
    } as PersistedActionItem;
    const rows = needs([t1, t2]);
    const t1Key = rows.find((row) => row.ref === "T-1")!.key;
    const t2Key = rows.find((row) => row.ref === "T-2")!.key;

    // 1. Ticket row collapse -> re-expand preserves both draft text and explicit recipient choice.
    const { rerender } = view(rows, t1Key);
    const queue = screen.getByRole("region", { name: /Needs you/i });
    const rowToggle = within(queue).getByRole("button", { name: "Lens, Layouts" });
    fireEvent.click(rowToggle);
    const discuss = (place: ReturnType<typeof within>, name: string) => fireEvent.click(place.getByRole("button", { name: `Discuss: ${name}` }));
    discuss(within(queue), "Layouts");
    // slice 3: no recipient picker; the explicit choice is an @mention picked from the list.
    // No owner (a person is assigned) and no asker default: Save only until then.
    expect(await within(queue).findByRole("button", { name: "Save comment" })).toBeTruthy();
    expect(within(queue).queryByRole("button", { name: /^Change recipient/ })).toBeNull();
    const draft = within(queue).getByRole<HTMLTextAreaElement>("textbox", { name: "Start a comment thread" });
    fireEvent.change(draft, { target: { value: "Keep across collapse @ra" } });
    draft.setSelectionRange(24, 24);
    fireEvent.change(draft, { target: { value: "Keep across collapse @ra" } });
    fireEvent.keyDown(draft, { key: "Enter" });
    expect(draft.value).toBe("Keep across collapse @ray ");
    // Who the draft goes to now: the send action names it (it must name ray).
    const chosenSend = within(queue).getAllByRole("button").find((button) => /^Send to /.test(button.getAttribute("aria-label") ?? ""))!;
    plainSend(chosenSend, "ray");
    const chosenLabel = chosenSend.getAttribute("aria-label")!;
    expect(chosenLabel).toMatch(/\bray\b/);
    const inField = (field: HTMLElement) => [...field.closest(".lens-comments-mention-field")!
      .querySelectorAll(".lens-comments-mention-ink .lens-comments-mention-chip")]
      .map((chip) => [chip.getAttribute("data-mention"), chip.getAttribute("data-owner")]);

    // Collapse the ticket row (unmounts TicketNeedDiscussion -> CommentThreads) and re-expand it.
    fireEvent.click(rowToggle);
    expect(within(queue).queryByRole("textbox", { name: "Start a comment thread" })).toBeNull();
    fireEvent.click(rowToggle);
    expect(await within(queue).findByRole("button", { name: chosenLabel })).toBeTruthy();
    const restored = within(queue).getByRole<HTMLTextAreaElement>("textbox", { name: "Start a comment thread" });
    expect(restored.value).toBe("Keep across collapse @ray ");
    expect(inField(restored)).toEqual([["ray", null]]);

    // 2. Install row collapse -> re-expand preserves its own draft without bleeding from T-1.
    const installToggle = within(queue).getByRole("button", { name: "Lens, Install update" });
    fireEvent.click(installToggle);
    discuss(within(queue), "Install update");
    const installBox = await within(queue).findByRole("textbox", { name: "Start a comment thread" }) as HTMLTextAreaElement;
    expect(installBox.value).toBe("");
    fireEvent.change(installBox, { target: { value: "Install note" } });
    fireEvent.click(installToggle);
    fireEvent.click(installToggle);
    expect((await within(queue).findByRole("textbox", { name: "Start a comment thread" }) as HTMLTextAreaElement).value).toBe("Install note");
    fireEvent.click(installToggle);

    // 3. Inspector switch-away (T-1 -> T-2) and switch-back (T-2 -> T-1): T-2 gets its own seat (no bleed), T-1 restores draft + recipient.
    const panel = () => within(screen.getByRole("complementary"));
    discuss(panel(), "Layouts");
    expect((await panel().findByRole("textbox", { name: "Start a comment thread" }) as HTMLTextAreaElement).value).toBe("Keep across collapse @ray ");
    expect(await panel().findByRole("button", { name: chosenLabel })).toBeTruthy();
    rerender(
      <ProjectsHomeNeedsProvider rows={rows} onOpenItem={vi.fn()}>
        <ProjectsHomeNeeds scope="queue" />
        <aside><ProjectsHomeNeedDetail itemKey={t2Key} /></aside>
      </ProjectsHomeNeedsProvider>,
    );
    discuss(panel(), "Install update");
    const installPanelBox = await panel().findByRole<HTMLTextAreaElement>("textbox", { name: "Start a comment thread" });
    expect(installPanelBox.value).toBe("Install note");
    // T-2 has no mention and no owner: Save only, no chip; nothing from T-1 (its @ray) bled in.
    expect(await panel().findByRole("button", { name: "Save comment" })).toBeTruthy();
    expect(panel().queryByRole("button", { name: chosenLabel })).toBeNull();
    expect(inField(installPanelBox)).toEqual([]);
    rerender(
      <ProjectsHomeNeedsProvider rows={rows} onOpenItem={vi.fn()}>
        <ProjectsHomeNeeds scope="queue" />
        <aside><ProjectsHomeNeedDetail itemKey={t1Key} /></aside>
      </ProjectsHomeNeedsProvider>,
    );
    discuss(panel(), "Layouts");
    expect((await panel().findByRole("textbox", { name: "Start a comment thread" }) as HTMLTextAreaElement).value).toBe("Keep across collapse @ray ");
    expect(await panel().findByRole("button", { name: chosenLabel })).toBeTruthy();

    // 4. Runtime replacement negative: drafts and recipient selections cannot bleed into a replacement runtime.
    installLensRuntime(createTestRuntime(makeProjectsRuntime()));
    rerender(
      <ProjectsHomeNeedsProvider rows={rows} onOpenItem={vi.fn()}>
        <ProjectsHomeNeeds scope="queue" />
        <aside><ProjectsHomeNeedDetail itemKey={t1Key} /></aside>
      </ProjectsHomeNeedsProvider>,
    );
    expect(await panel().findByRole("button", { name: "Save comment" })).toBeTruthy();
    expect(panel().queryByRole("button", { name: chosenLabel })).toBeNull();
    expect((panel().getByRole("textbox", { name: "Start a comment thread" }) as HTMLTextAreaElement).value).toBe("");
  } finally {
    unregisterExtension("test.nexus");
  }
});

it("pages through live portfolio requests without answering them on selection", () => {
  const open = vi.fn();
  render(<ProjectsHomeNeedsProvider rows={needs()} onOpenItem={open}>
    <ProjectsHomeNeeds scope="queue" portfolio />
  </ProjectsHomeNeedsProvider>);
  const current = () => screen.getByRole("article").querySelector("h3")!.textContent;
  const initial = current();
  fireEvent.click(screen.getByRole("button", { name: "Next request" }));
  expect(current()).not.toBe(initial);
  fireEvent.click(screen.getByRole("button", { name: "Previous request" }));
  expect(current()).toBe(initial);
  fireEvent.click(screen.getByRole("button", { name: /Needs you/ }));
  expect(screen.queryByRole("article")).toBeNull();
  expect(answer).not.toHaveBeenCalled();
  expect(open).not.toHaveBeenCalled();
});

it("hides an empty project preview queue but keeps the unknown state visible", () => {
  const card = (unknown: boolean) => (
    <ProjectsHomeNeedsProvider rows={[]} onOpenItem={vi.fn()}>
      <ProjectsHomeNeeds scope="card" projectId="p1" unknown={unknown} />
    </ProjectsHomeNeedsProvider>
  );
  const { rerender, container } = render(card(false));
  expect(container.querySelector(".ph-needs")).toBeNull();
  rerender(card(true));
  expect(screen.getByText("Waiting for project activity")).toBeTruthy();
});
