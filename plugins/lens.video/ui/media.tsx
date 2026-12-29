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
      .catch(() => {
        if (!ctl.signal.aborted) set({ id, error: "Cannot load saved media." });
      });
    return () => {
      ctl.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [id, store]);
  return source?.id === id ? source : undefined;
}

async function probe(file: File, signal: AbortSignal) {
  if (!file.size || file.size > 128 * 1024 * 1024 || !/^video\/(webm|mp4|ogg|quicktime)$/.test(file.type)) {
    throw Error("Choose a supported video up to 128 MiB.");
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
    if (
      !width ||
      !height ||
      Math.max(width, height) > 4096 ||
      !Number.isSafeInteger(frames) ||
      frames < 1 ||
      frames > FPS * 1800
    ) {
      throw Error("Choose a finite video up to 30 minutes and 4096 pixels per side.");
    }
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
): Promise<Media> {
  const info = await probe(file, signal);
  const id = await store.putMedia(file, signal);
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
      const media = await importVideoFile(file, store, ctl.signal);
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
