import { encodeReply } from "../replyEnvelope";
import { expect, it, vi } from "vitest";
import { fileReply, type Reply } from "./replies";
import type { LensRow, LensStoreTransport } from "./transport";

const link = { project_id: "p", target_id: "a", source: "gw", kind: "nexus-agent",
  id: "link", provider_id: "lens.nexus", integration_id: "nexus" };
function dm(messageId: string, at = 3000): Reply {
  return { messageId, at, fromAgentId: "a", from: "ignored", answers: [],
    body: JSON.stringify({ type: "message-thread", source: "action-board",
      payload: { id: "T-9/TH-1", type: "task", content: messageId } }) };
}
function fixture() {
  const entries: LensRow[] = [{ id: "e", number: 1, thread_id: "t", address: "TH-1:001" }];
  const tables: Record<string, LensRow[]> = {
    comment_threads: [{ id: "t", ref_number: 1, subject_kind: "task", subject_key: "ticket", subject_version: 1,
      project_id: "p", state: "open" }], comment_thread_closures: [],
    comment_entries: entries,
    comment_entry_recipients: [{ ...link, id: "s", entry_id: "e", agent_id: null, label: "Alice", admitted_at: 2 }],
    comment_entry_receipts: [{ entry_recipient_id: "s", provider_id: "lens.nexus", state: "accepted_by_bus", message_id: "out" }],
  };
  const read = vi.fn<LensStoreTransport["read"]>(async ({ table, filter, limit, orderBy }) => ({
    revision: entries.length, bootEpoch: "b", seq: 3, elapsedMs: 1, truncated: false,
    rows: tables[table].filter(row => filter?.every(f => f.op === "in" ? (f.value as unknown[]).includes(row[f.col])
      : f.op === "like" ? String(row[f.col]).startsWith(String(f.value).slice(0, -1))
      : row[f.col] === f.value)).sort((a,b) => orderBy?.[0].col === "address" ? String(a.address).localeCompare(String(b.address)) : 0).reverse().slice(0,limit),
  }));
  const batch = vi.fn<LensStoreTransport["batch"]>(async request => {
    expect(request.expectedRevision).toBe(entries.length);
    const op = request.operations.at(-1)!;
    if (op.op !== "insert" || !op.row) throw new Error("Expected reply insert");
    entries.push(op.row);
    return { subject: request.subject, mutationId: request.mutationId, seq: 4, revision: entries.length,
      operationChanges: [1], committedAtMs: 1, queueWaitMs: 0, elapsedMs: 1, bootEpoch: "b" };
  });
  const host = {
    source: "gw", warn: vi.fn(), assertCurrent: vi.fn(async () => {}),
    resolve: vi.fn(async (_discussion: string | { threadId: string }) => ({ subject: "scope", threadId: "t", ref: "TH-1",
      subjectRef: "T-9", kind: "task", key: "ticket", closedReason: null as string | null, projectId: "p", links: [link], assertCurrent: vi.fn(async () => {}) })),
  };
  const run = async (...messages: Reply[]) => { for (const message of messages) await fileReply({ read, batch }, host, message); };
  return { tables, entries, host, batch, run };
}

it("files a message once across duplicate delivery and reopen, with one shared change per reply", async () => {
  const { run, entries, batch } = fixture();
  const all = [dm("new"), dm("old", 2500), dm("new")];
  await run(...all);
  await run(...all);
  expect(entries.slice(1)).toMatchObject(["new", "old"].map((id, i) => ({
    number: i + 2, source: "relay", kind: "reply", body: id, relay_message_id: id, author_id: "a", author_label: "Alice",
  })));
  expect(batch).toHaveBeenCalledTimes(2);
  expect(batch.mock.calls[0][0]).toMatchObject({ subject: "scope", operation: "comments.agent_reply", visibility: "shared" });
});

it("ignores a wrong identity and unverified names", async () => {
  const { run, batch, tables } = fixture();
  tables.comment_threads[0].created_at = 9;
  await run({ ...dm("wrong"), fromAgentId: "other" }, { ...dm("name"), fromAgentId: "" }, { ...dm("none"), fromAgentId: null });
  expect(batch).not.toHaveBeenCalled();
});

it("stops when the visit changes", async () => {
  const { host, run, batch } = fixture();
  host.assertCurrent.mockResolvedValueOnce().mockRejectedValueOnce(new Error("visit changed"));
  await expect(run(dm("new"))).rejects.toThrow("visit changed");
  expect(batch).not.toHaveBeenCalled();
});

it("refuses a reply to a ticket closed while the client was offline", async () => {
  const { tables, run, batch } = fixture();
  tables.comment_threads[0].state = "closed";
  tables.comment_thread_closures.push({ thread_id: "t", reason: "ticket done" });
  await run(dm("new"));
  expect(batch).not.toHaveBeenCalled();
});

it("does not bind a reused reference to another subject", async () => {
  const { tables, run, batch } = fixture();
  tables.comment_threads[0].subject_key = "elsewhere";
  await run(dm("new"));
  expect(batch).not.toHaveBeenCalled();
});

it("recovers an acknowledgement lost after commit without another notification", async () => {
  const { run, batch, entries } = fixture();
  const commit = batch.getMockImplementation()!;
  batch.mockImplementationOnce(async request => {
    await commit(request);
    throw new Error("lost answer");
  });
  await expect(run(dm("one"))).rejects.toThrow("lost answer");
  await run(dm("one"));
  expect(batch).toHaveBeenCalledOnce();
  expect(entries).toHaveLength(2);
});

it.each(["decision decided", "ticket done"])("files a delayed reply without undoing %s", async reason => {
  const { host, tables, entries, run, batch } = fixture();
  const decision = reason === "decision decided";
  const kind = decision ? "decision" : "task";
  const ref = decision ? "D-9" : "T-9";
  Object.assign(tables.comment_threads[0], { state: "closed", subject_kind: kind });
  tables.comment_thread_closures.push({ thread_id: "t", reason, closed_at: 200 });
  const owner = await host.resolve("");
  host.resolve.mockResolvedValue({ ...owner, kind, subjectRef: ref, closedReason: reason });
  function message(id: string, when: number) {
    const row = dm(id, when);
    return { ...row, body: row.body.replace("T-9", ref).replace("task", kind) };
  }
  await run(message("first",150000), message("after",201000));
  expect(entries[1]?.body).toBe("first");
  expect(batch.mock.calls[0][0].operations).toHaveLength(1);
  expect(batch).toHaveBeenCalledTimes(decision ? 2 : 1);
  if (decision) expect(batch.mock.calls[1][0].operations.length).toBeGreaterThan(1);
});

it("preserves a long reply", async () => {
  const { run, entries } = fixture();
  const content = "a".repeat(8100);
  const message = dm("valid");
  await run(dm("chat"), { ...message, body: message.body.replace("valid", content) });
  expect(entries[2]?.body).toBe(content);
});

it("never substitutes another accepted message, author, or conversation for an exact reference", async () => {
  const { run, batch } = fixture();
  const reply = (id: string, parent: string) => ({ ...dm(id), body: encodeReply("T-9/TH-1", "task", id, parent) });
  await run(reply("wrong", "another"), reply("missing", "missing"), { ...reply("foreign", "out"), fromAgentId: "other" });
  expect(batch).not.toHaveBeenCalled();
});

it("uses the saved receipt of the message that a reply names", async () => {
  const { run, entries } = fixture();
  await run({ ...dm("reply"), body: encodeReply("T-9/TH-1", "task", "answer", "out") });
  expect(entries[1]).toMatchObject({ author_id: "a", body: "answer" });
});

it("says an unknown sender and a missing receipt without message contents or identifiers", async () => {
  const { host, batch, run } = fixture();
  await run({ ...dm("secret"), fromAgentId: null }, { ...dm("reply"), body: encodeReply("T-9/TH-1", "task", "answer", "unknown") });
  expect(batch).not.toHaveBeenCalled();
  expect(host.warn.mock.calls).toEqual([["threads.reply.sender_unknown"], ["threads.reply.receipt_unmatched"]]);
});

it("binds addressed replies to the exact entry and allocates siblings separately from the root", async () => {
  const { entries, run } = fixture();
  const answer = (id: string, address: string, parent?: string) => ({
    ...dm(id), body: encodeReply("T-9/TH-1", "task", id, parent, address),
  });
  const all = [answer("first", "TH-1:001", "out"), answer("second", "TH-1:001"), answer("wrong", "TH-1:001:001", "out"),
    answer("other", "TH-1:001", "other"), dm("unaddressed")];
  await run(...all);
  await run(...all);
  expect(entries.slice(1).map(row => [row.body, row.address])).toEqual([
    ["first", "TH-1:001:001"], ["second", "TH-1:001:002"], ["unaddressed", "TH-1:002"],
  ]);
});

it("keeps replies after close only with the matching delivery and clears the warning on retry", async () => {
  const { tables, host, entries, batch, run } = fixture();
  const replyPlacement = vi.fn();
  Object.assign(host, { replyPlacement });
  tables.comment_threads[0].state = "closed";
  tables.comment_thread_closures.push({ thread_id: "t", reason: "ticket done", closed_at: 2 });
  const row = { ...dm("late"), body: encodeReply("T-9/TH-1", "task", "Still here", undefined, "TH-1:001") };
  const receipts = tables.comment_entry_receipts;
  tables.comment_entry_receipts = [];
  await run(row);
  expect(batch).not.toHaveBeenCalled();
  expect(replyPlacement).toHaveBeenCalledWith({ messageId: "late", discussion: "T-9/TH-1", reason: "receipt_unmatched" });
  tables.comment_entry_receipts = receipts;
  await run(row, row);
  expect(replyPlacement).toHaveBeenLastCalledWith({ messageId: "late", discussion: "T-9/TH-1", reason: null });
  expect(entries.slice(1)).toMatchObject([{ body: "Still here", author_id: "a", address: "TH-1:001:001" }]);
  expect(batch).toHaveBeenCalledTimes(1);
  expect(batch.mock.calls[0][0].operations).toHaveLength(1);
});

it("takes an answer from an agent that was never sent anything, under its own name", async () => {
  const { run, entries, tables } = fixture();
  tables.comment_threads[0].created_at = 2.5;
  const from = (id: string, when?: number) => ({ ...dm(id, when), from: "Bea", fromAgentId: "different" });
  await run({ ...from("exact"), body: encodeReply("T-9/TH-1", "task", "Exact", undefined, "TH-1:001") }, from("plain"));
  expect(entries.slice(1)).toMatchObject([
    { body: "Exact", author_id: "different", author_label: "Bea", address: "TH-1:001:001" },
    { body: "plain", author_id: "different", author_label: "Bea", address: "TH-1:002" }]);
});

const exact = (threadId: string, entryId: string) => JSON.stringify({ type: "message-thread", source: "action-board",
  payload: { id: "T-9/TH-1", type: "task", address: "TH-1:001", threadId, entryId, content: "x" } });
it("takes an unasked answer whose IDs name the message", async () => {
  const { run, tables, entries } = fixture();
  tables.comment_threads[0].created_at = 2.5;
  tables.comment_entry_receipts = [];
  await run({ ...dm("a"), body: exact("t", "e") });
  expect(entries.slice(1)).toMatchObject([{ body: "x", address: "TH-1:001:001" }]);
});

const line = JSON.stringify({ type: "message-thread", source: "action-board", payload: { id: "T-9/TH-1", type: "task", address: "TH-1:001", threadId: "t", entryId: "e" } });
it.each([
  ["first", line + "\nThey add up.\nAll of them.", "They add up.\nAll of them."],
  ["after a word", "Sure:\n" + line + "\nThey add up.", "Sure:\nThey add up."],
  ["in a code block", "```json\n" + line + "\n```\nThey add up.", "They add up."],
])("reads the line of the message %s", async (_where, body, said) => {
  const { run, entries } = fixture();
  await run({ ...dm("a"), body });
  expect(entries.slice(1)).toMatchObject([{ body: said, address: "TH-1:001:001" }]);
});

it("files a plain reply under the comment that it answers, by the ID of the message", async () => {
  const { run, entries, host, tables } = fixture();
  await run({ ...dm("a"), body: "They add up", answers: ["unrelated", "out"] });
  expect(host.resolve).toHaveBeenCalledWith({ threadId: "t" });
  expect(entries.slice(1)).toMatchObject([{ body: "They add up", address: "TH-1:001:001", author_label: "Alice", relay_message_id: "a" }]);
  // One reply to two comments stands under the newer one.
  entries.push({ id: "later", number: 9, thread_id: "t", address: "TH-1:009", created_at: 9 });
  tables.comment_entry_recipients.push({ ...tables.comment_entry_recipients[0], id: "s2", entry_id: "later" });
  tables.comment_entry_receipts.push({ ...tables.comment_entry_receipts[0], entry_recipient_id: "s2", message_id: "out2" });
  await run({ ...dm("b"), body: "Both", answers: ["out", "out2"] });
  expect(entries.at(-1)).toMatchObject({ body: "Both", address: "TH-1:009:001" });
});

it("leaves alone a reply to anything but a comment, and one of an agent that the comment did not go to", async () => {
  const { run, batch } = fixture();
  await run({ ...dm("a"), body: "Chat" }, { ...dm("b"), body: "Chat", answers: ["other"] }, { ...dm("c"), body: "Me too", answers: ["out"], fromAgentId: "different" });
  expect(batch).not.toHaveBeenCalled();
});

it("does not take a message of a person for an agent's answer", async () => {
  const { run, tables, batch } = fixture();
  tables.comment_threads[0].created_at = 2.5;
  await run({ ...dm("a"), fromAgentId: "h_" + "a".repeat(32) });
  expect(batch).not.toHaveBeenCalled();
});

it.each([
  ["written before the discussion", {}, {}, dm("a", 2499)],
  ["to a message that is not there", {}, {}, { ...dm("a"), body: encodeReply("T-9/TH-1", "task", "x", undefined, "TH-1:009") }],
  ["to a message that it was never sent", {}, {}, { ...dm("a"), body: encodeReply("T-9/TH-1", "task", "x", "unknown") }],
  ["whose IDs name another message", {}, {}, { ...dm("a"), body: exact("t", "another") }],
  ["whose IDs name another discussion", {}, {}, { ...dm("a"), body: exact("another", "e") }],
  ["to a closed discussion", { state: "closed" }, {}, dm("a")],
  ["to a finished ticket", {}, { closedReason: "ticket done" }, dm("a")],
])("refuses an unasked answer %s", async (_what, thread, owner, row) => {
  const { host, run, tables, batch } = fixture();
  Object.assign(tables.comment_threads[0], { created_at: 2.5 }, thread);
  tables.comment_entry_receipts = [];
  const resolve = host.resolve.getMockImplementation()!;
  host.resolve.mockImplementation(async discussion => ({ ...await resolve(discussion), ...owner }));
  await run(row);
  expect(batch).not.toHaveBeenCalled();
});
