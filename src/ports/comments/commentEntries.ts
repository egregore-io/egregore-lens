// A stored comment as the views have it: who wrote it, how that is known, and what became of it.
import type { AttachmentRef } from "../attachments/AttachmentStore";
import { agentDisplayName } from "./CommentDeliveryPort";
import type { CommentEntry, CommentEntryPreview, CommentEntryRecipient, CommentRecipientIdentity } from "@/runtime/types/comments";
import type { CommentAuthorKind, CommentDeliveryView, CommentEntryView, CommentMentionView, CommentProvenance, CommentReceiptStateView, CommentRecipientInput, TaskDiscussionSummary } from "./CommentsPort";

const RECEIPT_STATES = new Set(["not_sent", "accepted_by_bus", "delivered", "failed", "unknown"]);

const AUTHOR_KIND: Record<CommentProvenance, CommentAuthorKind> = {
  local: "user",
  relay: "agent",
  script: "agent",
  reply_door: "reply_door",
  unrecognised: "unrecognised",
};

const FALLBACK_LABEL: Record<CommentProvenance, string> = {
  local: "User",
  relay: "Agent",
  script: "Agent",
  reply_door: "Agent",
  unrecognised: "",
};

export function wireAttachments(files: readonly AttachmentRef[] | undefined) {
  return files?.length
    ? { attachments: files.map(({ id, name, type, size }) => ({ attachment_id: id, name, type, size })) }
    : {};
}

/** A stored entry as every comment view shows it (author, provenance). */
export function commentEntryView(entry: CommentEntry): CommentEntryView {
  const provenance = provenanceOf(entry);
  const mentions = entry.metadata?.v === 1 && Array.isArray(entry.metadata.mentions)
    ? entry.metadata.mentions.flatMap(({ recipient, label }) =>
      recipient?.kind === "nexus-agent" && typeof label === "string"
        ? [{ projectId: recipient.project_id, label }] : [])
    : [];
  const storedMentions = entry.metadata?.v === 1 && Array.isArray(entry.metadata.mentions)
    ? entry.metadata.mentions.flatMap(({ recipient, label }) =>
      recipient && typeof recipient.target_id === "string" && typeof label === "string"
        ? [{ id: recipient.target_id, kind: recipient.kind, label, projectId: recipient.project_id }] : [])
    : [];
  return {
    ...(mentions.length ? { agentMentions: mentions } : {}),
    ...(storedMentions.length ? { mentions: storedMentions } : {}),
    id: entry.id,
    alias: entry.ref,
    ...(entry.address ? { address: entry.address } : {}),
    number: entry.number,
    threadId: entry.thread_id,
    author: authorView(entry, provenance),
    provenance,
    body: String(entry.body ?? ""),
    ...(entry.attachments?.length ? {
      attachments: entry.attachments.map(({ attachment_id, name, type, size }) => ({ id: attachment_id, name, type, size })),
    } : {}),
    createdAt: entry.created_at,
    delivery: (Array.isArray(entry.recipients) ? entry.recipients : []).map(deliveryView),
  };
}

/**
 * The author as the view may show it. An unrecognised row exposes neither its
 * stored label nor its stored id. Only a recognised agent row (a verified
 * relay, script or door reply) carries the stored author id, as avatar seed
 * material: it is read from the stored author alone, never from a capability,
 * relay or request id, and it is not authenticated caller proof.
 */
type AuthorEvidence = Pick<CommentEntryPreview,
  "kind" | "author" | "source" | "relay" | "reply_to_entry_id" | "reply_capability_id"
>;

export function entryPreview(entry: CommentEntryPreview | CommentEntry, preview: string): NonNullable<TaskDiscussionSummary["latest"]> {
  return {
    id: entry.id, createdAt: entry.created_at, preview,
    author: authorView(entry, provenanceOf(entry)),
  };
}

function authorView(entry: AuthorEvidence, provenance: CommentProvenance): CommentEntryView["author"] {
  const kind = AUTHOR_KIND[provenance];
  if (provenance === "unrecognised") return { kind, label: FALLBACK_LABEL[provenance] };
  const storedId = entry.author?.id;
  if (provenance === "script") return { kind, id: storedId, label: entry.author.label || storedId };
  const agentRow = provenance === "relay" || provenance === "reply_door";
  const label = agentRow
    ? agentDisplayName(entry.author?.label, storedId) ?? FALLBACK_LABEL[provenance]
    : entry.author?.label || storedId || FALLBACK_LABEL[provenance];
  return agentRow && present(storedId) ? { kind, label, id: storedId } : { kind, label };
}

/**
 * The explicit provenance cases (C40 mapping rule). A comment is the user's
 * only when its source is `local_user`. A `relay` is an agent's only with its
 * relay ids and an agent author. A `local_reply_door` reply is the door's only
 * with its stored evidence: the capability it consumed and the comment it
 * answers, no relay ids, an agent-authored `reply` for a named recipient. Any
 * other source (one added later included) or incomplete evidence is
 * unrecognised: it never falls through to the user or to a verified agent.
 */
function provenanceOf(entry: AuthorEvidence): CommentProvenance {
  switch (entry.source) {
    case "local_user":
      return "local";
    case "relay":
      return hasRelayIds(entry.relay) && entry.author?.type === "agent" ? "relay" : "unrecognised";
    case "local_reply_door":
      return hasDoorEvidence(entry) ? "reply_door" : "unrecognised";
    case "local_script":
      return entry.kind === "reply" && entry.author?.type === "agent" && present(entry.author.id)
        && !entry.relay && !entry.reply_to_entry_id && !entry.reply_capability_id ? "script" : "unrecognised";
    default:
      return "unrecognised";
  }
}

function hasRelayIds(relay: CommentEntry["relay"] | undefined): boolean {
  return Boolean(relay) && present(relay?.provider_id) && present(relay?.message_id);
}

// `reply_capability_id` is a provenance reference, read here only to recognise
// the row. It is never copied into the view, so no component can display it.
function hasDoorEvidence(entry: AuthorEvidence): boolean {
  return (
    present(entry.reply_capability_id) &&
    present(entry.reply_to_entry_id) &&
    (entry.relay === null || entry.relay === undefined) &&
    entry.kind === "reply" &&
    entry.author?.type === "agent" &&
    (present(entry.author.label) || present(entry.author.id))
  );
}

export function present(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function deliveryView(recipient: CommentEntryRecipient): CommentDeliveryView {
  const messageId = recipient.delivery?.message_id;
  return {
    snapshotId: recipient.id,
    threadRecipientId: present(recipient.thread_recipient_id) ? recipient.thread_recipient_id : null,
    recipientLabel: present(recipient.label) ? recipient.label : recipientLabel(recipient.recipient),
    targetId: recipient.recipient?.target_id ?? "",
    recipient: recipientIdentity(recipient.recipient),
    state: receiptState(recipient.delivery?.state),
    detail: recipient.delivery?.detail ?? "",
    messageId: present(messageId) ? messageId : null,
  };
}

/** A recorded state as the view may show it: never upgraded, unknown when unrecognised. */
export function receiptState(recorded: unknown): CommentReceiptStateView | null {
  if (recorded === undefined || recorded === null) return null;
  return typeof recorded === "string" && RECEIPT_STATES.has(recorded)
    ? (recorded as CommentReceiptStateView)
    : "unknown";
}

export function recipientIdentity(identity: CommentRecipientIdentity | undefined): CommentRecipientInput {
  return {
    projectId: identity?.project_id ?? "",
    kind: identity?.kind ?? "",
    source: identity?.source ?? "",
    targetId: identity?.target_id ?? "",
  };
}

export function recipientLabel(identity: CommentRecipientIdentity | undefined): string {
  return identity?.target_id || identity?.kind || "recipient";
}

/** Who a comment names, for the store. Who gets it is decided elsewhere. */
export function wireMentions(mentions: readonly CommentMentionView[] | undefined) {
  return mentions?.length ? {
    metadata: {
      v: 1 as const,
      mentions: mentions.map(({ id, label, projectId }) => ({
        label, recipient: { project_id: projectId, kind: "nexus-agent" as const, source: "local" as const, target_id: id },
      })),
    },
  } : {};
}
