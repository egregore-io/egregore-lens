import type { PluginBackendInvoke } from "@lens/plugin";

type Snapshot<T> = { revision: number; state: T | null };

export type SpeechModelOption = { id: string; label: string; cached: boolean };
export type SpeechModelCatalog = { default: string; models: SpeechModelOption[] };

export type FfmpegStatus = {
  available: boolean;
  source: "system" | "managed" | "missing";
  ffmpeg?: string;
  ffprobe?: string;
  downloading?: boolean;
  progress?: number;
  message?: string;
  error?: string;
};

export type BackendRenderRequest = {
  jobId: string;
  mediaId?: string;
  basePictureHidden?: boolean;
  width: number;
  height: number;
  fps: number;
  start: number;
  end: number;
  clips: Array<{ start: number; end: number }>;
  speed?: number;
  crop?: string;
  cropSpans?: Array<{ start: number; end: number; crop: string }>;
  pictureOverlays?: Array<{
    mediaId?: string;
    start: number;
    end: number;
    sourceStart: number;
    x: number;
    y: number;
    w: number;
    h: number;
  }>;
  textOverlays?: Array<{
    text: string;
    start: number;
    end: number;
    bottomPct: number;
    style?: string;
  }>;
  soundLayers?: Array<{
    id: string;
    mediaId: string;
    muted: boolean;
    level: number;
    role?: string;
    channel?: import("./mixer").ChannelStrip;
  }>;
  soundClips?: Array<{
    id: string;
    layerId: string;
    mediaId: string;
    start: number;
    end: number;
    sourceStart: number;
    fadeIn: number;
    fadeOut: number;
    level: number;
    role?: string;
    channel?: import("./mixer").ChannelStrip;
  }>;
  masterDb?: number;
  filter?: string;
  contrast?: number;
  saturation?: number;
  brightness?: number;
  volume?: number;
  fadeIn?: number;
  fadeOut?: number;
  captionsMode?: "Burn in" | "Sidecar" | "None";
  subtitlesVtt?: string;
  stems?: Partial<Record<"Voice" | "Music" | "Effects", { id: string; muted: boolean; level: number }>>;
  duck?: boolean;
  reduceNoise?: boolean;
};

export type BackendRenderStatus = {
  jobId: string;
  status: "provisioning" | "queued" | "running" | "complete" | "cancelled" | "failed";
  progress: number;
  stage?: string;
  output?: string;
  mime?: string;
  error?: string;
  retryable?: boolean;
};

export interface VideoStorage {
  transcribe?: (pcm: string, model?: string) => Promise<Array<{ start: number; end: number; text: string }>>;
  speechModels?: () => Promise<SpeechModelCatalog>;
  ffmpegStatus?: () => Promise<FfmpegStatus>;
  ffmpegEnsure?: () => Promise<FfmpegStatus>;
  renderStart?: (req: BackendRenderRequest) => Promise<BackendRenderStatus>;
  renderStatus?: (jobId: string) => Promise<BackendRenderStatus>;
  renderCancel?: (jobId: string) => Promise<BackendRenderStatus>;
  load<T>(): Promise<Snapshot<T>>;
  save(state: unknown, expectedRevision: number): Promise<number>;
  /** `progress` is told how much of it is in, from 0 to 1. */
  putMedia(blob: Blob, signal?: AbortSignal, progress?: (part: number) => void): Promise<string>;
  getMedia(id: string, signal?: AbortSignal): Promise<Blob>;
}

/** One piece on its way to the backend. The backend takes no larger one. */
const CHUNK = 1536 * 1024;

function decode(data: string) {
  const cleaned = data.replace(/\s+/g, "");
  const rem = cleaned.length % 4;
  if (rem === 1) {
    throw new Error(`Invalid base64 video media chunk (len=${data.length})`);
  }
  const padded = rem === 0 ? cleaned : cleaned + "=".repeat(4 - rem);
  let raw: string;
  try {
    raw = atob(padded);
  } catch (error) {
    throw new Error(
      `Invalid base64 video media chunk (len=${data.length}): ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

const encode = (piece: Blob) => new Promise<string>((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve((reader.result as string).slice((reader.result as string).indexOf(",") + 1));
  reader.onerror = () => reject(new Error("The file could not be read to its end. Was it moved or changed?"));
  reader.readAsDataURL(piece);
});

export function createVideoStorage(host: PluginBackendInvoke, scope = ""): VideoStorage {
  const backend = {
    invoke: <T,>(name: string, args: Record<string, unknown>, options?: { read: boolean }) =>
      host.invoke<T>(name, { ...args, scope }, options),
  };
  return {
    async transcribe(pcm, model) {
      const args: Record<string, unknown> = { pcm };
      if (model) args.model = model;
      return (await backend.invoke<{ cues: Array<{ start: number; end: number; text: string }> }>("caption_clip", args)).cues;
    },
    speechModels() {
      return backend.invoke<SpeechModelCatalog>("speech_models", {}, { read: true });
    },
    ffmpegStatus() {
      return backend.invoke<FfmpegStatus>("ffmpeg_status", {}, { read: true });
    },
    ffmpegEnsure() {
      return backend.invoke<FfmpegStatus>("ffmpeg_ensure", {});
    },
    renderStart(req) {
      return backend.invoke<BackendRenderStatus>("render_start", req as unknown as Record<string, unknown>);
    },
    renderStatus(jobId) {
      return backend.invoke<BackendRenderStatus>("render_status", { jobId }, { read: true });
    },
    renderCancel(jobId) {
      return backend.invoke<BackendRenderStatus>("render_cancel", { jobId });
    },
    load<T>() {
      return backend.invoke<Snapshot<T>>("library_load", {}, { read: true });
    },
    async save(state, expectedRevision) {
      const result = await backend.invoke<{ revision: number; conflict: boolean }>("library_save", { state, expectedRevision });
      if (result.conflict) throw new Error("Another edit updated Video storage. Reload the pane before continuing.");
      return result.revision;
    },
    async putMedia(blob, signal, progress) {
      if (!blob.size) throw new Error("This file is empty.");
      const mime = (blob.type || "video/webm").split(";")[0];
      const { id } = await backend.invoke<{ id: string }>("media_begin", { size: blob.size, mime });
      try {
        for (let offset = 0; offset < blob.size; offset += CHUNK) {
          signal?.throwIfAborted();
          const data = await encode(blob.slice(offset, offset + CHUNK));
          await backend.invoke("media_append", { id, offset, data });
          progress?.(Math.min(1, (offset + CHUNK) / blob.size));
        }
        signal?.throwIfAborted();
        await backend.invoke("media_commit", { id });
        return id;
      } catch (error) {
        await backend.invoke("media_abort", { id }).catch(() => {});
        throw error;
      }
    },
    async getMedia(id, signal) {
      // Each piece goes to the browser at once: it holds the clip once, and on disk what is too much for RAM.
      const parts: Blob[] = [];
      let offset = 0;
      let size = Infinity;
      let mime = "video/webm";
      while (offset < size) {
        signal?.throwIfAborted();
        const page = await backend.invoke<{ size: number; mime: string; data: string }>("media_read", { id, offset }, { read: true });
        size = page.size;
        mime = page.mime;
        const chunk = decode(page.data);
        if (!chunk.length) throw new Error("Incomplete media");
        parts.push(new Blob([chunk]));
        offset += chunk.length;
      }
      const media = new Blob(parts, { type: mime });
      await media.slice(-1).arrayBuffer().catch(() => {
        throw new Error(`Not enough RAM to open this clip of ${(size / 1e9).toFixed(1)} GB.`);
      });
      return media;
    },
  };
}
