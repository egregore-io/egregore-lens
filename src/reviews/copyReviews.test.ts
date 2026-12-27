import { mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { LensRow } from "@/threads/storage/transport";
import { formerReviews, idOf, openAll, sha, writeCopy } from "./__tests__/formerReviews";
import { reviewStore } from "./__tests__/reviewStore";
import { checkContents, reviewRowsForCopy, type CopiedReviews } from "./copyReviews";
import { formerVersionFiles, versionFiles } from "./localFiles";

type Former = ReturnType<typeof formerReviews>;
const nothing = async () => undefined;
const idsOf = ({ tables }: Former) => new Map(tables.review_documents.map((row) => [String(row.path), idOf(String(row.path))]));

async function copied(former: Former, fileIds = idsOf(former)) {
  const contents = await checkContents(former.tables.review_versions, former.read, nothing);
  return reviewRowsForCopy({ tables: former.tables, fileIds, contents });
}
async function written(former: Former, fileIds = idsOf(former)) {
  const world = reviewStore(null);
  const result = await copied(former, fileIds);
  const client = world.client();
  await writeCopy(client.store, former.tables, fileIds, result);
  // Whatever is copied can be opened, with all of its comments.
  const opened = await openAll(client.store, world.nexus.rows as (table: string) => LensRow[]);
  for (const { id } of former.tables.comment_threads) {
    expect(opened.get(String(id))?.bodies).toEqual(former.tables.comment_entries.filter((row) => row.thread_id === id).map((row) => row.body));
  }
  return { ...world, opened, result, client, read: (path: string) => client.read({ fileId: fileIds.get(path)!, projectId: null }) };
}
const reasons = ({ leftBehind }: CopiedReviews) => leftBehind.map(({ table, key, field, reason }) => [table, key, field, reason]);

describe("the reviews of the former store", () => {
  it("come with every version, text edit, pin, send and suggestion, as the screens read them", async () => {
    const former = formerReviews();
    const file = former.file("/w/harbour.html", { sidecar_hash: "c".repeat(64), highest_mark_number: 7 });
    file.version(1, "one", [], { author: "File" });
    file.version(2, "one", [["a", "A", "B"], ["b", "x", "y"]]);
    file.version(3, "one", [["a", "A", "C"], ["b", "x", "y"], ["c", "q", ""]]);
    file.version(4, "one", [["b", "x", "y"], ["c", "q", ""], ["a", "A", "B"]]);
    file.version(5, "one", [["c", "q", ""]]);
    file.version(6, "one");
    file.version(7, "one", [["d", "1", "2"]]);
    const seven = file.version(8, "two", [], { kind: "return", author: "Editor", summary: "Returned by Editor", merged_count: 1 });
    file.version(9, "three", [], { merged_count: 12 });
    const pin = file.pin(3, 3, { entries: 3, mark: { kept_version: 5, addressed_version: 8, addressed_entry: 2 } });
    file.pin(4, 1);
    former.tables.review_repeat.push({ thread_id: pin, through_entry: 1 });
    former.tables.review_send_versions.push({ thread_id: pin, entry_number: 2, version: 5, source_hash: sha("one") },
      { thread_id: pin, entry_number: 1, version: 3, source_hash: null });
    file.suggestion("SUG-1", seven.blob, { thread_id: pin, payload_json: '{"note":"☀"}' });

    const { read, result, nexus } = await written(former);
    expect(result.leftBehind).toEqual([]);
    const review = await read("/w/harbour.html");
    for (const [index, row] of former.tables.review_versions.entries()) {
      expect(review.versions[index]).toMatchObject({ number: row.number, hash: row.hash, source_hash: row.blob, author: row.author, kind: row.kind, summary: row.summary,
        merged_count: row.merged_count, created_at: Math.trunc(Number(row.created_at) * 1000), updated_at: Math.trunc(Number(row.updated_at) * 1000) });
      expect(review.versions[index].edits).toEqual(JSON.parse(String(row.edits)));
    }
    // Only what a version changed is stored, where that gives back the same list.
    expect(nexus.rows("review_versions").map((row) => row.edits_from)).toEqual([1, 2, 2, 4, 4, 6, 7, 8, 9]);
    expect(review.marks.map(({ number, version, kept_version, addressed_version }) => [number, version, kept_version, addressed_version])).toEqual([[3, 3, 5, null], [4, 1, null, null]]);
    expect(review.marks[0].entries.map(({ body }) => body)).toEqual([1, 2, 3].map((n) => `Comment ${n} of ${pin}`));
    expect(review.marks[0]).toMatchObject({ page: 1, rect: [0.1, 0.2, 0.3, 0.4], quote: "the old words" });
    expect(nexus.rows("review_marks")[0]).toMatchObject({ addressed_version: 8, addressed_entry: 2, repeat_through_entry: 1, resend_entry: null });
    expect(nexus.rows("review_sends")).toMatchObject([{ entry_number: 2, version_number: 5 }, { entry_number: 1, version_number: 3, content_sha256: sha("one") }]);
    expect(review.suggestions).toMatchObject([{ id: "SUG-1", thread_id: pin, base_hash: seven.blob, payload: { note: "☀" }, rect: { x: 0.1, y: 0.2, width: 0.5, height: 0.1 } }]);
    expect(nexus.rows("review_files")).toMatchObject([{ disk_sha256: sha("three"), disk_stamp: "1:2:3:4:5", former_mark_numbers: 7 }]);
    expect(result.exportNotes).toEqual([{ fileId: idOf("/w/harbour.html"), hashes: ["c".repeat(64)] }]);
  });

  it("come for a file without any discussion too, and its next version goes on counting", async () => {
    const former = formerReviews();
    const world = reviewStore();
    const at = world.file("plan.html", "<p>third</p>");
    const file = former.file(at);
    for (const [index, text] of ["<p>first</p>", "<p>second</p>"].entries()) file.version(index + 1, text);
    const ids = idsOf(former);
    const { store, open } = world.client();
    await writeCopy(store, former.tables, ids, await copied(former));
    const review = await open({ path: at });
    expect(review.versions.map(({ number, source_hash }) => [number, source_hash])).toEqual([[1, sha("<p>first</p>")], [2, sha("<p>second</p>")], [3, sha("<p>third</p>")]]);
    expect(review.file_id).toBe(ids.get(at));
  });

  it("keep a pin in its place when only the content is missing or damaged, and say so", async () => {
    const former = formerReviews();
    const file = former.file("/w/chart.pdf");
    const lost = file.version(1, "lost"), damaged = file.version(2, "damaged");
    file.version(3, "good");
    former.contents.delete(lost.blob + ".pdf");
    former.contents.set(damaged.blob + ".pdf", new TextEncoder().encode("other bytes"));
    const pins = [file.pin(1, 1), file.pin(2, 2), file.pin(3, 3)];
    const { read, result, nexus } = await written(former);
    const id = idOf("/w/chart.pdf");
    expect(reasons(result)).toEqual([["review_versions", id + "#1", "content", "content_missing"], ["review_versions", id + "#2", "content", "content_damaged"]]);
    expect(pins.map((pin) => result.places.get(pin))).toMatchObject([{ kind: "pin", reason: "content_missing" }, { kind: "pin", reason: "content_damaged" }, { kind: "pin" }]);
    expect(result.places.get(pins[2])).not.toHaveProperty("reason");
    expect((await read("/w/chart.pdf")).marks.map(({ number, version, entries }) => [number, version, entries.length])).toEqual([[1, 1, 1], [2, 2, 1], [3, 3, 1]]);
    expect(nexus.rows("review_versions").map((row) => row.byte_size)).toEqual([0, 0, 4]);
  });

  it("close a gap in the numbers and follow it in every link", async () => {
    const former = formerReviews();
    const file = former.file("/w/gap.html");
    file.version(1, "one");
    file.version(2, "one", [["a", "A", "B"]]);
    file.version(5, "one", [["a", "A", "C"]]);
    file.version(6, "two");
    const pin = file.pin(2, 5, { mark: { kept_version: 6, addressed_version: 4, addressed_entry: 1 } });
    former.tables.review_send_versions.push({ thread_id: pin, entry_number: 1, version: 5, source_hash: sha("one") });
    const { read, result, nexus } = await written(former);
    const id = idOf("/w/gap.html");
    expect(reasons(result)).toEqual([["review_versions", id + "#3", "number", "renumbered"], ["review_versions", id + "#4", "number", "renumbered"],
      ["review_marks", pin, "addressed_version", "version_missing"], ["review_marks", pin, "addressed_entry", "version_missing"]]);
    const review = await read("/w/gap.html");
    expect(review.versions.map(({ number, edits }) => [number, edits.map((edit) => edit.after)])).toEqual([[1, []], [2, ["B"]], [3, ["C"]], [4, []]]);
    expect(review.marks[0]).toMatchObject({ number: 2, version: 3, kept_version: 4 });
    expect(nexus.rows("review_sends")).toMatchObject([{ version_number: 3 }]);
  });

  it("join two former names of one file, the one changed last at the end", async () => {
    const former = formerReviews();
    const newer = former.file("/w/a.html", { disk_stamp: "newer", sidecar_hash: "a".repeat(64), highest_mark_number: 2 });
    newer.version(1, "shared", [], { created_at: 5000, updated_at: 5000 });
    newer.version(2, "shared", [["k", "1", "2"]], { created_at: 5001, updated_at: 5001 });
    const older = former.file("/w/b.html", { disk_stamp: "older", sidecar_hash: "b".repeat(64), highest_mark_number: 4 });
    older.version(1, "shared");
    older.version(2, "shared", [["k", "1", "3"]]);
    const [first, second] = [newer.pin(1, 2), older.pin(1, 2)];
    older.suggestion("SUG-2", sha("shared"));
    const fileId = idOf("one file");
    const { client, result, nexus } = await written(former, new Map([["/w/a.html", fileId], ["/w/b.html", fileId]]));
    const review = await client.read({ fileId, projectId: null });
    expect(review.versions.map(({ number, edits }) => [number, edits[0]?.after])).toEqual([[1, undefined], [2, "3"], [3, undefined], [4, "2"]]);
    expect(review.marks.map(({ number, version, thread }) => [number, version, thread.id])).toEqual([[1, 2, second], [5, 4, first]]);
    expect(review.suggestions).toHaveLength(1);
    expect(nexus.rows("review_files")).toMatchObject([{ disk_stamp: "newer", former_mark_numbers: 6 }]);
    expect(result.exportNotes).toEqual([{ fileId, hashes: ["b".repeat(64), "a".repeat(64)] }]);
    expect(reasons(result)).toEqual([["review_versions", fileId + "#3", "number", "renumbered"], ["review_versions", fileId + "#4", "number", "renumbered"], ["review_marks", first, "number", "renumbered"]]);
  });

  it("give a pin that cannot be rebuilt to the whole file, with its words, and never bring a removed one back", async () => {
    const former = formerReviews();
    const file = former.file("/w/pins.html");
    file.version(1, "one");
    file.version(2, "two");
    const pins = [file.pin(1, 9), file.pin(2, 1, { subject: { contentHash: "9".repeat(64) } }), file.pin(3, 1, { subject: { rect: [0.9, 0.9, 0.9, 0.9] } }),
      file.pin(4, 1, { mark: null }), file.pin(5, 1, { subject: { number: 8 } })];
    const removed = [file.pin(6, 1, { mark: { hidden: 1 } }), file.pin(7, 9, { mark: { hidden: 1 }, subject: { rect: null } })];
    former.tables.review_send_versions.push({ thread_id: pins[2], entry_number: 1, version: 2, source_hash: sha("two") });
    const { read, result, nexus } = await written(former);
    expect(pins.map((id) => result.places.get(id))).toEqual(["version_missing", "version_changed", "place_invalid", "mark_missing", "place_invalid"]
      .map((reason) => ({ kind: "whole_file", quote: "the old words", reason })));
    expect(removed.map((id) => result.places.get(id)?.kind)).toEqual(["pin", "pin"]);
    expect((await read("/w/pins.html")).marks).toEqual([]);
    expect(nexus.rows("review_marks").map((row) => [row.thread_id, row.hidden])).toEqual(removed.map((id) => [id, 1]));
    expect(nexus.rows("review_sends")).toMatchObject([{ thread_id: pins[2], version_number: 2 }]);
    expect(nexus.rows("comment_entries")).toHaveLength(7);
    expect(nexus.rows("review_files")).toMatchObject([{ former_mark_numbers: 7 }]);
  });

  it("keep a discussion on its own file when its old pin points to another one with the very same bytes", async () => {
    const former = formerReviews();
    const mine = former.file("/w/mine.html"), other = former.file("/w/other.html");
    for (const file of [mine, other]) file.version(1, "same bytes");
    const [stray, right, theirs] = [mine.pin(1, 1), mine.pin(2, 1), other.pin(3, 1)];
    former.tables.review_marks.find((row) => row.thread_id === stray)!.path = "/w/other.html";
    former.tables.review_send_versions.push(...[stray, right].map((thread_id) => ({ thread_id, entry_number: 1, version: 1, source_hash: sha("same bytes") })));
    mine.suggestion("across", sha("same bytes"), { thread_id: theirs });
    mine.suggestion("own", sha("same bytes"), { thread_id: right });
    const { result, nexus, opened, read } = await written(former);
    expect(result.places.get(stray)).toEqual({ kind: "whole_file", quote: "the old words", reason: "other_file" });
    expect(reasons(result)).toEqual([["review_marks", stray, null, "other_file"], ["review_send_versions", stray + "#1", null, "other_file"],
      ["review_suggestions", "across", "thread_id", "other_file"]]);
    expect(opened.get(stray)).toMatchObject({ kind: "file", subject: { path: "/w/mine.html", anchor: "the old words" } });
    expect(nexus.rows("review_sends").map((row) => row.thread_id)).toEqual([right]);
    expect((await read("/w/mine.html")).suggestions.map((item) => [item.id, item.thread_id])).toEqual([["across", null], ["own", right]]);
    for (const [path, pin, number] of [["/w/mine.html", right, 2], ["/w/other.html", theirs, 3]] as const) {
      expect((await read(path)).marks.map(({ thread, number }) => [thread.id, number])).toEqual([[pin, number]]);
    }
  });

  it("keep a pin whose old row and discussion use two names of one file", async () => {
    const former = formerReviews();
    const file = former.file("/w/name.html");
    file.version(1, "one");
    const pin = file.pin(1, 1);
    former.tables.review_send_versions.push({ thread_id: pin, entry_number: 1, version: 1, source_hash: null });
    file.suggestion("own", sha("one"), { thread_id: pin });
    former.tables.comment_threads[0].subject_key = "/w/link.html";
    const fileId = idOf("one file");
    const { result, opened, nexus } = await written(former, new Map([["/w/name.html", fileId], ["/w/link.html", fileId]]));
    expect(result.leftBehind).toEqual([]);
    expect(opened.get(pin)).toMatchObject({ kind: "file_mark", subject: { fileId, version: 1, number: 1 } });
    expect([nexus.rows("review_sends").length, nexus.rows("review_suggestions")[0].thread_id]).toEqual([1, pin]);
  });

  it("list what the new tables refuse and lose nothing else", async () => {
    const former = formerReviews();
    const file = former.file("/w/odd.html", { disk_stamp: "" });
    file.version(1, "one", [], { author: "x".repeat(130), kind: "strange", summary: "s".repeat(600), merged_count: null, updated_at: null });
    file.version(2, "one", [["a", "same", "same"], ["b", "1", "2"]]);
    file.version(3, "two", [], { edits: "{broken" });
    const pin = file.pin(1, 1);
    former.tables.review_send_versions.push({ thread_id: pin, entry_number: 1, version: 1, source_hash: "f".repeat(64) }, { thread_id: pin, entry_number: 5, version: 1, source_hash: null });
    file.suggestion("fine", sha("one"), { thread_id: "deleted" });
    file.suggestion("base", "no hash");
    file.suggestion("large", sha("one"), { payload_json: JSON.stringify({ text: "x".repeat(600_000) }) });
    const { read, result } = await written(former);
    const id = idOf("/w/odd.html");
    expect(reasons(result)).toEqual([
      ["review_versions", id + "#1", "kind", "value_not_allowed"], ["review_versions", id + "#1", "author", "value_not_allowed"], ["review_versions", id + "#1", "summary", "value_not_allowed"],
      ["review_versions", id + "#2", "edits", "value_not_allowed"], ["review_versions", id + "#3", "edits", "unreadable"], ["review_documents", id, "disk_stamp", "value_not_allowed"],
      ["review_send_versions", pin + "#1", null, "version_changed"], ["review_send_versions", pin + "#5", null, "comment_missing"],
      ["review_suggestions", "fine", "thread_id", "discussion_missing"], ["review_suggestions", "base", "base_hash", "value_not_allowed"], ["review_suggestions", "large", "payload_json", "value_not_allowed"]]);
    const review = await read("/w/odd.html");
    expect(review.versions.map(({ edits }) => edits.length)).toEqual([0, 1, 0]);
    expect(review.marks).toHaveLength(1);
    expect(review.suggestions.map((item) => [item.id, item.thread_id])).toEqual([["fine", null]]);
    expect(JSON.stringify(result.leftBehind)).not.toMatch(/odd|old words|xxx/);
  });

  it("stop at a file without an ID and at contents that nobody checked, without naming the file", async () => {
    const former = formerReviews();
    former.file("/w/one.html").version(1, "one");
    former.file("/w/private.html").version(1, "two");
    former.tables.review_documents.pop();
    await expect(copied(former)).rejects.toThrow("No file ID for review_versions row 2 of the snapshot");
    expect(() => reviewRowsForCopy({ tables: former.tables, fileIds: new Map(former.tables.review_versions.map((row) => [String(row.path), idOf(String(row.path))])), contents: new Map() }))
      .toThrow("was not checked");
  });

  it("give the same rows again, so that a copy that was interrupted anywhere goes on", async () => {
    const former = formerReviews();
    for (let n = 0; n < 12; n++) {
      const file = former.file(`/w/${n}.html`);
      for (let v = 1; v <= 6; v++) file.version(v, v < 4 ? "a" + n : "b" + n, v % 3 ? [["k" + v, "1", "2"], ["z", "1", String(v)]] : []);
      file.pin(1, 2);
    }
    const ids = idsOf(former), result = await copied(former);
    // Neither the order of the IDs nor of the rows matters.
    const turned = { ...former.tables, review_versions: [...former.tables.review_versions].reverse(), review_documents: [...former.tables.review_documents].reverse() };
    const again = reviewRowsForCopy({ tables: turned, fileIds: new Map([...ids].reverse()), contents: await checkContents(turned.review_versions, former.read, nothing) });
    expect(again).toEqual(result);
    const whole = reviewStore(null);
    const count = await writeCopy(whole.client().store, former.tables, ids, result);
    const keys: Record<string, string[]> = { review_versions: ["file_id", "version_number"], review_text_edits: ["file_id", "version_number", "ordinal"], review_marks: ["thread_id"], comment_threads: ["id"], comment_entries: ["id"] };
    for (const upTo of [1, 40, 101, count - 1, count]) {
      const world = reviewStore(null);
      await writeCopy(world.client().store, former.tables, ids, result, { upTo });
      const key = (table: string, row: LensRow) => (keys[table] ?? ["file_id"]).map((name) => row[name]).join("#");
      const there = new Map(["file_identities", "review_files", ...Object.keys(keys)].map((table) => [table, new Set(world.nexus.rows(table).map((row) => key(table, row as LensRow)))]));
      expect(await writeCopy(world.client().store, former.tables, ids, again, { has: (table, row) => !!there.get(table)?.has(key(table, row)) })).toBe(count - upTo);
      for (const table of ["review_files", ...Object.keys(keys)]) expect(world.nexus.rows(table)).toEqual(whole.nexus.rows(table));
    }
  });
});

describe("the contents of the former store", () => {
  it("are read once, checked and kept under their hash alone, and the old folder stays as it is", async () => {
    const { folder } = reviewStore();
    const old = path.join(folder, "blobs"), versions = path.join(folder, "versions");
    mkdirSync(old);
    const add = (text: string, ending: string, bytes = text) => { writeFileSync(path.join(old, sha(text) + ending), bytes); return sha(text); };
    const rows = [["/a.PDF", add("one", ".pdf")], ["/b.html", add("two", ".html")], ["/c.html", sha("two")], ["/d.html", add("three", ".html", "wrong")], ["/e.png", sha("gone")],
      ["/f.png", add("five", ".pdf")], ["/g.png", sha("linked")]].map(([path, blob]) => ({ path, blob }));
    writeFileSync(path.join(folder, "target"), "linked");
    symlinkSync(path.join(folder, "target"), path.join(old, sha("linked") + ".png"));
    const before = readdirSync(old).map((name) => [name, readFileSync(path.join(old, name), "utf8")]);
    const reads: string[] = [], read = formerVersionFiles(old);
    const counted = (at: string, hash: string) => { reads.push(at); return read(at, hash); };
    const checked = await checkContents(rows, counted, versionFiles(versions).publish);
    expect(Object.fromEntries(checked)).toEqual({ [sha("one")]: 3, [sha("two")]: 3, [sha("three")]: "content_damaged", [sha("gone")]: "content_missing", [sha("five")]: "content_missing",
      [sha("linked")]: "content_damaged" });
    expect(reads).not.toContain("/c.html");
    expect(readdirSync(versions).sort()).toEqual([sha("one"), sha("two")].sort());
    expect(await versionFiles(versions).read(sha("one"), 3)).toEqual(new TextEncoder().encode("one"));
    expect(readdirSync(old).map((name) => [name, readFileSync(path.join(old, name), "utf8")])).toEqual(before);
    // Under the lock only what is new, or was not right, is looked at.
    reads.length = 0;
    add("six", ".html");
    await checkContents([...rows, { path: "/h.html", blob: sha("six") }], counted, versionFiles(versions).publish, checked);
    expect(reads).toEqual(["/d.html", "/e.png", "/f.png", "/g.png", "/h.html"]);
    expect(checked.get(sha("six"))).toBe(3);
  });
});
