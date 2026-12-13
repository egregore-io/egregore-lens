import { describe, expect, it } from "vitest";
import type { ReviewMark } from "@/runtime/types/reviews";
import { reviewSnapshotItems } from "./sendReviewSnapshot";

// T-981 (Operator 12-10): the marked-page batch, its Retry, replay and screenshot are gone from the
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

  it("waits on the newest saved user note or ask of a thread", () => {
    const thread = mark(1);
    thread.entries.push({ ...thread.entries[0]!, id: "reply", kind: "ask", body: "and this" });
    expect(reviewSnapshotItems([thread])[0]!.entry.id).toBe("reply");
  });
});
