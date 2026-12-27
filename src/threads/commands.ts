import { discussionFile, fileIdentities } from "../files/identity";
import { locationKey } from "../files/location";
import { fileThreadOwner } from "./fileOwner";
import type { LensCommentsRuntime } from "../runtime/LensRuntimeContract";
import type { CommentAppendInput, CommentLastSent, CommentSendInput, CommentThread } from "../runtime/types/comments";
import { listFileChanges, prepareFileObservation } from "./storage/observe";
import { fileId, projectId, subjectFilter, validateSubject, type Subject } from "./subjects";
import { localThreadStore, phoneThreadStore } from "./storage/host";
import { discussionFilters, readDiscussion } from "./storage/discussion";
import { entriesSnapshot } from "./storage/entries";
import { fileUnsent, threadsList } from "./storage/list";
import { prepareAppend, prepareClose, prepareReopen, subjectClosure } from "./storage/mutations";
import { prepareOpen, type FirstComment } from "./storage/open";
import { parseEntryAddress } from "./entryAddress";
import { validateMetadata } from "./storage/metadata";
import { validateAttachments } from "./storage/attachments";
import { nextEntryAddress } from "./storage/entryAddress";
import { addressing, prepareAddress, prepareAddressed } from "./storage/address";
import { prepareReceipt } from "./storage/receipts";
import { prepareRecipientRemove, recipientsList } from "./storage/participants";
import { prepareRecipientAdd } from "./storage/recipientAdd";
import { giveWay, LensStoreError, WRITE_TRIES, type LensStoreTransport } from "./storage/transport";

type Runtime = Required<Pick<LensCommentsRuntime,
  "openThread" | "append" | "closeThread" | "reopenThread" | "addRecipient" | "removeRecipient" | "listRecipients" | "address" | "addressTogether" | "recordReceipt" | "listEntries" | "listThreads" | "observeFile" | "listFileChanges" | "listFileUnsent" | "subscribeSubject">>;
type Filter = { kind: "file" | "file_range" | "file_mark"; fileId: string } | Exclude<Parameters<Runtime["subscribeSubject"]>[0], { kind: "file" | "file_range" }>;
// Only the Files host resolves a relative capture to one unambiguous physical file.
// Keep the target out of the public options and the stored range descriptor.
type RangeLocation = { target: string; project_id: string | null; file_id: string | null };
/** So many comments go out with one write. */
export const MOST_TOGETHER = 50;
type Commands = Omit<Runtime, "openThread" | "listThreads" | "subscribeSubject"> & {
  openThread(subject: Parameters<Runtime["openThread"]>[0], options?: Parameters<Runtime["openThread"]>[1],
    rangeLocation?: RangeLocation, first?: FirstComment, deliver?: CommentSendInput): ReturnType<Runtime["openThread"]>;
  listThreads(filter: { subject?: Filter; project_id?: string }, options?: Parameters<Runtime["listThreads"]>[1]): ReturnType<Runtime["listThreads"]>;
  subscribeSubject(filter: Filter, invalidate: () => void): () => void;
};
type ById = {
  operation: "comments.entry_append" | "comments.thread_close" | "comments.thread_reopen"
    | "comments.recipients_list" | "comments.recipient_remove" | "comments.recipient_add" | "comments.entries_list";
  threadId: string;
};
export type ThreadRequest =
  | ById
  | { operation: "comments.entry_address"; entryId: string }
  | { operation: "comments.receipt_record"; snapshotId: string }
  | { operation: "comments.file_observe" | "comments.file_changes_list" | "comments.file_unsent_list"; fileId: string }
  | { operation: "comments.thread_open"; subject: Subject; rangePath?: string }
  | { operation: "comments.threads_list"; kind: Owner["kind"]; key: string; projectId?: string };
type Owner = Parameters<typeof prepareOpen>[1] & { lastSent?: CommentLastSent | null;
  threadId?: string;
  physicalProjectId?: string | null;
  observation?: Parameters<typeof prepareFileObservation>[1]["file"];
 };
export type ThreadAuthority = {
  resolve(request: ThreadRequest): Promise<Owner>;
  source: Parameters<typeof prepareRecipientAdd>[5] & Parameters<typeof prepareAddress>[5];
};

function intent() {
  return { mutationId: crypto.randomUUID(), nowMs: Date.now() };
}

function id(value: string) {
  const key = typeof value === "string" ? value.trim() : "";
  if (!key || Array.from(key).length > 128 || /[\p{Cc}\p{Cs}]/u.test(key)) throw new Error("Invalid thread id");
  return key;
}

/** Construct once per authenticated visit. Only the named runtime methods leave the host. */
export function threadCommands(transport: LensStoreTransport, authority: ThreadAuthority): Commands {
  const { source } = authority;
  const generation = source.generation();
  function check() {
    if (generation === null || source.generation() !== generation) throw new LensStoreError("conflict", "Lens source changed");
  }
  // The panel and its margin share this visit. Local commits can wake both
  // without waiting for changes(), which still owns the remote cursor.
  const local = new Set<(subject: string) => Promise<void>>();
  const store: LensStoreTransport = {
    async read(request) {
      check();
      const page = await transport.read(request);
      check();
      return page;
    },
    async batch(request) {
      check();
      const result = await transport.batch(request);
      check();
      for (const refresh of local) void refresh(request.subject);
      return result;
    },
    async receipt(key) {
      check();
      const answer = await transport.receipt(key);
      check();
      return answer;
    },
    changes: (request, signal) => transport.changes(request, signal),
  };

  /** The answer to a write was lost, and its receipt proves it. It is shown as any other. */
  const recovered = (subject: string) => () => { for (const refresh of local) void refresh(subject); };

  async function authorized<T>(request: ThreadRequest, run: (owner: Owner) => Promise<T>) {
    check();
    const owner = await authority.resolve(request);
    check();
    await owner.assertCurrent();
    check();
    if (owner.detached && request.operation !== "comments.threads_list"
        && request.operation !== "comments.entries_list" && request.operation !== "comments.recipients_list") {
      throw new LensStoreError("forbidden", "Earlier file discussions are read-only");
    }
    const result = await run(owner);
    check();
    // Writes assert the owner immediately before commit. A subsequent
    // ticket transition cannot turn a confirmed commit into a failed send.
    if (request.operation.endsWith("_list")) {
      await owner.assertCurrent();
      check();
    }
    return result;
  }

  type Discussion = Awaited<ReturnType<typeof readDiscussion>>;
  function storedOwner(owner: Owner, current: Discussion): Owner {
    return owner.kind === "task" ? { ...owner, projectId: current.thread.project_id } : owner;
  }
  // Retry only a proven revision race. A lost answer or a changed visit,
  // daemon, owner or dispatch claim must never authorize a different send.
  async function delivery<T>(owner: Owner, operation: "address" | "receipt", prepare: (snapshot: LensStoreTransport,
    current: Discussion, scoped: Owner) => Promise<() => Promise<T>>) {
    const threadId = owner.threadId;
    if (!threadId) throw new LensStoreError("not_found", "Missing owning thread");
    let epoch: string | undefined;
    let project: string | null | undefined;
    for (let attempt = 1; ; attempt++) {
      if (attempt > 1) await owner.assertCurrent();
      let revision: number | undefined;
      const changed = new LensStoreError("conflict", "Discussion changed during delivery");
      const snapshot: LensStoreTransport = {
        ...store,
        async read(request) {
          const page = await store.read(request);
          epoch ??= page.bootEpoch;
          if (epoch !== page.bootEpoch) throw new LensStoreError("wrong_boot", "Lens store restarted");
          revision ??= page.revision;
          if (page.revision !== revision) throw changed;
          return page;
        },
      };
      try {
        const current = await readDiscussion(snapshot, owner, threadId, 1, undefined,
          operation === "receipt" ? "receipt" : undefined);
        if (project === undefined) project = current.thread.project_id;
        if (project !== current.thread.project_id) throw new LensStoreError("conflict", "Discussion project changed");
        const commit = await prepare(snapshot, current, storedOwner(owner, current));
        return await commit();
      } catch (error) {
        if (attempt >= WRITE_TRIES || (error !== changed &&
            !(error instanceof LensStoreError && error.kind === "stale_revision"))) throw error;
        await giveWay(attempt);
      }
    }
  }

  /**
   * To whom a new comment goes, for the write that saves it. When Lens cannot say that now, the comment is saved
   * without, and its Send tells why.
   */
  async function addressedWith(owner: Owner, revision: number, thread: CommentThread, entry: Pick<Parameters<typeof addressing>[2], "id" | "number" | "address" | "body" | "attachments">,
    deliver: CommentSendInput | undefined, nowMs: number) {
    if (!deliver || thread.subject_kind === "file_range") return [];
    try {
      return (await addressing(store.read, { subject: owner.subject, revision, thread }, { ...entry, fresh: true },
        deliver.recipients, nowMs, owner, source)).operations;
    } catch (error) {
      // Nothing is written yet, so the whole write starts over with what is there now.
      if (error instanceof LensStoreError && error.kind === "conflict") throw new LensStoreError("stale_revision", error.message);
      if (error instanceof LensStoreError && ["stale_revision", "wrong_boot", "unavailable", "timeout", "plugin_required"].includes(error.kind)) throw error;
      return [];
    }
  }

  function existing<T>(operation: ById["operation"], threadId: string,
    run: (owner: Owner, current: Discussion) => Promise<T>) {
    const key = id(threadId);
    return authorized({ operation, threadId: key }, async owner => {
      const current = await readDiscussion(store, owner, key, 1);
      return run(storedOwner(owner, current), current);
    });
  }

  return {
    subscribeSubject(filter, invalidate) {
      const [kind, key] = subjectFilter(filter);
      const request = { operation: "comments.threads_list", kind, key } as const;
      const stopped = new AbortController();
      let retry: ReturnType<typeof setTimeout> | undefined;
      let retryMs = 2000;
      let disconnected = false;
      const active = () => !stopped.signal.aborted && generation !== null && generation === source.generation();
      let watching: Owner | undefined;
      async function notify() {
        try {
          if (active()) await invalidate();
        } catch {
          // A failed view cannot reject a committed write or stop the watch.
        }
      }
      async function refresh(subject: string) {
        const owner = watching;
        if (!owner || owner.subject !== subject) return;
        try {
          if (!active()) return;
          await owner.assertCurrent();
        } catch {
          return;
        }
        if (owner === watching) void notify();
      }
      async function watch() {
        try {
          while (active()) {
            const { owner, head } = await authorized(request, async owner => {
              if (owner.kind !== kind || owner.key !== key) throw new LensStoreError("conflict", "Discussion subject changed");
              const head = await store.read({ subject: owner.subject, table: "comment_threads",
                columns: ["id"], filter: discussionFilters(owner), limit: 1 });
              return { owner, head };
            });
            if (!active()) return;
            watching = owner;
            local.add(refresh);
            if (!disconnected) void notify();
            let afterSeq = head.seq;
            while (active()) {
              const page = await store.changes({ subject: owner.subject, afterSeq,
                expectedBootEpoch: head.bootEpoch, waitMs: disconnected ? 0 : 5000 }, stopped.signal);
              if (!active()) return;
              retryMs = 2000;
              if (disconnected) {
                disconnected = false;
                break;
              }
              if (page.gap || page.bootEpoch !== head.bootEpoch || page.currentRevision !== head.revision
                  || page.events.length || page.nextSeq < afterSeq) break;
              // Nothing happened, so nothing is asked. The owner is looked at again with the next change.
              afterSeq = page.nextSeq;
            }
          }
        } catch (error) {
          if (!active()) return;
          // Let the panel re-read through the normal refusal path. Only a
          // new authorized head can resume a disconnected subscription.
          if (!disconnected) void notify();
          disconnected = true;
          if (error instanceof LensStoreError && ["unauthorized", "forbidden", "not_found", "invalid_params"].includes(error.kind)) {
            watching = undefined;
            local.delete(refresh);
            return;
          }
          if (error instanceof LensStoreError && error.kind === "unsupported") return;
          if (active()) retry = setTimeout(watch, retryMs);
          retryMs = Math.min(30000, retryMs * 2);
        }
      }
      void watch();
      return () => { stopped.abort(); clearTimeout(retry); local.delete(refresh); };
    },
    async observeFile(input) {
      const key = fileId(input);
      return authorized({ operation: "comments.file_observe", fileId: key }, async owner => {
        if (owner.kind !== "file" || owner.key !== key || !owner.observation || owner.physicalProjectId === undefined) {
          throw new LensStoreError("conflict", "File owner changed");
        }
        const commit = await prepareFileObservation(store, {
          ...owner, kind: "file", file: owner.observation, physicalProjectId: owner.physicalProjectId,
        }, intent());
        return commit();
      });
    },
    async listFileUnsent(input, { limit } = {}) {
      const key = fileId(input);
      return authorized({ operation: "comments.file_unsent_list", fileId: key }, async owner => {
        if (owner.kind !== "file" || owner.key !== key) throw new LensStoreError("conflict", "File owner changed");
        return fileUnsent(store, owner, limit);
      });
    },
    async listFileChanges(input, options = {}) {
      const key = fileId(input);
      const page = { ...options };
      return authorized({ operation: "comments.file_changes_list", fileId: key }, async owner => {
        if (owner.kind !== "file" || owner.key !== key) throw new LensStoreError("conflict", "File owner changed");
        return listFileChanges(store, { subject: owner.subject, kind: "file", key, path: owner.path }, page);
      });
    },
    async openThread(subject, options = {}, rangeLocation, first, deliver) {
      const write = first ? { first, mutationId: "first:" + first.requestId, nowMs: Date.now() } : intent();
      async function commitOpen(owner: Owner, descriptor: Subject, binding?: Awaited<ReturnType<typeof discussionFile>>,
        confirm?: () => Promise<void>) {
        const commit = await prepareOpen(store, owner, { ...settings, subject: descriptor.value }, !first ? write : { ...write, first: { ...first,
          addressed: (thread, entry, revision) => addressedWith(owner, revision, thread, { ...entry, address: entry.address! }, deliver, write.nowMs) } },
          binding, recovered(owner.subject));
        await confirm?.();
        try {
          return await commit();
        } catch (error) {
          // A retry after restart can have a different counter, timestamp or file binding.
          // Never return the speculative TH number. Read the original under current authority.
          if (!first || (error instanceof LensStoreError &&
              !["mutation_id_conflict", "duplicate_mutation_id", "conflict", "internal_error",
                "invalid_response", "timeout", "unavailable"].includes(error.kind))) throw error;
          const receipt = await store.receipt(write.mutationId).catch(() => null);
          if (!receipt?.found || receipt.receipt.subject !== owner.subject || receipt.receipt.mutationId !== write.mutationId) throw error;
          const page = await readDiscussion(store, owner, first.requestId, 1);
          const entry = page.entries[0]?.number === 1 ? page.entries[0]
            : (await entriesSnapshot(store, owner.subject, page.thread, { before: 2, limit: 1 })).page.entries[0];
          if (!entry || entry.id !== "first_" + first.requestId || entry.author.type !== "user" ||
              entry.author.id !== first.author.id || entry.body !== first.body ||
              JSON.stringify(entry.attachments ?? []) !== JSON.stringify(first.attachments ?? []) || page.thread.project_id !== owner.projectId) throw error;
          if (JSON.stringify(page.thread.subject) !== JSON.stringify(descriptor.value)) throw error;
          await owner.assertCurrent();
          recovered(owner.subject)();
          first.saved(entry);
          return page.thread;
        }
      }
      const input = structuredClone(subject);
      const settings = structuredClone(options);
      if (input.kind !== "file" && input.kind !== "file_range") {
        const descriptor = validateSubject(input);
        return authorized({ operation: "comments.thread_open", subject: descriptor }, owner => commitOpen(owner, descriptor));
      }
      check();
      const found = input.kind === "file_range" && rangeLocation ? { ...rangeLocation } : undefined;
      if (found && (found.project_id !== (input.projectId ?? null) || found.file_id === undefined
          || (input.fileId !== undefined && input.fileId !== found.file_id))) {
        throw new LensStoreError("conflict", "File location changed");
      }
      const path = input.kind === "file" ? input.path : found ? found.target : (await fileIdentities(store).locate({
        fileId: fileId(input.fileId), projectId: input.projectId ?? null,
      }))?.path;
      if (!path) throw new LensStoreError("not_found", "File not found");
      const captured = await fileThreadOwner(source, path, input.projectId);
      // The window project is only a fallback for whole files. A range is already scoped.
      if (input.kind === "file_range" && captured.projectId !== (input.projectId ?? null)) {
        throw new LensStoreError("conflict", "File project changed");
      }
      if (input.kind === "file") {
        if (captured.projectId === null) delete input.projectId;
        else input.projectId = captured.projectId;
      }
      if (found && locationKey(found.target) !== locationKey(captured.path)) {
        throw new LensStoreError("conflict", "File location changed");
      }
      const binding = await discussionFile(store, captured, found ? found.file_id : input.fileId);
      const descriptor = validateSubject({ ...input, fileId: binding.ref.fileId,
        path: input.kind === "file" ? binding.ref.path : input.path });
      return authorized({ operation: "comments.thread_open", subject: descriptor,
        ...(found ? { rangePath: captured.path } : {}) }, async owner => {
        if (found && (!owner.path || locationKey(owner.path) !== locationKey(captured.path))) {
          throw new LensStoreError("conflict", "File location changed");
        }
        return commitOpen(owner, descriptor, binding, () => captured.assertCurrent());
      });
    },
    async append(threadId, input) {
      const { requestId, deliver, ...text } = structuredClone(input) as CommentAppendInput;
      if (requestId !== undefined && (typeof requestId !== "string" ||
          !/^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/.test(requestId))) {
        throw new LensStoreError("invalid_request", "Invalid comment request ID");
      }
      const args = { ...text, thread_id: id(threadId) };
      const key = requestId?.replaceAll("-", "");
      const write = key ? { mutationId: "append:" + key, entryId: "append_" + key, nowMs: Date.now() }
        : { ...intent(), entryId: crypto.randomUUID().replace(/-/g, "") };
      for (let attempt = 1; ; attempt++) {
        try {
          return await existing("comments.entry_append", args.thread_id, async (owner, current) => {
            const { subject, thread } = current;
            const address = await nextEntryAddress(store, current, args.parent_address);
            const more = await addressedWith(owner, current.revision, thread, { id: write.entryId, number: thread.entry_count + 1, address,
              body: args.body, attachments: validateAttachments(args.attachments) }, deliver, write.nowMs);
            const commit = prepareAppend(store, current, args, { ...write, address }, owner, key ? undefined : recovered(subject), more);
            try {
              return await commit();
            } catch (error) {
              // A user retry can have a different address and timestamp. A receipt alone cannot
              // prove that a caller-supplied ID belongs to this author or these exact words.
              if (!key || (error instanceof LensStoreError && !["mutation_id_conflict", "duplicate_mutation_id",
                  "conflict", "internal_error", "invalid_response", "timeout", "unavailable"].includes(error.kind))) throw error;
              const receipt = await store.receipt(write.mutationId).catch(() => null);
              if (!receipt?.found || receipt.receipt.subject !== subject || receipt.receipt.mutationId !== write.mutationId) throw error;
              const page = await store.read({ subject, table: "comment_entries", columns: ["number"], limit: 1,
                filter: [{ col: "thread_id", op: "eq", value: thread.id }, { col: "id", op: "eq", value: write.entryId }] });
              const number = page.rows[0]?.number;
              if (typeof number !== "number" || !Number.isSafeInteger(number) || number < 1 || page.truncated) throw error;
              const saved = (await entriesSnapshot(store, subject, thread, { before: number + 1, limit: 1 })).page.entries[0];
              if (!saved || saved.id !== write.entryId || saved.number !== number || saved.author.type !== "user" ||
                  saved.author.id !== (args.author?.id.trim() ?? "user") || saved.author.label !== (args.author?.label.trim() ?? "User") ||
                  saved.source !== "local_user" || saved.body !== args.body || saved.kind !== args.kind ||
                  !saved.address || parseEntryAddress(saved.address).parent !== (args.parent_address ?? thread.ref) ||
                  JSON.stringify(saved.metadata) !== JSON.stringify(validateMetadata(args.metadata)) ||
                  JSON.stringify(saved.attachments ?? []) !== JSON.stringify(validateAttachments(args.attachments))) throw error;
              await owner.assertCurrent();
              recovered(subject)();
              return saved;
            }
          });
        } catch (error) {
          // Only a proven stale revision means the insert never committed.
          if (attempt >= WRITE_TRIES || !(error instanceof LensStoreError && error.kind === "stale_revision")) throw error;
          await giveWay(attempt);
        }
      }
    },
    async closeThread(threadId) {
      return existing("comments.thread_close", threadId, async (owner, current) => {
        const close = prepareClose(store, current, intent(), recovered(current.subject));
        await owner.assertCurrent();
        return { ...current.thread, ...await close() };
      });
    },
    async reopenThread(threadId) {
      return existing("comments.thread_reopen", threadId, async (owner, current) => ({
        ...current.thread, ...await prepareReopen(store, current, intent(), owner, recovered(current.subject))(),
      }));
    },
    async listRecipients(threadId, options = {}) {
      const page = { ...options };
      return existing("comments.recipients_list", threadId, (owner, current) =>
        recipientsList(store, current, page, owner));
    },
    async removeRecipient(threadId, recipientId) {
      const args = { thread_id: id(threadId), recipient_id: id(recipientId) };
      return existing("comments.recipient_remove", args.thread_id, async (owner, current) =>
        (await prepareRecipientRemove(store, current, args, intent(), owner))());
    },
    async address(entryId, recipients) {
      const args = { entry_id: id(entryId), recipients: structuredClone(recipients) };
      return authorized({ operation: "comments.entry_address", entryId: args.entry_id }, owner =>
        delivery(owner, "address", (snapshot, current, scoped) =>
          prepareAddress(snapshot, current, args, intent(), scoped, source)));
    },
    async addressTogether(sends) {
      const args = structuredClone(sends).map(({ entry_id, recipients }) => ({ entry_id: id(entry_id), recipients }));
      if (!args.length || args.length > MOST_TOGETHER) throw new LensStoreError("invalid_request", "Expected 1 to " + MOST_TOGETHER + " comments");
      const [first, ...others] = args;
      const request = (entryId: string) => ({ operation: "comments.entry_address", entryId }) as const;
      const ones = await Promise.all(others.map(async one => ({ args: one, owner: await authorized(request(one.entry_id), async owner => owner) })));
      return authorized(request(first!.entry_id), owner => delivery(owner, "address", async (snapshot, current, scoped) => {
        const all = [{ current, owner: scoped, args: first! }];
        for (const { args: one, owner: its } of ones) {
          if (!its.threadId) throw new LensStoreError("not_found", "Missing owning thread");
          const at = its.threadId === current.thread.id ? current : await readDiscussion(snapshot, its, its.threadId, 1);
          all.push({ current: at, owner: storedOwner(its, at), args: one });
        }
        return prepareAddressed(snapshot, all, intent(), source);
      }));
    },
    async recordReceipt(snapshotId, receipt) {
      const args = { ...structuredClone(receipt), entry_recipient_id: id(snapshotId) };
      return authorized({ operation: "comments.receipt_record", snapshotId: args.entry_recipient_id }, owner =>
        delivery(owner, "receipt", (snapshot, current, scoped) =>
          prepareReceipt(snapshot, current, args, intent(), scoped)));
    },
    async addRecipient(threadId, recipient, expected_membership, expected_links) {
      const args = structuredClone({ thread_id: id(threadId), recipient, expected_membership, expected_links });
      return existing("comments.recipient_add", args.thread_id, async (owner, current) =>
        (await prepareRecipientAdd(store, current, args, intent(), owner, source))());
    },
    async listEntries(threadId, { before, limit = 50 } = {}) {
      const key = id(threadId);
      return authorized({ operation: "comments.entries_list", threadId: key }, async owner => {
        const current = await readDiscussion(store, owner, key, before == null ? limit : 1, undefined, "history");
        if (before == null) return { thread_id: key, entries: current.entries, before: current.entries_before };
        const older = await entriesSnapshot(store, owner.subject, current.thread, { before, limit });
        if (older.revision !== current.revision) throw new LensStoreError("conflict", "Discussion changed during read");
        return older.page;
      });
    },
    async listThreads(filter, options = {}) {
      if (!filter.subject || options.surface_previews) {
        throw new LensStoreError("unsupported", "Discussion list requires a single subject");
      }
      const [kind, key] = subjectFilter(filter.subject);
      const project = filter.project_id === undefined ? undefined : projectId(filter.project_id);
      const { entry_limit, thread_limit, threads_before } = options;
      return authorized({ operation: "comments.threads_list", kind, key, projectId: project }, async owner => {
        if (kind !== owner.kind || key !== owner.key || (kind !== "task" && project !== undefined && project !== owner.projectId)) {
          throw new LensStoreError("conflict", "Discussion subject or project changed");
        }
        const { threads, threads_before: cursor, last_sent, subject_closed } = await threadsList(store,
          { ...owner, subjectClosed: subjectClosure(owner) }, { project_id: project, entry_limit, thread_limit, threads_before });
        return { threads, threads_before: cursor, last_sent, subject_closed };
      });
    },
  };
}

export async function localThreadCommands(connect: Parameters<typeof localThreadStore>[0], nexusHome: string,
  authority: ThreadAuthority): Promise<Commands> {
  const store = await localThreadStore(connect, nexusHome, () => authority.source.generation());
  return threadCommands(store, authority);
}

export function phoneThreadCommands(authority: ThreadAuthority,
  browser?: Parameters<typeof phoneThreadStore>[1]): Commands {
  return threadCommands(phoneThreadStore(() => authority.source.generation(), browser), authority);
}
