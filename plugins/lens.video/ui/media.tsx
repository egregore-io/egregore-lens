import { useEffect, useRef, useState } from "react";
import type { VideoStorage } from "./storage";
import { FPS } from "./cut";
import { PlusIcon } from "./EditorIcons";

export type Media = { id: string; name: string; width: number; height: number; frames: number };

export function useMedia(store?: VideoStorage, id?: string) {
  const [source, set] = useState<{ id: string; url?: string; error?: string }>();
  useEffect(() => {
    if (!store || !id) return;
    const ctl = new AbortController();
    let url = "";
    store
      .getMedia(id, ctl.signal)
      .then((blob) => {
        if (ctl.signal.aborted) return;
        url = URL.createObjectURL(blob);
        set({ id, url });
      })
      .catch((reason) => {
        if (!ctl.signal.aborted) set({ id, error: `Cannot open this clip. ${reason instanceof Error ? reason.message : ""}`.trim() });
      });
    return () => {
      ctl.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [id, store]);
  return source?.id === id ? source : undefined;
}

async function probe(file: File, signal: AbortSignal) {
  if (!file.size || !/^video\/(webm|mp4|ogg|quicktime)$/.test(file.type)) {
    throw Error("Choose a WebM, MP4, MOV or OGV video.");
  }
  const el = document.createElement("video");
  const url = URL.createObjectURL(file);
  let timeout = 0;
  try {
    await new Promise<void>((resolve, reject) => {
      const fail = () => reject(Error("Cannot decode this clip."));
      signal.addEventListener("abort", fail, { once: true });
      timeout = window.setTimeout(fail, 15000);
      el.onloadeddata = () => resolve();
      el.onerror = fail;
      el.muted = true;
      el.src = url;
    });
    const width = el.videoWidth;
    const height = el.videoHeight;
    const frames = Math.ceil(el.duration * FPS);
    if (!width || !height || frames < 1) throw Error("There is no picture in this file.");
    if (!Number.isSafeInteger(frames)) throw Error("This recording does not say how long it is, so it cannot be cut.");
    return { name: file.name.slice(0, 180), width, height, frames };
  } finally {
    clearTimeout(timeout);
    el.removeAttribute("src");
    el.load();
    URL.revokeObjectURL(url);
  }
}

export async function importVideoFile(
  file: File,
  store: VideoStorage,
  signal: AbortSignal,
  progress?: (status: string) => void,
): Promise<Media> {
  const info = await probe(file, signal);
  const id = await store.putMedia(file, signal, (part) => progress?.(`Importing… ${Math.floor(part * 100)}%`));
  signal.throwIfAborted();
  return { ...info, id };
}

export function ImportMedia({
  store,
  add,
  variant,
  label,
  className,
}: {
  store?: VideoStorage;
  add: (media: Media) => void;
  variant?: "tile" | "button";
  label?: string;
  className?: string;
}) {
  const input = useRef<HTMLInputElement>(null);
  const task = useRef<AbortController>();
  const [status, set] = useState("");
  useEffect(() => () => task.current?.abort(), []);

  async function upload(file?: File) {
    if (!file || !store || task.current) return;
    const ctl = (task.current = new AbortController());
    set("Importing…");
    try {
      const media = await importVideoFile(file, store, ctl.signal, set);
      if (!ctl.signal.aborted) {
        set("");
        add(media);
      }
    } catch (e) {
      if (!ctl.signal.aborted) set(e instanceof Error ? e.message : "Import failed.");
    } finally {
      task.current = undefined;
    }
  }

  const buttonText = label ?? (variant === "tile" ? "Add a clip" : "+ Import");
  const buttonClass = className ?? (variant === "tile" ? "lv-drop" : "lv-push");

  return (
    <>
      <input
        hidden
        type="file"
        aria-label={buttonText}
        accept="video/webm,video/mp4,video/ogg,video/quicktime"
        ref={input}
        onChange={(e) => {
          void upload(e.target.files?.[0]);
          e.target.value = "";
        }}
      />
      <button
        type="button"
        className={buttonClass}
        title={store ? buttonText : `Open in Lens to ${buttonText.toLowerCase()}`}
        disabled={!store || !!task.current}
        onClick={() => input.current?.click()}
      >
        {variant === "tile" ? (
          <>
            <PlusIcon size={16} />
            <span>{buttonText}</span>
          </>
        ) : (
          buttonText
        )}
      </button>
      {status && <small role="status">{status}</small>}
    </>
  );
}
