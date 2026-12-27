// Saved versions, suggestions, restoring, and the copy beside the file.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { refusal } from "@/stores/threads/__tests__/guardedStore";
import { reviewStore } from "./__tests__/reviewStore";
import type { OpenReview, ReviewRef } from "./commands";
import { localDisk } from "./localFiles";

const pdf = (text: string) => `%PDF-1.4\n%${text}\n`;
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const ref = (file: OpenReview): ReviewRef => ({ fileId: file.file_id, projectId: file.project_id });
const at = { version: 1, page: 1, rect: [0.1, 0.1, 0.25, 0.1], body: "Rewrite this" };
const numbers = (file: OpenReview) => file.versions.map(({ number }) => number);

async function setup(name = "contract.pdf", text = pdf("v1")) {
  const world = reviewStore();
  const file = world.file(name, text);
  const desk = world.client();
  const opened = await desk.open({ path: file });
  const me = ref(opened);
  const save = (content: string, input: Parameters<typeof desk.recordSave>[1] = {}) => {
    writeFileSync(file, content);
    return desk.recordSave(me, input);
  };
  const copy = () => JSON.parse(readFileSync(file + ".review.json", "utf8"));
  return { ...world, add: world.file, file, desk, opened, me, save, copy };
}
afterEach(() => { vi.useRealTimers(); });

describe("saves", () => {
  it("joins quick saves of one author until something points at the version", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { desk, me, save, file } = await setup();
    const first = await save(pdf("v2a"), { summary: "First edit" });
    expect(first.versions.at(-1)).toMatchObject({ number: 2, kind: "manual", author: "You", merged_count: 1, summary: "First edit" });
    const joined = await save(pdf("v2b"), { summary: "Second quick edit" });
    expect(joined.versions.at(-1)).toMatchObject({ number: 2, merged_count: 2, summary: "Second quick edit", source_hash: sha(pdf("v2b")) });
    expect(joined.versions).toHaveLength(2);
    // Another author, and a save after the time is over.
    expect(numbers(await save(pdf("v3"), { author: "Coauthor" }))).toEqual([1, 2, 3]);
    vi.setSystemTime(Date.now() + 30_000);
    expect(numbers(await save(pdf("v4"), { author: "Coauthor", mergeWindowSec: 10 }))).toEqual([1, 2, 3, 4]);
    // A note on it, also one that was taken off the page again.
    const noted = await desk.note(me, { ...at, version: 4 });
    await desk.remove(me, noted.created_thread_id!);
    expect(numbers(await save(pdf("v5"), { author: "Coauthor" }))).toEqual([1, 2, 3, 4, 5]);
    // A suggestion made on it. The suggestion waits on through later saves.
    const { suggestions } = await desk.suggestionCreate(me, { author: "Auditor", kind: "text_replace", page: 1, beforeText: "Old", afterText: "New" });
    expect(suggestions[0].base_hash).toBe(sha(pdf("v5")));
    expect(numbers(await save(pdf("v6a")))).toEqual([1, 2, 3, 4, 5, 6]);
    const last = await save(pdf("v6b"));
    expect(last.versions.at(-1)).toMatchObject({ number: 6, merged_count: 2 });
    expect(last.suggestions[0].status).toBe("pending");
    for (const kind of ["auto_before_send", "ai_accepted", "restore"] as const) {
      expect((await save(pdf(kind), { kind })).versions.at(-1)).toMatchObject({ kind, merged_count: 1 });
    }
    // What was saved is known: opening takes nothing in again.
    expect(numbers(await desk.open({ path: file }))).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });

  it("does not join a save to a version that was sent", async () => {
    const { desk, me, save } = await setup();
    const thread = (await desk.note(me, at)).created_thread_id!;
    await save(pdf("v2"));
    await desk.sendEntry(me, thread, { version: 2 });
    expect(numbers(await save(pdf("v3")))).toEqual([1, 2, 3]);
  });

  it("refuses when another program wrote the file meanwhile, and touches nothing", async () => {
    const { desk, me, save, nexus } = await setup();
    const { id } = (await desk.suggestionCreate(me, { author: "Editor", kind: "note", page: 1 })).suggestions[0];
    const before = nexus.rows("review_versions");
    await expect(save(pdf("other"), { kind: "ai_accepted", expectedSha256: sha(pdf("mine")), acceptedSuggestionIds: [id] })).rejects.toThrow("changed on disk");
    expect(nexus.rows("review_versions")).toEqual(before);
    expect(nexus.rows("review_suggestions")).toMatchObject([{ status: "pending" }]);
  });

  it("accepts the suggestions that went in with the save, both or neither", async () => {
    const { desk, me, save, nexus } = await setup();
    await desk.suggestionCreate(me, { author: "Editor", summary: "Accepted", kind: "text_replace", page: 1 });
    const [one, two] = (await desk.suggestionCreate(me, { author: "Publisher", summary: "Waits", kind: "note", page: 1 })).suggestions
      .toSorted((a, b) => a.summary.localeCompare(b.summary));
    const accept = { kind: "ai_accepted" as const, expectedSha256: sha(pdf("v2")).toUpperCase(), acceptedSuggestionIds: [one.id, one.id] };
    nexus.next("batch", { before: () => { throw refusal("rate_limited", "Too many writes"); } });
    await expect(save(pdf("v2"), accept)).rejects.toThrow("Too many writes");
    expect(nexus.rows("review_suggestions").every(({ status }) => status === "pending")).toBe(true);
    const saved = await save(pdf("v2"), accept);
    const status = () => Object.fromEntries(saved.suggestions.map((item) => [item.id, item.status]));
    expect(status()).toEqual({ [one.id]: "accepted", [two.id]: "pending" });
    expect(saved.conflict_suggestion_ids).toEqual([]);
    // One that somebody decided otherwise is named, not changed.
    await desk.suggestionSetStatus(me, two.id, "rejected");
    const late = await save(pdf("v3"), { kind: "ai_accepted", acceptedSuggestionIds: [one.id, two.id, "SUG-unknown"] });
    expect(late.conflict_suggestion_ids).toEqual([two.id, "SUG-unknown"]);
    expect(late.suggestions.find(({ id }) => id === two.id)?.status).toBe("rejected");
  });

  it("keeps a PDF of 17 MiB and refuses one above 50", async () => {
    const { desk, me, save } = await setup();
    const large = pdf("large") + "0".repeat(17 * 1024 * 1024);
    const saved = await save(large, { expectedSha256: sha(large) });
    const restored = await desk.restoreVersion(me, saved.versions.at(-1)!.number);
    expect([restored.sha256, restored.bytes.byteLength]).toEqual([sha(large), large.length]);
    await expect(save("0".repeat(50 * 1024 * 1024 + 1))).rejects.toThrow("up to 50 MiB");
  }, 20_000);
});

describe("restoring", () => {
  it("hands out the checked bytes and leaves the person's file alone", async () => {
    const { desk, me, save, file, nexus, versionsFolder, opened } = await setup();
    await save(pdf("v2"));
    nexus.calls.length = 0;
    const restored = await desk.restoreVersion(me, 1);
    expect(new TextDecoder().decode(restored.bytes)).toBe(pdf("v1"));
    expect(restored).toMatchObject({ version: 1, mimeType: "application/pdf", sha256: opened.versions[0].source_hash });
    expect(readFileSync(file, "utf8")).toBe(pdf("v2"));
    expect(nexus.calls.every(({ method }) => method === "read")).toBe(true);
    // The guarded save writes the file; only then it is a version.
    const after = await save(pdf("v1"), { kind: "restore", summary: "Restored v1", expectedSha256: restored.sha256 });
    expect(after.versions.at(-1)).toMatchObject({ number: 3, kind: "restore", source_hash: restored.sha256 });
    unlinkSync(path.join(versionsFolder, restored.sha256));
    await expect(desk.restoreVersion(me, 1)).rejects.toThrow("The saved copy of this version is missing");
  });

  it("refuses a version whose text edits were never in the file", async () => {
    const { desk, me } = await setup();
    await desk.edit(me, { version: 1, edits: [{ key: "a", page: 1, before: "Old", after: "New", anchor: { page: 1, x: 0, y: 0, width: 1, height: 1 } }] });
    await expect(desk.restoreVersion(me, 2)).rejects.toThrow("cannot be restored as a file");
    expect((await desk.restoreVersion(me, 1)).version).toBe(1);
  });
});

describe("suggestions", () => {
  it("keeps every detail and moves between waiting, accepted and rejected", async () => {
    const { desk, me, file, client, nexus } = await setup();
    const created = await desk.suggestionCreate(me, { author: "Editor", summary: "Highlight total", kind: "highlight", page: 2,
      rect: { x: 0.2, y: 0.4, width: 0.3, height: 0.05 }, anchorKey: "p2:total", payload: { color: "yellow" } });
    const [item] = created.suggestions;
    expect(item).toMatchObject({ id: expect.stringMatching(/^SUG-[0-9a-f]{8}$/), path: file, thread_id: null, status: "pending", page: 2,
      rect: { x: 0.2, y: 0.4, width: 0.3, height: 0.05 }, anchor_key: "p2:total", payload: { color: "yellow" }, before_text: "", after_text: "" });
    for (const status of ["accepted", "pending", "rejected"] as const) {
      expect((await desk.suggestionSetStatus(me, item.id, status)).suggestions[0].status).toBe(status);
    }
    nexus.restart();
    expect((await client("next start").open({ path: file })).suggestions[0]).toMatchObject({ id: item.id, status: "rejected" });
    await expect(desk.suggestionSetStatus(me, "SUG-missing", "accepted")).rejects.toThrow("Unknown review suggestion on this file");
    await expect(desk.suggestionSetStatus(me, item.id, "maybe" as never)).rejects.toThrow("Unsupported suggestion status");
  });

  it("refuses what cannot be placed or stored whole, in words", async () => {
    const { desk, me, nexus } = await setup();
    const make = (input: object) => desk.suggestionCreate(me, { author: "Editor", kind: "text_replace", page: 1, ...input } as never);
    await expect(make({ rect: { x: 0.8, y: 0.8, width: 0.5, height: 0.1 } })).rejects.toThrow("outside the page");
    await expect(make({ kind: "paint" })).rejects.toThrow("Unsupported suggestion kind");
    await expect(make({ threadId: "other" })).rejects.toThrow("Unknown discussion on this file");
    await expect(make({ afterText: "x".repeat(16_001) })).rejects.toThrow("16000 characters");
    await expect(make({ payload: { note: "x".repeat(512 * 1024) } })).rejects.toThrow("larger than 512 KiB. It was not stored");
    expect(nexus.rows("review_suggestions")).toEqual([]);
    // The page excerpts that the former store made of a returned PDF, at their largest.
    const page = { before: "語".repeat(4000), after: "語".repeat(4000) };
    const pageDiffs = Array.from({ length: 20 }, (_, index) => ({ page: index + 1, ...page }));
    expect((await make({ kind: "pdf_patch", payload: { pageDiffs } })).suggestions[0].payload).toEqual({ pageDiffs });
  });

  it("lists many large ones without an answer that breaks the connection, and reads their details once", async () => {
    const { desk, me, nexus } = await setup();
    const details = "\"x\"\n".repeat(65 * 1024);
    for (let index = 0; index < 40; index++) {
      await desk.suggestionCreate(me, { author: "Editor", kind: "pdf_patch", page: 1, summary: "Number " + index, payload: { details } });
    }
    nexus.calls.length = 0;
    const { suggestions } = await desk.read(me);
    expect(suggestions).toHaveLength(40);
    expect(suggestions.every(({ payload }) => payload.details === details)).toBe(true);
    const reads = nexus.calls.filter(({ params }) => params.table === "review_suggestions");
    for (const { params } of reads) {
      const columns = params.columns as string[];
      expect(columns.includes("payload_json") ? Number(params.limit) <= 16 : columns.length > 0).toBe(true);
    }
    // The details never change, so another look asks for the list only.
    expect(reads.filter(({ params }) => (params.columns as string[]).includes("payload_json"))).toEqual([]);
  }, 60_000);

  it("reads many, in the order they came", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { desk, me } = await setup();
    for (let index = 0; index < 23; index++) {
      vi.setSystemTime(Date.now() + 1000);
      await desk.suggestionCreate(me, { author: "Editor", kind: "note", page: 1, summary: "Number " + index });
    }
    expect((await desk.read(me)).suggestions.map(({ summary }) => summary)).toEqual(Array.from({ length: 23 }, (_, index) => "Number " + index));
  });
});

describe("the copy beside the file", () => {
  it("comes with the first note, tells the whole review, and is not written for a look", async () => {
    const { desk, me, file, copy } = await setup("proposal.html", "<p>Old</p>");
    expect(existsSync(file + ".review.json")).toBe(false);
    const noted = await desk.note(me, { ...at, key: "html:0.0", quote: "Old", author: { id: "user", label: "Operator" } });
    expect(noted.sidecar_error).toBeNull();
    const [mark] = noted.marks;
    expect(copy()).toMatchObject({ schema: "lens.file-review.v1", file: "proposal.html", versions: [{ number: 1, author: "File" }] });
    expect(copy().marks).toEqual([{ number: 1, thread_id: mark.thread.id, ref: "TH-1", state: "open", kept_version: null, addressed_version: null,
      subject: { kind: "file_mark", v: 1, path: file, version: 1, contentHash: noted.versions[0].hash, number: 1, page: 1, rect: at.rect, key: "html:0.0", quote: "Old" },
      entries: [{ id: mark.entries[0].id, number: 1, kind: "note", author_id: "user", author: "Operator", body: "Rewrite this", created_at: mark.entries[0].created_at }] }]);
    await desk.edit(me, { version: 1, edits: [{ key: "html:0.0", page: 1, before: "Old", after: "New", anchor: { page: 1, x: 0, y: 0, width: 1, height: 1 } }] });
    expect(copy().versions[1].edits[0].after).toBe("New");
    await desk.suggestionCreate(me, { author: "Editor", kind: "note", page: 1 });
    expect(copy().suggestions).toHaveLength(1);
    await desk.remove(me, mark.thread.id);
    expect(copy().marks).toEqual([]);
  });

  it("follows the discussion of a note", async () => {
    const { desk, me, copy } = await setup();
    const thread = (await desk.note(me, at)).created_thread_id!;
    await desk.threads(me).append(thread, { kind: "note", body: "Second note" });
    expect(await desk.exportCopy(me)).toBeNull();
    expect(copy().marks[0].entries[1].body).toBe("Second note");
    await desk.threads(me).closeThread(thread);
    await desk.exportCopy(me);
    expect(copy().marks[0].state).toBe("closed");
  });

  it("never writes over a file of somebody else, says so, and keeps the note", async () => {
    const { desk, me, file } = await setup();
    const beside = file + ".review.json";
    writeFileSync(beside, "owned elsewhere");
    const noted = await desk.note(me, at);
    expect(noted.sidecar_error).toBe("Sidecar changed outside Lens");
    expect(noted.marks).toHaveLength(1);
    expect(readFileSync(beside, "utf8")).toBe("owned elsewhere");
    rmSync(beside);
    expect((await desk.open({ path: file })).sidecar_error).toBeNull();
    writeFileSync(beside, readFileSync(beside, "utf8").replace("Rewrite", "Changed"));
    expect((await desk.keep(me, noted.created_thread_id!, 1)).sidecar_error).toBe("Sidecar changed outside Lens");
    rmSync(beside);
    symlinkSync(file, beside);
    expect((await desk.open({ path: file })).sidecar_error).toBe("Sidecar path belongs to another file");
    expect(readFileSync(file, "utf8")).toBe(pdf("v1"));
  });

  it("is only written after the note is stored, and its failure does not lose the note", async () => {
    const { client, me, nexus, file } = await setup();
    const failing = client("desktop", { exports: { known: async () => false, former: async () => null, replace: async () => null, async write() {
      expect(nexus.rows("review_marks")).toHaveLength(1);
      return "Sidecar pending: no room left";
    } } });
    const noted = await failing.note(me, at);
    expect(noted).toMatchObject({ sidecar_error: "Sidecar pending: no room left", marks: [{ number: 1 }] });
    expect((await client("next start").open({ path: file })).marks).toHaveLength(1);
  });

  it("is left alone, like the file, while nothing changes", async () => {
    const { desk, client, me, file } = await setup();
    await desk.note(me, at);
    const before = statSync(file + ".review.json", { bigint: true });
    const idle = client("desktop", { disk: { stamp: localDisk.stamp, read: async () => { throw new Error("An idle look read the file"); } } });
    expect((await idle.open({ path: file })).sidecar_error).toBeNull();
    const after = statSync(file + ".review.json", { bigint: true });
    expect([after.ino, after.mtimeNs]).toEqual([before.ino, before.mtimeNs]);
  });
});

describe("which file it is", () => {
  it("gives a preview no name, no version, no stored bytes and no copy", async () => {
    const world = reviewStore();
    const file = world.file("harbour.html", "<p>Old</p>");
    const desk = world.client();
    expect(await desk.peek({ path: file })).toBeNull();
    expect(world.nexus.rows("file_identities")).toEqual([]);
    expect(world.nexus.rows("review_versions")).toEqual([]);
    expect(world.nexus.calls.some(({ method }) => method === "batch")).toBe(false);
    expect(existsSync(world.versionsFolder)).toBe(false);
    // Opening gives the name and the first version in one write.
    const opened = await desk.open({ path: file });
    const [write, ...more] = world.nexus.calls.filter(({ method }) => method === "batch");
    expect(more).toEqual([]);
    expect((write.params.operations as { table: string }[]).map(({ table }) => table)).toEqual(["file_identities", "review_files", "review_versions"]);
    writeFileSync(file, "<p>New</p>");
    expect(await desk.peek({ path: file })).toEqual(opened);
  });

  it("is one review by its own name and by a link, and stays with the file when the link moves", async () => {
    const world = reviewStore();
    const file = world.file("harbour.html", "<p>Old</p>");
    const link = path.join(world.folder, "current.html");
    symlinkSync(file, link);
    const desk = world.client();
    const byLink = await desk.open({ path: link });
    expect(byLink.path).toBe(file);
    const noted = await desk.note(ref(byLink), at);
    expect(existsSync(file + ".review.json")).toBe(true);
    expect(existsSync(link + ".review.json")).toBe(false);
    expect(await desk.open({ path: file })).toEqual({ ...noted, created_thread_id: null });
    const moved = path.join(world.folder, "newest.html");
    renameSync(link, moved);
    for (const name of [moved, file]) {
      expect(await desk.open({ path: name })).toMatchObject({ file_id: byLink.file_id, marks: [{ number: 1 }] });
    }
    // The link now means another file: that one has its own review, and the notes stay where they were.
    rmSync(moved);
    symlinkSync(world.file("crew.html", "<p>Crew</p>"), moved);
    expect(await desk.open({ path: moved })).toMatchObject({ marks: [] });
    expect((await desk.open({ path: file })).marks).toHaveLength(1);
    expect(world.nexus.rows("file_identities")).toHaveLength(2);
  });

  it("keeps the notes of a deleted file readable, and says that the file is gone", async () => {
    const { desk, client, me, file, nexus } = await setup("harbour.html", "<p>Old</p>");
    const thread = (await desk.note(me, at)).created_thread_id!;
    rmSync(file);
    const again = client("next start");
    for (const input of [{ path: file }, me]) {
      expect(await again.open(input)).toMatchObject({ file_id: me.fileId, versions: [{ number: 1 }], marks: [{ entries: [{ body: "Rewrite this" }] }] });
    }
    expect((await again.peek({ path: file }))?.marks).toHaveLength(1);
    expect((await again.threads(me, thread).listEntries(thread)).entries).toHaveLength(1);
    // A saved version is Lens's own copy. Everything that needs the file itself refuses.
    expect(new TextDecoder().decode((await again.content(me, 1)).bytes)).toBe("<p>Old</p>");
    await expect(again.recordSave(me)).rejects.toThrow("This file is gone. Its notes and saved versions are still here.");
    expect(nexus.rows("review_versions")).toHaveLength(1);
  });

  it("does not carry a review over to another file that a link put in its place", async () => {
    const { desk, me, file, add, nexus } = await setup("harbour.html", "<p>Old</p>");
    rmSync(file);
    symlinkSync(add("crew.html", "<p>Crew</p>"), file);
    for (const run of [() => desk.note(me, at), () => desk.recordSave(me), () => desk.content(me, 1), () => desk.open(me)]) {
      await expect(run()).rejects.toThrow("This file was moved or has no review");
    }
    expect(nexus.rows("review_versions")).toHaveLength(1);
    expect(nexus.rows("review_marks")).toEqual([]);
  });
});

describe("a pin on two clients", () => {
  it("is shared through the normal discussions: sent, asked again after reopening, and gone when removed", async () => {
    const { desk, me, client, file } = await setup("harbour.html", "<p>Old</p>");
    const thread = (await desk.note(me, at)).created_thread_id!;
    const phone = client("phone").threads(me, thread);
    const subject = { kind: "file_mark", fileId: me.fileId } as const;
    const changed = vi.fn();
    const stop = phone.subscribeSubject(subject, changed);
    await vi.waitFor(() => expect(changed).toHaveBeenCalled());
    changed.mockClear();
    await desk.keep(me, thread, 1);
    await vi.waitFor(() => expect(changed).toHaveBeenCalled());
    stop();
    expect((await phone.listThreads({ subject })).threads.map((item) => item.thread.id)).toEqual([thread]);
    const later = await phone.append(thread, { kind: "note", body: "And the footer" });
    await client("phone").deliver(me, thread, later.id);
    const pin = async () => (await desk.open({ path: file })).marks[0];
    expect(await pin()).toMatchObject({ sent: true, working: true });
    await phone.closeThread(thread);
    writeFileSync(file, "<p>New</p>");
    await desk.open({ path: file });
    await phone.reopenThread(thread);
    expect(await pin()).toMatchObject({ sent: false, working: false, kept_version: 2, addressed_version: null });
    // The next Send asks once more, as a new comment.
    expect(await desk.sendEntry(me, thread, { version: 2 })).toMatchObject({ number: 3, body: "And the footer" });
    await desk.remove(me, thread);
    expect((await phone.listThreads({ subject })).threads).toEqual([]);
    expect((await phone.listEntries(thread)).entries).toHaveLength(3);
    await expect(phone.append(thread, { kind: "note", body: "No" })).rejects.toThrow("Review mark removed");
  });
});

describe("a note on its way", () => {
  it("is sent when everybody it goes to has it, on the same rows as the attempt before", async () => {
    const { desk, me, file } = await setup();
    const thread = (await desk.note(me, { ...at, body: "@second check" })).created_thread_id!;
    const entry = await desk.sendEntry(me, thread, { version: 1 });
    const pin = async () => (await desk.open({ path: file })).marks[0];
    const [first] = await desk.address(me, thread, entry.id, ["First"]);
    await desk.receipt(me, thread, first, "failed");
    expect(await pin()).toMatchObject({ sent: false, working: false });
    const both = await desk.address(me, thread, entry.id, ["First", "Second"]);
    expect(both[0]).toMatchObject({ snapshot_id: first.snapshot_id, delivery_state: "failed" });
    await desk.receipt(me, thread, both[0], "accepted_by_bus");
    expect(await pin()).toMatchObject({ sent: false });
    await desk.receipt(me, thread, both[1], "accepted_by_bus");
    expect(await pin()).toMatchObject({ sent: true, working: true, agent: "First" });
    expect((await pin()).entries).toHaveLength(1);
  });

  it("sends the comment that was picked, also when another was written meanwhile", async () => {
    const { desk, me } = await setup();
    const noted = await desk.note(me, at);
    const thread = noted.created_thread_id!;
    const later = await desk.threads(me).append(thread, { kind: "note", body: "Private draft" });
    const picked = await desk.sendEntry(me, thread, { version: 1, entryId: noted.marks[0].entries[0].id });
    expect(picked.body).toBe("Rewrite this");
    expect((await desk.sendEntry(me, thread, { version: 1 })).id).toBe(later.id);
  });

  it("can still go out after it was closed and opened again unsent, but not while closed", async () => {
    const { desk, me, file } = await setup();
    const thread = (await desk.note(me, at)).created_thread_id!;
    await desk.threads(me).closeThread(thread);
    await expect(desk.sendEntry(me, thread)).rejects.toThrow("Reopen the note before sending");
    await desk.threads(me).reopenThread(thread);
    const entry = await desk.sendEntry(me, thread);
    expect(entry.number).toBe(1);
    await desk.deliver(me, thread, entry.id);
    expect((await desk.open({ path: file })).marks[0].sent).toBe(true);
  });

  it("is ready once an answer names a version, until something new is asked", async () => {
    const { desk, me, save, file } = await setup();
    const thread = (await desk.note(me, at)).created_thread_id!;
    await desk.deliver(me, thread, (await desk.sendEntry(me, thread, { version: 1 })).id);
    await save(pdf("v2"));
    const subject = "file:" + me.fileId;
    const { revision } = await desk.store.read({ subject, table: "review_files", limit: 1 });
    await desk.store.batch({ subject, mutationId: crypto.randomUUID(), expectedRevision: revision, operations: [{ table: "review_marks", op: "update",
      filter: [{ col: "thread_id", op: "eq", value: thread }], set: { addressed_version: 2, addressed_entry: 1 } }] });
    expect((await desk.open({ path: file })).marks[0]).toMatchObject({ addressed_version: 2, working: false });
    await desk.threads(me).append(thread, { kind: "note", body: "And the footer" });
    expect((await desk.open({ path: file })).marks[0]).toMatchObject({ addressed_version: null, sent: false });
  });
});
