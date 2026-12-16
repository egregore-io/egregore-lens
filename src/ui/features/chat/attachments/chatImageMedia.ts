import {
  isRenderableImageUrl,
  type ChatImageThumbnailRef,
} from "./ChatImageThumbnail";

// Image media a user message carries in its metadata (media_refs / attachments),
// shared by the user bubble and the chat image gallery so both read one list.
export type ChatImageMediaRef = ChatImageThumbnailRef & {
  id?: string;
  componentId?: string;
};

export function imageMediaRefsFromMetadata(
  metadata: Record<string, unknown> | undefined,
): ChatImageMediaRef[] {
  if (!metadata) return [];
  const rawRefs = arrayValue(metadata.media_refs) ?? arrayValue(metadata.attachments);
  if (!rawRefs) return [];
  const refs: ChatImageMediaRef[] = [];
  const seen = new Set<string>();
  rawRefs.forEach((raw) => {
    const ref = recordValue(raw);
    if (!ref || !isImageMediaRef(ref)) return;
    const source = imageSourceFromMediaRef(ref);
    if (!source) return;
    const id = stringValue(ref.id);
    const componentId = stringValue(ref.component_id);
    const identity = id ?? componentId ?? source.src ?? source.localPath ?? JSON.stringify(source);
    if (seen.has(identity)) return;
    seen.add(identity);
    refs.push({
      componentId: componentId ?? undefined,
      id: id ?? undefined,
      label: imageLabelFromMediaRef(ref),
      mimeType: stringValue(ref.mime_type),
      ...source,
    });
  });
  return refs;
}

function isImageMediaRef(ref: Record<string, unknown>): boolean {
  const mediaKind = stringValue(ref.media_kind)?.toLowerCase();
  const mimeType = stringValue(ref.mime_type)?.toLowerCase();
  if (mediaKind) return mediaKind === "image" || mediaKind === "image_content";
  return Boolean(mimeType?.startsWith("image/"));
}

function imageSourceFromMediaRef(
  ref: Record<string, unknown>,
): Pick<ChatImageMediaRef, "localPath" | "src"> | null {
  const mimeType = stringValue(ref.mime_type) ?? "image/png";
  const dataUrl = stringValue(ref.data_url) ?? stringValue(ref.dataUrl);
  if (dataUrl && isRenderableImageUrl(dataUrl)) return { src: dataUrl };
  const data = stringValue(ref.data);
  if (data) {
    if (isRenderableImageUrl(data)) return { src: data };
    if (mimeType.startsWith("image/")) {
      return { src: `data:${mimeType};base64,${data}` };
    }
  }
  const url = stringValue(ref.url);
  if (url && isRenderableImageUrl(url)) return { src: url };
  const localPath =
    stringValue(ref.path) ??
    stringValue(ref.stored_path) ??
    filePathFromUrl(url);
  if (localPath) return { localPath };
  return null;
}

function filePathFromUrl(url: string | null): string | null {
  if (!url?.startsWith("file://")) return null;
  try {
    return decodeURIComponent(new URL(url).pathname);
  } catch {
    return url.replace(/^file:\/\//, "");
  }
}

function imageLabelFromMediaRef(ref: Record<string, unknown>): string {
  return (
    stringValue(ref.label) ??
    basename(stringValue(ref.source_path)) ??
    basename(stringValue(ref.path)) ??
    basename(stringValue(ref.stored_path)) ??
    "Attached image"
  );
}

function basename(value: string | null): string | null {
  if (!value) return null;
  const normalized = value.replace(/\/+$/, "");
  const tail = normalized.split(/[\\/]/).pop();
  return tail || null;
}

function arrayValue(value: unknown): unknown[] | null {
  return Array.isArray(value) ? value : null;
}

function recordValue(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}
