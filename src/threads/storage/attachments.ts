import type { CommentAttachment } from "../../runtime/types/comments";
import { LensStoreError, type LensRow } from "./transport";

export const attachmentFields = ["attachment_id", "name", "type", "size"];

function line(value: unknown): value is string {
  return typeof value === "string" && !/[\p{Cc}\p{Cs}]/u.test(value);
}

// A reference is valid while the upload is pending. The attachment service
// owns the bytes, access decisions and current status.
function snapshot({ attachment_id, name, type, size }: LensRow): CommentAttachment | null {
  if (!line(attachment_id) || !attachment_id.trim() || /[\\/]/.test(attachment_id)
      || !line(name) || !name.trim() || /[\\/]/.test(name) || !line(type)
      || typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) return null;
  return { attachment_id, name, type, size };
}

export function validateAttachments(input: unknown = []): CommentAttachment[] {
  if (!Array.isArray(input)) throw new Error("Invalid comment attachments");
  return Array.from(input, item => {
    const value = item && typeof item === "object" && !Array.isArray(item)
      && Object.keys(item).every(k => attachmentFields.includes(k)) && snapshot(item);
    if (!value) throw new Error("Invalid comment attachment");
    return value;
  });
}

export function addStoredAttachment(attachments: CommentAttachment[], row: LensRow) {
  const value = snapshot(row);
  if (!value || row.number !== attachments.length + 1) {
    throw new LensStoreError("invalid_response", "Invalid stored comment attachment");
  }
  attachments.push(value);
}
