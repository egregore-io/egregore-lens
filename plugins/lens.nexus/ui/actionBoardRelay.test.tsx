// @vitest-environment jsdom
// one reader for an Action Board comment relayed as a DM, the relay
// mark the sender adds, and the comment card every DM view draws.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const layout = { openSurface: vi.fn() };
let hasLayout = true;
vi.mock("@/stores/workbench/layout", () => ({ useLayoutPortOptional: () => (hasLayout ? layout : null) }));
vi.mock("@/runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/runtime")>()),
  useLensRuntimeOptional: () => null,
}));
const openDiscussionReference = vi.fn(async () => true);
vi.mock("@/ui/features/references/openDiscussionReference", () => ({
  openDiscussionReference: (...args: unknown[]) => openDiscussionReference(...(args as [])),
}));
// The ref goes through the shared reference renderer (T-/D- chips).
vi.mock("@/ui/features/references/ReferenceLink", () => ({
  ReferenceText: ({ text }: { text: string }) => <span data-testid="reference-text">{text}</span>,
}));

import { ActionBoardCommentCard } from "./ActionBoardCommentCard";
import { actionBoardRelayMetadata, readActionBoardComment } from "./actionBoardRelay";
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
  hasLayout = true;
});

describe("readActionBoardComment", () => {
  it("reads a decision or task comment envelope", () => {
    expect(readActionBoardComment(RELAY)).toEqual({
      subjectKind: "decision", subjectRef: "D-118", threadRef: "TH-617",
      discussionRef: "D-118/TH-617", content: "Ship **Postgres**",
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
      subjectKind: kind, subjectRef: ref, threadRef: id.split("/")[1], discussionRef: id, content: "hi",
    });
  });

  it("draws the card for a decision thread sent as \"type\":\"task\"", () => {
    const body = RELAY.replace('"type":"decision"', '"type":"task"');
    render(<ActionBoardCommentCard comment={readActionBoardComment(body)!} author="Principal One" />);
    expect(screen.getByTestId("action-board-comment").querySelector(".nx-abc-title")?.textContent)
      .toBe("Action Board · comment by Principal One on D-118");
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
  it("draws the header, ref chip, markdown text and the open-thread action, never the CLI commands", async () => {
    const comment = readActionBoardComment(RELAY)!;
    const { container } = render(<ActionBoardCommentCard comment={comment} author="Principal One" />);
    const card = screen.getByTestId("action-board-comment");
    expect(card.querySelector(".nx-abc-title")?.textContent).toBe("Action Board · comment by Principal One on D-118");
    expect(screen.getByTestId("reference-text").textContent).toBe("D-118");
    expect(card.querySelector(".nx-abc-thread")?.textContent).toBe("TH-617");
    expect(await screen.findByText("Postgres", { selector: "strong" })).toBeTruthy();
    expect(container.textContent).not.toMatch(/message-thread|payload|python3|lens_thread|history|<your reply>/);
    fireEvent.click(screen.getByRole("button", { name: "Open decision D-118, comment thread TH-617" }));
    expect(openDiscussionReference).toHaveBeenCalledExactlyOnceWith("D-118/TH-617", layout, undefined, null);
  });

  it("without a workbench layout, opens through the host's own path, or offers no action", () => {
    hasLayout = false;
    const onOpenThread = vi.fn();
    const { unmount } = render(<ActionBoardCommentCard comment={readActionBoardComment(RELAY)!} author="Principal One" onOpenThread={onOpenThread} />);
    fireEvent.click(screen.getByRole("button", { name: "Open decision D-118, comment thread TH-617" }));
    expect(onOpenThread).toHaveBeenCalledTimes(1);
    expect(openDiscussionReference).not.toHaveBeenCalled();
    unmount();
    render(<ActionBoardCommentCard comment={readActionBoardComment(RELAY)!} author="Principal One" />);
    expect(screen.queryByRole("button", { name: /Open decision/ })).toBeNull();
  });
});

describe("DM preview rows", () => {
  it("carry the parsed comment for a relay and nothing for other bodies", () => {
    const rows = recentDmMessages([
      { messageId: "a", from: "Principal One", when: 1, body: RELAY },
      { messageId: "b", from: "integrator", when: 2, body: '{"type":"message-thread","source":"other"}' },
    ]);
    expect(rows.map((row) => row.comment?.discussionRef ?? null)).toEqual(["D-118/TH-617", null]);
    expect(rows[0]!.body).toBe(RELAY);
  });
});
