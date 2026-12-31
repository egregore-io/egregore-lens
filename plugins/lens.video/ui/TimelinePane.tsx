import { Input } from "@lens/plugin";
import { useEffect, useRef, useState, type DragEvent, type KeyboardEvent, type PointerEvent } from "react";
import { Eye, EyeOff, Plus, Volume2, VolumeX, X } from "lucide-react";
import sampleSource from "../assets/context.webm?inline";
import { Artwork } from "./Artwork";
import { FPS, shortClock, timecode, type Note, type Span } from "./cut";
import {
  AgentFace,
  BlendIcon,
  DeleteIcon,
  FlagIcon,
  SnapIcon,
  SplitIcon,
  TickIcon,
  TrimIcon,
} from "./EditorIcons";
import {
  CLIP_DRAG_MIME,
  SOUND_DRAG_MIME,
  type DraggedClipPayload,
  type DraggedSoundPayload,
} from "./LeftRail";
import {
  canRemoveLayer,
  clampSoundClipFades,
  defaultLayerStack,
  MIN_SOUND_CLIP_FRAMES,
  MIN_SPLIT_MARGIN_FRAMES,
  soundClipEnvelope,
  soundClipsOnLayer,
  splitLayerGroups,
  type LayerKind,
  type LayerStack,
  type SoundClip,
  type TimelineLayer,
} from "./layers";
import { isSoundLayerAudible } from "./mixer";
import { indexOfSource, lengthOf, splitAt, trim, type Sequence } from "./sequence";
import type { Stems } from "./Stems";

export const LAYER_DRAG_MIME = "application/x-lens-video-layer";

export type TimelineClipDrop = {
  targetLayerId?: string;
  createNew?: boolean;
  name: string;
  sourceStart: number;
  start: number;
  end: number;
  mediaId?: string;
};

export type TimelineSoundDrop = {
  layerId: string;
  mediaId: string;
  name: string;
  durationSec: number;
  atFrame: number;
};

type Props = Span & {
  empty?: boolean;
  sample?: boolean;
  sourceUrl?: string;
  stems?: Stems;
  stemPeaks?: Record<string, number[]>;
  layerStack?: LayerStack;
  selectedLayerId?: string | null;
  selectedSoundClipId?: string | null;
  onSelectLayer?: (layer: TimelineLayer) => void;
  onSelectSoundClip?: (clip: SoundClip | null) => void;
  onAddLayer?: (kind: LayerKind) => void;
  onRenameLayer?: (layerId: string, name: string) => void;
  onToggleLayerHidden?: (layerId: string) => void;
  onToggleLayerMuted?: (layerId: string) => void;
  onRequestRemoveLayer?: (layer: TimelineLayer) => void;
  onReorderLayer?: (sourceId: string, targetId: string) => void;
  onDropClip?: (drop: TimelineClipDrop) => void;
  onDropSound?: (drop: TimelineSoundDrop) => void;
  onMoveSoundClip?: (clipId: string, targetStart: number, targetLayerId?: string) => void;
  onTrimSoundClipStart?: (clipId: string, nextStart: number) => void;
  onTrimSoundClipEnd?: (clipId: string, nextEnd: number) => void;
  onSetSoundClipFades?: (clipId: string, delta: { fadeIn?: number; fadeOut?: number }) => void;
  onSplitSoundClip?: (clipId: string, splitFrame: number) => void;
  onRemoveSoundClip?: (clipId: string) => void;
  notes: Note[];
  selectedNoteId: number | null;
  defaultAgentName: string;
  sequence: Sequence;
  onSequence: (updated: Sequence) => void;
  locked: boolean;
  snap: boolean;
  onSnap: (snap: boolean) => void;
  zoom: number;
  onZoom: (zoom: number) => void;
  onTransition: () => void;
  onOpenNote: (note: Note) => void;
  captions: Array<Span & { text: string }>;
  beats: number[];
  frame: number;
  onSeek: (frame: number) => void;
  onRange: (start: number, end: number) => void;
};

type Target = "start" | "end" | "frame";
const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(max, n));
const shortTime = (f: number) => shortClock(f);

function ClipThumb({
  url,
  seconds,
  label,
  fallbackSource,
}: {
  url: string;
  seconds: number;
  label: string;
  fallbackSource?: number;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const el = canvas.current;
    if (!url || !el) return;
    let active = true;
    const decoder = document.createElement("video");
    decoder.muted = true;
    decoder.playsInline = true;
    const seek = () => {
      decoder.currentTime = Math.max(0, seconds);
    };
    decoder.onloadedmetadata = seek;
    decoder.onseeked = () => {
      if (!active) return;
      el.getContext("2d")?.drawImage(decoder, 0, 0, el.width, el.height);
      setReady(true);
      decoder.removeAttribute("src");
    };
    decoder.src = url;
    return () => {
      active = false;
      decoder.onloadedmetadata = null;
      decoder.onseeked = null;
      decoder.removeAttribute("src");
      if (decoder.readyState > 0) decoder.load();
    };
  }, [url, seconds]);
  return (
    <span className="lv-clip-thumb-wrap">
      {!ready && fallbackSource !== undefined && <Artwork source={fallbackSource} />}
      <canvas
        ref={canvas}
        width={128}
        height={40}
        className={ready ? "lv-clip-thumb is-ready" : "lv-clip-thumb"}
        aria-label={label}
      />
    </span>
  );
}

function StemWaveform({ label, name, peaks }: { label: string; name: string; peaks?: number[] }) {
  if (!peaks?.length) return <span className="lv-snd-label" title={name}>{name}</span>;
  const count = peaks.length;
  const barW = 480 / count;
  return (
    <svg viewBox="0 0 480 24" preserveAspectRatio="none" aria-label={`${label} waveform: ${name}`}>
      {peaks.map((amp, k) => {
        const h = Math.max(2, Math.round(amp * 20));
        return <rect key={k} x={k * barW} y={(24 - h) / 2} width={Math.max(1, barW - 0.8)} height={h} />;
      })}
    </svg>
  );
}

function parseClipPayload(e: DragEvent): DraggedClipPayload | null {
  try {
    const raw = e.dataTransfer.getData(CLIP_DRAG_MIME);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<DraggedClipPayload>;
    if (!parsed || typeof parsed.name !== "string") return null;
    return {
      name: parsed.name,
      sourceStart: Number.isFinite(parsed.sourceStart) ? Number(parsed.sourceStart) : 0,
      duration: Math.max(1, Number.isFinite(parsed.duration) ? Number(parsed.duration) : FPS * 3),
      mediaId: typeof parsed.mediaId === "string" ? parsed.mediaId : undefined,
    };
  } catch {
    return null;
  }
}
function parseSoundPayload(e: DragEvent): DraggedSoundPayload | null {
  try {
    const raw = e.dataTransfer.getData(SOUND_DRAG_MIME);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<DraggedSoundPayload>;
    if (!parsed || typeof parsed.mediaId !== "string" || !parsed.mediaId) return null;
    return {
      mediaId: parsed.mediaId,
      name: typeof parsed.name === "string" && parsed.name.trim() ? parsed.name.trim() : "Sound",
      durationSec:
        typeof parsed.durationSec === "number" && Number.isFinite(parsed.durationSec) && parsed.durationSec > 0
          ? parsed.durationSec
          : 4,
      category: typeof parsed.category === "string" ? parsed.category : undefined,
    };
  } catch {
    return null;
  }
}

function SoundClipWaveform({ clip, peaks }: { clip: SoundClip; peaks?: number[] }) {
  const durFrames = Math.max(1, clip.end - clip.start);
  const bars = Math.max(12, Math.min(72, Math.round((durFrames / FPS) * 7)));
  const srcTotal = Math.max(durFrames + clip.sourceStart, clip.sourceDuration ?? durFrames + clip.sourceStart);
  const barW = 100 / bars;
  return (
    <svg className="lv-snd-wave" viewBox="0 0 100 22" preserveAspectRatio="none" aria-hidden="true">
      {Array.from({ length: bars }, (_, idx) => {
        const frac = (idx + 0.5) / bars;
        const timelineSec = (clip.start + frac * durFrames) / FPS;
        const env = soundClipEnvelope(clip, timelineSec);
        let amp = 0.35 + 0.55 * Math.abs(Math.sin((clip.sourceStart + idx * 3.7) * 0.65));
        if (peaks && peaks.length > 0 && srcTotal > 0) {
          const srcFrac = Math.min(0.999, Math.max(0, (clip.sourceStart + frac * durFrames) / srcTotal));
          amp = Math.max(0.12, peaks[Math.floor(srcFrac * peaks.length)] ?? amp);
        }
        const h = Math.max(1.5, amp * env * 18);
        return (
          <rect
            key={idx}
            x={idx * barW}
            y={(22 - h) / 2}
            width={Math.max(0.7, barW - 0.5)}
            height={h}
          />
        );
      })}
    </svg>
  );
}

export function TimelinePane({
  empty = false,
  sample = false,
  sourceUrl,
  stems,
  stemPeaks,
  layerStack,
  selectedLayerId,
  selectedSoundClipId,
  onSelectLayer,
  onSelectSoundClip,
  onAddLayer,
  onRenameLayer,
  onToggleLayerHidden,
  onToggleLayerMuted,
  onRequestRemoveLayer,
  onReorderLayer,
  onDropClip,
  onDropSound,
  onMoveSoundClip,
  onTrimSoundClipStart,
  onTrimSoundClipEnd,
  onSetSoundClipFades,
  onSplitSoundClip,
  onRemoveSoundClip,
  notes,
  selectedNoteId,
  defaultAgentName,
  frame,
  start,
  end,
  onSeek,
  onRange,
  sequence,
  onSequence,
  locked,
  snap,
  onSnap,
  zoom,
  onZoom,
  captions,
  beats,
  onTransition,
  onOpenNote,
}: Props) {
  const total = Math.max(1, lengthOf(sequence));
  const pct = (n: number) => `${(n / total) * 100}%`;
  const starts = sequence.clips.map((c) => indexOfSource(sequence, c.start));
  const markerAtFrame = sequence.markers.includes(frame);
  const whole = start <= 0 && end >= total;

  const effectiveStack = layerStack ?? defaultLayerStack(stems);
  const { upperPictures, basePicture, textLayers, soundLayers } = splitLayerGroups(effectiveStack);
  const orderedLayers = [...upperPictures, basePicture, ...textLayers, ...soundLayers];
  const rowSizes = [
    "20px",
    "24px",
    ...upperPictures.map(() => "28px"),
    "46px",
    ...textLayers.map(() => "24px"),
    ...soundLayers.map(() => "28px"),
  ].join(" ");

  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [draggingLayer, setDraggingLayer] = useState<{ id: string; kind: LayerKind } | null>(null);
  const [dropTargetLayerId, setDropTargetLayerId] = useState<string | null>(null);
  const [clipDropTarget, setClipDropTarget] = useState<string | null>(null);
  const [soundDropTarget, setSoundDropTarget] = useState<string | null>(null);
  const [soundPreview, setSoundPreview] = useState<SoundClip | null>(null);

  const selectedSoundClip = (effectiveStack.soundClips ?? []).find((c) => c.id === selectedSoundClipId);

  const trackGridRef = useRef<HTMLDivElement>(null);
  const winRef = useRef<HTMLDivElement>(null);
  const startHandleRef = useRef<HTMLDivElement>(null);
  const endHandleRef = useRef<HTMLDivElement>(null);
  const playheadRef = useRef<HTMLDivElement>(null);
  const drag = useRef<{
    id: number;
    target: Target;
    offset: number;
    lastValue: number;
    boxLeft: number;
    boxWidth: number;
  }>();
  const soundDrag = useRef<{
    pointerId: number;
    mode: "move" | "start" | "end" | "fadeIn" | "fadeOut";
    original: SoundClip;
    latest: SoundClip;
    startX: number;
    startFrame: number;
    boxLeft: number;
    boxWidth: number;
    moved: boolean;
  }>();

  if (empty) {
    return (
      <section className="lv-low lv-low-empty" aria-label="Timeline">
        <div className="lv-tl lv-tl-empty">
          <div className="lv-tl-rule-only" aria-hidden="true">
            {Array.from({ length: 9 }, (_, i) => (
              <i key={i} className="lv-tick" style={{ left: `${(i / 8) * 100}%` }} />
            ))}
          </div>
        </div>
      </section>
    );
  }

  const nearest = (f: number) => {
    if (!snap) return f;
    const targets = [...starts, ...sequence.markers, ...beats, 0, total];
    const best = targets.reduce((a, b) => (Math.abs(f - a) <= Math.abs(f - b) ? a : b));
    return Math.abs(best - f) <= Math.min(8, total / 50) ? best : f;
  };

  function commitTarget(target: Target, n: number) {
    if (target === "start") onRange(clamp(n, 0, end - 1), end);
    else if (target === "end") onRange(start, clamp(n, start + 1, total));
    else onSeek(clamp(n, 0, total - 1));
  }

  function previewDragDOM(target: Target, n: number) {
    if (target === "frame") {
      const clamped = clamp(n, 0, total - 1);
      if (playheadRef.current) playheadRef.current.style.left = pct(clamped);
    } else if (target === "start") {
      const clamped = clamp(n, 0, end - 1);
      if (startHandleRef.current) startHandleRef.current.style.left = pct(clamped);
      if (winRef.current) {
        winRef.current.style.left = pct(clamped);
        winRef.current.style.width = pct(end - clamped);
      }
    } else {
      const clamped = clamp(n, start + 1, total);
      if (endHandleRef.current) endHandleRef.current.style.left = pct(clamped);
      if (winRef.current) winRef.current.style.width = pct(clamped - start);
    }
  }

  function frameFromDrop(e: DragEvent): number {
    const box = trackGridRef.current?.getBoundingClientRect();
    if (!box || box.width <= 0) return frame;
    const raw = Math.round(((e.clientX - box.left) / box.width) * total);
    return clamp(nearest(raw), 0, Math.max(0, total - 1));
  }

  function handleClipDrop(e: DragEvent, opts: { targetLayerId?: string; createNew?: boolean }) {
    const payload = parseClipPayload(e);
    setClipDropTarget(null);
    if (!payload) return;
    e.preventDefault();
    e.stopPropagation();
    const dropStart = frameFromDrop(e);
    const dropEnd = Math.min(total, dropStart + payload.duration);
    onDropClip?.({
      targetLayerId: opts.targetLayerId,
      createNew: opts.createNew,
      name: payload.name,
      sourceStart: payload.sourceStart,
      start: dropStart,
      end: Math.max(dropStart + 1, dropEnd),
      mediaId: payload.mediaId,
    });
  }

  function handleClipDragOver(e: DragEvent, targetKey: string) {
    if (!e.dataTransfer.types.includes(CLIP_DRAG_MIME)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
    if (clipDropTarget !== targetKey) setClipDropTarget(targetKey);
  }

  function commitRename(layerId: string) {
    const next = renameDraft.trim();
    setRenamingId(null);
    if (next) onRenameLayer?.(layerId, next);
  }

  function handleSlider(
    target: Target,
    name: string,
    value: number,
    min: number,
    max: number,
    ref: React.RefObject<HTMLDivElement>,
  ) {
    const onKeyDown = (e: KeyboardEvent) => {
      const step = e.shiftKey ? FPS : 1;
      const next: Record<string, number> = {
        ArrowRight: value + step,
        ArrowLeft: value - step,
        Home: min,
        End: max,
      };
      if (!Object.prototype.hasOwnProperty.call(next, e.key)) return;
      e.preventDefault();
      commitTarget(target, next[e.key]);
    };
    return (
      <div
        ref={ref}
        role="slider"
        tabIndex={0}
        className={target === "frame" ? "lv-now" : "lv-hd"}
        aria-label={name}
        aria-valuetext={timecode(value)}
        aria-valuenow={value}
        aria-valuemin={min}
        aria-valuemax={max}
        onKeyDown={onKeyDown}
        data-handle={target}
        style={{ left: pct(value) }}
      />
    );
  }

  const firstTextId = textLayers[0]?.id;
  const firstSoundId = soundLayers[0]?.id;

  const renderLayerLabel = (layer: TimelineLayer) => {
    const isRenaming = renamingId === layer.id;
    const isBasePicture = layer.kind === "picture" && Boolean(layer.base);
    const showPlus =
      isBasePicture || layer.id === firstTextId || layer.id === firstSoundId;
    const plusLabel =
      layer.kind === "picture"
        ? "Add picture layer"
        : layer.kind === "text"
          ? "Add text layer"
          : "Add sound layer";
    const removable = canRemoveLayer(effectiveStack, layer.id);
    const isInactive =
      layer.kind === "sound"
        ? !isSoundLayerAudible(soundLayers, layer.id)
        : Boolean(layer.hidden);
    const canDropOrder =
      draggingLayer !== null &&
      draggingLayer.kind === layer.kind &&
      draggingLayer.id !== layer.id &&
      !isBasePicture;

    return (
      <div
        key={layer.id}
        className="lv-lab-row"
        data-layer-id={layer.id}
        data-kind={layer.kind}
        data-selected={selectedLayerId === layer.id || undefined}
        data-muted={isInactive || undefined}
        data-drop-order={dropTargetLayerId === layer.id ? "true" : undefined}
        draggable={!isRenaming && !isBasePicture}
        onDragStart={(e) => {
          if (isRenaming || isBasePicture) return;
          setDraggingLayer({ id: layer.id, kind: layer.kind });
          e.dataTransfer.setData(LAYER_DRAG_MIME, JSON.stringify({ id: layer.id, kind: layer.kind }));
          e.dataTransfer.effectAllowed = "move";
        }}
        onDragOver={(e) => {
          if (e.dataTransfer.types.includes(CLIP_DRAG_MIME) && layer.kind === "picture") {
            handleClipDragOver(e, isBasePicture ? "new-picture" : layer.id);
            return;
          }
          if (!canDropOrder) return;
          e.preventDefault();
          e.dataTransfer.dropEffect = "move";
          if (dropTargetLayerId !== layer.id) setDropTargetLayerId(layer.id);
        }}
        onDragLeave={() => {
          if (dropTargetLayerId === layer.id) setDropTargetLayerId(null);
          if (clipDropTarget === layer.id || clipDropTarget === "new-picture") setClipDropTarget(null);
        }}
        onDrop={(e) => {
          if (e.dataTransfer.types.includes(CLIP_DRAG_MIME) && layer.kind === "picture") {
            handleClipDrop(e, isBasePicture ? { createNew: true } : { targetLayerId: layer.id });
            return;
          }
          setDropTargetLayerId(null);
          setDraggingLayer(null);
          let sourceId = draggingLayer?.id;
          let sourceKind = draggingLayer?.kind;
          if (!sourceId) {
            try {
              const raw = e.dataTransfer.getData(LAYER_DRAG_MIME);
              const parsed = raw ? (JSON.parse(raw) as { id?: string; kind?: LayerKind }) : null;
              sourceId = parsed?.id;
              sourceKind = parsed?.kind;
            } catch {
              /* ignore */
            }
          }
          if (sourceId && sourceKind === layer.kind && sourceId !== layer.id && !isBasePicture) {
            e.preventDefault();
            onReorderLayer?.(sourceId, layer.id);
          }
        }}
        onDragEnd={() => {
          setDraggingLayer(null);
          setDropTargetLayerId(null);
        }}
      >
        {isRenaming ? (
          <Input bare
            type="text"
            className="lv-lab-input"
            aria-label={`Rename ${layer.name}`}
            autoFocus
            maxLength={48}
            value={renameDraft}
            onChange={(e) => setRenameDraft(e.target.value)}
            onBlur={() => commitRename(layer.id)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                commitRename(layer.id);
              } else if (e.key === "Escape") {
                e.preventDefault();
                setRenamingId(null);
              }
            }}
          />
        ) : (
          <button
            type="button"
            className="lv-lab-name"
            title={`${layer.name} · double-click to rename`}
            onClick={() => onSelectLayer?.(layer)}
            onDoubleClick={() => {
              setRenamingId(layer.id);
              setRenameDraft(layer.name);
            }}
          >
            {layer.name}
          </button>
        )}

        <span className="lv-lab-acts">
          {showPlus && (
            <button
              type="button"
              className="lv-lab-btn lv-lab-plus"
              aria-label={plusLabel}
              title={plusLabel}
              onClick={(e) => {
                e.stopPropagation();
                onAddLayer?.(layer.kind);
              }}
            >
              <Plus size={12} aria-hidden="true" />
            </button>
          )}
          {layer.kind === "sound" ? (
            <button
              type="button"
              className="lv-lab-btn lv-lab-vis"
              data-active={layer.muted ? "true" : undefined}
              aria-label={layer.muted ? `Unmute ${layer.name}` : `Mute ${layer.name}`}
              aria-pressed={Boolean(layer.muted)}
              title={layer.muted ? `Unmute ${layer.name}` : `Mute ${layer.name}`}
              onClick={(e) => {
                e.stopPropagation();
                onToggleLayerMuted?.(layer.id);
              }}
            >
              {layer.muted ? <VolumeX size={12} aria-hidden="true" /> : <Volume2 size={12} aria-hidden="true" />}
            </button>
          ) : (
            <button
              type="button"
              className="lv-lab-btn lv-lab-vis"
              data-active={layer.hidden ? "true" : undefined}
              aria-label={layer.hidden ? `Show ${layer.name}` : `Hide ${layer.name}`}
              aria-pressed={Boolean(layer.hidden)}
              title={layer.hidden ? `Show ${layer.name}` : `Hide ${layer.name}`}
              onClick={(e) => {
                e.stopPropagation();
                onToggleLayerHidden?.(layer.id);
              }}
            >
              {layer.hidden ? <EyeOff size={12} aria-hidden="true" /> : <Eye size={12} aria-hidden="true" />}
            </button>
          )}
          {removable && (
            <button
              type="button"
              className="lv-lab-btn lv-lab-del"
              aria-label={`Remove ${layer.name}`}
              title={`Remove ${layer.name}`}
              onClick={(e) => {
                e.stopPropagation();
                onRequestRemoveLayer?.(layer);
              }}
            >
              <X size={12} aria-hidden="true" />
            </button>
          )}
        </span>
      </div>
    );
  };

  const renderLayerLane = (layer: TimelineLayer) => {
    if (layer.kind === "picture" && layer.base) {
      return (
        <div
          key={layer.id}
          className="lv-tl-lane lv-lane-no lv-video-lane"
          data-track="Video"
          data-layer-id={layer.id}
          data-muted={layer.hidden || undefined}
          data-clip-drop={clipDropTarget === "new-picture" ? "true" : undefined}
          onDragOver={(e) => handleClipDragOver(e, "new-picture")}
          onDragLeave={() => {
            if (clipDropTarget === "new-picture") setClipDropTarget(null);
          }}
          onDrop={(e) => handleClipDrop(e, { createNew: true })}
        >
          {sequence.clips.map((c) => {
            const clipStart = indexOfSource(sequence, c.start);
            const videoSrc = sourceUrl ?? (sample ? sampleSource : undefined);
            return (
              <span
                key={c.start}
                className="lv-shot"
                style={{
                  left: `calc(${pct(clipStart)} + 1px)`,
                  width: `calc(${pct(c.end - c.start)} - 2px)`,
                }}
                title={timecode(c.start)}
              >
                {videoSrc ? (
                  <ClipThumb
                    url={videoSrc}
                    seconds={(c.start + (c.end - c.start) / 2) / FPS}
                    label={timecode(c.start)}
                    fallbackSource={sample ? c.start : undefined}
                  />
                ) : (
                  "Clip"
                )}
              </span>
            );
          })}
        </div>
      );
    }
    if (layer.kind === "picture") {
      const clips = effectiveStack.pictureClips.filter((c) => c.layerId === layer.id);
      return (
        <div
          key={layer.id}
          className="lv-tl-lane lv-pic-overlay-lane"
          data-track={layer.name}
          data-layer-id={layer.id}
          data-muted={layer.hidden || undefined}
          data-clip-drop={clipDropTarget === layer.id ? "true" : undefined}
          onDragOver={(e) => handleClipDragOver(e, layer.id)}
          onDragLeave={() => {
            if (clipDropTarget === layer.id) setClipDropTarget(null);
          }}
          onDrop={(e) => handleClipDrop(e, { targetLayerId: layer.id })}
        >
          {clips.map((clip) => (
            <span
              key={clip.id}
              className="lv-bit lv-pic-bit"
              style={{ left: pct(clip.start), width: pct(Math.max(1, clip.end - clip.start)) }}
              title={`${clip.name} (${shortTime(clip.start)}–${shortTime(clip.end)})`}
            >
              {clip.name}
            </span>
          ))}
        </div>
      );
    }

    if (layer.kind === "text") {
      const clips = effectiveStack.textClips.filter((c) => c.layerId === layer.id);
      const isBaseText = Boolean(layer.base);
      return (
        <div
          key={layer.id}
          className="lv-tl-lane"
          data-track={isBaseText ? "Captions" : layer.name}
          data-layer-id={layer.id}
          data-muted={layer.hidden || undefined}
        >
          {isBaseText &&
            captions.map((c, i) => (
              <span
                key={`cap-${i}`}
                className="lv-bit"
                style={{ left: pct(c.start), width: pct(Math.max(1, c.end - c.start)) }}
              >
                {c.text}
              </span>
            ))}
          {clips.map((c) => (
            <span
              key={c.id}
              className="lv-bit"
              style={{ left: pct(c.start), width: pct(Math.max(1, c.end - c.start)) }}
            >
              {c.text}
            </span>
          ))}
        </div>
      );
    }

    // Sound layer
    const legacyLane = layer.legacyTrack ? stems?.[layer.legacyTrack] : undefined;
    const mediaName = layer.media?.name ?? legacyLane?.name;
    const peaks = stemPeaks?.[layer.id] ?? (layer.legacyTrack ? stemPeaks?.[layer.legacyTrack] : undefined);
    const muted = !isSoundLayerAudible(soundLayers, layer.id) || Boolean(legacyLane?.muted);
    const clipsOnLane = soundClipsOnLayer(effectiveStack, layer.id);

    const handleSoundDragOver = (e: DragEvent) => {
      if (!e.dataTransfer.types.includes(SOUND_DRAG_MIME)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
      setSoundDropTarget(layer.id);
    };
    const handleSoundDrop = (e: DragEvent) => {
      const payload = parseSoundPayload(e);
      setSoundDropTarget(null);
      if (!payload || !onDropSound) return;
      e.preventDefault();
      const box = trackGridRef.current?.getBoundingClientRect();
      const atFrame =
        box && box.width > 0
          ? clamp(Math.round(((e.clientX - box.left) / box.width) * total), 0, Math.max(0, total - MIN_SOUND_CLIP_FRAMES))
          : frame;
      onDropSound({
        layerId: layer.id,
        mediaId: payload.mediaId,
        name: payload.name,
        durationSec: payload.durationSec,
        atFrame,
      });
    };

    const startSoundDrag = (
      e: PointerEvent<HTMLElement>,
      clip: SoundClip,
      mode: "move" | "start" | "end" | "fadeIn" | "fadeOut",
    ) => {
      if (e.button !== 0 || soundDrag.current) return;
      e.stopPropagation();
      e.preventDefault();
      const grid = trackGridRef.current;
      const box = grid?.getBoundingClientRect();
      if (!box) return;
      const startF = Math.round(((e.clientX - box.left) / Math.max(1, box.width)) * total);
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        /* jsdom */
      }
      soundDrag.current = {
        pointerId: e.pointerId,
        mode,
        original: clip,
        latest: clip,
        startX: e.clientX,
        startFrame: startF,
        boxLeft: box.left,
        boxWidth: Math.max(1, box.width),
        moved: false,
      };
      onSelectSoundClip?.(clip);
    };

    const moveSoundDrag = (e: PointerEvent<HTMLElement>) => {
      const d = soundDrag.current;
      if (!d || d.pointerId !== e.pointerId) return;
      e.stopPropagation();
      if (Math.abs(e.clientX - d.startX) > 2) d.moved = true;
      if (!d.moved) return;
      const curF = Math.round(((e.clientX - d.boxLeft) / d.boxWidth) * total);
      const deltaFrames = curF - d.startFrame;
      const orig = d.original;
      const others = clipsOnLane.filter((c) => c.id !== orig.id);
      const prev = [...others].reverse().find((c) => c.end <= orig.start);
      const next = others.find((c) => c.start >= orig.end);
      const snapSound = (val: number) => {
        if (!snap) return val;
        const targets = [
          0,
          total,
          frame,
          ...starts,
          ...sequence.markers,
          ...beats,
          ...others.flatMap((c) => [c.start, c.end]),
        ];
        const best = targets.reduce((a, b) => (Math.abs(val - a) <= Math.abs(val - b) ? a : b));
        return Math.abs(best - val) <= Math.min(8, total / 50) ? best : val;
      };

      let updated: SoundClip = orig;
      if (d.mode === "move") {
        const len = orig.end - orig.start;
        const minS = prev ? prev.end : 0;
        const maxS = (next ? next.start : total) - len;
        const s = clamp(snapSound(orig.start + deltaFrames), minS, Math.max(minS, maxS));
        updated = { ...orig, start: s, end: s + len };
      } else if (d.mode === "start") {
        const minS = Math.max(prev ? prev.end : 0, orig.start - orig.sourceStart);
        const maxS = orig.end - MIN_SOUND_CLIP_FRAMES;
        const s = clamp(snapSound(orig.start + deltaFrames), minS, Math.max(minS, maxS));
        const fades = clampSoundClipFades(orig.end - s, orig.fadeIn, orig.fadeOut);
        updated = { ...orig, start: s, sourceStart: Math.max(0, orig.sourceStart + (s - orig.start)), ...fades };
      } else if (d.mode === "end") {
        const maxSrc =
          orig.sourceDuration && orig.sourceDuration > 0
            ? orig.start + Math.max(MIN_SOUND_CLIP_FRAMES, orig.sourceDuration - orig.sourceStart)
            : total;
        const maxE = Math.min(total, next ? next.start : total, maxSrc);
        const minE = orig.start + MIN_SOUND_CLIP_FRAMES;
        const endF = clamp(snapSound(orig.end + deltaFrames), minE, Math.max(minE, maxE));
        const fades = clampSoundClipFades(endF - orig.start, orig.fadeIn, orig.fadeOut);
        updated = { ...orig, end: endF, ...fades };
      } else if (d.mode === "fadeIn") {
        const fades = clampSoundClipFades(orig.end - orig.start, orig.fadeIn + deltaFrames / FPS, orig.fadeOut);
        updated = { ...orig, ...fades };
      } else {
        const fades = clampSoundClipFades(orig.end - orig.start, orig.fadeIn, orig.fadeOut - deltaFrames / FPS);
        updated = { ...orig, ...fades };
      }
      d.latest = updated;
      setSoundPreview(updated);
    };

    const finishSoundDrag = (e: PointerEvent<HTMLElement>) => {
      const d = soundDrag.current;
      if (!d || d.pointerId !== e.pointerId) return;
      e.stopPropagation();
      soundDrag.current = undefined;
      setSoundPreview(null);
      if (!d.moved) return;
      const fin = d.latest;
      if (d.mode === "move") onMoveSoundClip?.(fin.id, fin.start);
      else if (d.mode === "start") onTrimSoundClipStart?.(fin.id, fin.start);
      else if (d.mode === "end") onTrimSoundClipEnd?.(fin.id, fin.end);
      else if (d.mode === "fadeIn") onSetSoundClipFades?.(fin.id, { fadeIn: fin.fadeIn });
      else onSetSoundClipFades?.(fin.id, { fadeOut: fin.fadeOut });
    };

    return (
      <div
        key={layer.id}
        className={clipsOnLane.length > 0 || mediaName ? "lv-tl-lane lv-wave-lane" : "lv-tl-lane"}
        data-track={layer.legacyTrack ?? layer.name}
        data-layer-id={layer.id}
        data-muted={muted || undefined}
        data-sound-drop={soundDropTarget === layer.id ? "true" : undefined}
        onDragOver={handleSoundDragOver}
        onDragLeave={() => {
          if (soundDropTarget === layer.id) setSoundDropTarget(null);
        }}
        onDrop={handleSoundDrop}
      >
        {clipsOnLane.length > 0
          ? clipsOnLane.map((rawClip) => {
              const clip = soundPreview && soundPreview.id === rawClip.id ? soundPreview : rawClip;
              const durSec = Math.max(0.05, (clip.end - clip.start) / FPS);
              const fiPct = Math.min(100, (clip.fadeIn / durSec) * 100);
              const foPct = Math.min(100, (clip.fadeOut / durSec) * 100);
              const isSelected = clip.id === selectedSoundClipId;
              const clipPeaks = stemPeaks?.[clip.mediaId] ?? peaks;
              return (
                <div
                  key={clip.id}
                  className="lv-snd-clip"
                  data-sound-clip-id={clip.id}
                  aria-current={isSelected || undefined}
                  aria-label={`${clip.name} on ${layer.name}`}
                  style={
                    {
                      left: pct(clip.start),
                      width: pct(Math.max(1, clip.end - clip.start)),
                      "--lv-fi": `${fiPct.toFixed(2)}%`,
                      "--lv-fo": `${foPct.toFixed(2)}%`,
                    } as React.CSSProperties
                  }
                  onPointerDown={(e) => startSoundDrag(e, rawClip, "move")}
                  onPointerMove={moveSoundDrag}
                  onPointerUp={finishSoundDrag}
                  onLostPointerCapture={finishSoundDrag}
                >
                  <SoundClipWaveform clip={clip} peaks={clipPeaks} />
                  <b className="lv-snd-name">{clip.name}</b>
                  <span
                    className="lv-snd-edge lv-snd-edge-a"
                    role="slider"
                    aria-label={`Trim start of ${clip.name}`}
                    aria-valuemin={0}
                    aria-valuemax={clip.end - MIN_SOUND_CLIP_FRAMES}
                    aria-valuenow={clip.start}
                    data-snd-handle="start"
                    onPointerDown={(e) => startSoundDrag(e, rawClip, "start")}
                    onPointerMove={moveSoundDrag}
                    onPointerUp={finishSoundDrag}
                    onLostPointerCapture={finishSoundDrag}
                  />
                  <span
                    className="lv-snd-edge lv-snd-edge-b"
                    role="slider"
                    aria-label={`Trim end of ${clip.name}`}
                    aria-valuemin={clip.start + MIN_SOUND_CLIP_FRAMES}
                    aria-valuemax={total}
                    aria-valuenow={clip.end}
                    data-snd-handle="end"
                    onPointerDown={(e) => startSoundDrag(e, rawClip, "end")}
                    onPointerMove={moveSoundDrag}
                    onPointerUp={finishSoundDrag}
                    onLostPointerCapture={finishSoundDrag}
                  />
                  <span
                    className="lv-snd-fade lv-snd-fade-a"
                    role="slider"
                    aria-label={`Fade in of ${clip.name}`}
                    title={`Fade in (${clip.fadeIn.toFixed(1)} s)`}
                    aria-valuemin={0}
                    aria-valuemax={Math.round(durSec * 10) / 10}
                    aria-valuenow={clip.fadeIn}
                    data-snd-handle="fadeIn"
                    onPointerDown={(e) => startSoundDrag(e, rawClip, "fadeIn")}
                    onPointerMove={moveSoundDrag}
                    onPointerUp={finishSoundDrag}
                    onLostPointerCapture={finishSoundDrag}
                  />
                  <span
                    className="lv-snd-fade lv-snd-fade-b"
                    role="slider"
                    aria-label={`Fade out of ${clip.name}`}
                    title={`Fade out (${clip.fadeOut.toFixed(1)} s)`}
                    aria-valuemin={0}
                    aria-valuemax={Math.round(durSec * 10) / 10}
                    aria-valuenow={clip.fadeOut}
                    data-snd-handle="fadeOut"
                    onPointerDown={(e) => startSoundDrag(e, rawClip, "fadeOut")}
                    onPointerMove={moveSoundDrag}
                    onPointerUp={finishSoundDrag}
                    onLostPointerCapture={finishSoundDrag}
                  />
                </div>
              );
            })
          : mediaName && <StemWaveform label={layer.name} name={mediaName} peaks={peaks} />}
      </div>
    );
  };

  const rulerStops = zoom > 2 ? 12 : zoom > 1.4 ? 9 : 7;

  if (empty) {
    return (
      <section className="lv-low lv-low-empty" aria-label="Timeline">
        <div className="lv-tl lv-tl-empty">
          <div className="lv-tl-rule-only" aria-hidden="true">
            {Array.from({ length: 9 }, (_, i) => (
              <span key={i} className="lv-tick" style={{ left: `${(i / 8) * 100}%` }} />
            ))}
          </div>
        </div>
      </section>
    );
  }

  return (
    <section className="lv-low" aria-label="Timeline">
      <div className="lv-tools-bar">
        <button
          type="button"
          className="lv-tool"
          aria-label="Split"
          title={selectedSoundClip ? "Split this sound at the line" : "Split at the line"}
          disabled={
            locked ||
            (selectedSoundClip
              ? frame < selectedSoundClip.start + MIN_SPLIT_MARGIN_FRAMES ||
                frame > selectedSoundClip.end - MIN_SPLIT_MARGIN_FRAMES
              : starts.includes(frame))
          }
          onClick={() => {
            if (selectedSoundClip && onSplitSoundClip) {
              onSplitSoundClip(selectedSoundClip.id, frame);
            } else {
              onSequence(splitAt(sequence, frame));
            }
          }}
        >
          <SplitIcon size={16} />
        </button>
        <button
          type="button"
          className="lv-tool"
          aria-label="Trim to range"
          title="Keep only the chosen part"
          disabled={locked || Boolean(selectedSoundClip) || end - start === total}
          onClick={() => onSequence(trim(sequence, { start, end }, false))}
        >
          <TrimIcon size={16} />
        </button>
        <button
          type="button"
          className="lv-tool"
          aria-label={selectedSoundClip ? "Remove sound clip" : "Ripple delete"}
          title={selectedSoundClip ? "Take this sound out" : "Take the chosen part out"}
          disabled={locked || (!selectedSoundClip && end - start === total)}
          onClick={() => {
            if (selectedSoundClip && onRemoveSoundClip) {
              onRemoveSoundClip(selectedSoundClip.id);
            } else {
              onSequence(trim(sequence, { start, end }, true));
            }
          }}
        >
          <DeleteIcon size={16} />
        </button>
        <hr />
        <button
          type="button"
          className="lv-tool"
          aria-label="Transition"
          title="Blend two clips"
          disabled={locked}
          onClick={onTransition}
        >
          <BlendIcon size={16} />
        </button>
        <button
          type="button"
          className="lv-tool"
          aria-label="Marker"
          title="Set a mark"
          aria-pressed={markerAtFrame}
          disabled={locked}
          onClick={() =>
            onSequence({
              ...sequence,
              markers: markerAtFrame
                ? sequence.markers.filter((m) => m !== frame)
                : [...sequence.markers, frame].sort((a, b) => a - b),
            })
          }
        >
          <FlagIcon size={16} />
        </button>
        <button
          type="button"
          className="lv-tool"
          aria-label="Snap"
          title="Snap to edges and marks"
          aria-pressed={snap}
          onClick={() => onSnap(!snap)}
        >
          <SnapIcon size={16} />
        </button>

        <span className="lv-sel">
          {selectedSoundClip
            ? `Only the sound "${selectedSoundClip.name}"`
            : whole
              ? `${shortTime(total)} · ${FPS} fps`
              : `${shortTime(start)} to ${shortTime(end)} chosen`}
        </span>
        <span className="lv-g" />
        <label className="lv-zoom-wrap">
          <input
            type="range"
            min={1}
            max={4}
            step={0.1}
            value={zoom}
            aria-label="Timeline zoom"
            title="Closer"
            onChange={(e) => {
              const v = Number(e.target.value);
              trackGridRef.current?.style.setProperty("--lv-z", String(v));
              onZoom(v);
            }}
          />
        </label>
      </div>

      <div className="lv-tl" style={{ "--lv-rows": rowSizes } as React.CSSProperties}>
        <div className="lv-labs">
          <span className="lv-corner" />
          <span className="lv-lab-static">Changes</span>
          {orderedLayers.map(renderLayerLabel)}
        </div>

        <div className="lv-tl-wrap">
          <div
            ref={trackGridRef}
            className="lv-tr"
            style={{ "--lv-z": zoom } as React.CSSProperties}
            onPointerDown={(e: PointerEvent<HTMLDivElement>) => {
              if (e.button !== 0 || drag.current) return;
              if ((e.target as HTMLElement).closest(".lv-ask, .lv-snd-clip")) return;
              if (selectedSoundClipId) onSelectSoundClip?.(null);
              const target = ((e.target as HTMLElement).dataset.handle || "frame") as Target;
              const box = e.currentTarget.getBoundingClientRect();
              const pos = Math.round(((e.clientX - box.left) / Math.max(1, box.width)) * total);
              try {
                e.currentTarget.setPointerCapture(e.pointerId);
              } catch {
                /* jsdom */
              }
              const offset = target === "frame" ? 0 : pos - (target === "start" ? start : end);
              const val = nearest(pos - offset);
              drag.current = {
                id: e.pointerId,
                target,
                offset,
                lastValue: val,
                boxLeft: box.left,
                boxWidth: Math.max(1, box.width),
              };
              if (target === "frame") {
                previewDragDOM(target, val);
                commitTarget(target, val);
              }
            }}
            onPointerMove={(e: PointerEvent<HTMLDivElement>) => {
              const d = drag.current;
              if (!d || d.id !== e.pointerId) return;
              const pos = Math.round(((e.clientX - d.boxLeft) / d.boxWidth) * total);
              const val = nearest(pos - d.offset);
              d.lastValue = val;
              previewDragDOM(d.target, val);
              if (d.target === "frame") commitTarget("frame", val);
            }}
            onPointerUp={(e: PointerEvent<HTMLDivElement>) => {
              const d = drag.current;
              if (!d || d.id !== e.pointerId) return;
              drag.current = undefined;
              commitTarget(d.target, d.lastValue);
            }}
            onLostPointerCapture={() => {
              const d = drag.current;
              if (!d) return;
              drag.current = undefined;
              commitTarget(d.target, d.lastValue);
            }}
          >
            <div className="lv-tl-lane lv-lane-no lv-rule">
              {Array.from({ length: rulerStops }, (_, i) => {
                const denom = rulerStops - 1;
                const t = Math.round((total * i) / denom);
                const label = total >= FPS * 4 ? shortClock(t) : timecode(t).slice(3);
                return (
                  <span key={i} style={{ left: `${(i / denom) * 100}%` }}>
                    {label}
                  </span>
                );
              })}
            </div>

            <div
              className="lv-tl-lane lv-lane-no"
              data-track="Changes"
              data-drop-new-picture="true"
              data-clip-drop={clipDropTarget === "above-picture" ? "true" : undefined}
              onDragOver={(e) => handleClipDragOver(e, "above-picture")}
              onDragLeave={() => {
                if (clipDropTarget === "above-picture") setClipDropTarget(null);
              }}
              onDrop={(e) => handleClipDrop(e, { createNew: true })}
            >
              {notes.map((note) => {
                const who = note.delivery?.agentName ?? note.agentName ?? defaultAgentName;
                return (
                  <button
                    key={note.id}
                    type="button"
                    className="lv-ask"
                    data-s={note.status}
                    aria-label={who ? `Change by ${who} (${note.status})` : `Change (${note.status})`}
                    aria-current={note.id === selectedNoteId || undefined}
                    title={note.body}
                    style={{ left: pct(note.start), width: pct(Math.max(1, note.end - note.start)) }}
                    onClick={() => onOpenNote(note)}
                  >
                    {who && <AgentFace name={who} seed={note.delivery?.agentId || who} />}
                    {note.status === "Done" ? (
                      <span className="lv-ask-label">
                        <TickIcon size={13} />
                      </span>
                    ) : note.status === "Ready" ? (
                      <span className="lv-ask-label">Ready</span>
                    ) : null}
                  </button>
                );
              })}
            </div>

            {orderedLayers.map(renderLayerLane)}

            {[...sequence.markers, ...beats].map((m, i) => (
              <i className="lv-flag" key={i} style={{ left: pct(m) }} aria-hidden="true" />
            ))}
            <div
              ref={winRef}
              className="lv-win"
              style={{ left: pct(start), width: pct(Math.max(1, end - start)) }}
              aria-hidden="true"
            />
            {handleSlider("start", "Range start", start, 0, end - 1, startHandleRef)}
            {handleSlider("end", "Range end", end, start + 1, total, endHandleRef)}
            {handleSlider("frame", "Playhead", frame, 0, total - 1, playheadRef)}
          </div>
        </div>
      </div>
    </section>
  );
}
