// @vitest-environment jsdom
// The comments port over the REAL `comments` runtime bindings and a fake
// backend behind `window.lensElectron`: the exact wire arguments each port
// call produces, and how stored rows map into the UI's types.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CommentEntry, PersistedActionItem } from "@/runtime/implementations/tauriDomains";
import {
  createFakeActionItemsBackend,
  domainCommentsRuntime,
} from "@/runtime/agui/__tests__/fakeActionItemsBackend";
import { CommentsPortError, type CommentSubjectInput } from "./CommentsPort";
import { backendMessage, createRuntimeCommentsPort, toPortError } from "./runtimeCommentsPort";

/** A stored task row (only what the comments backend reads: id, ref, project). */
function storedTask(fields: { id: string; ref: string; title: string; egregoreProjectId: string }) {
  return { ...fields, createdAt: 1, updatedAt: 1, metadata: {} } as unknown as PersistedActionItem;
}

const backend = createFakeActionItemsBackend();
const port = createRuntimeCommentsPort(domainCommentsRuntime());

const taskSubject: CommentSubjectInput = {
  kind: "task",
  taskId: "a1",
  alias: "T-4",
  title: "Plan the release",
};
const fileSubject: CommentSubjectInput = {
  kind: "file_range",
  projectId: "p1",
  path: "docs/plan.md",
  range: { startLine: 3, endLine: 5, startColumn: undefined, endColumn: undefined },
  quote: "Build only the storage.",
  headingPath: ["Plan", "Scope"],
};

const BOARD_READS = new Set(["board.item_get", "board.columns_list", "projects.action_columns_list"]);

function wire(command: string) {
  return backend.state.calls.filter((call) => call.command === command).map((call) => call.args);
}

beforeEach(() => {
  backend.reset();
  backend.install();
  backend.table.set(
    "a1",
    storedTask({ id: "a1", ref: "T-4", title: "Plan the release", egregoreProjectId: "p1" }),
  );
});

afterEach(() => {
  delete window.lensElectron;
});

describe("comments port: wire arguments", () => {
  it("batches unique task IDs, never paging threads, and maps the newest author with C40 provenance", async () => {
    const thread = await port.openThread(taskSubject);
    const entry = await port.appendComment(thread.id, "Question");
    const parallel = await port.openThread(taskSubject);
    await port.appendComment(parallel.id, "Separate discussion");
    await port.closeThread(parallel.id);
    backend.comments.replyDoorEntry(thread.id, {
      body: "Review complete",
      author: { type: "agent", id: "peer", label: "Peer" },
      replyTo: entry.id,
      capabilityId: "private-provenance-ref",
    });
    const taskIds = ["a1", ...Array.from({ length: 200 }, (_, i) => `missing-${i}`)];
    const summaries = await port.listTaskSummaries([...taskIds, "a1"]);
    expect(summaries).toEqual([{
      taskId: "a1", state: "open", count: 3,
      latest: { id: expect.any(String), createdAt: expect.any(Number), preview: "Review complete",
        author: { kind: "reply_door", id: "peer", label: "Peer" } },
    }]);
    expect(wire("comments.task_summaries")).toEqual([
      { task_ids: taskIds.slice(0, 200) }, { task_ids: taskIds.slice(200) },
    ]);
    expect(wire("comments.threads_list")).toHaveLength(0);
    await port.closeThread(thread.id);
    expect((await port.listTaskSummaries(["a1"]))[0].state).toBe("closed");
  });

  it("reads previews in one task batch, paging only tasks with several comment threads, including moved tasks", async () => {
    const first = await port.openThread(taskSubject);
    const body = "🪁".repeat(170);
    await port.appendComment(first.id, "First question");
    const reply = backend.comments.relayEntry(first.id, {
      body, author: { type: "agent", id: "peer", label: "Peer" },
    });
    await port.closeThread(first.id);
    const second = await port.openThread(taskSubject);
    for (let i = 0; i < 50; i++) await port.openThread(taskSubject);
    await port.openThread(fileSubject);

    backend.table.set("moved", storedTask({ id: "moved", ref: "T-9", title: "Moved", egregoreProjectId: "p2" }));
    const only = await port.openThread({ kind: "task", taskId: "moved" });
    await port.appendComment(only.id, "Before moving");
    backend.table.set("moved", storedTask({ id: "moved", ref: "T-9", title: "Moved", egregoreProjectId: "p1" }));
    const rows = await port.listTaskCommentThreads(["a1", "moved", "no-discussion", "a1"]);

    expect(rows).toHaveLength(53);
    expect(rows).toContainEqual({
      taskId: "a1", threadId: first.id, state: "closed", count: 2, createdAt: first.createdAt,
      latest: { id: reply.id, preview: "🪁".repeat(160), createdAt: reply.created_at,
        author: { id: "peer", label: "Peer", kind: "agent" } },
    });
    expect(rows).toContainEqual({
      taskId: "a1", threadId: second.id, state: "open", count: 0, createdAt: second.createdAt, latest: null,
    });
    expect(rows.find((row) => row.taskId === "moved")).toMatchObject({
      threadId: only.id, state: "open", count: 1, createdAt: only.createdAt, latest: { preview: "Before moving" },
    });
    expect(wire("comments.task_summaries")).toEqual([{ task_ids: ["a1", "moved", "no-discussion"] }]);
    expect(wire("comments.threads_list")).toEqual([
      { subject: { kind: "task", taskId: "a1" }, entry_limit: 1, thread_limit: 50 },
      { subject: { kind: "task", taskId: "a1" }, entry_limit: 1, thread_limit: 50, threads_before: 3 },
    ]);
  });

  it("asks for the summaries of 201 tickets or decisions in two calls, and keeps every row", async () => {
    const ids = Array.from({ length: 201 }, (_, at) => "id-" + at);
    const listTaskSummaries = vi.fn(async (task_ids: readonly string[]) => ({
      summaries: task_ids.map(task_id => ({ task_id, count: 1, state: "open", only_thread: null, latest: null })) }));
    const listDecisionSummaries = vi.fn(async (decision_ids: readonly string[]) => ({
      summaries: decision_ids.map(decision_id => ({ decision_id, count: 0, open_threads: 1, state: "open", latest: null })) }));
    const split = createRuntimeCommentsPort({ listTaskSummaries, listDecisionSummaries } as never);
    expect((await split.listTaskSummaries(ids)).map(row => row.taskId)).toEqual(ids);
    expect((await split.listDecisionSummaries(ids)).map(row => row.decisionId)).toEqual(ids);
    for (const list of [listTaskSummaries, listDecisionSummaries]) expect(list.mock.calls.map(([asked]) => asked.length)).toEqual([200, 1]);
  });

  it("refuses a non-advancing older-page cursor", async () => {
    await port.openThread(taskSubject);
    await port.openThread(taskSubject);
    const runtime = domainCommentsRuntime();
    const repeating = createRuntimeCommentsPort({ ...runtime, listThreads: async () => ({ threads: [], threads_before: 4, last_sent: null }) });
    await expect(repeating.listTaskCommentThreads(["a1"])).rejects.toThrow(/cursor/i);
  });

  it("recovers a legacy task mark's state by its displayed entry and stays quiet when the entry is superseded", async () => {
    await port.openThread(taskSubject);
    const discussion = await port.openThread(taskSubject);
    const reply = backend.comments.relayEntry(discussion.id, {
      body: "Ready for review", author: { type: "agent", id: "peer", label: "Peer" },
    });
    await port.closeThread(discussion.id);
    const runtime = domainCommentsRuntime();
    // The pre-state wire returned only these three fields. Hold this snapshot
    // while a later author appends between the batch and subject reads.
    const { summaries } = await runtime.listTaskSummaries(["a1"]);
    const legacy = createRuntimeCommentsPort({
      ...runtime,
      listTaskSummaries: async () => ({ summaries: summaries.map(({ task_id, count, latest }) => ({ task_id, count, latest })) }),
    });
    const displayed = {
      taskId: "a1", count: 1, latest: {
        id: reply.id, preview: "Ready for review", createdAt: reply.created_at,
        author: { kind: "agent", id: "peer", label: "Peer" },
      },
    };
    expect(await legacy.listTaskSummaries(["a1"])).toEqual([{ ...displayed, state: "closed" }]);
    await port.reopenThread(discussion.id);
    expect(await legacy.listTaskSummaries(["a1"])).toEqual([{ ...displayed, state: "open" }]);
    await port.appendComment(discussion.id, "Reviewed");
    expect(await legacy.listTaskSummaries(["a1"])).toEqual([{ ...displayed, state: "unknown" }]);
  });

  it("lists a task's threads by its key fields only, with bounded limits", async () => {
    await port.listThreads(taskSubject);
    await port.listThreads(taskSubject, { entryLimit: 500, threadLimit: 0, olderThan: 9 });
    expect(wire("comments.threads_list")).toEqual([
      { subject: { kind: "task", taskId: "a1" } },
      { subject: { kind: "task", taskId: "a1" }, entry_limit: 100, thread_limit: 1, threads_before: 9 },
    ]);
  });

  it("lists a file range's threads by project and path", async () => {
    await port.listThreads(fileSubject);
    expect(wire("comments.threads_list")).toEqual([
      { subject: { kind: "file_range", projectId: "p1", path: "docs/plan.md" } },
    ]);
  });

  it("opens a thread with the stored subject only (no display hints, no recipients)", async () => {
    await port.openThread(taskSubject);
    await port.openThread(fileSubject, { title: "Scope" });
    expect(wire("comments.thread_open")).toEqual([
      { subject: { kind: "task", v: 1, taskId: "a1" } },
      {
        subject: {
          kind: "file_range",
          v: 1,
          projectId: "p1",
          path: "docs/plan.md",
          range: { startLine: 3, endLine: 5 },
          quote: "Build only the storage.",
          headingPath: ["Plan", "Scope"],
        },
        title: "Scope",
      },
    ]);
  });

  it("passes the same file and project checks with a single first-note request", async () => {
    const runtime = domainCommentsRuntime();
    const thread = await runtime.openThread({ kind: "task", v: 1, taskId: "a1" });
    const entry = await runtime.append(thread.id, { kind: "note", body: "One" });
    const openWithEntry = vi.fn(async () => ({ thread, entry }));
    const atomic = createRuntimeCommentsPort({ ...runtime, openWithEntry });
    expect(await atomic.openWithEntry!(taskSubject, "One", "key")).toMatchObject({
      thread: { id: thread.id }, entry: { id: entry.id, threadId: thread.id, body: "One" },
    });
    expect(openWithEntry).toHaveBeenCalledWith({ kind: "task", v: 1, taskId: "a1" }, {}, { body: "One", requestId: "key" });
    const seen = { fileId: "f1", projectId: "p1", target: "target", renames: 3, earlier: null };
    await atomic.openWithEntry!({ ...fileSubject, seen } as CommentSubjectInput, "File", "next");
    expect(openWithEntry).toHaveBeenCalledWith(expect.objectContaining({ kind: "file_range", path: "docs/plan.md" }),
      { expect_file_id: "f1", expect_project_id: "p1", expect_file_target: "target", expect_file_renames: 3 },
      { body: "File", requestId: "next" });
  });

  it("passes the stable ID and parent of a retried reply to the shared runtime", async () => {
    const runtime = domainCommentsRuntime();
    const thread = await runtime.openThread({ kind: "task", v: 1, taskId: "a1" });
    const entry = await runtime.append(thread.id, { kind: "note", body: "One" });
    const append = vi.fn(async () => entry);
    const comments = createRuntimeCommentsPort({ ...runtime, append });
    const id = "a".repeat(32);
    await comments.appendComment(thread.id, "Again", { address: "TH-1:001" }, id);
    expect(append).toHaveBeenCalledWith(thread.id, { kind: "note", body: "Again", parent_address: "TH-1:001", requestId: id });
  });

  it("appends one user note with no authorship override", async () => {
    const thread = await port.openThread(taskSubject);
    await port.appendComment(thread.id, "Looks right");
    expect(wire("comments.entry_append")).toEqual([
      { thread_id: thread.id, kind: "note", body: "Looks right" },
    ]);
  });

  it("pages entries, closes, reopens and manages recipients with exact arguments", async () => {
    const thread = await port.openThread(taskSubject);
    await port.listEntries(thread.id, { olderThan: 4, limit: 999 });
    await port.closeThread(thread.id);
    await port.reopenThread(thread.id);
    const added = await port.addRecipient(thread.id, {
      projectId: "p1",
      kind: "nexus-agent",
      source: "http://127.0.0.1:8765",
      targetId: "peer",
    });
    expect(await port.listRecipients(thread.id)).toMatchObject([{
      id: added.id,
      projectId: "p1",
      kind: "nexus-agent",
      source: "http://127.0.0.1:8765",
      targetId: "peer",
    }]);
    await port.removeRecipient(thread.id, added.id);
    expect(wire("comments.entries_list")).toEqual([{ thread_id: thread.id, before: 4, limit: 200 }]);
    expect(wire("comments.thread_close")).toEqual([{ thread_id: thread.id }]);
    expect(wire("comments.thread_reopen")).toEqual([{ thread_id: thread.id }]);
    expect(wire("comments.recipient_add")).toEqual([
      {
        thread_id: thread.id,
        recipient: {
          project_id: "p1",
          kind: "nexus-agent",
          source: "http://127.0.0.1:8765",
          target_id: "peer",
        },
      },
    ]);
    expect(wire("comments.recipients_list")).toEqual([{ thread_id: thread.id }]);
    expect(wire("comments.recipient_remove")).toEqual([
      { thread_id: thread.id, recipient_id: added.id },
    ]);
  });

  it("calls only comment verbs: nothing is sent, admitted or relayed", async () => {
    const thread = await port.openThread(taskSubject);
    await port.appendComment(thread.id, "One");
    await port.listThreads(taskSubject);
    await port.closeThread(thread.id);
    // The shared store asks the Board who owns the discussion. It reads only.
    const commands = backend.state.calls.map((call) => call.command).filter((command) => !BOARD_READS.has(command));
    expect(commands.every((command) => command.startsWith("comments."))).toBe(true);
    expect(commands.filter((command) => /send|admit|relay|receipt|deliver/.test(command))).toEqual([]);
  });
});

describe("comments port: mapping stored rows", () => {
  it("preserves the script speaker's name on both the entry and the discussion mark", async () => {
    const thread = await port.openThread(taskSubject);
    backend.comments.storeEntry(thread.id, {
      kind: "reply", source: "local_script", body: "Checked",
      author: { type: "agent", id: "triage", label: "triage" },
    });
    const [page] = (await port.listThreads(taskSubject)).threads;
    const author = { kind: "agent", id: "triage", label: "triage" };
    expect(page.entries[0]).toMatchObject({ provenance: "script", author, delivery: [] });
    const [summary] = await port.listTaskSummaries(["a1"]);
    expect(summary.latest?.author).toEqual(author);
  });

  it("maps threads and entries into the UI's types with their aliases", async () => {
    const opened = await port.openThread(taskSubject);
    expect(opened).toMatchObject({
      alias: "TH-1",
      state: "open",
      subjectAlias: "T-4",
      entryCount: 0,
      closedAt: null,
    });
    const entry = await port.appendComment(opened.id, "First");
    expect(entry).toMatchObject({
      alias: "TH-1#1",
      number: 1,
      threadId: opened.id,
      author: { kind: "user", label: "User" },
      provenance: "local",
      body: "First",
      delivery: [],
    });
    const page = await port.listThreads(taskSubject);
    expect(page.olderThreads).toBeNull();
    expect(page.threads[0]).toMatchObject({
      thread: { alias: "TH-1", entryCount: 1 },
      entries: [{ alias: "TH-1#1" }],
      olderEntries: null,
    });
  });

  it("shows an agent author only for a relayed comment", async () => {
    const thread = await port.openThread(taskSubject);
    backend.comments.relayEntry(thread.id, {
      body: "Done on my side",
      author: { type: "agent", id: "peer", label: "Peer" },
    });
    backend.comments.storeEntry(thread.id, {
      body: "Claims to be an agent",
      source: "local_user",
      author: { type: "agent", id: "mallory", label: "Mallory" },
    });
    const [page] = (await port.listThreads(taskSubject)).threads;
    expect(page.entries.map((entry) => [entry.body, entry.author.kind, entry.provenance])).toEqual([
      ["Done on my side", "agent", "relay"],
      ["Claims to be an agent", "user", "local"],
    ]);
  });

  it("maps a local reply door reply to its own kind for the captured recipient, never the user or an agent", async () => {
    const thread = await port.openThread(taskSubject);
    const asked = await port.appendComment(thread.id, "Can you check the totals?");
    backend.comments.replyDoorEntry(thread.id, {
      body: "Checked",
      author: { type: "agent", id: "peer", label: "Peer" },
      replyTo: asked.id,
      capabilityId: "capability-secret-1",
    });
    backend.comments.replyDoorEntry(thread.id, {
      body: "No label captured",
      author: { type: "agent", id: "a_unlabelled", label: "" },
      replyTo: asked.id,
      capabilityId: "capability-secret-2",
    });
    const [page] = (await port.listThreads(taskSubject)).threads;
    expect(page.entries.map((entry) => [entry.body, entry.author, entry.provenance])).toEqual([
      ["Can you check the totals?", { kind: "user", label: "User" }, "local"],
      ["Checked", { kind: "reply_door", label: "Peer", id: "peer" }, "reply_door"],
      ["No label captured", { kind: "reply_door", label: "Agent", id: "a_unlabelled" }, "reply_door"],
    ]);
    // The capability id is a provenance reference, never view data.
    expect(JSON.stringify(page)).not.toContain("capability-secret");
  });

  it("carries the stored author id as display seed material only on recognised agent rows", async () => {
    const thread = await port.openThread(taskSubject);
    const asked = await port.appendComment(thread.id, "Question");
    backend.comments.relayEntry(thread.id, {
      body: "relayed",
      author: { type: "agent", id: "peer", label: "Peer" },
      messageId: "message-relay-1",
    });
    backend.comments.relayEntry(thread.id, {
      body: "relayed, no id",
      author: { type: "agent", id: "", label: "Ace" },
    });
    backend.comments.replyDoorEntry(thread.id, {
      body: "door",
      author: { type: "agent", id: "bot", label: "Bot" },
      replyTo: asked.id,
      capabilityId: "capability-secret-3",
    });
    backend.comments.storeEntry(thread.id, {
      body: "imported",
      source: "imported" as unknown as CommentEntry["source"],
      author: { type: "agent", id: "mallory-id", label: "Mallory" },
    });
    backend.comments.storeEntry(thread.id, {
      body: "relay without ids",
      source: "relay",
      author: { type: "agent", id: "eve-id", label: "Eve" },
    });
    backend.comments.storeEntry(thread.id, {
      body: "door without its key",
      kind: "reply",
      source: "local_reply_door",
      author: { type: "agent", id: "trent-id", label: "Trent" },
      reply_to_entry_id: asked.id,
    });
    const [page] = (await port.listThreads(taskSubject)).threads;
    const authors = Object.fromEntries(page.entries.map((entry) => [entry.body, entry.author]));
    // The user's own row needs no seed: no id.
    expect(authors.Question).toStrictEqual({ kind: "user", label: "User" });
    // Recognised agent rows: the stored author id, never a capability or message id.
    expect(authors.relayed).toStrictEqual({ kind: "agent", label: "Peer", id: "peer" });
    expect(authors["relayed, no id"]).toStrictEqual({ kind: "agent", label: "Ace" });
    expect(authors.door).toStrictEqual({ kind: "reply_door", label: "Bot", id: "bot" });
    // Unrecognised rows expose neither a stored id nor a stored label.
    for (const body of ["imported", "relay without ids", "door without its key"]) {
      expect(authors[body]).toStrictEqual({ kind: "unrecognised", label: "" });
    }
    const json = JSON.stringify(page);
    for (const hidden of ["mallory-id", "Mallory", "eve-id", "Eve", "trent-id", "Trent", "capability-secret", "message-relay-1"]) {
      expect(json).not.toContain(hidden);
    }
  });

  it("maps malformed or incomplete door evidence to unrecognised, never the user or an agent", async () => {
    const thread = await port.openThread(taskSubject);
    const asked = await port.appendComment(thread.id, "Question");
    const researcher = { type: "agent" as const, id: "peer", label: "Peer" };
    const door = { kind: "reply" as const, source: "local_reply_door" as const, author: researcher };
    const malformed: Array<Partial<CommentEntry> & Pick<CommentEntry, "body">> = [
      { ...door, body: "no capability", reply_to_entry_id: asked.id },
      { ...door, body: "null capability", reply_to_entry_id: asked.id, reply_capability_id: null },
      { ...door, body: "empty capability", reply_to_entry_id: asked.id, reply_capability_id: "" },
      {
        ...door,
        body: "numeric capability",
        reply_to_entry_id: asked.id,
        reply_capability_id: 7 as unknown as string,
      },
      { ...door, body: "no answered comment", reply_capability_id: "cap" },
      {
        ...door,
        body: "relay ids too",
        reply_to_entry_id: asked.id,
        reply_capability_id: "cap",
        relay: { provider_id: "bus", message_id: "m1" },
      },
      {
        ...door,
        body: "user author",
        author: { type: "user", id: "user", label: "User" },
        reply_to_entry_id: asked.id,
        reply_capability_id: "cap",
      },
      {
        ...door,
        body: "not a reply",
        kind: "note",
        reply_to_entry_id: asked.id,
        reply_capability_id: "cap",
      },
      {
        ...door,
        body: "nobody named",
        author: { type: "agent", id: "", label: "" },
        reply_to_entry_id: asked.id,
        reply_capability_id: "cap",
      },
    ];
    for (const row of malformed) backend.comments.storeEntry(thread.id, row);
    const [page] = (await port.listThreads(taskSubject)).threads;
    const rows = page.entries.slice(1);
    expect(rows.map((entry) => entry.body)).toEqual(malformed.map((row) => row.body));
    for (const entry of rows) {
      expect([entry.body, entry.author.kind, entry.provenance]).toEqual([
        entry.body,
        "unrecognised",
        "unrecognised",
      ]);
    }
  });

  it("never maps an unknown source, or a relay without its evidence, to the user or an agent", async () => {
    const thread = await port.openThread(taskSubject);
    const user = { type: "user" as const, id: "user", label: "User" };
    const agent = { type: "agent" as const, id: "peer", label: "Peer" };
    backend.comments.storeEntry(thread.id, {
      body: "imported",
      source: "imported" as unknown as CommentEntry["source"],
      author: user,
    });
    backend.comments.storeEntry(thread.id, {
      body: "no source",
      source: undefined as unknown as CommentEntry["source"],
      author: user,
    });
    backend.comments.storeEntry(thread.id, { body: "relay without ids", source: "relay", author: agent });
    backend.comments.storeEntry(thread.id, {
      body: "relay by a user",
      source: "relay",
      relay: { provider_id: "bus", message_id: "m9" },
      author: user,
    });
    backend.comments.storeEntry(thread.id, {
      body: "relay with empty ids",
      source: "relay",
      relay: { provider_id: "", message_id: "" },
      author: agent,
    });
    backend.comments.relayEntry(thread.id, { body: "verified", author: agent });
    backend.comments.storeEntry(thread.id, { body: "typed here", source: "local_user", author: user });
    const [page] = (await port.listThreads(taskSubject)).threads;
    expect(page.entries.map((entry) => [entry.body, entry.author.kind, entry.provenance])).toEqual([
      ["imported", "unrecognised", "unrecognised"],
      ["no source", "unrecognised", "unrecognised"],
      ["relay without ids", "unrecognised", "unrecognised"],
      ["relay by a user", "unrecognised", "unrecognised"],
      ["relay with empty ids", "unrecognised", "unrecognised"],
      ["verified", "agent", "relay"],
      ["typed here", "user", "local"],
    ]);
  });

  it("keeps receipts as recorded and never upgrades an unknown state", async () => {
    const thread = await port.openThread(taskSubject);
    const entry = await port.appendComment(thread.id, "Ping");
    backend.comments.admit(entry.id, [
      { target: "peer", state: "accepted_by_bus" },
      { target: "scout", state: "delivered" },
      { target: "bot", state: "unrecognised_state" },
      { target: "analyst", state: null },
    ]);
    const [page] = (await port.listThreads(taskSubject)).threads;
    expect(page.entries[0].delivery.map(({ recipientLabel, state, detail }) => ({ recipientLabel, state, detail }))).toEqual([
      { recipientLabel: "peer", state: "accepted_by_bus", detail: "" },
      { recipientLabel: "scout", state: "delivered", detail: "" },
      { recipientLabel: "bot", state: "unknown", detail: "" },
      { recipientLabel: "analyst", state: null, detail: "" },
    ]);
  });

  it("maps a delivery's label, its snapshot and receipt message id once addressed at Send", async () => {
    const thread = await port.openThread(taskSubject);
    const entry = await port.appendComment(thread.id, "Check the redirect");
    const addressed = await port.addressEntry(entry.id, [{ recipient: coordinator, label: "triage" }]);
    await port.recordReceipt(addressed.recipients[0].snapshotId, {
      ...answering(addressed.recipients[0]),
      state: "accepted_by_bus",
      providerId: "lens.nexus",
      messageId: "m_42",
    });
    const [page] = (await port.listThreads(taskSubject)).threads;
    expect(page.entries[0].delivery).toEqual([
      {
        snapshotId: addressed.recipients[0].snapshotId,
        threadRecipientId: page.entries[0].delivery[0].threadRecipientId,
        recipientLabel: "triage",
        targetId: "a_triage",
        recipient: coordinator,
        state: "accepted_by_bus",
        detail: "",
        messageId: "m_42",
      },
    ]);
  });
});

/** A receipt goes back with the key its send was given, where the store gives one. */
const answering = ({ dispatchKey }: { dispatchKey?: string }) => dispatchKey === undefined ? {} : { dispatchKey };

const coordinator = {
  projectId: "p1",
  kind: "nexus-agent",
  source: "http://127.0.0.1:4100",
  targetId: "a_triage",
};

describe("comments port: the send side", () => {
  it("addresses a comment to the recipients resolved at Send and maps each message", async () => {
    const thread = await port.openThread(taskSubject);
    const entry = await port.appendComment(thread.id, "Check the redirect");

    const addressed = await port.addressEntry(entry.id, [
      { recipient: coordinator, label: "triage" },
      { recipient: { ...coordinator, projectId: "", kind: "direct-agent:lens.nexus", targetId: '["a_bot",null]' }, label: "bot", agentId: "a_bot" },
    ]);

    expect(wire("comments.entry_address")).toEqual([
      {
        entry_id: entry.id,
        recipients: [
          { recipient: { project_id: "p1", kind: "nexus-agent", source: "http://127.0.0.1:4100", target_id: "a_triage" }, label: "triage" },
          {
            recipient: { project_id: "", kind: "direct-agent:lens.nexus", source: "http://127.0.0.1:4100", target_id: '["a_bot",null]' },
            label: "bot",
            agent_id: "a_bot",
          },
        ],
      },
    ]);
    expect(wire("comments.entry_admit")).toEqual([]);
    expect(addressed.entryId).toBe(entry.id);
    expect(addressed.entryAlias).toBe("TH-1#1");
    expect(addressed.recipients.map((row) => row.label)).toEqual(["triage", "bot"]);
    const [recipient] = addressed.recipients;
    expect(recipient).toMatchObject({ label: "triage", recipient: coordinator, deliveryState: null });
    // The shared store also names the message itself, for the agent only.
    const sent = JSON.parse(recipient.message);
    if (sent.payload.address !== undefined) expect(sent.payload.address).toBe("TH-1:001");
    delete sent.payload.address;
    expect(sent).toEqual({
      type: "message-thread",
      source: "action-board",
      payload: {
        id: "T-4/TH-1", type: "task", seq: 0, content: "Check the redirect",
        reply: expect.stringMatching(/ reply T-4\/TH-1(:001)? "<your reply>"$/),
        history: expect.stringMatching(/ history T-4\/TH-1(:001)?$/),
      },
    });
    // No wire field and no capability id or secret crosses the port; nothing is "replayed".
    expect(Object.keys(addressed).sort()).toEqual(["entryAlias", "entryId", "recipients"]);
    expect(Object.keys({ ...recipient, dispatchKey: undefined }).sort()).toEqual(
      ["deliveryState", "dispatchKey", "label", "message", "recipient", "snapshotId"].sort(),
    );
  });

  it("records receipts with only the fields of their state", async () => {
    const thread = await port.openThread(taskSubject);
    const entry = await port.appendComment(thread.id, "Ping");
    const { recipients: [first, second] } = await port.addressEntry(entry.id, [
      { recipient: coordinator, label: "triage" }, { recipient: { ...coordinator, targetId: "a_peer" }, label: "peer" },
    ]);

    await port.recordReceipt(first.snapshotId, { ...answering(first), state: "unknown", detail: "No answer" });
    await port.recordReceipt(first.snapshotId, { ...answering(first), state: "accepted_by_bus", providerId: "lens.nexus", messageId: "m_1" });
    await port.recordReceipt(second.snapshotId, { ...answering(second), state: "failed", detail: "Nexus is not connected" });

    const key = (row: typeof first) => row.dispatchKey === undefined ? {} : { dispatch_key: row.dispatchKey };
    expect(wire("comments.receipt_record")).toEqual([
      { ...key(first), entry_recipient_id: first.snapshotId, state: "unknown", detail: "No answer" },
      { ...key(first), entry_recipient_id: first.snapshotId, state: "accepted_by_bus", provider_id: "lens.nexus", message_id: "m_1" },
      { ...key(second), entry_recipient_id: second.snapshotId, state: "failed", detail: "Nexus is not connected" },
    ]);
  });

  it("addresses a comment with no reply listener", async () => {
    backend.comments.stopReplyDoor();
    const thread = await port.openThread(taskSubject);
    const entry = await port.appendComment(thread.id, "Ping");
    const result = await port.addressEntry(entry.id, [{ recipient: coordinator, label: "triage" }]);
    expect(result.recipients[0].message).toContain('"content":"Ping"');
  });
});

describe("comments port: mapping stored rows (continued)", () => {
  it("keeps the user's comment unsent until a receipt exists", async () => {
    const thread = await port.openThread(taskSubject);
    const entry = await port.appendComment(thread.id, "Ping");
    expect(entry.delivery).toEqual([]);
  });

  it("rejects with a typed error carrying the backend's words", async () => {
    const thread = await port.openThread(taskSubject);
    await port.closeThread(thread.id);
    await expect(port.appendComment(thread.id, "Late")).rejects.toMatchObject({
      code: "thread_closed",
      message: expect.stringContaining("is closed"),
    });
    await expect(port.openThread({ kind: "task", taskId: "gone" })).rejects.toBeInstanceOf(
      CommentsPortError,
    );
    await expect(port.openThread({ kind: "task", taskId: "gone" })).rejects.toMatchObject({
      code: "not_found",
      message: expect.stringMatching(/not found/),
    });
    expect(
      backendMessage(
        "Error invoking remote method 'lens:invoke': Error: comments.entry_append: comment body cannot be empty",
      ),
    ).toBe("comment body cannot be empty");
  });

  it("classifies a refused comment store first, even when its reason says must, cannot or not found", async () => {
    const thread = await port.openThread(taskSubject);
    backend.comments.refuse("PRAGMA foreign_keys must be off; the schema cannot be proven");
    const reason =
      "comment store unavailable: PRAGMA foreign_keys must be off; the schema cannot be proven";
    await expect(port.listThreads(taskSubject)).rejects.toMatchObject({
      code: "store_unavailable",
      message: reason,
    });
    await expect(port.appendComment(thread.id, "Late")).rejects.toMatchObject({
      code: "store_unavailable",
      message: reason,
    });
    await expect(port.openThread(taskSubject)).rejects.toMatchObject({ code: "store_unavailable" });
    await expect(port.listRecipients(thread.id)).rejects.toMatchObject({ code: "store_unavailable" });
    // Over Electron, and with reasons that would otherwise read as another code.
    for (const tail of ["comment thread is closed", "table not found", "body exceeds the bound"]) {
      const error = toPortError(
        new Error(
          `Error invoking remote method 'lens:invoke': Error: comments.thread_open: comment store unavailable: ${tail}`,
        ),
      );
      expect([error.code, error.message]).toEqual([
        "store_unavailable",
        `comment store unavailable: ${tail}`,
      ]);
    }
    // Only the store refusal: the same words without the prefix are not it.
    expect(toPortError(new Error("comments.entry_append: comment body cannot be empty")).code).toBe(
      "invalid",
    );
  });

  it("keeps a missing bridge as unavailable, distinct from a refused store", async () => {
    delete window.lensElectron;
    await expect(port.listThreads(taskSubject)).rejects.toMatchObject({
      code: "unavailable",
      message: "The app backend is unavailable right now.",
    });
    expect(toPortError(new Error("Lens backend bridge is not available for comments.threads_list.")).code).toBe("unavailable");
    expect(toPortError(new Error("comments.threads_list: bridge exited")).code).toBe("unavailable");
  });

  it("files subjects under the backend's keys", () => {
    expect(port.subjectKey(taskSubject)).toBe("a1");
    expect(port.subjectKey(fileSubject)).toBe("p1:docs/plan.md");
    expect(port.subjectKey({ ...fileSubject, projectId: undefined } as CommentSubjectInput)).toBe(
      ":docs/plan.md",
    );
    expect(port.subjectKey({ kind: "file", path: "/repo/docs/plan.md" })).toBe("/repo/docs/plan.md");
  });
});

describe("comments port: file-reader comments", () => {
  const path = "/repo/docs/plan.md";
  const placement = {
    startLine: 9,
    endLine: 13,
    block: "table" as const,
    anchor: "| Step | Owner |\n| ---- | ----- |",
    quote: "Owner",
  };

  it("opens a file thread with only the stored placement fields and reads where it is now", async () => {
    const thread = await port.openThread({ kind: "file", path, placement });
    expect(wire("comments.thread_open")).toEqual([{
      subject: { kind: "file", v: 1, path, startLine: 9, endLine: 13, block: "table",
        anchor: placement.anchor, quote: "Owner" },
    }]);
    expect(thread.location).toEqual({
      path, block: "table", anchor: placement.anchor, quote: "Owner",
      startLine: 9, endLine: 13, placedStartLine: 9, placedEndLine: 13,
      state: "placed", changeAlias: null,
    });
    const page = await port.listThreads({ kind: "file", path });
    expect(wire("comments.threads_list").at(-1)).toMatchObject({ subject: { kind: "file", path } });
    expect(page.threads.map(({ thread: listed }) => listed.location?.startLine)).toEqual([9]);
  });

  it("carries an item's captured revision from open through listing the saved thread", async () => {
    const contentHash = "sha256:" + "3e".repeat(32);
    const item = { startLine: 36, endLine: 38, anchor: "2. Verify", block: "list_item" as const, contentHash };
    await port.openThread({ kind: "file", path, placement: item });
    expect(wire("comments.thread_open")[0].subject).toMatchObject({ block: "list_item", contentHash });
    const [{ thread }] = (await port.listThreads({ kind: "file", path })).threads;
    expect(thread.location).toMatchObject({ contentHash, startLine: 36, endLine: 38 });
  });

  it("keeps a page component's kind from open through listing the saved thread", async () => {
    const tag = { startLine: 20, endLine: 22, anchor: '<TicketClose id="T-603">', block: "component" as const };
    await port.openThread({ kind: "file", path, placement: tag });
    expect(wire("comments.thread_open")[0].subject).toMatchObject({ block: "component" });
    const [{ thread }] = (await port.listThreads({ kind: "file", path })).threads;
    expect(thread.location).toMatchObject({ block: "component", startLine: 20, endLine: 22 });
  });

  it("refuses a file thread without the lines it is about, before any call", async () => {
    await expect(port.openThread({ kind: "file", path })).rejects.toMatchObject({ code: "invalid" });
    expect(wire("comments.thread_open")).toEqual([]);
  });

  it("maps a moved anchor and a change entry into view types", async () => {
    const opened = await port.openThread({ kind: "file", path, placement });
    backend.comments.anchor(opened.id, {
      start_line: 12, end_line: 16, state: "drifted", change_id: "c1", change_ref: "FC-3", updated_at: 5,
    });
    const [{ thread }] = (await port.listThreads({ kind: "file", path })).threads;
    expect(thread.location).toMatchObject({
      startLine: 12, endLine: 16, placedStartLine: 9, placedEndLine: 13, state: "drifted", changeAlias: "FC-3",
    });
    expect(await port.observeFile(path)).toEqual({
      path, tracked: true, exists: true, changed: false, projectId: null, change: null,
    });
    expect(wire("comments.file_observe")).toEqual([{ path }]);
    await port.listFileChanges(path, { olderThan: 4, limit: 500 });
    expect(wire("comments.file_changes_list")).toEqual([{ path, before: 4, limit: 100 }]);
  });

  it("tells a backend's 'no project' apart from an answer that does not say", async () => {
    const answers: Array<Record<string, unknown>> = [
      { path: "/a.md", tracked: true, exists: true, changed: false, project_id: null, change: null },
      { path: "/a.md", tracked: true, exists: true, changed: false, project_id: "p1", change: null },
      { path: "/a.md", tracked: true, exists: true, changed: false, change: null },
      { path: "/a.md", tracked: true, exists: true, changed: false, project_id: 7, change: null },
    ];
    const stub = createRuntimeCommentsPort({ observeFile: async () => answers.shift() } as never);
    expect((await stub.observeFile("/a.md")).projectId).toBeNull();
    expect((await stub.observeFile("/a.md")).projectId).toBe("p1");
    expect((await stub.observeFile("/a.md")).projectId).toBeUndefined();
    expect((await stub.observeFile("/a.md")).projectId).toBeUndefined();
  });
});

describe("comments port: decision subjects", () => {
  function seeded(projectId: string | null = "p1") {
    const decision = backend.seedDecision({ project_id: projectId ?? undefined, title: "Pick a database" });
    const subject: CommentSubjectInput = {
      kind: "decision", decisionId: decision.id, alias: decision.ref, title: decision.title, projectId,
    };
    return { decision, subject };
  }

  it("opens and lists a decision's threads by its id, naming the shown project as the expected one", async () => {
    const { decision, subject } = seeded();
    expect(port.subjectKey(subject)).toBe(decision.id);
    const thread = await port.openThread(subject);
    expect(thread.subjectAlias).toBe(decision.ref);
    await port.openThread({ ...subject, projectId: null });
    expect(wire("comments.thread_open")).toEqual([
      { subject: { kind: "decision", v: 1, decisionId: decision.id }, expect_project_id: "p1" },
      // A view of every project expects none.
      { subject: { kind: "decision", v: 1, decisionId: decision.id } },
    ]);
    const page = await port.listThreads(subject, { entryLimit: 5 });
    expect(wire("comments.threads_list")).toEqual([
      { subject: { kind: "decision", decisionId: decision.id }, entry_limit: 5 },
    ]);
    expect(page.threads.map(({ thread: view }) => view.subjectAlias)).toEqual([decision.ref, decision.ref]);
  });

  it("summarises decisions in batches with their open-thread counts and latest author", async () => {
    const { decision, subject } = seeded();
    const first = await port.openThread(subject);
    const entry = await port.appendComment(first.id, "Which one?");
    const closed = await port.openThread(subject);
    await port.closeThread(closed.id);
    const ids = [decision.id, ...Array.from({ length: 200 }, (_, i) => `missing-${i}`)];
    expect(await port.listDecisionSummaries([...ids, decision.id])).toEqual([{
      decisionId: decision.id, decisionRef: decision.ref, title: "Pick a database", count: 1, openThreads: 1, state: "open",
      latest: { id: entry.id, preview: "Which one?", createdAt: entry.createdAt, author: { kind: "user", label: "User" } },
    }]);
    expect(wire("comments.decision_summaries")).toEqual([
      { decision_ids: ids.slice(0, 200) }, { decision_ids: ids.slice(200) },
    ]);
  });

  it("lists a project's discussed decisions by project, newest activity first, with their refs", async () => {
    const { decision: older, subject: olderSubject } = seeded();
    const { decision: newer, subject: newerSubject } = seeded();
    seeded("p2");
    await port.appendComment((await port.openThread(olderSubject)).id, "First");
    // Within one millisecond neither is the newer one.
    await new Promise(resolve => setTimeout(resolve, 5));
    await port.appendComment((await port.openThread(newerSubject)).id, "Later");
    const read = await port.listProjectDecisionSummaries("p1");
    expect(read.more).toBe(false);
    expect(read.rows.map((row) => [row.decisionId, row.decisionRef, row.count])).toEqual([
      [newer.id, newer.ref, 1], [older.id, older.ref, 1],
    ]);
    expect(wire("comments.decision_summaries").at(-1)).toEqual({ project_id: "p1" });
  });

  it("refuses a summary it cannot read rather than showing a count it does not have", async () => {
    const answers: Array<Record<string, unknown>> = [
      { decision_id: "d1", count: 2, state: "open", latest: null },
      { decision_id: "d1", count: 2, open_threads: -1, state: "open", latest: null },
      { decision_id: "d1", count: 2, open_threads: 1, state: "maybe", latest: null },
    ];
    const stub = createRuntimeCommentsPort({
      listDecisionSummaries: async () => ({ summaries: [answers.shift()] }),
    } as never);
    for (let i = 0; i < 3; i++) {
      await expect(stub.listDecisionSummaries(["d1"])).rejects.toBeInstanceOf(CommentsPortError);
    }
  });

  it("refuses a decision in another project, or one that is gone, before anything is written", async () => {
    const { decision, subject } = seeded("p2");
    await expect(port.openThread({ ...subject, projectId: "p1" })).rejects.toMatchObject({
      code: "failed", message: `${decision.ref} belongs to another project`,
    });
    backend.decisions.delete(decision.id);
    await expect(port.openThread(subject)).rejects.toMatchObject({
      code: "not_found", message: expect.stringMatching(/decision not found/i),
    });
    expect(backend.comments.threads.size).toBe(0);
  });
});

it("projects recorded agent mentions for filtering without exposing delivery addresses", async () => {
  const thread = await port.openThread(taskSubject);
  backend.comments.storeEntry(thread.id, {
    body: "Question",
    metadata: { v: 1, mentions: [{
      label: "Tech", recipient: { project_id: "p1", kind: "nexus-agent", source: "gateway", target_id: "agent1" },
    }] },
  });
  const page = await port.listEntries(thread.id);
  expect(page.entries[0].agentMentions).toEqual([{ projectId: "p1", label: "Tech" }]);
});

describe("project surface threads", () => {
  it("pages the project read, keeps each thread once and excludes foreign, unscoped and board rows", async () => {
    const runtime = domainCommentsRuntime();
    const thread = await port.openThread(fileSubject);
    await port.appendComment(thread.id, "A note");
    const page = await runtime.listThreads({ project_id: "p1" }, { entry_limit: 1 });
    const row = page.threads[0];
    const path = "/project/plans/test.md";
    const file = { ...row.thread, subject_kind: "file", subject_key: path, id: "page",
      subject: { kind: "file", v: 1, path, startLine: 3, endLine: 4, block: "paragraph", anchor: "example" } };
    const mark = { ...file, id: "mark", subject_kind: "file_mark",
      subject: { kind: "file_mark", v: 1, path, number: 2, page: 1, version: 5 } };
    const cursors: (number | undefined)[] = [];
    const adapter = createRuntimeCommentsPort({ ...runtime, listThreads: async (filter, options) => {
      expect(filter).toEqual({ project_id: "p1" });
      expect(options).toMatchObject({ surface_previews: true, thread_limit: 50, entry_limit: 1 });
      cursors.push(options?.threads_before);
      return options?.threads_before ? { ...page, threads: [
        { ...row, thread: file, is_project_page: true, entries: [],
          latest: { ...row.entries[0], preview: "The latest" } },
        { ...row, thread: mark, entries: [] },
      ] } : { ...page, threads_before: 3, threads: [
        row, { ...row, thread: { ...row.thread, project_id: null } },
        { ...row, thread: { ...row.thread, project_id: "other" } },
        { ...row, thread: { ...row.thread, subject_kind: "task" } },
      ] };
    } });
    expect(await adapter.listProjectSurfaceThreads("p1")).toMatchObject([
      { source: "file_range", threadId: thread.id, location: "Lines 3–5", latest: { preview: "A note" } },
      { source: "page", threadId: "page", path, subject: { kind: "file", path, projectId: "p1" }, latest: { preview: "The latest" } },
      { source: "file_mark", threadId: "mark", subject: null, location: "Mark 2 · Page 1 · Version 5" },
    ]);
    expect(cursors).toEqual([undefined, 3]);
  });

  it("rejects a non-advancing cursor", async () => {
    const adapter = createRuntimeCommentsPort({ ...domainCommentsRuntime(), listThreads: async () => ({
      threads: [], threads_before: 4, last_sent: null,
    }) });
    await expect(adapter.listProjectSurfaceThreads("p1")).rejects.toThrow(/cursor/i);
  });
});

it("carries the stored dispatch key through the addressed view and each receipt state", async () => {
  const runtime = domainCommentsRuntime();
  const given = "lens-comment:0ffaf567-6232-42ec-86c4-cc87dc9faaa5";
  const keyed = createRuntimeCommentsPort({
    ...runtime,
    async address(...args) {
      const result = await runtime.address(...args);
      return { ...result, recipients: result.recipients.map(row => ({ dispatch_key: given, ...row })) };
    },
  });
  const thread = await keyed.openThread(taskSubject);
  const entry = await keyed.appendComment(thread.id, "Ping");
  const { recipients } = await keyed.addressEntry(entry.id, [{ recipient: coordinator, label: "triage" }]);
  const { snapshotId: id, dispatchKey } = recipients[0];
  expect(dispatchKey).toMatch(/^lens-comment:[0-9a-f-]{36}$/);
  await keyed.recordReceipt(id, { state: "unknown", detail: "timeout", dispatchKey });
  await keyed.recordReceipt(id, { state: "accepted_by_bus", providerId: "lens.nexus", messageId: "m_2", dispatchKey });
  // What was accepted stays accepted: a late refusal only gets that answer.
  await keyed.recordReceipt(id, { state: "failed", detail: "refused", dispatchKey });
  expect(wire("comments.receipt_record")).toEqual([
    { entry_recipient_id: id, state: "unknown", detail: "timeout", dispatch_key: dispatchKey },
    { entry_recipient_id: id, state: "accepted_by_bus", provider_id: "lens.nexus", message_id: "m_2", dispatch_key: dispatchKey },
    { entry_recipient_id: id, state: "failed", detail: "refused", dispatch_key: dispatchKey },
  ]);
});

it.each([
  [taskSubject, { kind: "task", taskId: "a1" }, "a1"],
  [fileSubject, { kind: "file_range", projectId: "p1", path: "docs/plan.md" }, "p1:docs/plan.md"],
  [{ kind: "file", path: "/docs/plan.md" } as const, { kind: "file", path: "/docs/plan.md" }, "/docs/plan.md"],
  [{ kind: "element", owner: "acme.boards", elementId: "one", projectId: "p1", title: "A sketch", link: "lens://one" } as const,
    { kind: "element", owner: "acme.boards", elementId: "one", projectId: "p1" }, '["p1","acme.boards","one"]'],
] as const)("binds a shared watch to the displayed subject %o", (subject, filter, key) => {
  const stop = vi.fn();
  const subscribeSubject = vi.fn((_filter: unknown, _refresh: () => void) => stop);
  const shared = createRuntimeCommentsPort({ ...domainCommentsRuntime(), subscribeSubject });
  const listener = vi.fn();
  const unsubscribe = shared.subscribe(listener, subject);
  expect(subscribeSubject).toHaveBeenCalledWith(filter, expect.any(Function));
  subscribeSubject.mock.calls[0][1]();
  expect(listener).toHaveBeenCalledWith({ threadId: null, change: null, subjectKind: subject.kind, subjectKey: key });
  unsubscribe();
  expect(stop).toHaveBeenCalledOnce();
});

it("carries the links to files both ways, and names none where there are none", async () => {
  const runtime = domainCommentsRuntime();
  const thread = await port.openThread(taskSubject);
  const saved = await runtime.append(thread.id, { kind: "note", body: "x" });
  const append = vi.fn(async (_thread: string, input: Parameters<typeof runtime.append>[1]) => ({ ...saved, body: input.body, attachments: input.attachments }));
  const linked = createRuntimeCommentsPort({ ...runtime, append });
  const files = [{ id: "f", name: "plan.pdf", type: "application/pdf", size: 8 }];
  const entry = await linked.appendComment(thread.id, "", undefined, undefined, undefined, files);
  expect(append.mock.calls[0]![1]).toEqual({ kind: "note", body: "",
    attachments: [{ attachment_id: "f", name: "plan.pdf", type: "application/pdf", size: 8 }] });
  expect(entry.attachments).toEqual(files);
  const plain = await linked.appendComment(thread.id, "Text");
  expect(append.mock.calls[1]![1]).toEqual({ kind: "note", body: "Text" });
  expect(plain).not.toHaveProperty("attachments");
  expect(linked.attachments).toBeUndefined();
});

it("exposes deliveryStates capability defaulting to false and honoring runtime capabilities", () => {
  const defaultPort = createRuntimeCommentsPort(domainCommentsRuntime());
  expect(defaultPort.capabilities).toEqual({ deliveryStates: false });

  const enabledPort = createRuntimeCommentsPort({
    ...domainCommentsRuntime(),
    capabilities: { deliveryStates: true },
  });
  expect(enabledPort.capabilities).toEqual({ deliveryStates: true });
});
