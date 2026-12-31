import { readBegunWith } from "../commentMessage";
import { parseReply } from "../replyEnvelope";
import { decisionFollowup } from "./mutations";
import { nextEntryAddress } from "./entryAddress";
import { replyTarget } from "./replyTarget";
import { giveWay, LensStoreError, WRITE_TRIES, type LensFilter, type LensStoreTransport } from "./transport";

type Store = Pick<LensStoreTransport, "read" | "batch">;
type Destination = {
  subject: string; threadId: string; ref: string; subjectRef: string | null;
  kind: string; key: string; closedReason: string | null; projectId: string | null; links: Parameters<typeof replyTarget>[4];
  assertCurrent(): Promise<void>;
};
export type ReplyPlacement = {
  messageId: string; discussion: string;
  reason: "sender_unknown" | "discussion_unavailable" | "receipt_unmatched" | "write_failed" | null;
};
/** A message as Nexus has it. Its sender is proven. `answers`: the messages it replies to, by ID, where Nexus passes that on. */
export type Reply = {
  messageId: string; fromAgentId: string | null; from: string | null; body: string; at: number; answers: readonly string[];
};
type Host = {
  replyPlacement?(event: ReplyPlacement): void;
  source: string;
  localGateway?: string | null;
  warn(event: "threads.reply.sender_unknown" | "threads.reply.receipt_unmatched"): void;
  assertCurrent(): Promise<void>;
  resolve(discussion: string | { threadId: string }): Promise<Destination | null>;
};
const PROVIDER = "lens.nexus";
const eq = (col: string, value: string): LensFilter => ({ col, op: "eq", value });
const identifier = (value: unknown): value is string => typeof value === "string" && !!value.trim()
  && value.length <= 256 && !/[\p{Cc}\p{Cs}]/u.test(value);

/**
 * The comment that a plain reply answers: the one that went out as the message which Nexus says was answered. When one
 * reply answers several, it is the newest of them. Null for a reply to anything else.
 */
async function answered(store: Store, answers: readonly string[]) {
  const ids = [...new Set(answers)].slice(-256);
  if (!ids.length) return null;
  const lens = "lens";
  const { rows: receipts } = await store.read({ subject: lens, table: "comment_entry_receipts", limit: 2000,
    filter: [{ col: "message_id", op: "in", value: ids }, eq("provider_id", PROVIDER), eq("state", "accepted_by_bus")] });
  if (!receipts.length) return null;
  const { rows: sent } = await store.read({ subject: lens, table: "comment_entry_recipients", limit: 2000,
    filter: [{ col: "id", op: "in", value: [...new Set(receipts.map(row => row.entry_recipient_id))].slice(0, 256) }] });
  const { rows: [entry] } = await store.read({ subject: lens, table: "comment_entries", limit: 1, orderBy: [{ col: "created_at", dir: "desc" }, { col: "number", dir: "desc" }],
    filter: [{ col: "id", op: "in", value: [...new Set(sent.map(row => row.entry_id))] }] });
  if (!entry) return null;
  const recipient = sent.find(row => row.entry_id === entry.id);
  const receipt = receipts.find(row => row.entry_recipient_id === recipient?.id);
  return { threadId: String(entry.thread_id), address: String(entry.address), messageId: String(receipt?.message_id) };
}

/** The comment with this address, if it went to this very agent. A number that somebody only mentions is just text. */
async function askedAt(store: Store, address: string | undefined, agentId: string | null) {
  if (!address || !agentId) return null;
  const subject = "lens";
  const { rows: [entry] } = await store.read({ subject, table: "comment_entries", filter: [eq("address", address)], limit: 1 });
  if (!entry) return null;
  const { rows: sent } = await store.read({ subject, table: "comment_entry_recipients", filter: [eq("entry_id", String(entry.id))], limit: 2000 });
  const mine = sent.filter(row => row.agent_id === agentId || row.target_id === agentId);
  if (!mine.length) return null;
  const { rows: [receipt] } = await store.read({ subject, table: "comment_entry_receipts", limit: 1, orderBy: [{ col: "number", dir: "desc" }],
    filter: [{ col: "entry_recipient_id", op: "in", value: mine.map(row => row.id) }, eq("provider_id", PROVIDER), eq("state", "accepted_by_bus")] });
  return receipt ? { threadId: String(entry.thread_id), address, messageId: String(receipt.message_id) } : null;
}

/** The line that says which comment it is can stand anywhere, also in a code block: some models put a word before it. */
function readReply(body: string) {
  const whole = parseReply(body);
  if (whole) return whole;
  const lines = body.split(/\r?\n/);
  const at = lines.findIndex(line => line.trim().startsWith('{"type":"message-thread"'));
  if (at < 0) return null;
  const fenced = /^\s*```/.test(lines[at - 1] ?? "") && /^\s*```\s*$/.test(lines[at + 1] ?? "");
  const rest = [...lines.slice(0, fenced ? at - 1 : at), ...lines.slice(fenced ? at + 2 : at + 1)].join("\n").trim();
  const reply = parseReply(lines[at]!.trim() + "\n" + rest);
  // Only the line of a message names the very comment by its ID. Anything else in there is just text.
  return reply?.entryId ? reply : null;
}

/** Files one message under its comment, if it answers one. The same message is filed once, however often it is seen. */
export async function fileReply(store: Store, host: Host, message: Reply): Promise<void> {
  const { messageId, fromAgentId, from, at: when, body, answers } = message;
  if (!identifier(messageId) || !Number.isSafeInteger(when) || when <= 0) return;
  let reply = readReply(body);
  let owner: Destination | null;
  if (reply) {
    if (!reply.content.trim() || !/^(?:[TD]-[1-9]\d*\/)?TH-[1-9]\d*$/.test(reply.discussion)) return;
  } else {
    const begun = readBegunWith(body);
    const question = await askedAt(store, begun?.address, fromAgentId) ?? (body.trim() ? await answered(store, answers) : null);
    if (!question) return;
    reply = { discussion: "", subjectType: "", content: begun?.address === question.address ? begun.content : body,
      address: question.address, replyToMessageId: question.messageId, threadId: question.threadId };
  }
  const named = reply.discussion;
  let discussion = named;
  const report = (reason: ReplyPlacement["reason"]) => {
    if (reason === "sender_unknown") host.warn("threads.reply.sender_unknown");
    if (reason === "receipt_unmatched") host.warn("threads.reply.receipt_unmatched");
    host.replyPlacement?.({ messageId, discussion, reason });
  };
  if (!identifier(fromAgentId)) return report("sender_unknown");
  const parent = reply.replyToMessageId;
  if (parent === messageId) return report("receipt_unmatched");
  await host.assertCurrent();
  owner = await host.resolve(named || { threadId: reply.threadId! });
  if (owner) discussion = (owner.subjectRef ? owner.subjectRef + "/" : "") + owner.ref;
  if (!owner || (named && (owner.kind !== reply.subjectType || discussion !== named))) return report("discussion_unavailable");
  const { subject, threadId } = owner;
  if (reply.threadId && reply.threadId !== threadId) return report("discussion_unavailable");
  const provider = PROVIDER;
  let boot: string | undefined;
  for (let attempt = 0; ; attempt++) {
    await host.assertCurrent();
    await owner.assertCurrent();
    let revision: number | undefined;
    const changed = new LensStoreError("conflict", "Discussion changed during reply lookup");
    const read: Store["read"] = async request => {
      const page = await store.read(request);
      boot ??= page.bootEpoch;
      if (boot !== page.bootEpoch) throw new LensStoreError("wrong_boot", "Lens store restarted");
      revision ??= page.revision;
      if (revision !== page.revision) throw changed;
      return page;
    };
    try {
      const prior = await read({ subject, table: "comment_entries", limit: 1,
        filter: [eq("relay_provider_id", provider), eq("relay_message_id", messageId)] });
      if (prior.rows.length) return report(null);
      const header = await read({ subject, table: "comment_threads", filter: [eq("id", threadId)], limit: 1 });
      const [thread] = header.rows;
      if (!thread || thread.id !== threadId || thread.subject_kind !== owner.kind || thread.subject_version !== 1
        || thread.subject_key !== owner.key || thread.project_id !== owner.projectId || "TH-" + thread.ref_number !== owner.ref) return report("discussion_unavailable");
      const decided = owner.kind === "decision" && owner.closedReason === "decision decided";
      let historical = false;
      let reopen = false;
      if (thread.state === "closed") {
        const closures = await read({ subject, table: "comment_thread_closures", filter: [eq("thread_id", threadId)], limit: 1 });
        if (closures.rows.length) {
          const closure = closures.rows[0];
          if (typeof closure.closed_at !== "number" || !Number.isFinite(closure.closed_at)) return report("discussion_unavailable");
          historical = when <= Math.round(closure.closed_at * 1000);
          // A late answer to an exact delivery stays on the closed discussion.
          reopen = !historical && decided && closure.reason === "decision decided";
        }
      } else if (thread.state !== "open") return report("discussion_unavailable");
      if (!historical && !reopen && (thread.state === "closed" || owner.closedReason !== null)
        && !reply.address && !parent) return report("receipt_unmatched");
      if (reply.entryId) {
        const question = await read({ subject, table: "comment_entries", limit: 1,
          filter: [eq("thread_id", threadId), eq("id", reply.entryId)] });
        if (question.rows[0]?.address !== reply.address) return report("receipt_unmatched");
      }
      const target = await replyTarget({ read }, subject, { id: threadId, project_id: owner.projectId },
        { providerId: provider, integrationId: "nexus", source: host.source, localGateway: host.localGateway, kind: "nexus-agent",
          senderId: fromAgentId, address: reply.address, outbound: parent ? new Set([parent]) : null },
        owner.links, parent || reply.address ? "message" : "local_discussion");
      // Nexus proves who sent it. Without a send to answer it needs an open discussion that was
      // there already, so that an old message never lands in a new one of the same number.
      // A person is no agent, whatever the message says.
      const open = !/^h_/.test(fromAgentId) && !historical && (thread.state === "open" || reopen) && (owner.closedReason === null || decided);
      if (!target && (parent || !open || !(when >= Number(thread.created_at) * 1000))) return report("receipt_unmatched");
      if (!target && reply.address && !(await read({ subject, table: "comment_entries", columns: ["id"], limit: 1,
        filter: [eq("thread_id", threadId), eq("address", reply.address)] })).rows.length) return report("discussion_unavailable");
      const address = await nextEntryAddress({ read }, {
        subject, revision: prior.revision, thread: { id: threadId, ref: owner.ref },
      }, reply.address);
      const last = await read({ subject, table: "comment_entries", columns: ["number"], limit: 1,
        filter: [eq("thread_id", threadId)], orderBy: [{ col: "number", dir: "desc" }] });
      const number = last.rows[0]?.number;
      if (typeof number !== "number" || number < 1 || !Number.isSafeInteger(number + 1)) {
        throw new LensStoreError("invalid_response", "Invalid reply position");
      }
      await owner.assertCurrent();
      await host.assertCurrent();
      // The relay pair is unique in the backend. The shared change is the
      // notification obligation and commits in the very same transaction.
      await store.batch({ subject, expectedRevision: prior.revision, mutationId: crypto.randomUUID(),
        operation: "comments.agent_reply", visibility: "shared", operations: [
          ...(reopen ? decisionFollowup({ id: threadId, subject_key: owner.key }) : []),
          { op: "insert", table: "comment_entries", expectChanges: { min: 1, max: 1 }, row: {
            id: crypto.randomUUID().replaceAll("-", ""), thread_id: threadId, number: number + 1, address,
            author_type: "agent", author_id: fromAgentId, author_label: target && target.label !== fromAgentId ? target.label : identifier(from) ? from : fromAgentId,
            source: "relay", relay_provider_id: provider, relay_message_id: messageId,
            kind: "reply", body: reply.content, created_at: when / 1000,
          } },
        ] });
      return report(null);
    } catch (error) {
      if (attempt >= WRITE_TRIES || (error !== changed && !(error instanceof LensStoreError && error.kind === "stale_revision"))) throw error;
      await giveWay(attempt);
    }
  }
}
