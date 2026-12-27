import { describe, expect, it } from "vitest";
import type { ReviewMark } from "@/runtime/types/reviews";
import { reviewSnapshotItems } from "./sendReviewSnapshot";

// the marked-page batch, its Retry, replay and screenshot are gone from the
// send. What stays here is which saved notes wait for the Send island.

type Row = { id: string; delivery: { state: string } | null };

function mark(number: number, { state = "open", rows = [] as Row[], kind = "note", author = "user" } = {}): ReviewMark {
  return {
    number,
    thread: { id: `thread${number}`, state, project_id: null },
    entries: [{
      id: `entry${number}`, kind, author: { type: author }, body: `Change ${number}`, recipients: rows,
    }],
  } as unknown as ReviewMark;
}

describe("the notes waiting for Send", () => {
  it("lists open saved user notes in visual order, never a closed thread or an agent's entry", () => {
    const items = reviewSnapshotItems([mark(3), mark(1), mark(2, { state: "closed" }), mark(4, { author: "agent" })]);
    expect(items.map(({ mark: m }) => m.number)).toEqual([1, 3]);
  });

  it("a note any agent accepted is sent; one Nexus refused for everyone still waits for Send", () => {
    const accepted = mark(1, { rows: [
      { id: "a", delivery: { state: "accepted_by_bus" } },
      { id: "b", delivery: { state: "failed" } },
    ] });
    const refused = mark(2, { rows: [{ id: "c", delivery: { state: "failed" } }] });
    expect(reviewSnapshotItems([accepted, refused]).map(({ entry }) => entry.id)).toEqual(["entry2"]);
  });

  it("waits on every saved user note and ask of a thread", () => {
    const thread = mark(1);
    thread.entries.push({ ...thread.entries[0]!, id: "reply", kind: "ask", body: "and this" });
    expect(reviewSnapshotItems([thread]).map(({ entry }) => entry.id)).toEqual(["entry1", "reply"]);
  });
});

it("takes the newest message by its number, wherever its address places it in the list", () => {
  const entry = (number: number, body: string, state: string | null) => ({ id: "e" + number, number, body, kind: "note", author: { type: "user" },
    recipients: state ? [{ delivery: { state } }] : [] });
  const mark = { number: 1, thread: { id: "t", state: "open" },
    entries: [entry(1, "First", "accepted_by_bus"), entry(3, "Below the first", null), entry(2, "Second", "accepted_by_bus")] } as unknown as ReviewMark;
  expect(reviewSnapshotItems([mark]).map((item) => item.entry.body)).toEqual(["Below the first"]);
});

describe("several comments saved in one discussion", () => {
  const saved = (number: number, state: string | null = null, more: object = {}) => ({ id: "e" + number, number, body: "Comment " + number, kind: "note",
    author: { type: "user" }, recipients: state ? [{ delivery: { state } }] : [], ...more });
  const thread = (...entries: object[]) => ({ number: 1, thread: { id: "t", state: "open" }, entries }) as unknown as ReviewMark;
  const waiting = (mark: ReviewMark) => reviewSnapshotItems([mark]).map(({ entry }) => entry.id);

  it("all go out, in the order in which they were written", () => {
    expect(waiting(thread(saved(1, "accepted_by_bus"), saved(3), saved(2)))).toEqual(["e2", "e3"]);
  });

  it("one that was passed over still waits after a later one was accepted", () => {
    expect(waiting(thread(saved(1, "accepted_by_bus"), saved(2), saved(3, "accepted_by_bus")))).toEqual(["e2"]);
  });
});
