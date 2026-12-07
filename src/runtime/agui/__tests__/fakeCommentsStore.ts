// Test-only fake of the `comments` wire domain, mirroring
// lens/domains/comments/threads.py: typed subjects keyed like the backend,
// `TH-<n>` numbers from a counter that is never recycled, append-only
// comments (local append is always the default user author), close/reopen,
// tombstoned recipients, newest-first thread pages and oldest-first comment
// pages with exclusive cursors. Every committed write emits
// `comment_threads_changed` through the shared `emitFrame`. Failures carry the
// bridge's "<command>: <message>" prefix, as over Electron. A refused store
// (`refuse`) fails every comments command with "comment store unavailable:
// <reason>", as lens/domains/comments/availability.py does. The send side
// mirrors admission, frozen snapshots and latest receipt idempotency.
import type {
  CommentDecisionSummary,
  CommentEntry,
  CommentReceipt,
  CommentTaskSummariesResult,
  CommentThread,
  CommentThreadRecipient,
  PersistedActionItem,
} from "../../implementations/tauriDomains";

type StoredEntryInput = Pick<CommentEntry, "kind" | "author" | "source" | "relay" | "body"> &
  Partial<Pick<CommentEntry, "reply_to_entry_id" | "reply_capability_id">>;

type StoredThread = CommentThread & {
  entries: CommentEntry[];
  recipients: CommentThreadRecipient[];
};

export type FakeCommentsStore = ReturnType<typeof createFakeCommentsStore>;

/** What the comments backend reads of a decision row: its alias and project. */
type DecisionRow = { ref: string; project_id: string | null; title?: string; state?: string };

export function createFakeCommentsStore({
  emitFrame,
  tasks,
  decisions = new Map(),
  now,
}: {
  emitFrame: (name: string, value: Record<string, unknown>) => void;
  tasks: Map<string, PersistedActionItem>;
  /** action_decisions (C43): decision threads take each one's project and `D-<n>`. */
  decisions?: ReadonlyMap<string, DecisionRow>;
  now: () => number;
}) {
  const threads = new Map<string, StoredThread>();
  const counters = { thread: 0, recipient: 0, entry: 0, snapshot: 0, receipt: 0 };
  /** Every receipt recorded, in order (the backend keeps them all). */
  const receipts: CommentReceipt[] = [];
  /** Optional per-command hold: resolves when released (to stage late pages). */
  const holds = new Map<string, Array<() => void>>();
  const holding = new Set<string>();
  /** While set, every comments command is refused with this reason. */
  const refusal = { reason: null as string | null };
  /** The legacy reply listener. */
  const door = { listening: true, reason: "" };
  const admissions = new Map<string, string>();
  /**
   * The project's current runtime links (identity key -> link id), when a test
   * models them; `null`: not modelled (a chosen link is then only checked to
   * cover the rows written, as threads.require_links does).
   */
  const links = { current: null as Map<string, string> | null };
  const identityKey = (who: { project_id: string; kind: string; source: string; target_id: string }) =>
    [who.project_id, who.kind, who.source, who.target_id].join("\u0000");

  function clone<T>(value: T): T {
    return JSON.parse(JSON.stringify(value)) as T;
  }

  function fail(command: string, message: string): never {
    throw new Error(`${command}: ${message}`);
  }

  function publicThread(thread: StoredThread): CommentThread {
    const { entries: _entries, recipients: _recipients, ...rest } = thread;
    return clone({ ...rest, entry_count: thread.entries.length });
  }

  function subjectOf(command: string, raw: unknown): {
    kind: string;
    key: string;
    projectId: string | null;
    subjectRef: string | null;
    subject: Record<string, unknown>;
  } {
    const subject = (raw ?? {}) as Record<string, unknown>;
    if (subject.kind === "task") {
      const taskId = String(subject.taskId ?? "");
      return { kind: "task", key: taskId, projectId: null, subjectRef: null, subject };
    }
    if (subject.kind === "decision") {
      // As subjects.py: the decision id is the key; nothing else is accepted.
      const decisionId = String(subject.decisionId ?? "").trim();
      if (!decisionId) fail(command, "subject decisionId cannot be empty");
      const extra = Object.keys(subject).filter((key) => !["kind", "v", "decisionId"].includes(key));
      if (extra.length) fail(command, `decision subject has unknown fields: ${extra.sort().join(", ")}`);
      return { kind: "decision", key: decisionId, projectId: null, subjectRef: null, subject };
    }
    if (subject.kind === "file_range") {
      const path = String(subject.path ?? "");
      if (!path || path.startsWith("/") || path.includes("..")) {
        fail(command, "invalid file_range path");
      }
      const projectId = typeof subject.projectId === "string" ? subject.projectId : "";
      return {
        kind: "file_range",
        key: `${projectId}:${path}`,
        projectId: projectId || null,
        subjectRef: null,
        subject,
      };
    }
    if (subject.kind === "file") {
      // As subjects.py: an absolute, normalised path is the key.
      const path = String(subject.path ?? "");
      if (!path.startsWith("/") || path.split("/").slice(1).some((part) => ["", ".", ".."].includes(part))) {
        fail(command, "file path must be absolute");
      }
      const projectId = typeof subject.projectId === "string" ? subject.projectId : null;
      return { kind: "file", key: path, projectId, subjectRef: null, subject };
    }
    return fail(command, "invalid comment subject kind");
  }

  function entryPage(thread: StoredThread, before: number | null, limit: number) {
    const older = thread.entries
      .filter((entry) => before === null || entry.number < before)
      .sort((a, b) => b.number - a.number);
    const more = older.length > limit;
    const page = older.slice(0, limit).reverse();
    return {
      entries: clone(page),
      before: more && page.length ? page[0].number : null,
    };
  }

  function requireThread(command: string, id: unknown): StoredThread {
    const thread = threads.get(String(id ?? ""));
    if (!thread) fail(command, `comment thread not found: ${String(id)}`);
    return thread;
  }

  // As threads.py `_repliers`: who replied, one per way of arriving and
  // author id, newest first (a suggestion source only; no binding).
  function repliersOf(thread: StoredThread) {
    const rows = thread.entries
      .filter((entry) => entry.author?.type === "agent" && entry.author.id)
      .sort((a, b) => b.created_at - a.created_at || b.number - a.number);
    const found = new Map<string, { source: string; author_id: string; author_label: string; last_reply_at: number }>();
    for (const entry of rows) {
      const script = entry.source === "local_script"
        || (entry.source === "relay" && entry.relay?.provider_id === "lens.thread-script" && entry.relay.message_id === entry.id);
      const how = script ? "local_script" : entry.source;
      const key = `${how}\u0000${entry.author!.id}`;
      if (found.has(key)) continue;
      found.set(key, { source: how, author_id: entry.author!.id!, author_label: entry.author!.label ?? "", last_reply_at: entry.created_at });
      if (found.size >= 32) break;
    }
    return [...found.values()];
  }

  // As threads.py `_last_sent`: the newest snapshot recipient the bus accepted, any thread.
  function lastSent() {
    let best: { recipient: CommentThreadRecipient["recipient"]; label: string; sent_at: number } | null = null;
    for (const thread of threads.values()) {
      for (const entry of thread.entries) {
        for (const snapshot of entry.recipients) {
          for (const receipt of receipts) {
            if (receipt.entry_recipient_id !== snapshot.id || receipt.state !== "accepted_by_bus") continue;
            if (!best || receipt.recorded_at >= best.sent_at) {
              best = { recipient: clone(snapshot.recipient), label: snapshot.label ?? "", sent_at: receipt.recorded_at };
            }
          }
        }
      }
    }
    return best;
  }

  // The store's chosen-link precondition (threads.require_links): each chosen
  // link is still current for its identity, and every written row has one.
  function requireLinks(command: string, expected: unknown, covering: readonly CommentThreadRecipient["recipient"][]) {
    if (!Array.isArray(expected)) return;
    const proved = new Set<string>();
    for (const proof of expected as Array<{ link_id: string; recipient: CommentThreadRecipient["recipient"] }>) {
      const key = identityKey(proof.recipient);
      if (links.current && links.current.get(key) !== proof.link_id) {
        fail(command, `comment_link_changed: link ${proof.link_id} is no longer the project's link for that agent; nothing was added or admitted`);
      }
      proved.add(key);
    }
    if (covering.some((who) => !proved.has(identityKey(who)))) {
      fail(command, "comment_link_changed: a recipient has no chosen link; nothing was added or admitted");
    }
  }

  // The store's expected-membership precondition (threads.require_membership).
  function requireMembership(command: string, thread: StoredThread, expected: unknown) {
    if (!expected || typeof expected !== "object") return;
    const { active, removed } = expected as { active?: string[]; removed?: string[] | null };
    const sorted = (ids: readonly string[]) => [...new Set(ids)].sort().join("\u0000");
    const activeNow = thread.recipients.filter((row) => row.removed_at === null).map((row) => row.id);
    const removedNow = thread.recipients.filter((row) => row.removed_at !== null).map((row) => row.id);
    if (sorted(activeNow) !== sorted(active ?? []) || (Array.isArray(removed) && sorted(removedNow) !== sorted(removed))) {
      fail(command, `comment_membership_changed: who comment thread ${thread.id} goes to changed since it was read; nothing was added or admitted`);
    }
  }

  // As lens/stores/comment_lifecycle.py (built-in columns only): a ticket in
  // Done or Cancelled, a decision decided or withdrawn, is terminal.
  function terminal(kind: string, key: string): { ref: string | null; word: string } | null {
    if (kind === "task") {
      const task = tasks.get(key);
      const word = task?.status === "done" ? "done" : task?.status === "cancelled" ? "cancelled" : null;
      return task && word ? { ref: task.ref ?? null, word } : null;
    }
    if (kind === "decision") {
      const decision = decisions.get(key);
      return decision?.state === "decided" || decision?.state === "withdrawn" ? { ref: decision.ref, word: decision.state } : null;
    }
    return null;
  }

  function closedSubject(kind: string, key: string): string | null {
    const found = terminal(kind, key);
    return found ? `${found.ref ?? `this ${kind === "task" ? "ticket" : kind}`} is ${found.word}: reopen it to start a discussion` : null;
  }

  /** As lifecycle.close_for_subject + announce: after a status write. */
  function subjectStateChanged(kind: string, key: string, wasTerminal: boolean) {
    const found = terminal(kind, key);
    if (found) {
      for (const thread of [...threads.values()].sort((a, b) => refNumber(a) - refNumber(b))) {
        if (thread.subject_kind !== kind || thread.subject_key !== key || thread.state !== "open") continue;
        thread.state = "closed";
        thread.closed_at = now();
        thread.closed_reason = `${kind === "task" ? "ticket" : kind} ${found.word}`;
        changed(thread, "closed");
      }
    }
    if (Boolean(found) !== wasTerminal) {
      emitFrame("comment_threads_changed", { threadId: null, subjectKind: kind, subjectKey: key, change: "subject_state" });
    }
  }

  function changed(thread: StoredThread | null, change: string, extra: Record<string, unknown> = {}) {
    emitFrame("comment_threads_changed", {
      threadId: thread?.id ?? null,
      subjectKind: thread?.subject_kind ?? "task",
      subjectKey: thread?.subject_key ?? "",
      change,
      ...extra,
    });
  }

  async function maybeHold(command: string) {
    if (!holding.has(command)) return;
    await new Promise<void>((resolve) => {
      const queue = holds.get(command) ?? [];
      queue.push(resolve);
      holds.set(command, queue);
    });
  }

  async function handle(command: string, args: Record<string, unknown>): Promise<unknown> {
    if (command === "comments.reply_status") {
      return { available: door.listening, reason: door.listening ? "" : door.reason };
    }
    if (refusal.reason !== null && command.startsWith("comments.")) {
      fail(command, `comment store unavailable: ${refusal.reason}`);
    }
    switch (command) {
      case "comments.latest_entry_id":
        return { id: counters.entry ? `entry-${counters.entry}` : null };
      case "comments.task_summaries": {
        const ids = args.task_ids;
        if (!Array.isArray(ids) || !ids.length || ids.length > 200) fail(command, "expected 1 to 200 task ids");
        const summaries: (CommentTaskSummariesResult["summaries"][number] & {
          state: CommentThread["state"];
          only_thread: { id: string; created_at: number } | null;
        })[] = summariesOf("task", ids).map(({ key, open_threads: _open, ...row }) => ({ task_id: key, ...row }));
        await maybeHold(command);
        return clone({ summaries });
      }
      case "comments.decision_summaries": {
        // As threads.comment_decision_summaries: ids, or a project's discussed decisions.
        const byProject = typeof args.project_id === "string";
        if (byProject === (args.decision_ids !== undefined)) fail(command, "decision summaries take decision_ids or project_id, not both");
        let ids: unknown[];
        if (byProject) {
          const activity = new Map<string, number>();
          for (const thread of threads.values()) {
            if (thread.subject_kind !== "decision" || thread.project_id !== args.project_id) continue;
            const at = Math.max(thread.created_at, ...thread.entries.map((entry) => entry.created_at));
            activity.set(thread.subject_key, Math.max(activity.get(thread.subject_key) ?? 0, at));
          }
          ids = [...activity].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([key]) => key);
        } else {
          ids = args.decision_ids as unknown[];
          if (!Array.isArray(ids) || !ids.length || ids.length > 200) fail(command, "expected 1 to 200 decision ids");
        }
        const order = new Map(ids.map((id, index) => [String(id), index]));
        const summaries: CommentDecisionSummary[] = summariesOf("decision", ids.slice(0, 200))
          .sort((a, b) => (order.get(a.key) ?? 0) - (order.get(b.key) ?? 0))
          .map(({ key, ...row }) => {
            const decision = decisions.get(key);
            return { decision_id: key, ref: decision?.ref ?? null, title: decision?.title ?? null, ...row };
          });
        await maybeHold(command);
        return clone({ summaries, has_more: byProject && ids.length > 200 });
      }
      case "comments.threads_list": {
        if (args.subject === undefined && args.project_id === undefined) {
          fail(command, "list comment threads by subject, project_id or both");
        }
        const entryLimit = Number(args.entry_limit ?? 20);
        const threadLimit = Number(args.thread_limit ?? 10);
        if (entryLimit < 1 || entryLimit > 100) fail(command, "entry_limit must be between 1 and 100");
        if (threadLimit < 1 || threadLimit > 50) fail(command, "thread_limit must be between 1 and 50");
        const before = typeof args.threads_before === "number" ? args.threads_before : null;
        const filter = args.subject === undefined ? null : subjectOf(command, args.subject);
        // The page is computed when the call arrives; a hold only delays the
        // answer, like a slow read of an earlier snapshot.
        const matching = [...threads.values()]
          .filter((thread) => !filter || (thread.subject_kind === filter.kind && thread.subject_key === filter.key))
          .filter((thread) => args.project_id === undefined || thread.project_id === args.project_id)
          .filter((thread) => before === null || refNumber(thread) < before)
          .sort((a, b) => refNumber(b) - refNumber(a));
        const more = matching.length > threadLimit;
        const page = matching.slice(0, threadLimit);
        const result = {
          threads: page.map((thread) => {
            const entries = entryPage(thread, null, entryLimit);
            return {
              thread: publicThread(thread),
              entries: entries.entries,
              entries_before: entries.before,
            };
          }),
          threads_before: more && page.length ? refNumber(page[page.length - 1]) : null,
          last_sent: lastSent(),
          subject_closed: filter ? closedSubject(filter.kind, filter.key) : null,
        };
        await maybeHold(command);
        return result;
      }
      case "comments.file_observe": {
        // The fake has no disk: a file is tracked when it has threads and never changes.
        const path = String(args.path ?? "");
        const tracked = [...threads.values()].some((thread) => thread.subject_kind === "file" && thread.subject_key === path);
        await maybeHold(command);
        return { path, tracked, exists: tracked, changed: false, project_id: null, change: null };
      }
      case "comments.file_changes_list": {
        await maybeHold(command);
        return { path: String(args.path ?? ""), changes: [], before: null };
      }
      case "comments.file_owner_get": {
        const path = String(args.path ?? "");
        await maybeHold(command);
        return { path, storage_kind: "record", owner: null, source: "none", project_id: null };
      }
      case "comments.file_owner_set": {
        const path = String(args.path ?? "");
        const owner = (args.owner as Record<string, unknown> | null) ?? null;
        await maybeHold(command);
        return {
          path,
          storage_kind: "record",
          owner,
          source: owner ? "record" : "none",
          project_id: null,
        };
      }
      case "comments.file_unsent_list": {
        const path = String(args.path ?? "");
        await maybeHold(command);
        return { path, items: [] };
      }
      case "comments.entries_list": {
        const thread = requireThread(command, args.thread_id);
        const limit = Number(args.limit ?? 50);
        if (limit < 1 || limit > 200) fail(command, "limit must be between 1 and 200");
        const before = typeof args.before === "number" ? args.before : null;
        const page = entryPage(thread, before, limit);
        await maybeHold(command);
        return { thread_id: thread.id, entries: page.entries, before: page.before };
      }
      case "comments.thread_open": {
        const subject = subjectOf(command, args.subject);
        let label = "this comment subject";
        if (subject.kind === "task") {
          const task = tasks.get(subject.key);
          if (!task) fail(command, `action item not found: ${subject.key}`);
          subject.projectId = task.egregoreProjectId || null;
          subject.subjectRef = task.ref ?? null;
          label = task.ref ?? "this task";
        }
        if (subject.kind === "decision") {
          const decision = decisions.get(subject.key);
          if (!decision) fail(command, `action decision not found: ${subject.key}`);
          subject.projectId = decision.project_id;
          subject.subjectRef = decision.ref;
          label = decision.ref;
        }
        // As threads.py: the shown project must be the stored subject's, before any write.
        if (typeof args.expect_project_id === "string" && args.expect_project_id !== subject.projectId) {
          fail(command, `${label} belongs to another project`);
        }
        const refused = closedSubject(subject.kind, subject.key);
        if (refused) fail(command, refused);
        counters.thread += 1;
        const number = counters.thread;
        const thread: StoredThread = {
          id: `thread-${number}`,
          ref: `TH-${number}`,
          subject_kind: subject.kind,
          subject_key: subject.key,
          subject: clone(subject.subject) as CommentThread["subject"],
          subject_ref: subject.subjectRef,
          project_id: subject.projectId,
          title: typeof args.title === "string" ? args.title : null,
          state: "open",
          created_at: now(),
          closed_at: null,
          entry_count: 0,
          entries: [],
          recipients: [],
          // As file_threads.insert_anchor: a file comment starts placed at its lines.
          ...(subject.kind === "file"
            ? {
                file_anchor: {
                  start_line: Number(subject.subject.startLine),
                  end_line: Number(subject.subject.endLine),
                  state: "placed",
                  change_id: null,
                  change_ref: null,
                  updated_at: now(),
                },
              }
            : {}),
        };
        threads.set(thread.id, thread);
        changed(thread, "opened");
        // Committed already: a hold delays only the answer.
        const answer = publicThread(thread);
        await maybeHold(command);
        return answer;
      }
      case "comments.entry_append": {
        const thread = requireThread(command, args.thread_id);
        const allowed = new Set(["note", "ask", "system"]);
        if (args.kind === "reply") {
          fail(command, "reply comments come only from a relay; append accepts note, ask or system");
        }
        if (!allowed.has(String(args.kind))) fail(command, "invalid comment kind: must be note, ask or system");
        const body = String(args.body ?? "");
        if (!body.trim()) fail(command, "comment body cannot be empty");
        requireDecision(command, thread);
        if (thread.state === "closed" && args.kind !== "system") {
          if (thread.closed_reason) fail(command, `${thread.subject_ref}/${thread.ref} is closed (${thread.closed_reason})`);
          fail(command, `comment thread is closed: ${thread.id}`);
        }
        const author = (args.author ?? {}) as { id?: string; label?: string };
        const entry = appendEntry(thread, {
          kind: args.kind as CommentEntry["kind"],
          author: { type: "user", id: author.id ?? "user", label: author.label ?? "User" },
          source: "local_user",
          relay: null,
          body,
        });
        changed(thread, "appended", { entryId: entry.id });
        return clone(entry);
      }
      case "comments.thread_close":
      case "comments.thread_reopen": {
        const thread = requireThread(command, args.thread_id);
        const next = command === "comments.thread_close" ? "closed" : "open";
        if (next === "open" && thread.state !== "open") {
          const refused = closedSubject(thread.subject_kind, thread.subject_key);
          if (refused) fail(command, refused);
          if (thread.closed_reason) fail(command, `${thread.ref} was closed (${thread.closed_reason}); start a new discussion`);
        }
        if (thread.state !== next) {
          thread.state = next;
          thread.closed_at = next === "closed" ? now() : null;
          changed(thread, next === "closed" ? "closed" : "reopened");
        }
        return publicThread(thread);
      }
      case "comments.recipients_list": {
        const thread = requireThread(command, args.thread_id);
        return {
          thread_id: thread.id,
          recipients: clone(
            thread.recipients.filter((recipient) => args.include_removed || recipient.removed_at === null),
          ),
          repliers: repliersOf(thread),
        };
      }
      case "comments.recipient_add": {
        const thread = requireThread(command, args.thread_id);
        requireMembership(command, thread, args.expected_membership);
        requireLinks(command, args.expected_links, [args.recipient as CommentThreadRecipient["recipient"]]);
        const recipient = addRecipient(thread, args.recipient as CommentThreadRecipient["recipient"]);
        changed(thread, "recipient_added", { recipientId: recipient.id });
        return clone(recipient);
      }
      case "comments.recipient_remove": {
        const thread = requireThread(command, args.thread_id);
        const recipient = thread.recipients.find((candidate) => candidate.id === args.recipient_id);
        if (!recipient) fail(command, `comment thread recipient not found: ${String(args.recipient_id)}`);
        if (recipient.removed_at === null) {
          recipient.removed_at = now();
          changed(thread, "recipient_removed", { recipientId: recipient.id });
        }
        return clone(recipient);
      }
      case "comments.entry_admit": {
        const recipients = (Array.isArray(args.recipients) ? args.recipients : []) as Array<{
          thread_recipient_id: string;
          label: string;
        }>;
        const directRecipients = (Array.isArray(args.direct_recipients) ? args.direct_recipients : []) as Array<{
          endpoint: { provider_id: string; gateway_url: string; agent_id: string; node: string | null };
          label: string;
        }>;
        const totalRecipients = recipients.length + directRecipients.length;
        if (totalRecipients < 1 || totalRecipients > 32) fail(command, "admission takes 1 to 32 recipients");
        const { thread, entry } = findEntry(command, String(args.entry_id ?? ""));
        if (entry.source !== "local_user" || (entry.kind !== "note" && entry.kind !== "ask")) {
          fail(command, "only local note and ask comments are delivered");
        }
        requireDecision(command, thread);
        const digest = JSON.stringify({ recipients, directRecipients });
        const existing = admissions.get(entry.id);
        // A NEW admission only: a frozen replay is never refused.
        if (!existing && recipients.length > 0) requireMembership(command, thread, args.expected_membership);
        if (!existing && recipients.length > 0) {
          const written = recipients.flatMap((item) => {
            const row = thread.recipients.find((candidate) => candidate.id === item.thread_recipient_id);
            return row ? [row.recipient] : [];
          });
          requireLinks(command, args.expected_links, written);
        }
        let replayed = false;
        if (existing) {
          if (existing !== digest) fail(command, "comment already admitted; its recipient snapshot is frozen");
          replayed = true;
        } else {
          if (thread.state !== "open") fail(command, `comment thread is closed: ${thread.id}`);
          const rows = recipients.map((item) => {
            const active = thread.recipients.find(
              (candidate) => candidate.id === item.thread_recipient_id && candidate.removed_at === null,
            );
            if (!active) fail(command, `recipient ${item.thread_recipient_id} is not an active recipient of this thread`);
            return { item, active };
          });
          for (const { item, active } of rows) {
            counters.snapshot += 1;
            const snapshotId = `snap-${counters.snapshot}`;
            entry.recipients.push({
              id: snapshotId,
              origin: "thread",
              thread_recipient_id: active.id,
              mention_ordinal: null,
              link_id: links.current?.get(identityKey(active.recipient)) ?? `link-${active.recipient.target_id}`,
              label: item.label,
              recipient: clone(active.recipient),
              agent_id: null,
              session_id: null,
              admitted_at: now(),
              delivery: null,
            });
          }
          for (const direct of directRecipients) {
            counters.snapshot += 1;
            const snapshotId = `snap-${counters.snapshot}`;
            entry.recipients.push({
              id: snapshotId,
              origin: "thread",
              thread_recipient_id: null,
              mention_ordinal: null,
              link_id: null,
              label: direct.label,
              recipient: {
                project_id: "",
                kind: `direct-agent:${direct.endpoint.provider_id}`,
                source: direct.endpoint.gateway_url,
                target_id: JSON.stringify([direct.endpoint.agent_id, direct.endpoint.node ?? null]),
              },
              agent_id: direct.endpoint.agent_id,
              session_id: null,
              admitted_at: now(),
              delivery: null,
            });
          }
          admissions.set(entry.id, digest);
          changed(thread, "admitted", { entryId: entry.id });
        }
        const discussionId = `${thread.subject_ref}/${thread.ref}`;
        const threadCommand = "python3 -I /test/lens_thread.py --home /test/data";
        return {
          entry_id: entry.id,
          entry_ref: entry.ref,
          replayed,
          recipients: entry.recipients.map((snapshot) => ({
            snapshot_id: snapshot.id,
            recipient: clone(snapshot.recipient),
            label: snapshot.label,
            delivery_state: snapshot.delivery?.state ?? null,
            message: JSON.stringify({
              type: "message-thread",
              source: "action-board",
              payload: {
                id: discussionId,
                type: thread.subject_kind,
                seq: entry.number - 1,
                content: entry.body,
                reply: `${threadCommand} reply ${discussionId} "<your reply>"`,
                history: `${threadCommand} history ${discussionId}`,
              },
            }),
          })),
        };
      }
      case "comments.entry_reset_delivery": {
        const { thread, entry } = findEntry(command, String(args.entry_id ?? ""));
        if (thread.state !== "open") fail(command, `comment thread is closed: ${thread.id}`);
        if (!entry.recipients.length && !admissions.has(entry.id)) {
          return { entry_id: entry.id, cleared: false };
        }
        const allowUnknown = args.allow_unknown === true;
        for (const snap of entry.recipients) {
          const state = snap.delivery?.state ?? null;
          if (state === "accepted_by_bus") {
            fail(command, "This comment was already sent and cannot be cleared or retargeted.");
          }
          if ((state === null || state === "unknown") && !allowUnknown) {
            fail(command, "This comment may already have been sent; confirm clearing before retargeting.");
          }
        }
        entry.recipients = [];
        admissions.delete(entry.id);
        changed(thread, "delivery_reset", { entryId: entry.id });
        return { entry_id: entry.id, cleared: true };
      }
      case "comments.entry_retarget_recipient": {
        const { thread, entry } = findEntry(command, String(args.entry_id ?? ""));
        if (thread.state !== "open") fail(command, `comment thread is closed: ${thread.id}`);
        if (!admissions.has(entry.id)) fail(command, "comment has no active admission to retarget");
        const snapshotId = String(args.snapshot_id ?? "");
        const idx = entry.recipients.findIndex((s) => s.id === snapshotId);
        if (idx === -1) fail(command, `comment recipient not found: ${snapshotId}`);
        const oldSnap = entry.recipients[idx]!;
        const allowUnknown = args.allow_unknown === true;
        const oldState = oldSnap.delivery?.state ?? null;
        if (oldState === "accepted_by_bus") {
          fail(command, "This comment was already sent and cannot be cleared or retargeted.");
        }
        if ((oldState === null || oldState === "unknown") && !allowUnknown) {
          fail(command, "This comment may already have been sent; confirm clearing before retargeting.");
        }
        if (args.expected_membership !== undefined) {
          requireMembership(command, thread, args.expected_membership);
        }
        const replacement = args.recipient as { thread_recipient_id: string; label: string } | undefined;
        if (!replacement) fail(command, "retarget requires recipient");
        const activeRow = thread.recipients.find(
          (row) => row.id === replacement.thread_recipient_id && row.removed_at === null,
        );
        if (!activeRow) fail(command, `recipient ${replacement.thread_recipient_id} is not active`);
        if (args.expected_links !== undefined) {
          requireLinks(command, args.expected_links, [activeRow.recipient]);
        }
        counters.snapshot += 1;
        const newSnapshotId = `snap-${counters.snapshot}`;
        const newSnap = {
          id: newSnapshotId,
          origin: "thread" as const,
          thread_recipient_id: activeRow.id,
          mention_ordinal: null,
          link_id: links.current?.get(identityKey(activeRow.recipient)) ?? `link-${activeRow.recipient.target_id}`,
          label: replacement.label,
          recipient: clone(activeRow.recipient),
          agent_id: null,
          session_id: null,
          admitted_at: now(),
          delivery: null,
        };
        entry.recipients.splice(idx, 1, newSnap);
        // Recompute digest over updated active recipients so subsequent replays match.
        const allLinked = entry.recipients
          .filter((s) => s.thread_recipient_id !== null)
          .map((s) => ({
            identity: [s.recipient.project_id, s.recipient.kind, s.recipient.source, s.recipient.target_id],
            thread_recipient_id: s.thread_recipient_id,
            label: s.label,
          }));
        const allDirect = entry.recipients
          .filter((s) => s.thread_recipient_id === null && s.recipient.kind.startsWith("direct-agent:"))
          .map((s) => ({
            identity: [s.recipient.project_id, s.recipient.kind, s.recipient.source, s.recipient.target_id],
            label: s.label,
          }));
        admissions.set(
          entry.id,
          JSON.stringify({
            entry_id: entry.id,
            recipients: [...allLinked, ...allDirect].sort((a, b) =>
              JSON.stringify(a.identity).localeCompare(JSON.stringify(b.identity)),
            ),
          }),
        );
        changed(thread, "delivery_retargeted", { entryId: entry.id, recipientId: newSnapshotId });
        const discussionId = `${thread.subject_ref}/${thread.ref}`;
        const threadCommand = "python3 -I /test/lens_thread.py --home /test/data";
        return {
          entry_id: entry.id,
          entry_ref: entry.ref,
          replaced_snapshot_id: snapshotId,
          recipient: {
            snapshot_id: newSnap.id,
            recipient: clone(newSnap.recipient),
            label: newSnap.label,
            delivery_state: null,
            message: JSON.stringify({
              type: "message-thread",
              source: "action-board",
              payload: {
                id: discussionId,
                type: thread.subject_kind,
                seq: entry.number - 1,
                content: entry.body,
                reply: `${threadCommand} reply ${discussionId} "<your reply>"`,
                history: `${threadCommand} history ${discussionId}`,
              },
            }),
          },
        };
      }
      case "comments.receipt_record": {
        const snapshotId = String(args.entry_recipient_id ?? "");
        const state = String(args.state ?? "");
        if (!["not_sent", "accepted_by_bus", "failed", "unknown"].includes(state)) {
          fail(command, "invalid receipt state: must be not_sent, accepted_by_bus, failed or unknown");
        }
        const providerId = typeof args.provider_id === "string" ? args.provider_id : null;
        const messageId = typeof args.message_id === "string" ? args.message_id : null;
        if (state === "accepted_by_bus" && (providerId === null || messageId === null)) {
          fail(command, "accepted_by_bus needs provider_id and message_id");
        }
        const detail = typeof args.detail === "string" ? args.detail : "";
        for (const thread of threads.values()) {
          for (const entry of thread.entries) {
            const snapshot = entry.recipients.find((row) => row.id === snapshotId);
            if (!snapshot) continue;
            const latest = snapshot.delivery;
            if (
              latest &&
              latest.state === state &&
              latest.provider_id === providerId &&
              latest.message_id === messageId &&
              latest.detail === detail
            ) {
              return clone(latest);
            }
            counters.receipt += 1;
            snapshot.delivery = {
              id: `receipt-${counters.receipt}`,
              entry_recipient_id: snapshotId,
              state: state as CommentReceipt["state"],
              provider_id: providerId,
              message_id: messageId,
              detail,
              recorded_at: now(),
            };
            receipts.push({ ...snapshot.delivery });
            changed(thread, "receipt", { entryId: entry.id, recipientId: snapshotId });
            return clone(snapshot.delivery);
          }
        }
        return fail(command, `comment recipient not found: ${snapshotId}`);
      }
      default:
        return undefined;
    }
  }

  /** As threads._subject_summaries: per key of `kind` with a thread, in one snapshot. */
  function summariesOf(kind: string, ids: readonly unknown[]) {
    const rows: Array<Omit<CommentDecisionSummary, "decision_id"> & { key: string }> = [];
    for (const key of new Set(ids.map(String))) {
      const matching = [...threads.values()].filter(
        (thread) => thread.subject_kind === kind && thread.subject_key === key,
      );
      if (!matching.length) continue;
      const entries = matching.flatMap((thread) => thread.entries);
      // Fake entry ids carry the global insertion ordinal, just like SQL rowids.
      const last = entries.sort((a, b) => Number(b.id.slice(6)) - Number(a.id.slice(6)))[0];
      const state = last ? threads.get(last.thread_id)!.state : undefined;
      const only = matching.length === 1 ? matching[0] : null;
      rows.push({
        key, count: entries.length,
        open_threads: matching.filter((thread) => thread.state === "open").length,
        state: state ?? (matching.some((thread) => thread.state === "open") ? "open" : "closed"),
        only_thread: only && { id: only.id, created_at: only.created_at },
        latest: last ? {
          id: last.id, preview: [...last.body].slice(0, 160).join(""), created_at: last.created_at,
          source: last.source, kind: last.kind, author: last.author, relay: last.relay,
          reply_to_entry_id: last.reply_to_entry_id, reply_capability_id: last.reply_capability_id,
        } : null,
      });
    }
    return rows;
  }

  /** As threads._require_decision: a decision thread's decision still exists. */
  function requireDecision(command: string, thread: StoredThread) {
    if (thread.subject_kind === "decision" && !decisions.has(thread.subject_key)) {
      fail(command, `action decision not found: ${thread.subject_key}`);
    }
  }

  function findEntry(command: string, entryId: string): { thread: StoredThread; entry: CommentEntry } {
    for (const thread of threads.values()) {
      const entry = thread.entries.find((candidate) => candidate.id === entryId);
      if (entry) return { thread, entry };
    }
    return fail(command, `comment not found: ${entryId}`);
  }

  function refNumber(thread: StoredThread): number {
    return Number(thread.ref.slice(3));
  }

  function appendEntry(thread: StoredThread, input: StoredEntryInput): CommentEntry {
    counters.entry += 1;
    const number = thread.entries.length + 1;
    const entry: CommentEntry = {
      id: `entry-${counters.entry}`,
      ref: `${thread.ref}#${number}`,
      thread_id: thread.id,
      number,
      ...input,
      created_at: now(),
      recipients: [],
    };
    thread.entries.push(entry);
    return entry;
  }

  function addRecipient(
    thread: StoredThread,
    identity: CommentThreadRecipient["recipient"],
  ): CommentThreadRecipient {
    const active = thread.recipients.find(
      (candidate) =>
        candidate.removed_at === null &&
        JSON.stringify(candidate.recipient) === JSON.stringify(identity),
    );
    if (active) return active;
    counters.recipient += 1;
    const recipient: CommentThreadRecipient = {
      id: `recipient-${counters.recipient}`,
      thread_id: thread.id,
      recipient: clone(identity),
      added_at: now(),
      removed_at: null,
    };
    thread.recipients.push(recipient);
    return recipient;
  }

  /** Threads about a task, for the delete refusal. */
  function taskThreadCount(taskId: string): number {
    return [...threads.values()].filter(
      (thread) => thread.subject_kind === "task" && thread.subject_key === taskId,
    ).length;
  }

  function deleteTaskThreads(taskId: string): number {
    let count = 0;
    for (const [id, thread] of threads) {
      if (thread.subject_kind === "task" && thread.subject_key === taskId) {
        threads.delete(id);
        count += 1;
      }
    }
    return count;
  }

  return {
    threads,
    handle,
    terminal,
    subjectStateChanged,
    taskThreadCount,
    deleteTaskThreads,
    /** Store a comment that arrived through a relay (verified ingress). */
    relayEntry(
      threadId: string,
      input: { body: string; author: CommentEntry["author"]; providerId?: string; messageId?: string },
    ): CommentEntry {
      const thread = requireThread("test.relay", threadId);
      const entry = appendEntry(thread, {
        kind: "reply",
        author: input.author,
        source: "relay",
        relay: {
          provider_id: input.providerId ?? "bus",
          message_id: input.messageId ?? `message-${counters.entry + 1}`,
        },
        body: input.body,
      });
      changed(thread, "appended", { entryId: entry.id });
      return clone(entry);
    },
    /**
     * Store a reply accepted by the local reply door (C39 `admit_local_reply`):
     * an agent-authored `reply` for the capability's captured recipient,
     * answering `replyTo` (default: the thread's newest comment).
     */
    replyDoorEntry(
      threadId: string,
      input: { body: string; author: CommentEntry["author"]; replyTo?: string; capabilityId?: string },
    ): CommentEntry {
      const thread = requireThread("test.reply_door", threadId);
      const answered = input.replyTo ?? thread.entries[thread.entries.length - 1]?.id;
      if (!answered) fail("test.reply_door", "a door reply answers a comment");
      const entry = appendEntry(thread, {
        kind: "reply",
        author: input.author,
        source: "local_reply_door",
        relay: null,
        body: input.body,
        reply_to_entry_id: answered,
        reply_capability_id: input.capabilityId ?? `capability-${counters.entry + 1}`,
      });
      changed(thread, "reply", { entryId: entry.id });
      return clone(entry);
    },
    /**
     * Write a stored comment directly (a row as storage holds it, or a
     * malformed one: reply fields are copied exactly when given).
     */
    storeEntry(threadId: string, entry: Partial<CommentEntry> & Pick<CommentEntry, "body">): CommentEntry {
      const thread = requireThread("test.store", threadId);
      const stored = appendEntry(thread, {
        kind: entry.kind ?? "note",
        author: entry.author ?? { type: "user", id: "user", label: "User" },
        // A source given as undefined is stored missing (a malformed row).
        source: "source" in entry ? (entry.source as CommentEntry["source"]) : "local_user",
        relay: entry.relay ?? null,
        body: entry.body,
        ...("reply_to_entry_id" in entry ? { reply_to_entry_id: entry.reply_to_entry_id } : {}),
        ...("reply_capability_id" in entry ? { reply_capability_id: entry.reply_capability_id } : {}),
      });
      if (entry.recipients) stored.recipients = clone(entry.recipients);
      return clone(stored);
    },
    /** Freeze a delivery snapshot with the given receipts onto a comment. */
    admit(
      entryId: string,
      receipts: Array<{ target: string; state: CommentReceipt["state"] | string | null }>,
    ) {
      for (const thread of threads.values()) {
        const entry = thread.entries.find((candidate) => candidate.id === entryId);
        if (!entry) continue;
        entry.recipients = receipts.map((receipt, index) => ({
          id: `${entryId}-r${index}`,
          thread_recipient_id: `tr-${index}`,
          recipient: { project_id: "p1", kind: "nexus-agent", source: "bus", target_id: receipt.target },
          agent_id: null,
          session_id: null,
          admitted_at: now(),
          delivery:
            receipt.state === null
              ? null
              : {
                  id: `${entryId}-receipt-${index}`,
                  entry_recipient_id: `${entryId}-r${index}`,
                  state: receipt.state as CommentReceipt["state"],
                  provider_id: null,
                  message_id: null,
                  detail: "",
                  recorded_at: now(),
                },
        }));
        changed(thread, "admitted", { entryId });
      }
    },
    /** Every receipt recorded, in order. */
    receipts,
    /** Mark the legacy reply listener unavailable. */
    stopReplyDoor(reason = "the reply listener has stopped") {
      door.listening = false;
      door.reason = reason;
    },
    /** Announce a committed change, as the backend would after a write made elsewhere. */
    notify(threadId: string, change: string) {
      changed(requireThread("test.notify", threadId), change);
    },
    /** Model the project's current runtime links (`null`: not modelled). */
    setLinks(rows: ReadonlyArray<{ linkId: string; recipient: CommentThreadRecipient["recipient"] }> | null) {
      links.current = rows ? new Map(rows.map((row) => [identityKey(row.recipient), row.linkId])) : null;
    },
    /** Refuse every comments command, as a comment store refused at open. */
    refuse(reason: string) {
      refusal.reason = reason;
    },
    /** Answer comments commands again (the store was re-examined and opened). */
    restore() {
      refusal.reason = null;
    },
    /** Delay answers to a read verb, or to a committed thread open, until released. */
    hold(command: string) {
      holding.add(command);
    },
    release(command: string, count = Number.POSITIVE_INFINITY) {
      const queue = holds.get(command) ?? [];
      for (const resolve of queue.splice(0, count)) resolve();
      if (!queue.length) holds.delete(command);
    },
    /** Answer the most recent held call first. */
    releaseNewest(command: string) {
      const queue = holds.get(command) ?? [];
      const resolve = queue.pop();
      if (!queue.length) holds.delete(command);
      resolve?.();
    },
    stopHolding(command: string) {
      holding.delete(command);
    },
    heldCount(command: string) {
      return holds.get(command)?.length ?? 0;
    },
    reset() {
      threads.clear();
      counters.thread = 0;
      counters.recipient = 0;
      counters.entry = 0;
      counters.snapshot = 0;
      counters.receipt = 0;
      admissions.clear();
      receipts.length = 0;
      door.listening = true;
      for (const queue of holds.values()) for (const resolve of queue) resolve();
      holds.clear();
      holding.clear();
      refusal.reason = null;
      links.current = null;
    },
  };
}
