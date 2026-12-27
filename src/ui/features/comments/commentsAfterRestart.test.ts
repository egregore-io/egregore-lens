// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from "vitest";
import type { CommentsPort } from "@/ports/comments/CommentsPort";
import { commentDraftKey, editCommentDraft } from "./commentDrafts";

beforeEach(() => window.localStorage.clear());

/** Lens started anew, with the same storage. */
async function lens() {
  vi.resetModules();
  const { keptCommentSeat } = await import("./commentPanelState");
  const port = {} as CommentsPort;
  const seat = (identity: string) => keptCommentSeat(port, identity);
  const write = (identity: string, key: string, text: string) =>
    seat(identity).update((state) => ({ ...state, drafts: editCommentDraft(state.drafts, key, text) }));
  return { seat, write };
}
const soon = () => new Promise((done) => setTimeout(done, 5));
const reply = commentDraftKey("task:a", "thread-1");
const fresh = commentDraftKey("task:a", null);

it("has the comments that were being written, each in its thread and on its subject only", async () => {
  const before = await lens();
  before.write("task:a", reply, "Which planks");
  before.write("task:a", fresh, "A new question");
  const after = await lens();
  after.seat("task:a");
  after.seat("task:b");
  await soon();
  expect(after.seat("task:a").snapshot().drafts).toEqual({ [reply]: "Which planks", [fresh]: "A new question" });
  expect(after.seat("task:b").snapshot().drafts).toEqual({});
});

it("forgets a comment that was sent or cleared", async () => {
  const before = await lens();
  before.write("task:a", reply, "Which planks");
  before.write("task:a", reply, "");
  expect(window.localStorage.length).toBe(0);
  const after = await lens();
  after.seat("task:a");
  await soon();
  expect(after.seat("task:a").snapshot().drafts).toEqual({});
});

it("puts an old text after what is typed now, and never over it, also through one more restart", async () => {
  (await lens()).write("task:a", reply, "Old");
  const after = await lens();
  after.write("task:a", reply, "New");
  after.write("task:a", fresh, "Another");
  await soon();
  expect(after.seat("task:a").snapshot().drafts).toEqual({ [reply]: "New\n\nOld", [fresh]: "Another" });
  const third = await lens();
  third.seat("task:a");
  await soon();
  expect(third.seat("task:a").snapshot().drafts).toEqual({ [reply]: "New\n\nOld", [fresh]: "Another" });
});

it("has the comments of both windows that were open", async () => {
  const one = await lens();
  const two = await lens();
  one.write("task:a", reply, "From one");
  two.write("task:a", reply, "From two");
  const after = await lens();
  after.seat("task:a");
  await soon();
  expect((after.seat("task:a").snapshot().drafts[reply] as string).split("\n\n").sort()).toEqual(["From one", "From two"]);
});

it("remembers which message an answer belongs to", async () => {
  const before = await lens();
  before.write("task:a", reply, "Yes, the left ones");
  const message = { id: "e-2", alias: "TH-1#2", number: 2, threadId: "thread-1", author: { kind: "agent", label: "Robin" }, body: "Which planks?" } as never;
  before.seat("task:a").update((state) => ({ ...state, answering: { [reply]: message } }));
  const after = await lens();
  after.seat("task:a");
  await soon();
  expect(after.seat("task:a").snapshot()).toMatchObject({ drafts: { [reply]: "Yes, the left ones" }, answering: { [reply]: message } });
});

it("remembers where in a file an unfinished comment belongs", async () => {
  const before = await lens();
  const place = { kind: "place", path: "notes.md" } as never;
  before.seat("file:notes").places.set("p1", place);
  before.seat("file:notes").places.set("p2", place);
  before.write("file:notes", commentDraftKey("file:notes#p1", null), "Is this right?");
  const after = await lens();
  after.seat("file:notes");
  await soon();
  expect([...after.seat("file:notes").places]).toEqual([["p1", place]]);
});
