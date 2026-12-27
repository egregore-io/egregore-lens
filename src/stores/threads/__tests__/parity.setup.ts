import { domainActionItemsRuntime } from "@/runtime/agui/__tests__/fakeActionItemsBackend";
import { boardThreadSubject, prepareBoardTransition } from "@/stores/actionColumns/threadLifecycle";
import { LENS_COMMENT_THREADS_REFRESH_EVENT } from "@/lib/protocol";
import type { LensCommentsRuntime } from "@/runtime/LensRuntimeContract";
import { commentsOverNexus } from "@/runtime/agui/__tests__/fakeCommentsStore";
import { fileReview } from "@/runtime/implementations/fileReview";
import { guardedStore } from "./guardedStore";
import { computer, lensClient } from "./lensClient";

/**
 * Every file is there, in no project. The suites hold the texts themselves, so
 * the lines a comment is made on are written into the file when it is made.
 */
function anyFile() {
  const machine = computer();
  const { stat, read } = machine.host;
  machine.host.realpath = async path => path;
  machine.host.stat = async path => await stat(path) ?? { size: 0, mtimeNs: 1n, identity: path };
  machine.host.read = async (path, max) => await read(path, max) ?? new Uint8Array();
  const texts = new Map<string, string[]>();
  return {
    machine,
    commented({ path, startLine, endLine, anchor }: { path: string; startLine: number; endLine: number; anchor: string }) {
      const lines = texts.get(path) ?? [];
      anchor.split("\n").forEach((line, at) => { lines[startLine - 1 + at] = line; });
      lines.length = Math.max(lines.length, endLine);
      texts.set(path, lines);
      machine.write(path, Array.from(lines, line => line ?? "").join("\n"));
    },
  };
}

function start() {
  const { machine, commented } = anyFile();
  const store = guardedStore();
  const { comments } = lensClient(store, "system:lens", {
    machine,
    // The suites' tickets leave out what the Board always serves.
    ticket: item => ({ ...item, egregoreProjectId: item.egregoreProjectId ?? "", status: item.status ?? "todo", updatedAt: item.updatedAt ?? 1 }),
    former: { review: fileReview },
  });
  return { comments, commented, store };
}
let current = start();
/** What a broken answer says about a comment, by the ID that the store gave it. */
const garbled = new Map<string, object>();

/** The suites name records by order (`thread-1`, `entry-2`). The store gives them random IDs. */
function names() {
  const real = new Map<string, string>();
  for (const [table, name] of [["comment_threads", "thread"], ["comment_entries", "entry"], ["comment_entry_recipients", "snap"],
    ["comment_entry_receipts", "receipt"], ["comment_thread_recipients", "recipient"]] as const) {
    current.store.rows(table).forEach((row, at) => real.set(String(row.id), `${name}-${at + 1}`));
  }
  const short = new Map([...real].map(([id, name]) => [name, id]));
  const wrong = (value: unknown): unknown => Array.isArray(value) ? value.map(wrong)
    : value && typeof value === "object" ? { ...Object.fromEntries(Object.entries(value).map(([key, item]) => [key, wrong(item)])),
      // The suites call a comment by its number, which a store with addresses does not show.
      ...("thread_id" in value && "address" in value ? { address: undefined } : undefined),
      ...("id" in value ? garbled.get(String(value.id)) : undefined) } : value;
  const walk = (value: unknown, ids: Map<string, string>): unknown => typeof value === "string" ? ids.get(value) ?? value
    : Array.isArray(value) ? value.map(item => walk(item, ids))
      : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, walk(item, ids)])) : value;
  return { toStore: <T>(value: T) => walk(value, short) as T, toSuite: <T>(value: T) => walk(wrong(value), real) as T };
}

type Args = Record<string, never>;
const commands: Record<string, (runtime: LensCommentsRuntime, args: Args) => Promise<unknown>> = {
  thread_open: (runtime, { subject, ...options }) => {
    const { kind, path, range, quote } = subject as { kind: string; path: string; range?: { startLine: number; endLine: number }; quote: string };
    if (kind === "file") current.commented(subject);
    // The stand-in's one folder of the project "p1".
    if (range) current.commented({ path: "/work/one/" + path, ...range, anchor: quote });
    return runtime.openThread(subject, options);
  },
  threads_list: (runtime, { subject, project_id, ...options }) =>
    runtime.listThreads({ ...(subject ? { subject } : {}), ...(project_id ? { project_id } : {}) }, options),
  entries_list: (runtime, { thread_id, ...options }) => runtime.listEntries(thread_id, options),
  entry_append: (runtime, { thread_id, ...input }) => runtime.append(thread_id, input as never),
  thread_close: (runtime, { thread_id }) => runtime.closeThread(thread_id),
  thread_reopen: (runtime, { thread_id }) => runtime.reopenThread(thread_id),
  recipients_list: (runtime, { thread_id, ...options }) => runtime.listRecipients(thread_id, options),
  recipient_add: (runtime, { thread_id, recipient, expected_membership, expected_links }) =>
    runtime.addRecipient(thread_id, recipient, expected_membership, expected_links),
  recipient_remove: (runtime, { thread_id, recipient_id }) => runtime.removeRecipient(thread_id, recipient_id),
  entry_address: (runtime, { entry_id, recipients }) => runtime.address(entry_id, recipients),
  receipt_record: (runtime, { entry_recipient_id, ...receipt }) => runtime.recordReceipt(entry_recipient_id, receipt as never),
  file_observe: (runtime, { path }) => runtime.observeFile(path),
  file_changes_list: (runtime, { path, ...options }) => runtime.listFileChanges(path, options),
  task_summaries: (runtime, { task_ids }) => runtime.listTaskSummaries(task_ids),
  decision_summaries: (runtime, { decision_ids, project_id }) =>
    project_id ? runtime.listProjectDecisionSummaries(project_id) : runtime.listDecisionSummaries(decision_ids),
  file_unsent_list: (runtime, { path, ...options }) => runtime.listFileUnsent!(path, options),
};

commentsOverNexus.use = {
  taskThreadCount: id => current.store.rows("comment_threads").filter(row => row.subject_kind === "task" && row.subject_key === id).length,
  async ticketChanged(item) {
    const visit = current;
    const board = domainActionItemsRuntime();
    const project = item.egregoreProjectId ?? "";
    const { columns } = await board.listColumns(project);
    const column = columns.find(c => c.id === item.status);
    if (!column) throw new Error("Missing ticket column");
    const source = { generation: () => current === visit ? 1 : null, actionItems: board };
    const close = await prepareBoardTransition(visit.store.client("system:lens"), source, {
      kind: "task", subject: boardThreadSubject("task", item.id), key: item.id,
      projectId: project || null, subjectRef: item.ref ?? null,
    }, { state: column.kind, ownerRevision: item.updatedAt, mutationId: crypto.randomUUID(), nowMs: Date.now() });
    await close();
  },
  async decisionChanged({ id, project_id, ref, state, revision }) {
    const visit = current;
    const close = await prepareBoardTransition(visit.store.client("system:lens"), {
      generation: () => current === visit ? 1 : null, actionItems: domainActionItemsRuntime(),
    }, { kind: "decision", subject: boardThreadSubject("decision", id), key: id, projectId: project_id, subjectRef: ref },
    { state, ownerRevision: revision, mutationId: crypto.randomUUID(), nowMs: Date.now() });
    await close();
  },
  // Where a suite only announces a change, that stands for one in the store.
  subscribeSubject(subject, invalidate) {
    const stop = current.comments.subscribeSubject!(subject, invalidate);
    window.addEventListener(LENS_COMMENT_THREADS_REFRESH_EVENT, invalidate);
    return () => {
      window.removeEventListener(LENS_COMMENT_THREADS_REFRESH_EVENT, invalidate);
      stop();
    };
  },
  subscribeChanges: invalidate => {
    const stop = current.comments.subscribeChanges!(invalidate);
    window.addEventListener(LENS_COMMENT_THREADS_REFRESH_EVENT, invalidate);
    return () => {
      window.removeEventListener(LENS_COMMENT_THREADS_REFRESH_EVENT, invalidate);
      stop();
    };
  },
  async handle(command, args) {
    const run = commands[command.slice("comments.".length)];
    if (!run) throw new Error(`${command}: not available in the shared discussions`);
    const answer = await run(current.comments, names().toStore(args) as Args);
    return names().toSuite(answer);
  },
  storeEntry: (threadId, entry, hasTicket) => {
    const thread = current.store.rows("comment_threads").find(row => row.id === names().toStore(threadId));
    if (thread?.subject_kind === "task" && !hasTicket(String(thread.subject_key))) throw new Error("Ticket not found");
    const row = names().toStore(entry);
    // The table would take these for something else: nothing for the default, a number for text.
    const mistaken = ("source" in entry && entry.source === undefined) || typeof entry.reply_capability_id === "number"
      || (entry.source === "local_reply_door" && !("reply_to_entry_id" in entry));
    if (!mistaken) {
      try {
        const stored = current.store.storeEntry(names().toStore(threadId), row);
        return names().toSuite(stored);
      } catch (error) {
        if (!/constraint failed|cannot be bound/.test(String(error))) throw error;
      }
    }
    // The suite asks what the screen does with a broken row. The answer is broken instead.
    const { id } = current.store.storeEntry(names().toStore(threadId), { body: entry.body });
    garbled.set(id, { author: { type: "user", id: "user", label: "User" }, relay: null, kind: "note", source: "local_user", ...row });
    return names().toSuite({ ...row, id, thread_id: threadId } as never);
  },
  garble: (id, fields) => { garbled.set(names().toStore(id), fields); },
  threads: () => new Map(current.store.rows("comment_threads").map(thread => {
    const entries = current.store.rows("comment_entries").filter(entry => entry.thread_id === thread.id);
    return names().toSuite([String(thread.id), { ...thread, entries }] as const) as never;
  })),
  receipts: () => names().toSuite(current.store.rows("comment_entry_receipts")) as never,
  reset: () => { garbled.clear(); current = start(); },
};
