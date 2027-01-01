import { createContext, useCallback, useContext } from "react";
import type { ChatStreamRow } from "@/lib/types";
import type { ChatGalleryImage } from "@/stores/workbench/overlays/overlayRef";
import { openOverlay } from "@/stores/workbench/overlays/overlayStore";
import { isMediaPath } from "@/ui/features/explorer/list/FileKindIcon";
import { chatRowSourceAgent } from "@/ui/workbench/routing/openChatFile";
import { CHAT_ROW_ATTRIBUTE } from "../quotes/messageSelection";
import { imageMediaRefsFromMetadata, type ChatImageMediaRef } from "./chatImageMedia";
import { parseNexusAttachmentRefs, type NexusAttachmentRef } from "./NexusAttachmentBlock";
import { registerChatImageGalleryOverlay } from "./ChatImageGallery";

export type { ChatGalleryImage };

/**
 * The transcript sets this to read the whole conversation's images on demand,
 * so a thumbnail can step through every image, not only the mounted rows
 * (the transcript virtualizes long chats).
 */
export const ChatImageGalleryContext = createContext<
  (() => readonly ChatGalleryImage[]) | null
>(null);

export function attachmentGalleryImage(
  rowId: string,
  attachment: NexusAttachmentRef,
  sourceAgent: string | null,
): ChatGalleryImage {
  return {
    key: `${rowId}\u0000a:${attachment.path}`,
    label: attachment.label,
    source: "attachment",
    localPath: attachment.path,
    ...(attachment.thumbPath ? { thumbPath: attachment.thumbPath } : {}),
    sourceAgent,
  };
}

export function mediaGalleryImage(
  rowId: string,
  ref: ChatImageMediaRef,
  index: number,
): ChatGalleryImage {
  return {
    key: `${rowId}\u0000m:${ref.id ?? ref.componentId ?? ref.src ?? ref.localPath ?? index}`,
    label: ref.label,
    source: "media",
    ...(ref.src ? { src: ref.src } : {}),
    ...(ref.localPath ? { localPath: ref.localPath } : {}),
    mimeType: ref.mimeType ?? null,
  };
}

/** Nexus attachment cards open the gallery for pictures and videos. */
export function isGalleryAttachment(attachment: NexusAttachmentRef): boolean {
  return isMediaPath(attachment.path);
}

/** One message's images, in the order its row draws them: attachment cards, then the user media grid. */
export function chatGalleryImagesForMessage(
  rowId: string,
  role: string,
  content: string,
  metadata: Record<string, unknown> | undefined,
): ChatGalleryImage[] {
  const sourceAgent = chatRowSourceAgent(role, metadata);
  const images = parseNexusAttachmentRefs(content)
    .filter(isGalleryAttachment)
    .map((attachment) => attachmentGalleryImage(rowId, attachment, sourceAgent));
  if (role === "user") {
    imageMediaRefsFromMetadata(metadata).forEach((ref, index) => {
      images.push(mediaGalleryImage(rowId, ref, index));
    });
  }
  return images;
}

/** Every image in a conversation, in message order. */
export function chatGalleryImagesFromRows(
  rows: readonly ChatStreamRow[],
): ChatGalleryImage[] {
  const images: ChatGalleryImage[] = [];
  for (const row of rows) {
    if (row.kind !== "message") continue;
    images.push(...chatGalleryImagesForMessage(row.id, row.role, row.content, row.metadata));
  }
  return images;
}

export function openChatImageGallery(
  images: readonly ChatGalleryImage[],
  index: number,
  returnFocusTo?: HTMLElement | null,
): void {
  if (images.length === 0) return;
  registerChatImageGalleryOverlay();
  openOverlay(
    { kind: "chat-image-gallery", images, index: Math.min(Math.max(index, 0), images.length - 1) },
    { replace: true, ...(returnFocusTo ? { returnFocusTo } : {}) },
  );
}

/** A picture or video by its path alone, wherever its link stands. False for any other file. */
export function openMediaInGallery(path: string, sourceAgent: string | null = null): boolean {
  if (!isMediaPath(path)) return false;
  openChatImageGallery(
    [{ key: path, label: path.split(/[\\/]/).pop() || path, source: "attachment", localPath: path, sourceAgent }],
    0,
    document.activeElement instanceof HTMLElement ? document.activeElement : null,
  );
  return true;
}

/**
 * Opens the gallery on a clicked thumbnail. `local` builds the clicked
 * message's images for its row id; the conversation list is used when the
 * transcript provides it and holds the clicked image.
 */
export function useChatImageGalleryOpener() {
  const conversationImages = useContext(ChatImageGalleryContext);
  return useCallback(
    (
      trigger: HTMLElement,
      local: (rowId: string) => readonly ChatGalleryImage[],
      localIndex: number,
    ) => {
      const rowId = trigger.closest(`[${CHAT_ROW_ATTRIBUTE}]`)?.getAttribute(CHAT_ROW_ATTRIBUTE) ?? "";
      const own = local(rowId);
      const clicked = own[localIndex];
      if (!clicked) return;
      const all = conversationImages?.() ?? [];
      const index = all.findIndex((image) => image.key === clicked.key);
      if (index >= 0) openChatImageGallery(all, index, trigger);
      else openChatImageGallery(own, localIndex, trigger);
    },
    [conversationImages],
  );
}
