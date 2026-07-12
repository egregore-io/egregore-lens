import { useEffect, useState } from "react";
import { requestExplorerFileOpen } from "@/stores/workbench/explorer";
import { requestPaneActivation } from "@/ui/workbench/routing";
import { FILES_SURFACE_ID } from "@/ui/features/files/filesSurface";

export type NexusAttachmentRef = {
  label: string;
  path: string;
  thumbPath: string;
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
    const thumbnailMatch = /^  thumbnail: (.+)$/.exec(
      trailingLines[index + 1] ?? "",
    );
    if (!itemMatch || !thumbnailMatch) return null;
    attachments.push({
      label: itemMatch[1].trim(),
      path: itemMatch[2].trim(),
      thumbPath: thumbnailMatch[1].trim(),
    });
    index += 2;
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
          key={`${attachment.path}:${attachment.thumbPath}`}
        />
      ))}
    </div>
  );
}

function NexusAttachmentCard({
  attachment,
}: {
  attachment: NexusAttachmentRef;
}) {
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    setSrc(null);
    const bridge =
      typeof window !== "undefined" ? window.lensElectron : undefined;
    if (!bridge?.readToolImageThumbnail) return;
    bridge
      .readToolImageThumbnail(attachment.thumbPath)
      .then((dataUrl) => {
        if (!cancelled && dataUrl.startsWith("data:image/")) setSrc(dataUrl);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [attachment.thumbPath]);

  return (
    <a
      aria-label={`Open attachment ${attachment.label}`}
      className="lens-chat-attachment-card"
      href={attachment.path}
      onClick={(event) => {
        event.preventDefault();
        requestPaneActivation(FILES_SURFACE_ID);
        requestExplorerFileOpen(attachment.path);
      }}
      title={attachment.label}
    >
      {src ? (
        <img
          alt={attachment.label}
          className="lens-chat-user-media-thumb"
          loading="lazy"
          src={src}
        />
      ) : (
        <span className="lens-chat-attachment-file-chip">Attachment</span>
      )}
      <span className="lens-chat-attachment-label">{attachment.label}</span>
    </a>
  );
}
