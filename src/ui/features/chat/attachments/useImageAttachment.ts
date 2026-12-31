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

export const ATTACHMENT_NOTICE_MS = 8_000;
export const SUPPORTED_IMAGE_ACCEPT =
  "image/png,image/jpeg,image/webp,image/gif,.png,.jpg,.jpeg,.webp,.gif";
export const SUPPORTED_IMAGE_TOOLTIP =
  "Attach an image (PNG, JPEG, WebP, or GIF)";
export const SUPPORTED_ATTACHMENT_TOOLTIP =
  "Attach a file or image (up to 100 MB)";
export const MAX_ATTACHMENT_BYTES = 100 * 1024 * 1024;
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

const IMAGE_FILE_EXTENSIONS = new Set([
  "png",
  "jpg",
  "jpeg",
  "webp",
  "gif",
  "svg",
  "bmp",
  "ico",
  "tif",
  "tiff",
  "heic",
  "heif",
  "avif",
]);

const MIME_BY_EXTENSION: Record<string, string> = {
  m4a: "audio/mp4",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  opus: "audio/opus",
  flac: "audio/flac",
  aac: "audio/aac",
  weba: "audio/webm",
  pdf: "application/pdf",
  txt: "text/plain",
  md: "text/markdown",
  json: "application/json",
  csv: "text/csv",
  xml: "application/xml",
  yaml: "text/yaml",
  yml: "text/yaml",
  zip: "application/zip",
  gz: "application/gzip",
  tar: "application/x-tar",
  mp4: "video/mp4",
  mov: "video/quicktime",
  webm: "video/webm",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

export function formatAttachmentSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes >= 1024 * 1024) {
    const mb = bytes / (1024 * 1024);
    return mb >= 10
      ? `${Math.round(mb)} MB`
      : `${mb.toFixed(1).replace(/\.0$/, "")} MB`;
  }
  if (bytes >= 1024) {
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  }
  return `${bytes} B`;
}

export function attachmentTooLargeMessage(name: string, bytes: number, limit = MAX_ATTACHMENT_BYTES): string {
  const label = name.trim();
  const prefix = label ? `"${label}" is too large` : "File is too large";
  return `${prefix} (${formatAttachmentSize(bytes)}). Uploads are limited to ${formatAttachmentSize(limit)}.`;
}

export function attachmentEmptyMessage(name: string): string {
  return `"${name || "File"}" is empty and cannot be attached.`;
}

/** Why a file cannot be added, in the words the person reads, else null. */
export function attachmentRefusal(file: File, limit: number): string | null {
  if (isImageAttachmentFile(file)) {
    const format = unsupportedImageFormatMessage(file);
    if (format) return format;
  }
  if (file.size === 0) return attachmentEmptyMessage(file.name);
  return file.size > limit ? attachmentTooLargeMessage(file.name, file.size, limit) : null;
}

export function isImageAttachmentFile(file: File): boolean {
  const mimeType = file.type?.toLowerCase().trim() ?? "";
  if (mimeType.startsWith("image/")) return true;
  if (mimeType) return false;
  const ext = fileExtension(file.name || "");
  return Boolean(ext && IMAGE_FILE_EXTENSIONS.has(ext));
}

export function inferAttachmentMimeType(file: File): string {
  const mimeType = file.type?.trim().toLowerCase();
  if (mimeType) return mimeType;
  const ext = fileExtension(file.name || "");
  return (ext && MIME_BY_EXTENSION[ext]) || "application/octet-stream";
}

export function attachmentTypeBadge(attachment: {
  label?: string | null;
  mime_type?: string | null;
  path?: string | null;
}): string {
  const ext = fileExtension(attachment.label || attachment.path || "");
  if (ext && ext.length <= 6) return ext.toUpperCase();
  const mime = attachment.mime_type?.toLowerCase().trim() ?? "";
  if (!mime) return "FILE";
  const sub = mime.split("/")[1]?.split(";")[0]?.trim() ?? "";
  if (sub === "pdf") return "PDF";
  if (sub === "mp4" && mime.startsWith("audio/")) return "M4A";
  if (sub === "mpeg" && mime.startsWith("audio/")) return "MP3";
  if (sub === "plain") return "TXT";
  if (sub && sub !== "octet-stream" && sub.length <= 6) return sub.toUpperCase();
  if (mime.startsWith("audio/")) return "AUDIO";
  if (mime.startsWith("video/")) return "VIDEO";
  return "FILE";
}

export function isAudioAttachment(attachment: {
  label?: string | null;
  mime_type?: string | null;
  path?: string | null;
}): boolean {
  const mime = attachment.mime_type?.toLowerCase().trim() ?? "";
  if (mime.startsWith("audio/")) return true;
  const ext = fileExtension(attachment.label || attachment.path || "");
  return ["m4a", "mp3", "wav", "ogg", "opus", "flac", "aac", "weba"].includes(ext);
}

function fileExtension(name: string): string {
  const base = fileNameFromPath(name);
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) return "";
  return base.slice(dot + 1).toLowerCase();
}

export function useImageAttachment({
  canAttachImages,
  canAttachFiles = false,
  unsupportedActionReason,
  unavailableReason,
  onAttached,
  draftStore,
}: {
  canAttachImages: boolean;
  canAttachFiles?: boolean;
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
  // Retained drafts own their own deadline, even while unmounted. Each
  // rejected file starts a fresh interval, including repeat failures.
  const [localError, setLocalError] = useState<{ message: string } | null>(null);
  const attachmentError = draftStore ? draftStore.getSnapshot().attachmentError : localError?.message ?? null;
  useEffect(() => {
    if (!localError) return;
    const timer = window.setTimeout(() => setLocalError(null), ATTACHMENT_NOTICE_MS);
    return () => window.clearTimeout(timer);
  }, [localError]);
  const setAttachmentError = useCallback(
    (message: string | null) => {
      if (draftStore) draftStore.setAttachmentError(message);
      else setLocalError(message ? { message } : null);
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
      const isImage = isImageAttachmentFile(file);
      if (isImage || !canAttachFiles) {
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
          const originalPath = runtime.windows.getPathForFile(file);
          if (!originalPath && compressed.bytes > MAX_ATTACHMENT_BYTES) {
            const msg = attachmentTooLargeMessage(file.name, compressed.bytes);
            setAttachmentError(msg);
            surfaceUserActionError(new Error(msg), {
              action: "attachment.too-large",
              area: "composer",
              message: msg,
            });
            return;
          }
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
          const message =
            error instanceof Error && error.message.trim()
              ? error.message.trim()
              : "Could not attach image.";
          setAttachmentError(message);
          surfaceUserActionError(error, {
            action: "attachment.pick",
            area: "composer",
            message: "Could not attach image.",
          });
        }
        return;
      }

      if (!runtime) {
        setAttachmentError("Attachments need the Lens runtime.");
        return;
      }
      if (file.size === 0) {
        const msg = attachmentEmptyMessage(file.name);
        setAttachmentError(msg);
        surfaceUserActionError(new Error(msg), {
          action: "attachment.empty",
          area: "composer",
          message: msg,
        });
        return;
      }
      const originalPath = runtime.windows.getPathForFile(file);
      if (!originalPath && file.size > MAX_ATTACHMENT_BYTES) {
        const msg = attachmentTooLargeMessage(file.name, file.size);
        setAttachmentError(msg);
        surfaceUserActionError(new Error(msg), {
          action: "attachment.too-large",
          area: "composer",
          message: msg,
        });
        return;
      }
      const mimeType = inferAttachmentMimeType(file);
      try {
        const storage = await resolveFileAttachmentStorage(
          runtime.windows,
          file,
          mimeType,
          originalPath,
        );
        const attachment: ComposerImageAttachment = {
          bytes: file.size,
          id: `attachment-${crypto.randomUUID()}`,
          label: file.name || fileNameFromPath(storage.path),
          media_kind: "file",
          mime_type: mimeType,
          originalBytes: file.size,
          ...storage,
          previewUrl: null,
        };
        setAttachmentError(null);
        if (draftStore) draftStore.addAttachment(attachment);
        else setAttachments((current) => [...current, attachment]);
        onAttached?.();
      } catch (error) {
        const message =
          error instanceof Error && error.message.trim()
            ? error.message.trim()
            : "Could not attach file.";
        setAttachmentError(message);
        surfaceUserActionError(error, {
          action: "attachment.pick",
          area: "composer",
          message,
        });
      }
    },
    [
      canAttachFiles,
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
      const file = canAttachFiles
        ? firstDataTransferFile(event.clipboardData)
        : firstClipboardImageFile(event.clipboardData);
      if (!file) return;
      // Chromium can expose an image alongside copied text. Leave that paste
      // to the textarea so it inserts the text without saving a second format.
      if (file.type.startsWith("image/") && event.clipboardData.getData?.("text/plain")) return;
      event.preventDefault();
      void attachImageFile(file);
    },
    [attachImageFile, canAttachFiles],
  );

  const handleDrop = useCallback(
    (event: DragEvent<HTMLElement>) => {
      const files = canAttachFiles
        ? allDataTransferFiles(event.dataTransfer)
        : (() => {
            const img = firstDataTransferImageFile(event.dataTransfer);
            return img ? [img] : [];
          })();
      if (files.length === 0) return;
      event.preventDefault();
      void (async () => {
        for (const file of files) {
          await attachImageFile(file);
        }
      })();
    },
    [attachImageFile, canAttachFiles],
  );

  const handleDragOver = useCallback(
    (event: DragEvent<HTMLElement>) => {
      if (!canAttachImages && !canAttachFiles) return;
      const hasFile = canAttachFiles
        ? hasAnyDataTransferFile(event.dataTransfer)
        : Boolean(firstDataTransferImageFile(event.dataTransfer));
      if (!hasFile) return;
      event.preventDefault();
    },
    [canAttachFiles, canAttachImages],
  );

  const removeAttachment = useCallback((id: string) => {
    if (draftStore) return draftStore.removeAttachment(id);
    setLocalError(null);
    setAttachments((current) => {
      const removed = current.find((item) => item.id === id);
      if (removed) revokeAttachmentPreview(removed);
      return current.filter((item) => item.id !== id);
    });
  }, [draftStore]);

  /** Send owns these from the tap until it settles: out of the box at once,
   *  given back on failure, released on success. */
  const takeAttachments = useCallback((ids: readonly string[]): ComposerImageAttachment[] => {
    if (!ids.length) return [];
    if (draftStore) return draftStore.takeAttachments(ids);
    const taken = attachmentsRef.current.filter((item) => ids.includes(item.id));
    if (taken.length) {
      attachmentsRef.current = attachmentsRef.current.filter((item) => !taken.includes(item));
      setAttachments((current) => current.filter((item) => !taken.includes(item)));
    }
    return taken;
  }, [draftStore]);

  const restoreAttachments = useCallback((items: readonly ComposerImageAttachment[]) => {
    if (!items.length) return;
    if (draftStore) return draftStore.restoreAttachments(items);
    attachmentsRef.current = [...items, ...attachmentsRef.current];
    setAttachments((current) => [...items, ...current]);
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
    clearAttachmentError: () => setAttachmentError(null),
    attachments,
    clearAttachments,
    discardUnsupportedAttachments,
    handleDragOver,
    handleDrop,
    handlePaste,
    outgoingAttachments,
    removeAttachment,
    restoreAttachments,
    takeAttachments,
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
  const mediaKind = attachment.media_kind ?? "image";
  return {
    label: attachment.label,
    media_kind: mediaKind,
    mime_type: attachment.mime_type,
    ...(mediaKind === "file" && typeof attachment.bytes === "number"
      ? { bytes: attachment.bytes }
      : {}),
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

function firstDataTransferFile(
  data: DataTransfer | null | undefined,
): File | null {
  return allDataTransferFiles(data)[0] ?? null;
}

export function allDataTransferFiles(
  data: DataTransfer | null | undefined,
): File[] {
  if (!data) return [];
  if (data.files && data.files.length > 0) {
    return Array.from(data.files);
  }
  if (data.items && data.items.length > 0) {
    const out: File[] = [];
    for (const item of Array.from(data.items)) {
      if (item.kind !== "file") continue;
      const file = item.getAsFile();
      if (file) out.push(file);
    }
    return out;
  }
  return [];
}

export function hasAnyDataTransferFile(
  data: DataTransfer | null | undefined,
): boolean {
  if (!data) return false;
  if (data.files && data.files.length > 0) return true;
  if (data.items && Array.from(data.items).some((item) => item.kind === "file")) {
    return true;
  }
  if (data.types && Array.from(data.types).includes("Files")) return true;
  return false;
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

async function resolveFileAttachmentStorage(
  windows: LensWindowsRuntime,
  file: File,
  mimeType: string,
  originalPath: string | null,
): Promise<ResolvedImageAttachmentStorage> {
  if (originalPath) {
    return {
      original_path: originalPath,
      path: originalPath,
    };
  }
  if (!windows.writeFileAttachment) {
    throw new Error("Could not upload file attachment.");
  }
  const copiedPath = await windows.writeFileAttachment({
    file,
    mimeType,
    name: file.name || "upload",
  });
  if (copiedPath) {
    return {
      copied_path: copiedPath,
      path: copiedPath,
    };
  }
  throw new Error("Could not resolve local file path.");
}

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
