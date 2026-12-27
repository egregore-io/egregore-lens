import type { CommentRecipientIdentity } from "../../runtime/types/comments";
import { LensStoreError, type LensRow, type LensStoreTransport, type LensWriteOp } from "./transport";

export type Destination = { id: string; recipient: CommentRecipientIdentity; agent: string | null; label: string };
/** `tried`: when this try began. Nexus does one try once. The number stays the same for every try. */
type Dispatch = { dispatch_key: string; message: string; tried: number; first_tried: number };
export type Sent = Dispatch & { state: "pending" | "unknown" | "accepted_by_bus" | "failed"; batchId: string };

function requireMatch(condition: unknown): asserts condition {
  if (!condition) throw new LensStoreError("conflict", "Pending comment delivery or destination changed");
}

/**
 * Comments that go out as one message share its number, and each has a suffix of its own. Nexus knows the message by the
 * shared part, so whichever of them is asked about after a restart finds the same message.
 */
export const messageNumber = (key: string) => key.replace(/\+[1-9]\d*$/, "");
export const isTogether = (key: string) => messageNumber(key) !== key;

/** What became of the sends of these recipients so far. Each has one number for good, with the message it went out with.
 * The caller supplies the revision-checked reader used for the recipient snapshots. */
export async function formerDispatches(store: Pick<LensStoreTransport, "read">, subject: string,
  threadId: string, entryId: string, existing: Destination[], requestedAgent: (recipient: CommentRecipientIdentity) => string | null) {
  const result = new Map<string, Sent>();
  if (!existing.length) return result;
  async function read(table: string, col: string, ids: string[]) {
    const page = await store.read({ subject, table, filter: [{ col, op: "in", value: ids }], limit: 2000 });
    requireMatch(!page.truncated);
    return page.rows;
  }
  const targets = new Map(existing.map(target => [target.id, target]));
  const members = await read("comment_delivery_batch_members", "entry_recipient_id", [...targets.keys()]);
  const claims = new Map((await read("comment_dispatch_claims", "entry_recipient_id", [...targets.keys()])).map(row => [row.entry_recipient_id, row]));
  requireMatch([...claims.values()].every(({ batch_id }) => members.some(member => member.batch_id === batch_id)));
  if (!members.length) return result;
  const batches = await read("comment_delivery_batches", "id", [...new Set(members.map(({ batch_id }) => String(batch_id)))]);
  requireMatch(batches.length === new Set(members.map(({ batch_id }) => batch_id)).size);
  for (const target of targets.values()) {
    const claim = claims.get(target.id);
    const own = batches.filter(batch => members.some(member => member.batch_id === batch.id && member.entry_recipient_id === target.id))
      .sort((a, b) => Number(b.created_at) - Number(a.created_at));
    // Taken once is taken, also when an earlier Lens tried again after it. Else the one under way, else the newest.
    const batch = own.find(({ state }) => state === "accepted_by_bus") ?? own.find(({ id }) => id === claim?.batch_id) ?? own[0];
    if (!batch) continue;
    const member = members.find(row => row.batch_id === batch.id);
    const { idempotency_key: key, state, id: batchId } = batch;
    const open = state === "pending" || state === "unknown";
    requireMatch(member && member.ordinal === 0 && member.thread_id === threadId && member.entry_id === entryId
      && typeof key === "string" && /^lens-comment:[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}(?:\+[1-9]\d*)?$/.test(key)
      && typeof batchId === "string" && (open || state === "accepted_by_bus" || state === "failed")
      && (!open || (claim?.batch_id === batchId && claim.dispatch_key === key))
      && (state === "accepted_by_bus" || target.agent === requestedAgent(target.recipient))
      && batch.path === "" && batch.project_id === target.recipient.project_id && batch.recipient_kind === target.recipient.kind
      && batch.recipient_source === target.recipient.source && batch.recipient_target_id === target.recipient.target_id
      && typeof batch.message_body === "string" && batch.message_body.length);
    result.set(target.id, { dispatch_key: key, message: batch.message_body, state, batchId, first_tried: Math.round(Number(batch.created_at) * 1000),
      tried: Math.round(Number((open ? claim : batch)?.updated_at) * 1000) });
  }
  return result;
}

/** One independently settled delivery per target. Group writes by table so 32 recipients
 * fit in the same guarded transaction as their snapshots, even on a mixed retry. */
export function dispatchPlan(now: number) {
  const batches: LensRow[] = [];
  const members: LensRow[] = [];
  const claims: LensRow[] = [];
  const again: LensWriteOp[] = [];
  const tried = Math.round(now * 1000);
  return {
    /** Nexus did not take it. The same number and the same message once more. */
    retry(recipientId: string, { batchId, dispatch_key, message, first_tried }: Sent): Dispatch {
      again.push({ table: "comment_delivery_batches", op: "update", expectChanges: { min: 1, max: 1 }, set: { state: "pending", detail: "", updated_at: now },
        filter: [{ col: "id", op: "eq", value: batchId }, { col: "state", op: "eq", value: "failed" }] });
      claims.push({ entry_recipient_id: recipientId, dispatch_key, batch_id: batchId, created_at: now, updated_at: now });
      return { dispatch_key, message, tried, first_tried };
    },
    add({ id, recipient, label }: Destination, { threadId, entryId }: { threadId: string; entryId: string }, message: string, dispatch_key: string): Dispatch {
      const batch_id = crypto.randomUUID().replace(/-/g, "");
      batches.push({ id: batch_id, path: "", idempotency_key: dispatch_key, project_id: recipient.project_id,
        recipient_kind: recipient.kind, recipient_source: recipient.source, recipient_target_id: recipient.target_id,
        recipient_label: label, message_body: message, state: "pending", provider_id: null, message_id: null,
        detail: "", created_at: now, updated_at: now });
      members.push({ batch_id, ordinal: 0, entry_recipient_id: id, thread_id: threadId, entry_id: entryId });
      claims.push({ entry_recipient_id: id, dispatch_key, batch_id, created_at: now, updated_at: now });
      return { dispatch_key, message, tried, first_tried: tried };
    },
    operations(): LensWriteOp[] {
      const insert = (table: string, rows: LensRow[]): LensWriteOp[] =>
        rows.length ? [{ table, op: "insert", rows, expectChanges: { min: rows.length, max: rows.length } }] : [];
      return [...again, ...insert("comment_delivery_batches", batches), ...insert("comment_delivery_batch_members", members),
        ...insert("comment_dispatch_claims", claims)];
    },
  };
}
