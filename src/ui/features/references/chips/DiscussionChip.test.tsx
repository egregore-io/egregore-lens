// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installLensRuntime, LensRuntimeProvider, type LensRuntimeContract } from "@/runtime";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import { LENS_ACTION_ITEMS_REFRESH_EVENT, LENS_COMMENT_THREADS_REFRESH_EVENT } from "@/lib/protocol";
import { ReferenceText } from "../ReferenceLink";
import { resetReferenceDataForTests } from "./referenceData";

const { read, latest, open, layout } = vi.hoisted(() => ({
  read: vi.fn(), latest: vi.fn(), open: vi.fn(), layout: { state: {} },
}));
vi.mock("./discussionReference", () => ({
  loadDiscussionReference: read,
  loadDiscussionRecent: latest,
  loadDiscussionThreadState: async () => null,
  discussionRuntime: () => null,
  takesReply: ({ ownerKind }: { ownerKind: string }) => ownerKind === "task" || ownerKind === "decision",
}));
vi.mock("../openDiscussionReference", () => ({ openDiscussionReference: open }));
vi.mock("@/stores/workbench/layout", async original => ({
  ...await original<object>(), useLayoutPortOptional: () => layout, useLayoutOnPress: () => layout,
}));

const task = {
  ownerKind: "task", ownerId: "task-7", ownerRef: "T-7", ownerTitle: "Ship report", projectId: "project",
  threadId: "thread-42", threadRef: "TH-42", threadTitle: "Review the report",
};
const decision = {
  ...task, ownerKind: "decision", ownerId: "decision-2", ownerRef: "D-2", ownerTitle: "Release window",
  threadId: "thread-43", threadRef: "TH-43", threadTitle: null,
};

let installedRuntime: LensRuntimeContract;

beforeEach(() => {
  resetReferenceDataForTests();
  installedRuntime = createTestRuntime();
  installLensRuntime(installedRuntime);
  read.mockReset().mockImplementation(async (written: string) => {
    if (written === "TH-42" || written === "T-7/TH-42") return task;
    if (written === "D-2/TH-43") return decision;
    return null;
  });
  latest.mockReset().mockImplementation(async target => target.threadId === task.threadId ? {
    status: "entries", replies: 1, entries: [{
      id: "comment-2", ref: "TH-42#2", number: 2, thread_id: task.threadId, kind: "note", body: "The report is ready to publish.",
      source: "local_user", author: { type: "user", label: "Navigator" }, created_at: Date.now(),
    }],
  } : { status: "empty" });
  open.mockReset().mockResolvedValue(true);
});
afterEach(cleanup);

function hover(trigger: HTMLElement) {
  fireEvent.pointerEnter(trigger, { pointerType: "mouse" });
  fireEvent.pointerMove(trigger, { pointerType: "mouse" });
}

describe("discussion references as chips", () => {
  it.each([
    ["file", "/work/plan.md", {}, "plan.md"],
    ["file_mark", "/work/drawing.html", {}, "drawing.html"],
    ["element", "lens://project/one/change/two/branch/three", { title: "Smaller jobs" }, "Smaller jobs"],
  ])("shows the latest comments of a discussion on a %s, and opens it", async (ownerKind, ownerRef, more, title) => {
    read.mockResolvedValue({ ownerKind, ownerId: "one", ownerRef, threadId: task.threadId, threadRef: "TH-42", ...more });
    render(<LensRuntimeProvider runtime={installedRuntime}><p><ReferenceText text="See TH-42" /></p></LensRuntimeProvider>);
    const chip = await screen.findByRole("button", { name: "TH-42" });
    hover(chip);
    expect(await screen.findByText("The report is ready to publish.")).toBeTruthy();
    expect(screen.getByText(title)).toBeTruthy();
    expect(screen.queryByRole("textbox")).toBeNull();
    fireEvent.click(chip);
    await waitFor(() => expect(open).toHaveBeenCalledWith("TH-42", layout, expect.objectContaining({ ownerKind }), installedRuntime));
  });

  it.each([["found", "TH-42:003:001"], ["unknown", "TH-99:003:001"]])("shows one message as its discussion, and copies what was written: %s", async (_which, written) => {
    read.mockImplementation(async (asked: string) => asked === "TH-42:003:001" ? { ...task, entryId: "comment-9" } : null);
    const shown = written.slice(0, 5);
    const { container } = render(<LensRuntimeProvider runtime={installedRuntime}><p><ReferenceText text={`See ${written} now`} /></p></LensRuntimeProvider>);
    await act(async () => {});
    if (written === "TH-42:003:001") {
      const chip = await screen.findByRole("button", { name: "TH-42" });
      fireEvent.click(chip);
      await waitFor(() => expect(open).toHaveBeenCalledWith(written, layout, expect.objectContaining({ entryId: "comment-9" }), installedRuntime));
    }
    // The full text is there to copy, without a size and unnamed to a screen reader.
    expect(container.textContent).toContain(written);
    const seen = container.cloneNode(true) as HTMLElement;
    seen.querySelectorAll(".lens-refchip-written").forEach(node => node.remove());
    expect(seen.textContent).not.toContain(":003");
    for (const node of [seen, ...seen.querySelectorAll("*")]) {
      for (const { name, value } of node.attributes) expect([name, value]).not.toEqual([name, expect.stringContaining(":003")]);
    }
    expect(container.querySelector(`[aria-label="${shown}"]`)).toBeTruthy();
  });

  it("opens verified typed or backticked references without activating their surrounding row", async () => {
    const row = vi.fn();
    render(<div onClick={row}><ReferenceText code text={"T-7/TH-42, `D-2/TH-43` and TH-42."} /></div>);
    for (const written of ["T-7/TH-42", "D-2/TH-43", "TH-42"]) {
      const chip = await screen.findByRole("button", { name: written });
      expect(chip.tagName).toBe("BUTTON");
      expect(chip.tabIndex).toBe(0);
      expect(chip.textContent).toBe(written);
      fireEvent.click(chip);
      expect(open).toHaveBeenCalledWith(written, layout, written.startsWith("D-") ? decision : task, installedRuntime);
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
    await within(card).findByText("The report is ready to publish.", {}, { timeout: 5000 });
    expect(within(card).getByText("Navigator")).toBeTruthy();
    const action = within(card).getByRole("button", { name: "Open discussion" });
    expect(action.textContent).toBe("");
    expect(within(card).getByRole("button", { name: "Expand" }).textContent).toBe("");
    chip.focus();
    fireEvent.keyDown(chip, { key: "ArrowDown" });
    expect(document.activeElement).toBe(action);
    fireEvent.click(action);
    expect(open).toHaveBeenCalledWith("T-7/TH-42", layout, task, installedRuntime);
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
    latest.mockImplementation(actual.loadDiscussionRecent);
    const thread = {
      id: task.threadId, ref: task.threadRef, subject_kind: "task", subject_key: task.ownerId,
      subject_ref: task.ownerRef, subject: { kind: "task", v: 1, taskId: task.ownerId }, entry_count: 3,
    };
    const lookupRef = vi.fn(async (ref: string) => ref === task.threadRef
      ? { ref, kind: "comment_thread", thread }
      : { ref, kind: "task", task: { id: task.ownerId, ref: task.ownerRef, title: task.ownerTitle, egregoreProjectId: "project" } });
    const listEntries = vi.fn(async () => ({ thread_id: thread.id, before: null, entries: [
      { id: "entry-1", ref: "TH-42#1", number: 1, thread_id: thread.id, kind: "note", body: "Original note." },
      { id: "entry-2", ref: "TH-42#2", number: 2, thread_id: thread.id, kind: "note", body: "Delivered earlier today.", source: "local_user", author: { type: "user", label: "Host" }, created_at: Date.now() },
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
    expect(within(card).getByText("Host")).toBeTruthy();
    expect(card.textContent).toMatch(/Original note[\s\S]*Delivered earlier today\./);
    expect(card.textContent).not.toMatch(/Thread closed/);
    expect(within(card).getByText("1 reply")).toBeTruthy();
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

function profile(name: string, initialNote = true) {
  const owner = { id: name + "-owner", ref: "T-7", title: name + " task", egregoreProjectId: "project" };
  const thread = {
    id: name + "-thread", ref: "TH-42", subject_kind: "task", subject_key: owner.id,
    subject_ref: owner.ref, subject: { kind: "task", v: 1, taskId: owner.id }, entry_count: initialNote ? 1 : 0,
  };
  let exists = true;
  const ownerResult = { ref: owner.ref, kind: "task", task: owner };
  const lookup = vi.fn(async (ref: string) => {
    if (ref === thread.ref) return { ref, kind: "comment_thread", thread };
    return exists && ref === owner.ref ? ownerResult : null;
  });
  const comments = initialNote ? [{ thread_id: thread.id, ref: "TH-42#1", number: 1, kind: "note", body: name + " note" }] : [];
  const entries = vi.fn(async () => ({ thread_id: thread.id, entries: [...comments], before: null }));
  const runtime = createTestRuntime({ projects: { lookupRef: lookup }, comments: { listEntries: entries } } as never);
  return {
    runtime, lookup, owner, ownerResult, thread, entries,
    remove() { exists = false; },
    append(body: string) {
      const number = ++thread.entry_count;
      comments.push({ thread_id: thread.id, ref: thread.ref + "#" + number, number, kind: "reply", body });
    },
  };
}

describe("mounted discussions follow stored changes", () => {
  beforeEach(async () => {
    const actual = await vi.importActual<typeof import("./discussionReference")>("./discussionReference");
    read.mockImplementation(actual.loadDiscussionReference);
    latest.mockImplementation(actual.loadDiscussionRecent);
  });

  it("retires an open peek and resolves its alias again when stable prose moves to a new runtime", async () => {
    const first = profile("first");
    const second = profile("second");
    const prose = <ReferenceText text="TH-42" />;
    const view = render(<LensRuntimeProvider runtime={first.runtime}>{prose}</LensRuntimeProvider>);
    hover(await screen.findByRole("button", { name: "TH-42" }));
    await screen.findByText("first note", {}, { timeout: 2000 });

    view.rerender(<LensRuntimeProvider runtime={second.runtime}>{prose}</LensRuntimeProvider>);
    expect(screen.queryByRole("tooltip")).toBeNull();
    hover(await screen.findByRole("button", { name: "TH-42" }));
    await screen.findByText("second note", {}, { timeout: 2000 });
    expect(second.lookup).toHaveBeenCalledWith("T-7");
  });

  it("discards an outstanding owner response after the board reports its deletion", async () => {
    const store = profile("removed");
    const lookup = store.lookup.getMockImplementation()!;
    let finish: (() => void) | undefined;
    store.lookup.mockImplementation(async ref => {
      if (ref !== store.owner.ref) return lookup(ref);
      store.lookup.mockImplementation(lookup);
      return new Promise(resolve => { finish = () => resolve(store.ownerResult); });
    });
    const view = render(<LensRuntimeProvider runtime={store.runtime}><ReferenceText text="TH-42" /></LensRuntimeProvider>);
    await waitFor(() => expect(finish).toBeDefined());
    store.remove();
    await act(async () => {
      window.dispatchEvent(new CustomEvent(LENS_ACTION_ITEMS_REFRESH_EVENT, { detail: { id: store.owner.id, deleted: true } }));
      finish!();
    });
    expect(screen.queryByRole("button")).toBeNull();
    await waitFor(() => expect(store.lookup.mock.calls.filter(([ref]) => ref === store.owner.ref)).toHaveLength(2));
    expect(view.container.textContent).toBe("TH-42");
  });

  it("shows a failed first-reply refresh as unavailable until a successful read returns the reply", async () => {
    const store = profile("initially empty", false);
    render(<LensRuntimeProvider runtime={store.runtime}><ReferenceText text="TH-42" /></LensRuntimeProvider>);
    hover(await screen.findByRole("button", { name: "TH-42" }));
    await screen.findByText("No comments yet.", {}, { timeout: 2000 });

    const publish = () => window.dispatchEvent(new CustomEvent(LENS_COMMENT_THREADS_REFRESH_EVENT, {
      detail: { change: "appended", subjectKind: "task", subjectKey: store.owner.id, threadId: store.thread.id },
    }));
    store.append("First reply.");
    store.entries.mockRejectedValueOnce(new Error("Entries unavailable"));
    await act(async () => { publish(); });
    expect(screen.queryByText("No comments yet.")).toBeNull();
    expect(screen.getByText("Latest comments unavailable.")).toBeTruthy();

    await act(async () => { publish(); });
    await screen.findByText("First reply.");
    expect(screen.queryByText("Latest comments unavailable.")).toBeNull();
  });

  it("rereads the changed discussion while its peek stays open, ignoring earlier responses", async () => {
    const store = profile("current");
    render(<LensRuntimeProvider runtime={store.runtime}><ReferenceText text="TH-42" /></LensRuntimeProvider>);
    hover(await screen.findByRole("button", { name: "TH-42" }));
    await screen.findByText("current note", {}, { timeout: 2000 });
    const publish = (threadId: string) => window.dispatchEvent(new CustomEvent(LENS_COMMENT_THREADS_REFRESH_EVENT, {
      detail: { change: "appended", subjectKind: "task", subjectKey: store.owner.id, threadId },
    }));
    store.append("Delayed reply.");
    await act(async () => { publish("another-thread"); });
    expect(store.entries).toHaveBeenCalledTimes(1);

    const delayedPage = await store.entries.getMockImplementation()!();
    let finish: (() => void) | undefined;
    store.entries.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(delayedPage); }));
    await act(async () => { publish(store.thread.id); });
    expect(finish).toBeDefined();
    store.append("Newest reply.");
    await act(async () => { publish(store.thread.id); });
    await screen.findByText("Newest reply.");
    await act(async () => { finish!(); });
    // The stale page (the note and the delayed reply) never replaces the newest read.
    expect(screen.queryByText("current note")).toBeNull();
    expect(screen.getByText("Delayed reply.")).toBeTruthy();
    expect(screen.getByText("Newest reply.")).toBeTruthy();
  });
});
