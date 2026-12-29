import { exportOptions } from "./exportOptions";
import { sidecar } from "./subtitles";
import { atFrame, committed } from "./composition";
import type { Note } from "./cut";
import {
  activeTextClipsAt,
  isBasePictureHidden,
  isBaseTextHidden,
  overlayBoxForIndex,
  resolveLayerStack,
  resolveSoundChannel,
  splitLayerGroups,
  type LayerStack,
} from "./layers";
import { dbToLinear, isSoundLayerAudible } from "./mixer";
import type { Sequence } from "./sequence";
import { useEffect, useRef, useState } from "react";
import type { Workspace } from "./VideoEditor";
import type { BackendRenderRequest, VideoStorage } from "./storage";
import { renderCut } from "./render";
import { useMedia } from "./media";
import sample from "../assets/context.webm?inline";

export type Job = {
  jobId?: string;
  engine?: "ffmpeg" | "browser";
  status: "provisioning" | "running" | "queued" | "cancelled" | "failed" | "complete";
  revision: number;
  progress: number;
  stage?: string;
  subtitles?: string;
  mime?: string;
  error?: string;
  output?: string;
};

export type CropSpan = { start: number; end: number; crop: string };

export function collectCropSpans(
  edits: Note[],
  sequence: Sequence,
  start: number,
  end: number,
): CropSpan[] {
  if (end <= start) return [];
  const cuts = new Set<number>([start, end]);
  for (const edit of edits) {
    if (!edit.effects?.groups.includes("Picture")) continue;
    const s = Math.max(start, Math.min(end, edit.start));
    const e = Math.max(start, Math.min(end, edit.end));
    if (s < e) {
      cuts.add(s);
      cuts.add(e);
    }
  }
  const points = Array.from(cuts).sort((a, b) => a - b);
  const merged: CropSpan[] = [];
  for (let i = 0; i < points.length - 1; i += 1) {
    const a = points[i]!;
    const b = points[i + 1]!;
    if (b <= a) continue;
    const fx = atFrame(edits, a, sequence);
    const crop = fx.framing.follow ? "" : (fx.crop ?? "");
    const relStart = a - start;
    const relEnd = b - start;
    const prev = merged[merged.length - 1];
    if (prev && prev.crop === crop && prev.end === relStart) {
      prev.end = relEnd;
    } else {
      merged.push({ start: relStart, end: relEnd, crop });
    }
  }
  return merged;
}

export function collectTextOverlays(
  stack: LayerStack,
  edits: Note[],
  sequence: Sequence,
  start: number,
  end: number,
  baseTextHidden: boolean,
): NonNullable<BackendRenderRequest["textOverlays"]> {
  if (end <= start) return [];
  const { textLayers } = splitLayerGroups(stack);
  const visibleLayerIds = new Set(textLayers.filter((l) => !l.hidden).map((l) => l.id));
  const cuts = new Set<number>([start, end]);
  for (const clip of stack.textClips) {
    if (!visibleLayerIds.has(clip.layerId) || !clip.text.trim()) continue;
    const s = Math.max(start, Math.min(end, clip.start));
    const e = Math.max(start, Math.min(end, clip.end));
    if (s < e) {
      cuts.add(s);
      cuts.add(e);
    }
  }
  if (!baseTextHidden) {
    for (const edit of edits) {
      if (!edit.effects?.groups.includes("Captions") && !edit.effects?.caption) continue;
      const s = Math.max(start, Math.min(end, edit.start));
      const e = Math.max(start, Math.min(end, edit.end));
      if (s < e) {
        cuts.add(s);
        cuts.add(e);
      }
    }
  }
  const points = Array.from(cuts).sort((a, b) => a - b);
  const out: Array<NonNullable<BackendRenderRequest["textOverlays"]>[number] & { _clipId: string }> = [];
  for (let i = 0; i < points.length - 1; i += 1) {
    const a = points[i]!;
    const b = points[i + 1]!;
    if (b <= a) continue;
    const hasBaseCaption = Boolean(!baseTextHidden && atFrame(edits, a, sequence).caption);
    const active = activeTextClipsAt(stack, a, hasBaseCaption);
    for (const item of active) {
      const trimmed = item.text.trim();
      const prev = out.find(
        (existing) =>
          existing._clipId === item.id &&
          existing.end === a &&
          existing.bottomPct === item.bottomPct &&
          existing.style === item.style &&
          existing.text === trimmed,
      );
      if (prev) {
        prev.end = b;
      } else {
        out.push({
          _clipId: item.id,
          text: trimmed,
          start: a,
          end: b,
          bottomPct: item.bottomPct,
          style: item.style,
        });
      }
    }
  }
  return out.map(({ _clipId: _ignored, ...overlay }) => overlay);
}

export function buildBackendRequest(w: Workspace, jobId: string): { req: BackendRenderRequest; vtt?: string } {
  const opts = exportOptions(w.project, w.range, w.cut);
  const edits = committed(w.cut);
  const mid = Math.floor((opts.start + opts.end) / 2);
  const fx = atFrame(edits, mid, w.cut.sequence);
  const cropSpans = collectCropSpans(edits, w.cut.sequence, opts.start, opts.end);
  const uniformCrop = cropSpans.length === 1 ? cropSpans[0]!.crop : "";
  const stack = resolveLayerStack(w.project);
  const basePictureHidden = isBasePictureHidden(stack);
  const baseTextHidden = isBaseTextHidden(stack);
  const { upperPictures, soundLayers } = splitLayerGroups(stack);

  // Build picture overlays bottom-to-top (upperPictures is stored topmost-first).
  const pictureOverlays: NonNullable<BackendRenderRequest["pictureOverlays"]> = [];
  [...upperPictures].reverse().forEach((layer, idx) => {
    if (layer.hidden) return;
    const clipsOnLayer = stack.pictureClips.filter(
      (c) => c.layerId === layer.id && c.end > opts.start && c.start < opts.end,
    );
    for (const clip of clipsOnLayer) {
      const box = overlayBoxForIndex(idx, clip.scale ?? 0.34);
      pictureOverlays.push({
        ...(clip.mediaId ? { mediaId: clip.mediaId } : {}),
        start: clip.start,
        end: clip.end,
        sourceStart: clip.sourceStart,
        x: box.x,
        y: box.y,
        w: box.w,
        h: box.h,
      });
    }
  });

  // Build text overlays per elementary interval so sequential/overlapping titles match preview.
  const vtt = baseTextHidden ? "" : sidecar(w.cut, opts);
  const textOverlays = collectTextOverlays(
    stack,
    edits,
    w.cut.sequence,
    opts.start,
    opts.end,
    baseTextHidden,
  );

  // Build discrete sound clips (cut independently of picture) plus whole-layer audio,
  // honoring mute/solo audibility and per-layer DSP channel strip settings.
  const renderSoundClips: NonNullable<BackendRenderRequest["soundClips"]> = [];
  const renderSoundLayers: NonNullable<BackendRenderRequest["soundLayers"]> = [];
  const masterDb = stack.masterDb ?? 0;
  for (const layer of soundLayers) {
    const layerClips = (stack.soundClips ?? []).filter((c) => c.layerId === layer.id);
    const role =
      layer.legacyTrack ??
      (layer.name.toLowerCase() === "voice"
        ? "Voice"
        : layer.name.toLowerCase() === "music"
          ? "Music"
          : "");
    const audible = isSoundLayerAudible(soundLayers, layer.id);
    const channel = resolveSoundChannel(layer);
    const channelLinear = dbToLinear(channel.db);
    if (layerClips.length > 0) {
      if (!audible || channelLinear <= 0) continue;
      for (const clip of layerClips) {
        if (clip.end <= opts.start || clip.start >= opts.end) continue;
        const clipVol = clip.volume ?? 100;
        if (clipVol <= 0) continue;
        renderSoundClips.push({
          id: clip.id,
          layerId: layer.id,
          mediaId: clip.mediaId,
          start: clip.start,
          end: clip.end,
          sourceStart: clip.sourceStart,
          fadeIn: clip.fadeIn,
          fadeOut: clip.fadeOut,
          level: layer.channel ? clipVol : Math.round(((layer.level ?? 100) * clipVol) / 100),
          role,
          ...(layer.channel ? { channel } : {}),
        });
      }
    } else if (layer.media?.id && audible && channelLinear > 0) {
      renderSoundLayers.push({
        id: layer.id,
        mediaId: layer.media.id,
        muted: false,
        level: layer.channel ? 100 : (layer.level ?? 100),
        role,
        ...(layer.channel ? { channel } : {}),
      });
    }
  }

  const captionsMode = w.project.captions ?? "Burn in";
  const activeLayer = edits.find((n) => n.effects?.groups.includes("Picture") || n.effects?.groups.includes("Sound"));
  const e = activeLayer?.effects;
  const req: BackendRenderRequest = {
    jobId,
    ...(w.project.media ? { mediaId: w.project.media.id } : {}),
    ...(basePictureHidden ? { basePictureHidden: true } : {}),
    width: opts.width,
    height: opts.height,
    fps: opts.fps,
    start: opts.start,
    end: opts.end,
    clips: w.cut.sequence.clips.map((c) => ({ start: c.start, end: c.end })),
    speed: fx.speed,
    crop: uniformCrop,
    ...(cropSpans.length > 1 ? { cropSpans } : {}),
    ...(pictureOverlays.length ? { pictureOverlays } : {}),
    ...(textOverlays.length ? { textOverlays } : {}),
    ...(renderSoundLayers.length ? { soundLayers: renderSoundLayers } : {}),
    ...(renderSoundClips.length ? { soundClips: renderSoundClips } : {}),
    ...(stack.masterDb !== undefined ? { masterDb } : {}),
    filter: e?.filter ?? "Original",
    contrast: e?.contrast ?? 100,
    saturation: e?.saturation ?? 100,
    brightness: e?.brightness ?? 100,
    volume: Math.round(fx.volume * 100),
    fadeIn: e?.fadeIn ?? 0,
    fadeOut: e?.fadeOut ?? 0,
    captionsMode,
    ...(captionsMode === "Burn in" && vtt ? { subtitlesVtt: vtt } : {}),
    duck: Boolean(fx.mix.duck),
    reduceNoise: Boolean(fx.mix.reduceNoise),
  };
  return { req, vtt: captionsMode === "Sidecar" ? vtt : undefined };
}

export function useRender(
  store: VideoStorage | undefined,
  update: (job: Job) => void,
  activeJob?: Job,
) {
  const running = useRef<AbortController>();
  const activeJobId = useRef<string | undefined>();
  useEffect(() => () => running.current?.abort(), []);

  // Recover in-flight backend ffmpeg render job status after reload/restart.
  useEffect(() => {
    if (!store?.renderStatus || !activeJob?.jobId) return;
    if (!["provisioning", "queued", "running"].includes(activeJob.status)) return;
    if (running.current) return;
    const ctl = new AbortController();
    let timer: number;
    const poll = async () => {
      try {
        const res = await store.renderStatus!(activeJob.jobId!);
        if (ctl.signal.aborted) return;
        update({
          ...activeJob,
          status: res.status,
          progress: res.progress,
          stage: res.stage,
          output: res.output ?? activeJob.output,
          mime: res.mime ?? activeJob.mime,
          error: res.error,
        });
        if (["provisioning", "queued", "running"].includes(res.status)) {
          timer = window.setTimeout(() => void poll(), 500);
        }
      } catch { /* ignore transient poll errors */ }
    };
    timer = window.setTimeout(() => void poll(), 300);
    return () => { ctl.abort(); clearTimeout(timer); };
  }, [store, activeJob?.jobId, activeJob?.status]);

  async function start(w: Workspace) {
    if (!store || !w.project.approved || running.current) return;
    const ctl = running.current = new AbortController();
    const { signal } = ctl;
    const jobId = crypto.randomUUID().replace(/-/g, "").slice(0, 24);
    activeJobId.current = jobId;
    const useBackend = Boolean(store.renderStart && store.renderStatus);
    const baseJob: Job = {
      jobId,
      engine: useBackend ? "ffmpeg" : "browser",
      status: "queued",
      revision: w.revision,
      progress: 0,
      stage: "Starting export…",
    };
    update(baseJob);

    // Preferred path: local plugin-backend ffmpeg MP4 render with managed auto-provisioning.
    if (useBackend && store.renderStart && store.renderStatus) {
      try {
        const { req, vtt } = buildBackendRequest(w, jobId);
        let state = await store.renderStart(req);
        update({ ...baseJob, status: state.status, progress: state.progress, stage: state.stage, error: state.error });
        while (!signal.aborted && ["provisioning", "queued", "running"].includes(state.status)) {
          await new Promise((r) => setTimeout(r, 400));
          signal.throwIfAborted();
          state = await store.renderStatus(jobId);
          if (signal.aborted) break;
          update({
            ...baseJob,
            status: state.status,
            progress: state.progress,
            stage: state.stage,
            output: state.output,
            mime: state.mime ?? "video/mp4",
            error: state.error,
            subtitles: state.status === "complete" ? vtt : undefined,
          });
        }
      } catch (e) {
        if (signal.aborted) {
          if (store.renderCancel && activeJobId.current) {
            void store.renderCancel(activeJobId.current).catch(() => {});
          }
          update({ ...baseJob, status: "cancelled", stage: "Cancelled" });
        } else {
          update({ ...baseJob, status: "failed", error: e instanceof Error ? e.message : "Export failed." });
        }
      } finally {
        running.current = undefined;
        activeJobId.current = undefined;
      }
      return;
    }

    // Fallback path for browser-only harnesses without Python backend.
    let url = "";
    try {
      if (w.project.media) url = URL.createObjectURL(await store.getMedia(w.project.media.id, signal));
      signal.throwIfAborted();
      let prev = -1;
      const options = exportOptions(w.project, w.range, w.cut);
      const blob = await renderCut(
        url || sample,
        w.cut,
        signal,
        (n) => {
          const progress = Math.floor(n * 100);
          if (prev !== progress && !signal.aborted) {
            prev = progress;
            update({ ...baseJob, status: "running", progress });
          }
        },
        !w.project.media,
        options,
        { store, stems: w.project.stems, layers: resolveLayerStack(w.project) },
      );
      signal.throwIfAborted();
      const output = await store.putMedia(blob, signal);
      signal.throwIfAborted();
      const subtitles = w.project.captions === "Sidecar" ? sidecar(w.cut, options) : undefined;
      update({ ...baseJob, status: "complete", output, mime: "video/webm", progress: 100, subtitles });
    } catch (e) {
      update(signal.aborted ? { ...baseJob, status: "cancelled" } : { ...baseJob, status: "failed", error: e instanceof Error ? e.message : "Render failed." });
    } finally {
      if (url) URL.revokeObjectURL(url);
      running.current = undefined;
      activeJobId.current = undefined;
    }
  }

  return {
    start,
    cancel: () => {
      if (store?.renderCancel && activeJobId.current) {
        void store.renderCancel(activeJobId.current).catch(() => {});
      }
      running.current?.abort();
    },
  };
}

export function Output({ job, store }: { job: Job; store?: VideoStorage }) {
  const src = useMedia(store, job.output);
  const ext = job.mime === "video/mp4" ? "mp4" : "webm";
  const inFlight = job.status === "running" || job.status === "provisioning" || job.status === "queued";
  return <div aria-live="polite">
    <p>
      v{job.revision} · {job.stage || job.status}
      {inFlight && job.progress > 0 && ` (${job.progress}%)`}
      {(job.error || src?.error) && ` — ${job.error || src?.error}`}
    </p>
    {src?.url && <>
      <video playsInline controls src={src.url} width="100%" aria-label="Rendered output" />
      <a style={{ display: "block" }} href={src.url} download={`cut-v${job.revision}.${ext}`}>Download video (.{ext})</a>
      {job.subtitles && (
        <a href={"data:text/vtt;charset=utf-8," + encodeURIComponent(job.subtitles)} download={`cut-v${job.revision}.vtt`}>
          Download captions (.vtt)
        </a>
      )}
    </>}
  </div>;
}

export function Previous(props: { job: Job; store?: VideoStorage }) {
  const [show, setShow] = useState(false);
  return <details onToggle={(e) => setShow(e.currentTarget.open)}>
    <summary>Output · v{props.job.revision}{props.job.mime === "video/mp4" ? " (.mp4)" : ""}</summary>
    {show && <Output {...props} />}
  </details>;
}
