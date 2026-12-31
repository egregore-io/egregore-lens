// @vitest-environment node
import { unlinkSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { closeDesks, desk } from "./__tests__/desk";
import { PERSON } from "./__tests__/localNexus";

afterEach(closeDesks);

it.each([true, false])("lets the person's phone read and write on a fresh Nexus, in the person's name by ID, Gateway present %s", async present => {
  const { nexus, start, connected, onTicket } = await desk();
  if (!present) unlinkSync(join(nexus.home, "gateway.json"));
  const host = start();
  await connected(host);
  expect(await host.ownerId()).toBe(PERSON);
  const { thread, entry } = await host.asPhoneOwner(PERSON, () =>
    host.comments.openWithEntry!(onTicket(), {}, { requestId: crypto.randomUUID(), body: "From the phone" }));
  expect(entry.author).toMatchObject({ type: "user", id: PERSON });
  expect((await host.asPhoneOwner(PERSON, () => host.comments.listEntries(thread.id))).entries).toHaveLength(1);
}, 20_000);

it("refuses the phone in plain words when Nexus has two admins, and as soon as one of them left it works", async () => {
  const { nexus, start, connected, onTicket } = await desk();
  const other = "h_" + "2".repeat(32);
  nexus.person(other, "Rin", "admin");
  const host = start();
  await connected(host);
  await expect(host.ownerId()).rejects.toMatchObject({ kind: "person_unknown", message: expect.stringContaining("more than one admin") });
  await expect(host.asPhoneOwner(other, () => host.comments.openThread(onTicket()))).rejects.toMatchObject({ kind: "person_unknown" });
  expect(nexus.rows("comment_threads")).toEqual([]);
  nexus.db.prepare("UPDATE identities_directory_v1 SET status = 'revoked' WHERE agent_id = ?").run(other);
  expect(await host.ownerId()).toBe(PERSON);
}, 20_000);
