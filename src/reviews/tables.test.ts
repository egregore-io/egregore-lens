import { readFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";

const tables = (name: string) => readFileSync(path.resolve(__dirname, "../../storage/sqlite", name), "utf8");

it("the review tables apply right after the Threads tables, and both once more on every start", () => {
  const db = new DatabaseSync(":memory:");
  for (let start = 0; start < 2; start++) {
    db.exec("BEGIN IMMEDIATE");
    db.exec(tables("threads.sql"));
    db.exec(tables("reviews.sql"));
    db.exec("COMMIT");
  }
  const names = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'review%' ORDER BY name").all().map((row) => row.name);
  expect(names).toEqual(["review_answers", "review_files", "review_marks", "review_returns", "review_sends", "review_suggestions", "review_text_edits", "review_versions"]);
  expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
});

it("a version saved several times in a former store comes in with its count, and still only after the newest one", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(tables("threads.sql") + tables("reviews.sql"));
  const fileId = "file_" + "1".repeat(32), hash = "a".repeat(64);
  db.prepare("INSERT INTO file_identities VALUES (?, NULL, '/a.pdf', '/a.pdf', 1)").run(fileId);
  db.prepare("INSERT INTO review_files (file_id, disk_sha256, disk_stamp, updated_at) VALUES (?, ?, 's', 1)").run(fileId, hash);
  const add = (number: number, merged: number, kind = "manual") => () => db.prepare(`INSERT INTO review_versions VALUES
    (?, ?, ?, ?, 1, 'application/pdf', 'local_cas', ?, 1, 'You', ?, '', ?, 1, 1)`).run(fileId, number, hash, hash, hash, kind, merged);
  add(1, 1, "initial")();
  add(2, 7)();
  expect(db.prepare("SELECT version_number, merged_count FROM review_versions ORDER BY version_number").all())
    .toEqual([{ version_number: 1, merged_count: 1 }, { version_number: 2, merged_count: 7 }]);
  for (const number of [1, 2, 4]) expect(add(number, 1)).toThrow("a review version is added after the newest one");
  expect(add(3, 0)).toThrow("CHECK constraint failed");
  expect(() => db.exec("UPDATE review_versions SET merged_count = 9 WHERE version_number = 2")).toThrow("does not change");
  expect(() => db.exec("UPDATE review_versions SET merged_count = 2 WHERE version_number = 1")).toThrow("does not change");
  expect(() => db.exec("DELETE FROM review_versions")).toThrow("review versions are kept");
});
