// What an agent brings back for a note.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { fileIdentities } from "@/files/identity";
import { refusal } from "@/stores/threads/__tests__/guardedStore";
import { reviewStore } from "./__tests__/reviewStore";
import type { OpenReview, ReviewRef } from "./commands";
import type { ReviewHost } from "./host";
import { readReturnedFile, versionFiles } from "./localFiles";

const agent = (senderId: string, source = "local") => ({ senderId, source, providerId: "nexus", integrationId: "nexus", kind: "nexus-agent" });
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const returned = (text: string, mimeType = "text/html") => {
  const bytes = new TextEncoder().encode(text);
  return { bytes, byteSize: bytes.byteLength, sha256: sha(text), mimeType };
};
const at = { version: 1, page: 1, rect: [0.1, 0.1, 0.25, 0.1], body: "Rewrite this" };
const change = { kind: "text_replace" as const, page: 1, rect: { x: 0.1, y: 0.2, width: 0.7, height: 0.06 }, beforeText: "Old text",
  afterText: "New text", summary: "Clarify opening sentence" };
const PDF = "application/pdf";

async function setup(name = "brief.html", text = "<p>Old</p>", other: Partial<ReviewHost> = {}) {
  const world = reviewStore();
  const file = world.file(name, text);
  const desk = world.client("desktop", other);
  const opened = await desk.open({ path: file });
  const me: ReviewRef = { fileId: opened.file_id, projectId: opened.project_id };
  const pin = async (input: object = {}) => (await desk.note(me, { ...at, ...input })).created_thread_id!;
  const send = async (thread: string, names: string[], states: ("accepted_by_bus" | "failed" | "unknown")[] = [], version = 1) => {
    const entry = await desk.sendEntry(me, thread, { version });
    const recipients = await desk.address(me, thread, entry.id, names);
    for (const [index, recipient] of recipients.entries()) await desk.receipt(me, thread, recipient, states[index] ?? "accepted_by_bus");
    return { entry, recipients };
  };
  let messages = 0;
  const answer = (thread: string, who: string, input: object = {}) => desk.agentReturn(me, thread, agent(who), {
    body: "Updated the paragraph.", message: { providerId: "nexus", messageId: "answer-" + ++messages }, baseVersion: 1, file: returned("<p>New</p>"), ...input });
  const look = () => desk.open({ path: file });
  /** Everything stays as it was: words, versions, pins, suggestions, bytes and the person's file. */
  async function refused(run: () => Promise<unknown>, why: string) {
    const all = () => JSON.stringify([...["comment_entries", "review_versions", "review_marks", "review_suggestions", "review_returns"]
      .map(world.nexus.rows), readdirSync(world.versionsFolder), readFileSync(file, "utf8")]);
    const before = all();
    await expect(run()).rejects.toThrow(why);
    expect(all()).toBe(before);
  }
  /** The words stay and both sides read why; versions, pins, suggestions, bytes and the person's file stay as they were. */
  async function notTaken(run: () => Promise<{ notTaken: string | null }>, why: string) {
    const all = () => JSON.stringify([...["review_versions", "review_suggestions", "review_returns"].map(world.nexus.rows),
      world.nexus.rows("review_marks").map((row) => [row.addressed_version, row.addressed_entry, row.repeat_through_entry]),
      readdirSync(world.versionsFolder), readFileSync(file, "utf8")]);
    const before = all();
    expect((await run()).notTaken).toContain(why);
    expect(all()).toBe(before);
    expect(world.nexus.rows("comment_entries").at(-1)).toMatchObject({ kind: "system", author_id: "lens", body: expect.stringContaining(why) });
  }
  return { ...world, notTaken, add: world.file, file, desk, opened, me, pin, send, answer, look, refused, text };
}
const mark = (review: OpenReview) => review.marks[0];

describe("a returned file", () => {
  it("becomes a version and the answer on the same note, and leaves the person's file alone", async () => {
    const { file, pin, send, answer, look, desk, me, nexus, refused } = await setup();
    const thread = await pin();
    await send(thread, ["Editor"]);
    expect(await desk.pendingFor(me, thread, agent("Editor"))).toMatchObject({ forEntry: 1, baseVersion: 1, sha256: sha("<p>Old</p>"), latestVersion: 1, wants: "file" });
    expect(await answer(thread, "Editor")).toEqual({ entryId: expect.any(String), version: 2, replayed: false, notTaken: null, copyError: null });
    const after = await look();
    expect(after.versions[1]).toMatchObject({ number: 2, author: "Editor", kind: "return", source_hash: sha("<p>New</p>"), summary: "Returned by Editor" });
    expect(mark(after)).toMatchObject({ addressed_version: 2, working: false, agent: "Editor" });
    expect(mark(after).entries[1]).toMatchObject({ kind: "reply", body: "Updated the paragraph.", author: { type: "agent", id: "Editor" }, source: "relay" });
    expect(readFileSync(file, "utf8")).toBe("<p>Old</p>");
    expect(JSON.parse(readFileSync(file + ".review.json", "utf8")).marks[0]).toMatchObject({ addressed_version: 2, entries: [{}, { body: "Updated the paragraph." }] });
    expect(nexus.rows("review_returns")).toMatchObject([{ version_number: 2, base_version: 1, agent_source: "local", agent_id: "Editor" }]);
    // Answered is answered: one more file needs one more Send, also after reopening.
    await refused(() => answer(thread, "Editor", { file: returned("<p>Third</p>"), baseVersion: 2 }), "no pending send");
    await desk.threads(me).closeThread(thread);
    await refused(() => answer(thread, "Editor", { file: returned("<p>Third</p>"), baseVersion: 2 }), "This note is closed");
    await desk.threads(me).reopenThread(thread);
    await refused(() => answer(thread, "Editor", { file: returned("<p>Third</p>"), baseVersion: 2 }), "no pending send");
  });

  it("needs a send that arrived", async () => {
    const { pin, send, answer, refused } = await setup();
    const thread = await pin();
    await refused(() => answer(thread, "Editor"), "no pending send");
    await send(thread, ["Editor"], ["failed"]);
    await refused(() => answer(thread, "Editor"), "no pending send");
    await send(thread, ["Editor"], ["unknown"]);
    await refused(() => answer(thread, "Editor"), "no pending send");
    await send(thread, ["Editor"]);
    expect((await answer(thread, "Editor")).version).toBe(2);
  });

  it("is taken from the agent it was sent to only, however another one calls itself", async () => {
    const { desk, me, pin, send, answer, refused } = await setup();
    const thread = await pin();
    await send(thread, ["Editor"]);
    await refused(() => answer(thread, "Auditor"), "addressed to a different recipient");
    await refused(() => answer(thread, "editor"), "addressed to a different recipient");
    const input = { body: "Mine", message: null, baseVersion: 1, file: returned("<p>New</p>") };
    // The same name on another computer, and through another provider.
    await refused(() => desk.agentReturn(me, thread, agent("Editor", "elsewhere"), input), "addressed to a different recipient");
    await refused(() => desk.agentReturn(me, thread, { ...agent("Editor"), providerId: "other" }, input), "addressed to a different recipient");
    await refused(() => desk.agentReturn(me, "other", agent("Editor"), input), "Unknown review mark on this file");
    await expect(desk.pendingFor(me, thread, agent("Auditor"))).rejects.toThrow("different recipient");
  });

  it("waits until everybody of the newest request has it", async () => {
    const { desk, me, pin, send, answer, refused } = await setup();
    const thread = await pin();
    const { recipients } = await send(thread, ["Auditor", "Builder"], ["accepted_by_bus", "failed"]);
    await refused(() => answer(thread, "Auditor"), "not sent to everybody yet");
    const [, again] = await desk.address(me, thread, (await desk.sendEntry(me, thread, { version: 1 })).id, ["Auditor", "Builder"]);
    expect(again.snapshot_id).toBe(recipients[1].snapshot_id);
    await desk.receipt(me, thread, again, "accepted_by_bus");
    expect((await answer(thread, "Auditor")).version).toBe(2);
  });

  it("does not answer a newer request that was not sent yet", async () => {
    const { desk, me, pin, send, answer, refused, look } = await setup();
    const thread = await pin();
    await send(thread, ["Editor"]);
    await desk.threads(me).append(thread, { kind: "note", body: "Also tighten the footer" });
    await refused(() => answer(thread, "Editor"), "newer instruction that was not sent");
    expect(mark(await look()).addressed_version).toBeNull();
    await send(thread, ["Editor"]);
    expect((await answer(thread, "Editor", { forEntry: 2 })).version).toBe(2);
  });

  it("does not let the agent of an earlier request answer the newest one", async () => {
    const { desk, me, pin, send, answer, refused, look } = await setup();
    const thread = await pin();
    await send(thread, ["Auditor", "Builder"], ["accepted_by_bus", "failed"]);
    await desk.threads(me).append(thread, { kind: "note", body: "Rewrite the conclusion instead" });
    await send(thread, ["Editor"]);
    await refused(() => answer(thread, "Auditor"), "A newer review instruction is pending");
    await refused(() => answer(thread, "Auditor", { forEntry: 2 }), "A newer review instruction is pending");
    await refused(() => answer(thread, "Auditor", { forEntry: 1 }), "A newer review instruction is pending");
    expect(mark(await look()).working).toBe(true);
    expect(await answer(thread, "Editor")).toMatchObject({ version: 2 });
  });

  it("asks which request is meant when one agent has several open", async () => {
    const { desk, me, pin, send, answer, refused } = await setup();
    const thread = await pin();
    await send(thread, ["Editor"]);
    await desk.threads(me).append(thread, { kind: "note", body: "Second instruction" });
    await send(thread, ["Editor"]);
    await refused(() => answer(thread, "Editor"), "answer with entry 2");
    await refused(() => answer(thread, "Editor", { forEntry: 1 }), "A newer review instruction is pending");
    await refused(() => answer(thread, "Editor", { forEntry: 9 }), "no matching pending send for that entry");
    expect(await desk.pendingFor(me, thread, agent("Editor"))).toMatchObject({ forEntry: 2 });
    expect((await answer(thread, "Editor", { forEntry: 2 })).version).toBe(2);
  });

  it("answers the version that was sent, and nothing the person wrote since", async () => {
    const { file, pin, send, answer, notTaken, look, desk, me } = await setup();
    const thread = await pin();
    await send(thread, ["Editor"]);
    await notTaken(() => answer(thread, "Editor", { baseVersion: 2 }), "made for version 2, but version 1 was sent");
    writeFileSync(file, "<p>Written independently</p>");
    await look();
    await notTaken(() => answer(thread, "Editor"), "The file changed after this was sent");
    // Not even the person's new text itself, brought as the answer.
    await notTaken(() => answer(thread, "Editor", { file: returned("<p>Written independently</p>") }), "The file changed after this was sent");
    // Kept and sent again with the new version it can be answered.
    await desk.keep(me, thread, 2);
    await send(thread, ["Editor"], [], 2);
    expect((await answer(thread, "Editor", { baseVersion: 2 })).version).toBe(3);
  });

  it("must arrive whole, be another text, and be of the same kind", async () => {
    const { pin, send, answer, refused, notTaken } = await setup();
    const thread = await pin();
    await send(thread, ["Editor"]);
    const file = returned("<p>New</p>");
    await notTaken(() => answer(thread, "Editor", { file: { ...file, byteSize: 9 } }), "did not arrive as it was sent");
    await notTaken(() => answer(thread, "Editor", { file: { ...file, sha256: "no" } }), "did not arrive as it was sent");
    await notTaken(() => answer(thread, "Editor", { file: returned("%PDF-1.4", PDF) }), "not of the same kind");
    await notTaken(() => answer(thread, "Editor", { file: returned("<p>Old</p>") }), "contains no change");
    await refused(() => answer(thread, "Editor", { file: undefined }), "one of them");
    await refused(() => answer(thread, "Editor", { suggestions: [change] }), "one of them");
    await refused(() => answer(thread, "Editor", { body: "  " }), "needs text");
  });

  it("can answer several notes as one version", async () => {
    const { pin, send, answer, look, notTaken } = await setup();
    const [one, two, three] = [await pin(), await pin({ body: "And this" }), await pin({ body: "And that" })];
    await send(one, ["Editor"]);
    await send(two, ["Editor"]);
    await send(three, ["Auditor"]);
    expect(await answer(one, "Editor")).toMatchObject({ version: 2 });
    expect(await answer(two, "Editor")).toMatchObject({ version: 2, replayed: false });
    // Another agent cannot take over that version as its own return.
    await notTaken(() => answer(three, "Auditor"), "The file changed after this was sent");
    const after = await look();
    expect(after.versions).toHaveLength(2);
    expect(after.marks.map(({ addressed_version }) => addressed_version)).toEqual([2, 2, null]);
  });

  it("is stored once for one message, whole or not at all", async () => {
    const { pin, send, answer, nexus, refused, desk, me, look, versionsFolder } = await setup();
    const thread = await pin();
    await send(thread, ["Editor"]);
    const message = { providerId: "nexus", messageId: "one" };
    nexus.next("batch", { before: () => { throw refusal("rate_limited", "Too many writes"); } });
    await expect(answer(thread, "Editor", { message })).rejects.toThrow("Too many writes");
    expect(nexus.rows("comment_entries")).toHaveLength(1);
    expect(nexus.rows("review_versions")).toHaveLength(1);
    // Only an unused file is left of it.
    expect(readdirSync(versionsFolder)).toHaveLength(2);
    const first = await answer(thread, "Editor", { message });
    expect(await answer(thread, "Editor", { message })).toEqual({ ...first, replayed: true });
    expect(mark(await look()).entries).toHaveLength(2);
    const other = await desk.note(me, { ...at, body: "Another" });
    await refused(() => answer(other.created_thread_id!, "Editor", { message }), "no pending send");
  });

  describe("whose message comes a second time", () => {
    const message = { providerId: "nexus", messageId: "one" };
    const GENERIC = "This message cannot be taken";
    async function answered() {
      const world = await setup();
      const [first, second] = [await world.pin(), await world.pin({ body: "And this" })];
      await world.send(first, ["Editor", "Auditor"]);
      await world.send(second, ["Editor", "Auditor"]);
      const result = await world.answer(first, "Editor", { message });
      return { ...world, first, second, result };
    }

    it("gives the earlier result and writes nothing, also after the note was closed or the file changed", async () => {
      const { answer, first, result, nexus, file, desk, me } = await answered();
      expect(result.version).toBe(2);
      await desk.threads(me).closeThread(first);
      writeFileSync(file, "<p>Saved since</p>");
      nexus.calls.length = 0;
      expect(await answer(first, "Editor", { message })).toEqual({ ...result, replayed: true });
      expect(nexus.calls.some(({ method }) => method === "batch")).toBe(false);
    });

    it("gives it also when the first answer to it was lost", async () => {
      const { pin, send, answer, nexus } = await setup();
      const thread = await pin();
      await send(thread, ["Editor"]);
      const lost = () => { throw refusal("internal_error", "No answer"); };
      nexus.next("batch", { after: lost });
      nexus.next("receipt", { before: lost });
      await expect(answer(thread, "Editor", { message })).rejects.toThrow("not clear whether this was saved");
      expect(await answer(thread, "Editor", { message })).toMatchObject({ version: 2, replayed: true });
      expect(nexus.rows("review_versions")).toHaveLength(2);
    });

    it.each<[string, (world: Awaited<ReturnType<typeof answered>>) => Promise<unknown>]>([
      ["for another note of the same file", ({ answer, second }) => answer(second, "Editor", { message })],
      ["from another agent", ({ answer, first }) => answer(first, "Auditor", { message })],
      ["from the same name elsewhere", ({ desk, me, first }) => desk.agentReturn(me, first, agent("Editor", "elsewhere"),
        { body: "Updated the paragraph.", message, baseVersion: 1, file: returned("<p>New</p>") })],
      ["through another integration", ({ desk, me, first }) => desk.agentReturn(me, first, { ...agent("Editor"), integrationId: "other" },
        { body: "Updated the paragraph.", message, baseVersion: 1, file: returned("<p>New</p>") })],
      ["with other bytes", ({ answer, first }) => answer(first, "Editor", { message, file: returned("<p>Other</p>") })],
      ["with another size", ({ answer, first }) => answer(first, "Editor", { message, file: { ...returned("<p>New</p>"), byteSize: 4 } })],
      ["with other words", ({ answer, first }) => answer(first, "Editor", { message, body: "Something else" })],
      ["for another version", ({ answer, first }) => answer(first, "Editor", { message, baseVersion: 2 })],
      ["for another request", ({ answer, first }) => answer(first, "Editor", { message, forEntry: 3 })],
      ["with suggestions instead", ({ answer, first }) => answer(first, "Editor", { message, file: undefined, suggestions: [change] })],
    ])("refuses it %s, writes nothing and tells nothing of the first", async (_name, again) => {
      const world = await answered();
      // Not even a file saved since is taken in on this occasion.
      writeFileSync(world.file, "<p>Saved since</p>");
      const before = JSON.stringify(["comment_entries", "review_versions", "review_marks", "review_suggestions", "review_returns"].map(world.nexus.rows));
      const refusedWith = await again(world).then((value) => JSON.stringify(value), String);
      expect(refusedWith).toMatch(new RegExp(`${GENERIC}|no pending send|different recipient`));
      expect(refusedWith).not.toMatch(new RegExp(`${world.result.entryId}|another discussion|already`));
      expect(JSON.stringify(["comment_entries", "review_versions", "review_marks", "review_suggestions", "review_returns"].map(world.nexus.rows))).toBe(before);
    });

    it("refuses it for another file, and for words that Threads stored under it", async () => {
      const { answer, desk, me, second, add, nexus } = await answered();
      const other = await desk.open({ path: add("crew.html", "<p>Old</p>") });
      const you: ReviewRef = { fileId: other.file_id, projectId: other.project_id };
      const thread = (await desk.note(you, at)).created_thread_id!;
      const entry = await desk.sendEntry(you, thread, { version: 1 });
      const [sent] = await desk.address(you, thread, entry.id, ["Editor"]);
      await desk.receipt(you, thread, sent, "accepted_by_bus");
      const input = { body: "Updated the paragraph.", message, baseVersion: 1, file: returned("<p>New</p>") };
      await expect(desk.agentReturn(you, thread, agent("Editor"), input)).rejects.toThrow(GENERIC);
      expect(nexus.rows("review_versions").filter((row) => row.file_id === you.fileId)).toHaveLength(1);
      // A plain reply that came in before under the message's ID.
      const subject = "file:" + me.fileId;
      const { revision } = await desk.store.read({ subject, table: "review_files", limit: 1 });
      await desk.store.batch({ subject, mutationId: crypto.randomUUID(), expectedRevision: revision, operations: [{ table: "comment_entries", op: "insert", row: {
        id: "plain", thread_id: second, address: "TH-2:002", number: 2, kind: "reply", body: "Plain", created_at: 1, author_type: "agent", author_id: "Editor", author_label: "Editor",
        source: "relay", relay_provider_id: "nexus", relay_message_id: "two" } }] });
      await expect(answer(second, "Editor", { message: { ...message, messageId: "two" } })).rejects.toThrow(GENERIC);
    });
  });

  it("takes one of two answers that come together", async () => {
    const { pin, send, answer, look } = await setup();
    const thread = await pin();
    await send(thread, ["Editor", "Auditor"]);
    const results = await Promise.allSettled([answer(thread, "Editor", { file: returned("<p>One</p>") }), answer(thread, "Auditor", { file: returned("<p>Two</p>") })]);
    expect(results.map(({ status }) => status).sort()).toEqual(["fulfilled", "rejected"]);
    const after = await look();
    expect([after.versions.length, mark(after).entries.length]).toEqual([2, 2]);
  });

  it("stays with its file when that is replaced at any moment", async () => {
    for (let moment = 0; ; moment++) {
      const { file, me, pin, send, answer, nexus, client, folder } = await setup();
      const thread = await pin();
      await send(thread, ["Editor"]);
      let reached = false;
      const copy = () => existsSync(file + ".review.json") && readFileSync(file + ".review.json", "utf8");
      let left: string | false = false;
      for (let skip = 0; skip < moment; skip++) nexus.next("read", {});
      nexus.next("read", { after: async () => {
        reached = true;
        // A copy written while the file was still here stays where it is.
        left = copy();
        const other = client("other");
        const to = path.join(folder, "moved.html");
        renameSync(file, to);
        await fileIdentities(other.store).confirmMove({ fileId: me.fileId, from: { path: file, projectId: "p" }, to: { path: to, projectId: "p" } });
        writeFileSync(file, "<p>Another file</p>");
        await other.open({ path: file });
      } });
      await answer(thread, "Editor").catch(() => undefined);
      if (!reached) {
        expect(moment).toBeGreaterThan(8);
        break;
      }
      const strangers = nexus.rows("review_versions").filter((row) => row.file_id !== me.fileId);
      expect(strangers, String(moment)).toHaveLength(1);
      expect(nexus.rows("review_returns").every((row) => row.file_id === me.fileId)).toBe(true);
      expect(copy(), String(moment)).toBe(left);
    }
  }, 60_000);

  it("is not taken from an agent that left the project while it came in", async () => {
    const link = { id: "link", project_id: "p", kind: "nexus-agent", source: "local", target_id: "Editor", provider_id: null, integration_id: null };
    let links: object[] = [link];
    const { desk, me, pin, refused, nexus, client, folder } = await setup();
    const thread = await pin();
    const entry = await desk.sendEntry(me, thread, { version: 1 });
    const linked = { project_id: "p", kind: "nexus-agent", source: "local", target_id: "Editor" };
    const [sent] = (await desk.threads(me, thread).address(entry.id, [{ label: "Editor", agent_id: "Editor", recipient: linked }])).recipients;
    await desk.receipt(me, thread, sent, "accepted_by_bus");
    const source = { dataHome: path.join(folder, "lens"), generation: () => 1, realpath: async (at: string) => at, projects: {
      list: async () => ({ projects: [{ id: "p" }] }),
      get: async (id: string) => ({ project: { id }, runtime_links: links, resources: [{ project_id: id, kind: "folder", path: folder, role: "workspace", metadata: {} }] }),
    } } as never;
    const files = versionFiles(path.join(folder, "lens", "review-files", "versions"));
    const input = { body: "Done", message: null, baseVersion: 1, file: returned("<p>New</p>") };
    const leaving = client("desktop", { source, versions: { ...files, async publish(bytes) {
      links = [];
      return files.publish(bytes);
    } } });
    await expect(leaving.agentReturn(me, thread, agent("Editor"), input)).rejects.toThrow("different recipient");
    expect(nexus.rows("review_versions")).toHaveLength(1);
    await refused(() => client("desktop", { source }).agentReturn(me, thread, agent("Editor"), input), "different recipient");
    links = [link];
    expect((await client("desktop", { source }).agentReturn(me, thread, agent("Editor"), input)).version).toBe(2);
  });

  it.each(["file", "suggestions"])("is stored once when its answer stays unclear and it comes again (%s)", async (what) => {
    const { pin, send, answer, nexus } = await setup();
    const thread = await pin();
    await send(thread, ["Editor"]);
    const input = { message: null, ...(what === "file" ? {} : { file: undefined, suggestions: [change, change] }) };
    const lost = () => { throw refusal("internal_error", "No answer"); };
    nexus.next("batch", { after: lost });
    nexus.next("receipt", { before: lost });
    await expect(answer(thread, "Editor", input)).rejects.toThrow("not clear whether this was saved");
    expect(await answer(thread, "Editor", input)).toMatchObject({ replayed: true });
    expect(nexus.rows("comment_entries")).toHaveLength(2);
    expect(nexus.rows("review_versions")).toHaveLength(what === "file" ? 2 : 1);
    expect(nexus.rows("review_suggestions")).toHaveLength(what === "file" ? 0 : 2);
  });

  it("cannot reach a removed note", async () => {
    const { desk, me, pin, send, answer, refused } = await setup();
    const thread = await pin();
    await send(thread, ["Editor"]);
    await desk.remove(me, thread);
    await refused(() => answer(thread, "Editor"), "Unknown review mark on this file");
  });
});

describe("a returned PDF", () => {
  it("waits as a suggestion on the version that was sent, and is stored without being read", async () => {
    // Not a PDF inside: nothing here may try to open it.
    const firstVerdict = "%PDF-1.4\n%base\n";
    const secondVerdict = "%PDF-1.4\n%revised\n";
    const { pin, send, answer, look } = await setup("brief.pdf", firstVerdict);
    const thread = await pin({ page: 3 });
    await send(thread, ["Editor"]);
    expect(await answer(thread, "Editor", { file: returned(secondVerdict, PDF), body: "Returned\nthe  revised PDF." })).toMatchObject({ version: 2 });
    const after = await look();
    expect(after.versions[1]).toMatchObject({ kind: "return" });
    expect(after.suggestions).toMatchObject([{ kind: "pdf_patch", status: "pending", thread_id: thread, page: 3, base_hash: sha(firstVerdict), author: "Editor",
      summary: "Returned the revised PDF." }]);
    expect(after.suggestions[0].payload).toEqual({ returnedVersion: 2, replacementHash: sha(secondVerdict) });
  });
});

describe("returned suggestions", () => {
  const v = (n: string) => `%PDF-1.4\n%${n}\n`;
  it("stand on the version that was sent, also when the file went on", async () => {
    const { file, desk, me, pin, send, answer, look, refused } = await setup("bound.pdf", v("v1"));
    const thread = await pin();
    await send(thread, ["Auditor"]);
    await desk.threads(me).append(thread, { kind: "note", body: "Check the clause" });
    await send(thread, ["Editor"]);
    writeFileSync(file, v("v2-newer"));
    await desk.recordSave(me);
    expect(await desk.pendingFor(me, thread, agent("Editor"))).toMatchObject({ forEntry: 2, baseVersion: 1, latestVersion: 2, wants: "suggestions", sha256: sha(v("v1")) });
    const suggest = (who: string, input: object) => answer(thread, who, { file: undefined, suggestions: [change], ...input });
    await refused(() => suggest("Auditor", { forEntry: 1 }), "A newer review instruction is pending");
    await refused(() => suggest("Editor", { baseVersion: 99, forEntry: 2 }), "sent with version 1, not 99");
    await refused(() => suggest("Editor", { baseVersion: 2, forEntry: 2 }), "sent with version 1, not 2");
    expect(await suggest("Editor", { forEntry: 2 })).toMatchObject({ version: null });
    const first = await look();
    expect(first.suggestions).toMatchObject([{ base_hash: sha(v("v1")), author: "Editor", thread_id: thread, status: "pending", before_text: "Old text",
      after_text: "New text", summary: "Clarify opening sentence" }]);
    expect(mark(first)).toMatchObject({ working: false, addressed_version: null });
    expect(first.versions).toHaveLength(2);
    // More may follow while the request is open.
    await suggest("Editor", { suggestions: [{ kind: "note", page: 1, summary: "Check the figure" }, change] });
    expect((await look()).suggestions).toHaveLength(3);
    // The next request is sent with the newer version, which a quick save does not rewrite.
    await desk.threads(me).append(thread, { kind: "note", body: "Now check the update" });
    await send(thread, ["Editor"], [], 2);
    writeFileSync(file, v("v3"));
    expect((await desk.recordSave(me)).versions).toHaveLength(3);
    await refused(() => suggest("Editor", { baseVersion: 1, forEntry: 5 }), "sent with version 2, not 1");
    await suggest("Editor", { baseVersion: 2, forEntry: 5 });
    expect((await look()).suggestions.filter(({ base_hash }) => base_hash === sha(v("v2-newer")))).toHaveLength(1);
  });

  it("come all or none, and never in the name of somebody else", async () => {
    const { pin, send, answer, refused, look } = await setup("bound.pdf", v("v1"));
    const thread = await pin();
    await refused(() => answer(thread, "Editor", { file: undefined, suggestions: [change] }), "no pending send");
    await send(thread, ["Editor"]);
    const suggest = (suggestions: object[]) => answer(thread, "Editor", { file: undefined, suggestions });
    await refused(() => suggest([change, { ...change, page: 0 }]), "Invalid page");
    await refused(() => suggest([change, { ...change, kind: "paint" }]), "Unsupported suggestion kind");
    await refused(() => suggest(Array.from({ length: 513 }, () => change)), "at most 512 suggestions");
    await refused(() => suggest(Array.from({ length: 200 }, () => ({ ...change, afterText: "x".repeat(16_000) }))), "2 MiB");
    await suggest(Array.from({ length: 512 }, () => ({ ...change, author: "Director", threadId: "other", baseHash: sha("other") })));
    const { suggestions } = await look();
    expect(suggestions).toHaveLength(512);
    expect(new Set(suggestions.map((item) => [item.author, item.thread_id, item.base_hash].join()))).toEqual(new Set([["Editor", thread, sha(v("v1"))].join()]));
  });
});

describe("a file that an agent on this computer names", () => {
  it("is read under the rules of today, and nothing else is", async () => {
    const world = reviewStore();
    const file = world.file("new.html", "<p>New</p>");
    expect(await readReturnedFile(file)).toEqual(returned("<p>New</p>"));
    const secret = world.file("secret.txt", "secret");
    await expect(readReturnedFile("new.html")).rejects.toThrow("whole path");
    await expect(readReturnedFile(secret)).rejects.toThrow("Select a PDF, image or HTML file");
    // A page's name on a link does not make its target a page.
    const link = path.join(world.folder, "page.html");
    symlinkSync(secret, link);
    await expect(readReturnedFile(link)).rejects.toThrow("Select a PDF, image or HTML file");
    await expect(readReturnedFile(path.join(world.folder, "missing.html"))).rejects.toThrow();
    const large = world.file("large.html", "");
    truncateSync(large, 16 * 1024 * 1024 + 1);
    await expect(readReturnedFile(large)).rejects.toThrow("up to 16 MiB");
    await expect(readReturnedFile(world.folder + "/lens.html/")).rejects.toThrow();
  });

  it("reads stored versions from files that nobody can change, and notices when somebody did", async () => {
    const { opened, versionsFolder } = await setup();
    const files = versionFiles(versionsFolder);
    const at = await files.path(opened.versions[0].source_hash, 10);
    expect(statSync(at).mode & 0o222).toBe(0);
    rmSync(at);
    writeFileSync(at, "<p>Bad</p>");
    await expect(files.path(opened.versions[0].source_hash, 10)).rejects.toThrow("damaged");
  });
});

describe("a copy from before", () => {
  const former = JSON.stringify({ schema: "lens.file-review.v1", file: "brief.html", versions: [], marks: [{ number: 1 }] });
  it("stays until the person replaces it, and notes work meanwhile", async () => {
    const { file, desk, me, pin, look } = await setup();
    const beside = file + ".review.json";
    writeFileSync(beside, former);
    await pin();
    const seen = await look();
    expect(seen).toMatchObject({ sidecar_error: null, former_copy: sha(former), marks: [{ number: 1 }] });
    expect(readFileSync(beside, "utf8")).toBe(former);
    // Changed since it was shown: not that one any more.
    writeFileSync(beside, former + " ");
    expect(await desk.replaceCopy(me, seen.former_copy!)).toMatchObject({ sidecar_error: "Sidecar changed outside Lens" });
    expect(readFileSync(beside, "utf8")).toBe(former + " ");
    const replaced = await desk.replaceCopy(me, (await look()).former_copy!);
    expect(replaced).toMatchObject({ sidecar_error: null });
    expect(replaced.former_copy).toBeUndefined();
    expect(JSON.parse(readFileSync(beside, "utf8")).marks[0].entries[0].body).toBe("Rewrite this");
    // From now on it is ours: a change by hand is a conflict again.
    writeFileSync(beside, former);
    expect(await look()).toMatchObject({ sidecar_error: "Sidecar changed outside Lens" });
  });

  it("is only one of that form", async () => {
    const { file, pin, look } = await setup();
    await pin();
    rmSync(file + ".review.json");
    expect(existsSync(file + ".review.json")).toBe(false);
    for (const text of ["owned elsewhere", "{}", '{"schema":"other"}']) {
      const { file: other, desk, me } = await setup("other.html");
      writeFileSync(other + ".review.json", text);
      await desk.note(me, at);
      expect(await desk.open({ path: other })).toMatchObject({ sidecar_error: "Sidecar changed outside Lens" });
    }
    expect((await look()).former_copy).toBeUndefined();
  });
});
