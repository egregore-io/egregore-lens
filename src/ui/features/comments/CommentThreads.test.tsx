// @vitest-environment jsdom
// CommentThreads through the REAL comments port, runtime bindings, AG-UI
// decoder and global bridge; the only fake is the backend behind
// `window.lensElectron` (fakeCommentsStore mirrors threads.py).
import { expectDiscussionMarkdown, markdownFollowup, discussionVerification } from "@/runtime/agui/__tests__/discussionMarkdown";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import * as domain from "@/runtime/implementations/tauriDomains";
import type { CommentEntry, PersistedActionItem } from "@/runtime/implementations/tauriDomains";
import {
  createFakeActionItemsBackend,
  domainActionItemsRuntime,
  domainCommentsRuntime,
} from "@/runtime/agui/__tests__/fakeActionItemsBackend";
import type { CommentsPort, CommentSubjectInput } from "@/ports/comments/CommentsPort";
import { createRuntimeCommentsPort } from "@/ports/comments/runtimeCommentsPort";
import { useGlobalAguiBridge } from "@/stores/session/sessions/runtime/useGlobalAguiBridge";
import { CommentThreads } from "./CommentThreads";
import { registerScopedReferenceKind } from "@/ui/features/references/references";
import { ReferenceScope } from "@/ui/features/references/ReferenceLink";
import { CommentRecipientSelection } from "./CommentThreadParts";
import { TaskDiscussionSummaries } from "./TaskDiscussionMark";
import { hasSeenTaskEntry } from "./taskDiscussionSeen";
import { identiconMark } from "@/ui/design/primitives";
import {
  KEPT_DRAFT_LABEL,
  NOT_SENT_MARKER,
  RELAY_PROVENANCE_LABEL,
  REPLY_DOOR_PROVENANCE_NOTE,
  REPLY_DOOR_TOOLTIP,
  STORE_DETAILS_LABEL,
  STORE_READ_ONLY_TEXT,
  STORE_UNAVAILABLE_TEXT,
  UNKNOWN_AUTHOR_NAME,
  UNRECOGNISED_SOURCE_TEXT,
} from "./commentFormat";
import { ReadOnlyCommentThreads } from "./ReadOnlyCommentThreads";

const backend = createFakeActionItemsBackend();

/** A stored task row (only what the comments backend reads: id, ref, project). */
function task(id: string, ref: string, title = id): PersistedActionItem {
  return { id, ref, title, egregoreProjectId: "p1", createdAt: 1, updatedAt: 1, metadata: {} } as unknown as PersistedActionItem;
}

const subjectA: CommentSubjectInput = { kind: "task", taskId: "a1", alias: "T-1", title: "Plan release" };
const subjectB: CommentSubjectInput = { kind: "task", taskId: "b1", alias: "T-2", title: "Write notes" };

function Bridge({ children }: { children?: ReactNode }) {
  useGlobalAguiBridge();
  return <>{children}</>;
}

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function openThreadWith(taskId: string, bodies: string[]) {
  const thread = await domain.openCommentThread({ kind: "task", v: 1, taskId });
  for (const body of bodies) await domain.appendComment(thread.id, { kind: "note", body });
  return thread;
}

function panel(name = "Comments") {
  return screen.getByRole("region", { name });
}

function threadCard(alias: string, scope: HTMLElement = document.body) {
  return within(scope).getByRole("article", { name: `Comment thread ${alias}` });
}

const GHOST: CommentSubjectInput = { kind: "task", taskId: "ghost", alias: "T-9", title: "Ghost" };
/** Write on a ticket that somebody deletes while its panel is open. */
async function writeToGhost(text: string) {
  backend.table.set("ghost", task("ghost", "T-9", "Ghost"));
  const view = render(<CommentThreads subject={GHOST} />);
  const box = await screen.findByRole("textbox", { name: "Start a comment thread" });
  await flush();
  fireEvent.change(box, { target: { value: text } });
  backend.table.delete("ghost");
  fireEvent.click(screen.getByRole("button", { name: "Send first comment of a new comment thread" }));
  return view;
}

/** The shared store asks the Board who owns the discussion. It reads only. */
const BOARD_READS = new Set(["board.item_get", "board.columns_list", "projects.action_columns_list"]);
/** Lens writes its own log on a timer, which may fall into any test. */
const notLog = (command: string) => !command.startsWith("logs.");
function commandsSince(start: number) {
  return backend.state.calls.slice(start).map((call) => call.command);
}

const WRITE_VERBS = /^comments\.(thread_open|entry_append|thread_close|thread_reopen|recipient_add|recipient_remove)$/;

function writesSince(start: number) {
  return commandsSince(start).filter((command) => WRITE_VERBS.test(command));
}

/** A change event for subject a1, as the bridge would deliver it. */
function refreshA1() {
  act(() => {
    window.dispatchEvent(
      new CustomEvent("lens:comment-threads-refresh", {
        detail: { threadId: null, subjectKind: "task", subjectKey: "a1", change: "appended" },
      }),
    );
  });
}

const REFUSED_REASON = "unknown comment schema; PRAGMA foreign_keys must be off, so it cannot be proven";

beforeEach(() => {
  // An active window, as a browser reports it (jsdom's hasFocus() reads
  // whether an element holds focus instead); inactive-window tests flip it.
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  backend.reset();
  window.localStorage.clear();
  backend.install();
  installLensRuntime(
    createTestRuntime({
      actionItems: domainActionItemsRuntime(),
      comments: domainCommentsRuntime(),
    }),
  );
  backend.table.set("a1", task("a1", "T-1", "Plan release"));
  backend.table.set("b1", task("b1", "T-2", "Write notes"));
});

afterEach(async () => {
  backend.comments.reset();
  cleanup();
  await flush();
  delete window.lensElectron;
  vi.restoreAllMocks();
});

describe("CommentThreads: subject and threads", () => {
  it("renders the Builder verification table and referenced follow-up in ticket Discussion", async () => {
    await openThreadWith("a1", [discussionVerification, markdownFollowup]);
    render(<CommentThreads subject={subjectA} label="Ticket Discussion" presentation="discussion" />);
    const panel = screen.getByRole("region", { name: "Ticket Discussion" });
    const thread = await within(panel).findByRole("article", { name: "Comment thread TH-1" });
    fireEvent.click(thread.querySelector("summary")!);
    expect(thread.querySelector("details")?.open).toBe(true);
    await expectDiscussionMarkdown(thread);
  });

  it("shows a task subject's alias and title, and a file range's path, lines and quote", async () => {
    render(
      <>
        <CommentThreads subject={subjectA} label="Task comments" />
        <CommentThreads
          label="File comments"
          subject={{
            kind: "file_range",
            projectId: "p1",
            path: "docs/plan.md",
            range: { startLine: 12, endLine: 18 },
            quote: "Ship the storage first.",
          }}
        />
      </>,
    );
    const taskChip = within(panel("Task comments")).getByLabelText("Comment subject");
    expect(taskChip.textContent).toContain("T-1");
    expect(taskChip.textContent).toContain("Plan release");
    const fileChip = within(panel("File comments")).getByLabelText("Comment subject");
    expect(fileChip.textContent).toContain("docs/plan.md");
    expect(fileChip.textContent).toContain("Lines 12-18");
    expect(fileChip.textContent).toContain("Ship the storage first.");
    await flush();
    // Showing a file range reads nothing but its threads.
    expect(backend.state.calls.every((call) => call.command.startsWith("comments.") || BOARD_READS.has(call.command))).toBe(true);
  });

  it("expands open threads, folds closed ones, and renders aliases in order", async () => {
    const closed = await openThreadWith("a1", ["Old point"]);
    await domain.closeCommentThread(closed.id);
    await openThreadWith("a1", ["First", "Second"]);
    render(<CommentThreads subject={subjectA} />);

    const open = await waitFor(() => threadCard("TH-2"));
    const entries = within(open).getAllByRole("listitem").filter((node) => node.matches(".lens-comments-entry"));
    expect(entries.map((node) => node.getAttribute("aria-label"))).toEqual(["Comment TH-2#1", "Comment TH-2#2"]);
    expect(within(open).getByRole("button", { name: "Copy comment thread alias TH-2" })).toBeTruthy();
    expect(within(open).getByRole("textbox", { name: "Comment on TH-2" })).toBeTruthy();

    const folded = threadCard("TH-1");
    expect(folded.querySelector("details")?.hasAttribute("open")).toBe(false);
    expect(within(folded).queryByRole("textbox")).toBeNull();
    expect(within(folded).getByRole("button", { name: "Reopen comment thread TH-1" })).toBeTruthy();
  });

  it("copies a thread alias", async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    await openThreadWith("a1", ["Hi"]);
    render(<CommentThreads subject={subjectA} />);
    fireEvent.click(await screen.findByRole("button", { name: "Copy comment thread alias TH-1" }));
    await flush();
    expect(writeText).toHaveBeenCalledWith("TH-1");
    expect(screen.getByText("Copied")).toBeTruthy();
  });
});

describe("Compact discussion", () => {
  it("marks a task seen only when its discussion comes into view in the focused window", async () => {
    const thread = await openThreadWith("a1", ["Offscreen reply"]);
    const { entries } = await domain.listCommentEntries(thread.id);
    let setVisible: (visible: boolean) => void = () => {};
    class Observer {
      constructor(report: (entries: { isIntersecting: boolean }[]) => void) {
        setVisible = (visible) => report([{ isIntersecting: visible }]);
      }
      observe() {}
      disconnect() {}
    }
    vi.stubGlobal("IntersectionObserver", Observer);
    try {
      render(<CommentThreads subject={subjectA} presentation="discussion" />);
      await screen.findByText("Offscreen reply", { selector: "summary span" });
      expect(hasSeenTaskEntry("a1", entries[0].id)).toBe(false);
      setVisible(true);
      expect(hasSeenTaskEntry("a1", entries[0].id)).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("folds history into a preview and keeps one live composer across threads", async () => {
    await openThreadWith("a1", ["Earlier", "Latest in the first thread"]);
    await openThreadWith("a1", ["Another topic"]);
    render(<CommentThreads subject={subjectA} presentation="discussion" />);
    const preview = await screen.findByText("Latest in the first thread", { selector: "summary span" });
    const fold = preview.closest("details")!;
    expect(fold.open).toBe(false);
    expect(fold.querySelector("summary")?.textContent).toContain("Discuss · 2");
    expect(screen.getAllByRole("textbox")).toHaveLength(1);
    expect(screen.getByRole("textbox", { name: "Comment on TH-2" })).toBeTruthy();
    fireEvent.click(fold.querySelector("summary")!);
    expect(fold.open).toBe(true);
    expect(within(fold).getByText("Earlier")).toBeTruthy();
    fireEvent.click(within(fold).getByRole("button", { name: "Reply to TH-1" }));
    const box = screen.getByRole("textbox", { name: "Comment on TH-1" });
    fireEvent.change(box, { target: { value: "On the first topic" } });
    fireEvent.click(screen.getByRole("button", { name: "Save comment" }));
    await waitFor(() => expect(within(fold).getByRole("listitem", { name: "Comment TH-1#3" })).toBeTruthy());
  });

  it("closes and reopens from the folded discussion header without losing history or the draft", async () => {
    const thread = await openThreadWith("a1", ["Original", "Resolved"]);
    render(<CommentThreads subject={subjectA} presentation="discussion" />);
    const box = await screen.findByRole("textbox", { name: "Comment on TH-1" });
    fireEvent.change(box, { target: { value: "Follow up" } });
    const card = box.closest("article")!;
    let fold = card.querySelector("details")!;
    const close = within(card).getByRole("button", { name: "Close comment thread" });
    expect(close.closest("details")).toBeNull();
    expect(close.textContent).toBe("");
    const start = backend.state.calls.length;
    expect(fold.open).toBe(false);
    fireEvent.click(close);
    fireEvent.click(await screen.findByRole("button", { name: "Resolved 1" }));
    const reopen = await screen.findByRole("button", { name: "Reopen comment thread" });
    expect(reopen.textContent).toBe("Reopen");
    expect(reopen.closest("details")).toBeNull();
    const ended = reopen.closest("article")!;
    fold = ended.querySelector("details")!;
    expect(fold.open).toBe(false);
    expect(fold.querySelector('summary .lens-comments-state[data-state="closed"]')?.textContent).toBe("Closed");
    expect(screen.queryByRole("textbox")).toBeNull();
    fireEvent.click(fold.querySelector("summary")!);
    expect(fold.open).toBe(true);
    expect(within(fold).getByText("Original")).toBeTruthy();
    fireEvent.click(reopen);
    expect((await screen.findByRole("textbox") as HTMLTextAreaElement).value).toBe("Follow up");
    expect(writesSince(start)).toEqual(["comments.thread_close", "comments.thread_reopen"]);
    const writes = backend.state.calls.slice(start).filter(({ command }) => WRITE_VERBS.test(command));
    expect(writes.map(({ args }) => args)).toEqual([{ thread_id: thread.id }, { thread_id: thread.id }]);
  });

  it("starts a separate discussion only when explicitly requested after closing", async () => {
    const thread = await openThreadWith("a1", ["Resolved"]);
    await domain.closeCommentThread(thread.id);
    render(<CommentThreads subject={subjectA} presentation="discussion" />);
    fireEvent.click(await screen.findByRole("button", { name: "New comment thread" }));
    const box = screen.getByPlaceholderText("Write a comment");
    fireEvent.change(box, { target: { value: "Next topic" } });
    fireEvent.click(screen.getByRole("button", { name: "Save comment" }));
    await screen.findByRole("textbox", { name: "Comment on TH-2" });
    expect((await domain.listCommentThreads({ subject: { kind: "task", taskId: "a1" } })).threads).toHaveLength(2);
  });

  it("opens the chosen discussion even when its entry is on an older page", async () => {
    const chosen = await openThreadWith("a1", ["Selected discussion"]);
    for (let index = 0; index < 10; index++) await openThreadWith("a1", ["Newer discussion"]);
    const port = createRuntimeCommentsPort(domainCommentsRuntime());
    const list = port.listThreads;
    let release!: () => void;
    const olderPage = new Promise<void>((resolve) => { release = resolve; });
    const loading = vi.spyOn(port, "listThreads").mockImplementation(async (subject, options) => {
      if (options?.olderThan != null) await olderPage;
      return list(subject, options);
    });
    render(
      <TaskDiscussionSummaries tasks={[]} initialCommentThread={{ taskId: "a1", threadId: chosen.id }}>
        <TaskDiscussionSummaries tasks={[]}>
          <CommentThreads port={port} subject={subjectA} presentation="discussion" />
        </TaskDiscussionSummaries>
      </TaskDiscussionSummaries>,
    );
    await waitFor(() => expect(loading.mock.calls.some(([, options]) => options?.olderThan != null)).toBe(true));
    expect(screen.queryByRole("textbox")).toBeNull();
    await act(async () => release());
    const selected = await screen.findByRole("article", { name: "Comment thread TH-1" });
    expect(selected.querySelector("details")?.open).toBe(true);
    expect(within(selected).getByRole("textbox", { name: "Comment on TH-1" })).toBeTruthy();
    expect(document.querySelectorAll("details[open]")).toHaveLength(1);
  });

  it("leaves the next older page to an explicit retry after a failed project handoff read", async () => {
    const chosen = await openThreadWith("a1", ["Earlier discussion"]);
    for (let index = 0; index < 10; index++) await openThreadWith("a1", ["Later discussion"]);
    const port = createRuntimeCommentsPort(domainCommentsRuntime());
    const list = port.listThreads;
    let olderReads = 0;
    vi.spyOn(port, "listThreads").mockImplementation(async (subject, options) => {
      if (options?.olderThan != null && ++olderReads === 1) throw new Error("Page unavailable");
      return list(subject, options);
    });
    render(
      <TaskDiscussionSummaries tasks={[]} initialCommentThread={{ taskId: "a1", threadId: chosen.id }}>
        <CommentThreads port={port} subject={subjectA} presentation="discussion" />
      </TaskDiscussionSummaries>,
    );
    await screen.findByText("Could not load older comment threads.");
    await flush();
    expect(olderReads).toBe(1);
    expect(screen.queryByRole("textbox")).toBeNull();
    // Something changed elsewhere: read again, but do not page on by itself.
    refreshA1();
    await flush();
    expect(olderReads).toBe(1);
    fireEvent.click(screen.getByRole("button", { name: "Show older comment threads" }));
    const detail = await screen.findByRole("article", { name: "Comment thread TH-1" });
    expect(detail.querySelector("details")?.open).toBe(true);
    expect(olderReads).toBe(2);
  });
});

describe("CommentThreads: live updates", () => {
  it("refreshes an open thread when another surface appends, through the real change-event path", async () => {
    const thread = await openThreadWith("a1", ["Mine"]);
    render(
      <Bridge>
        <CommentThreads subject={subjectA} />
      </Bridge>,
    );
    await waitFor(() => expect(within(threadCard("TH-1")).getByText("Mine")).toBeTruthy());

    await act(async () => {
      await domain.appendComment(thread.id, { kind: "note", body: "From another window" });
    });

    await waitFor(() =>
      expect(within(threadCard("TH-1")).getByText("From another window")).toBeTruthy(),
    );
  });

  it("keeps the text being typed through a refresh", async () => {
    const thread = await openThreadWith("a1", ["Mine"]);
    render(
      <Bridge>
        <CommentThreads subject={subjectA} />
      </Bridge>,
    );
    const box = await screen.findByRole("textbox", { name: "Comment on TH-1" });
    fireEvent.change(box, { target: { value: "Half a thought" } });

    await act(async () => {
      await domain.appendComment(thread.id, { kind: "note", body: "Arrived meanwhile" });
    });
    await waitFor(() => expect(screen.getByText("Arrived meanwhile")).toBeTruthy());
    expect((screen.getByRole("textbox", { name: "Comment on TH-1" }) as HTMLTextAreaElement).value).toBe(
      "Half a thought",
    );
  });

  it("never mixes two panels on different subjects", async () => {
    await openThreadWith("a1", ["About A"]);
    const threadB = await openThreadWith("b1", ["About B"]);
    render(
      <Bridge>
        <CommentThreads subject={subjectA} label="A comments" />
        <CommentThreads subject={subjectB} label="B comments" />
      </Bridge>,
    );
    const a = panel("A comments");
    const b = panel("B comments");
    await waitFor(() => expect(within(a).getByText("About A")).toBeTruthy());
    await waitFor(() => expect(within(b).getByText("About B")).toBeTruthy());
    expect(within(a).queryByText("About B")).toBeNull();
    expect(within(b).queryByText("About A")).toBeNull();

    fireEvent.change(within(a).getByRole("textbox", { name: "Comment on TH-1" }), {
      target: { value: "Draft for A" },
    });
    expect((within(b).getByRole("textbox", { name: "Comment on TH-2" }) as HTMLTextAreaElement).value).toBe("");

    await act(async () => {
      await domain.appendComment(threadB.id, { kind: "note", body: "B again" });
    });
    await waitFor(() => expect(within(b).getByText("B again")).toBeTruthy());
    expect(within(a).queryByText("B again")).toBeNull();
    expect((within(a).getByRole("textbox", { name: "Comment on TH-1" }) as HTMLTextAreaElement).value).toBe(
      "Draft for A",
    );
  });

  it("keeps each thread's draft to itself and drops a page answered for a previous subject", async () => {
    await openThreadWith("a1", ["A one"]);
    await openThreadWith("a1", ["A two"]);
    await openThreadWith("b1", ["B one"]);
    const view = render(<CommentThreads subject={subjectA} />);
    const first = await screen.findByRole("textbox", { name: "Comment on TH-1" });
    fireEvent.change(first, { target: { value: "Only for TH-1" } });
    expect((screen.getByRole("textbox", { name: "Comment on TH-2" }) as HTMLTextAreaElement).value).toBe("");

    // A read for A is held; the panel moves to B before it answers.
    backend.comments.hold("comments.threads_list");
    act(() => {
      window.dispatchEvent(
        new CustomEvent("lens:comment-threads-refresh", {
          detail: { threadId: null, subjectKind: "task", subjectKey: "a1", change: "appended" },
        }),
      );
    });
    await flush();
    view.rerender(<CommentThreads subject={subjectB} />);
    await flush();
    expect(backend.comments.heldCount("comments.threads_list")).toBe(2);
    backend.comments.stopHolding("comments.threads_list");
    // Answer the newest (B) first, then the stale read for A.
    await act(async () => {
      backend.comments.releaseNewest("comments.threads_list");
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await waitFor(() => expect(screen.getByText("B one")).toBeTruthy());
    await act(async () => {
      backend.comments.releaseNewest("comments.threads_list");
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await flush();
    expect(screen.getByText("B one")).toBeTruthy();
    expect(screen.queryByText("A one")).toBeNull();
    expect(screen.queryByText("A two")).toBeNull();
    expect(screen.queryByDisplayValue("Only for TH-1")).toBeNull();

    // Back on A, its draft is still there.
    view.rerender(<CommentThreads subject={subjectA} />);
    await waitFor(() =>
      expect((screen.getByRole("textbox", { name: "Comment on TH-1" }) as HTMLTextAreaElement).value).toBe(
        "Only for TH-1",
      ),
    );
  });
});

describe("CommentThreads: drafts across subjects", () => {
  it("keeps a new-thread draft with its subject when one panel switches subjects", async () => {
    const view = render(<CommentThreads subject={subjectA} />);
    fireEvent.change(await screen.findByRole("textbox", { name: "Start a comment thread" }), {
      target: { value: "Idea for A" },
    });
    view.rerender(<CommentThreads subject={subjectB} />);
    await waitFor(() =>
      expect((screen.getByRole("textbox", { name: "Start a comment thread" }) as HTMLTextAreaElement).value).toBe(""),
    );
    view.rerender(<CommentThreads subject={subjectA} />);
    await waitFor(() =>
      expect((screen.getByRole("textbox", { name: "Start a comment thread" }) as HTMLTextAreaElement).value).toBe(
        "Idea for A",
      ),
    );
  });
});

describe("CommentThreads: writing", () => {
  it("saves a comment with Ctrl+Enter, says it is saved and not sent, and calls no send verb", async () => {
    await openThreadWith("a1", []);
    render(<CommentThreads subject={subjectA} />);
    const box = await screen.findByRole("textbox", { name: "Comment on TH-1" });
    const before = backend.state.calls.length;
    fireEvent.change(box, { target: { value: "Please check the totals" } });
    fireEvent.keyDown(box, { key: "Enter", ctrlKey: true });

    const card = threadCard("TH-1");
    await waitFor(() => expect(within(card).getByText("Please check the totals")).toBeTruthy());
    expect(within(card).getByTitle("Saved here. Not sent to an agent yet.")).toBeTruthy();
    expect(within(card).getByText("Saved as TH-1#1. Not sent to an agent yet.")).toBeTruthy();
    expect((within(card).getByRole("textbox") as HTMLTextAreaElement).value).toBe("");
    expect(card.textContent).not.toMatch(/\bdelivered\b/i);

    const commands = commandsSince(before).filter((command) => !BOARD_READS.has(command));
    expect(commands).toContain("comments.entry_append");
    expect(commands.every((command) => command.startsWith("comments."))).toBe(true);
    expect(commands.filter((command) => /send|admit|relay|receipt|deliver/.test(command))).toEqual([]);
    expect(backend.state.calls.find((call) => call.command === "comments.entry_append")?.args).toEqual({
      thread_id: "thread-1",
      kind: "note",
      body: "Please check the totals",
    });
  });

  it("shows the backend's refusal when the thread was closed elsewhere, and keeps the text", async () => {
    const thread = await openThreadWith("a1", ["Open for now"]);
    render(<CommentThreads subject={subjectA} />);
    const box = await screen.findByRole("textbox", { name: "Comment on TH-1" });
    // Closed by another writer; no change event reaches this panel.
    await domain.closeCommentThread(thread.id);
    fireEvent.change(box, { target: { value: "Too late?" } });
    fireEvent.click(screen.getByRole("button", { name: "Send comment on TH-1" }));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Not saved: this comment thread is closed. Reopen it to add a comment.");
    // The store's own words follow. Whether they name a row is the store's affair.
    expect(alert.textContent).toMatch(/Reopen it to add a comment\..*is closed/);
    // The panel learns the thread is closed: no composer, and Reopen keeps the text.
    await waitFor(() => expect(threadCard("TH-1").getAttribute("data-state")).toBe("closed"));
    expect(screen.queryByRole("textbox", { name: "Comment on TH-1" })).toBeNull();

    const before = backend.state.calls.length;
    fireEvent.click(screen.getByRole("button", { name: "Reopen comment thread TH-1" }));
    const reopened = await screen.findByRole("textbox", { name: "Comment on TH-1" });
    expect((reopened as HTMLTextAreaElement).value).toBe("Too late?");
    await flush();
    // Reopening sends and queues nothing.
    const commands = commandsSince(before);
    expect(commands).toContain("comments.thread_reopen");
    expect(commands).not.toContain("comments.entry_append");
    expect(backend.comments.threads.get(thread.id)?.entries).toHaveLength(1);
  });

  it("closes a thread and starts a new one after it", async () => {
    await openThreadWith("a1", ["Round one"]);
    render(<CommentThreads subject={subjectA} />);
    fireEvent.click(await screen.findByRole("button", { name: "Close comment thread TH-1" }));
    await waitFor(() => expect(threadCard("TH-1").getAttribute("data-state")).toBe("closed"));
    expect(screen.queryByRole("textbox", { name: "Comment on TH-1" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "New comment thread" }));
    const box = screen.getByRole("textbox", { name: "First comment of a new comment thread" });
    await waitFor(() => expect(document.activeElement).toBe(box));
    fireEvent.change(box, { target: { value: "Round two" } });
    fireEvent.click(screen.getByRole("button", { name: "Send first comment of a new comment thread" }));

    const fresh = await waitFor(() => threadCard("TH-2"));
    await waitFor(() => expect(within(fresh).getByText("Round two")).toBeTruthy());
    expect(fresh.getAttribute("data-state")).toBe("open");
    expect(threadCard("TH-1").getAttribute("data-state")).toBe("closed");
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Comment on TH-2" })),
    );
  });

  it("starts the first thread from the empty panel", async () => {
    render(<CommentThreads subject={subjectA} />);
    const box = await screen.findByRole("textbox", { name: "Start a comment thread" });
    fireEvent.change(box, { target: { value: "Kick off" } });
    fireEvent.click(screen.getByRole("button", { name: "Send first comment of a new comment thread" }));
    await waitFor(() => expect(within(threadCard("TH-1")).getByText("Kick off")).toBeTruthy());
    expect(backend.state.calls.find((call) => call.command === "comments.thread_open")?.args).toEqual({
      subject: { kind: "task", v: 1, taskId: "a1" },
    });
  });

  it("renders a comment body as text, never as HTML", async () => {
    const hostile = '<img src="x" onerror="window.__commentXss = 1"> <b>bold</b>';
    await openThreadWith("a1", [hostile]);
    const view = render(<CommentThreads subject={subjectA} />);
    await waitFor(() => expect(screen.getByText(hostile)).toBeTruthy());
    expect(view.container.querySelector("img")).toBeNull();
    expect(view.container.querySelector("b")).toBeNull();
    expect((window as unknown as { __commentXss?: number }).__commentXss).toBeUndefined();
  });
});

describe("CommentThreads: provenance, recipients and receipts", () => {
  it.each(["full", "card"] as const)("does not let a reference plugin claim author names and avatars in %s discussion", async (presentation) => {
    const get = vi.fn(async () => ({
      project: { id: "p1" },
      runtime_links: [{ project_id: "p1", provider_id: "test", kind: "agent", source: "g", target_id: "a_peer" }],
    }));
    installLensRuntime(createTestRuntime({
      actionItems: domainActionItemsRuntime(), comments: domainCommentsRuntime(), projects: { get },
    } as never));
    const open = vi.fn((_params: Readonly<Record<string, unknown>>) => true);
    const dispose = registerScopedReferenceKind({
      id: "test/agent", grammar: { type: "sigil-name", sigil: "@" },
      provider: {
        index: (scope) => scope.projectId === "p1" && scope.links?.some((link) => link.targetId === "a_peer")
          ? new Map([["peer", { id: "a_peer", label: "peer" }]]) : null,
        confirm: (_name, entry) => ({ agentId: entry.id }),
      },
      open,
    });
    try {
      const thread = await openThreadWith("a1", []);
      backend.comments.relayEntry(thread.id, { body: "Done", author: { type: "agent", id: "a_peer", label: "peer" } });
      render(<CommentThreads subject={subjectA} presentation={presentation} />);
      const row = await screen.findByRole("listitem", { name: "Comment TH-1#1" });
      await act(async () => undefined);
      fireEvent.click(within(row).getByText("peer"));
      fireEvent.click(row.querySelector(".lens-comments-avatar")!);
      expect(open).not.toHaveBeenCalled();
      expect(within(row).queryByRole("button", { name: "Open peer’s lane" })).toBeNull();
    } finally {
      dispose();
    }
  });

  it("a reference plugin cannot open a selected project recipient without an official Fleet seat", () => {
    const open = vi.fn((_params: Readonly<Record<string, unknown>>) => true);
    const dispose = registerScopedReferenceKind({
      id: "test/agent", grammar: { type: "sigil-name", sigil: "@" },
      provider: {
        index: (scope) => scope.links?.some((link) => link.targetId === "a_new")
          ? new Map([["peer", { id: "a_new", label: "peer" }]]) : null,
        confirm: (_name, entry) => ({ agentId: entry.id }),
      },
      open,
    });
    try {
      const identity = { kind: "agent", source: "g", projectId: "p1" };
      const recipient = { ...identity, id: "r1", label: "peer", removed: false };
      render(
        <ReferenceScope value={{ projectId: "p1", links: [{ ...identity, targetId: "a_new", provider: "test" }] }}>
          <CommentRecipientSelection recipients={[
            { ...recipient, targetId: "a_old" },
            { ...recipient, id: "r2", targetId: "a_new" },
          ]} error={null} />
        </ReferenceScope>,
      );
      const group = screen.getByRole("group", { name: "Selected recipients" });
      const chips = Array.from(group.querySelectorAll<HTMLElement>(".lens-chip"));
      expect(chips).toHaveLength(2);
      expect(chips.map((chip) => chip.getAttribute("title"))).toEqual(["peer", "peer"]);
      for (const chip of chips) {
        fireEvent.click(chip);
      }
      expect(open).not.toHaveBeenCalled();
    } finally {
      dispose();
    }
  });

  it("shows a script reply with its chosen name and local provenance", async () => {
    const thread = await openThreadWith("a1", ["Please review"]);
    backend.comments.storeEntry(thread.id, {
      kind: "reply", source: "local_script", body: "Looks good",
      author: { type: "agent", label: "triage", id: "triage" },
    });
    render(<CommentThreads subject={subjectA} />);
    const row = await screen.findByRole("listitem", { name: "Comment TH-1#2" });
    expect(within(row).getByText("triage")).toBeTruthy();
    expect(within(row).getByRole("button", { name: "Posted with the comment thread reply script" })).toBeTruthy();
    expect(within(row).queryByRole("button", { name: RELAY_PROVENANCE_LABEL })).toBeNull();
  });

  it("distinguishes a relayed comment from a local user comment", async () => {
    const thread = await openThreadWith("a1", []);
    backend.comments.relayEntry(thread.id, {
      body: "Done on my side",
      author: { type: "agent", id: "peer", label: "Peer" },
    });
    backend.comments.storeEntry(thread.id, {
      body: "Pretending",
      author: { type: "agent", id: "mallory", label: "Mallory" },
    });
    render(<CommentThreads subject={subjectA} />);
    const relayed = await screen.findByRole("listitem", { name: "Comment TH-1#1" });
    const local = screen.getByRole("listitem", { name: "Comment TH-1#2" });
    expect(relayed.getAttribute("data-author")).toBe("agent");
    expect(within(relayed).getByRole("button", { name: RELAY_PROVENANCE_LABEL })).toBeTruthy();
    expect(within(relayed).queryByTitle("Saved here. Not sent to an agent yet.")).toBeNull();
    expect(local.getAttribute("data-author")).toBe("user");
    expect(within(local).queryByRole("button", { name: RELAY_PROVENANCE_LABEL })).toBeNull();
    expect(within(local).getByTitle("Saved here. Not sent to an agent yet.")).toBeTruthy();
  });

  it("shows a door reply for its recipient via the Lens reply command, with an expandable provenance note", async () => {
    const thread = await openThreadWith("a1", ["Can you check the totals?"]);
    const asked = backend.comments.threads.get(thread.id)!.entries[0];
    backend.comments.replyDoorEntry(thread.id, {
      body: "Checked, they add up",
      author: { type: "agent", id: "peer", label: "Peer" },
      replyTo: asked.id,
      capabilityId: "capability-secret-9",
    });
    const view = render(<CommentThreads subject={subjectA} />);
    const row = await screen.findByRole("listitem", { name: "Comment TH-1#2" });
    expect(row.getAttribute("data-author")).toBe("reply_door");
    expect(within(row).queryByText("Reply for Peer via Lens reply command")).toBeNull();
    expect(within(row).getByText("Checked, they add up")).toBeTruthy();

    // The note is behind a real, focusable button that opens a controlled popover.
    const toggle = within(row).getByRole("button", { name: "Reply for Peer via Lens reply command" });
    expect(toggle.tagName).toBe("BUTTON");
    expect(toggle.getAttribute("type")).toBe("button");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText(REPLY_DOOR_PROVENANCE_NOTE)).toBeNull();
    act(() => toggle.focus());
    expect(document.activeElement).toBe(toggle);
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    const note = await waitFor(() => {
      const node = document.getElementById(toggle.getAttribute("aria-controls") ?? "");
      expect(node).not.toBeNull();
      return node!;
    });
    expect(row.contains(note)).toBe(false);
    expect(note.textContent).toContain(REPLY_DOOR_PROVENANCE_NOTE);
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    await waitFor(() => expect(toggle.getAttribute("aria-expanded")).toBe("false"));
    expect(screen.queryByText(REPLY_DOOR_PROVENANCE_NOTE)).toBeNull();

    // Neither the user nor an agent, never verified, and no delivery marker.
    const head = row.querySelector(".lens-comments-entry-head")!;
    expect(head.textContent).not.toMatch(/\buser\b|\bagent\b|via relay|verified|authenticated/i);
    expect(row.textContent).not.toMatch(/\bUser\b|\bAgent\b|Agent, via relay|verified|authenticated/);
    expect(within(row).queryByText(NOT_SENT_MARKER)).toBeNull();
    // The capability id is a reference, never shown or put in the markup.
    expect(view.container.innerHTML).not.toContain("capability-secret-9");
    expect(document.body.innerHTML).not.toContain("capability-secret");
  });

  it("shows an unknown source or malformed door evidence as unrecognised, never as the user or an agent", async () => {
    const thread = await openThreadWith("a1", ["Question"]);
    const asked = backend.comments.threads.get(thread.id)!.entries[0];
    backend.comments.storeEntry(thread.id, {
      body: "From somewhere else",
      source: "imported" as unknown as CommentEntry["source"],
      author: { type: "user", id: "user", label: "User" },
    });
    backend.comments.storeEntry(thread.id, {
      body: "Door without its key",
      kind: "reply",
      source: "local_reply_door",
      author: { type: "agent", id: "mallory", label: "Mallory" },
      reply_to_entry_id: asked.id,
    });
    render(<CommentThreads subject={subjectA} />);
    for (const alias of ["TH-1#2", "TH-1#3"]) {
      const row = await screen.findByRole("listitem", { name: `Comment ${alias}` });
      expect(row.getAttribute("data-author")).toBe("unrecognised");
      expect(within(row).getByRole("button", { name: UNRECOGNISED_SOURCE_TEXT })).toBeTruthy();
      expect(within(row).getByText(UNKNOWN_AUTHOR_NAME)).toBeTruthy();
      const head = row.querySelector(".lens-comments-entry-head")!;
      expect(head.textContent).not.toMatch(/\bUser\b|\bAgent\b|Mallory|via relay|reply command/);
      expect(within(row).queryByText(NOT_SENT_MARKER)).toBeNull();
      expect(within(row).queryByRole("button", { name: /via Lens reply command/ })).toBeNull();
    }
  });

  it("shows recipients as the thread's selection only, with no picker", async () => {
    const targetId = "a_s_2222222200025865b5f9a91c2944b4f4";
    const thread = await openThreadWith("a1", ["Hello"]);
    await domain.addCommentRecipient(thread.id, {
      project_id: "p1",
      kind: "nexus-agent",
      source: "http://127.0.0.1:8765",
      target_id: targetId,
    });
    render(<CommentThreads subject={subjectA} />);
    const card = await waitFor(() => threadCard("TH-1"));
    const recipients = await within(card).findByRole("group", { name: "Selected recipients" });
    const chip = recipients.querySelector<HTMLElement>(".lens-chip")!;
    expect(chip).toBeTruthy();
    expect(chip.textContent).toBe("Agent");
    expect(chip.getAttribute("title")).toBe("Agent");
    expect(within(card).queryByTitle(targetId)).toBeNull();
    expect(identiconFill(chip)).toBe(identiconMark(targetId).color);
    expect(card.textContent).not.toContain(targetId);
    expect(card.textContent).not.toContain("nexus-agent");
    expect(within(card).queryByRole("combobox")).toBeNull();
    expect(within(card).queryByRole("button", { name: /recipient/i })).toBeNull();
    // The selection does not make an unsent comment look sent.
    expect(within(card).getByTitle("Saved here. Not sent to an agent yet.")).toBeTruthy();
  });

  it("words receipts as recorded and never shows an unknown state as sent", async () => {
    const thread = await openThreadWith("a1", ["Ping"]);
    const entryId = backend.comments.threads.get(thread.id)!.entries[0].id;
    backend.comments.admit(entryId, [
      { target: "peer", state: "unknown" },
      { target: "bot", state: "unrecognised" },
      { target: "analyst", state: null },
    ]);
    render(<CommentThreads subject={subjectA} />);
    const records = await screen.findByRole("list", { name: "Delivery records for TH-1#1" });
    expect(Array.from(records.querySelectorAll("li")).map((node) => node.textContent)).toEqual([
      "On its way to Agent. Lens is asking Nexus.",
      "On its way to Agent. Lens is asking Nexus.",
      "On its way to Agent. Lens is asking Nexus.",
    ]);
    expect(records.textContent).not.toMatch(/delivered|: sent|sent to/i);
  });
});

describe("CommentThreads: pagination", () => {
  it("pages older comments and older threads by cursor", async () => {
    const bodies = Array.from({ length: 25 }, (_, index) => `Comment ${index + 1}`);
    await openThreadWith("a1", bodies);
    for (let index = 0; index < 11; index += 1) await openThreadWith("a1", [`Thread ${index + 2}`]);
    render(<CommentThreads subject={subjectA} />);

    await waitFor(() => expect(screen.getAllByRole("article")).toHaveLength(10));
    fireEvent.click(screen.getByRole("button", { name: "Show older comment threads" }));
    await waitFor(() => expect(screen.getAllByRole("article")).toHaveLength(12));
    expect(screen.queryByRole("button", { name: "Show older comment threads" })).toBeNull();

    const oldest = threadCard("TH-1");
    expect(within(oldest).queryByText("Comment 5")).toBeNull();
    expect(within(oldest).getByText("Comment 6")).toBeTruthy();
    fireEvent.click(within(oldest).getByRole("button", { name: "Show earlier comments" }));
    await waitFor(() => expect(within(oldest).getByText("Comment 1")).toBeTruthy());
    const labels = Array.from(oldest.querySelectorAll(".lens-comments-entry")).map((node) =>
      node.getAttribute("aria-label"),
    );
    expect(labels).toEqual(bodies.map((_, index) => `Comment TH-1#${index + 1}`));
    expect(within(oldest).queryByRole("button", { name: "Show earlier comments" })).toBeNull();
  });

  it("drops an older-comments page that answers after the panel moved to another subject", async () => {
    await openThreadWith("a1", Array.from({ length: 22 }, (_, index) => `A ${index + 1}`));
    await openThreadWith("b1", ["B only"]);
    const view = render(<CommentThreads subject={subjectA} />);
    const card = await waitFor(() => threadCard("TH-1"));
    backend.comments.hold("comments.entries_list");
    fireEvent.click(within(card).getByRole("button", { name: "Show earlier comments" }));
    await flush();
    expect(backend.comments.heldCount("comments.entries_list")).toBe(1);

    view.rerender(<CommentThreads subject={subjectB} />);
    await waitFor(() => expect(screen.getByText("B only")).toBeTruthy());
    await act(async () => {
      backend.comments.release("comments.entries_list");
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await flush();
    expect(screen.queryByText("A 1")).toBeNull();
    expect(screen.getAllByRole("article")).toHaveLength(1);
  });
});

describe("CommentThreads: unavailable subjects, read-only views and isolation", () => {
  it("is read-only when the host says the subject is unavailable", async () => {
    await openThreadWith("a1", ["Kept"]);
    render(<CommentThreads subject={subjectA} unavailableReason="This task was deleted." />);
    expect(await screen.findByText("This task was deleted.")).toBeTruthy();
    await waitFor(() => expect(screen.getByText("Kept")).toBeTruthy());
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByRole("button", { name: /Close comment thread|New comment thread|Send/ })).toBeNull();
  });

  it("turns read-only when the task is deleted with its threads", async () => {
    await openThreadWith("a1", ["Soon gone"]);
    render(
      <Bridge>
        <CommentThreads subject={subjectA} />
      </Bridge>,
    );
    await screen.findByRole("textbox", { name: "Comment on TH-1" });
    await act(async () => {
      await domain.deleteActionItem("a1", { delete_threads: true });
    });
    await waitFor(() =>
      expect(
        screen.getByText("This task is no longer available. Its comments are read-only."),
      ).toBeTruthy(),
    );
    expect(screen.queryByRole("textbox")).toBeNull();
  });

  it("turns read-only when the backend says the subject does not exist", async () => {
    await writeToGhost("Anyone?");
    expect((await screen.findByRole("alert")).textContent).toMatch(/not found/i);
    await waitFor(() => expect(screen.queryByRole("textbox")).toBeNull());
    expect(
      screen.getByText("This task is no longer available. Its comments are read-only."),
    ).toBeTruthy();
  });

  it("keeps the missing-subject copy for a missing subject only, never for a refused store", async () => {
    const view = await writeToGhost("Anyone?");
    await screen.findByText("This task is no longer available. Its comments are read-only.");
    expect(screen.queryByText(STORE_UNAVAILABLE_TEXT)).toBeNull();
    view.unmount();

    backend.comments.refuse(REFUSED_REASON);
    render(<CommentThreads subject={subjectA} />);
    expect(await screen.findByText(STORE_UNAVAILABLE_TEXT)).toBeTruthy();
    expect(screen.queryByText(/no longer available/)).toBeNull();
  });

  it("isolates a failing port: inline errors, no crash, the host keeps rendering", async () => {
    const throwing = {
      subjectKey: () => "a1",
      listThreads: () => Promise.reject(new Error("comments.threads_list: database is locked")),
      listEntries: () => Promise.reject(new Error("no")),
      openThread: () => {
        throw new Error("synchronous failure");
      },
      appendComment: () => Promise.reject(new Error("no")),
      closeThread: () => Promise.reject(new Error("no")),
      reopenThread: () => Promise.reject(new Error("no")),
      listRecipients: () => Promise.reject(new Error("no")),
      addRecipient: () => Promise.reject(new Error("no")),
      removeRecipient: () => Promise.reject(new Error("no")),
      subscribe: () => {
        throw new Error("cannot subscribe");
      },
    } as unknown as CommentsPort;
    render(
      <main>
        <p>Host content</p>
        <CommentThreads subject={subjectA} port={throwing} />
      </main>,
    );
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Could not load comments.");
    expect(alert.textContent).toContain("database is locked");
    expect(screen.getByText("Host content")).toBeTruthy();
  });

  it("contains a port that answers with a malformed page", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const malformed = {
      subjectKey: () => "a1",
      listThreads: async () => ({ threads: [{ thread: null, entries: null }], olderThreads: null }),
      listRecipients: async () => [],
      subscribe: () => () => undefined,
    } as unknown as CommentsPort;
    render(
      <main>
        <p>Host content</p>
        <CommentThreads subject={subjectA} port={malformed} />
      </main>,
    );
    expect((await screen.findByRole("alert")).textContent).toContain("Comments could not be read.");
    expect(screen.getByText("Host content")).toBeTruthy();
  });

  it("keeps a render failure inside the panel", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const breaksRender = {
      subjectKey: () => "a1",
      listThreads: async () => ({
        threads: [
          {
            thread: { id: "t", alias: "TH-1", state: "open", title: null, subjectAlias: null, entryCount: 1, createdAt: 1, closedAt: null },
            entries: [{ id: "e", alias: "TH-1#1", number: 1, threadId: "t", author: null, body: "x", createdAt: 1, delivery: [] }],
            olderEntries: null,
          },
        ],
        olderThreads: null,
      }),
      listRecipients: async () => [],
      subscribe: () => () => undefined,
    } as unknown as CommentsPort;
    render(
      <main>
        <p>Host content</p>
        <CommentThreads subject={subjectA} port={breaksRender} />
      </main>,
    );
    expect((await screen.findByRole("alert")).textContent).toContain("Comments could not be shown.");
    expect(screen.getByText("Host content")).toBeTruthy();
  });

  it("renders an adapter's threads read-only, with no composer and no actions", () => {
    render(
      <ReadOnlyCommentThreads
        label="Legacy comments"
        threads={[
          {
            thread: {
              id: "legacy-1",
              alias: "TH-40",
              state: "open",
              title: "From the plan",
              subjectAlias: null,
              entryCount: 1,
              createdAt: 1,
              closedAt: null,
            },
            entries: [
              {
                id: "e1",
                alias: "TH-40#1",
                number: 1,
                threadId: "legacy-1",
                author: { kind: "user", label: "Host" },
                provenance: "local",
                body: "Older note",
                createdAt: 1,
                delivery: [],
              },
            ],
          },
        ]}
      />,
    );
    const legacy = panel("Legacy comments");
    expect(within(legacy).getByText("Older note")).toBeTruthy();
    expect(within(legacy).queryByRole("textbox")).toBeNull();
    expect(
      within(legacy).queryByRole("button", { name: /Send|Close comment thread|Reopen|New comment thread/ }),
    ).toBeNull();
  });
});

describe("CommentThreads: a refused comment store", () => {
  it("is read-only with its own copy and reason: no composer or actions, content and drafts kept, nothing written", async () => {
    for (let index = 0; index < 10; index += 1) await openThreadWith("a1", [`Thread ${index + 1}`]);
    await openThreadWith(
      "a1",
      Array.from({ length: 21 }, (_, index) => `Kept ${index + 1}`),
    );
    render(<CommentThreads subject={subjectA} />);
    const box = await screen.findByRole("textbox", { name: "Comment on TH-11" });
    fireEvent.change(box, { target: { value: "Unsent thought" } });
    fireEvent.click(screen.getByRole("button", { name: "New comment thread" }));
    fireEvent.change(screen.getByRole("textbox", { name: "First comment of a new comment thread" }), {
      target: { value: "New idea" },
    });
    expect(screen.getByRole("button", { name: "Show older comment threads" })).toBeTruthy();
    expect(within(threadCard("TH-11")).getByRole("button", { name: "Show earlier comments" })).toBeTruthy();

    backend.comments.refuse(REFUSED_REASON);
    const before = backend.state.calls.length;
    refreshA1();

    expect(await screen.findByText(STORE_UNAVAILABLE_TEXT)).toBeTruthy();
    expect(panel().textContent).toContain(`comment store unavailable: ${REFUSED_REASON}`);
    expect(panel().textContent).not.toMatch(/nothing was changed|no longer available/i);
    // Loaded content stays.
    expect(within(threadCard("TH-11")).getByText("Kept 21")).toBeTruthy();
    expect(within(threadCard("TH-2")).getByText("Thread 2")).toBeTruthy();
    // No composer and no action.
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(
      screen.queryByRole("button", {
        name: /Send|Close comment thread|Reopen|New comment thread|Show older|Show earlier|Cancel|recipient/i,
      }),
    ).toBeNull();
    // The drafts are kept and shown as not sendable now.
    expect(within(threadCard("TH-11")).getByText("Unsent thought")).toBeTruthy();
    expect(screen.getByText("New idea")).toBeTruthy();
    await flush();
    await flush();
    // One refused read, no retry, and not one write.
    expect(commandsSince(before).filter(notLog)).toEqual(["comments.threads_list"]);
    expect(writesSince(before)).toEqual([]);
  });

  it("never offers Start a thread when the first read is refused", async () => {
    backend.comments.refuse(REFUSED_REASON);
    render(<CommentThreads subject={subjectA} />);
    expect(await screen.findByText(STORE_UNAVAILABLE_TEXT)).toBeTruthy();
    expect(panel().textContent).toContain(`comment store unavailable: ${REFUSED_REASON}`);
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByRole("button", { name: /Send|New comment thread/ })).toBeNull();
    // It is not known to be empty, so it does not say so.
    expect(screen.queryByText("No comments.")).toBeNull();
    expect(screen.queryByText("Loading comments")).toBeNull();
    expect(writesSince(0)).toEqual([]);
  });

  it("does not send a new thread's first comment when the refusal arrives while the open is out", async () => {
    render(<CommentThreads subject={subjectA} />);
    fireEvent.change(await screen.findByRole("textbox", { name: "Start a comment thread" }), {
      target: { value: "Kick off" },
    });
    backend.comments.hold("comments.thread_open");
    fireEvent.click(screen.getByRole("button", { name: "Send first comment of a new comment thread" }));
    await flush();
    expect(backend.comments.heldCount("comments.thread_open")).toBe(1);

    backend.comments.refuse(REFUSED_REASON);
    refreshA1();
    await screen.findByText(STORE_UNAVAILABLE_TEXT);
    backend.comments.stopHolding("comments.thread_open");
    await act(async () => {
      backend.comments.release("comments.thread_open");
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await flush();

    // The open was already dispatched and keeps its result; the append was never sent.
    expect(commandsSince(0).filter((command) => command === "comments.entry_append")).toEqual([]);
    expect(backend.comments.threads.get("thread-1")?.entries).toEqual([]);
    const card = await waitFor(() => threadCard("TH-1"));
    expect(within(card).getByText("Kick off")).toBeTruthy();
    expect(screen.queryByRole("textbox")).toBeNull();
  });

  it("keeps a dispatched write's own result, retries nothing, and recovers on a fresh refresh with the draft intact", async () => {
    const thread = await openThreadWith("a1", ["Before"]);
    render(
      <Bridge>
        <CommentThreads subject={subjectA} />
      </Bridge>,
    );
    const box = await screen.findByRole("textbox", { name: "Comment on TH-1" });
    fireEvent.change(box, { target: { value: "Still mine" } });
    backend.comments.refuse(REFUSED_REASON);
    fireEvent.click(screen.getByRole("button", { name: "Send comment on TH-1" }));

    expect(await screen.findByText(STORE_UNAVAILABLE_TEXT)).toBeTruthy();
    // The refused append's outcome stays visible, but is not a second live
    // announcement of the same refusal.
    const outcome = within(threadCard("TH-1")).getByText("Not saved.").closest<HTMLElement>(".lens-comments-notice")!;
    expect(outcome.textContent).toContain("Not saved.");
    expect(outcome.textContent).toContain(`comment store unavailable: ${REFUSED_REASON}`);
    expect(within(threadCard("TH-1")).queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(within(threadCard("TH-1")).getByText("Still mine")).toBeTruthy();
    const settled = backend.state.calls.length;
    await flush();
    await flush();
    expect(commandsSince(settled).filter(notLog)).toEqual([]);

    // The store is back; another surface's committed write is the event that
    // triggers one fresh read for this owner.
    backend.comments.restore();
    await act(async () => {
      await domain.appendComment(thread.id, { kind: "note", body: "From elsewhere" });
    });
    await waitFor(() => expect(screen.queryByText(STORE_UNAVAILABLE_TEXT)).toBeNull());
    expect(within(threadCard("TH-1")).getByText("From elsewhere")).toBeTruthy();
    expect((screen.getByRole("textbox", { name: "Comment on TH-1" }) as HTMLTextAreaElement).value).toBe(
      "Still mine",
    );
    // The refused comment was not resent.
    expect(backend.comments.threads.get(thread.id)!.entries.map((entry) => entry.body)).toEqual([
      "Before",
      "From elsewhere",
    ]);
  });

  it("latches only the panel whose operation was refused; another panel's success never clears it", async () => {
    await openThreadWith("a1", ["About A"]);
    await openThreadWith("b1", ["About B"]);
    render(
      <>
        <CommentThreads subject={subjectA} label="A comments" />
        <CommentThreads subject={subjectB} label="B comments" />
      </>,
    );
    const a = panel("A comments");
    const b = panel("B comments");
    const boxA = await within(a).findByRole("textbox", { name: "Comment on TH-1" });
    await within(b).findByRole("textbox", { name: "Comment on TH-2" });

    backend.comments.refuse(REFUSED_REASON);
    fireEvent.change(boxA, { target: { value: "For A" } });
    fireEvent.click(within(a).getByRole("button", { name: "Send comment on TH-1" }));
    expect(await within(a).findByText(STORE_UNAVAILABLE_TEXT)).toBeTruthy();
    expect(within(b).queryByText(STORE_UNAVAILABLE_TEXT)).toBeNull();

    backend.comments.restore();
    fireEvent.change(within(b).getByRole("textbox", { name: "Comment on TH-2" }), {
      target: { value: "B works" },
    });
    fireEvent.click(within(b).getByRole("button", { name: "Send comment on TH-2" }));
    await waitFor(() => expect(within(b).getByText("B works")).toBeTruthy());
    await flush();
    expect(within(a).getByText(STORE_UNAVAILABLE_TEXT)).toBeTruthy();
    expect(within(a).queryByRole("textbox")).toBeNull();
    expect(within(a).getByText("For A")).toBeTruthy();
  });
});

/** Text a sighted person sees: visually hidden descriptions and announcements left out. */
function visibleText(scope: HTMLElement) {
  const copy = scope.cloneNode(true) as HTMLElement;
  for (const hidden of copy.querySelectorAll(".lens-comments-sr-only")) hidden.remove();
  return copy.textContent ?? "";
}

/** The entry head's avatar box. */
function avatarOf(row: HTMLElement) {
  return row.querySelector<HTMLElement>(".lens-comments-entry-head [data-avatar]");
}

function nameOf(row: HTMLElement) {
  return row.querySelector(".lens-comments-entry-head .lens-comments-author")?.textContent ?? null;
}

/** The entry head's provenance icon button, if any. */
function markOf(row: HTMLElement) {
  return row.querySelector<HTMLButtonElement>(".lens-comments-entry-head button[data-provenance]");
}

/** The fill an identicon box draws with (its seed's colour). */
function identiconFill(box: HTMLElement | null) {
  return box?.querySelector("svg g")?.getAttribute("fill") ?? null;
}

/**
 * The tooltip a trigger shows on keyboard focus; blurred and closed
 * afterwards. The tooltip must be anchored to its trigger: unanchored popper
 * content stays parked off screen at `translate(0, -200%)`. Tooltips are
 * visual only (`aria-hidden`), so every tooltip query here includes hidden
 * elements.
 */
async function tooltipOnFocus(trigger: HTMLElement) {
  act(() => trigger.focus());
  const tooltip = await screen.findByRole("tooltip", { hidden: true });
  const text = tooltip.textContent;
  const wrapper = tooltip.closest<HTMLElement>("[data-radix-popper-content-wrapper]");
  expect(wrapper).not.toBeNull();
  await waitFor(() => expect(wrapper!.style.transform).not.toBe("translate(0, -200%)"));
  act(() => trigger.blur());
  await waitFor(() => expect(screen.queryByRole("tooltip", { hidden: true })).toBeNull());
  return text;
}

/**
 * Open a trigger's explanation from keyboard focus. jsdom does not turn
 * Enter or Space on a native button into a click, so the click stands in for
 * that activation; the trigger is asserted to be that native button.
 */
async function openExplanation(trigger: HTMLElement) {
  expect(trigger.tagName).toBe("BUTTON");
  expect(trigger.getAttribute("type")).toBe("button");
  expect(trigger.tabIndex).toBe(0);
  act(() => trigger.focus());
  expect(document.activeElement).toBe(trigger);
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(trigger);
  expect(trigger.getAttribute("aria-expanded")).toBe("true");
  return waitFor(() => {
    const node = document.getElementById(trigger.getAttribute("aria-controls") ?? "");
    expect(node).not.toBeNull();
    expect(node!.getAttribute("role")).toBe("dialog");
    return node!;
  });
}

/** Escape closes the explanation and focus returns to its trigger. */
async function closeWithEscape(trigger: HTMLElement) {
  fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
  await waitFor(() => expect(trigger.getAttribute("aria-expanded")).toBe("false"));
  await waitFor(() => expect(document.activeElement).toBe(trigger));
  act(() => trigger.blur());
  await waitFor(() => expect(screen.queryByRole("tooltip", { hidden: true })).toBeNull());
}

/** One thread with a row of every kind: TH-1#1 user ... TH-1#5 unrecognised. */
async function threadOfEveryKind() {
  const thread = await openThreadWith("a1", ["Typed here"]);
  const asked = backend.comments.threads.get(thread.id)!.entries[0];
  backend.comments.relayEntry(thread.id, {
    body: "Relayed",
    author: { type: "agent", id: "peer", label: "Peer" },
  });
  backend.comments.relayEntry(thread.id, {
    body: "Relayed, no id",
    author: { type: "agent", id: "", label: "Ace" },
  });
  backend.comments.replyDoorEntry(thread.id, {
    body: "Via the door",
    author: { type: "agent", id: "bot", label: "Bot" },
    replyTo: asked.id,
    capabilityId: "capability-secret-7",
  });
  backend.comments.storeEntry(thread.id, {
    body: "From elsewhere",
    source: "imported" as unknown as CommentEntry["source"],
    author: { type: "agent", id: "mallory", label: "Mallory" },
  });
  render(<CommentThreads subject={subjectA} />);
  const row = (number: number) => screen.findByRole("listitem", { name: `Comment TH-1#${number}` });
  return {
    user: await row(1),
    relay: await row(2),
    relayNoId: await row(3),
    door: await row(4),
    unknown: await row(5),
  };
}

describe("CommentThreads: visual rows and states", () => {
  it("draws every author as an avatar and a name, with one provenance icon per non-user kind", async () => {
    const rows = await threadOfEveryKind();

    // The user: a neutral user glyph, the stored name, no provenance icon, and
    // the saved-not-sent state still visible as words.
    expect(avatarOf(rows.user)?.dataset.avatar).toBe("user");
    expect(avatarOf(rows.user)?.getAttribute("aria-hidden")).toBe("true");
    expect(avatarOf(rows.user)?.querySelector("svg")).not.toBeNull();
    expect(nameOf(rows.user)).toBe("User");
    expect(markOf(rows.user)).toBeNull();
    expect(within(rows.user).getByText(NOT_SENT_MARKER)).toBeTruthy();

    // A verified relay: the face its name has everywhere else in Lens.
    expect(avatarOf(rows.relay)?.dataset.avatar).toBe("identicon");
    expect(avatarOf(rows.relay)?.dataset.tone).toBeUndefined();
    expect(identiconFill(avatarOf(rows.relay))).toBe(identiconMark("Peer").color);
    expect(nameOf(rows.relay)).toBe("Peer");
    const relay = within(rows.relay).getByRole("button", { name: RELAY_PROVENANCE_LABEL });
    expect(relay).toBe(markOf(rows.relay));
    expect(relay.dataset.provenance).toBe("relay");
    expect(identiconFill(avatarOf(rows.relayNoId))).toBe(identiconMark("Ace").color);
    expect(nameOf(rows.relayNoId)).toBe("Ace");

    // The reply door: the captured recipient's identicon, muted so it never
    // reads as verified authorship, and the full phrase as the icon's name.
    expect(avatarOf(rows.door)?.dataset.avatar).toBe("identicon");
    expect(avatarOf(rows.door)?.dataset.tone).toBe("muted");
    expect(identiconFill(avatarOf(rows.door))).toBe(identiconMark("Bot").color);
    expect(nameOf(rows.door)).toBe("Bot");
    const door = within(rows.door).getByRole("button", { name: "Reply for Bot via Lens reply command" });
    expect(door).toBe(markOf(rows.door));
    expect(door.dataset.provenance).toBe("reply_door");

    // Unrecognised: a placeholder, "Unknown", a warning icon; never the stored label.
    expect(avatarOf(rows.unknown)?.dataset.avatar).toBe("unknown");
    expect(identiconFill(avatarOf(rows.unknown))).toBeNull();
    expect(nameOf(rows.unknown)).toBe(UNKNOWN_AUTHOR_NAME);
    const unknown = within(rows.unknown).getByRole("button", { name: UNRECOGNISED_SOURCE_TEXT });
    expect(unknown).toBe(markOf(rows.unknown));
    expect(unknown.dataset.provenance).toBe("unrecognised");

    // Shape, not colour: three different icons, each with its own name.
    const shapes = [relay, door, unknown].map((mark) => mark.querySelector("svg")?.innerHTML ?? "");
    expect(shapes.every(Boolean)).toBe(true);
    expect(new Set(shapes).size).toBe(3);

    // No sentence inline: the phrases live in names, descriptions (visually
    // hidden), tooltips and popovers.
    const text = visibleText(panel());
    for (const phrase of [
      "Reply for Bot via Lens reply command",
      "Agent, via relay",
      "About this reply",
      RELAY_PROVENANCE_LABEL,
      REPLY_DOOR_TOOLTIP,
      REPLY_DOOR_PROVENANCE_NOTE,
      UNRECOGNISED_SOURCE_TEXT,
    ]) {
      expect(text).not.toContain(phrase);
    }
    // Neither the stored label of an unrecognised row nor a capability id.
    expect(document.body.innerHTML).not.toMatch(/mallory|capability-secret/i);
  });

  it("states each provenance on focus and explains it on activation; Escape closes and focus returns", async () => {
    const rows = await threadOfEveryKind();
    const cases = [
      {
        trigger: within(rows.relay).getByRole("button", { name: RELAY_PROVENANCE_LABEL }),
        row: rows.relay,
        tooltip: RELAY_PROVENANCE_LABEL,
        explained: [RELAY_PROVENANCE_LABEL],
      },
      {
        trigger: within(rows.door).getByRole("button", { name: "Reply for Bot via Lens reply command" }),
        row: rows.door,
        tooltip: REPLY_DOOR_TOOLTIP,
        explained: [REPLY_DOOR_TOOLTIP, REPLY_DOOR_PROVENANCE_NOTE],
      },
      {
        trigger: within(rows.unknown).getByRole("button", { name: UNRECOGNISED_SOURCE_TEXT }),
        row: rows.unknown,
        tooltip: UNRECOGNISED_SOURCE_TEXT,
        explained: [UNRECOGNISED_SOURCE_TEXT],
      },
    ];
    for (const { trigger, row, tooltip, explained } of cases) {
      expect(await tooltipOnFocus(trigger)).toBe(tooltip);
      const dialog = await openExplanation(trigger);
      // Associated by aria, opened over the row, never inline in it.
      expect(row.contains(dialog)).toBe(false);
      const title = document.getElementById(dialog.getAttribute("aria-labelledby") ?? "");
      expect(title?.textContent).toBe(explained[0]);
      for (const words of explained) expect(dialog.textContent).toContain(words);
      expect(document.body.innerHTML).not.toMatch(/mallory|capability-secret/i);
      await closeWithEscape(trigger);
      expect(document.getElementById(trigger.getAttribute("aria-controls") ?? "")).toBeNull();
    }
  });

  it("shows a refused store as a compact read-only banner: full reason announced and behind its info button, drafts kept with a lock, nothing written", async () => {
    await openThreadWith("a1", ["Kept 1"]);
    render(<CommentThreads subject={subjectA} />);
    fireEvent.change(await screen.findByRole("textbox", { name: "Comment on TH-1" }), {
      target: { value: "Unsent thought" },
    });
    backend.comments.refuse(REFUSED_REASON);
    const before = backend.state.calls.length;
    refreshA1();

    const banner = await waitFor(() => {
      const node = panel().querySelector<HTMLElement>('[data-reason="store"]');
      expect(node).not.toBeNull();
      return node!;
    });
    // The visible banner is not itself a live region: the panel's stable
    // announcer speaks for the refusal.
    expect(banner.getAttribute("role")).toBeNull();
    expect(within(banner).getByText(STORE_READ_ONLY_TEXT)).toBeTruthy();
    expect(banner.querySelector('svg[data-icon="lock"]')?.getAttribute("aria-hidden")).toBe("true");
    // Announced: the announcer carries the full sentences and the reason, as
    // a visually hidden line, not as inline paragraph text.
    const region = announcerOf(panel())!;
    expect(region.textContent).toContain(STORE_UNAVAILABLE_TEXT);
    expect(region.textContent).toContain(`comment store unavailable: ${REFUSED_REASON}`);
    expect(region.classList.contains("lens-comments-sr-only")).toBe(true);
    expect(banner.textContent).not.toContain(STORE_UNAVAILABLE_TEXT);

    // Reachable: the info button states its meaning and opens the details.
    const info = within(banner).getByRole("button", { name: STORE_DETAILS_LABEL });
    expect(await tooltipOnFocus(info)).toBe(STORE_DETAILS_LABEL);
    const details = await openExplanation(info);
    expect(banner.contains(details)).toBe(false);
    expect(within(details).getByText(STORE_UNAVAILABLE_TEXT)).toBeTruthy();
    expect(within(details).getByText(`comment store unavailable: ${REFUSED_REASON}`)).toBeTruthy();
    await closeWithEscape(info);

    // No composer and no action.
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(
      screen.queryByRole("button", {
        name: /Send|Close comment thread|Reopen|New comment thread|Show older|Show earlier|Cancel|recipient/i,
      }),
    ).toBeNull();
    // The draft is kept, marked by a lock whose name and tooltip say so.
    const kept = within(threadCard("TH-1")).getByRole("note", { name: KEPT_DRAFT_LABEL });
    expect(within(kept).getByText("Unsent thought")).toBeTruthy();
    const lock = within(kept).getByRole("img", { name: KEPT_DRAFT_LABEL });
    expect(lock.tabIndex).toBe(0);
    expect(screen.queryByText(KEPT_DRAFT_LABEL)).toBeNull();
    expect(await tooltipOnFocus(lock)).toBe(KEPT_DRAFT_LABEL);

    await flush();
    await flush();
    expect(commandsSince(before).filter(notLog)).toEqual(["comments.threads_list"]);
    expect(writesSince(before)).toEqual([]);
  });

  it("keeps a missing subject distinct from a refused store", async () => {
    await writeToGhost("Anyone?");
    const missing = await screen.findByText("This task is no longer available. Its comments are read-only.");
    const state = missing.closest<HTMLElement>('[role="status"]');
    expect(state?.dataset.reason).toBe("subject");
    expect(state?.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
    expect(panel().querySelector('[data-reason="store"]')).toBeNull();
    expect(screen.queryByText(STORE_READ_ONLY_TEXT)).toBeNull();
    expect(screen.queryByRole("button", { name: STORE_DETAILS_LABEL })).toBeNull();
  });
});

/** The panel's one stable announcer for the switch to read-only. */
function announcerOf(scope: HTMLElement) {
  return scope.querySelector<HTMLElement>(".lens-comments-announcer");
}

/** Every element that announces its changes (a live region). */
function liveRegions(root: HTMLElement) {
  return Array.from(
    root.querySelectorAll<HTMLElement>('[role="status"], [role="alert"], [aria-live]:not([aria-live="off"])'),
  );
}

describe("CommentThreads: one announcement and focus on a refused store", () => {
  it("announces the refusal once, by updating a stable status region that started empty, with no competing alert", async () => {
    await openThreadWith("a1", ["Before"]);
    render(<CommentThreads subject={subjectA} />);
    const box = await screen.findByRole("textbox", { name: "Comment on TH-1" });
    const region = announcerOf(panel());
    expect(region).not.toBeNull();
    expect(region!.getAttribute("role")).toBe("status");
    expect(region!.getAttribute("aria-live")).toBe("polite");
    expect(region!.getAttribute("aria-atomic")).toBe("true");
    expect(region!.textContent).toBe("");

    fireEvent.change(box, { target: { value: "Still mine" } });
    backend.comments.refuse(REFUSED_REASON);
    const before = backend.state.calls.length;
    fireEvent.click(screen.getByRole("button", { name: "Send comment on TH-1" }));
    await waitFor(() => expect(region!.textContent).toContain(STORE_UNAVAILABLE_TEXT));
    // The same node, updated in place.
    expect(announcerOf(panel())).toBe(region);
    expect(region!.textContent).toContain(`comment store unavailable: ${REFUSED_REASON}`);
    // Exactly one live region speaks for this refusal, and no alert does.
    expect(liveRegions(document.body).filter((node) => node.textContent?.includes(REFUSED_REASON))).toEqual([
      region,
    ]);
    expect(within(panel()).queryAllByRole("alert")).toEqual([]);
    // The refused append's own outcome stays inspectable, as non-live text.
    const outcome = within(threadCard("TH-1")).getByText("Not saved.");
    expect(outcome.closest('[role="alert"], [role="status"], [aria-live]')).toBeNull();
    // The interactive info button is outside the announcing text.
    const info = within(panel()).getByRole("button", { name: STORE_DETAILS_LABEL });
    expect(region!.contains(info)).toBe(false);
    // The draft is kept and nothing else was written.
    expect(within(threadCard("TH-1")).getByText("Still mine")).toBeTruthy();
    await flush();
    expect(writesSince(before)).toEqual(["comments.entry_append"]);

    // A repeated refusal changes nothing that would be spoken again.
    const text = region!.textContent;
    refreshA1();
    await flush();
    await flush();
    expect(region!.textContent).toBe(text);
    expect(within(panel()).queryAllByRole("alert")).toEqual([]);
  });

  it("moves focus to the info button when this panel's focused control disappears on the switch to read-only, and never again on a repeat", async () => {
    await openThreadWith("a1", ["Before"]);
    render(<CommentThreads subject={subjectA} />);
    fireEvent.change(await screen.findByRole("textbox", { name: "Comment on TH-1" }), {
      target: { value: "Still mine" },
    });
    const send = screen.getByRole("button", { name: "Send comment on TH-1" });
    act(() => send.focus());
    expect(document.activeElement).toBe(send);
    backend.comments.refuse(REFUSED_REASON);
    fireEvent.click(send);

    const info = await within(panel()).findByRole("button", { name: STORE_DETAILS_LABEL });
    await waitFor(() => expect(document.activeElement).toBe(info));
    expect(within(threadCard("TH-1")).getByRole("note", { name: KEPT_DRAFT_LABEL }).textContent).toContain(
      "Still mine",
    );

    // A second refusal while latched moves nothing.
    act(() => info.blur());
    await waitFor(() => expect(screen.queryByRole("tooltip", { hidden: true })).toBeNull());
    expect(document.activeElement).toBe(document.body);
    refreshA1();
    await flush();
    await flush();
    expect(document.activeElement).toBe(document.body);
  });

  it("keeps the focus where it is when the focused control stays, is in another pane, or nothing is focused (a background refresh)", async () => {
    await openThreadWith("a1", ["Before"]);
    await openThreadWith("b1", ["About B"]);
    render(
      <>
        <button type="button">Elsewhere</button>
        <CommentThreads subject={subjectA} label="A comments" />
        <CommentThreads subject={subjectB} label="B comments" />
      </>,
    );
    const a = panel("A comments");
    const b = panel("B comments");
    await within(a).findByRole("textbox", { name: "Comment on TH-1" });
    await within(b).findByRole("textbox", { name: "Comment on TH-2" });

    // Focus in another pane: a background refresh refused for A takes nothing.
    const elsewhere = screen.getByRole("button", { name: "Elsewhere" });
    act(() => elsewhere.focus());
    backend.comments.refuse(REFUSED_REASON);
    refreshA1();
    await within(a).findByRole("button", { name: STORE_DETAILS_LABEL });
    await flush();
    expect(document.activeElement).toBe(elsewhere);
    cleanup();
    backend.comments.restore();

    // A focused control that stays in the panel keeps the focus.
    render(<CommentThreads subject={subjectA} />);
    const copy = await within(panel()).findByRole("button", { name: "Copy comment thread alias TH-1" });
    act(() => copy.focus());
    backend.comments.refuse(REFUSED_REASON);
    refreshA1();
    await within(panel()).findByRole("button", { name: STORE_DETAILS_LABEL });
    await flush();
    expect(document.activeElement).toBe(copy);
    cleanup();
    backend.comments.restore();

    // Nothing focused: a background refresh moves no focus.
    render(<CommentThreads subject={subjectA} />);
    await within(panel()).findByRole("textbox", { name: "Comment on TH-1" });
    expect(document.activeElement).toBe(document.body);
    backend.comments.refuse(REFUSED_REASON);
    refreshA1();
    await within(panel()).findByRole("button", { name: STORE_DETAILS_LABEL });
    await flush();
    expect(document.activeElement).toBe(document.body);
  });

  it("retires an obsolete focus request, so a later recovery never pulls focus into a composer; the draft is kept", async () => {
    render(
      <Bridge>
        <CommentThreads subject={subjectA} />
      </Bridge>,
    );
    fireEvent.change(await screen.findByRole("textbox", { name: "Start a comment thread" }), {
      target: { value: "Kick off" },
    });
    backend.comments.hold("comments.thread_open");
    fireEvent.click(screen.getByRole("button", { name: "Send first comment of a new comment thread" }));
    await flush();
    backend.comments.refuse(REFUSED_REASON);
    refreshA1();
    await within(panel()).findByRole("button", { name: STORE_DETAILS_LABEL });
    backend.comments.stopHolding("comments.thread_open");
    await act(async () => {
      backend.comments.release("comments.thread_open");
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await flush();
    const card = await waitFor(() => threadCard("TH-1"));
    expect(within(card).getByText("Kick off")).toBeTruthy();

    // The store is back; another surface's write triggers one fresh read.
    backend.comments.restore();
    await act(async () => {
      await domain.appendComment("thread-1", { kind: "note", body: "From elsewhere" });
    });
    await waitFor(() => expect(within(panel()).queryByRole("button", { name: STORE_DETAILS_LABEL })).toBeNull());
    const composer = (await within(threadCard("TH-1")).findByRole("textbox", {
      name: "Comment on TH-1",
    })) as HTMLTextAreaElement;
    expect(composer.value).toBe("Kick off");
    await flush();
    await flush();
    expect(document.activeElement).not.toBe(composer);
    // Recovery empties the announcer without a new announcement of its own.
    expect(announcerOf(panel())!.textContent).toBe("");
  });
});

/** The panel's "Comments" heading. */
function headingOf(scope: HTMLElement) {
  return scope.querySelector<HTMLElement>("h3.lens-comments-title")!;
}

/**
 * What Chromium does to a focused control once it is disabled: focus drops to
 * the body. jsdom neither does that nor lets `blur()` leave a disabled
 * control, so the simulation lifts `disabled` for the blur alone and puts it
 * back (React still owns the attribute).
 */
function browserBlurOfDisabled(control: HTMLButtonElement) {
  expect(control.disabled).toBe(true);
  act(() => {
    control.disabled = false;
    control.blur();
    control.disabled = true;
  });
  expect(document.activeElement).toBe(document.body);
}

/**
 * Dispatch a Send from its button while the store refuses, the way a browser
 * does it: Send is disabled while the save is out, and focus drops to the
 * body before the refusal answers.
 */
async function sendThatGetsDisabled(how: "click" | "key") {
  const box = await screen.findByRole("textbox", { name: "Comment on TH-1" });
  fireEvent.change(box, { target: { value: "Still mine" } });
  const send = screen.getByRole("button", { name: "Send comment on TH-1" }) as HTMLButtonElement;
  backend.comments.refuse(REFUSED_REASON);
  act(() => send.focus());
  if (how === "key") fireEvent.keyDown(send, { key: "Enter" });
  fireEvent.click(send, { detail: how === "key" ? 0 : 1 });
  browserBlurOfDisabled(send);
  return send;
}

describe("CommentThreads: send intent, quiet automatic focus, one name, recovery focus", () => {
  it.each([
    ["a mouse click on Send", "click"],
    ["keyboard activation of Send", "key"],
    ["Ctrl+Enter in the composer", "ctrl"],
  ] as const)(
    "moves focus to the info button, with a visible ring and no tooltip, after %s refused by the store",
    async (_label, path) => {
      await openThreadWith("a1", ["Before"]);
      render(<CommentThreads subject={subjectA} />);
      if (path === "ctrl") {
        const box = await screen.findByRole("textbox", { name: "Comment on TH-1" });
        fireEvent.change(box, { target: { value: "Still mine" } });
        backend.comments.refuse(REFUSED_REASON);
        act(() => box.focus());
        fireEvent.keyDown(box, { key: "Enter", ctrlKey: true });
        // The composer stays enabled (and focused) while the save is out.
        expect(document.activeElement).toBe(box);
      } else {
        await sendThatGetsDisabled(path);
      }
      const info = await within(panel()).findByRole("button", { name: STORE_DETAILS_LABEL });
      await waitFor(() => expect(document.activeElement).toBe(info));
      expect(info.getAttribute("data-focus-ring")).toBe("auto");
      await flush();
      expect(screen.queryByRole("tooltip", { hidden: true })).toBeNull();
      expect(within(threadCard("TH-1")).getByRole("note", { name: KEPT_DRAFT_LABEL }).textContent).toContain(
        "Still mine",
      );
      act(() => info.blur());
      expect(info.hasAttribute("data-focus-ring")).toBe(false);
    },
  );

  it.each([
    ["a deliberate Tab away", () => fireEvent.keyDown(document.body, { key: "Tab" })],
    ["a click on blank space", () => fireEvent.pointerDown(document.body)],
    [
      "focus moving to another panel",
      () => {
        const other = screen.getByRole("button", { name: "Elsewhere" });
        act(() => other.focus());
        act(() => other.blur());
      },
    ],
    ["focus moving to another window", () => fireEvent.blur(window)],
  ] as const)("moves no focus after %s between the Send and its refusal", async (_label, leave) => {
    await openThreadWith("a1", ["Before"]);
    render(
      <>
        <button type="button">Elsewhere</button>
        <CommentThreads subject={subjectA} />
      </>,
    );
    await sendThatGetsDisabled("click");
    leave();
    await within(panel()).findByRole("button", { name: STORE_DETAILS_LABEL });
    await flush();
    expect(document.activeElement).toBe(document.body);
  });

  it("drops the intent when the save succeeds, so a later background refusal moves nothing", async () => {
    await openThreadWith("a1", ["Before"]);
    render(<CommentThreads subject={subjectA} />);
    const box = await screen.findByRole("textbox", { name: "Comment on TH-1" });
    fireEvent.change(box, { target: { value: "Saved one" } });
    const send = screen.getByRole("button", { name: "Send comment on TH-1" }) as HTMLButtonElement;
    act(() => send.focus());
    fireEvent.click(send);
    browserBlurOfDisabled(send);
    await waitFor(() => expect(within(threadCard("TH-1")).getByText("Saved one")).toBeTruthy());
    await flush();
    backend.comments.refuse(REFUSED_REASON);
    refreshA1();
    await within(panel()).findByRole("button", { name: STORE_DETAILS_LABEL });
    await flush();
    expect(document.activeElement).toBe(document.body);
  });

  it("drops the intent when the panel moves to another task before the refusal (superseded), never transferring focus", async () => {
    await openThreadWith("a1", ["About A"]);
    await openThreadWith("b1", ["About B"]);
    const view = render(<CommentThreads subject={subjectA} />);
    await sendThatGetsDisabled("click");
    view.rerender(<CommentThreads subject={subjectB} />);
    await within(panel()).findByRole("button", { name: STORE_DETAILS_LABEL });
    await flush();
    expect(document.activeElement).toBe(document.body);
  });

  it("removes the intent's listeners when the panel unmounts with an intent pending", async () => {
    await openThreadWith("a1", ["Before"]);
    const view = render(<CommentThreads subject={subjectA} />);
    const box = await screen.findByRole("textbox", { name: "Comment on TH-1" });
    fireEvent.change(box, { target: { value: "Still mine" } });
    const send = screen.getByRole("button", { name: "Send comment on TH-1" }) as HTMLButtonElement;
    backend.comments.refuse(REFUSED_REASON);
    act(() => send.focus());
    const docAdd = vi.spyOn(document, "addEventListener");
    const winAdd = vi.spyOn(window, "addEventListener");
    const docRemove = vi.spyOn(document, "removeEventListener");
    const winRemove = vi.spyOn(window, "removeEventListener");
    fireEvent.click(send);
    browserBlurOfDisabled(send);
    const watched = ["pointerdown", "keydown", "focusin", "blur"];
    const added = [...docAdd.mock.calls, ...winAdd.mock.calls].filter(([type]) => watched.includes(String(type)));
    expect(added.length).toBeGreaterThan(0);
    view.unmount();
    const removed = [...docRemove.mock.calls, ...winRemove.mock.calls];
    for (const [type, listener] of added) {
      expect(removed.some(([t, l]) => t === type && l === listener)).toBe(true);
    }
  });

  it("does not reopen the tooltip when a closing popover restores focus; a second Escape is the host's; a deliberate Tab or hover shows it", async () => {
    const rows = await threadOfEveryKind();
    const relay = within(rows.relay).getByRole("button", { name: RELAY_PROVENANCE_LABEL });
    await openExplanation(relay);
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    await waitFor(() => expect(relay.getAttribute("aria-expanded")).toBe("false"));
    await waitFor(() => expect(document.activeElement).toBe(relay));
    await flush();
    expect(screen.queryByRole("tooltip", { hidden: true })).toBeNull();
    // Nothing in the comments consumes a second Escape: it reaches the host.
    const second = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    relay.dispatchEvent(second);
    expect(second.defaultPrevented).toBe(false);
    // A deliberate Tab back shows it.
    act(() => relay.blur());
    act(() => relay.focus());
    expect((await screen.findByRole("tooltip", { hidden: true })).textContent).toBe(RELAY_PROVENANCE_LABEL);
    act(() => relay.blur());
    await waitFor(() => expect(screen.queryByRole("tooltip", { hidden: true })).toBeNull());
    // So does a deliberate hover.
    fireEvent.pointerMove(relay);
    expect((await screen.findByRole("tooltip", { hidden: true }, { timeout: 2000 })).textContent).toBe(RELAY_PROVENANCE_LABEL);
  });

  it("gives each icon one accessible name: no description repeating it while the tooltip shows on a deliberate Tab", async () => {
    const rows = await threadOfEveryKind();
    for (const [row, name] of [
      [rows.relay, RELAY_PROVENANCE_LABEL],
      [rows.unknown, UNRECOGNISED_SOURCE_TEXT],
    ] as const) {
      const trigger = within(row).getByRole("button", { name });
      act(() => trigger.focus());
      expect((await screen.findByRole("tooltip", { hidden: true })).textContent).toBe(name);
      expect(trigger.hasAttribute("aria-describedby")).toBe(false);
      expect(trigger.getAttribute("aria-expanded")).toBe("false");
      act(() => trigger.blur());
      await waitFor(() => expect(screen.queryByRole("tooltip", { hidden: true })).toBeNull());
    }
    // The door's tooltip differs from its name; a description never repeats the name.
    const door = within(rows.door).getByRole("button", { name: "Reply for Bot via Lens reply command" });
    act(() => door.focus());
    expect((await screen.findByRole("tooltip", { hidden: true })).textContent).toBe(REPLY_DOOR_TOOLTIP);
    const described = door.getAttribute("aria-describedby");
    if (described) expect(document.getElementById(described)?.textContent).not.toBe(door.getAttribute("aria-label"));
    act(() => door.blur());
  });

  it("gives the info button and the kept-draft lock one accessible name each, with no repeated description", async () => {
    await openThreadWith("a1", ["Before"]);
    render(<CommentThreads subject={subjectA} />);
    fireEvent.change(await screen.findByRole("textbox", { name: "Comment on TH-1" }), {
      target: { value: "Still mine" },
    });
    backend.comments.refuse(REFUSED_REASON);
    refreshA1();
    const info = await within(panel()).findByRole("button", { name: STORE_DETAILS_LABEL });
    const lock = within(threadCard("TH-1")).getByRole("img", { name: KEPT_DRAFT_LABEL });
    for (const [trigger, name] of [
      [info, STORE_DETAILS_LABEL],
      [lock, KEPT_DRAFT_LABEL],
    ] as const) {
      act(() => trigger.focus());
      expect((await screen.findByRole("tooltip", { hidden: true })).textContent).toBe(name);
      expect(trigger.hasAttribute("aria-describedby")).toBe(false);
      act(() => trigger.blur());
      await waitFor(() => expect(screen.queryByRole("tooltip", { hidden: true })).toBeNull());
    }
    expect(info.getAttribute("aria-expanded")).toBe("false");
  });

  it("on recovery, moves focus to the Comments heading when the focused info button vanishes, never to a composer", async () => {
    const thread = await openThreadWith("a1", ["Before"]);
    render(
      <Bridge>
        <CommentThreads subject={subjectA} />
      </Bridge>,
    );
    await screen.findByRole("textbox", { name: "Comment on TH-1" });
    backend.comments.refuse(REFUSED_REASON);
    refreshA1();
    const info = await within(panel()).findByRole("button", { name: STORE_DETAILS_LABEL });
    act(() => info.focus());
    backend.comments.restore();
    await act(async () => {
      await domain.appendComment(thread.id, { kind: "note", body: "From elsewhere" });
    });
    await waitFor(() => expect(within(panel()).queryByRole("button", { name: STORE_DETAILS_LABEL })).toBeNull());
    const heading = headingOf(panel());
    await waitFor(() => expect(document.activeElement).toBe(heading));
    expect(heading.tabIndex).toBe(-1);
    expect(heading.getAttribute("data-focus-ring")).toBe("auto");
    await flush();
    expect(document.activeElement).toBe(heading);
    act(() => heading.blur());
    expect(heading.hasAttribute("data-focus-ring")).toBe(false);
  });

  it("does the same from inside the open info popover, with no threads at all", async () => {
    backend.comments.refuse(REFUSED_REASON);
    render(<CommentThreads subject={subjectA} />);
    const info = await within(panel()).findByRole("button", { name: STORE_DETAILS_LABEL });
    const dialog = await openExplanation(info);
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
    backend.comments.restore();
    refreshA1();
    await waitFor(() => expect(within(panel()).queryByRole("button", { name: STORE_DETAILS_LABEL })).toBeNull());
    const heading = headingOf(panel());
    await waitFor(() => expect(document.activeElement).toBe(heading));
    await flush();
    await flush();
    expect(document.activeElement).toBe(heading);
    expect(document.activeElement?.tagName).not.toBe("TEXTAREA");
  });

  it("on recovery, keeps focus on a surviving control, and never moves focus across a task switch", async () => {
    await openThreadWith("a1", ["About A"]);
    await openThreadWith("b1", ["About B"]);
    const view = render(<CommentThreads subject={subjectA} />);
    const copy = await within(panel()).findByRole("button", { name: "Copy comment thread alias TH-1" });
    backend.comments.refuse(REFUSED_REASON);
    refreshA1();
    await within(panel()).findByRole("button", { name: STORE_DETAILS_LABEL });
    act(() => copy.focus());
    backend.comments.restore();
    refreshA1();
    await waitFor(() => expect(within(panel()).queryByRole("button", { name: STORE_DETAILS_LABEL })).toBeNull());
    await flush();
    expect(document.activeElement).toBe(copy);

    // Latched again with the info button focused, then the panel moves to B.
    backend.comments.refuse(REFUSED_REASON);
    refreshA1();
    const info = await within(panel()).findByRole("button", { name: STORE_DETAILS_LABEL });
    act(() => info.focus());
    backend.comments.restore();
    view.rerender(<CommentThreads subject={subjectB} />);
    await within(panel()).findByRole("textbox", { name: "Comment on TH-2" });
    await flush();
    expect(document.activeElement).not.toBe(headingOf(panel()));
  });
});

describe("CommentThreads: no automatic focus in an inactive window, and only for the actual owner", () => {
  it("never moves focus to the info button while the window is inactive, and queues nothing for its return (Ctrl+Enter, then the window blurs)", async () => {
    await openThreadWith("a1", ["Before"]);
    render(<CommentThreads subject={subjectA} />);
    const box = await screen.findByRole("textbox", { name: "Comment on TH-1" });
    fireEvent.change(box, { target: { value: "Still mine" } });
    backend.comments.refuse(REFUSED_REASON);
    act(() => box.focus());
    fireEvent.keyDown(box, { key: "Enter", ctrlKey: true });
    // The window loses focus before the refusal answers; the textarea is
    // still the document's active element.
    vi.mocked(document.hasFocus).mockReturnValue(false);
    fireEvent.blur(window);
    expect(document.activeElement).toBe(box);
    const info = await within(panel()).findByRole("button", { name: STORE_DETAILS_LABEL });
    await flush();
    expect(document.activeElement).not.toBe(info);
    // The window comes back: no move was queued.
    vi.mocked(document.hasFocus).mockReturnValue(true);
    fireEvent.focus(window);
    await flush();
    expect(document.activeElement).not.toBe(info);
    expect(info.hasAttribute("data-focus-ring")).toBe(false);
  });

  it("never moves focus to the heading on recovery while the window is inactive, and queues nothing for its return", async () => {
    await openThreadWith("a1", ["Before"]);
    render(<CommentThreads subject={subjectA} />);
    await screen.findByRole("textbox", { name: "Comment on TH-1" });
    backend.comments.refuse(REFUSED_REASON);
    refreshA1();
    const info = await within(panel()).findByRole("button", { name: STORE_DETAILS_LABEL });
    act(() => info.focus());
    vi.mocked(document.hasFocus).mockReturnValue(false);
    fireEvent.blur(window);
    backend.comments.restore();
    refreshA1();
    await waitFor(() => expect(within(panel()).queryByRole("button", { name: STORE_DETAILS_LABEL })).toBeNull());
    await flush();
    const heading = headingOf(panel());
    expect(document.activeElement).not.toBe(heading);
    vi.mocked(document.hasFocus).mockReturnValue(true);
    fireEvent.focus(window);
    await flush();
    expect(document.activeElement).not.toBe(heading);
    expect(heading.hasAttribute("data-focus-ring")).toBe(false);
  });

  it("recovers focus to the heading for the same port and subject (the positive control)", async () => {
    await openThreadWith("a1", ["Before"]);
    const port = createRuntimeCommentsPort(domainCommentsRuntime());
    const view = render(<CommentThreads subject={subjectA} port={port} />);
    await screen.findByRole("textbox", { name: "Comment on TH-1" });
    backend.comments.refuse(REFUSED_REASON);
    refreshA1();
    const info = await within(panel()).findByRole("button", { name: STORE_DETAILS_LABEL });
    act(() => info.focus());
    backend.comments.restore();
    view.rerender(<CommentThreads subject={subjectA} port={port} />);
    refreshA1();
    await waitFor(() => expect(within(panel()).queryByRole("button", { name: STORE_DETAILS_LABEL })).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(headingOf(panel())));
  });

  it("never recovers the previous owner's focus for a new port on the same subject", async () => {
    await openThreadWith("a1", ["Before"]);
    const view = render(
      <CommentThreads subject={subjectA} port={createRuntimeCommentsPort(domainCommentsRuntime())} />,
    );
    await screen.findByRole("textbox", { name: "Comment on TH-1" });
    backend.comments.refuse(REFUSED_REASON);
    refreshA1();
    const info = await within(panel()).findByRole("button", { name: STORE_DETAILS_LABEL });
    act(() => info.focus());
    backend.comments.restore();
    view.rerender(<CommentThreads subject={subjectA} port={createRuntimeCommentsPort(domainCommentsRuntime())} />);
    await within(panel()).findByRole("textbox", { name: "Comment on TH-1" });
    await flush();
    await flush();
    expect(document.activeElement).not.toBe(headingOf(panel()));
  });

  it("never lets a new port on the same subject consume the previous owner's pending send intent", async () => {
    await openThreadWith("a1", ["Before"]);
    const view = render(
      <CommentThreads subject={subjectA} port={createRuntimeCommentsPort(domainCommentsRuntime())} />,
    );
    await sendThatGetsDisabled("click");
    // Before the refusal answers, the same subject is shown through another
    // port: a new owner, whose own first read is refused.
    view.rerender(<CommentThreads subject={subjectA} port={createRuntimeCommentsPort(domainCommentsRuntime())} />);
    await within(panel()).findByRole("button", { name: STORE_DETAILS_LABEL });
    await flush();
    await flush();
    expect(document.activeElement).toBe(document.body);
  });
});

/** A door reply as the port hands it to the read-only list. */
function doorEntry(number: number, label: string, id: string) {
  return {
    id: `door-${number}`,
    alias: `TH-1#${number}`,
    number,
    threadId: "t1",
    author: { kind: "reply_door" as const, label, id },
    provenance: "reply_door" as const,
    body: `Door reply ${number}`,
    createdAt: 1,
    delivery: [],
  };
}

describe("CommentThreads: one stable description per distinct hint, tooltips visual only", () => {
  it("gives the door's hint one stable description, present before focus and unchanged as the visual tooltip opens and closes", async () => {
    const rows = await threadOfEveryKind();
    const door = within(rows.door).getByRole("button", { name: "Reply for Bot via Lens reply command" });
    // Before any focus: the description is already there, rendered with the button.
    const id = door.getAttribute("aria-describedby");
    expect(id).toBeTruthy();
    const hint = document.getElementById(id!)!;
    expect(hint.textContent).toBe(REPLY_DOOR_TOOLTIP);
    expect(hint.classList.contains("lens-comments-sr-only")).toBe(true);
    expect(rows.door.contains(hint)).toBe(true);

    // The visual tooltip opens: the same description, and nothing new in the
    // accessibility tree (the tooltip is aria-hidden, its role="tooltip" copy too).
    act(() => door.focus());
    const tooltip = await screen.findByRole("tooltip", { hidden: true });
    expect(tooltip.textContent).toBe(REPLY_DOOR_TOOLTIP);
    expect(tooltip.closest('[aria-hidden="true"]')).not.toBeNull();
    expect(screen.queryByRole("tooltip")).toBeNull();
    expect(door.getAttribute("aria-describedby")).toBe(id);
    expect(document.getElementById(id!)).toBe(hint);

    // It closes: still the same description.
    act(() => door.blur());
    await waitFor(() => expect(screen.queryByRole("tooltip", { hidden: true })).toBeNull());
    expect(door.getAttribute("aria-describedby")).toBe(id);
    expect(hint.textContent).toBe(REPLY_DOOR_TOOLTIP);

    // And after its explanation popover opens and closes.
    await openExplanation(door);
    expect(door.getAttribute("aria-describedby")).toBe(id);
    await closeWithEscape(door);
    expect(door.getAttribute("aria-describedby")).toBe(id);
    expect(document.getElementById(id!)).toBe(hint);
  });

  it("gives two door triggers two distinct description ids", () => {
    render(
      <ReadOnlyCommentThreads
        label="Doors"
        threads={[
          {
            thread: {
              id: "t1",
              alias: "TH-1",
              state: "open",
              title: null,
              subjectAlias: null,
              entryCount: 2,
              createdAt: 1,
              closedAt: null,
            },
            entries: [doorEntry(1, "Peer", "peer"), doorEntry(2, "Bot", "bot")],
          },
        ]}
      />,
    );
    const doors = within(panel("Doors")).getAllByRole("button", { name: /via Lens reply command/ });
    expect(doors).toHaveLength(2);
    const ids = doors.map((door) => door.getAttribute("aria-describedby"));
    expect(ids.every(Boolean)).toBe(true);
    expect(new Set(ids).size).toBe(2);
    for (const id of ids) expect(document.getElementById(id!)?.textContent).toBe(REPLY_DOOR_TOOLTIP);
  });

  it("keeps equal-name hints visual only: no description before, during or after the tooltip", async () => {
    const rows = await threadOfEveryKind();
    for (const [row, name] of [
      [rows.relay, RELAY_PROVENANCE_LABEL],
      [rows.unknown, UNRECOGNISED_SOURCE_TEXT],
    ] as const) {
      const trigger = within(row).getByRole("button", { name });
      expect(trigger.hasAttribute("aria-describedby")).toBe(false);
      act(() => trigger.focus());
      const tooltip = await screen.findByRole("tooltip", { hidden: true });
      expect(tooltip.textContent).toBe(name);
      expect(tooltip.closest('[aria-hidden="true"]')).not.toBeNull();
      expect(screen.queryByRole("tooltip")).toBeNull();
      expect(trigger.hasAttribute("aria-describedby")).toBe(false);
      act(() => trigger.blur());
      await waitFor(() => expect(screen.queryByRole("tooltip", { hidden: true })).toBeNull());
      expect(trigger.hasAttribute("aria-describedby")).toBe(false);
    }
  });

  it("keeps the info button's and the kept-draft lock's tooltips out of the accessibility tree, with no description", async () => {
    await openThreadWith("a1", ["Before"]);
    render(<CommentThreads subject={subjectA} />);
    fireEvent.change(await screen.findByRole("textbox", { name: "Comment on TH-1" }), {
      target: { value: "Still mine" },
    });
    backend.comments.refuse(REFUSED_REASON);
    refreshA1();
    const info = await within(panel()).findByRole("button", { name: STORE_DETAILS_LABEL });
    const lock = within(threadCard("TH-1")).getByRole("img", { name: KEPT_DRAFT_LABEL });
    for (const [trigger, name] of [
      [info, STORE_DETAILS_LABEL],
      [lock, KEPT_DRAFT_LABEL],
    ] as const) {
      act(() => trigger.focus());
      const tooltip = await screen.findByRole("tooltip", { hidden: true });
      expect(tooltip.textContent).toBe(name);
      expect(tooltip.closest('[aria-hidden="true"]')).not.toBeNull();
      expect(screen.queryByRole("tooltip")).toBeNull();
      expect(trigger.hasAttribute("aria-describedby")).toBe(false);
      act(() => trigger.blur());
      await waitFor(() => expect(screen.queryByRole("tooltip", { hidden: true })).toBeNull());
    }
  });
});
