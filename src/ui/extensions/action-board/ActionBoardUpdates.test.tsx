// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installLensRuntime, LensRuntimeProvider } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import type { LensRuntimeContract } from "@/runtime";
import type { ActionItemUpdate, ActionItemUpdateKind } from "@/runtime/types/projects";
import {
  createFakeActionItemsBackend,
  domainActionItemsRuntime,
  domainCommentsRuntime,
} from "@/runtime/agui/__tests__/fakeActionItemsBackend";
import { EMPTY_DRAFT, type ActionItem } from "./actionBoardModel";
import { ActionItemMeta } from "./ActionBoardCard";
import { ActionDetail } from "./ActionBoardDetail";
import { ActionItemLatestUpdateMark } from "./ActionBoardLatestUpdateMark";
import { ActionBoardDiscussion, ActionBoardUpdates } from "./ActionBoardUpdates";

function makeItem(patch: Partial<ActionItem> = {}): ActionItem {
  return {
    ...EMPTY_DRAFT,
    id: "item-1",
    ref: "T-156",
    title: "Slow and stuck sends",
    description: "Messages stall when the agent is busy.",
    status: "in_review",
    createdAt: Date.UTC(2026, 10, 25, 8, 0, 0),
    updatedAt: Date.UTC(2026, 10, 25, 9, 58, 0),
    ...patch,
  } as ActionItem;
}

function makeUpdate(patch: Partial<ActionItemUpdate> & { id: string; kind: ActionItemUpdateKind; body: string }): ActionItemUpdate {
  return {
    itemId: "item-1",
    findings: [],
    author: "navigator",
    source: "cli",
    auto: false,
    createdAt: Date.UTC(2026, 10, 25, 9, 58, 0),
    ...patch,
  };
}

function makeUpdatesRuntime(
  listUpdates: ReturnType<typeof vi.fn>,
  addUpdate: ReturnType<typeof vi.fn> = vi.fn(),
): LensRuntimeContract {
  return {
    actionItems: {
      listUpdates,
      addUpdate,
    },
  } as unknown as LensRuntimeContract;
}

describe("ActionBoardUpdates (second stage)", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    delete window.lensElectron;
  });

  it("renders newest-first log, shows latest 3 by default, and unfolds rest via N earlier", async () => {
    const entries: ActionItemUpdate[] = [
      makeUpdate({ id: "u5", kind: "sent_to_review", body: "Round 2 sent to peer", author: "navigator", createdAt: Date.now() - 120_000 }),
      makeUpdate({ id: "u4", kind: "started", body: "Round 2 under way", author: "navigator", createdAt: Date.now() - 1_800_000 }),
      makeUpdate({ id: "u3", kind: "held", body: "Two wake-delay regressions", author: "peer", findings: ["Missing retry", "Stale cursor"], createdAt: Date.now() - 2_400_000 }),
      makeUpdate({ id: "u2", kind: "passed", body: "Unit tests green", author: "peer", createdAt: Date.now() - 3_600_000 }),
      makeUpdate({ id: "u1", kind: "note", body: "Initial investigation", author: "triage", createdAt: Date.now() - 7_200_000 }),
    ];
    const listUpdates = vi.fn(async () => ({ updates: entries }));
    render(
      <LensRuntimeProvider runtime={makeUpdatesRuntime(listUpdates)}>
        <ActionBoardUpdates item={makeItem()} />
      </LensRuntimeProvider>,
    );

    expect(await screen.findByText("Round 2 sent to peer")).toBeTruthy();
    expect(screen.getByText("Round 2 under way")).toBeTruthy();
    expect(screen.getByText("Two wake-delay regressions")).toBeTruthy();
    expect(screen.queryByText("Unit tests green")).toBeNull();
    expect(screen.queryByText("Initial investigation")).toBeNull();

    const unfoldBtn = screen.getByRole("button", { name: /2 earlier/i });
    fireEvent.click(unfoldBtn);

    expect(screen.getByText("Unit tests green")).toBeTruthy();
    expect(screen.getByText("Initial investigation")).toBeTruthy();

    const rows = screen.getAllByRole("listitem");
    expect(rows[0]!.textContent).toContain("Round 2 sent to peer");
    expect(rows[4]!.textContent).toContain("Initial investigation");

    const collapseBtn = screen.getByRole("button", { name: /Show fewer/i });
    fireEvent.click(collapseBtn);
    expect(screen.queryByText("Initial investigation")).toBeNull();
  });

  it("renders all manual kind marks and lighter auto status/assignee entries", async () => {
    const entries: ActionItemUpdate[] = [
      makeUpdate({ id: "u1", kind: "started", body: "Entry started" }),
      makeUpdate({ id: "u2", kind: "sent_to_review", body: "Entry review" }),
      makeUpdate({ id: "u3", kind: "held", body: "Entry held" }),
      makeUpdate({ id: "u4", kind: "passed", body: "Entry passed" }),
      makeUpdate({ id: "u5", kind: "shipped", body: "Entry shipped" }),
      makeUpdate({ id: "u6", kind: "blocked", body: "Entry blocked" }),
      makeUpdate({ id: "u7", kind: "note", body: "Entry note" }),
      makeUpdate({ id: "u8", kind: "status_change", body: "Status changed to In Review", auto: true, source: "auto", author: "" }),
      makeUpdate({ id: "u9", kind: "assignee_change", body: "Assigned to peer", auto: true, source: "auto", author: "" }),
    ];
    const listUpdates = vi.fn(async () => ({ updates: entries }));
    const { container } = render(
      <LensRuntimeProvider runtime={makeUpdatesRuntime(listUpdates)}>
        <ActionBoardUpdates item={makeItem()} />
      </LensRuntimeProvider>,
    );

    await screen.findByText("Entry started");
    fireEvent.click(screen.getByRole("button", { name: /6 earlier/i }));

    for (const kind of ["started", "sent_to_review", "held", "passed", "shipped", "blocked", "note", "status_change", "assignee_change"]) {
      expect(container.querySelector(`[data-update-kind="${kind}"]`)).toBeTruthy();
    }
    const autoRows = container.querySelectorAll('[data-update-auto="true"]');
    expect(autoRows).toHaveLength(2);
  });

  it("folds held findings by default and expands numbered findings list on click", async () => {
    const entries: ActionItemUpdate[] = [
      makeUpdate({
        id: "u-held",
        kind: "held",
        body: "Two wake-delay regressions",
        author: "peer",
        findings: ["Wake timer resets on focus", "Retry queue drops third item"],
      }),
    ];
    const listUpdates = vi.fn(async () => ({ updates: entries }));
    render(
      <LensRuntimeProvider runtime={makeUpdatesRuntime(listUpdates)}>
        <ActionBoardUpdates item={makeItem()} />
      </LensRuntimeProvider>,
    );

    await screen.findByText("Two wake-delay regressions");
    expect(screen.queryByText("Wake timer resets on focus")).toBeNull();

    const foldBtn = screen.getByRole("button", { name: /2 findings/i });
    expect(foldBtn.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(foldBtn);

    expect(foldBtn.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("Wake timer resets on focus")).toBeTruthy();
    expect(screen.getByText("Retry queue drops third item")).toBeTruthy();
  });

  it("renders compact age with exact timestamp in hover title", async () => {
    const ts = Date.now() - 120_000;
    const listUpdates = vi.fn(async () => ({
      updates: [makeUpdate({ id: "u1", kind: "note", body: "Checked logs", createdAt: ts })],
    }));
    render(
      <LensRuntimeProvider runtime={makeUpdatesRuntime(listUpdates)}>
        <ActionBoardUpdates item={makeItem()} />
      </LensRuntimeProvider>,
    );

    await screen.findByText("Checked logs");
    const age = screen.getByText("2m");
    const title = age.getAttribute("title") ?? "";
    expect(title.length).toBeGreaterThan(6);
    expect(title).not.toBe("2m");
  });

  it("posts via + update single-line composer on Enter, closes on Esc, strips IPC error prefixes, and has no reply box or recipient picker", async () => {
    let entries: ActionItemUpdate[] = [];
    const listUpdates = vi.fn(async () => ({ updates: [...entries] }));
    const addUpdate = vi.fn(async (input: { item_id: string; kind?: ActionItemUpdateKind; body: string }) => {
      if (input.body === "fail me") {
        throw new Error("Error invoking remote method 'lens_action_item_update_add': ValueError: Body is rejected");
      }
      const created = makeUpdate({
        id: "u-new",
        kind: (input.kind ?? "note") as ActionItemUpdateKind,
        body: input.body,
        author: "user",
        source: "ui",
      });
      entries = [created, ...entries];
      return created;
    });

    const { container } = render(
      <LensRuntimeProvider runtime={makeUpdatesRuntime(listUpdates, addUpdate)}>
        <ActionBoardUpdates item={makeItem()} />
      </LensRuntimeProvider>,
    );

    await waitFor(() => expect(listUpdates).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole("button", { name: /\bupdate\b/i }));

    // No textarea reply box, no recipient picker
    expect(container.querySelector("textarea")).toBeNull();
    expect(screen.queryByRole("button", { name: /recipient|send to/i })).toBeNull();

    const input = screen.getByRole("textbox", { name: /update/i });
    fireEvent.change(input, { target: { value: "fail me" } });
    fireEvent.keyDown(input, { key: "Enter" });

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Body is rejected");
    expect(alert.textContent).not.toContain("Error invoking remote method");
    expect(alert.textContent).not.toContain("ValueError:");

    fireEvent.change(input, { target: { value: "Shipped clean fix" } });
    fireEvent.keyDown(input, { key: "Enter" });

    expect(await screen.findByText("Shipped clean fix")).toBeTruthy();
    expect(addUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        item_id: "item-1",
        body: "Shipped clean fix",
      }),
    );

    // Re-open composer and close with Escape
    fireEvent.click(screen.getByRole("button", { name: /\bupdate\b/i }));
    const reopened = screen.getByRole("textbox", { name: /update/i });
    fireEvent.keyDown(reopened, { key: "Escape" });
    expect(screen.queryByRole("textbox", { name: /update/i })).toBeNull();
  });

  it("posts a mobile update through the same ticket writer without a keyboard shortcut", async () => {
    document.documentElement.dataset.lensMobile = "true";
    vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: true, addEventListener() {}, removeEventListener() {} })));
    try {
      const update = makeUpdate({ id: "update", kind: "note", body: "Ready" });
      const add = vi.fn(async () => update);
      const list = vi.fn(async () => ({ updates: add.mock.calls.length ? [update] : [] }));
      render(<LensRuntimeProvider runtime={makeUpdatesRuntime(list, add)}>
        <ActionBoardUpdates item={makeItem()} />
      </LensRuntimeProvider>);
      await waitFor(() => expect(list).toHaveBeenCalled());
      fireEvent.click(screen.getByRole("button", { name: /update/i }));
      fireEvent.change(screen.getByRole("textbox", { name: /update/i }), { target: { value: "Ready" } });
      fireEvent.click(screen.getByRole("button", { name: "Post update" }));
      expect(await screen.findByText("Ready")).toBeTruthy();
      expect(add).toHaveBeenCalledWith(expect.objectContaining({ item_id: "item-1", body: "Ready" }));
    } finally {
      delete document.documentElement.dataset.lensMobile;
      vi.unstubAllGlobals();
    }
  });

  it("shows visible error alert instead of empty state when loading updates fails", async () => {
    const listUpdates = vi.fn(async () => {
      throw new Error("IPC error: RuntimeError: Database unavailable");
    });
    render(
      <LensRuntimeProvider runtime={makeUpdatesRuntime(listUpdates)}>
        <ActionBoardUpdates item={makeItem()} />
      </LensRuntimeProvider>,
    );

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Database unavailable");
    expect(alert.textContent).not.toContain("IPC error:");
    expect(screen.queryByText(/No updates/i)).toBeNull();
  });

  it("fences async submit so switching tickets never publishes stale error to the new ticket", async () => {
    let rejectSubmit!: (err: Error) => void;
    const listUpdates = vi.fn(async (id: string) => ({
      updates: id === "item-2" ? [makeUpdate({ id: "u-2", itemId: "item-2", kind: "passed", body: "Ticket 2 passed" })] : [],
    }));
    const addUpdate = vi.fn(
      () =>
        new Promise<ActionItemUpdate>((_resolve, reject) => {
          rejectSubmit = reject;
        }),
    );

    const runtime = makeUpdatesRuntime(listUpdates, addUpdate);
    const { rerender } = render(
      <LensRuntimeProvider runtime={runtime}>
        <ActionBoardUpdates item={makeItem({ id: "item-1" })} />
      </LensRuntimeProvider>,
    );

    await waitFor(() => expect(listUpdates).toHaveBeenCalledWith("item-1"));
    fireEvent.click(screen.getByRole("button", { name: /\bupdate\b/i }));
    const input = screen.getByRole("textbox", { name: /update/i });
    fireEvent.change(input, { target: { value: "Stale write" } });
    fireEvent.keyDown(input, { key: "Enter" });

    // Switch to ticket 2 before ticket 1's submit settles
    rerender(
      <LensRuntimeProvider runtime={runtime}>
        <ActionBoardUpdates item={makeItem({ id: "item-2", ref: "T-157" })} />
      </LensRuntimeProvider>,
    );
    expect(await screen.findByText("Ticket 2 passed")).toBeTruthy();

    await act(async () => {
      rejectSubmit(new Error("Stale ticket 1 failure"));
      await Promise.resolve();
    });

    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText(/Stale ticket 1 failure/)).toBeNull();
  });

  it("renders ActionItemLatestUpdateMark with hover words on closed rows and nothing when null", () => {
    const withoutUpdate = render(<ActionItemLatestUpdateMark item={makeItem({ latestUpdate: null })} />);
    expect(withoutUpdate.container.innerHTML).toBe("");
    cleanup();

    const item = makeItem({
      latestUpdate: {
        id: "u1",
        kind: "shipped",
        body: "Merged PR #42",
        author: "navigator",
        auto: false,
        createdAt: Date.now() - 300_000,
      },
    });
    const { container } = render(<ActionItemMeta item={item} />);
    const mark = container.querySelector('[data-update-mark="shipped"]');
    expect(mark).toBeTruthy();
    const title = mark!.getAttribute("title") ?? "";
    expect(title).toContain("Merged or shipped");
    expect(title).toContain("Merged PR #42");
    expect(title).toContain("5m");
  });
});

describe("Open ticket section order and empty Discussion single-line collapse", () => {
  const backend = createFakeActionItemsBackend();

  beforeEach(() => {
    backend.reset();
    backend.install();
    installLensRuntime(
      createTestRuntime({
        actionItems: domainActionItemsRuntime(),
        comments: domainCommentsRuntime(),
      }),
    );
  });

  afterEach(async () => {
    backend.comments.reset();
    cleanup();
    await act(async () => undefined);
    delete window.lensElectron;
  });

  it("shows only recorded review verdicts in ticket comments and keeps the draft when the review changes", async () => {
    const item = makeItem();
    backend.table.set(item.id, item as never);
    const discussion = (verdict?: string) => (
      <ActionBoardDiscussion presentation="card" onOwnPage label="Ticket comments"
        subject={{ kind: "task", taskId: item.id, title: item.title, alias: item.ref ?? null }}
        review={{ roundRef: "r2", round: 2, reviewerId: "tester", verdict }} />
    );
    const { rerender } = render(discussion());
    const field = await screen.findByPlaceholderText("Comment or @mention…");
    fireEvent.change(field, { target: { value: "PASS in a draft" } });
    expect(screen.queryByRole("article", { name: "Review note" })).toBeNull();
    rerender(discussion("PASS"));
    expect(screen.getByRole("article", { name: "Review note" }).textContent).toContain("PASS · R2 · @tester");
    rerender(discussion("HOLD"));
    expect(screen.getByRole("article", { name: "Review note" }).textContent).toContain("HOLD · R2 · @tester");
    expect(screen.getByDisplayValue("PASS in a draft")).toBe(field);
  });

  it("orders Description -> Subtasks -> Updates -> Discussion and collapses empty Discussion until Ask is clicked", async () => {
    const parent = makeItem({
      id: "t-parent",
      ref: "T-200",
      title: "Parent ticket",
      description: "Detailed parent description text",
      egregoreProjectId: "p1",
    });
    const child = makeItem({
      id: "t-child",
      ref: "T-201",
      title: "First subtask",
      parent_id: "t-parent",
      status: "todo",
      egregoreProjectId: "p1",
    });
    backend.table.set(parent.id, parent as never);
    backend.table.set(child.id, child as never);
    await domainActionItemsRuntime().addUpdate!({
      item_id: parent.id,
      kind: "started",
      body: "Kickoff update",
      author: "navigator",
      source: "cli",
    });

    const { container } = render(
      <ActionDetail
        placement="list-row"
        editing={false}
        pendingSave={false}
        changingStatus={false}
        stored={parent}
        draft={parent}
        dirty={false}
        selected={parent}
        subtasks={[child]}
        renderSubtask={(sub) => <div>{sub.title}</div>}
        projects={[]}
        projectNameById={new Map()}
        onEdit={() => undefined}
        onCancel={() => undefined}
        onStatusChange={() => undefined}
        onChange={() => undefined}
        onClose={() => undefined}
        onDelete={() => undefined}
        onSave={() => undefined}
      />,
    );

    expect(await screen.findByText("Kickoff update")).toBeTruthy();
    expect(await screen.findByText("No comments yet.")).toBeTruthy();

    const descEl = screen.getByText("Detailed parent description text");
    const subtasksEl = screen.getByText("Subtasks");
    const updatesEl = screen.getByText("Updates");
    const discussionEl = screen.getByText("Discussion");

    expect(descEl.compareDocumentPosition(subtasksEl) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(subtasksEl.compareDocumentPosition(updatesEl) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(updatesEl.compareDocumentPosition(discussionEl) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    // A-135/A-136: an empty Discussion says "No comments yet" and its composer is always in view.
    expect(within(discussionEl.closest("section")!).getByText("No comments yet.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Ask$/i })).toBeNull();
    expect(container.querySelector("textarea")?.closest("[hidden]")).toBeNull();
    expect(await screen.findByRole("textbox", { name: /Start a comment thread/i })).toBeTruthy();
  });
});
