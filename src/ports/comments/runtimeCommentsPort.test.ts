// @vitest-environment jsdom
// The comments port over the REAL `comments` runtime bindings and a fake
// backend behind `window.lensElectron`: the exact wire arguments each port
// call produces, and how stored rows map into the UI's types.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PersistedActionItem } from "@/runtime/implementations/tauriDomains";
import {
  createFakeActionItemsBackend,
  domainCommentsRuntime,
} from "@/runtime/agui/__tests__/fakeActionItemsBackend";
import { CommentsPortError, type CommentSubjectInput } from "./CommentsPort";
import { backendMessage, createRuntimeCommentsPort } from "./runtimeCommentsPort";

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
  range: { startLine: 3, endLine: 5, startColumn: 2, endColumn: undefined },
  quote: "Build only the storage.",
  headingPath: ["Plan", "Scope"],
};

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
          range: { startLine: 3, endLine: 5, startColumn: 2 },
          quote: "Build only the storage.",
          headingPath: ["Plan", "Scope"],
        },
        title: "Scope",
      },
    ]);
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
      targetId: "prism",
    });
    await port.listRecipients(thread.id);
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
          target_id: "prism",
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
    const commands = backend.state.calls.map((call) => call.command);
    expect(commands.every((command) => command.startsWith("comments."))).toBe(true);
    expect(commands.filter((command) => /send|admit|relay|receipt|deliver/.test(command))).toEqual([]);
  });
});

describe("comments port: mapping stored rows", () => {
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
      author: { type: "agent", id: "prism", label: "Prism" },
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

  it("keeps receipts as recorded and never upgrades an unknown state", async () => {
    const thread = await port.openThread(taskSubject);
    const entry = await port.appendComment(thread.id, "Ping");
    backend.comments.admit(entry.id, [
      { target: "prism", state: "accepted_by_bus" },
      { target: "bravo", state: "delivered" },
      { target: "atlas", state: null },
    ]);
    const [page] = (await port.listThreads(taskSubject)).threads;
    expect(page.entries[0].delivery).toEqual([
      { recipientLabel: "prism", state: "accepted_by_bus", detail: "" },
      { recipientLabel: "bravo", state: "unknown", detail: "" },
      { recipientLabel: "atlas", state: null, detail: "" },
    ]);
  });

  it("rejects with a typed error carrying the backend's words", async () => {
    const thread = await port.openThread(taskSubject);
    await port.closeThread(thread.id);
    await expect(port.appendComment(thread.id, "Late")).rejects.toMatchObject({
      code: "thread_closed",
      message: `comment thread is closed: ${thread.id}`,
    });
    await expect(port.openThread({ kind: "task", taskId: "gone" })).rejects.toBeInstanceOf(
      CommentsPortError,
    );
    await expect(port.openThread({ kind: "task", taskId: "gone" })).rejects.toMatchObject({
      code: "not_found",
      message: "action item not found: gone",
    });
    expect(
      backendMessage(
        "Error invoking remote method 'lens:invoke': Error: comments.entry_append: comment body cannot be empty",
      ),
    ).toBe("comment body cannot be empty");
  });

  it("files subjects under the backend's keys", () => {
    expect(port.subjectKey(taskSubject)).toBe("a1");
    expect(port.subjectKey(fileSubject)).toBe("p1:docs/plan.md");
    expect(port.subjectKey({ ...fileSubject, projectId: undefined } as CommentSubjectInput)).toBe(
      ":docs/plan.md",
    );
  });
});
