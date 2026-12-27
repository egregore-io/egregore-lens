import { join } from "node:path";
import { LensStoreError } from "@/threads/storage/transport";

const unsure = (found: string) => new LensStoreError("person_unknown",
  `Comments need to know who you are, and Nexus has ${found}. Nothing was written in your name.`);

/**
 * The person at this computer: the one owner of its Nexus, or its one admin while nobody is named as owner. By ID, from
 * the views that the Gateway uses too. An invited person has another role and is never taken for the owner.
 */
export async function discussionAuthor(home: string): Promise<{ id: string; name: string | null }> {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(join(home, "nexus.db"), { readOnly: true });
  try {
    const people = db.prepare(`SELECT d.agent_id, d.name, d.tier, m.metadata_json
      FROM identities_directory_v1 d
      LEFT JOIN identities_metadata_v1 m ON m.agent_id = d.agent_id
      WHERE d.agent_id GLOB 'h_*' AND d.status = 'active'`).all().map(row => ({
        id: String(row.agent_id), name: typeof row.name === "string" && row.name.trim() ? row.name.trim() : null, tier: row.tier,
        role: row.metadata_json == null ? undefined : JSON.parse(String(row.metadata_json)).role }));
    const owners = people.filter(({ role, tier }) => role === "owner" || (role == null && tier === "owner"));
    const admins = people.filter(({ role, tier }) => (role == null || role === "admin") && tier === "admin");
    const found = owners.length ? owners : admins;
    if (!found.length) throw unsure("no owner or admin for this computer yet");
    if (found.length > 1) throw unsure("more than one " + (owners.length ? "owner" : "admin"));
    return { id: found[0].id, name: found[0].name };
  } finally {
    db.close();
  }
}
