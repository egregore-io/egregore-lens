import type { CommentMetadata, CommentRecipientIdentity } from "../../runtime/types/comments";

function fields(raw: unknown, allowed: string[], name: string): asserts raw is Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(name + " must be an object");
  const unknown = Object.keys(raw).filter(key => !allowed.includes(key));
  if (unknown.length) throw new Error("unknown " + name + " fields: " + unknown.sort().join(", "));
}

function strip(value: string): string {
  return value.replace(/^[\p{White_Space}\u001c-\u001f]+|[\p{White_Space}\u001c-\u001f]+$/gu, "");
}

function line(value: unknown, name: string, limit: number, trim = false): string {
  if (typeof value !== "string" || !strip(value)) throw new Error(name + " cannot be empty");
  if (/[\p{Cc}\p{Cs}]/u.test(value)) throw new Error(name + " contains invalid characters");
  const text = trim ? strip(value) : value;
  if (Array.from(text).length > limit) throw new Error(name + " exceeds " + limit + " characters");
  return text;
}

export function validateRecipient(raw: unknown): CommentRecipientIdentity {
  fields(raw, ["project_id", "kind", "source", "target_id"], "recipient");
  const project_id = typeof raw.project_id === "string" ? strip(raw.project_id) : "";
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,96}$/.test(project_id)) throw new Error("invalid project id");
  if (typeof raw.kind !== "string" || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(raw.kind)) throw new Error("invalid recipient kind");
  return {
    project_id, kind: raw.kind, source: line(raw.source, "recipient source", 512),
    target_id: line(raw.target_id, "recipient target_id", 512),
  };
}

/** C39 revision 1. Labels never select the recipient. */
export function validateMetadata(raw: unknown): CommentMetadata {
  if (raw == null) return { v: 1, mentions: [] };
  fields(raw, ["v", "mentions"], "metadata");
  if (raw.v !== 1) throw new Error("metadata needs v: 1");
  const items = "mentions" in raw ? raw.mentions : [];
  if (!Array.isArray(items)) throw new Error("mentions must be a list");
  if (items.length > 32) throw new Error("metadata allows at most 32 mentions");
  const identities = new Set<string>();
  const labels = new Set<string>();
  const result: CommentMetadata = { v: 1, mentions: [] };
  for (const item of items) {
    fields(item, ["label", "recipient"], "mention");
    const identity = validateRecipient(item.recipient);
    const label = line(item.label, "mention label", 120, true);
    const key = JSON.stringify(identity);
    if (identities.has(key)) throw new Error("duplicate mention of one recipient");
    if (labels.has(label)) throw new Error("ambiguous mention label for two recipients");
    identities.add(key);
    labels.add(label);
    result.mentions.push({ label, recipient: identity });
  }
  if (new TextEncoder().encode(JSON.stringify(result)).length > 16 * 1024) throw new Error("metadata exceeds 16384 bytes");
  return result;
}

export function parseStoredMetadata(raw: unknown): CommentMetadata {
  if (raw === null) return { v: 1, mentions: [] };
  if (typeof raw !== "string") throw new Error("Missing stored comment metadata");
  return validateMetadata(JSON.parse(raw));
}
