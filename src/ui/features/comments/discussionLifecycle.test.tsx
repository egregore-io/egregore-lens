// @vitest-environment jsdom
// The discussion lifecycle as the panels show it: a done
// ticket's discussions are closed with no reply box, no new discussion
// starts on it (the control says why on hover), reopening the ticket revives
// nothing and lets a new one start. Through the REAL comments port and
// runtime bindings; the fake backend mirrors lens/stores/comment_lifecycle.py.
import { act, cleanup, render, screen, waitFor, within, fireEvent } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import {
  appendComment,
  closeBoardItem,
  createActionDecision,
  answerActionDecision,
  withdrawActionDecision,
  openCommentThread,
  updateActionItem,
  type PersistedActionItem,
} from "@/runtime/implementations/tauriDomains";
import {
  createFakeActionItemsBackend,
  domainActionItemsRuntime,
  domainCommentsRuntime,
} from "@/runtime/agui/__tests__/fakeActionItemsBackend";
import type { CommentSubjectInput } from "@/ports/comments/CommentsPort";
import { useGlobalAguiBridge } from "@/stores/session/sessions/runtime/useGlobalAguiBridge";
import { CommentThreads } from "./CommentThreads";

const backend = createFakeActionItemsBackend();
const subject: CommentSubjectInput = { kind: "task", taskId: "a1", alias: "T-1", title: "Plan release" };
const DONE = "T-1 is done: reopen it to start a discussion";

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function Bridge({ children }: { children?: ReactNode }) {
  useGlobalAguiBridge();
  return <>{children}</>;
}

async function discussion(body: string) {
  const thread = await openCommentThread({ kind: "task", v: 1, taskId: "a1" });
  await appendComment(thread.id, { kind: "note", body });
  return thread;
}

async function move(status: string) {
  await act(async () => {
    if (status === "done") {
      const current = backend.table.get("a1");
      const result = await closeBoardItem({
        itemId: "a1",
        expectedProjectId: current?.egregoreProjectId ?? "p1",
        expectedUpdatedAt: current?.updatedAt ?? 1,
      });
      if (!result.ok) throw new Error(result.message);
    } else {
      await updateActionItem("a1", { status } as Partial<PersistedActionItem>);
    }
  });
  await flush();
}

beforeEach(() => {
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  backend.reset();
  backend.install();
  installLensRuntime(createTestRuntime({ actionItems: domainActionItemsRuntime(), comments: domainCommentsRuntime() }));
  backend.table.set("a1", {
    id: "a1", ref: "T-1", title: "Plan release", status: "in_progress", egregoreProjectId: "p1",
    createdAt: 1, updatedAt: 1, metadata: {},
  } as unknown as PersistedActionItem);
});

afterEach(async () => {
  backend.comments.reset();
  cleanup();
  await flush();
  delete window.lensElectron;
  vi.restoreAllMocks();
});

describe("a ticket moved to Done", () => {
  it("shows both discussions closed with no reply box and refuses a new one with a hover reason", async () => {
    await discussion("First");
    await discussion("Second");
    render(<Bridge><CommentThreads subject={subject} presentation="discussion" /></Bridge>);
    await screen.findByRole("article", { name: "Comment thread TH-1" });
    expect(screen.getAllByRole("button", { name: /^Close comment thread/ })).toHaveLength(2);

    await move("done");
    await waitFor(() => expect(screen.queryAllByRole("button", { name: /^Close comment thread/ })).toHaveLength(0));
    expect(screen.queryAllByRole("textbox")).toHaveLength(0);
    expect(screen.queryByRole("button", { name: /^Reply to TH-/ })).toBeNull();
    const fresh = screen.getByRole("button", { name: `New comment thread: ${DONE}` }) as HTMLButtonElement;
    expect(fresh.disabled).toBe(true);
    expect(fresh.parentElement?.getAttribute("title")).toBe(DONE);
    fireEvent.click(screen.getByRole("button", { name: "Resolved 2" }));
    for (const reopen of screen.getAllByRole("button", { name: /^Reopen comment thread TH-\d: / })) {
      expect((reopen as HTMLButtonElement).disabled).toBe(true);
      expect(reopen.parentElement?.getAttribute("title")).toBe(DONE);
    }
    // The closed look names why: "Closed (ticket done)".
    expect(screen.getAllByText("Closed (ticket done)").length).toBeGreaterThan(0);
  });

  it("a done ticket's card offers no way to start a discussion", async () => {
    await move("done");
    render(<Bridge><CommentThreads subject={subject} presentation="card" /></Bridge>);
    const empty = await screen.findByText("No discussion.");
    expect(empty.getAttribute("title")).toBe(DONE);
    expect(screen.queryByRole("textbox")).toBeNull();
  });

  it("reopening the ticket revives nothing and lets a new discussion start", async () => {
    await discussion("Before done");
    render(<Bridge><CommentThreads subject={subject} presentation="card" /></Bridge>);
    await screen.findByRole("textbox", { name: "Comment on TH-1" });
    await move("done");
    await waitFor(() => expect(screen.queryByRole("textbox", { name: "Comment on TH-1" })).toBeNull());
    const card = screen.getByRole("article", { name: "Comment thread TH-1" });
    // A narrow card leaves the unusable Reopen out; the Closed mark says why.
    expect(within(card).queryByRole("button", { name: /Reopen/ })).toBeNull();
    expect(within(card).getByText("Closed").getAttribute("title")).toBe(DONE);

    await move("todo");
    await waitFor(() => expect(screen.getByRole("button", { name: "New comment thread" })).toBeTruthy());
    expect(screen.queryByRole("textbox", { name: "Comment on TH-1" })).toBeNull();
    expect(within(card).queryByRole("button", { name: /Reopen/ })).toBeNull();
    expect(within(card).getByText("Closed").getAttribute("title")).toBe("Closed (ticket done): start a new discussion");
  });
});

describe("a decision that is over", () => {
  it.each(["decided", "withdrawn"])("closes its discussion once it is %s, and only a decided one takes a new one", async (state) => {
    const asked = await createActionDecision({ title: "Pick a database", project_id: "p1" });
    const thread = await openCommentThread({ kind: "decision", v: 1, decisionId: asked.id });
    await appendComment(thread.id, { kind: "note", body: "Thoughts?" });
    const decided: CommentSubjectInput = { kind: "decision", decisionId: asked.id, alias: asked.ref, title: asked.title };
    render(<Bridge><CommentThreads subject={decided} presentation="discussion" /></Bridge>);
    await screen.findByRole("button", { name: /^Close comment thread/ });
    await act(async () => {
      if (state === "decided") await answerActionDecision(asked.id, asked.revision, { via: "change", text: "Postgres" });
      else await withdrawActionDecision(asked.id, asked.revision);
    });
    await flush();
    const name = state === "decided" ? "New comment thread" : `New comment thread: ${asked.ref} is withdrawn: reopen it to start a discussion`;
    await waitFor(() => expect(screen.getByRole("button", { name })).toBeTruthy());
    expect(screen.queryByRole("button", { name: /^Close comment thread/ })).toBeNull();
  });
});
