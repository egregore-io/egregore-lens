import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { formerReviews, openAll, sha } from "../reviews/__tests__/formerReviews";
import { checkContents, reviewRowsForCopy } from "../reviews/copyReviews";
import { guardedStore } from "../stores/threads/__tests__/guardedStore";
import { copyOpenDiscussions, prepareDiscussionFiles } from "./copyOpenDiscussions";

const tables = (name: string) => readFileSync(path.resolve(__dirname, "../../storage/sqlite", name), "utf8");

async function setup() {
  const former = formerReviews();
  const pinned = former.file("/w/pinned.html", { highest_mark_number: 5 });
  pinned.version(1, "one");
  pinned.version(2, "one", [["k", "1", "2"]], { merged_count: 3 });
  const pin = pinned.pin(1, 2, { entries: 2 }), lost = pinned.pin(2, 7);
  former.tables.review_send_versions.push(...[pin, lost].map((thread_id) => ({ thread_id, entry_number: 1, version: 1, source_hash: null })));
  former.file("/w/alone.html").version(1, "nobody spoke about it");
  // More than one answer can carry.
  for (let n = 0; n < 40; n++) pinned.suggestion("SUG-" + n, sha("one"), { payload_json: JSON.stringify({ pages: "x".repeat(500_000) }) });
  const snapshot = { version: 1, highWater: 9, tables: { ...former.tables, comment_thread_recipients: [], comment_superseded_snapshots: [], file_comment_anchors: [],
    comment_entry_recipients: [pin, lost].map((id) => ({ id: "to" + id, entry_id: id + "e1", origin: "thread", thread_recipient_id: "t" + id, project_id: "p", kind: "agent", source: "gw", target_id: "a", admitted_at: 1 })),
    comment_entry_receipts: [], file_comment_baselines: [] } };
  const { fileIds } = prepareDiscussionFiles(snapshot, "target");
  const contents = await checkContents(former.tables.review_versions, former.read, async () => undefined);
  const reviews = reviewRowsForCopy({ tables: snapshot.tables, fileIds, contents });
  const nexus = guardedStore(tables("threads.sql") + tables("reviews.sql"));
  const writes = () => nexus.calls.filter(({ method }) => method === "batch").length;
  const copy = (signal = new AbortController().signal, progress?: () => void) =>
    copyOpenDiscussions({ store: nexus.client("host"), snapshot, targetId: "target", reviews, signal, progress });
  return { nexus, writes, copy, pin, lost };
}

it("copies discussions and reviews in one go, and a second time writes nothing", async () => {
  const { nexus, writes, copy, pin, lost } = await setup();
  expect(await copy()).toMatchObject({ discussions: 2, entries: 3, unplaced: [{ ref: "TH-2", reason: "version_missing" }] });
  expect(nexus.rows("review_versions").map((row) => row.merged_count).sort()).toEqual([1, 1, 3]);
  expect(nexus.rows("review_marks").map((row) => row.thread_id)).toEqual([pin]);
  expect(nexus.rows("comment_threads").map((row) => [row.id, row.subject_kind])).toEqual([[pin, "file_mark"], [lost, "file"]]);
  expect(nexus.rows("file_comment_anchors")).toMatchObject([{ thread_id: lost, state: "drifted" }]);
  // Also the discussion of the whole file keeps the version it was sent with.
  expect(nexus.rows("review_sends").map((row) => row.thread_id)).toEqual([pin, lost]);
  expect(nexus.rows("review_suggestions")).toHaveLength(40);
  const opened = await openAll(nexus.client("host"), nexus.rows as Parameters<typeof openAll>[1]);
  expect([pin, lost].map((id) => [opened.get(id)?.kind, opened.get(id)?.bodies.length])).toEqual([["file_mark", 2], ["file", 1]]);
  const before = writes();
  await copy();
  expect(writes()).toBe(before);
});

it("goes on after it was stopped between any two writes", async () => {
  const whole = await setup();
  await whole.copy();
  for (let stop = 1; stop < 16; stop += 3) {
    const { nexus, writes, copy } = await setup();
    const control = new AbortController();
    await expect(copy(control.signal, () => { if (writes() === stop) control.abort(); })).rejects.toThrow();
    expect(writes()).toBe(stop);
    await copy();
    for (const table of ["review_files", "review_versions", "review_text_edits", "review_marks", "review_sends", "comment_threads", "comment_entries"]) {
      expect(nexus.rows(table)).toEqual(whole.nexus.rows(table));
    }
  }
});
