import { useState } from "react";
import type { AttachmentRef, AttachmentState, AttachmentStore } from "@/ports/attachments/AttachmentStore";
import { openChatFileInRail } from "@/ui/workbench/routing/openChatFile";
import { AttachmentCard, attachmentCardChip } from "./AttachmentCard";
import { uploadPercent } from "./AttachmentTray";
import { openChatImageGallery } from "./chatGalleryImages";
import { formatAttachmentSize } from "./useImageAttachment";
import { isPicture, useAttachmentPictures } from "./useAttachments";

export const FILE_MISSING = "File missing";

/** Why there is nothing to open yet or any more, else null. */
function noteFor(state: AttachmentState | null): string | null {
  switch (state?.status) {
    case "waiting": return "Still uploading";
    case "uploading": return `Still uploading · ${uploadPercent(state.progress)}%`;
    case "failed": return "Not uploaded";
    case "missing": return FILE_MISSING;
    default: return null;
  }
}

/** The files and pictures of something that was sent, by their links alone. */
export function AttachmentLinks({ store, items }: { store: AttachmentStore | null; items: readonly AttachmentRef[] }) {
  const { stateOf, pictureOf } = useAttachmentPictures(store, items);
  const [gone, setGone] = useState<ReadonlySet<string>>(new Set());
  if (!items.length) return null;
  const shown = items.filter((item) => isPicture(item) && pictureOf(item.id) && !gone.has(item.id));
  return (
    <div className="lens-chat-attachments" role="group" aria-label="Attachments">
      {items.map((item) => {
        const state = stateOf(item.id);
        const lost = gone.has(item.id);
        const note = lost ? FILE_MISSING : noteFor(state);
        const inGallery = shown.indexOf(item);
        const lose = () => setGone((now) => new Set(now).add(item.id));
        const open = !store || lost || (inGallery < 0 && state?.status !== "ready") ? undefined
          : inGallery >= 0 ? (event: { currentTarget: HTMLElement }) => openChatImageGallery(
              shown.map(({ id, name }) => ({
                key: id, label: name, source: "attachment" as const, load: () => store.picture(id, "full"),
              })), inGallery, event.currentTarget)
            : () => void store.locate(item.id).then((path) => (path ? openChatFileInRail(path) : lose()), lose);
        return (
          <span key={item.id} className="lens-attachment-link">
            <AttachmentCard
              label={item.name}
              picture={lost ? null : pictureOf(item.id)}
              chip={attachmentCardChip({ label: item.name, mimeType: item.type, sizeLabel: formatAttachmentSize(item.size) })}
              note={note}
              onOpen={open}
              onPictureError={lose}
            />
            {note && pictureOf(item.id) && !lost ? <span className="lens-attachment-link-note" role="status">{note}</span> : null}
            {state?.status === "failed" && state.retry && store ? (
              <button type="button" className="lens-attachment-link-retry" aria-label={`Try again: ${item.name}`}
                onClick={() => store.retry(item.id)}>Try again</button>
            ) : null}
          </span>
        );
      })}
    </div>
  );
}
