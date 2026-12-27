// Every message has an address, given out in order and never changed.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { sendableNotes } from "./__tests__/sendableNotes";

const returned = (text: string) => {
  const bytes = new TextEncoder().encode(text);
  return { bytes, byteSize: bytes.byteLength, sha256: createHash("sha256").update(text).digest("hex"), mimeType: "text/html" };
};
const CHANGED = "The file changed after this was sent, so the returned version was not taken.";

describe("the address of a message", () => {
  it("starts at 001 in every discussion, also when two are begun at the same moment", async () => {
    const { desk, phone, pin, me, addresses } = await sendableNotes();
    await pin("First");
    await Promise.all([pin("Second"), phone.note(me, { version: 1, page: 1, rect: [0, 0, 1, 1], body: "Third" })]);
    expect(addresses().map(([address]) => address)).toEqual(["TH-1:001", "TH-2:001", "TH-3:001"]);
    expect((await desk.read(me)).marks).toHaveLength(3);
  });

  it("goes on in the discussion for a repeated question and for an answer", async () => {
    const { desk, me, pin, send, answer, addresses } = await sendableNotes();
    const thread = await pin("Rewrite this");
    await send(thread, 1);
    await desk.keep(me, thread, 1);
    await send(thread, 1);
    await answer(thread, { file: returned("<p>New</p>") });
    expect(addresses()).toEqual([["TH-1:001", "Rewrite this"], ["TH-1:002", "Rewrite this"], ["TH-1:003", "Done as asked."]]);
  });

  it("stands below the message that an answer names", async () => {
    const { desk, me, pin, send, answer, addresses, agent } = await sendableNotes();
    const thread = await pin("Rewrite this");
    await send(thread, 1);
    const asked = await desk.pendingFor(me, thread, agent);
    expect(asked).toMatchObject({ address: "TH-1:001", forEntry: 1 });
    await answer(thread, { file: returned("<p>New</p>"), parentAddress: asked.address });
    expect(addresses()).toEqual([["TH-1:001", "Rewrite this"], ["TH-1:001:001", "Done as asked."]]);
  });

  it("counts the first of two messages that are written together", async () => {
    const world = await sendableNotes();
    const thread = await world.pin("Rewrite this");
    await world.send(thread, 1);
    await world.changeFile("<p>Independent</p>");
    expect(await world.answer(thread, { file: returned("<p>New</p>") })).toMatchObject({ notTaken: CHANGED });
    expect(world.addresses()).toEqual([["TH-1:001", "Rewrite this"], ["TH-1:002", "Done as asked."], ["TH-1:003", CHANGED]]);
  });

  it("does not count an answer below a message for the sentence that follows in the discussion", async () => {
    const world = await sendableNotes();
    const thread = await world.pin("Rewrite this");
    await world.send(thread, 1);
    await world.changeFile("<p>Independent</p>");
    await world.answer(thread, { file: returned("<p>New</p>"), parentAddress: "TH-1:001" });
    expect(world.addresses()).toEqual([["TH-1:001", "Rewrite this"], ["TH-1:001:001", "Done as asked."], ["TH-1:002", CHANGED]]);
  });

  it("orders what a person reads, while the newest message and the copy beside the file go by number", async () => {
    const { desk, me, folder, pin, send, write } = await sendableNotes();
    const thread = await pin("Rewrite this");
    await send(thread, 1);
    await desk.keep(me, thread, 1);
    await send(thread, 1);
    await write(thread, "TH-1:001:001", "To the first");
    const [mark] = (await desk.read(me)).marks;
    expect(mark.entries.map(({ number }) => number)).toEqual([1, 3, 2]);
    expect(mark).toMatchObject({ sent: true, working: false });
    await desk.exportCopy(me);
    const copy = JSON.parse(readFileSync(path.join(folder, "brief.html.review.json"), "utf8"));
    expect(copy.marks[0].entries.map(({ number }: { number: number }) => number)).toEqual([1, 2, 3]);
  });

  it("is another one for each of two writers at once", async () => {
    const { desk, me, pin, send, answer, addresses, nexus, write } = await sendableNotes();
    const thread = await pin("Rewrite this");
    await send(thread, 1);
    // Somebody writes between the look at the last address and the write.
    nexus.next("batch", { before: async () => { await write(thread, "TH-1:002", "In between"); } });
    await answer(thread, { file: returned("<p>New</p>") });
    expect(addresses()).toEqual([["TH-1:001", "Rewrite this"], ["TH-1:002", "In between"], ["TH-1:003", "Done as asked."]]);
    expect((await desk.read(me)).versions).toHaveLength(2);
  });

  it("must be one of a message that the agent was asked with", async () => {
    const { desk, me, pin, send, answer, kept } = await sendableNotes();
    const thread = await pin("Rewrite this");
    await pin("Another");
    await send(thread, 1);
    await desk.keep(me, thread, 1);
    await send(thread, 1);
    const before = kept();
    const file = returned("<p>New</p>");
    await expect(answer(thread, { file, parentAddress: "TH-1:009" })).rejects.toThrow("The message being answered does not exist");
    await expect(answer(thread, { file, parentAddress: "TH-2:001" })).rejects.toThrow("The message being answered does not exist");
    await expect(answer(thread, { file, parentAddress: "TH-1:001" })).rejects.toThrow("no matching pending send");
    await expect(answer(thread, { file, parentAddress: "TH-1:002", forEntry: 1 })).rejects.toThrow("The answer names two different messages");
    for (const wrong of ["TH-1", "T-1/TH-1:002", "TH-1:2", "th-1:002", ""]) {
      await expect(answer(thread, { file, parentAddress: wrong })).rejects.toThrow("Invalid thread entry address");
    }
    expect(kept()).toBe(before);
    await answer(thread, { file, parentAddress: "TH-1:002" });
  });

  it("is not taken from the same words that the agent said under another message", async () => {
    const { desk, me, pin, send, answer, write, addresses } = await sendableNotes();
    const thread = await pin("Rewrite this");
    await send(thread, 1);
    await desk.keep(me, thread, 1);
    await send(thread, 1);
    // A late answer to the first request, after the second one went out.
    await write(thread, "TH-1:001:001", "Done as asked.");
    const file = returned("<p>New</p>");
    const { entryId } = await answer(thread, { file, parentAddress: "TH-1:002" });
    expect(entryId).not.toBe("TH-1:001:001");
    expect(addresses()).toEqual([["TH-1:001", "Rewrite this"], ["TH-1:002", "Rewrite this"],
      ["TH-1:001:001", "Done as asked."], ["TH-1:002:001", "Done as asked."]]);
  });

  it("stays the one comment when the same words come again under the same message with the file", async () => {
    const { pin, send, answer, write, addresses } = await sendableNotes();
    const thread = await pin("Rewrite this");
    await send(thread, 1);
    await write(thread, "TH-1:001:001", "Done as asked.");
    expect((await answer(thread, { file: returned("<p>New</p>"), parentAddress: "TH-1:001" })).entryId).toBe("TH-1:001:001");
    expect(addresses()).toHaveLength(2);
  });

  it("belongs to what a message is bound to when it comes again", async () => {
    const { pin, send, answer, kept } = await sendableNotes();
    const thread = await pin("Rewrite this");
    await send(thread, 1);
    const same = { file: returned("<p>New</p>"), message: { providerId: "nexus", messageId: "one" }, parentAddress: "TH-1:001" };
    await answer(thread, same);
    const before = kept();
    expect(await answer(thread, same)).toMatchObject({ replayed: true, version: 2 });
    await expect(answer(thread, { ...same, parentAddress: null })).rejects.toThrow();
    expect(kept()).toBe(before);
  });

  it("runs out in words, and nothing is written then", async () => {
    const { desk, me, pin, send, answer, kept, write } = await sendableNotes();
    const thread = await pin("Rewrite this");
    await send(thread, 1);
    await write(thread, "TH-1:ffe", "Far down");
    const full = "This discussion is full, start a new one.";
    // One place is left.
    await answer(thread, { file: returned("<p>New</p>") });
    await desk.keep(me, thread, 2);
    const before = kept();
    await expect(desk.sendEntry(me, thread, { version: 2 })).rejects.toThrow(new Error(full));
    expect(kept()).toBe(before);
  });
});
