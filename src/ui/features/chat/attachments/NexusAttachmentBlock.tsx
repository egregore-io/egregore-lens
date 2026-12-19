import { useContext, useEffect, useState } from "react";
import { ChatFileSourceAgentContext, openChatFileInRail } from "@/ui/workbench/routing/openChatFile";
import {
  attachmentGalleryImage,
  isGalleryAttachment,
  useChatImageGalleryOpener,
} from "./chatGalleryImages";

export type NexusAttachmentRef = {
  label: string;
  path: string;
  thumbPath?: string | null;
  mimeType?: string | null;
  sizeLabel?: string | null;
};

type ParsedNexusAttachmentBlock = {
  attachments: readonly NexusAttachmentRef[];
  visibleContent: string;
};

export function parseNexusAttachmentBlock(
  content: string,
): ParsedNexusAttachmentBlock | null {
  const lines = content.split(/\r?\n/);
  const headerIndex = lines.findIndex((line) => line === "Attachments:");
  if (headerIndex < 0) return null;

  const trailingLines = lines.slice(headerIndex);
  const attachments: NexusAttachmentRef[] = [];
  let index = 1;
  while (index < trailingLines.length) {
    const itemMatch = /^- ([^:\n]+): (.+)$/.exec(trailingLines[index] ?? "");
    if (!itemMatch) return null;
    index += 1;
    let thumbPath: string | null = null;
    let mimeType: string | null = null;
    let sizeLabel: string | null = null;
    let metaCount = 0;
    while (index < trailingLines.length) {
      const line = trailingLines[index] ?? "";
      const thumbnailMatch = /^  thumbnail: (.+)$/.exec(line);
      if (thumbnailMatch) {
        thumbPath = thumbnailMatch[1].trim();
        metaCount += 1;
        index += 1;
        continue;
      }
      const typeMatch = /^  type: (.+)$/.exec(line);
      if (typeMatch) {
        mimeType = typeMatch[1].trim();
        metaCount += 1;
        index += 1;
        continue;
      }
      const sizeMatch = /^  size: (.+)$/.exec(line);
      if (sizeMatch) {
        sizeLabel = sizeMatch[1].trim();
        metaCount += 1;
        index += 1;
        continue;
      }
      break;
    }
    if (metaCount === 0) return null;
    attachments.push({
      label: itemMatch[1].trim(),
      path: itemMatch[2].trim(),
      ...(thumbPath ? { thumbPath } : {}),
      ...(mimeType ? { mimeType } : {}),
      ...(sizeLabel ? { sizeLabel } : {}),
    });
  }
  if (!attachments.length) return null;
  return {
    attachments,
    visibleContent: lines.slice(0, headerIndex).join("\n").trimEnd(),
  };
}

export function parseNexusAttachmentRefs(
  content: string,
): readonly NexusAttachmentRef[] {
  return parseNexusAttachmentBlock(content)?.attachments ?? [];
}

export function stripNexusAttachmentBlock(content: string): string {
  return parseNexusAttachmentBlock(content)?.visibleContent ?? content;
}

export function NexusAttachmentCards({
  attachments,
}: {
  attachments: readonly NexusAttachmentRef[];
}) {
  if (!attachments.length) return null;
  return (
    <div className="lens-chat-attachments" aria-label="Attachments">
      {attachments.map((attachment) => (
        <NexusAttachmentCard
          attachment={attachment}
          attachments={attachments}
          key={`${attachment.path}:${attachment.thumbPath ?? ""}`}
        />
      ))}
    </div>
  );
}

function NexusAttachmentCard({
  attachment,
  attachments,
}: {
  attachment: NexusAttachmentRef;
  attachments: readonly NexusAttachmentRef[];
}) {
  const sourceAgent = useContext(ChatFileSourceAgentContext);
  const openGallery = useChatImageGalleryOpener();
  const [src, setSrc] = useState<string | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const isImage = isGalleryAttachment(attachment);
  useEffect(() => {
    let cancelled = false;
    setSrc(null);
    setUnavailable(false);
    if (!attachment.thumbPath) return;
    const bridge =
      typeof window !== "undefined" ? window.lensElectron : undefined;
    if (!bridge?.readToolImageThumbnail) return;
    bridge
      .readToolImageThumbnail(attachment.thumbPath)
      .then((dataUrl) => {
        if (cancelled) return;
        if (dataUrl.startsWith("data:image/")) setSrc(dataUrl);
        else if (isImage) setUnavailable(true);
      })
      .catch(() => {
        if (!cancelled && isImage) setUnavailable(true);
      });
    return () => {
      cancelled = true;
    };
  }, [attachment.thumbPath, isImage]);

  const chipLabel = formatAttachmentChip(attachment);

  return (
    <a
      aria-label={`Open attachment ${attachment.label}`}
      className="lens-chat-attachment-card"
      href={attachment.path}
      onClick={(event) => {
        event.preventDefault();
        // T-1619: an image opens the conversation's gallery; other files open in the editor.
        if (!isImage) {
          openChatFileInRail(attachment.path, { sourceAgent });
          return;
        }
        const images = attachments.filter(isGalleryAttachment);
        openGallery(
          event.currentTarget,
          (rowId) => images.map((image) => attachmentGalleryImage(rowId, image, sourceAgent)),
          images.indexOf(attachment),
        );
      }}
      title={attachment.label}
    >
      {src ? (
        <img
          alt={attachment.label}
          className="lens-chat-user-media-thumb"
          loading="lazy"
          onError={() => {
            setSrc(null);
            if (isImage) setUnavailable(true);
          }}
          src={src}
        />
      ) : unavailable ? (
        <span className="lens-chat-user-media-placeholder lens-chat-user-media-unavailable" role="status">
          Image no longer available
        </span>
      ) : (
        <span className="lens-chat-attachment-file-chip">{chipLabel}</span>
      )}
      <span className="lens-chat-attachment-label">{attachment.label}</span>
    </a>
  );
}

function formatAttachmentChip(attachment: NexusAttachmentRef): string {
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
