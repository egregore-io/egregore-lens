import { describe, expect, it, vi } from "vitest";
import { replyTarget } from "./replyTarget";
import type { LensRow, LensStoreTransport } from "./transport";

const thread = { id: "thread", project_id: "p" };
const sender = { providerId: "lens.nexus", integrationId: "agents", kind: "nexus-agent", source: "gw", senderId: "alice", outbound: new Set(["outbound-1", "m257"]) };
const link = { id: "link", project_id: "p", kind: sender.kind, source: sender.source, target_id: sender.senderId,
  provider_id: sender.providerId, integration_id: sender.integrationId };
const linked = { id: "s1", entry_id: "e1", source: "gw", project_id: "p", kind: sender.kind, target_id: "alice",
  link_id: "link", agent_id: null, label: "Alice", admitted_at: 12.345 };
const direct = { ...linked, id: "s2", entry_id: "e2", kind: "direct-agent:lens.nexus", project_id: "", agent_id: "alice",
  target_id: '["alice", null]', link_id: null, label: "Roster" };
const accepted = { entry_recipient_id: "s1", number: 1, state: "accepted_by_bus", provider_id: "lens.nexus", message_id: "outbound-1" };
const linkedResult = { entryId: "e1", snapshotId: "s1", label: "Alice" };
const directResult = { entryId: "e2", snapshotId: "s2", label: "Roster" };

function fixture(count = 2) {
  const tables: Record<string, LensRow[]> = {
    comment_entries: Array.from({ length: count }, (_, i) => ({ thread_id: "thread", id: "e" + (i + 1), number: i + 1 })),
    comment_entry_recipients: [linked],
    comment_entry_receipts: [accepted],
  };
  const read = vi.fn<LensStoreTransport["read"]>(async ({ subject, table, orderBy, filter, offset = 0, limit = 2000 }) => {
    expect(subject).toBe("scope");
    const rows = tables[table].filter(row => filter?.every(({ col, op, value }) => {
      if (op === "eq") return row[col] === value;
      if (op === "lt") return Number(row[col]) < Number(value);
      if (op === "in" && Array.isArray(value)) {
        expect(value.length).toBeLessThanOrEqual(256);
        return value.includes(row[col]);
      }
      throw Error("unexpected filter");
    }));
    if (table === "comment_entries") {
      expect(orderBy).toEqual([{ col: "number", dir: "desc" }]);
      rows.sort((a, b) => Number(b.number) - Number(a.number));
    }
    return { rows: rows.slice(offset, offset + limit), truncated: offset + limit < rows.length,
      revision: 2, bootEpoch: "b", seq: 3, elapsedMs: 0 };
  });
  const target = (links: Parameters<typeof replyTarget>[4] = [link], from = sender, scope: Parameters<typeof replyTarget>[2] = thread) =>
    replyTarget({ read }, "scope", scope, from, links);
  return { tables, read, target };
}

describe("accepted send for a gateway reply", () => {
  it("matches an old local send only through its discovered Gateway address", async () => {
    const { tables, read } = fixture();
    const localGateway = "http://127.0.0.1:47000";
    tables.comment_entry_recipients = [{ ...linked, source: localGateway }];
    const from = { ...sender, source: "bridge://local", localGateway };
    const lookup = (address: string | null) => replyTarget({ read }, "scope", thread,
      { ...from, localGateway: address }, [{ ...link, source: from.source }]);
    expect(await lookup(localGateway)).toEqual(linkedResult);
    expect(await lookup(null)).toBeNull();
    expect(await lookup("http://127.0.0.1:47001")).toBeNull();
  });

  it("prefers the newest accepted linked entry across pages over a newer direct send and a later failed attempt", async () => {
    const { tables, target } = fixture(520);
    tables.comment_entry_recipients.push({ ...direct, entry_id: "e520" }, { ...linked, id: "s3", entry_id: "e3", label: "Third" });
    tables.comment_entry_receipts.push({ ...accepted, entry_recipient_id: "s2" }, { ...accepted, entry_recipient_id: "s3" },
      { ...accepted, entry_recipient_id: "s3", number: 2, state: "failed" });
    expect(await target()).toEqual({ entryId: "e3", snapshotId: "s3", label: "Third" });
    expect(await target([])).toEqual({ ...directResult, entryId: "e520" });
  });

  it("never joins a different thread, source, project, sender or integration", async () => {
    const { target, tables } = fixture();
    expect(await target()).toEqual(linkedResult);
    for (const patch of [{ integrationId: "other" }, { kind: "else" }, { senderId: "Alice" }, { source: "other" },
      { providerId: "other" }, { integrationId: "" }]) expect(await target([link], { ...sender, ...patch })).toBeNull();
    for (const patch of [{ provider_id: null }, { integration_id: null }, { project_id: "other" },
      { target_id: "someone" }, { source: null }, { kind: "other" }]) expect(await target([{ ...link, ...patch }])).toBeNull();
    expect(await target([link], sender, { ...thread, project_id: "other" })).toBeNull();
    expect(await target([link], sender, { ...thread, id: "other" })).toBeNull();
    for (const patch of [{ agent_id: "other" }, { target_id: "other" }, { source: "other" },
      { project_id: "other" }]) {
      tables.comment_entry_recipients = [{ ...linked, ...patch }];
      expect(await target()).toBeNull();
    }
  });

  it("ignores historical DMs before admission on reused refs, including direct and linked sends", async () => {
    const { tables, target } = fixture();
    tables.comment_entry_recipients.push(direct);
    tables.comment_entry_receipts.push({ ...accepted, entry_recipient_id: "s2" });
    expect(await target([link], { ...sender, outbound: new Set(["different"]) })).toBeNull();
    expect(await target()).toEqual(linkedResult);
    expect(await target([])).toEqual(directResult);
    tables.comment_entry_recipients = [{ ...linked, admitted_at: 99999 }, { ...direct, admitted_at: 99999 }];
    expect(await target()).toEqual(linkedResult);
  });

  it("allows relinking the same stable target without treating a reused link id as proof", async () => {
    const { target } = fixture();
    expect(await target([])).toBeNull();
    expect(await target([{ ...link, id: "replacement" }])).toEqual(linkedResult);
    expect(await target([{ ...link, id: "replacement", target_id: "someone" }])).toBeNull();
    expect(await target([{ ...link, target_id: "someone" }])).toBeNull();
  });

  it("supports legacy unstamped links and missing snapshot labels but never guesses between duplicate links", async () => {
    const { tables, target } = fixture();
    tables.comment_entry_recipients = [{ ...linked, label: null, link_id: null }];
    const legacy = { ...link, provider_id: null, integration_id: null };
    expect(await target([legacy])).toEqual({ ...linkedResult, label: "alice" });
    expect(await target([legacy, { ...legacy, id: "duplicate" }])).toBeNull();
    expect(await target([])).toBeNull();
  });

  it.each(["direct-agent:lens.nexus", "file-owner:lens.nexus"])("binds %s on a projectless thread to its exact roster endpoint", async kind => {
    const { tables, target } = fixture();
    const scope = { ...thread, project_id: null };
    tables.comment_entry_receipts = [{ ...accepted, entry_recipient_id: "s2" }];
    for (const target_id of ['["alice", null]', '["alice","node"]']) {
      tables.comment_entry_recipients = [{ ...direct, kind, target_id }];
      expect(await target([], sender, scope)).toEqual(directResult);
    }
    for (const patch of [{ source: "other" }, { agent_id: "other" }, { kind: "file-owner:other" },
      { target_id: '["other",null]' }, { target_id: "broken" }, { target_id: '["alice",{}]' }, { project_id: "p" }]) {
      tables.comment_entry_recipients = [{ ...direct, kind, ...patch }];
      expect(await target([], sender, scope)).toBeNull();
    }
  });

  it("requires a matching provider acceptance with a message id, regardless of later attempts", async () => {
    const { tables, target } = fixture();
    for (const patch of [{ state: "unknown" }, { state: "not_sent" }, { message_id: null }, { provider_id: "other" },
      { entry_recipient_id: "other" }]) {
      tables.comment_entry_receipts = [{ ...accepted, ...patch }];
      expect(await target()).toBeNull();
    }
    tables.comment_entry_receipts.push({ ...accepted, number: 3, state: "unknown" }, accepted);
    expect(await target()).toEqual(linkedResult);
  });

  it("reads every page of snapshots and receipts in the entry window", async () => {
    const { tables, target } = fixture();
    const extras = Array.from({ length: 258 }, (_, i) => ({ ...linked, id: "s-" + i, target_id: "other-" + i }));
    tables.comment_entry_recipients.unshift(...extras);
    tables.comment_entry_receipts = Array.from({ length: 258 }, (_, i) =>
      ({ ...accepted, number: i + 1, message_id: "m" + i }));
    expect(await target()).toEqual(linkedResult);
  });

  it("propagates stale reads and refuses incomplete pages", async () => {
    const { read, target } = fixture();
    read.mockRejectedValueOnce(Error("source changed"));
    await expect(target()).rejects.toThrow("source changed");
    read.mockResolvedValueOnce({ rows: [], truncated: true, revision: 2, seq: 3, bootEpoch: "b", elapsedMs: 0 });
    await expect(target()).rejects.toThrow();
  });
});
