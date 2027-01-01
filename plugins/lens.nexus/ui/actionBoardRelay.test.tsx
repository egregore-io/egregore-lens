// @vitest-environment jsdom
// one reader for an Action Board comment relayed as a DM, the relay
// mark the sender adds, and the comment card every DM view draws.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const layout = { openSurface: vi.fn() };
let hasLayout = true;
vi.mock("@/stores/workbench/layout", () => ({ useLayoutPortOptional: () => (hasLayout ? layout : null), useLayoutOnPress: () => (hasLayout ? layout : null) }));
vi.mock("@/runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/runtime")>()),
  useLensRuntimeOptional: () => null,
}));
let unplaced: { text: string; discussionGone: boolean } | null = null;
vi.mock("@/stores/threads/unplacedAnswers", () => ({ useUnplacedAnswer: () => unplaced }));
const openDiscussionReference = vi.fn(async () => true);
vi.mock("@/ui/features/references/openDiscussionReference", () => ({
  openDiscussionReference: (...args: unknown[]) => openDiscussionReference(...(args as [])),
}));
const openChatFileInRail = vi.fn();
vi.mock("@/ui/workbench/routing/openChatFile", () => ({
  openChatFileInRail: (...args: unknown[]) => openChatFileInRail(...args),
}));
// The ref goes through the shared reference renderer (T-/D- chips).
vi.mock("@/ui/features/references/ReferenceLink", () => ({
  ReferenceText: ({ text }: { text: string }) => <span data-testid="reference-text">{text}</span>,
}));

import { ActionBoardCommentCard } from "./ActionBoardCommentCard";
import { actionBoardRelayMetadata, readActionBoardComment, readRelayedComment } from "./actionBoardRelay";
import { recentDmMessages } from "./dmPreview";

const HISTORY = "python3 -I /opt/lens_thread.py --home /data/lens history D-118/TH-617";
const REPLY = 'python3 -I /opt/lens_thread.py --home /data/lens reply D-118/TH-617 "<your reply>"';
const RELAY = JSON.stringify({
  type: "message-thread",
  source: "action-board",
  payload: { id: "D-118/TH-617", type: "decision", seq: 2, content: "Ship **Postgres**", reply: REPLY, history: HISTORY },
});

afterEach(() => {
  cleanup();
  openDiscussionReference.mockClear();
  openChatFileInRail.mockClear();
  hasLayout = true;
});

describe("readActionBoardComment", () => {
  it("reads a decision or task comment envelope", () => {
    expect(readActionBoardComment(RELAY)).toEqual({
      subjectKind: "decision", subjectRef: "D-118", threadRef: "TH-617",
      discussionRef: "D-118/TH-617", content: "Commented on D-118", quiet: true,
    });
    expect(readActionBoardComment(RELAY.replace(/D-118/g, "T-5").replace('"decision"', '"task"'))).toMatchObject({
      subjectKind: "task", subjectRef: "T-5", discussionRef: "T-5/TH-617",
    });
  });

  // the kind comes from the thread id; "type" is only a hint.
  it.each([
    ["task", "D-118/TH-617", "decision", "D-118"],
    ["decision", "D-118/TH-617", "decision", "D-118"],
    ["task", "T-1561/TH-618", "task", "T-1561"],
    ["decision", "T-1561/TH-618", "task", "T-1561"],
    ["verdict", "D-7/TH-2", "decision", "D-7"],
  ])('reads "type":"%s" with id %s as a %s comment', (type, id, kind, ref) => {
    const body = JSON.stringify({ type: "message-thread", source: "action-board", payload: { id, type, seq: 0, content: "hi" } });
    expect(readActionBoardComment(body)).toEqual({
      subjectKind: kind, subjectRef: ref, threadRef: id.split("/")[1], discussionRef: id, content: "Commented on " + ref, quiet: true,
    });
  });

  it.each([
    ["bad JSON", "{not json"],
    ["plain prose", "hello D-118"],
    ["another source", RELAY.replace('"action-board"', '"ci"')],
    ["a file-reader comment", '{"type":"message-thread","source":"file-reader","payload":{"id":"TH-3","type":"file","content":"x"}}'],
    ["a bare subject id", RELAY.replace('"D-118/TH-617"', '"D-118"')],
  ])("leaves %s alone", (_label, body) => {
    expect(readActionBoardComment(body)).toBeNull();
    expect(actionBoardRelayMetadata(body, () => "Principal One")).toBeNull();
  });
});

describe("relay mark for the sender", () => {
  it("names the board, the thread and the author, without touching the body", () => {
    const body = String(RELAY);
    expect(actionBoardRelayMetadata(body, () => " Principal One ")).toEqual({
      relay: { source: "action-board", thread: "D-118/TH-617", author: "Principal One" },
    });
    expect(body).toBe(RELAY);
    expect(actionBoardRelayMetadata(body, () => " ")).toBeNull();
  });
});

describe("ActionBoardCommentCard", () => {
  it("draws one quiet line for a person's comment, which opens its discussion, and nothing of what the agent got", () => {
    const { container } = render(<ActionBoardCommentCard comment={readActionBoardComment(RELAY)!} author="Principal One" />);
    expect(container.textContent).toBe("Principal One commented on D-118");
    fireEvent.click(screen.getByRole("button", { name: "Principal One commented on D-118" }));
    expect(openDiscussionReference).toHaveBeenCalledExactlyOnceWith("D-118/TH-617", layout, undefined, null);
  });

  it("draws an agent's answer as a card with its words", async () => {
    const answer = JSON.stringify({ type: "message-thread", source: "action-board", payload: { id: "D-118/TH-617", type: "task" } }) + "\nShip **Postgres**";
    const { container } = render(<ActionBoardCommentCard comment={readActionBoardComment(answer)!} author="scout" />);
    const card = screen.getByTestId("action-board-comment");
    expect(card.querySelector(".nx-abc-title")?.textContent).toBe("Action Board · answer by scout on D-118");
    expect(screen.getByTestId("reference-text").textContent).toBe("D-118");
    expect(await screen.findByText("Postgres", { selector: "strong" }, { timeout: 5_000 })).toBeTruthy();
    expect(container.textContent).not.toMatch(/message-thread|payload|TH-617/);
    fireEvent.click(screen.getByRole("button", { name: "Open decision D-118" }));
    expect(openDiscussionReference).toHaveBeenCalledExactlyOnceWith("D-118/TH-617", layout, undefined, null);
  });

  it("without a workbench layout, opens through the host's own path, or offers no action", () => {
    hasLayout = false;
    const onOpenThread = vi.fn();
    const { unmount } = render(<ActionBoardCommentCard comment={readActionBoardComment(RELAY)!} author="Principal One" onOpenThread={onOpenThread} />);
    fireEvent.click(screen.getByRole("button", { name: "Principal One commented on D-118" }));
    expect(onOpenThread).toHaveBeenCalledTimes(1);
    expect(openDiscussionReference).not.toHaveBeenCalled();
    unmount();
    render(<ActionBoardCommentCard comment={readActionBoardComment(RELAY)!} author="Principal One" />);
    expect(screen.queryByRole("button")).toBeNull();
  });
});

describe("a comment on a file", () => {
  const onFile = (payload: object) => JSON.stringify({ type: "message-thread", source: "file-reader",
    payload: { id: "TH-3", type: "file_mark", seq: 0, content: "Like this **glow**", reply: REPLY, history: HISTORY, ...payload } });

  it("names the file only and opens it at the comment", () => {
    const { container } = render(<ActionBoardCommentCard comment={readRelayedComment(onFile({ at: "/work/notes.md:5-7" }))!} author="Principal One" />);
    expect(container.textContent).toBe("Principal One commented on notes.md");
    expect(container.innerHTML).not.toContain("/work");
    fireEvent.click(screen.getByRole("button"));
    expect(openChatFileInRail).toHaveBeenCalledExactlyOnceWith("/work/notes.md", { commentThreadRef: "TH-3" });
  });

  it("finds the discussion when the message does not say which file", () => {
    const { container } = render(<ActionBoardCommentCard comment={readRelayedComment(onFile({ id: "TH-31" }))!} author="Principal One" />);
    expect(container.textContent).toBe("Principal One commented on a file");
    fireEvent.click(screen.getByRole("button"));
    expect(openDiscussionReference).toHaveBeenCalledExactlyOnceWith("TH-31", layout, undefined, null);
  });
});

describe("an answer that found no discussion", () => {
  const answer = JSON.stringify({ type: "message-thread", source: "action-board",
    payload: { id: "T-12/TH-9", type: "task", address: "TH-9:002", threadId: "c".repeat(32), entryId: "d".repeat(32) } }) + "\nOn Monday.";
  afterEach(() => { unplaced = null; });

  it("offers a way there only while there is one", () => {
    unplaced = { text: "Not yet.", discussionGone: false };
    const { rerender } = render(<ActionBoardCommentCard comment={readRelayedComment(answer)!} author="scout" messageId="m_1" />);
    expect(screen.getByRole("button", { name: "Open task T-12" })).toBeTruthy();
    unplaced = { text: "It is gone.", discussionGone: true };
    rerender(<ActionBoardCommentCard comment={readRelayedComment(answer)!} author="scout" messageId="m_1" />);
    expect(screen.getByRole("status").textContent).toBe("It is gone.");
    expect(screen.queryByRole("button")).toBeNull();
  });
});

describe("DM preview rows", () => {
  it("carry the parsed comment for a relay and nothing for other bodies", () => {
    const rows = recentDmMessages([
      { messageId: "a", from: "Principal One", when: 1, body: RELAY },
      { messageId: "b", from: "integrator", when: 2, body: '{"type":"message-thread","source":"other"}' },
    ]);
    expect(rows.map((row) => row.comment?.threadRef ?? null)).toEqual(["TH-617", null]);
    expect(rows[0]!.body).toBe(RELAY);
  });
});
