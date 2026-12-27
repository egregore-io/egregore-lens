import "./attachments.css";
import { FileAudio, FileText, Image as ImageIcon, RotateCcw, X } from "lucide-react";
import { attachmentTypeBadge, formatAttachmentSize, isAudioAttachment } from "./useImageAttachment";

/** Where a file is on its way, while it is not there yet. */
export type AttachmentUpload =
  | { status: "waiting" }
  /** `progress` from 0 to 1. */
  | { status: "uploading"; progress: number }
  | { status: "failed"; reason?: string | null; retry?: boolean };

/** One file or picture in a box that is being written in. */
export type AttachmentTrayItem = {
  id: string;
  label?: string | null;
  path?: string;
  media_kind?: string | null;
  mime_type?: string | null;
  bytes?: number;
  previewUrl?: string | null;
  /** Absent: the file is there. */
  upload?: AttachmentUpload | null;
};

export function uploadPercent(progress: number): number {
  return Math.round(Math.min(Math.max(progress || 0, 0), 1) * 100);
}

function UploadNote({ upload }: { upload: AttachmentUpload }) {
  if (upload.status === "uploading") {
    const percent = uploadPercent(upload.progress);
    return (
      <span className="lens-composer-attachment-meta" role="progressbar" aria-label="Uploading"
        aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}>
        {percent}%
      </span>
    );
  }
  return (
    <span className="lens-composer-attachment-meta" role="status" title={upload.status === "failed" ? upload.reason ?? undefined : undefined}>
      {upload.status === "failed" ? "Not uploaded" : "Waiting"}
    </span>
  );
}

/** The files and pictures added to a message or a comment that is not sent yet. */
export function AttachmentTray({ attachments, onRemove, onRetry }: {
  attachments: readonly AttachmentTrayItem[];
  onRemove: (id: string) => void;
  onRetry?: (id: string) => void;
}) {
  const hasFiles = attachments.some((attachment) => attachment.media_kind === "file");
  return (
    <div
      className="lens-composer-attachments"
      aria-label={hasFiles ? "Attachments" : "Attached images"}
    >
      {attachments.map((attachment) => {
        const isFile = attachment.media_kind === "file";
        const name = attachment.label ?? attachment.path ?? "File";
        const { upload } = attachment;
        const fileSize =
          isFile && typeof attachment.bytes === "number" && attachment.bytes > 0
            ? formatAttachmentSize(attachment.bytes)
            : "";
        const fileType = isFile ? attachmentTypeBadge(attachment) : "";
        const fileMeta = [fileSize, fileType].filter(Boolean).join(" · ");
        return (
          <span
            className="lens-composer-attachment-chip"
            data-attachment-kind={attachment.media_kind}
            data-upload={upload?.status}
            key={attachment.id}
          >
            {attachment.previewUrl ? (
              <img
                alt=""
                className="lens-composer-attachment-thumb"
                src={attachment.previewUrl}
              />
            ) : isFile ? (
              isAudioAttachment(attachment) ? (
                <FileAudio className="lens-composer-icon-sm u-shrink-0" aria-hidden="true" />
              ) : (
                <FileText className="lens-composer-icon-sm u-shrink-0" aria-hidden="true" />
              )
            ) : (
              <ImageIcon className="lens-composer-icon-sm u-shrink-0" aria-hidden="true" />
            )}
            <span className="lens-composer-attachment-label" title={upload ? name : undefined}>
              {name}
            </span>
            {upload ? <UploadNote upload={upload} /> : fileMeta ? (
              <span className="lens-composer-attachment-meta">{fileMeta}</span>
            ) : null}
            {upload?.status === "failed" && upload.retry && onRetry ? (
              <button
                aria-label={`Try again: ${name}`}
                className="lens-composer-attachment-remove"
                onClick={() => onRetry(attachment.id)}
                title="Try again"
                type="button"
              >
                <RotateCcw className="lens-composer-icon-sm" />
              </button>
            ) : null}
            <button
              aria-label={`Remove ${name}`}
              className="lens-composer-attachment-remove"
              onClick={() => onRemove(attachment.id)}
              title="Remove attachment"
              type="button"
            >
              <X className="lens-composer-icon-sm" />
            </button>
          </span>
        );
      })}
    </div>
  );
}
