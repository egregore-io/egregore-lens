import type { ComposerDraft } from "../composer/ComposerDraft";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ClipboardEvent, DragEvent } from "react";
import type { ChatMediaAttachment } from "@/runtime/types/chat";
import type { LensWindowsRuntime } from "@/runtime/LensRuntimeContract";
import { useLensRuntimeOptional } from "@/runtime";
import { surfaceUserActionError } from "@/stores/userActions";
import { compressImageForAttachment } from "@/ui/features/chat/attachments/imageCompression";

export type ComposerImageAttachment = ChatMediaAttachment & {
  bytes?: number;
  compressed?: boolean;
  id: string;
  originalBytes?: number;
  previewUrl?: string | null;
};

export const SUPPORTED_IMAGE_ACCEPT =
  "image/png,image/jpeg,image/webp,image/gif,.png,.jpg,.jpeg,.webp,.gif";
export const SUPPORTED_IMAGE_TOOLTIP =
  "Attach an image (PNG, JPEG, WebP, or GIF)";
export const MODEL_CANNOT_READ_IMAGES = "This model can't read images";
export const SVG_UNSUPPORTED_MESSAGE =
  "SVG images can't be read by AI models. Attach a PNG or JPEG screenshot instead.";
export const UNSUPPORTED_IMAGE_FORMAT_MESSAGE =
  "This image format can't be read by AI models. Attach a PNG or JPEG screenshot instead.";
const THUMBNAIL_IMAGE_MAX_LONG_SIDE = 360;
const THUMBNAIL_IMAGE_JPEG_QUALITY = 0.72;

const SUPPORTED_IMAGE_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);

export function useImageAttachment({
  canAttachImages,
  unsupportedActionReason,
  unavailableReason,
  onAttached,
  draftStore,
}: {
  canAttachImages: boolean;
  unsupportedActionReason?: string | null;
  unavailableReason?: string | null;
  onAttached?: () => void;
  draftStore?: ComposerDraft;
}) {
  // Optional: contract-rendered chats without a runtime cannot attach —
  // the affordance hides instead of the renderer crashing.
  const runtime = useLensRuntimeOptional();
  const [localAttachments, setAttachments] = useState<ComposerImageAttachment[]>([]);
  const attachments = draftStore?.getSnapshot().attachments ?? localAttachments;
  // T-969: an attachment error belongs to the draft (session) it was raised
  // for. A host that switches sessions without remounting never shows A's
  // error in B's composer, not even for one render. It is held on the draft
  // itself, so it stays with A while A's draft is retained (T-910 story 3:
  // a retargeted host releases the seats it no longer shows).
  const [localError, setLocalError] = useState<string | null>(null);
  const attachmentError = draftStore ? draftStore.getSnapshot().attachmentError : localError;
  const setAttachmentError = useCallback(
    (message: string | null) => {
      if (draftStore) draftStore.setAttachmentError(message);
      else setLocalError(message);
    },
    [draftStore],
  );
  const attachmentsRef = useRef<ComposerImageAttachment[]>([]);

  useEffect(() => {
    attachmentsRef.current = localAttachments;
  }, [localAttachments]);

  useEffect(() => {
    return () => {
      attachmentsRef.current.forEach(revokeAttachmentPreview);
      attachmentsRef.current = [];
    };
  }, []);

  const attachImageFile = useCallback(
    async (file: File | null) => {
      if (!file) return;
      if (!canAttachImages) {
        const reason = unavailableReason ?? MODEL_CANNOT_READ_IMAGES;
        setAttachmentError(reason);
        surfaceUnsupportedImageAttachment(
          unsupportedActionReason ?? "This model doesn't support images",
        );
        return;
      }
      const formatError = unsupportedImageFormatMessage(file);
      if (formatError) {
        setAttachmentError(formatError);
        surfaceUnsupportedImageFormat(formatError);
        return;
      }
      if (!runtime) {
        setAttachmentError("Attachments need the Lens runtime.");
        return;
      }
      try {
        const compressed = await compressImageForAttachment(file);
        const storage = await resolveImageAttachmentStorage(
          runtime.windows,
          file,
          compressed,
        );
        const attachment: ComposerImageAttachment = {
          bytes: compressed.bytes,
          compressed: compressed.compressed,
          id: `attachment-${crypto.randomUUID()}`,
          label: file.name || compressed.name,
          media_kind: "image",
          mime_type: compressed.mimeType,
          originalBytes: compressed.originalBytes,
          ...storage,
          previewUrl: previewUrlFromBlob(compressed.blob),
        };
        setAttachmentError(null);
        if (draftStore) draftStore.addAttachment(attachment);
        else setAttachments((current) => [...current, attachment]);
        onAttached?.();
      } catch (error) {
        surfaceUserActionError(error, {
          action: "attachment.pick",
          area: "composer",
          message: "Could not attach image.",
        });
      }
    },
    [
      canAttachImages,
      draftStore,
      onAttached,
      runtime,
      setAttachmentError,
      unavailableReason,
      unsupportedActionReason,
    ],
  );

  const handlePaste = useCallback(
    (event: ClipboardEvent<HTMLElement>) => {
      const file = firstClipboardImageFile(event.clipboardData);
      if (!file) return;
      event.preventDefault();
      void attachImageFile(file);
    },
    [attachImageFile],
  );

  const handleDrop = useCallback(
    (event: DragEvent<HTMLElement>) => {
      const file = firstDataTransferImageFile(event.dataTransfer);
      if (!file) return;
      event.preventDefault();
      void attachImageFile(file);
    },
    [attachImageFile],
  );

  const handleDragOver = useCallback(
    (event: DragEvent<HTMLElement>) => {
      if (!canAttachImages) return;
      if (!firstDataTransferImageFile(event.dataTransfer)) return;
      event.preventDefault();
    },
    [canAttachImages],
  );

  const removeAttachment = useCallback((id: string) => {
    if (draftStore) return draftStore.removeAttachment(id);
    setAttachments((current) => {
      const removed = current.find((item) => item.id === id);
      if (removed) revokeAttachmentPreview(removed);
      return current.filter((item) => item.id !== id);
    });
  }, [draftStore]);

  const clearAttachments = useCallback(() => {
    if (draftStore) {
      for (const item of draftStore.getSnapshot().attachments) draftStore.removeAttachment(item.id);
      return;
    }
    setAttachments((current) => {
      current.forEach(revokeAttachmentPreview);
      return [];
    });
  }, [draftStore]);

  const discardUnsupportedAttachments = useCallback(() => {
    clearAttachments();
    const reason = unavailableReason ?? MODEL_CANNOT_READ_IMAGES;
    setAttachmentError(reason);
    surfaceUnsupportedImageAttachment(
      unsupportedActionReason ?? "This model doesn't support images",
    );
  }, [clearAttachments, setAttachmentError, unavailableReason, unsupportedActionReason]);

  const outgoingAttachments = useMemo(
    () => attachments.map(stripComposerAttachment),
    [attachments],
  );

  return {
    attachImageFile,
    attachmentError,
    attachments,
    clearAttachments,
    discardUnsupportedAttachments,
    handleDragOver,
    handleDrop,
    handlePaste,
    outgoingAttachments,
    removeAttachment,
  };
}

export function useImageAttachmentCapability(
  providerRef: string | null | undefined,
): boolean | null {
  const runtime = useLensRuntimeOptional();
  const [accepts, setAccepts] = useState<boolean | null>(null);
  useEffect(() => {
    if (!providerRef || !runtime) {
      setAccepts(null);
      return;
    }
    let cancelled = false;
    runtime.providers
      .list()
      .then((catalog) => {
        if (cancelled) return;
        const model = catalog.groups
          .flatMap((group) => group.models)
          .find((m) => m.id === providerRef);
        setAccepts(model ? Boolean(model.attachment) : null);
      })
      .catch(() => {
        if (!cancelled) setAccepts(null);
      });
    return () => {
      cancelled = true;
    };
  }, [providerRef, runtime]);
  return accepts;
}

export function stripComposerAttachment(
  attachment: ComposerImageAttachment,
): ChatMediaAttachment {
  return {
    label: attachment.label,
    media_kind: "image",
    mime_type: attachment.mime_type,
    ...(attachment.copied_path ? { copied_path: attachment.copied_path } : {}),
    ...(attachment.original_path
      ? { original_path: attachment.original_path }
      : {}),
    path: attachment.path,
    ...(attachment.thumb_path ? { thumb_path: attachment.thumb_path } : {}),
  };
}

export function fileNameFromPath(path: string): string {
  const normalized = path.replace(/\\/g, "/");
  return normalized.split("/").filter(Boolean).pop() ?? path;
}

export function imageMimeTypeFromPath(path: string): string | null {
  const ext = fileNameFromPath(path).split(".").pop()?.toLowerCase();
  if (!ext) return null;
  if (ext === "jpg" || ext === "jpeg") return "image/jpeg";
  if (ext === "png") return "image/png";
  if (ext === "webp") return "image/webp";
  if (ext === "gif") return "image/gif";
  return null;
}

function firstClipboardImageFile(
  data: DataTransfer | null | undefined,
): File | null {
  return firstImageFile(data?.files) ?? firstImageItemFile(data?.items);
}

function firstDataTransferImageFile(
  data: DataTransfer | null | undefined,
): File | null {
  return firstImageFile(data?.files) ?? firstImageItemFile(data?.items);
}

function firstImageFile(
  files: FileList | File[] | null | undefined,
): File | null {
  if (!files) return null;
  return (
    Array.from(files).find((file) => file.type.startsWith("image/")) ?? null
  );
}

function firstImageItemFile(
  items: DataTransferItemList | DataTransferItem[] | null | undefined,
): File | null {
  if (!items) return null;
  for (const item of Array.from(items)) {
    if (item.kind !== "file" || !item.type.startsWith("image/")) continue;
    const file = item.getAsFile();
    if (file) return file;
  }
  return null;
}

export function unsupportedImageFormatMessage(file: File): string | null {
  const name = file.name || "";
  const mimeType = file.type?.toLowerCase() ?? "";
  const ext = fileNameFromPath(name).split(".").pop()?.toLowerCase() ?? "";
  if (mimeType === "image/svg+xml" || ext === "svg") {
    return SVG_UNSUPPORTED_MESSAGE;
  }
  if (mimeType && !SUPPORTED_IMAGE_MIME_TYPES.has(mimeType)) {
    return UNSUPPORTED_IMAGE_FORMAT_MESSAGE;
  }
  if (!mimeType && ext && imageMimeTypeFromPath(name) === null) {
    return UNSUPPORTED_IMAGE_FORMAT_MESSAGE;
  }
  return null;
}

export function revokeAttachmentPreview(
  attachment: ComposerImageAttachment,
): void {
  const url = attachment.previewUrl;
  if (!url?.startsWith("blob:")) return;
  try {
    URL.revokeObjectURL(url);
  } catch {
    // Preview cleanup should never block send/remove.
  }
}

type ResolvedImageAttachmentStorage = {
  path: string;
  original_path?: string;
  copied_path?: string;
  thumb_path?: string;
};

async function resolveImageAttachmentStorage(
  windows: LensWindowsRuntime,
  originalFile: File,
  compressed: Awaited<ReturnType<typeof compressImageForAttachment>>,
): Promise<ResolvedImageAttachmentStorage> {
  const originalPath = windows.getPathForFile(originalFile);
  if (originalPath) {
    const thumbPath = await writeAttachmentThumbnail(windows, originalFile);
    if (!thumbPath) {
      throw new Error("Could not store attachment thumbnail.");
    }
    return {
      original_path: originalPath,
      path: originalPath,
      thumb_path: thumbPath,
    };
  }
  const copiedPath = await writeStoredImageAttachment(windows, compressed);
  const thumbPath = await writeAttachmentThumbnail(windows, originalFile);
  if (copiedPath && thumbPath) {
    return {
      copied_path: copiedPath,
      path: copiedPath,
      thumb_path: thumbPath,
    };
  }
  throw new Error("Could not resolve local file path.");
}

async function writeAttachmentThumbnail(
  windows: LensWindowsRuntime,
  originalFile: File,
): Promise<string | null> {
  const thumbnail = await compressImageForAttachment(originalFile, {
    jpegQuality: THUMBNAIL_IMAGE_JPEG_QUALITY,
    maxLongSide: THUMBNAIL_IMAGE_MAX_LONG_SIDE,
    smallPngMaxBytes: -1,
  });
  return writeStoredImageAttachment(windows, thumbnail);
}

async function writeStoredImageAttachment(
  windows: LensWindowsRuntime,
  image: Awaited<ReturnType<typeof compressImageForAttachment>>,
): Promise<string | null> {
  if (!windows.writeImageAttachment) return null;
  return (
    (await windows.writeImageAttachment({
      bytes: await image.blob.arrayBuffer(),
      mimeType: image.mimeType,
      name: image.name,
    })) ?? null
  );
}

function previewUrlFromBlob(blob: Blob): string | null {
  if (typeof URL === "undefined" || !URL.createObjectURL) return null;
  try {
    return URL.createObjectURL(blob);
  } catch {
    return null;
  }
}

function surfaceUnsupportedImageAttachment(message: string): void {
  surfaceUserActionError(new Error(message), {
    action: "attachment.unsupported",
    area: "composer",
    message,
  });
}

function surfaceUnsupportedImageFormat(message: string): void {
  surfaceUserActionError(new Error(message), {
    action: "attachment.unsupported-format",
    area: "composer",
    message,
  });
}
