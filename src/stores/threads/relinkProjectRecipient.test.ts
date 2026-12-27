import { expect, it } from "vitest";
import { guardedStore } from "./__tests__/guardedStore";
import { relinkProjectRecipient } from "./relinkProjectRecipient";

const former = { project_id: "p", kind: "agent", source: "local", target_id: "old" };
const next = { ...former, target_id: "new" };
const file = "file_" + "a".repeat(32);
const members = "comment_thread_recipients";

async function setup() {
  const db = guardedStore();
  const store = db.client("operator");
  const member = (id: string, thread_id: string) => ({ ...former, id, thread_id, added_at: 1, removed_at: null });
  await store.batch({ subject: "file:" + file, expectedRevision: 0, mutationId: crypto.randomUUID(), operations: [
    { op: "insert", table: "file_identities", row: { file_id: file, project_id: "p", path: "/notes", location: "/notes", revision: 1 } },
    { op: "insert", table: "file_owners", row: { file_id: file, owner_kind: "agent", owner_id: "Ada", owner_label: "Ada",
      project_id: "p", recipient_kind: "agent", recipient_source: "local", recipient_target_id: "old", updated_at: 1 } },
    { op: "insert", table: "comment_threads", rows: ["a", "b", "c"].map((id, i) => ({
      id, ref_number: i + 1, subject_kind: i === 1 ? "task" : "file_range", subject_key: i === 1 ? "ticket" : file,
      project_id: "p", subject_version: 1, subject_json: "{}", created_at: 1, state: i === 2 ? "closed" : "open",
      closed_at: i === 2 ? 2 : null })) },
    { op: "insert", table: members, rows: [member("a1", "a"), member("b1", "b"), member("c1", "c"),
      { ...member("b2", "b"), ...next }, { ...member("other", "a"), project_id: "q" },
      { ...member("remote", "a"), source: "remote" }, { ...member("gone", "a"), removed_at: 2 }] },
  ] });
  return { db, store, run: () => relinkProjectRecipient(store, former, next) };
}

it("moves only the exact owner and open memberships, and reuses an active replacement", async () => {
  const { db, run } = await setup();
  await run();
  expect(db.rows("file_owners")[0]).toMatchObject({ owner_id: "Ada", recipient_target_id: "new" });
  const rows = db.rows(members);
  expect(rows.filter(r => r.removed_at === null).map(r => [r.thread_id, r.target_id])).toEqual([
    ["c", "old"], ["b", "new"], ["a", "old"], ["a", "old"], ["a", "new"]]);
  expect(rows.find(r => r.id === "gone")?.removed_at).toBe(2);
  const writes = () => db.calls.filter(c => c.method === "batch").map(c => c.params.subject);
  expect(writes()).toEqual(["file:" + file, "file:" + file, JSON.stringify(["lens.action-board", "task", 1, "ticket"])]);
  await run();
  expect(writes()).toHaveLength(3);
});

it("follows an agent also in a discussion on what a plugin shows", async () => {
  const { db, store, run } = await setup();
  const key = '["p","acme.boards","one"]';
  await store.batch({ subject: "element:" + key, expectedRevision: 0, mutationId: crypto.randomUUID(), operations: [
    { op: "insert", table: "comment_threads", row: { id: "e", ref_number: 9, subject_kind: "element", subject_key: key, project_id: "p",
      subject_version: 1, subject_json: "{}", created_at: 1, state: "open", closed_at: null } },
    { op: "insert", table: members, row: { ...former, id: "e1", thread_id: "e", added_at: 1, removed_at: null } }] });
  await run();
  expect(db.rows(members).filter(r => r.thread_id === "e" && r.removed_at === null)).toMatchObject([{ target_id: "new" }]);
  expect(db.calls.filter(c => c.method === "batch").map(c => c.params.subject)).toContain("element:" + key);
});

it("resumes after a lost response without adding a second replacement", async () => {
  const { db, run } = await setup();
  db.next("batch", { after() { throw new Error("lost"); } });
  await expect(run()).rejects.toThrow();
  await run();
  expect(db.rows(members).filter(r => r.target_id === "new")).toHaveLength(2);
  expect(db.rows(members).find(r => r.id === "b1")?.removed_at).toEqual(expect.any(Number));
});

it("rejects a foreign link and preserves an owner changed concurrently", async () => {
  const { db, store, run } = await setup();
  await expect(relinkProjectRecipient(store, former, { ...next, source: "remote" })).rejects.toThrow();
  db.next("batch", { before: () => store.batch({ subject: "file:" + file, expectedRevision: 1, mutationId: crypto.randomUUID(),
    operations: [{ op: "update", table: "file_owners", set: { recipient_target_id: "chosen" },
      filter: [{ col: "file_id", op: "eq", value: file }] }] }) });
  await expect(run()).rejects.toMatchObject({ kind: "stale_revision" });
  expect(db.rows(members)[0].removed_at).toBeNull();
  await run();
  expect(db.rows("file_owners")[0].recipient_target_id).toBe("chosen");
});
