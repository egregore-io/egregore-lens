// @vitest-environment jsdom
// CommentThreads through the REAL comments port, runtime bindings, AG-UI
// decoder and global bridge; the only fake is the backend behind
// `window.lensElectron` (fakeCommentsStore mirrors threads.py).
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import * as domain from "@/runtime/implementations/tauriDomains";
import type { PersistedActionItem } from "@/runtime/implementations/tauriDomains";
import {
  createFakeActionItemsBackend,
  domainActionItemsRuntime,
  domainCommentsRuntime,
} from "@/runtime/agui/__tests__/fakeActionItemsBackend";
import type { CommentsPort, CommentSubjectInput } from "@/ports/comments/CommentsPort";
import { useGlobalAguiBridge } from "@/stores/session/sessions/runtime/useGlobalAguiBridge";
import { EMPTY_DRAFT } from "@/ui/extensions/action-board/actionBoardModel";
import { CommentThreads } from "./CommentThreads";
import { ReadOnlyCommentThreads } from "./ReadOnlyCommentThreads";

const backend = createFakeActionItemsBackend();

function task(id: string, ref: string, title = id): PersistedActionItem {
  return {
    ...EMPTY_DRAFT,
    id,
    ref,
    title,
    egregoreProjectId: "p1",
    createdAt: 1,
    updatedAt: 1,
    metadata: {},
  } as PersistedActionItem;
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
  return within(scope).getByRole("article", { name: `Thread ${alias}` });
}

function commandsSince(start: number) {
  return backend.state.calls.slice(start).map((call) => call.command);
}

beforeEach(() => {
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
    expect(backend.state.calls.every((call) => call.command.startsWith("comments."))).toBe(true);
  });

  it("expands open threads, folds closed ones, and renders aliases in order", async () => {
    const closed = await openThreadWith("a1", ["Old point"]);
    await domain.closeCommentThread(closed.id);
    await openThreadWith("a1", ["First", "Second"]);
    render(<CommentThreads subject={subjectA} />);

    const open = await waitFor(() => threadCard("TH-2"));
    const entries = within(open).getAllByRole("listitem").filter((node) => node.matches(".lens-comments-entry"));
    expect(entries.map((node) => node.getAttribute("aria-label"))).toEqual(["Comment TH-2#1", "Comment TH-2#2"]);
    expect(within(open).getByRole("button", { name: "Copy thread alias TH-2" })).toBeTruthy();
    expect(within(open).getByRole("textbox", { name: "Comment on TH-2" })).toBeTruthy();

    const folded = threadCard("TH-1");
    expect(folded.querySelector("details")?.hasAttribute("open")).toBe(false);
    expect(within(folded).queryByRole("textbox")).toBeNull();
    expect(within(folded).getByRole("button", { name: "Reopen thread TH-1" })).toBeTruthy();
  });

  it("copies a thread alias", async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    await openThreadWith("a1", ["Hi"]);
    render(<CommentThreads subject={subjectA} />);
    fireEvent.click(await screen.findByRole("button", { name: "Copy thread alias TH-1" }));
    await flush();
    expect(writeText).toHaveBeenCalledWith("TH-1");
    expect(screen.getByText("Copied")).toBeTruthy();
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
    fireEvent.change(await screen.findByRole("textbox", { name: "Start a thread" }), {
      target: { value: "Idea for A" },
    });
    view.rerender(<CommentThreads subject={subjectB} />);
    await waitFor(() =>
      expect((screen.getByRole("textbox", { name: "Start a thread" }) as HTMLTextAreaElement).value).toBe(""),
    );
    view.rerender(<CommentThreads subject={subjectA} />);
    await waitFor(() =>
      expect((screen.getByRole("textbox", { name: "Start a thread" }) as HTMLTextAreaElement).value).toBe(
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
    expect(within(card).getByText("Saved here. Not sent to an agent yet.")).toBeTruthy();
    expect(within(card).getByText("Saved as TH-1#1. Not sent to an agent yet.")).toBeTruthy();
    expect((within(card).getByRole("textbox") as HTMLTextAreaElement).value).toBe("");
    expect(card.textContent).not.toMatch(/\bdelivered\b/i);

    const commands = commandsSince(before);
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
    expect(alert.textContent).toContain("Not saved: this thread is closed. Reopen it to add a comment.");
    expect(alert.textContent).toContain(`comment thread is closed: ${thread.id}`);
    // The panel learns the thread is closed: no composer, and Reopen keeps the text.
    await waitFor(() => expect(threadCard("TH-1").getAttribute("data-state")).toBe("closed"));
    expect(screen.queryByRole("textbox", { name: "Comment on TH-1" })).toBeNull();

    const before = backend.state.calls.length;
    fireEvent.click(screen.getByRole("button", { name: "Reopen thread TH-1" }));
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
    fireEvent.click(await screen.findByRole("button", { name: "Close thread TH-1" }));
    await waitFor(() => expect(threadCard("TH-1").getAttribute("data-state")).toBe("closed"));
    expect(screen.queryByRole("textbox", { name: "Comment on TH-1" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "New thread" }));
    const box = screen.getByRole("textbox", { name: "First comment of a new thread" });
    await waitFor(() => expect(document.activeElement).toBe(box));
    fireEvent.change(box, { target: { value: "Round two" } });
    fireEvent.click(screen.getByRole("button", { name: "Send first comment of a new thread" }));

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
    const box = await screen.findByRole("textbox", { name: "Start a thread" });
    fireEvent.change(box, { target: { value: "Kick off" } });
    fireEvent.click(screen.getByRole("button", { name: "Send first comment of a new thread" }));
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
  it("marks agent rows only for relayed comments", async () => {
    const thread = await openThreadWith("a1", []);
    backend.comments.relayEntry(thread.id, {
      body: "Done on my side",
      author: { type: "agent", id: "paul", label: "Paul" },
    });
    backend.comments.storeEntry(thread.id, {
      body: "Pretending",
      author: { type: "agent", id: "mallory", label: "Mallory" },
    });
    render(<CommentThreads subject={subjectA} />);
    const relayed = await screen.findByRole("listitem", { name: "Comment TH-1#1" });
    const local = screen.getByRole("listitem", { name: "Comment TH-1#2" });
    expect(relayed.getAttribute("data-author")).toBe("agent");
    expect(within(relayed).getByText("Agent, via relay")).toBeTruthy();
    expect(within(relayed).queryByText("Saved here. Not sent to an agent yet.")).toBeNull();
    expect(local.getAttribute("data-author")).toBe("user");
    expect(within(local).queryByText("Agent, via relay")).toBeNull();
    expect(within(local).getByText("Saved here. Not sent to an agent yet.")).toBeTruthy();
  });

  it("shows recipients as the thread's selection only, with no picker", async () => {
    const thread = await openThreadWith("a1", ["Hello"]);
    await domain.addCommentRecipient(thread.id, {
      project_id: "p1",
      kind: "nexus-agent",
      source: "http://127.0.0.1:8765",
      target_id: "paul",
    });
    render(<CommentThreads subject={subjectA} />);
    const card = await waitFor(() => threadCard("TH-1"));
    await waitFor(() =>
      expect(card.textContent).toContain("Selected for this thread: paul (nexus-agent)"),
    );
    expect(within(card).queryByRole("combobox")).toBeNull();
    expect(within(card).queryByRole("button", { name: /recipient/i })).toBeNull();
    // The selection does not make an unsent comment look sent.
    expect(within(card).getByText("Saved here. Not sent to an agent yet.")).toBeTruthy();
  });

  it("words receipts as recorded and never shows an unknown state as sent", async () => {
    const thread = await openThreadWith("a1", ["Ping"]);
    const entryId = backend.comments.threads.get(thread.id)!.entries[0].id;
    backend.comments.admit(entryId, [
      { target: "paul", state: "unknown" },
      { target: "bob", state: "delivered" },
      { target: "ann", state: null },
    ]);
    render(<CommentThreads subject={subjectA} />);
    const records = await screen.findByRole("list", { name: "Delivery records for TH-1#1" });
    expect(Array.from(records.querySelectorAll("li")).map((node) => node.textContent)).toEqual([
      "paul: Delivery unknown",
      "bob: Delivery unknown",
      "ann: No receipt yet",
    ]);
    expect(records.textContent).not.toMatch(/delivered|: sent/i);
  });
});

describe("CommentThreads: pagination", () => {
  it("pages older comments and older threads by cursor", async () => {
    const bodies = Array.from({ length: 25 }, (_, index) => `Comment ${index + 1}`);
    await openThreadWith("a1", bodies);
    for (let index = 0; index < 11; index += 1) await openThreadWith("a1", [`Thread ${index + 2}`]);
    render(<CommentThreads subject={subjectA} />);

    await waitFor(() => expect(screen.getAllByRole("article")).toHaveLength(10));
    fireEvent.click(screen.getByRole("button", { name: "Show older threads" }));
    await waitFor(() => expect(screen.getAllByRole("article")).toHaveLength(12));
    expect(screen.queryByRole("button", { name: "Show older threads" })).toBeNull();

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
    expect(screen.queryByRole("button", { name: /Close thread|New thread|Send/ })).toBeNull();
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
    render(<CommentThreads subject={{ kind: "task", taskId: "ghost", alias: "T-9", title: "Ghost" }} />);
    const box = await screen.findByRole("textbox", { name: "Start a thread" });
    fireEvent.change(box, { target: { value: "Anyone?" } });
    fireEvent.click(screen.getByRole("button", { name: "Send first comment of a new thread" }));
    expect((await screen.findByRole("alert")).textContent).toContain("action item not found: ghost");
    await waitFor(() => expect(screen.queryByRole("textbox")).toBeNull());
    expect(
      screen.getByText("This task is no longer available. Its comments are read-only."),
    ).toBeTruthy();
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
                author: { kind: "user", label: "Earl" },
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
      within(legacy).queryByRole("button", { name: /Send|Close thread|Reopen|New thread/ }),
    ).toBeNull();
  });
});
