// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import { ReferenceText } from "../ReferenceLink";
import { resetReferenceDataForTests } from "./referenceData";

const { read, latest, open, layout } = vi.hoisted(() => ({
  read: vi.fn(), latest: vi.fn(), open: vi.fn(), layout: { state: {} },
}));
vi.mock("./discussionReference", () => ({ loadDiscussionReference: read, loadDiscussionLatest: latest }));
vi.mock("../openDiscussionReference", () => ({ openDiscussionReference: open }));
vi.mock("@/stores/workbench/layout", async original => ({
  ...await original<object>(), useLayoutPortOptional: () => layout,
}));

const task = {
  ownerKind: "task", ownerId: "task-7", ownerRef: "T-7", ownerTitle: "Ship report", projectId: "project",
  threadId: "thread-42", threadRef: "TH-42", threadTitle: "Review the report", entryCount: 2,
};
const decision = {
  ...task, ownerKind: "decision", ownerId: "decision-2", ownerRef: "D-2", ownerTitle: "Release window",
  threadId: "thread-43", threadRef: "TH-43", threadTitle: null, entryCount: 0,
};

beforeEach(() => {
  resetReferenceDataForTests();
  read.mockReset().mockImplementation(async (written: string) => {
    if (written === "TH-42" || written === "T-7/TH-42") return task;
    if (written === "D-2/TH-43") return decision;
    return null;
  });
  latest.mockReset().mockImplementation(async target => target.threadId === task.threadId ? {
    id: "comment-2", ref: "TH-42#2", thread_id: task.threadId, body: "The report is ready to publish.",
    author: { type: "agent", label: "Neon" }, created_at: Date.now(),
  } : null);
  open.mockReset().mockResolvedValue(true);
});
afterEach(cleanup);

function hover(trigger: HTMLElement) {
  fireEvent.pointerEnter(trigger, { pointerType: "mouse" });
  fireEvent.pointerMove(trigger, { pointerType: "mouse" });
}

describe("discussion references as chips", () => {
  it("opens verified typed or backticked references without activating their surrounding row", async () => {
    const row = vi.fn();
    render(<div onClick={row}><ReferenceText code text={"T-7/TH-42, `D-2/TH-43` and TH-42."} /></div>);
    for (const written of ["T-7/TH-42", "D-2/TH-43", "TH-42"]) {
      const chip = await screen.findByRole("button", { name: written });
      expect(chip.tagName).toBe("BUTTON");
      expect(chip.tabIndex).toBe(0);
      expect(chip.textContent).toBe(written);
      fireEvent.click(chip);
      expect(open).toHaveBeenCalledWith(written, layout, written.startsWith("D-") ? decision : task);
    }
    expect(row).not.toHaveBeenCalled();
    expect(latest).not.toHaveBeenCalled();
  });

  it("retains unresolved references exactly without exposing a partial owner chip", async () => {
    const text = "A TH-99 and T-8/TH-42.";
    const { container } = render(<ReferenceText text={text} />);
    await waitFor(() => expect(read.mock.calls.map(([written]) => written)).toContain("TH-99"));
    expect(container.textContent).toBe(text);
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("loads the latest authored comment on hover and offers icon-only keyboard-accessible actions", async () => {
    render(<ReferenceText text="T-7/TH-42" />);
    const chip = await screen.findByRole("button", { name: "T-7/TH-42" });
    expect(latest).not.toHaveBeenCalled();
    hover(chip);
    const card = await screen.findByRole("tooltip", {}, { timeout: 2000 });
    await within(card).findByText("The report is ready to publish.");
    expect(within(card).getByText("Neon")).toBeTruthy();
    const action = within(card).getByRole("button", { name: "Open discussion" });
    expect(action.textContent).toBe("");
    expect(within(card).getByRole("button", { name: "Expand" }).textContent).toBe("");
    chip.focus();
    fireEvent.keyDown(chip, { key: "ArrowDown" });
    expect(document.activeElement).toBe(action);
    fireEvent.click(action);
    expect(open).toHaveBeenCalledWith("T-7/TH-42", layout, task);
  });

  it("shows an empty discussion and keeps opening it available", async () => {
    render(<ReferenceText text="D-2/TH-43" />);
    hover(await screen.findByRole("button", { name: "D-2/TH-43" }));
    const card = await screen.findByRole("tooltip", {}, { timeout: 2000 });
    expect(await within(card).findByText("No comments yet.")).toBeTruthy();
    expect(within(card).getByRole("button", { name: "Open discussion" })).toBeTruthy();
  });

  it("renders the stored owner and latest authored reply through the runtime reads", async () => {
    const actual = await vi.importActual<typeof import("./discussionReference")>("./discussionReference");
    read.mockImplementation(actual.loadDiscussionReference);
    latest.mockImplementation(actual.loadDiscussionLatest);
    const thread = {
      id: task.threadId, ref: task.threadRef, subject_kind: "task", subject_key: task.ownerId,
      subject_ref: task.ownerRef, subject: { kind: "task", v: 1, taskId: task.ownerId }, entry_count: 3,
    };
    const lookupRef = vi.fn(async (ref: string) => ref === task.threadRef
      ? { ref, kind: "comment_thread", thread }
      : { ref, kind: "task", task: { id: task.ownerId, ref: task.ownerRef, title: task.ownerTitle, egregoreProjectId: "project" } });
    const listEntries = vi.fn(async () => ({ thread_id: thread.id, before: null, entries: [
      { id: "entry-1", ref: "TH-42#1", number: 1, thread_id: thread.id, kind: "note", body: "Original note." },
      { id: "entry-2", ref: "TH-42#2", number: 2, thread_id: thread.id, kind: "reply", body: "Delivered earlier today.", author: { label: "Earl" }, created_at: Date.now() },
      { id: "entry-3", ref: "TH-42#3", number: 3, thread_id: thread.id, kind: "system", body: "Thread closed." },
    ] }));
    installLensRuntime(createTestRuntime({ projects: { lookupRef }, comments: { listEntries } } as never));
    render(<ReferenceText code text={"`T-7/TH-42` and D-2/TH-42"} />);
    const chip = await screen.findByRole("button", { name: "T-7/TH-42" });
    expect(screen.queryByRole("button", { name: "D-2/TH-42" })).toBeNull();
    expect(listEntries).not.toHaveBeenCalled();
    hover(chip);
    const card = await screen.findByRole("tooltip", {}, { timeout: 2000 });
    await within(card).findByText("Delivered earlier today.");
    expect(within(card).getByText("Earl")).toBeTruthy();
    expect(card.textContent).not.toMatch(/Original note|Thread closed/);
  });

  it("copies the written reference from the chip context menu", async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    render(<ReferenceText text="TH-42" />);
    fireEvent.contextMenu(await screen.findByRole("button", { name: "TH-42" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Copy link" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("TH-42"));
  });
});
