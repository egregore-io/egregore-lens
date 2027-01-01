import { localAgentAlias, sameNexus } from "../lib/nexusIdentity";
// The sending of comments, in Lens's main process. Who gets a comment is stored with it before anything leaves Lens, so
// a send goes on when the window that asked for it is gone, and is finished by the next start of Lens. One comment goes
// to one agent under one number for good: Nexus is asked by it whenever it is not certain that it has the message.
import type { CommentAddressRecipient, CommentEntryAddressResult, CommentReceiptInput, CommentSendInput, CommentSendResult } from "@/runtime/types/comments";
import { LensStoreError, type LensRow, type LensStoreTransport } from "@/threads/storage/transport";
import { discussionsIn, readCommentMessage } from "@/threads/commentMessage";
import { messageNumber } from "@/threads/storage/dispatch";
import type { SettledNotice } from "./agentAnswers";
import type { Messages, Taken } from "./nexusMessages";

const PROVIDER = "lens.nexus";
const KINDS = new Set(["nexus-agent", "direct-agent:" + PROVIDER, "file-owner:" + PROVIDER]);
/** So long the noting of an answer is tried again at once, whatever else is written meanwhile. */
const NOTE_WAITS_MS = [0, 0, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000];
const ASK_WAITS_MS = [200, 1000, 3000, 0];
const UNKNOWN = "Nexus has not said yet whether it has this. Lens asks it and notes the answer here.";
type Addressed = CommentEntryAddressResult["recipients"][number];
type Result = CommentSendResult["recipients"][number];
type Job = { expectedBoot?: string; snapshotId: string; number: string; message: string; tried: number; agentId: string; node: string | null; label: string;
  /** Not the first try of this moment: Nexus may have it already. */
  asked: boolean; since: number; voice?: CommentSendInput["voice_context"] };

export type DeliveryParts = {
  messages: Messages;
  /** The Gateway that this Nexus has, as recipients name it. */
  source(): string | null;
  boot?(): string | undefined;
  localGateway?(): string | null;
  person(): Promise<{ id: string; name: string | null }>;
  address(entryId: string, recipients: CommentAddressRecipient[]): Promise<CommentEntryAddressResult>;
  /** Several comments of one place in one write, those for the same agent as one message. */
  addressTogether(sends: { entry_id: string; recipients: CommentAddressRecipient[] }[]): Promise<CommentEntryAddressResult[]>;
  record(snapshotId: string, receipt: CommentReceiptInput): Promise<unknown>;
  /** An agent on another computer is reached through the Gateway, which has the ways there. */
  elsewhere(message: { agentId: string; name: string; text: string; number: string; metadata?: Record<string, unknown> }): Promise<Taken>;
  /** Why a comment of an earlier moment must not go out any more, else null. Also tells the commands where it belongs. */
  still(send: { threadId: string; entryId: string; snapshotId: string }): Promise<string | null>;
  /** Right before a message about this discussion goes out. */
  prepare(thread: string): Promise<void>;
  live(): unknown;
  warn(event: string): void;
  /** Opt-in gate for recording post-acceptance "delivered" receipts; off until the next bridge is available. */
  deliveryStatesEnabled?: boolean | (() => boolean);
};

const pause = (ms: number) => new Promise<void>(resolve => { const timer = setTimeout(resolve, ms); (timer as { unref?(): void }).unref?.(); });

/** The agent behind a recipient as it is stored: a project's link names it, a direct one names its computer too. */
function agentOf({ kind, target_id: target }: { kind: string; target_id: string }): { agentId: string; node: string | null } | null {
  if (!KINDS.has(kind)) return null;
  if (kind === "nexus-agent") return { agentId: target, node: null };
  try {
    const [agentId, node] = JSON.parse(target);
    return typeof agentId === "string" && agentId && (node === null || typeof node === "string") ? { agentId, node } : null;
  } catch {
    return null;
  }
}

export function commentDelivery(parts: DeliveryParts) {
  const { messages, warn } = parts;
  const underWay = new Map<string, Promise<Result>>();
  /** What is with Nexus now, by the number that it has there. Comments of one message wait for the same answer. */
  const messagesOut = new Map<string, Promise<Taken>>();
  const deliveryStatesEnabled = () => typeof parts.deliveryStatesEnabled === "function"
    ? parts.deliveryStatesEnabled()
    : parts.deliveryStatesEnabled === true;

  /** What the chat shows of it: that the Board passed on a comment of this person. */
  async function metadata({ message, voice }: Job, name: string | null) {
    const thread = readCommentMessage(message)?.payload.id;
    return {
      ...(name && typeof thread === "string" && /^[TD]-[1-9]\d*\/TH-[1-9]\d*$/.test(thread) ? { relay: { source: "action-board", thread, author: name } } : {}),
      ...(voice ? { origin: "voice", voiceContext: voice } : {}),
    };
  }

  async function handOver(job: Job): Promise<Taken> {
    const { agentId, node, label, message: text, tried, since } = job;
    const number = messageNumber(job.number);
    const { name } = await parts.person();
    for (const thread of discussionsIn(text)) await parts.prepare(thread);
    const more = await metadata(job, name);
    if (node) return parts.elsewhere({ agentId, name: label.replace(/^@/, ""), text, number, ...(Object.keys(more).length ? { metadata: more } : {}) });
    const has = async (): Promise<Taken | null> => {
      const messageId = await messages.find({ agentId, number, since });
      return messageId ? { state: "sent", messageId } : null;
    };
    try {
      if (job.asked) {
        const found = await has();
        if (found) return found;
      }
      for (const wait of ASK_WAITS_MS) {
        const taken = await messages.send({ agentId, text, number, tried, from: name, metadata: more, expectedBoot: job.expectedBoot });
        if (taken.state === "sent" || taken.state === "not_reached") return taken;
        // Refused or no word: what Nexus holds is what counts.
        const found = await has();
        if (found) return found;
        if (taken.state === "refused") return taken;
        // The same try once more gives the answer of the first one.
        if (!parts.live()) break;
        await pause(wait);
      }
      return { state: "unknown" };
    } catch {
      return { state: "unknown" };
    }
  }

  /** That Nexus took it is noted however often the discussion changes meanwhile. The next start of Lens finds out if it could not be. */
  async function note({ snapshotId, number }: Pick<Job, "snapshotId" | "number">, taken: Taken) {
    const receipt: CommentReceiptInput = taken.state === "sent" ? { state: "accepted_by_bus", provider_id: PROVIDER, message_id: taken.messageId, dispatch_key: number }
      : taken.state === "refused" ? { state: "failed", detail: taken.reason.replace(/[\p{Cc}\p{Cs}]/gu, " ").slice(0, 900), dispatch_key: number }
        : { state: "unknown", detail: UNKNOWN, dispatch_key: number };
    for (const wait of NOTE_WAITS_MS) {
      if (!parts.live()) return;
      try {
        await parts.record(snapshotId, receipt);
        return;
      } catch (error) {
        if (!(error instanceof LensStoreError)) break;
        await pause(wait);
      }
    }
    warn("threads.delivery.not_noted");
  }

  function run(job: Job): Promise<Result> {
    let going = underWay.get(job.number);
    if (!going) {
      going = (async (): Promise<Result> => {
        const key = messageNumber(job.number);
        let out = messagesOut.get(key);
        if (!out) messagesOut.set(key, out = handOver(job).finally(() => messagesOut.delete(key)));
        const taken = await out;
        // Nothing to note when Nexus was not there: it is still owed, exactly as it is stored.
        if (taken.state !== "not_reached") await note(job, taken);
        const recipient = {} as Result["recipient"];
        return taken.state === "sent" ? { recipient, label: job.label, state: "sent", message_id: taken.messageId }
          : taken.state === "refused" ? { recipient, label: job.label, state: "refused", detail: taken.reason }
            : { recipient, label: job.label, state: "unknown", detail: UNKNOWN };
      })().finally(() => underWay.delete(job.number));
      underWay.set(job.number, going);
    }
    return going;
  }

  let checking: { visit: unknown; roster: ReturnType<NonNullable<Messages["roster"]>> } | undefined;
  async function belongs(source: string, agent: NonNullable<ReturnType<typeof agentOf>>) {
    const current = parts.source();
    if (sameNexus(source, current, parts.localGateway?.())) return true;
    if (current !== "bridge://local" || parts.localGateway?.() || agent.node !== null || !messages.roster) return false;
    const visit = parts.live();
    const boot = parts.boot?.();
    if (!visit || !boot) return null;
    if (!checking || checking.visit !== visit) {
      const roster = messages.roster(boot).finally(() => {
        if (checking?.roster === roster) checking = undefined;
      });
      checking = { visit, roster };
    }
    const rows = await checking.roster.catch(() => null);
    if (!rows || parts.live() !== visit || parts.source() !== current) return null;
    return localAgentAlias(source, current, agent, rows);
  }

  async function one(row: Addressed, voice: Job["voice"]): Promise<Result> {
    const { recipient, label, delivery_state, message, dispatch_key: number, tried, first_tried: first, snapshot_id } = row;
    const base = { recipient, label };
    if (delivery_state === "accepted_by_bus" || delivery_state === "delivered") return { ...base, state: "sent" };
    const agent = agentOf(recipient);
    const expectedBoot = parts.boot?.();
    const match = agent && number && tried !== undefined ? await belongs(recipient.source, agent) : false;
    if (match === null) return { ...base, state: "unknown", detail: UNKNOWN };
    const refused = !agent || !number || tried === undefined ? "Lens cannot send comments there."
      : !match ? "This agent belongs to another Nexus." : null;
    if (refused) {
      if (number) await parts.record(snapshot_id, { state: "failed", detail: refused, dispatch_key: number }).catch(() => {});
      return { ...base, state: "refused", detail: refused };
    }
    const asked = tried !== first || handed.has(number!) || Date.now() - tried! > 60_000;
    handed.add(number!);
    return { ...await run({ expectedBoot, snapshotId: snapshot_id, number: number!, message, tried: tried!, ...agent!, label, asked, since: (first ?? tried!) - 60_000, voice }), ...base };
  }
  /** Numbers that were handed over in this start of Lens. */
  const handed = new Set<string>();

  return {
    /** Each recipient once, however often and from wherever this is asked. */
    async deliver(entryId: string, { recipients, voice_context }: CommentSendInput): Promise<CommentSendResult> {
      const addressed = await parts.address(entryId, recipients);
      return { recipients: await Promise.all(addressed.recipients.map(row => one(row, voice_context))) };
    },
    /** The same for comments that were written one after the other and go out with one press. */
    async deliverTogether(sends: { entry_id: string; recipients: CommentAddressRecipient[] }[]): Promise<CommentSendResult[]> {
      const addressed = await parts.addressTogether(sends);
      return Promise.all(addressed.map(async ({ recipients }) => ({ recipients: await Promise.all(recipients.map(row => one(row, undefined))) })));
    },
    /** Reflects a post-acceptance Nexus delivery settlement on the exact comment recipient by message ID.
     *  Returns false only when no accepted receipt exists yet for `messageId` (so the caller can retry briefly). */
    async settled(store: LensStoreTransport, notice: SettledNotice): Promise<boolean> {
      if (notice.outcome === "delivered" && !deliveryStatesEnabled()) return true;
      const { rows: acceptedRows } = await store.read({
        subject: "lens",
        table: "comment_entry_receipts",
        columns: ["entry_recipient_id", "number", "state", "message_id"],
        filter: [
          { col: "message_id", op: "eq", value: notice.messageId },
          { col: "state", op: "eq", value: "accepted_by_bus" },
        ],
        limit: 100,
      });
      if (!acceptedRows.length) return false;
      const snapshotIds = [...new Set(acceptedRows.map(r => String(r.entry_recipient_id ?? "")).filter(Boolean))];
      if (!snapshotIds.length) return true;
      const { rows: recipientRows } = await store.read({
        subject: "lens",
        table: "comment_entry_recipients",
        columns: ["id", "kind", "target_id", "session_id"],
        filter: [{ col: "id", op: "in", value: snapshotIds }],
        limit: snapshotIds.length,
      });
      const matching = recipientRows.filter(row => {
        const agent = agentOf({ kind: String(row.kind ?? ""), target_id: String(row.target_id ?? "") });
        return agent?.agentId === notice.recipientId || String(row.session_id ?? "") === notice.recipientId;
      });
      // One message can have carried several comments.
      for (const { id } of matching) await settle(String(id));
      return true;

      async function settle(snapshotId: string) {
        const acceptedNumber = acceptedRows
          .filter(r => String(r.entry_recipient_id) === snapshotId)
          .reduce((max, r) => Math.max(max, Number(r.number ?? 0)), 0);
        const { rows: allReceipts } = await store.read({
          subject: "lens",
          table: "comment_entry_receipts",
          columns: ["number", "state"],
          filter: [{ col: "entry_recipient_id", op: "eq", value: snapshotId }],
          orderBy: [{ col: "number", dir: "desc" }],
          limit: 1,
        });
        const latestNumber = Number(allReceipts[0]?.number ?? 0);
        if (latestNumber > acceptedNumber) return;
        if (notice.outcome === "delivered") {
          await parts.record(snapshotId, {
            state: "delivered",
            provider_id: PROVIDER,
            message_id: notice.messageId,
            detail: "",
          });
          return;
        }
        const state: CommentReceiptInput["state"] = notice.outcome === "unknown" ? "unknown" : "failed";
        const rawDetail = notice.code === "recipient_purged"
          ? "Recipient has been deleted."
          : (notice.reason || notice.code || "Delivery failed.");
        const detail = rawDetail.replace(/[\p{Cc}\p{Cs}]/gu, " ").slice(0, 900);
        await parts.record(snapshotId, {
          state,
          provider_id: PROVIDER,
          message_id: notice.messageId,
          detail,
        });
      }
    },
    /** What was kept to be sent and is not known to have arrived: from an earlier start of Lens, or while Nexus was away. */
    async resume(store: LensStoreTransport) {
      const read = async (table: string, col: string, values: unknown[]) => values.length
        ? (await store.read({ subject: "lens", table, filter: [{ col, op: "in", value: values }], limit: 2000 })).rows : [];
      const owed = (await store.read({ subject: "lens", table: "comment_dispatch_claims", orderBy: [{ col: "created_at" }], limit: 256 })).rows;
      const batches = new Map((await read("comment_delivery_batches", "id", owed.map(({ batch_id }) => batch_id))).map(row => [row.id, row]));
      const members = new Map((await read("comment_delivery_batch_members", "batch_id", owed.map(({ batch_id }) => batch_id))).map(row => [row.batch_id, row]));
      await Promise.all(owed.map(async (claim: LensRow) => {
        const batch = batches.get(claim.batch_id);
        const member = members.get(claim.batch_id);
        const agent = batch && agentOf({ kind: String(batch.recipient_kind), target_id: String(batch.recipient_target_id) });
        const number = String(claim.dispatch_key);
        if (!batch || !member || !agent || underWay.has(number) || !await belongs(String(batch.recipient_source), agent)) return;
        const snapshotId = String(claim.entry_recipient_id);
        const job: Job = { expectedBoot: parts.boot?.(), snapshotId, number, message: String(batch.message_body), tried: Math.round(Number(claim.updated_at) * 1000), ...agent,
          label: String(batch.recipient_label), asked: true, since: Math.round(Number(batch.created_at) * 1000) - 60_000 };
        try {
          const why = await parts.still({ threadId: String(member.thread_id), entryId: String(member.entry_id), snapshotId });
          if (why === null) { handed.add(number); await run(job); return; }
          const messageId = await messages.find({ agentId: agent.agentId, number, since: job.since });
          await note(job, messageId ? { state: "sent", messageId } : { state: "refused", reason: why });
        } catch {
          warn("threads.delivery.resume_failed");
        }
      }));
    },
  };
}
