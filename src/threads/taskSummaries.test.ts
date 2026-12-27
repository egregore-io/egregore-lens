import { describe, expect, it, vi } from "vitest";
import { childAddress } from "./entryAddress";
import { taskSummaryCommands } from "./taskSummaries";
import type { LensRow, LensStoreTransport } from "./storage/transport";

function header(id: string, key: string, state = "open", project = "old") {
  return { id, subject_key: key, subject_kind: "task", subject_version: 1, project_id: project, state, created_at: 1.25 };
}

function entry(id: string, thread_id: string, created_at: number) {
  return { id, thread_id, created_at, kind: "reply", author_type: "agent", author_id: "writer", author_label: "Writer",
    source: "relay", relay_provider_id: "lens.nexus", relay_message_id: "m-" + id, body: "🪁".repeat(170),
    reply_to_entry_id: "question", reply_capability_id: null };
}

function fixture(headers: LensRow[], entries: LensRow[] = []) {
  const guard = { visit: 1 as number | null, seq: 8, epoch: "boot", deleted: new Set<string>() };
  const numbered = headers.map((row, i) => ({ ...row, ref_number: i + 1 }));
  const addressed = entries.map((row, i) => ({
    address: childAddress("TH-" + (headers.findIndex(h => h.id === row.thread_id) + 1), i + 1), ...row,
  }));
  const tables: Record<string, LensRow[]> = { comment_threads: numbered, comment_entries: addressed };
  const read = vi.fn<LensStoreTransport["read"]>(async ({ table, columns, filter, orderBy, offset = 0, limit = 0 }) => {
    let rows = tables[table].filter(row => filter?.every(({ col, op, value }) =>
      op === "eq" ? row[col] === value : op === "in" && Array.isArray(value) && value.length <= 256 && value.includes(row[col])));
    if (orderBy?.[0]?.col === "insertion_order" && orderBy[0].dir === "desc") rows.reverse();
    if (columns) rows = rows.map(row => Object.fromEntries(columns.map(col => [col, row[col]])));
    return { rows: rows.slice(offset, offset + limit), truncated: rows.length > offset + limit,
      revision: 1, seq: guard.seq, bootEpoch: guard.epoch, elapsedMs: 1 };
  });
  const keys = [...new Set(headers.map(row => String(row.subject_key)))];
  const list = vi.fn(async () => ({ items: keys.filter(id => !guard.deleted.has(id)).map(id =>
    ({ id, ref: "T-" + id, egregoreProjectId: "current", status: "open", updatedAt: 1 })) }));
  return { guard, read, list, ...taskSummaryCommands({ read }, { generation: () => guard.visit, actionItems: { list } }) };
}

describe("shared task summaries", () => {
  it("counts across moves and closed threads, showing the last append and its own state", async () => {
    const api = fixture([header("a", "1"), header("b", "1", "closed", "current"), header("c", "2"),
      { ...header("d", "1"), subject_kind: "decision" }, header("e", "gone")],
    [entry("first", "a", 10), entry("last", "b", 2), entry("other", "d", 12), entry("deleted", "e", 13)]);
    const pending = api.listTaskSummaries(["2", "1", "gone", "missing", " 1 "]);
    api.guard.deleted.add("gone");
    const result = await pending;
    expect(result.summaries).toMatchObject([
      { task_id: "2", count: 0, only_thread: { id: "c", created_at: 1250 }, latest: null, state: "open" },
      { task_id: "1", count: 2, state: "closed", only_thread: null,
        latest: { id: "last", address: "TH-2:002", created_at: 2000, author: { type: "agent", id: "writer" }, preview: "🪁".repeat(160),
          source: "relay", relay: { provider_id: "lens.nexus", message_id: "m-last" }, reply_to_entry_id: "question" } },
    ]);
    expect(api.list).toHaveBeenCalledOnce();
    expect(api.read).toHaveBeenCalledTimes(3);
    expect(api.read.mock.calls[1][0].columns).not.toContain("body");
    api.guard.deleted.clear();
    expect((await api.listTaskSummaries(["gone"])).summaries[0].latest?.id).toBe("deleted");
  });

  it("refuses a preview addressed to another thread", async () => {
    const api = fixture([header("a", "1")], [{ ...entry("last", "a", 2), address: "TH-2:001" }]);
    await expect(api.listTaskSummaries(["1"])).rejects.toMatchObject({ kind: "invalid_response" });
  });

  it("uses any open thread when all threads are empty", async () => {
    const api = fixture([header("a", "1"), header("b", "1", "closed"), header("c", "2", "closed")]);
    expect((await api.listTaskSummaries(["1", "2"])).summaries).toEqual([
      { task_id: "1", count: 0, state: "open", only_thread: null, latest: null },
      { task_id: "2", count: 0, state: "closed", only_thread: { id: "c", created_at: 1250 }, latest: null },
    ]);
  });

  it("counts across pages and chooses by insertion order across thread batches", async () => {
    const api = fixture(Array.from({ length: 257 }, (_, i) => header("thread-" + i, "1")), [
      ...Array.from({ length: 2001 }, (_, i) => entry("e" + i, "thread-0", 100)),
      entry("last", "thread-256", 1),
    ]);
    expect((await api.listTaskSummaries(["1"])).summaries[0]).toMatchObject({ count: 2002, latest: { id: "last" } });
  });

  it("refuses ambiguous owners or revoked access during the final Board read", async () => {
    const api = fixture([header("a", "1")]);
    const ticket = { id: "1", ref: "T-1", egregoreProjectId: "p", status: "open", updatedAt: 1 };
    api.list.mockResolvedValueOnce({ items: [ticket, ticket] });
    await expect(api.listTaskSummaries(["1"])).rejects.toMatchObject({ kind: "conflict" });
    api.list.mockImplementationOnce(async () => {
      api.guard.visit = null;
      return { items: [ticket] };
    });
    await expect(api.listTaskSummaries(["1"])).rejects.toMatchObject({ kind: "forbidden" });
  });

  it("rejects mixed snapshots, revoked Board access and invalid task batches", async () => {
    const api = fixture([header("a", "1")]);
    for (const ids of [[], Array(201).fill("1"), [" "]]) await expect(api.listTaskSummaries(ids)).rejects.toThrow();
    expect(api.read).not.toHaveBeenCalled();
    const moving = api.listTaskSummaries(["1"]);
    api.guard.seq++;
    await expect(moving).rejects.toMatchObject({ kind: "conflict" });
    const restarted = api.listTaskSummaries(["1"]);
    api.guard.epoch = "restarted";
    await expect(restarted).rejects.toMatchObject({ kind: "conflict" });
    const revoked = api.listTaskSummaries(["1"]);
    api.guard.visit = null;
    await expect(revoked).rejects.toMatchObject({ kind: "forbidden" });
  });
});
