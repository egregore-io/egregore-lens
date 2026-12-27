import { useCallback, useEffect, useReducer, useRef, useState, type ClipboardEvent, type DragEvent } from "react";
import type { AttachmentRef, AttachmentState, AttachmentStore } from "@/ports/attachments/AttachmentStore";
import type { AttachmentTrayItem } from "./AttachmentTray";
import { isPictureData } from "./ChatImageThumbnail";
import { allDataTransferFiles, ATTACHMENT_NOTICE_MS, attachmentRefusal, hasAnyDataTransferFile } from "./useImageAttachment";

const PICTURE_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

/** Shown as a picture. SVG and pages are files: they can carry more than pixels. */
export function isPicture({ type }: Pick<AttachmentRef, "type">): boolean {
  return PICTURE_TYPES.has(type.toLowerCase());
}

/** The live state of each link. */
export function useAttachmentStates(store: AttachmentStore | null, refs: readonly AttachmentRef[]) {
  const [, changed] = useReducer((n: number) => n + 1, 0);
  const ids = refs.map((ref) => ref.id).join("\n");
  useEffect(() => {
    if (!store || !ids) return;
    const stops = ids.split("\n").map((id) => store.subscribe(id, changed));
    changed();
    return () => stops.forEach((stop) => stop());
  }, [store, ids]);
  return useCallback((id: string): AttachmentState | null => store?.state(id) ?? null, [store]);
}

/** Small pictures of the links that are pictures, as soon as the store has them. */
export function useAttachmentPictures(store: AttachmentStore | null, refs: readonly AttachmentRef[]) {
  const [pictures, setPictures] = useState<Readonly<Record<string, string>>>({});
  const stateOf = useAttachmentStates(store, refs);
  const wanted = refs.filter((ref) => isPicture(ref) && !pictures[ref.id])
    .map((ref) => `${ref.id}\n${stateOf(ref.id)?.status ?? ""}`).join("\0");
  useEffect(() => {
    if (!store || !wanted) return;
    let live = true;
    for (const id of wanted.split("\0").map((entry) => entry.split("\n")[0]!)) {
      store.picture(id, "small").then((picture) => {
        if (live && isPictureData(picture)) setPictures((now) => ({ ...now, [id]: picture }));
      }, () => undefined);
    }
    return () => { live = false; };
  }, [store, wanted]);
  return { stateOf, pictureOf: (id: string): string | null => pictures[id] ?? null };
}

/** What a box that is being written in holds: only links. Its owner keeps them with the text. */
export type AttachmentDraft = {
  store: AttachmentStore;
  items: readonly AttachmentRef[];
  onChange: (next: (current: readonly AttachmentRef[]) => readonly AttachmentRef[]) => void;
};

/** Adding by choosing, pasting and dropping, and what the tray shows. Nothing happens without a draft. */
export function useAttachmentBox(draft: AttachmentDraft | null) {
  const store = draft?.store ?? null;
  const items = draft?.items ?? NONE;
  const { stateOf, pictureOf } = useAttachmentPictures(store, items);
  const [notice, setNotice] = useState<{ text: string } | null>(null);
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), ATTACHMENT_NOTICE_MS);
    return () => window.clearTimeout(timer);
  }, [notice]);
  const latest = useRef(draft);
  latest.current = draft;

  const addFiles = useCallback((files: readonly File[]) => {
    const now = latest.current;
    if (!now || !files.length) return;
    const { count, bytes } = now.store.limits;
    const refusals: string[] = [];
    const added: AttachmentRef[] = [];
    for (const file of files) {
      const refusal = attachmentRefusal(file, bytes);
      if (refusal) refusals.push(refusal);
      else if (now.items.length + added.length >= count) {
        refusals.push(`At most ${count} files fit in one comment.`);
        break;
      } else added.push(now.store.add(file));
    }
    setNotice(refusals.length ? { text: refusals.join(" ") } : null);
    if (added.length) now.onChange((current) => [...current, ...added]);
  }, []);
  const remove = (id: string) => {
    if (!draft) return;
    draft.store.remove(id);
    setNotice(null);
    draft.onChange((current) => current.filter((item) => item.id !== id));
  };

  const tray: AttachmentTrayItem[] = items.map((item) => {
    const state = stateOf(item.id);
    return {
      id: item.id, label: item.name, media_kind: isPicture(item) ? "image" : "file", mime_type: item.type, bytes: item.size,
      previewUrl: pictureOf(item.id),
      upload: state?.status === "waiting" || state?.status === "uploading" || state?.status === "failed" ? state
        : state?.status === "missing" ? { status: "failed", reason: "File missing" } : null,
    };
  });
  return {
    tray, notice: notice?.text ?? null, addFiles, remove,
    retry: (id: string) => store?.retry(id),
    /** For the element that takes a paste or a drop. */
    handlers: store ? {
      onPaste: (event: ClipboardEvent<HTMLElement>) => {
        const files = allDataTransferFiles(event.clipboardData);
        if (!files.length) return;
        event.preventDefault();
        addFiles(files);
      },
      onDragOver: (event: DragEvent<HTMLElement>) => {
        if (hasAnyDataTransferFile(event.dataTransfer)) event.preventDefault();
      },
      onDrop: (event: DragEvent<HTMLElement>) => {
        const files = allDataTransferFiles(event.dataTransfer);
        if (!files.length) return;
        event.preventDefault();
        addFiles(files);
      },
    } : {},
  };
}

const NONE: readonly AttachmentRef[] = [];
