// @vitest-environment node
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { discussionAuthor } from "./discussionAuthor";

let home: string;
let db: DatabaseSync;
const id = "h_" + "a".repeat(32);
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "lens-author-"));
  db = new DatabaseSync(join(home, "nexus.db"));
  db.exec(`CREATE TABLE identities_directory_v1(agent_id, name, tier, status);
    CREATE TABLE identities_metadata_v1(agent_id, metadata_json);`);
});
afterEach(() => { db.close(); rmSync(home, { recursive: true, force: true }); });
const person = (agent: string, name: string | null, tier: string, role?: string, status = "active") => {
  db.prepare("INSERT INTO identities_directory_v1 VALUES (?, ?, ?, ?)").run(agent, name, tier, status);
  if (role) db.prepare("INSERT INTO identities_metadata_v1 VALUES (?, ?)").run(agent, JSON.stringify({ role }));
};

it("knows the person of a fresh Nexus, which says admin and gives no role", async () => {
  person("a_agent", "operator", "admin");
  person(id, "Owner", "admin");
  expect(await discussionAuthor(home)).toEqual({ id, name: "Owner" });
  db.exec("UPDATE identities_directory_v1 SET name = 'After' WHERE name = 'Owner'");
  expect(await discussionAuthor(home)).toEqual({ id, name: "After" });
});

it("knows an admin whose role is said, and an owner before every admin", async () => {
  person(id, "Owner", "admin", "admin");
  expect(await discussionAuthor(home)).toMatchObject({ id });
  const owner = "h_" + "b".repeat(32);
  person(owner, null, "admin", "owner");
  expect(await discussionAuthor(home)).toEqual({ id: owner, name: null });
});

it("never takes an invited person, an agent or a person who has left for the one at this computer", async () => {
  person("h_member", "Member", "admin", "member");
  person("h_guest", "Guest", "agent");
  person("h_left", "Left", "admin", undefined, "revoked");
  person("a_agent", "Agent", "admin", "owner");
  await expect(discussionAuthor(home)).rejects.toMatchObject({ kind: "person_unknown", message: expect.stringContaining("no owner or admin") });
});

it("chooses nobody when there is more than one", async () => {
  person(id, "Owner", "admin");
  person("h_" + "c".repeat(32), "Extra", "admin");
  await expect(discussionAuthor(home)).rejects.toMatchObject({ kind: "person_unknown", message: expect.stringContaining("more than one admin") });
  person("h_" + "d".repeat(32), "One", "admin", "owner");
  person("h_" + "e".repeat(32), "Two", "admin", "owner");
  await expect(discussionAuthor(home)).rejects.toMatchObject({ kind: "person_unknown", message: expect.stringContaining("more than one owner") });
});
