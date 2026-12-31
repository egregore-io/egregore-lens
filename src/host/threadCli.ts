import type { ThreadAuthority } from "../threads/commands";
import { parseEntryAddress } from "../threads/entryAddress";
import type { discussionLookup } from "../threads/lookup";
import { readDiscussion } from "../threads/storage/discussion";
import { entriesSnapshot } from "../threads/storage/entries";
import { threadsList } from "../threads/storage/list";
import { placeNow, textOf } from "../threads/storage/envelope";
import { nextEntryAddress } from "../threads/storage/entryAddress";
import { decisionFollowup, prepare, subjectClosure } from "../threads/storage/mutations";
import { prepareOpen } from "../threads/storage/open";
import { replyTarget } from "../threads/storage/replyTarget";
import { LensStoreError, type LensStoreTransport } from "../threads/storage/transport";

type Found = Awaited<ReturnType<ReturnType<typeof discussionLookup>>> & {
  owner: Awaited<ReturnType<ThreadAuthority["resolve"]>>;
};
type Visit = {
  store: LensStoreTransport;
  source: string;
  localGateway?: string | null;
  ticket?(id: string): Promise<Found["owner"]>;
  /** The agent's name as Nexus knows it. */
  name(agentId: string): Promise<string>;
  links(projectId: string | null): Promise<Parameters<typeof replyTarget>[4]>;
  lookup(query: { ref: string } | { threadId: string }): Promise<Found>;
};
type Frame = { method: string; args: Record<string, unknown>; agentId: string | null };

function requireValue(value: unknown): asserts value {
  if (!value) throw new LensStoreError("invalid_params", "Invalid discussion request");
}

// Only the private, profile-bound socket supplies agentId. No caller names,
// owner descriptors or delivery evidence are accepted in command arguments.
const FORBIDDEN_DETAIL = new WeakSet<LensStoreError>();

function forbiddenWithDetail(message: string): LensStoreError {
  const error = new LensStoreError("forbidden", message);
  FORBIDDEN_DETAIL.add(error);
  return error;
}

function closedDiscussionMessage(thread: { closed_at: number | null; closed_reason?: string | null }): string {
  const when =
    typeof thread.closed_at === "number" && Number.isFinite(thread.closed_at)
      ? new Date(thread.closed_at).toISOString()
      : null;
  const reason = typeof thread.closed_reason === "string" && thread.closed_reason.trim()
    ? thread.closed_reason.trim()
    : null;
  const reopenHint = "Ask the operator to reopen it in Lens.";
  if (reason && when) {
    return `This discussion was closed (${reason}) at ${when}. The reply was not sent. ${reopenHint}`;
  }
  if (when) {
    return `This discussion was closed by the operator at ${when}. The reply was not sent. ${reopenHint}`;
  }
  if (reason) {
    return `This discussion is closed (${reason}). The reply was not sent. ${reopenHint}`;
  }
  return `This discussion is closed. The reply was not sent. ${reopenHint}`;
}

export function threadCli(visit: Visit) {
  const { store } = visit;
  /** What the message to an agent leaves out: the lines as they are now, the headings above them and the marked text. */
  async function placeOf(thread: Found["thread"], owner: Found["owner"]) {
    try {
      const { revision } = await store.read({ subject: owner.subject, table: "comment_threads", columns: ["id"], limit: 1 });
      return await placeNow(store, { subject: owner.subject, revision, thread }, textOf(owner));
    } catch {
      return { path: owner.path };
    }
  }
  async function run({ method, args, agentId }: Frame) {
    requireValue(args && typeof args === "object" && !Array.isArray(args));
    if (method === "comments.entries_list") {
      const { thread_id, before, limit } = args;
      requireValue(Object.keys(args).every(k => ["thread_id", "before", "limit"].includes(k))
        && typeof thread_id === "string" && (before === undefined || typeof before === "number")
        && (limit === undefined || typeof limit === "number"));
      const { thread, owner } = await visit.lookup({ threadId: thread_id });
      requireValue(thread.id === thread_id);
      const { page } = await entriesSnapshot(store, owner.subject, thread, { before, limit });
      await owner.assertCurrent();
      return page;
    }
    if (method === "comments.threads_list") {
      if (typeof args.thread_id === "string" && args.thread_id.trim()) {
        const { thread_id, entry_limit, thread_limit } = args;
        requireValue(Object.keys(args).every(k => ["thread_id", "entry_limit", "thread_limit"].includes(k))
          && (entry_limit === undefined || (typeof entry_limit === "number" && Number.isInteger(entry_limit) && entry_limit >= 1 && entry_limit <= 100))
          && (thread_limit === undefined || (typeof thread_limit === "number" && Number.isInteger(thread_limit) && thread_limit >= 1 && thread_limit <= 50)));
        const query = /^TH-[1-9][0-9]*$/.test(thread_id) ? { ref: thread_id } : { threadId: thread_id };
        const { thread, owner } = await visit.lookup(query);
        const { page } = await entriesSnapshot(store, owner.subject, thread, { limit: entry_limit });
        await owner.assertCurrent();
        const resolved = thread.subject_kind === "file" && owner.path
          ? { ...thread, subject: { ...thread.subject, path: owner.path } }
          : thread;
        return { threads: [{ thread: resolved, entries: page.entries, entries_before: page.before }], threads_before: null };
      }
      const { subject, entry_limit, thread_limit, threads_before } = args;
      requireValue(visit.ticket && Object.keys(args).every(k => ["subject", "entry_limit", "thread_limit", "threads_before"].includes(k))
        && subject && typeof subject === "object" && "kind" in subject && subject.kind === "task"
        && "taskId" in subject && typeof subject.taskId === "string" && subject.taskId.trim());
      const owner = await visit.ticket(subject.taskId);
      requireValue(owner.kind === "task" && owner.key === subject.taskId);
      for (let attempt = 1; ; attempt++) {
        try {
          // The list checks each of these bounds.
          const { threads, threads_before: before } = await threadsList(store, { ...owner, lastSent: null },
            { entry_limit, thread_limit, threads_before } as Parameters<typeof threadsList>[2]);
          return { threads, threads_before: before };
        } catch (error) {
          // Somebody wrote a comment while the pages were read.
          if (attempt >= 3 || !(error instanceof LensStoreError && error.kind === "conflict")) throw error;
        }
      }
    }
    // Only the Board tool sends this private frame, after fencing the ticket and binding its caller.
    if (method === "comments.ticket_comment") {
      const { itemId, projectId, title, body, label } = args;
      requireValue(visit.ticket && Object.keys(args).length === 5 && typeof itemId === "string" && itemId.trim()
        && typeof agentId === "string" && agentId.trim() && !/[\p{Cc}\p{Cs}]/u.test(agentId)
        && typeof label === "string" && label.trim() && Array.from(label).length <= 120 && !/[\p{Cc}\p{Cs}]/u.test(label)
        && (title === null || typeof title === "string") && typeof body === "string" && body.trim()
        && Array.from(body).length <= 8000 && !/[\u0000\p{Cs}]/u.test(body));
      const owner = await visit.ticket(itemId);
      const closedTicket = subjectClosure(owner);
      if (owner.kind !== "task" || owner.key !== itemId || owner.projectId !== projectId || closedTicket) {
        throw forbiddenWithDetail(
          closedTicket
            ? `This ticket is read-only (${closedTicket}). The comment was not sent.`
            : "This ticket changed before the comment could be sent. Reload it and try again.",
        );
      }
      const entryId = crypto.randomUUID().replaceAll("-", "");
      const mutationId = crypto.randomUUID();
      const commit = await prepareOpen(store, owner, { subject: { kind: "task", v: 1, taskId: itemId }, title },
        { mutationId, nowMs: Date.now() }, undefined, undefined, { agentId, label, body, entryId });
      const thread = await commit();
      return { id: entryId, thread_id: thread.id, ref: (owner.subjectRef ? owner.subjectRef + "/" : "") + thread.ref, mutationId };
    }
    const { ref, body } = args;
    requireValue(typeof ref === "string");
    const parsed = parseEntryAddress(ref);
    if (method === "comments.thread_resolve") {
      requireValue(Object.keys(args).length === 1);
      const { thread, entry, owner } = await visit.lookup({ ref });
      return { thread, entry, ...(owner.path ? { location: await placeOf(thread, owner) } : {}) };
    }
    requireValue(method === "comments.agent_reply" && Object.keys(args).length === 2 &&
      typeof agentId === "string" && agentId.trim() && typeof body === "string" &&
      body.trim() && Array.from(body).length <= 8000 && !/[\u0000\p{Cs}]/u.test(body));
    const { owner, thread: hint, entry } = await visit.lookup({ ref });
    requireValue(parsed.threadRef === hint.ref && (!parsed.subjectRef || parsed.subjectRef === hint.subject_ref)
      && (parsed.parent ? entry?.address === parsed.address : entry === null));
    const closedSubject = subjectClosure(owner);
    if (owner.detached || closedSubject) {
      throw forbiddenWithDetail(
        owner.detached
          ? "This discussion is read-only because its file is no longer in the workspace. The reply was not sent."
          : `This discussion is read-only (${closedSubject}). The reply was not sent.`,
      );
    }
    const { subject } = owner;
    let boot: string | undefined;
    for (let attempt = 1; ; attempt++) {
      try {
        await owner.assertCurrent();
        let revision: number | undefined;
        const snapshot: LensStoreTransport = { ...store, async read(request) {
          const page = await store.read(request);
          boot ??= page.bootEpoch;
          if (boot !== page.bootEpoch) throw new LensStoreError("wrong_boot", "Store restarted");
          revision ??= page.revision;
          if (revision !== page.revision) throw new LensStoreError("stale_revision", "Discussion changed");
          return page;
        } };
        const current = await readDiscussion(snapshot, owner, hint.id, 1);
        const { thread } = current;
        const reopen = thread.state === "closed" && owner.closedReason === "decision decided"
          && thread.closed_reason === owner.closedReason;
        if (thread.state !== "open" && !reopen) {
          throw forbiddenWithDetail(closedDiscussionMessage(thread));
        }
        const parent = entry?.address;
        const target = await replyTarget(snapshot, subject, thread, {
          providerId: "lens.nexus", integrationId: "nexus", source: visit.source, localGateway: visit.localGateway,
          kind: "nexus-agent", senderId: agentId, address: parent, outbound: null,
        }, await visit.links(owner.projectId), parent ? "message" : "local_discussion");
        // The door proved who asks. An agent that was never sent anything here may answer as well.
        const label = target?.label ?? await visit.name(agentId);
        const address = await nextEntryAddress(snapshot, current, parent);
        const number = thread.entry_count + 1;
        requireValue(Number.isSafeInteger(number));
        const id = crypto.randomUUID().replaceAll("-", "");
        const nowMs = Date.now();
        const result = { id, thread_id: thread.id, address, number, ref: thread.ref + "#" + number,
          body, kind: "reply", author: { type: "agent", id: agentId, label },
          source: "local_script", relay: null, created_at: nowMs, metadata: null,
          reply_to_entry_id: null, reply_capability_id: null, recipients: [] };
        const commit = prepare(store, current, { mutationId: crypto.randomUUID(), nowMs }, "comments.agent_reply", [
          ...(reopen ? decisionFollowup(thread) : []),
          { op: "insert", table: "comment_entries", expectChanges: { min: 1, max: 1 }, row: {
            id, thread_id: thread.id, number, address, body, kind: "reply", created_at: nowMs / 1000,
            author_type: "agent", author_id: agentId, author_label: label, source: "relay",
            relay_provider_id: "lens.thread-script", relay_message_id: id,
          } },
        ], result);
        await owner.assertCurrent();
        return await commit();
      } catch (error) {
        if (attempt >= 3 || !(error instanceof LensStoreError && error.kind === "stale_revision")) throw error;
      }
    }
  }
  return {
    async answer(frame: Frame) {
      try { return { ok: true as const, result: await run(structuredClone(frame)) }; }
      catch (error) {
        const kind = error instanceof LensStoreError ? error.kind : "unavailable";
        const message = frame.method === "comments.threads_list" ? "The comments could not be read. Try again." :
          kind === "not_found" ? "Discussion not found" :
          kind === "forbidden" ? (error instanceof LensStoreError && FORBIDDEN_DETAIL.has(error) ? error.message : "This discussion cannot accept a reply from this agent.") :
          error instanceof Error && error.message === "This discussion is full, start a new one." ? error.message :
          "Discussion request failed. Check the history before trying again.";
        return { ok: false as const, kind, message };
      }
    },
  };
}
