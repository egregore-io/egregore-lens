// The inbox that the Lens plugin fills by itself with what agents write to the person at this computer.
import type { LensStoreTransport } from "@/threads/storage/transport";

const TABLE = "incoming_messages";
export const INCOMING_SCHEMA = `
CREATE TABLE incoming_messages (position INTEGER PRIMARY KEY AUTOINCREMENT, message_id TEXT NOT NULL UNIQUE, sender TEXT NOT NULL, recipient TEXT NOT NULL,
  answers_json TEXT NOT NULL, body TEXT NOT NULL, created_at_ms INTEGER NOT NULL, received_at_ms INTEGER NOT NULL);`;

export async function keepIncoming(store: Pick<LensStoreTransport, "read" | "batch">, { messageId, from, to, answers = [], body, at }:
  { messageId: string; from: string; to: string; answers?: readonly string[]; body: string; at: number }) {
  const { revision } = await store.read({ subject: TABLE, table: TABLE, limit: 1 });
  await store.batch({ subject: TABLE, mutationId: "kept-" + messageId, expectedRevision: revision, operation: "incoming_messages.kept",
    operations: [{ op: "insert", table: TABLE, row: { message_id: messageId, sender: from, recipient: to, answers_json: JSON.stringify(answers), body,
      created_at_ms: at, received_at_ms: at } }] });
}
