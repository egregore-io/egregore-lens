import { describe, expect, it } from "vitest";
import { refusal } from "@/stores/threads/__tests__/guardedStore";
import { reviewStore } from "./__tests__/reviewStore";
import type { OpenReview, ReviewRef } from "./commands";

const ref = (file: OpenReview): ReviewRef => ({ fileId: file.file_id, projectId: file.project_id });
const note = { version: 1, page: 1, rect: [0.1, 0.1, 0.2, 0.2], body: "Only for this file" };

describe("a write whose answer is unclear", () => {
  const unclear = ["internal_error", "invalid_response", "timeout", "backend_error"];
  it.each(unclear)("that was stored is found by its ID (%s)", async (kind) => {
    const world = reviewStore();
    const desk = world.client();
    const opened = await desk.open({ path: world.file("a.html", "<p>A</p>") });
    world.nexus.next("batch", { after: () => { throw refusal(kind, "No answer"); } });
    expect((await desk.note(ref(opened), note)).marks).toHaveLength(1);
  });

  it("is not made twice when the store cannot say yet, and the person tries again", async () => {
    const world = reviewStore();
    const desk = world.client();
    const opened = await desk.open({ path: world.file("a.html", "<p>A</p>") });
    const lost = () => { throw refusal("internal_error", "No answer"); };
    for (const run of [
      () => desk.note(ref(opened), note),
      () => desk.suggestionCreate(ref(opened), { author: "Editor", kind: "note", page: 1 }),
    ]) {
      world.nexus.next("batch", { after: lost });
      world.nexus.next("receipt", { before: lost });
      await expect(run()).rejects.toThrow("not clear whether this was saved");
      await run();
    }
    const after = await desk.read(ref(opened));
    expect([after.marks.length, after.suggestions.length]).toEqual([1, 1]);
    // The same words on purpose once more are another note.
    expect((await desk.note(ref(opened), note)).marks).toHaveLength(2);
  });

  it("that was not stored may be made again", async () => {
    const world = reviewStore();
    const desk = world.client();
    const opened = await desk.open({ path: world.file("a.html", "<p>A</p>") });
    world.nexus.next("batch", { before: () => { throw refusal("internal_error", "No answer"); } });
    await expect(desk.note(ref(opened), note)).rejects.toThrow("No answer");
    expect((await desk.note(ref(opened), note)).marks).toHaveLength(1);
  });
});

describe("a write that the store refused", () => {
  const writes = (world: ReturnType<typeof reviewStore>) => world.nexus.calls.filter(({ method }) => method === "batch").length;
  async function opened() {
    const world = reviewStore();
    const desk = world.client();
    const file = await desk.open({ path: world.file("a.html", "<p>A</p>") });
    return { world, desk, file, before: writes(world) };
  }

  it("because another file took the next number is made again from a fresh read", async () => {
    const { world, desk, file } = await opened();
    const other = world.client("phone");
    const next = await other.open({ path: world.file("b.html", "<p>B</p>") });
    const start = writes(world);
    await desk.note(ref(file), note);
    // The other one pins right between the read and the write.
    world.nexus.next("batch", { before: async () => { await other.note(ref(next), note); } });
    expect((await desk.note(ref(file), { ...note, body: "Second" })).marks).toHaveLength(2);
    expect(world.nexus.rows("comment_threads").map((row) => row.ref_number).sort()).toEqual([1, 2, 3]);
    // One write for each of three notes, and the one that was refused.
    expect(writes(world) - start).toBe(4);
  });

  it.each(["forbidden", "constraint_violation", "conflict"])("for good (%s) is not made again, and nothing is asked or left behind", async (kind) => {
    const { world, desk, file, before } = await opened();
    world.nexus.next("batch", { before: () => { throw refusal(kind, "Refused"); } });
    await expect(desk.note(ref(file), note)).rejects.toMatchObject({ kind });
    expect(writes(world) - before).toBe(1);
    expect(world.nexus.calls.filter(({ method }) => method === "receipt")).toEqual([]);
    expect(world.nexus.rows("comment_threads")).toEqual([]);
    expect((await desk.note(ref(file), note)).marks).toHaveLength(1);
  });
});
