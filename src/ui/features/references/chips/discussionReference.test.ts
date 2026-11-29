import { beforeEach, describe, expect, it, vi } from "vitest";
import { installLensRuntime, type LensRuntimeContract } from "@/runtime";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import { loadDiscussionLatest, loadDiscussionReference } from "./discussionReference";

const task = { id: "task-1", ref: "T-9", title: "Check release", egregoreProjectId: "moved-project" };
const decision = { id: "decision-2", ref: "D-2", title: "Ship?", project_id: "decision-project" };
const thread = {
  id: "thread-8", ref: "TH-8", subject_kind: "task", subject_key: task.id,
  subject: { kind: "task", v: 1, taskId: task.id }, subject_ref: task.ref,
  project_id: "original-project", title: null, entry_count: 3,
};
const threadReply = { ref: thread.ref, kind: "comment_thread", thread };
const taskReply = { ref: task.ref, kind: "task", task };
const decisionReply = { ref: decision.ref, kind: "decision", decision };
const lookup = vi.fn<(ref: string) => Promise<unknown>>();
const entries = vi.fn<(id: string, options: {limit: number; before?: number}) => Promise<unknown>>();
const runtime = () => createTestRuntime({ projects: { lookupRef: lookup }, comments: { listEntries: entries } } as never);
let activeRuntime: LensRuntimeContract;

beforeEach(() => {
  lookup.mockReset().mockImplementation(async (ref) => ({ "T-9": taskReply, "TH-8": threadReply, "D-2": decisionReply })[ref]);
  entries.mockReset();
  activeRuntime = runtime();
  installLensRuntime(activeRuntime);
});

describe("a discussion alias and its stored owner", () => {
  it.each(["TH-8", "T-9/TH-8"])("resolves %s to its current ticket even when the ticket changed projects", async (written) => {
    expect(await loadDiscussionReference(written, activeRuntime)).toEqual({
      ownerKind: "task", ownerRef: task.ref, ownerId: task.id, ownerTitle: task.title, projectId: task.egregoreProjectId,
      threadRef: thread.ref, threadId: thread.id, threadTitle: null,
    });
    expect(lookup.mock.calls).toEqual([["TH-8"], ["T-9"]]);
    expect(entries).not.toHaveBeenCalled();
  });

  it("resolves a decision through its own stable id and current project", async () => {
    lookup.mockResolvedValueOnce({ ...threadReply, thread: {
      ...thread, subject_kind: "decision", subject_key: decision.id, subject_ref: decision.ref,
      subject: { kind: "decision", v: 1, decisionId: decision.id },
    } });
    expect(await loadDiscussionReference("D-2/TH-8", activeRuntime)).toMatchObject({
      ownerKind: "decision", ownerId: decision.id, ownerRef: decision.ref, projectId: decision.project_id,
    });
  });

  it.each(["T-2/TH-8", "D-2/TH-8", "TH-2", "TH-8#1", "TH-08", "T-9/TH-8/TH-9"])("refuses %s", async (written) => {
    expect(await loadDiscussionReference(written, activeRuntime)).toBeNull();
  });

  it.each([
    { ...threadReply, ref: "TH-2" },
    { ...threadReply, kind: "comment" },
    { ...threadReply, task },
    { ...threadReply, thread: { ...thread, ref: "TH-2" } },
    { ...threadReply, thread: { ...thread, subject_ref: null } },
    { ...threadReply, thread: { ...thread, subject_kind: "file", subject: { kind: "file", v: 1 } } },
    { ...threadReply, thread: { ...thread, subject: { kind: "decision", v: 1, decisionId: task.id } } },
    { ...threadReply, thread: { ...thread, subject: { ...thread.subject, taskId: "other" } } },
    { ...threadReply, thread: { ...thread, subject_key: "other" } },
  ])("requires consistent thread and subject identity", async (reply) => {
    lookup.mockResolvedValueOnce(reply);
    expect(await loadDiscussionReference("TH-8", activeRuntime)).toBeNull();
  });

  it.each([
    { ...taskReply, ref: "T-3" }, { ...taskReply, task: { ...task, id: "other" } },
    { ...taskReply, task: { ...task, ref: "T-3" } }, { ...taskReply, decision }, null,
  ])("requires one matching current owner", async (reply) => {
    lookup.mockResolvedValueOnce(threadReply).mockResolvedValueOnce(reply);
    expect(await loadDiscussionReference("TH-8", activeRuntime)).toBeNull();
  });

  it("does not look up the owner after a cancelled thread read", async () => {
    const abort = new AbortController();
    lookup.mockImplementationOnce(async () => {
      abort.abort();
      return threadReply;
    });
    expect(await loadDiscussionReference("TH-8", activeRuntime, abort.signal)).toBeNull();
    expect(lookup.mock.calls).toEqual([["TH-8"]]);
  });

  it("discards an owner read when even the same runtime is reinstalled", async () => {
    const installed = runtime();
    installLensRuntime(installed);
    lookup.mockResolvedValueOnce(threadReply).mockImplementationOnce(async () => {
      installLensRuntime(installed);
      return taskReply;
    });
    expect(await loadDiscussionReference("T-9/TH-8", installed)).toBeNull();
  });
});

const entry = (number: number, kind = "reply") => ({
  id: "e-" + number, ref: "TH-8#" + number, thread_id: thread.id, number, kind, body: "comment " + number,
  created_at: number, author: { type: "agent", id: "agent-2", label: "Alpha" },
});
const page = (rows: ReturnType<typeof entry>[], before: number | null = null) => ({
  thread_id: thread.id, entries: rows, before,
});

describe("latest comment on a resolved discussion", () => {
  it("reads only this thread, paging past newer system entries", async () => {
    const target = (await loadDiscussionReference("TH-8", activeRuntime))!;
    entries.mockResolvedValueOnce(page([entry(3, "system")], 3)).mockResolvedValueOnce(page([entry(1, "ask"), entry(2)]));
    expect(await loadDiscussionLatest(target)).toEqual({ status: "entry", entry: entry(2) });
    expect(entries.mock.calls.map(([id, options]) => [id, options.before])).toEqual([[thread.id, undefined], [thread.id, 3]]);
  });

  it.each([
    page([]), page([entry(3, "system")]),
  ])("reports an empty result after reading all pages without an authored comment", async (result) => {
    const target = (await loadDiscussionReference("TH-8", activeRuntime))!;
    entries.mockResolvedValue(result);
    expect(await loadDiscussionLatest(target)).toEqual({ status: "empty" });
  });

  it.each([
    page([entry(3, "receipt")]), { ...page([]), before: 0 }, { ...page([]), entries: {} },
    { ...page([entry(2)]), thread_id: "unrelated" },
    page([{ ...entry(2), thread_id: "unrelated" }]), page([{ ...entry(2), ref: "TH-9#2" }]),
  ])("withholds unrelated or unavailable comment text", async (result) => {
    const target = (await loadDiscussionReference("TH-8", activeRuntime))!;
    entries.mockResolvedValue(result);
    expect(await loadDiscussionLatest(target)).toEqual({ status: "unavailable" });
  });

  it("rejects a read that was cancelled while waiting for its entries", async () => {
    const target = (await loadDiscussionReference("TH-8", activeRuntime))!;
    const abort = new AbortController();
    entries.mockImplementationOnce(async () => {
      abort.abort();
      return page([entry(2)]);
    });
    expect(await loadDiscussionLatest(target, abort.signal)).toEqual({ status: "unavailable" });
  });

  it("reads newly appended comments when the same peek asks again", async () => {
    const target = (await loadDiscussionReference("TH-8", activeRuntime))!;
    entries.mockResolvedValueOnce(page([entry(2)])).mockResolvedValueOnce(page([entry(3)]));
    expect(await loadDiscussionLatest(target)).toEqual({ status: "entry", entry: entry(2) });
    expect(await loadDiscussionLatest(target)).toEqual({ status: "entry", entry: entry(3) });
  });

  it("does not use a verified id in a different installation", async () => {
    const target = (await loadDiscussionReference("TH-8", activeRuntime))!;
    installLensRuntime(runtime());
    expect(await loadDiscussionLatest(target)).toEqual({ status: "unavailable" });
    expect(entries).not.toHaveBeenCalled();
  });
});
