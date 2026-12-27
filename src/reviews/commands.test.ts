import { mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync, chmodSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { ReviewTextEdit } from "@/runtime/types/reviews";
import { refusal } from "@/stores/threads/__tests__/guardedStore";
import { reviewStore } from "./__tests__/reviewStore";
import type { OpenReview, ReviewRef } from "./commands";

const PAGE = "<!doctype html><h1>The night watch</h1><button>Join</button>";
const at = { page: 1, rect: [0.1, 0.2, 0.3, 0.1], key: "button", quote: "Join" };
const ref = (file: OpenReview): ReviewRef => ({ fileId: file.file_id, projectId: file.project_id });
const edit = (before: string, after: string, key = "button"): ReviewTextEdit =>
  ({ key, page: 1, before, after, anchor: { page: 1, x: 0.1, y: 0.2, width: 0.3, height: 0.1, key } });
const REVIEW_TABLES = ["review_files", "review_versions", "review_text_edits", "review_marks", "review_sends", "comment_threads", "comment_entries"];

function setup(text = PAGE, name = "harbour.html") {
  const world = reviewStore();
  const file = world.file(name, text);
  const count = () => Object.fromEntries(REVIEW_TABLES.map((table) => [table, world.nexus.rows(table).length]));
  return { ...world, add: world.file, file, count, desk: world.client() };
}

describe("a review of an HTML file", () => {
  it("opens with the file as its first version, and only reads while the file stays the same", async () => {
    const { desk, file, nexus, count } = setup();
    const opened = await desk.open({ path: file });
    expect(opened).toMatchObject({ path: file, project_id: "p", marks: [], versions: [{ number: 1, author: "File", kind: "initial", edits: [], texts: {} }] });
    expect(opened.file_id).toMatch(/^file_[0-9a-f]{32}$/);
    const { bytes, mimeType, sha256 } = await desk.content(ref(opened), 1);
    expect(new TextDecoder().decode(bytes)).toBe(PAGE);
    expect([mimeType, sha256]).toEqual(["text/html", opened.versions[0].source_hash]);
    // A row only points to the bytes.
    expect(JSON.stringify(nexus.rows("review_versions"))).not.toContain("night watch");
    const before = count();
    nexus.calls.length = 0;
    expect(await desk.open({ path: file })).toEqual(opened);
    expect(nexus.calls.some(({ method }) => method === "batch")).toBe(false);
    expect(count()).toEqual(before);
  });

  it("takes a file saved elsewhere in as the next version, and the same bytes again as none", async () => {
    const { desk, file } = setup();
    const first = await desk.open({ path: file });
    writeFileSync(file, PAGE + "<p>Low water</p>");
    const second = await desk.open({ path: file });
    expect(second.versions.map(({ number, kind, author }) => [number, kind, author])).toEqual([[1, "initial", "File"], [2, "manual", "File"]]);
    writeFileSync(file, PAGE + "<p>Low water</p>");
    expect((await desk.open({ path: file })).versions).toHaveLength(2);
    expect(new TextDecoder().decode((await desk.content(ref(first), 1)).bytes)).toBe(PAGE);
  });

  it("gives no pin a number that a former store gave out", async () => {
    const { desk, file } = setup();
    const opened = await desk.open({ path: file });
    const subject = "file:" + opened.file_id;
    const { revision } = await desk.store.read({ subject, table: "review_files", limit: 1 });
    await desk.store.batch({ subject, mutationId: "former", expectedRevision: revision, operation: "comments.test", visibility: "shared", operations: [
      { table: "review_files", op: "update", filter: [{ col: "file_id", op: "eq", value: opened.file_id }], set: { former_mark_numbers: 4 }, expectChanges: { min: 1, max: 1 } }] });
    for (const number of [5, 6]) {
      expect((await desk.note(ref(opened), { version: 1, ...at, body: "Wider" })).marks.at(-1)).toMatchObject({ number });
    }
  });

  it("keeps a note, its place and its page after Lens and Nexus start again", async () => {
    const { desk, file, client, nexus } = setup();
    const opened = await desk.open({ path: file });
    const noted = await desk.note(ref(opened), { version: 1, ...at, body: "Make it wider.\nPlease." });
    const [mark] = noted.marks;
    expect(noted.created_thread_id).toBe(mark.thread.id);
    expect(mark).toMatchObject({ number: 1, version: 1, ...at, sent: false, working: false, agent: null, kept_version: null,
      thread: { ref: "TH-1", subject_kind: "file_mark", subject_key: opened.file_id, project_id: "p", state: "open",
        subject: { kind: "file_mark", v: 1, fileId: opened.file_id, path: file, number: 1, contentHash: opened.versions[0].hash } } });
    nexus.restart();
    const again = await client("another start").open({ path: file });
    expect(again).toEqual({ ...noted, created_thread_id: null });
    expect(again.marks[0].entries[0]).toMatchObject({ number: 1, body: "Make it wider.\nPlease.", source: "local_user", ref: "TH-1#1" });
  });

  it("refuses a bad note before it writes anything", async () => {
    const { desk, file, count } = setup();
    const opened = await desk.open({ path: file });
    const before = count();
    for (const bad of [{ body: " " }, { rect: [0.8, 0, 0.3, 0.1] }, { rect: [0, 0, 0, 0.1] }, { page: 0 }, { body: "x".repeat(8001) }, { version: 2 }]) {
      await expect(desk.note(ref(opened), { version: 1, ...at, body: "Fine", ...bad })).rejects.toThrow();
    }
    expect(count()).toEqual(before);
    await expect(desk.open({ path: "/etc/hosts" })).rejects.toThrow("Select a PDF, image or HTML file");
  });

  it("changes text as a new version over the same bytes, and refuses an edit of an older one", async () => {
    const { desk, file, nexus } = setup();
    const opened = await desk.open({ path: file });
    const file2 = await desk.edit(ref(opened), { version: 1, edits: [edit("Join", "Join the watch"), edit("The night watch", "Night", "h1")] });
    expect(file2.versions[1]).toMatchObject({ number: 2, author: "User", source_hash: opened.versions[0].source_hash,
      texts: { button: "Join the watch", h1: "Night" } });
    expect(file2.versions[1].hash).not.toBe(opened.versions[0].hash);
    const file3 = await desk.edit(ref(opened), { version: 2, edits: [edit("Join the watch", "Sign up")] });
    expect(file3.versions[2].edits.map(({ key, before, after }) => [key, before, after]))
      .toEqual([["button", "Join", "Sign up"], ["h1", "The night watch", "Night"]]);
    // Only what changed is stored again.
    expect(nexus.rows("review_text_edits")).toHaveLength(3);
    const back = await desk.edit(ref(opened), { version: 3, edits: [edit("Sign up", "Join"), edit("Night", "The night watch", "h1")] });
    expect(back.versions[3]).toMatchObject({ edits: [], texts: {}, hash: opened.versions[0].hash });
    await expect(desk.edit(ref(opened), { version: 2, edits: [edit("Join the watch", "Late")] })).rejects.toThrow("Reopen the latest version");
    await expect(desk.edit(ref(opened), { version: 4, edits: [edit("Join", "Join")] })).rejects.toThrow("No text changes to save");
    writeFileSync(file, PAGE + "new");
    const replaced = await desk.open({ path: file });
    expect(replaced.versions[4]).toMatchObject({ edits: [], texts: {} });
    expect(replaced.versions[2].texts).toEqual({ button: "Sign up", h1: "Night" });
  });

  it("has no text to change in a picture", async () => {
    const { desk, file } = setup("not really a picture", "harbour.png");
    const opened = await desk.open({ path: file });
    await expect(desk.edit(ref(opened), { version: 1, edits: [edit("a", "b")] })).rejects.toThrow("An image has no editable text");
  });

  it("removes a pin for good and never gives its number again", async () => {
    const { desk, file, client, count } = setup();
    const opened = await desk.open({ path: file });
    const first = await desk.note(ref(opened), { version: 1, ...at, body: "One" });
    expect((await desk.remove(ref(opened), first.created_thread_id!)).marks).toEqual([]);
    await expect(desk.remove(ref(opened), first.created_thread_id!)).rejects.toThrow("Unknown review mark on this file");
    const second = await client("phone").note(ref(opened), { version: 1, ...at, body: "Two" });
    expect(second.marks.map(({ number, thread }) => [number, thread.ref])).toEqual([[2, "TH-2"]]);
    // The words stay in the history.
    expect(count()).toMatchObject({ comment_threads: 2, comment_entries: 2 });
  });
});

describe("sending a note", () => {
  it("binds the comment to its version; the receipt makes the pin sent and at work", async () => {
    const { desk, file, nexus } = setup();
    const opened = await desk.open({ path: file });
    const noted = await desk.note(ref(opened), { version: 1, ...at, body: "Wider" });
    const thread = noted.created_thread_id!;
    const entry = await desk.sendEntry(ref(opened), thread, { version: 1 });
    expect(entry).toMatchObject({ number: 1, body: "Wider" });
    expect((await desk.open({ path: file })).marks[0]).toMatchObject({ sent: false, working: false });
    const message = await desk.deliver(ref(opened), thread, entry.id);
    // The words an agent gets name the file and the discussion.
    expect(JSON.stringify(message)).toContain(`, on ${file} (TH-1):`);
    expect((await desk.open({ path: file })).marks[0]).toMatchObject({ sent: true, working: true, agent: "Reader" });
    expect(nexus.rows("review_sends")).toEqual([expect.objectContaining({ entry_number: 1, version_number: 1, content_sha256: opened.versions[0].source_hash })]);
    // The same Send again is the same comment; for another version it is refused.
    expect((await desk.sendEntry(ref(opened), thread, { version: 1 })).id).toBe(entry.id);
    writeFileSync(file, PAGE + "new");
    await expect(desk.sendEntry(ref(opened), thread, { version: 2 })).rejects.toThrow("Send entry 1 is already bound to v1");
  });

  it("leaves a failed send waiting", async () => {
    const { desk, file } = setup();
    const opened = await desk.open({ path: file });
    const thread = (await desk.note(ref(opened), { version: 1, ...at, body: "Wider" })).created_thread_id!;
    await desk.deliver(ref(opened), thread, (await desk.sendEntry(ref(opened), thread)).id, "failed");
    expect((await desk.open({ path: file })).marks[0]).toMatchObject({ sent: false, working: false });
  });

  it("asks a kept note again as one new comment, and only at the next Send", async () => {
    const { desk, file, count } = setup();
    const opened = await desk.open({ path: file });
    const thread = (await desk.note(ref(opened), { version: 1, ...at, body: "Wider" })).created_thread_id!;
    // Kept before it went out: the first comment is still the one to send.
    await desk.keep(ref(opened), thread, 1);
    const first = await desk.sendEntry(ref(opened), thread, { version: 1 });
    expect(first.number).toBe(1);
    await desk.deliver(ref(opened), thread, first.id);
    writeFileSync(file, PAGE + "new");
    const kept = await desk.keep(ref(opened), thread, 2);
    expect(kept.marks[0]).toMatchObject({ kept_version: 2, sent: false, working: false });
    expect(count().comment_entries).toBe(1);
    const again = await desk.sendEntry(ref(opened), thread, { version: 2 });
    expect(again).toMatchObject({ number: 2, body: "Wider", recipients: [] });
    expect((await desk.sendEntry(ref(opened), thread, { version: 2 })).id).toBe(again.id);
    await desk.deliver(ref(opened), thread, again.id);
    expect((await desk.open({ path: file })).marks[0]).toMatchObject({ sent: true, working: true });
    await expect(desk.keep(ref(opened), thread, 9)).rejects.toThrow("Unknown file review version");
  });

  it("asks a kept note again with everything that was attached to it", async () => {
    const { desk, file } = setup();
    const opened = await desk.open({ path: file });
    const thread = (await desk.note(ref(opened), { version: 1, ...at, body: "Wider" })).created_thread_id!;
    const attachments = ["chart", "photo"].map((name) => ({ attachment_id: "at-" + name, name: name + ".png", type: "image/png", size: 5 }));
    const asked = await desk.threads(ref(opened), thread).append(thread, { kind: "note", body: "Like these", attachments });
    await desk.deliver(ref(opened), thread, asked.id);
    await desk.keep(ref(opened), thread, 1);
    const again = await desk.sendEntry(ref(opened), thread, { version: 1 });
    expect(again).toMatchObject({ number: 3, body: "Like these", attachments });
  });

  it("sends each comment of a note once, also one that was refused before the file changed", async () => {
    const { desk, file, nexus } = setup();
    const opened = await desk.open({ path: file });
    const noted = await desk.note(ref(opened), { version: 1, ...at, body: "Wider" });
    const thread = noted.created_thread_id!;
    const [first] = noted.marks[0].entries;
    const second = await desk.threads(ref(opened), thread).append(thread, { kind: "note", body: "And higher" });
    await desk.deliver(ref(opened), thread, (await desk.sendEntry(ref(opened), thread, { version: 1, entryId: first.id })).id, "failed");
    await desk.deliver(ref(opened), thread, (await desk.sendEntry(ref(opened), thread, { version: 1, entryId: second.id })).id);
    writeFileSync(file, PAGE + "new");
    await desk.open({ path: file });
    const again = await desk.sendEntry(ref(opened), thread, { version: 2, entryId: first.id });
    expect(again.id).toBe(first.id);
    await desk.deliver(ref(opened), thread, again.id);
    expect(nexus.rows("review_sends").map((row) => [row.entry_number, row.version_number])).toEqual([[1, 1], [2, 1]]);
    // One that somebody has is never asked again as a new comment, whatever became of the note.
    await desk.keep(ref(opened), thread, 2);
    expect((await desk.sendEntry(ref(opened), thread, { version: 2, entryId: second.id })).id).toBe(second.id);
  });

  it("sends exactly the comment that was asked for", async () => {
    const { desk, file } = setup();
    const opened = await desk.open({ path: file });
    const noted = await desk.note(ref(opened), { version: 1, ...at, body: "Wider" });
    const { id, entries } = { id: noted.created_thread_id!, entries: noted.marks[0].entries };
    expect((await desk.sendEntry(ref(opened), id, { entryId: entries[0].id })).id).toBe(entries[0].id);
    await expect(desk.sendEntry(ref(opened), id, { entryId: "other" })).rejects.toThrow("Unknown review note entry");
    await expect(desk.sendEntry(ref(opened), "other")).rejects.toThrow("Unknown review mark on this file");
  });
});

describe("two clients at once", () => {
  it("gives a file opened by both one name and one first version", async () => {
    const { client, file, count } = setup();
    const [a, b] = await Promise.all([client("one").open({ path: file }), client("two").open({ path: file })]);
    expect(b).toEqual(a);
    expect(count()).toMatchObject({ review_files: 1, review_versions: 1 });
  });

  it("keeps both notes, each with its own number", async () => {
    const { desk, client, file } = setup();
    const opened = await desk.open({ path: file });
    await Promise.all([desk.note(ref(opened), { version: 1, ...at, body: "One" }), client("phone").note(ref(opened), { version: 1, ...at, body: "Two" })]);
    const { marks } = await client("third").open({ path: file });
    expect(marks.map(({ number }) => number)).toEqual([1, 2]);
    expect(new Set(marks.map(({ thread }) => thread.ref)).size).toBe(2);
    expect(marks.map(({ entries }) => entries[0].body).sort()).toEqual(["One", "Two"]);
  });

  it("keeps notes on two files that take the next reference together", async () => {
    const world = setup();
    const other = world.add("crew.html", PAGE);
    const [one, two] = [world.client("one"), world.client("two")];
    const [a, b] = [await one.open({ path: world.file }), await two.open({ path: other })];
    const noted = await Promise.all([one.note(ref(a), { version: 1, ...at, body: "One" }), two.note(ref(b), { version: 1, ...at, body: "Two" })]);
    expect(noted.map(({ marks }) => marks[0].thread.ref).sort()).toEqual(["TH-1", "TH-2"]);
  });

  it("takes one of two edits of the same version and says why the other is refused", async () => {
    const { desk, client, file, count } = setup();
    const opened = await desk.open({ path: file });
    const results = await Promise.allSettled([
      desk.edit(ref(opened), { version: 1, edits: [edit("Join", "One")] }), client("phone").edit(ref(opened), { version: 1, edits: [edit("Join", "Two")] })]);
    expect(results.map(({ status }) => status).sort()).toEqual(["fulfilled", "rejected"]);
    const refused = results.find((item) => item.status === "rejected") as PromiseRejectedResult;
    expect(String(refused.reason)).toContain("Review version changed. Reopen the latest version before saving.");
    expect(count()).toMatchObject({ review_versions: 2, review_text_edits: 1 });
  });

  it("shows a note written elsewhere, and a client without the file reads notes but takes nothing in", async () => {
    const { desk, client, file, nexus } = setup();
    const opened = await desk.open({ path: file });
    const phone = client("phone");
    await phone.note(ref(opened), { version: 1, ...at, body: "From the phone" });
    writeFileSync(file, PAGE + "new");
    nexus.calls.length = 0;
    expect(await phone.read(ref(opened))).toMatchObject({ versions: [{ number: 1 }], marks: [{ number: 1 }] });
    expect(nexus.calls.every(({ method }) => method === "read")).toBe(true);
    expect((await desk.open({ path: file })).marks[0].entries[0].body).toBe("From the phone");
  });
});

describe("when a write does not go through", () => {
  it("leaves no part of a refused note", async () => {
    const { desk, file, nexus, count } = setup();
    const opened = await desk.open({ path: file });
    const before = count();
    nexus.next("batch", { before: () => { throw refusal("rate_limited", "Too many writes"); } });
    await expect(desk.note(ref(opened), { version: 1, ...at, body: "Wider" })).rejects.toThrow("Too many writes");
    expect(count()).toEqual(before);
    expect((await desk.note(ref(opened), { version: 1, ...at, body: "Wider" })).marks).toHaveLength(1);
  });

  it("finds out what became of a note whose answer was lost, and never writes it twice", async () => {
    const { desk, file, nexus, count } = setup();
    const opened = await desk.open({ path: file });
    nexus.next("batch", { after: () => { throw new Error("connection lost"); } });
    expect((await desk.note(ref(opened), { version: 1, ...at, body: "Wider" })).marks).toHaveLength(1);
    expect(count().comment_entries).toBe(1);
    nexus.next("batch", { before: () => { throw new Error("connection lost"); } });
    await expect(desk.note(ref(opened), { version: 1, ...at, body: "Second" })).rejects.toThrow("connection lost");
    expect(count().comment_entries).toBe(1);
  });

  it("stops for good once the source was replaced", async () => {
    const { desk, file, replaceSource } = setup();
    const opened = await desk.open({ path: file });
    replaceSource();
    await expect(desk.note(ref(opened), { version: 1, ...at, body: "Wider" })).rejects.toThrow("Lens source changed");
  });

  it("leaves only an unused file when the row is refused", async () => {
    const { desk, file, nexus, versionsFolder, count } = setup();
    nexus.next("batch", { before: () => {
      // The bytes are there, whole, before any row names them.
      const [name] = readdirSync(versionsFolder);
      expect(readFileSync(path.join(versionsFolder, name), "utf8")).toBe(PAGE);
      throw refusal("rate_limited", "Too many writes");
    } });
    await expect(desk.open({ path: file })).rejects.toThrow("Too many writes");
    expect(readdirSync(versionsFolder)).toHaveLength(1);
    expect(count()).toMatchObject({ review_files: 0, review_versions: 0 });
    expect((await desk.open({ path: file })).versions).toHaveLength(1);
  });
});

describe("the stored bytes", () => {
  it.each([["missing", (at: string) => unlinkSync(at)],
    ["damaged", (at: string) => { chmodSync(at, 0o600); writeFileSync(at, PAGE.replace("night", "NIGHT")); }],
    ["damaged", (at: string) => { chmodSync(at, 0o600); writeFileSync(at, ""); }]])(
    "are said to be %s in plain words, and the notes stay", async (word, spoil) => {
      const { desk, file, versionsFolder } = setup();
      const opened = await desk.open({ path: file });
      await desk.note(ref(opened), { version: 1, ...at, body: "Wider" });
      spoil(path.join(versionsFolder, opened.versions[0].source_hash));
      await expect(desk.content(ref(opened), 1)).rejects.toThrow(`The saved copy of this version is ${word}`);
      expect((await desk.open({ path: file })).marks).toHaveLength(1);
    });

  it("stay readable when the file itself is gone", async () => {
    const { desk, file } = setup();
    const opened = await desk.open({ path: file });
    mkdirSync(path.dirname(file) + "/away");
    renameSync(file, path.dirname(file) + "/away/harbour.html");
    expect((await desk.open({ path: file })).versions).toHaveLength(1);
    expect(new TextDecoder().decode((await desk.content(ref(opened), 1)).bytes)).toBe(PAGE);
    await expect(desk.open({ path: path.dirname(file) + "/never.html" })).rejects.toThrow("File not found");
  });
});

it("takes a file without a project into the one its first note is written in", async () => {
  const world = reviewStore(null);
  const file = world.file("harbour.html", PAGE);
  const desk = world.client();
  const opened = await desk.open({ path: file });
  expect(opened.project_id).toBeNull();
  const noted = await desk.note(ref(opened), { version: 1, ...at, body: "Wider", projectId: "p" });
  expect(noted).toMatchObject({ file_id: opened.file_id, project_id: "p", marks: [{ thread: { project_id: "p" } }] });
  await expect(desk.keep(ref(opened), noted.created_thread_id!, 1)).rejects.toThrow("This file was moved or has no review");
  expect(await desk.open({ path: file, projectId: "p" })).toMatchObject({ file_id: opened.file_id, marks: [{ number: 1 }] });
});

describe("the tables refuse on their own", () => {
  it("what would lose or change history", async () => {
    const { desk, file, nexus, add } = setup();
    const opened = await desk.open({ path: file });
    const noted = await desk.note(ref(opened), { version: 1, ...at, body: "Wider" });
    await desk.sendEntry(ref(opened), noted.created_thread_id!, { version: 1 });
    await desk.edit(ref(opened), { version: 1, edits: [edit("Join", "Join the watch")] });
    await desk.suggestionCreate(ref(opened), { author: "Editor", kind: "note", page: 1, payload: { color: "yellow" } });
    const stranger = await desk.open({ path: add("crew.html", PAGE) });
    const subject = "file:" + opened.file_id;
    const is = (col: string, value: unknown) => ({ col, op: "eq" as const, value });
    const [version] = nexus.rows("review_versions");
    const other = "a".repeat(64);
    const attempts = [
      { table: "review_versions", op: "delete", filter: [is("version_number", 1)] },
      { table: "review_versions", op: "insert", row: { ...version, version_number: 9, edits_from: 9 } },
      { table: "review_versions", op: "update", filter: [], set: { content_sha256: other, blob_ref: other, fingerprint: other, merged_count: 2 } },
      { table: "review_versions", op: "update", filter: [], set: { author_label: "Somebody" } },
      { table: "review_sends", op: "update", filter: [], set: { content_sha256: other } },
      { table: "review_sends", op: "delete", filter: [] },
      { table: "review_sends", op: "insert", row: { thread_id: noted.created_thread_id, entry_number: 2, file_id: stranger.file_id, version_number: 1, content_sha256: other } },
      { table: "review_text_edits", op: "delete", filter: [] },
      { table: "review_suggestions", op: "update", filter: [], set: { payload_json: "{}" } },
      { table: "review_marks", op: "update", filter: [], set: { mark_number: 7 } },
      { table: "review_marks", op: "update", filter: [], set: { kept_version: 5 } },
    ] as const;
    for (const attempt of attempts) {
      const { revision } = await desk.store.read({ subject, table: "review_files", limit: 1 });
      await expect(desk.store.batch({ subject, mutationId: crypto.randomUUID(), expectedRevision: revision, operations: [attempt as never] }))
        .rejects.toMatchObject({ kind: "constraint_violation" });
    }
  });
});
