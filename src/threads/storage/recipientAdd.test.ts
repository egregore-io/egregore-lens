import { describe, expect, it, vi } from "vitest";
import { prepareRecipientAdd } from "./recipientAdd";
import type { Scope } from "./discussion";
import { LensStoreError } from "./transport";

const recipient = { kind: "agent", source: "local", target_id: "agent1", project_id: "p" };
const proof = { recipient, link_id: "link" };
const args = { thread_id: "t", recipient };
const intent = { mutationId: "mut", nowMs: 3456 };
const active = { ...recipient, thread_id: "t", id: "old", added_at: 1.25, removed_at: null };
const removed = { ...active, removed_at: 2 };
function setup(rows: Record<string, unknown>[] = [], projectId: string | null = null, kind: Scope["kind"] = "file") {
  const owner = { subject: "scope", kind, key: "file_" + "a".repeat(32), path: "/notes", projectId, subjectRef: null, assertCurrent: vi.fn(async () => {}) };
  const current = { subject: "scope", revision: 4,
    thread: { id: "t", subject_kind: kind, subject_key: owner.key, project_id: projectId } };
  const snapshot = { rows, truncated: false, revision: 4, seq: 4, elapsedMs: 0, bootEpoch: "b" };
  const store = { read: vi.fn(async ({ table }: { table: string }) => table === "file_identities"
    ? { ...snapshot, rows: [{ file_id: owner.key, path: "/notes", location: "/notes", project_id: null, revision: 1 }] }
    : snapshot), batch: vi.fn() };
  const links = [{ ...recipient, id: "link" }];
  const source = { generation: vi.fn(() => 1), dataHome: "/lens", realpath: vi.fn(async (path: string) => path),
    projects: { list: async () => ({ projects: [{ id: "p" }, { id: "q" }] }),
      get: async (id: string) => ({ project: { id }, resources: [], runtime_links: links }) } };
  const add = async (input: Parameters<typeof prepareRecipientAdd>[2] = args) =>
    prepareRecipientAdd(store, current, input, intent, owner, source);
  return { store, snapshot, source, links, owner, add };
}

describe("comments.recipient_add", () => {
  it("keeps an unowned file unscoped when a legacy recipient has no local project", async () => {
    const { add, store } = setup();
    await (await add({ ...args, recipient: { ...recipient, project_id: "missing" } }))();
    expect(store.batch.mock.calls[0][0].operations).toEqual([
      expect.objectContaining({ op: "insert", table: "comment_thread_recipients" }),
    ]);
  });

  it.each(["file", "file_range", "file_mark"] as const)("adopts %s with the insert and reuses the batch after a lost acknowledgement", async kind => {
    const { add, store } = setup([removed], null, kind);
    const commit = await add({ ...args, expected_links: [proof], expected_membership: { active: [], removed: ["old"] } });
    store.batch.mockRejectedValueOnce(new Error("lost")).mockRejectedValueOnce(new LensStoreError(
      "duplicate_mutation_id", "duplicate", { receipt: { subject: "scope", mutationId: "mut", revision: 5, seq: 8,
        committedAtMs: 3456, intentDigest: "digest", result: { operationChanges: [1, 3, 1] } } }));
    await expect(commit()).rejects.toThrow("lost");
    const result = await commit();
    expect(result).toEqual({ ...args, id: expect.stringMatching(/^[a-f0-9]{32}$/), added_at: 3456, removed_at: null });
    expect(store.batch.mock.calls[0]).toEqual(store.batch.mock.calls[1]);
    expect(store.batch.mock.calls[0][0]).toMatchObject({
      subject: "scope", expectedRevision: 4, mutationId: "mut", operation: "comments.recipient_add",
      operations: [
        { table: "file_identities", op: "update", set: { project_id: "p", revision: 2 } },
        { table: "comment_threads", op: "update", expectChanges: { min: 1 }, set: { project_id: "p" },
          filter: expect.arrayContaining([{ col: "subject_key", op: "eq", value: "file_" + "a".repeat(32) }, { col: "project_id", op: "is_null" }]) },
        { table: "comment_thread_recipients", op: "insert", row: { ...active, id: result.id, added_at: 3.456 } },
      ],
    });
  });
  it.each([["file", "q"], ["task", null]] as const)("never moves or adopts %s with project %s", async (kind, id) => {
    const { add, store } = setup([], id, kind);
    await (await add())();
    expect(store.batch.mock.calls[0][0].operations).toMatchObject([{ op: "insert" }]);
  });
  it("returns an active recipient unchanged even at capacity", async () => {
    const { add, store } = setup([active, ...Array.from({ length: 31 }, (_, i) =>
      ({ ...active, id: String(i), target_id: String(i) }))], "p");
    expect(await (await add())()).toEqual({ ...args, id: "old", added_at: 1250, removed_at: null });
    expect(store.batch).not.toHaveBeenCalled();
  });
  it("checks active and optional removed sets before adding", async () => {
    const { add, store } = setup([removed]);
    for (const expected_membership of [{ active: ["old"] }, { active: [], removed: [] }]) {
      await expect(add({ ...args, expected_membership })).rejects.toThrow("comment_membership_changed");
    }
    expect(store.batch).not.toHaveBeenCalled();
    await (await add({ ...args, expected_membership: { active: [], removed: null } }))();
  });
  it("requires the whole current choice, including this identity", async () => {
    const { add, store } = setup([], "p");
    for (const expected_links of [[], [proof, { ...proof, recipient: { ...recipient, project_id: "q" } }],
      [{ ...proof, recipient: { ...recipient, source: "other" } }], [{ ...proof, link_id: "stale" }]]) {
      await expect(add({ ...args, expected_links })).rejects.toThrow("comment_link_changed");
    }
    expect(store.batch).not.toHaveBeenCalled();
  });
  it("checks for replacement of a chosen link immediately before dispatch", async () => {
    const { add, links, store } = setup();
    const commit = await add({ ...args, expected_links: [proof] });
    links[0].id = "replacement";
    await expect(commit()).rejects.toThrow("comment_link_changed");
    expect(store.batch).not.toHaveBeenCalled();
  });
  it("checks both saved scope and current physical owner", async () => {
    const { add, source, owner, store } = setup();
    const commit = await add();
    source.realpath.mockResolvedValue("/lens/projects/q/notes");
    await expect(commit()).rejects.toThrow("changed");
    await expect(add()).rejects.toThrow("another project");
    owner.key = "/other";
    await expect(add()).rejects.toThrow("changed");
    expect(store.batch).not.toHaveBeenCalled();
  });
  it("rejects stale or incomplete reads and changes during preparation", async () => {
    const { add, source, snapshot, store } = setup();
    const commit = await add();
    source.generation.mockReturnValue(2);
    await expect(commit()).rejects.toThrow("changed");
    snapshot.truncated = true;
    await expect(add()).rejects.toThrow();
    snapshot.truncated = false;
    snapshot.revision++;
    await expect(add()).rejects.toThrow();
    expect(store.batch).not.toHaveBeenCalled();
  });
  it.each([32, 256])("enforces the %i row bound", async size => {
    const { add } = setup(Array.from({ length: size }, (_, i) =>
      ({ ...(size === 32 ? active : removed), id: String(i), target_id: String(i) })));
    await expect(add()).rejects.toThrow("at most " + size);
  });
});
