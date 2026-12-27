// The words of an agent whose file is not taken, and suggestions on the
// ordinary discussions of a PDF.
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { discussionFile } from "@/files/identity";
import { refusal } from "@/stores/threads/__tests__/guardedStore";
import { reviewStore } from "./__tests__/reviewStore";
import type { ReviewRef } from "./commands";

const agent = (senderId: string) => ({ senderId, source: "local", providerId: "nexus", integrationId: "nexus", kind: "nexus-agent" });
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const returned = (text: string, mimeType = "text/html") => {
  const bytes = new TextEncoder().encode(text);
  return { bytes, byteSize: bytes.byteLength, sha256: sha(text), mimeType };
};
const change = { kind: "text_replace" as const, page: 1, beforeText: "Old", afterText: "New" };
const CHANGED = "The file changed after this was sent, so the returned version was not taken.";
afterEach(() => { vi.useRealTimers(); });

async function setup(name: string, text: string) {
  const world = reviewStore();
  const file = world.file(name, text);
  const desk = world.client();
  const opened = await desk.open({ path: file });
  const me: ReviewRef = { fileId: opened.file_id, projectId: opened.project_id };
  const answer = (thread: string, who: string, input: object = {}) => desk.agentReturn(me, thread, agent(who),
    { body: "Done as asked.", message: null, baseVersion: 1, ...input });
  const kept = () => JSON.stringify(["comment_entries", "review_versions", "review_marks", "review_suggestions"].map(world.nexus.rows));
  return { ...world, file, desk, me, answer, kept, look: () => desk.open({ path: file }) };
}

describe("a file that is not taken", () => {
  async function pinned() {
    const world = await setup("brief.html", "<p>Old</p>");
    const { desk, me } = world;
    const thread = (await desk.note(me, { version: 1, page: 1, rect: [0, 0, 1, 1], body: "Rewrite this" })).created_thread_id!;
    const send = async (version: number, names = ["Editor"]) => {
      const entry = await desk.sendEntry(me, thread, { version });
      for (const recipient of await desk.address(me, thread, entry.id, names)) await desk.receipt(me, thread, recipient, "accepted_by_bus");
      return entry;
    };
    await send(1);
    return { ...world, thread, send };
  }

  it("because the file changed keeps the agent's words, says why, and can be asked again with today's version", async () => {
    const { file, desk, me, answer, look, nexus, thread, send } = await pinned();
    writeFileSync(file, "<p>Written independently</p>");
    const refused = await answer(thread, "Editor", { file: returned("<p>New</p>") });
    expect(refused).toMatchObject({ version: null, replayed: false, notTaken: CHANGED });
    const [mark] = (await look()).marks;
    expect(mark.entries.map(({ kind, body, author }) => [kind, body, author.label])).toEqual([
      ["note", "Rewrite this", "User"], ["reply", "Done as asked.", "Editor"], ["system", CHANGED, "Lens"]]);
    expect(mark).toMatchObject({ resend: true, addressed_version: null, working: false });
    expect(nexus.rows("review_versions")).toHaveLength(2);
    expect(readFileSync(file, "utf8")).toBe("<p>Written independently</p>");
    // Send again: the same note with the version of today, which the agent can then answer.
    await desk.keep(me, thread, 2);
    expect((await look()).marks[0].resend).toBe(false);
    expect(await send(2)).toMatchObject({ number: 4, body: "Rewrite this" });
    expect(await answer(thread, "Editor", { baseVersion: 2, file: returned("<p>New</p>") })).toMatchObject({ version: 3, notTaken: null });
    expect((await look()).marks[0]).toMatchObject({ addressed_version: 3, resend: false });
  });

  it.each([
    ["damaged", { file: { ...returned("<p>New</p>"), sha256: sha("other") } }, "The returned file did not arrive as it was sent, so it was not taken."],
    ["cut off", { file: { ...returned("<p>New</p>"), byteSize: 3 } }, "The returned file did not arrive as it was sent, so it was not taken."],
    ["the same", { file: returned("<p>Old</p>") }, "The returned file contains no change, so it was not taken."],
    ["of another kind", { file: returned("%PDF", "application/pdf") }, "The returned file is not of the same kind, so it was not taken."],
    ["made for another version", { baseVersion: 2, file: returned("<p>New</p>") }, "The returned file was made for version 2, but version 1 was sent, so it was not taken."],
  ])("because it is %s keeps the words once, and the right one may still come", async (_why, input, sentence) => {
    const { answer, look, nexus, thread, versionsFolder } = await pinned();
    const files = readdirSync(versionsFolder);
    expect(await answer(thread, "Editor", input)).toMatchObject({ version: null, notTaken: sentence });
    expect(readdirSync(versionsFolder)).toEqual(files);
    const [mark] = (await look()).marks;
    expect(mark.entries.map(({ body }) => body)).toEqual(["Rewrite this", "Done as asked.", sentence]);
    // Nothing for the person to send again: the agent's turn is still open.
    expect(mark.resend).toBe(false);
    expect(await answer(thread, "Editor", { file: returned("<p>New</p>") })).toMatchObject({ version: 2, notTaken: null });
    // The same words again are not written a second time.
    expect((await look()).marks[0].entries.filter(({ body }) => body === "Done as asked.")).toHaveLength(1);
    expect(nexus.rows("review_versions")).toHaveLength(2);
  });

  it("says the same when its message comes a second time", async () => {
    const { file, answer, look, thread } = await pinned();
    writeFileSync(file, "<p>Written independently</p>");
    const input = { file: returned("<p>New</p>"), message: { providerId: "nexus", messageId: "one" } };
    const first = await answer(thread, "Editor", input);
    expect(await answer(thread, "Editor", input)).toMatchObject({ entryId: first.entryId, replayed: true, notTaken: CHANGED });
    expect((await look()).marks[0].entries).toHaveLength(3);
  });

  it("keeps no words of somebody without an open request", async () => {
    const { answer, kept, desk, me, thread, file } = await pinned();
    writeFileSync(file, "<p>Written independently</p>");
    await desk.open(me);
    const before = kept();
    await expect(answer(thread, "Auditor", { file: returned("<p>New</p>") })).rejects.toThrow("different recipient");
    await desk.threads(me).closeThread(thread);
    const closed = kept();
    await expect(answer(thread, "Editor", { file: returned("<p>New</p>") })).rejects.toThrow("closed");
    expect([kept(), before.length > 0]).toEqual([closed, true]);
  });
});

describe("suggestions on an ordinary discussion of a PDF", () => {
  const v = (text: string) => `%PDF-1.4\n%${text}\n`;
  async function discussed(name = "brief.pdf") {
    vi.useFakeTimers({ toFake: ["Date"] });
    const world = await setup(name, v("v1"));
    const { file, desk, me } = world;
    const later = () => vi.setSystemTime(Date.now() + 1000);
    later();
    const talk = desk.talk(me);
    const thread = (await talk.openThread({ kind: "file", v: 1, path: file, startLine: 1, endLine: 1, block: "paragraph", anchor: "x" } as never)).id;
    const send = async (names = ["Editor"], state: "accepted_by_bus" | "failed" = "accepted_by_bus", body = "Check the clause") => {
      later();
      const entry = await talk.append(thread, { kind: "note", body });
      for (const recipient of await desk.address(me, thread, entry.id, names, talk)) await desk.receipt(me, thread, recipient, state, talk);
      later();
      return entry;
    };
    const suggest = (who: string, input: object = {}) => world.answer(thread, who, { suggestions: [change], ...input });
    return { ...world, talk, thread, send, suggest, later };
  }

  it("come from the agent it was sent to, and stand on the version it was sent with", async () => {
    const { file, desk, me, thread, send, suggest, look, talk, later, kept } = await discussed();
    let before = kept();
    await expect(suggest("Editor")).rejects.toThrow("no pending send");
    expect(kept()).toBe(before);
    await send();
    before = kept();
    await expect(suggest("Auditor")).rejects.toThrow("different recipient");
    expect(kept()).toBe(before);
    // Saved right after: the version that was sent is not rewritten by joining this save to it.
    writeFileSync(file, v("v2"));
    expect((await desk.recordSave(me)).versions).toHaveLength(2);
    later();
    expect(await desk.pendingFor(me, thread, agent("Editor"))).toMatchObject({ baseVersion: 1, sha256: sha(v("v1")), latestVersion: 2, wants: "suggestions" });
    await expect(suggest("Editor", { baseVersion: 2 })).rejects.toThrow("sent with version 1, not 2");
    await suggest("Editor");
    const review = await look();
    expect(review.suggestions).toMatchObject([{ base_hash: sha(v("v1")), author: "Editor", thread_id: thread, status: "pending" }]);
    expect(review.marks).toEqual([]);
    expect((await talk.listEntries(thread)).entries.map(({ body, author }) => [body, author.label])).toEqual([["Check the clause", "User"], ["Done as asked.", "Editor"]]);
  });

  it("keep the version they were sent with when a quick save follows on one of the same author", async () => {
    const { file, desk, me, send, suggest, look, later } = await discussed();
    writeFileSync(file, v("v2"));
    await desk.recordSave(me);
    later();
    await send();
    writeFileSync(file, v("v3"));
    expect((await desk.recordSave(me)).versions.map(({ source_hash }) => source_hash)).toEqual(["v1", "v2", "v3"].map((text) => sha(v(text))));
    await suggest("Editor", { baseVersion: 2 });
    expect((await look()).suggestions[0].base_hash).toBe(sha(v("v2")));
    // Without a send in between the next quick save joins as always.
    writeFileSync(file, v("v4"));
    expect((await desk.recordSave(me)).versions).toHaveLength(3);
  });

  // The receipt has the time of the save, or a later one, or the clock was set by a day.
  it.each([1000, 1500, 86_400_000, -86_400_000])("stand on the version that was sent when the clock goes back %i ms", async (skew) => {
    const { file, desk, me, thread, send, suggest, look } = await discussed();
    await send();
    vi.setSystemTime(Date.now() - skew);
    writeFileSync(file, v("v2"));
    expect((await desk.recordSave(me)).versions).toHaveLength(2);
    expect(await desk.pendingFor(me, thread, agent("Editor"))).toMatchObject({ baseVersion: 1, sha256: sha(v("v1")) });
    await suggest("Editor");
    expect((await look()).suggestions[0].base_hash).toBe(sha(v("v1")));
  });

  it("have one version for everybody a comment went to, however late a receipt or another send comes", async () => {
    const { file, desk, me, thread, suggest, talk, later, nexus } = await discussed();
    const entry = await talk.append(thread, { kind: "note", body: "Check the clause" });
    const [editor, auditor] = await desk.address(me, thread, entry.id, ["Editor", "Auditor"], talk);
    await desk.receipt(me, thread, editor, "accepted_by_bus", talk);
    later();
    writeFileSync(file, v("v2"));
    await desk.recordSave(me);
    later();
    await desk.receipt(me, thread, auditor, "accepted_by_bus", talk);
    const [reader] = await desk.address(me, thread, entry.id, ["Reader"], talk);
    await desk.receipt(me, thread, reader, "accepted_by_bus", talk);
    for (const name of ["Editor", "Auditor", "Reader"]) {
      expect(await desk.pendingFor(me, thread, agent(name))).toMatchObject({ baseVersion: 1, sha256: sha(v("v1")) });
    }
    expect(nexus.rows("review_sends")).toMatchObject([{ entry_number: 1, version_number: 1, content_sha256: sha(v("v1")) }]);
    await suggest("Auditor");
  });

  it("have their version stored with the send or neither, and it is the one that was there at the write", async () => {
    const { file, desk, me, thread, talk, nexus } = await discussed();
    const entry = await talk.append(thread, { kind: "note", body: "Check the clause" });
    const rows = () => [nexus.rows("review_sends").length, nexus.rows("comment_entry_recipients").length];
    nexus.next("batch", { before: () => { throw refusal("forbidden", "Not allowed"); } });
    await expect(desk.address(me, thread, entry.id, ["Editor"], talk)).rejects.toMatchObject({ kind: "forbidden" });
    expect(rows()).toEqual([0, 0]);
    // Saved between the look at the version and the write: the write starts again with the version of then.
    nexus.next("batch", { before: async () => {
      writeFileSync(file, v("v2"));
      await desk.recordSave(me);
    } });
    await desk.address(me, thread, entry.id, ["Editor"], talk);
    expect(rows()).toEqual([1, 1]);
    expect(nexus.rows("review_sends")).toMatchObject([{ version_number: 2, content_sha256: sha(v("v2")) }]);
  });

  it("cannot name a version for a comment that is not there", async () => {
    const { desk, me, thread, talk, nexus } = await discussed();
    await talk.append(thread, { kind: "note", body: "Check the clause" });
    const subject = "file:" + me.fileId;
    const name = async (entry_number: number) => {
      const { revision } = await desk.store.read({ subject, table: "review_files", limit: 1 });
      return desk.store.batch({ subject, mutationId: crypto.randomUUID(), expectedRevision: revision, operations: [{ table: "review_sends", op: "insert",
        row: { thread_id: thread, entry_number, file_id: me.fileId, version_number: 1, content_sha256: sha(v("v1")) } }] });
    };
    await expect(name(2)).rejects.toMatchObject({ kind: "constraint_violation" });
    expect(nexus.rows("review_sends")).toEqual([]);
    await name(1);
    expect(nexus.rows("review_sends")).toHaveLength(1);
  });

  it.each(["no review was open yet", "the file had changed since the review saw it", "the file was gone"])("are refused until it is sent again when %s", async (why) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const world = reviewStore();
    const file = world.file("brief.pdf", v("v1"));
    const desk = world.client();
    const open = async () => {
      const { file_id: fileId, project_id: projectId } = await desk.open({ path: file });
      return { fileId, projectId };
    };
    let me: ReviewRef;
    if (why === "no review was open yet") {
      // A discussion gives the file its ID; the review itself was never opened.
      const { ref, operations } = await discussionFile(desk.store, { path: file, projectId: "p" });
      const { revision } = await desk.store.read({ subject: "file:" + ref.fileId, table: "file_identities", limit: 1 });
      await desk.store.batch({ subject: "file:" + ref.fileId, mutationId: crypto.randomUUID(), expectedRevision: revision, operations });
      me = { fileId: ref.fileId, projectId: ref.projectId };
    } else me = await open();
    const talk = desk.talk(me);
    const thread = (await talk.openThread({ kind: "file", v: 1, path: file, startLine: 1, endLine: 1, block: "paragraph", anchor: "x" } as never)).id;
    if (why.includes("changed")) writeFileSync(file, v("v2"));
    if (why.includes("gone")) renameSync(file, file + ".away");
    const send = async () => {
      const entry = await talk.append(thread, { kind: "note", body: "Check the clause" });
      for (const recipient of await desk.address(me, thread, entry.id, ["Editor"], talk)) await desk.receipt(me, thread, recipient, "accepted_by_bus", talk);
    };
    await send();
    expect(world.nexus.rows("review_sends")).toEqual([]);
    if (why.includes("gone")) renameSync(file + ".away", file);
    const latest = (await desk.open({ path: file })).versions.length;
    const said = "No version of the file was known when this was sent, so suggestions cannot be taken for it. Ask for it to be sent again.";
    await expect(desk.pendingFor(me, thread, agent("Editor"))).rejects.toThrow(said);
    const answer = (input: object) => desk.agentReturn(me, thread, agent("Editor"), { body: "Done as asked.", message: null, baseVersion: latest, ...input });
    await expect(answer({ suggestions: [change] })).rejects.toThrow(said);
    // Naming it afterwards is refused by the table itself, and one more recipient names none either.
    const [late] = await desk.address(me, thread, String(world.nexus.rows("comment_entries").at(-1)!.id), ["Auditor"], talk);
    await desk.receipt(me, thread, late, "accepted_by_bus", talk);
    expect(world.nexus.rows("review_sends")).toEqual([]);
    const subject = "file:" + me.fileId;
    const { revision } = await desk.store.read({ subject, table: "review_files", limit: 1 });
    await expect(desk.store.batch({ subject, mutationId: crypto.randomUUID(), expectedRevision: revision, operations: [{ table: "review_sends", op: "insert",
      row: { thread_id: thread, entry_number: 1, file_id: me.fileId, version_number: 1, content_sha256: sha(v("v1")) } }] }))
      .rejects.toMatchObject({ kind: "constraint_violation" });
    // Its words stay when it answers with a file, and the next send can be answered.
    expect(await answer({ file: returned(v("new"), "application/pdf") })).toMatchObject({ version: null, notTaken: expect.any(String) });
    await send();
    expect(await desk.pendingFor(me, thread, agent("Editor"))).toMatchObject({ baseVersion: latest });
    expect(await answer({ suggestions: [change], forEntry: world.nexus.rows("review_sends")[0].entry_number })).toMatchObject({ notTaken: null });
  });

  it("need a send that arrived, and the newest one", async () => {
    const { send, suggest, talk, thread, kept } = await discussed();
    await send(["Editor"], "failed");
    const before = kept();
    await expect(suggest("Editor")).rejects.toThrow("no pending send");
    expect(kept()).toBe(before);
    await send(["Auditor"]);
    await send(["Editor"], "accepted_by_bus", "And the title");
    await expect(suggest("Auditor")).rejects.toThrow("A newer review instruction is pending");
    await expect(suggest("Auditor", { forEntry: 3 })).rejects.toThrow("A newer review instruction is pending");
    await suggest("Editor");
    await talk.closeThread(thread);
    await expect(suggest("Editor")).rejects.toThrow("closed");
  });

  it("are not for other files, and a changed file is not taken there", async () => {
    const { send, answer, thread, talk, look } = await discussed();
    await send();
    const sentence = "A changed file can only answer a note on the page, so it was not taken.";
    expect(await answer(thread, "Editor", { file: returned(v("new"), "application/pdf") })).toMatchObject({ notTaken: sentence, version: null });
    expect((await talk.listEntries(thread)).entries.map(({ body }) => body)).toEqual(["Check the clause", "Done as asked.", sentence]);
    expect((await look()).versions).toHaveLength(1);
    const page = await discussed("brief.html");
    await page.send();
    await expect(page.suggest("Editor")).rejects.toThrow("Only a PDF takes suggestions in its discussions");
    // Its words stay there too when it answers with a file.
    expect(await page.answer(page.thread, "Editor", { file: returned("<p>New</p>") })).toMatchObject({ notTaken: sentence, version: null });
  });
});
