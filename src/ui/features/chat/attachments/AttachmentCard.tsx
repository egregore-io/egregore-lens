import "./attachments.css";
import type { MouseEvent } from "react";

export const CARD_PICTURE_GONE = "Image no longer available";

/** One file or picture that was sent: its picture or what kind of file it is, and its name. */
export function AttachmentCard({ label, picture, chip, note, href, onOpen, onPictureError }: {
  label: string;
  picture?: string | null;
  /** Shown in place of a picture: the kind and size of the file. */
  chip: string;
  /** Shown in place of both: why there is nothing to see. */
  note?: string | null;
  href?: string;
  /** Absent: there is nothing to open. */
  onOpen?: (event: MouseEvent<HTMLElement>) => void;
  onPictureError?: () => void;
}) {
  const content = (
    <>
      {picture ? (
        <img
          alt={label}
          className="lens-chat-user-media-thumb"
          loading="lazy"
          onError={onPictureError}
          src={picture}
        />
      ) : note ? (
        <span className="lens-chat-user-media-placeholder lens-chat-user-media-unavailable" role="status">
          {note}
        </span>
      ) : (
        <span className="lens-chat-attachment-file-chip">{chip}</span>
      )}
      <span className="lens-chat-attachment-label">{label}</span>
    </>
  );
  const shared = { className: "lens-chat-attachment-card", title: label };
  if (href !== undefined) {
    return (
      <a {...shared} aria-label={`Open attachment ${label}`} href={href}
        onClick={(event) => {
          event.preventDefault();
          onOpen?.(event);
        }}>
        {content}
      </a>
    );
  }
  return onOpen
    ? <button {...shared} type="button" aria-label={`Open attachment ${label}`} onClick={onOpen}>{content}</button>
    : <span {...shared}>{content}</span>;
}

/** "PDF · 1.2 MB": the kind and size of a file, as far as they are known. */
export function attachmentCardChip(attachment: { label: string; mimeType?: string | null; sizeLabel?: string | null }): string {
  const dot = attachment.label.lastIndexOf(".");
  const ext =
    dot > 0 && dot < attachment.label.length - 1
      ? attachment.label.slice(dot + 1).toUpperCase()
      : "";
  const typeTag =
    ext && ext.length <= 6
      ? ext
      : attachment.mimeType?.startsWith("audio/")
        ? "AUDIO"
        : attachment.mimeType === "application/pdf"
          ? "PDF"
          : "";
  if (typeTag && attachment.sizeLabel) return `${typeTag} · ${attachment.sizeLabel}`;
  if (attachment.sizeLabel) return attachment.sizeLabel;
  if (typeTag && attachment.mimeType) return typeTag;
  return "Attachment";
}
