import { describe, expect, it, vi } from "vitest";
import { childAddress } from "./entryAddress";
import { decisionSummaryCommands } from "./decisionSummaries";
import type { LensRow, LensStoreTransport } from "./storage/transport";

function thread(id: string, key: string, created = 2, state = "open") {
  return { id, subject_key: key, subject_kind: "decision", subject_version: 1, project_id: "p", state, created_at: created };
}
function entry(id: string, thread_id: string, created_at: number) {
  return { id, thread_id, created_at, number: 1, kind: "note", author_type: "user", author_id: "u", author_label: "User",
    source: "local_user", relay_provider_id: null, relay_message_id: null, body: "😃".repeat(161), metadata_json: null,
    reply_to_entry_id: null, reply_capability_id: null };
}
function fixture(headers: LensRow[], entries: LensRow[] = []) {
  const numbered = headers.map((row, i) => ({ ...row, ref_number: i + 1 }));
  const addressed = entries.map((row, i) => ({
    address: childAddress("TH-" + (headers.findIndex(h => h.id === row.thread_id) + 1), i + 1), ...row,
  }));
  const tables: Record<string, LensRow[]> = { comment_threads: numbered, comment_entries: addressed };
  const guard = { visit: 1 as number | null, seq: 1 };
  const read = vi.fn<LensStoreTransport["read"]>(async ({ table, columns, filter, orderBy, offset = 0, limit = 0 }) => {
    let rows = tables[table].filter(row => filter?.every(({ col, op, value }) =>
      op === "eq" ? row[col] === value : Array.isArray(value) && value.length <= 256 && value.includes(row[col])));
    if (orderBy?.[0]?.col === "insertion_order" && orderBy[0].dir === "desc") rows.reverse();
    if (columns) rows = rows.map(row => Object.fromEntries(columns.map(col => [col, row[col]])));
    return { rows: rows.slice(offset, offset + limit), truncated: rows.length > offset + limit,
      revision: 1, seq: guard.seq, bootEpoch: "boot", elapsedMs: 1 };
  });
  const keys = [...new Set(headers.map(row => String(row.subject_key)))].filter(key => key !== "gone");
  const listDecisions = vi.fn(async ({ cursor, limit }: { cursor?: string; limit: number }) => {
    const start = Number(cursor ?? 0);
    return { has_more: start + limit < keys.length, next_cursor: String(start + limit),
      decisions: keys.slice(start, start + limit).map(id => ({ id, ref: "D-" + id, title: "Question " + id,
        state: "open" as const, project_id: "p", revision: 1 })) };
  });
  return { read, guard, listDecisions, ...decisionSummaryCommands({ read }, { generation: () => guard.visit, actionItems: { listDecisions } }) };
}

describe("shared decision summaries", () => {
  it("counts closed entries, orders previews by append, and keeps the requested order", async () => {
    const api = fixture([thread("a", "1"), thread("b", "1", 4, "closed"), thread("c", "2"), thread("d", "gone")],
      [entry("first", "a", 5), entry("last", "b", 3)]);
    const page = await api.listDecisionSummaries(["2", "gone", "1", "missing", "2"]);
    expect(page.summaries).toMatchObject([
      { decision_id: "2", count: 0, only_thread: { id: "c", created_at: 2000 }, latest: null, state: "open" },
      { decision_id: "1", ref: "D-1", title: "Question 1", count: 2, open_threads: 1, state: "closed",
        only_thread: null, latest: { id: "last", address: "TH-2:002", created_at: 3000, preview: "😃".repeat(160), author: { label: "User" } } },
    ]);
    expect(api.read).toHaveBeenCalledTimes(3);
    expect(api.read.mock.calls[1][0].columns).not.toContain("body");
  });

  it("orders project results by activity, including empty threads, and caps discussed decisions", async () => {
    const headers = Array.from({ length: 201 }, (_, i) => thread("t" + i, String(i), i));
    const api = fixture(headers, [entry("a", "t1", 500), entry("b", "t1", 3)]);
    const page = await api.listProjectDecisionSummaries("p");
    expect(page.has_more).toBe(true);
    expect(page.summaries).toHaveLength(200);
    expect(page.summaries.slice(0, 2).map(row => row.decision_id)).toEqual(["1", "200"]);
    expect(api.listDecisions).toHaveBeenCalledTimes(3);
  });

  it("compares the last entries across multiple thread batches", async () => {
    const api = fixture(Array.from({ length: 257 }, (_, i) => thread("thread-" + i, "1")),
      [entry("a", "thread-0", 5), entry("b", "thread-256", 3)]);
    expect((await api.listDecisionSummaries(["1"])).summaries[0]).toMatchObject({ count: 2, latest: { id: "b" } });
  });

  it("rejects mixed snapshots, revoked Board access and oversized batches", async () => {
    const api = fixture([thread("a", "1")]);
    const pending = api.listDecisionSummaries(["1"]);
    api.guard.seq++;
    await expect(pending).rejects.toMatchObject({ kind: "conflict" });
    const revoked = api.listDecisionSummaries(["1"]);
    api.guard.visit = null;
    await expect(revoked).rejects.toMatchObject({ kind: "forbidden" });
    await expect(api.listDecisionSummaries(Array(201).fill("d"))).rejects.toMatchObject({ kind: "invalid_params" });
  });
});
