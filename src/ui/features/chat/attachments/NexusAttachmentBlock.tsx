import { withoutLookedAt } from "@/lib/lookedAt";
import { useContext, useEffect, useState } from "react";
import { isImagePath } from "@/ui/features/references/chips/referenceLoaders";
import { ChatFileSourceAgentContext, openChatFileInRail } from "@/ui/workbench/routing/openChatFile";
import { AttachmentCard, attachmentCardChip, CARD_PICTURE_GONE } from "./AttachmentCard";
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

/** What is drawn of a message: without its attachments, which are drawn beside it, and without what only the agent is told. */
export function stripNexusAttachmentBlock(content: string): string {
  return withoutLookedAt(parseNexusAttachmentBlock(content)?.visibleContent ?? content);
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
  const inGallery = isGalleryAttachment(attachment);
  const isImage = isImagePath(attachment.path);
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

  return (
    <AttachmentCard
      label={attachment.label}
      picture={src}
      chip={attachmentCardChip(attachment)}
      note={unavailable ? CARD_PICTURE_GONE : null}
      href={attachment.path}
      onOpen={(event) => {
        // a picture or video opens the conversation's gallery; other files open in the editor.
        if (!inGallery) {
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
      onPictureError={() => {
        setSrc(null);
        if (isImage) setUnavailable(true);
      }}
    />
  );
}
