// What agents answer, filed under the comment it answers. The Lens plugin of Nexus keeps every message of an agent to the
// person at this computer in its inbox, also while Lens is closed, and each write there is told. Lens files what is an answer
// and takes it out of the inbox. What could not be filed stays there and is tried again. A message is filed once, by its ID.
import { fileReply, type ReplyPlacement } from "@/threads/storage/replies";
import { INBOX, LensStoreError, type LensRow, type LensStoreTransport } from "@/threads/storage/transport";
import type { Incoming, Messages, Position } from "./nexusMessages";

const EARLIER = "answers_before_inbox";
const FAILED_MS = [1000, 5000, 15_000, 60_000];
const PAGE = 100;
/** So long an answer that found no comment is kept, for Lens to say so. Nobody else clears the inbox. */
const UNPLACED_MS = 30 * 24 * 60 * 60 * 1000;
/** Keep an unmatched settlement briefly in case the accepted receipt is still being written. */
const SETTLED_WAIT_MS = 5 * 60 * 1000;

export type SettledNotice = {
  messageId: string;
  recipientId: string;
  outcome: "delivered" | "failed" | "refused" | "unknown";
  reason: string | null;
  code: string | null;
  settledAt: number;
};

export type AnswerParts = {
  store: LensStoreTransport;
  source: string;
  localGateway?: string | null;
  messages: Pick<Messages, "after">;
  person(): Promise<{ id: string }>;
  live(): unknown;
  signal: AbortSignal;
  resolve: Parameters<typeof fileReply>[1]["resolve"];
  placement(event: ReplyPlacement): void;
  deliverySettled?(notice: SettledNotice): Promise<boolean>;
  warn(event: string): void;
};

function settled(row: LensRow): SettledNotice | null {
  if (row.kind !== "settled") return null;
  const { message_id: messageId, recipient: recipientId, outcome, reason, code, created_at_ms: settledAt } = row;
  if (typeof messageId !== "string" || !messageId || typeof recipientId !== "string" || !recipientId) return null;
  if (outcome !== "delivered" && outcome !== "failed" && outcome !== "refused" && outcome !== "unknown") return null;
  return {
    messageId,
    recipientId,
    outcome,
    reason: typeof reason === "string" && reason.trim() ? reason.trim() : null,
    code: typeof code === "string" && code.trim() ? code.trim() : null,
    settledAt: typeof settledAt === "number" ? settledAt : Date.now(),
  };
}

function kept(row: LensRow): Incoming | null {
  const { message_id: messageId, sender: from, recipient: to, body, answers_json: answers, created_at_ms: at } = row;
  if (typeof messageId !== "string" || typeof from !== "string" || typeof body !== "string" || typeof at !== "number") return null;
  let known: unknown;
  try { known = JSON.parse(String(answers ?? "[]")); } catch { /* It says nothing about what it answers. */ }
  return { messageId, fromAgentId: from, from: null, toAgentId: typeof to === "string" ? to : null, body, at, number: null,
    answers: Array.isArray(known) ? known.filter((id): id is string => typeof id === "string" && !!id) : [] };
}

export function agentAnswers(parts: AnswerParts) {
  const { store, live, signal, warn } = parts;

  /** Answers to a comment that is not there: they stay in the inbox, so that Lens can still say so after its next start. */
  const unplaced = new Set<string>();

  async function file(message: Incoming, person: string) {
    if (message.fromAgentId === person || (message.toAgentId !== null && message.toAgentId !== person)) return;
    await fileReply(store, { source: parts.source, localGateway: parts.localGateway, resolve: parts.resolve, warn,
      async assertCurrent() { if (!live()) throw new LensStoreError("conflict", "Lens source changed"); },
      replyPlacement(event) { if (event.reason !== null) unplaced.add(event.messageId); if (live()) parts.placement(event); } }, message).catch(error => {
      if (live()) parts.placement({ messageId: message.messageId, discussion: "", reason: "write_failed" });
      throw error;
    });
  }

  /** True when nothing is left. */
  async function emptyInbox(): Promise<boolean> {
    const { id } = await parts.person();
    let failed = 0;
    for (let left = 0;;) {
      const { rows, truncated } = await store.read({ subject: INBOX, table: INBOX, orderBy: [{ col: "position" }], limit: PAGE, offset: left });
      const donePositions: unknown[] = [];
      const doneMessageIds: unknown[] = [];
      for (const row of rows) {
        if (!live()) return true;
        if (row.kind === "settled") {
          const notice = settled(row);
          try {
            const matched = notice && parts.deliverySettled ? await parts.deliverySettled(notice) : true;
            if (!matched && notice && notice.settledAt > Date.now() - SETTLED_WAIT_MS) {
              left++;
            } else if (typeof row.position === "number") {
              donePositions.push(row.position);
            } else {
              doneMessageIds.push(row.message_id);
            }
          } catch { failed++; left++; }
          continue;
        }
        const message = kept(row);
        try {
          if (message && !unplaced.has(message.messageId)) await file(message, id);
          if (message && unplaced.has(message.messageId) && message.at > Date.now() - UNPLACED_MS) {
            left++;
          } else if (typeof row.position === "number") {
            donePositions.push(row.position);
          } else {
            doneMessageIds.push(row.message_id);
          }
        } catch { failed++; left++; }
      }
      if (donePositions.length && !await take("position", donePositions)) return true;
      if (doneMessageIds.length && !await take("message_id", doneMessageIds)) return true;
      if (!truncated) return !failed;
    }
  }
  /** False when others write so much at that moment that the rows wait for the next notice, which follows anyway. */
  async function take(col: "position" | "message_id", ids: unknown[]): Promise<boolean> {
    for (let tries = 0; ; tries++) {
      const { revision } = await store.read({ subject: INBOX, table: INBOX, columns: ["message_id"], limit: 1 });
      try {
        await store.batch({ subject: INBOX, mutationId: crypto.randomUUID(), expectedRevision: revision, operation: "incoming_messages.taken",
          operations: [{ op: "delete", table: INBOX, filter: [{ col, op: "in", value: ids }] }] });
        return true;
      } catch (error) {
        // Another message came in at that moment.
        if (!(error instanceof LensStoreError) || !["stale_revision", "conflict"].includes(error.kind)) throw error;
        if (tries >= 20) return false;
      }
    }
  }

  /** Once: what agents answered after the first discussion and before the plugin kept their messages. */
  async function earlier() {
    const { rows: [seen], revision } = await store.read({ subject: "lens.answers", table: "ref_counters", filter: [{ col: "name", op: "eq", value: EARLIER }], limit: 1 });
    if (seen) return;
    const until = Date.now();
    const { rows: [first] } = await store.read({ subject: "lens", table: "comment_threads", columns: ["created_at"], orderBy: [{ col: "created_at" }], limit: 1 });
    if (first) {
      const { id } = await parts.person();
      let position: Position = { at: Math.floor(Number(first.created_at) * 1000) };
      for (let more = true; more && live();) {
        const page = await parts.messages.after(id, position);
        for (const message of page.messages) if (message.at <= until && !message.number) await file(message, id);
        const last = page.messages.at(-1);
        more = page.more && !!last && last.at <= until;
        if (last) position = { at: last.at, messageId: last.messageId };
      }
    }
    if (live()) await store.batch({ subject: "lens.answers", mutationId: crypto.randomUUID(), expectedRevision: revision, operation: "answers.read",
      operations: [{ op: "upsert", table: "ref_counters", conflictColumns: ["name"], row: { name: EARLIER, value: until } }] });
  }

  async function run() {
    let at: { afterSeq: number; expectedBootEpoch: string } | undefined;
    let before = false;
    let failures = 0;
    while (live()) {
      try {
        // The place first, then what is there: nothing that comes in between is missed.
        if (!at) {
          const { latestSeq, bootEpoch } = await store.changes({ afterSeq: 0, limit: 1 }, signal);
          at = { afterSeq: latestSeq, expectedBootEpoch: bootEpoch };
        }
        if (!await emptyInbox()) throw new Error("Not everything could be filed");
        // Only now: a plugin without an inbox has said so by then.
        if (!before) { await earlier(); before = true; }
        failures = 0;
        const { nextSeq, gap } = await store.changes({ subject: INBOX, ...at, waitMs: 5000 }, signal);
        at = gap ? undefined : { ...at, afterSeq: nextSeq };
      } catch (error) {
        if (!live()) return;
        if (error instanceof LensStoreError && error.kind === "invalid_params") {
          // An older plugin has no inbox. Comments and the answer command go on without it.
          warn("threads.reply.no_inbox");
          return;
        }
        at = undefined;
        warn("threads.reply.recovery_failed");
        await new Promise<void>(resolve => {
          const timer = setTimeout(done, FAILED_MS[Math.min(failures++, FAILED_MS.length - 1)]);
          (timer as { unref?(): void }).unref?.();
          function done() { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); }
          signal.addEventListener("abort", done, { once: true });
        });
      }
    }
  }
  return { run };
}
