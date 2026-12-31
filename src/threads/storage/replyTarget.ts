import { nexusAddress } from "../../lib/nexusIdentity";
import type { CommentThread } from "../../runtime/types/comments";
import type { ProjectRuntimeLink } from "../../runtime/types/projects";
import { LensStoreError, type LensFilter, type LensReadRequest, type LensStoreTransport } from "./transport";

type Sender = { providerId: string; integrationId: string; kind: string; source: string; localGateway?: string | null; senderId: string; address?: string; outbound: ReadonlySet<string> | null };
type Link = Pick<ProjectRuntimeLink, "id" | "project_id" | "kind" | "source" | "target_id" | "provider_id" | "integration_id">;
type Target = { label: string; entryId: string; snapshotId: string };
type Match = Target & { number: number; linked: boolean };
const eq = (col: string, value: string): LensFilter => ({ col, op: "eq", value });
const among = (col: string, value: string[]): LensFilter => ({ col, op: "in", value });
const text = (value: unknown): value is string => typeof value === "string" && !!value.trim();

function check(ok: unknown): asserts ok {
  if (!ok) throw new LensStoreError("invalid_response", "Incomplete comment reply evidence");
}

// Direct recipients store both the agent and a serialized [agent, node] endpoint.
function endpointMatches(target: unknown, senderId: string) {
  if (!text(target)) return false;
  try {
    const endpoint = JSON.parse(target);
    return Array.isArray(endpoint) && endpoint.length === 2 && endpoint[0] === senderId
      && (endpoint[1] === null || text(endpoint[1]));
  } catch {
    return false;
  }
}

/** The caller holds one revision across these reads and the guarded reply append.
 * Linked sends have priority across the entire thread. A direct send is a fallback
 * only if this sender has no accepted send through a current project link. */
export async function replyTarget(
  store: Pick<LensStoreTransport, "read">, subject: string, thread: Pick<CommentThread, "id" | "project_id">,
  sender: Sender, links: readonly Link[], scope: "message" | "local_discussion" = "message",
): Promise<Target | null> {
  const { senderId, kind, source, providerId, integrationId, outbound } = sender;
  if (!(outbound === null ? text(sender.address) || scope === "local_discussion" : outbound.size) || ![thread.id, senderId, kind, source, providerId, integrationId].every(text)) return null;
  // A local discussion may predate signed IPC. Only include the exact alias
  // established for this visit, never every loopback URL.
  const alias = source === "bridge://local" ? nexusAddress(source, sender.localGateway) : source;
  const sources = alias === source ? [source] : [source, alias];
  // An identical link can be removed and re-added. Its current identity and
  // owner stamps matter, not the historical row id on the frozen snapshot.
  const matching = links.filter(link => text(thread.project_id) && link.project_id === thread.project_id
    && link.kind === kind && text(link.source) && sources.includes(link.source) && link.target_id === senderId);
  const [link] = matching;
  const canLink = matching.length === 1 && text(link.id) && (
    (link.provider_id === null && link.integration_id === null)
    || (link.provider_id === providerId && link.integration_id === integrationId));

  // A page's identifiers fit in one subsequent IN predicate.
  async function* pages(table: string, filter: LensFilter[], columns: string[], orderBy: LensReadRequest["orderBy"]) {
    const limit = 256;
    for (let offset = 0; ; offset += limit) {
      const page = await store.read({ subject, table, columns, filter, orderBy, limit, offset });
      check(page.rows.length <= limit && (!page.truncated || page.rows.length === limit));
      if (page.rows.length) yield page.rows;
      if (!page.truncated) break;
    }
  }

  let fallback: Match | undefined;
  let before = Infinity;
  for await (const entries of pages("comment_entries", [eq("thread_id", thread.id),
    ...(sender.address ? [eq("address", sender.address)] : [])],
    ["id", "thread_id", "number", "address"], [{ col: "number", dir: "desc" }])) {
    const numbers = new Map<string, number>();
    for (const row of entries) {
      check((!sender.address || row.address === sender.address) && row.thread_id === thread.id && text(row.id) && !numbers.has(row.id) && typeof row.number === "number"
        && Number.isSafeInteger(row.number) && row.number > 0 && row.number < before);
      numbers.set(row.id, row.number);
      before = row.number;
    }
    let linked: Match | undefined;
    for await (const snapshots of pages("comment_entry_recipients", [among("entry_id", [...numbers.keys()]), among("source", sources)],
      ["id", "entry_id", "project_id", "kind", "source", "target_id", "agent_id", "label"], [{ col: "id" }])) {
      const eligible = new Map<string, Match>();
      for (const row of snapshots) {
        check(text(row.id) && text(row.entry_id) && numbers.has(row.entry_id) && text(row.source) && sources.includes(row.source));
        const viaLink = canLink && row.project_id === thread.project_id && row.kind === kind
          && row.target_id === senderId && (row.agent_id === null || row.agent_id === senderId);
        const direct = row.project_id === "" && row.agent_id === senderId
          && (row.kind === "direct-agent:" + providerId || row.kind === "file-owner:" + providerId)
          && endpointMatches(row.target_id, senderId);
        if (!viaLink && !direct) continue;
        eligible.set(row.id, { linked: viaLink, number: numbers.get(row.entry_id)!, entryId: row.entry_id,
          snapshotId: row.id, label: text(row.label) ? row.label : senderId });
      }
      if (!eligible.size) continue;
      // A later failure never cancels an earlier accepted send. Look for any
      // acceptance from this provider, including on a superseded snapshot.
      for await (const receipts of pages("comment_entry_receipts", [among("entry_recipient_id", [...eligible.keys()]),
        eq("provider_id", providerId), eq("state", "accepted_by_bus")],
        ["entry_recipient_id", "provider_id", "state", "message_id"], [{ col: "entry_recipient_id" }, { col: "number" }])) {
        for (const row of receipts) {
          check(text(row.entry_recipient_id) && eligible.has(row.entry_recipient_id)
            && row.state === "accepted_by_bus" && row.provider_id === providerId);
          // Recovery supplies candidate IDs, narrowed to one when
          // the reply explicitly addresses a particular message.
          if (!text(row.message_id) || (outbound && !outbound.has(row.message_id))) continue;
          const hit = eligible.get(row.entry_recipient_id)!;
          if (hit.linked) {
            if (!linked || hit.number > linked.number) linked = hit;
          } else if (!fallback || hit.number > fallback.number) fallback = hit;
        }
      }
    }
    if (linked) {
      const { entryId, snapshotId, label } = linked;
      return { entryId, snapshotId, label };
    }
    if (fallback && !canLink) break;
  }
  if (!fallback) return null;
  const { entryId, snapshotId, label } = fallback;
  return { entryId, snapshotId, label };
}
