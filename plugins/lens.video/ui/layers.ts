import { FPS } from "./cut";
import {
  clampMasterDb,
  dbToLevelPct,
  defaultChannelStrip,
  sanitizeChannelStrip,
  type ChannelStrip,
} from "./mixer";
import type { Project } from "./Project";
import type { Stems, Track } from "./Stems";

export type LayerKind = "picture" | "text" | "sound";

export type SoundLayerMedia = {
  id: string;
  name: string;
};

export type SoundLibraryItem = {
  id: string;
  mediaId: string;
  name: string;
  durationSec: number;
  category?: string;
};

export type SoundClip = {
  id: string;
  layerId: string;
  mediaId: string;
  name: string;
  start: number;
  end: number;
  sourceStart: number;
  sourceDuration?: number;
  fadeIn: number;
  fadeOut: number;
  volume?: number;
};

export type TimelineLayer = {
  id: string;
  kind: LayerKind;
  name: string;
  base?: boolean;
  hidden?: boolean;
  muted?: boolean;
  solo?: boolean;
  level?: number;
  channel?: ChannelStrip;
  media?: SoundLayerMedia;
  legacyTrack?: Track;
};

export type PictureOverlayClip = {
  id: string;
  layerId: string;
  name: string;
  start: number;
  end: number;
  sourceStart: number;
  mediaId?: string;
  scale?: number;
};

export type TextLayerClip = {
  id: string;
  layerId: string;
  text: string;
  start: number;
  end: number;
  style?: "Quiet title" | "Lower third" | "Chapter";
};

export type LayerStack = {
  layers: TimelineLayer[];
  pictureClips: PictureOverlayClip[];
  textClips: TextLayerClip[];
  soundClips?: SoundClip[];
  masterDb?: number;
};

export const MIN_SOUND_CLIP_FRAMES = 12;
export const MIN_SPLIT_MARGIN_FRAMES = 6;

export const BASE_PICTURE_LAYER_ID = "picture-base";
export const BASE_TEXT_LAYER_ID = "titles-base";
export const LEGACY_SOUND_IDS: Readonly<Record<Track, string>> = {
  Voice: "sound-voice",
  Music: "sound-music",
  Effects: "sound-effects",
};

const MAX_LAYER_NAME = 48;

export function defaultLayerStack(stems?: Stems): LayerStack {
  const soundLayers: TimelineLayer[] = (["Voice", "Music", "Effects"] as const).map((track) => {
    const legacy = stems?.[track];
    return {
      id: LEGACY_SOUND_IDS[track],
      kind: "sound",
      name: track,
      base: track === "Voice",
      muted: Boolean(legacy?.muted),
      level: legacy?.level ?? 100,
      ...(legacy ? { media: { id: legacy.id, name: legacy.name } } : {}),
      legacyTrack: track,
    };
  });
  return {
    layers: [
      { id: BASE_PICTURE_LAYER_ID, kind: "picture", name: "Picture", base: true, hidden: false },
      { id: BASE_TEXT_LAYER_ID, kind: "text", name: "Titles", base: true, hidden: false },
      ...soundLayers,
    ],
    pictureClips: [],
    textClips: [],
    soundClips: [],
  };
}

export function resolveLayerStack(project: Pick<Project, "layers" | "stems">): LayerStack {
  if (!project.layers || !Array.isArray(project.layers.layers) || project.layers.layers.length === 0) {
    return defaultLayerStack(project.stems);
  }
  const seen = new Set<string>();
  const layers: TimelineLayer[] = [];
  for (const raw of project.layers.layers) {
    if (!raw || typeof raw.id !== "string" || !raw.id || seen.has(raw.id)) continue;
    if (raw.kind !== "picture" && raw.kind !== "text" && raw.kind !== "sound") continue;
    seen.add(raw.id);
    const legacy = raw.legacyTrack ? project.stems?.[raw.legacyTrack] : undefined;
    const resolvedLevel = raw.kind === "sound" ? clampLevel(raw.level ?? legacy?.level ?? 100) : undefined;
    layers.push({
      ...raw,
      name: (raw.name || "").trim().slice(0, MAX_LAYER_NAME) || defaultPrefix(raw.kind),
      level: resolvedLevel,
      muted: raw.kind === "sound" ? Boolean(raw.muted ?? legacy?.muted) : undefined,
      solo: raw.kind === "sound" ? Boolean(raw.solo) : undefined,
      channel:
        raw.kind === "sound" && raw.channel
          ? sanitizeChannelStrip(raw.channel, resolvedLevel)
          : undefined,
      hidden: raw.kind !== "sound" ? Boolean(raw.hidden) : undefined,
      media: raw.media ?? (legacy ? { id: legacy.id, name: legacy.name } : undefined),
    });
  }
  if (!layers.some((l) => l.kind === "picture")) {
    layers.unshift({ id: BASE_PICTURE_LAYER_ID, kind: "picture", name: "Picture", base: true, hidden: false });
  }
  if (!layers.some((l) => l.kind === "text")) {
    layers.push({ id: BASE_TEXT_LAYER_ID, kind: "text", name: "Titles", base: true, hidden: false });
  }
  if (!layers.some((l) => l.kind === "sound")) {
    layers.push({
      id: LEGACY_SOUND_IDS.Voice,
      kind: "sound",
      name: "Voice",
      base: true,
      muted: false,
      level: 100,
      legacyTrack: "Voice",
    });
  }
  const validIds = new Set(layers.map((l) => l.id));
  const soundLayerIds = new Set(layers.filter((l) => l.kind === "sound").map((l) => l.id));
  const pictureClips = Array.isArray(project.layers.pictureClips)
    ? project.layers.pictureClips.filter((c) => c && validIds.has(c.layerId) && c.end > c.start)
    : [];
  const textClips = Array.isArray(project.layers.textClips)
    ? project.layers.textClips.filter((c) => c && validIds.has(c.layerId) && c.end > c.start)
    : [];
  const rawSoundClips = Array.isArray(project.layers.soundClips) ? project.layers.soundClips : [];
  const soundClips: SoundClip[] = [];
  const byLayer = new Map<string, SoundClip[]>();
  for (const raw of rawSoundClips) {
    if (
      !raw ||
      typeof raw.id !== "string" ||
      !raw.id ||
      !soundLayerIds.has(raw.layerId) ||
      typeof raw.mediaId !== "string" ||
      !raw.mediaId
    ) {
      continue;
    }
    const start = Math.max(0, Math.round(raw.start));
    const end = Math.round(raw.end);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;
    const sourceStart = Math.max(0, Math.round(raw.sourceStart ?? 0));
    const sourceDuration =
      typeof raw.sourceDuration === "number" && Number.isFinite(raw.sourceDuration) && raw.sourceDuration > 0
        ? Math.round(raw.sourceDuration)
        : undefined;
    const { fadeIn, fadeOut } = clampSoundClipFades(end - start, raw.fadeIn ?? 0, raw.fadeOut ?? 0);
    const volume = clampClipVolume(raw.volume ?? 100);
    const clean: SoundClip = {
      id: raw.id,
      layerId: raw.layerId,
      mediaId: raw.mediaId,
      name: (raw.name || "Sound").trim().slice(0, MAX_LAYER_NAME) || "Sound",
      start,
      end,
      sourceStart,
      ...(sourceDuration !== undefined ? { sourceDuration } : {}),
      fadeIn,
      fadeOut,
      volume,
    };
    const list = byLayer.get(clean.layerId) ?? [];
    list.push(clean);
    byLayer.set(clean.layerId, list);
  }
  for (const list of byLayer.values()) {
    list.sort((a, b) => a.start - b.start || a.end - b.end);
    let cursor = 0;
    for (const item of list) {
      if (item.start < cursor) continue;
      soundClips.push(item);
      cursor = item.end;
    }
  }
  const masterDb =
    project.layers.masterDb !== undefined ? clampMasterDb(project.layers.masterDb) : undefined;
  return {
    layers,
    pictureClips,
    textClips,
    soundClips,
    ...(masterDb !== undefined ? { masterDb } : {}),
  };
}

function defaultPrefix(kind: LayerKind): string {
  if (kind === "picture") return "Picture";
  if (kind === "text") return "Titles";
  return "Sound";
}

function clampLevel(n: number): number {
  if (!Number.isFinite(n)) return 100;
  return Math.max(0, Math.min(100, Math.round(n)));
}

function clampClipVolume(n: number): number {
  if (!Number.isFinite(n)) return 100;
  return Math.max(0, Math.min(150, Math.round(n)));
}

export function clampSoundClipFades(
  durationFrames: number,
  fadeIn: number,
  fadeOut: number,
): { fadeIn: number; fadeOut: number } {
  const maxTotal = Math.max(0, durationFrames / FPS - 0.05);
  let fi = Number.isFinite(fadeIn) ? Math.max(0, fadeIn) : 0;
  let fo = Number.isFinite(fadeOut) ? Math.max(0, fadeOut) : 0;
  if (fi + fo > maxTotal) {
    if (fi > maxTotal) {
      fi = maxTotal;
      fo = 0;
    } else {
      fo = Math.max(0, maxTotal - fi);
    }
  }
  return {
    fadeIn: Math.round(fi * 100) / 100,
    fadeOut: Math.round(fo * 100) / 100,
  };
}

export function soundClipEnvelope(clip: Pick<SoundClip, "start" | "end" | "fadeIn" | "fadeOut">, timelineSec: number): number {
  const a = clip.start / FPS;
  const b = clip.end / FPS;
  if (timelineSec < a || timelineSec >= b) return 0;
  const inGain = clip.fadeIn > 0.001 ? Math.min(1, (timelineSec - a) / clip.fadeIn) : 1;
  const outGain = clip.fadeOut > 0.001 ? Math.min(1, (b - timelineSec) / clip.fadeOut) : 1;
  return Math.max(0, Math.min(1, inGain, outGain));
}

export function soundClipsOnLayer(stack: LayerStack, layerId: string): SoundClip[] {
  return (stack.soundClips ?? [])
    .filter((c) => c.layerId === layerId)
    .sort((a, b) => a.start - b.start || a.end - b.end);
}

/**
 * Places a sound clip on `layerId` near `atFrame` without ever overlapping an
 * existing clip on that layer. If `atFrame` falls inside an existing clip, the
 * new clip slides to the first free slot after it and fits within the remaining
 * gap before the next clip or `timelineTotal`.
 */
export function placeSoundClip(
  stack: LayerStack,
  input: {
    layerId: string;
    mediaId: string;
    name: string;
    atFrame: number;
    durationFrames: number;
    sourceStart?: number;
    sourceDuration?: number;
    fadeIn?: number;
    fadeOut?: number;
    volume?: number;
    timelineTotal: number;
  },
): { stack: LayerStack; clip: SoundClip } | null {
  const targetLayer = stack.layers.find((l) => l.id === input.layerId && l.kind === "sound");
  if (!targetLayer) return null;
  const limit = Math.max(MIN_SOUND_CLIP_FRAMES, Math.round(input.timelineTotal));
  const desiredLen = Math.max(MIN_SOUND_CLIP_FRAMES, Math.round(input.durationFrames));
  const existing = soundClipsOnLayer(stack, input.layerId);

  let start = Math.max(0, Math.min(limit - MIN_SOUND_CLIP_FRAMES, Math.round(input.atFrame)));
  // Advance past any clip covering `start` or leaving less than MIN_SOUND_CLIP_FRAMES before it.
  for (const clip of existing) {
    if (clip.end <= start) continue;
    if (start >= clip.start || clip.start - start < MIN_SOUND_CLIP_FRAMES) {
      start = Math.max(start, clip.end);
    } else {
      break;
    }
  }
  const nextClip = existing.find((c) => c.start >= start);
  const gapEnd = Math.min(limit, nextClip ? nextClip.start : limit);
  if (gapEnd - start < MIN_SOUND_CLIP_FRAMES) return null;

  const end = Math.min(gapEnd, start + desiredLen);
  const { fadeIn, fadeOut } = clampSoundClipFades(end - start, input.fadeIn ?? 0, input.fadeOut ?? 0.3);
  const clip: SoundClip = {
    id: `snd-${crypto.randomUUID().replace(/-/g, "").slice(0, 10)}`,
    layerId: input.layerId,
    mediaId: input.mediaId,
    name: input.name.trim().slice(0, MAX_LAYER_NAME) || "Sound",
    start,
    end,
    sourceStart: Math.max(0, Math.round(input.sourceStart ?? 0)),
    ...(input.sourceDuration && input.sourceDuration > 0
      ? { sourceDuration: Math.round(input.sourceDuration) }
      : {}),
    fadeIn,
    fadeOut,
    volume: clampClipVolume(input.volume ?? 100),
  };
  const nextClips = [...(stack.soundClips ?? []), clip].sort((a, b) => a.start - b.start);
  return {
    stack: { ...stack, soundClips: nextClips },
    clip,
  };
}

export function moveSoundClip(
  stack: LayerStack,
  clipId: string,
  targetStart: number,
  timelineTotal: number,
  targetLayerId?: string,
): LayerStack {
  const clips = stack.soundClips ?? [];
  const clip = clips.find((c) => c.id === clipId);
  if (!clip) return stack;
  const layerId = targetLayerId ?? clip.layerId;
  const targetLayer = stack.layers.find((l) => l.id === layerId && l.kind === "sound");
  if (!targetLayer) return stack;
  const len = clip.end - clip.start;
  const limit = Math.max(len, Math.round(timelineTotal));
  const desired = Math.max(0, Math.min(limit - len, Math.round(targetStart)));
  const others = clips
    .filter((c) => c.layerId === layerId && c.id !== clipId)
    .sort((a, b) => a.start - b.start);

  let nextStart: number | null = null;
  if (layerId === clip.layerId) {
    // Clamp strictly between immediate left and right neighbors so clips never jump over or overlap.
    const prev = [...others].reverse().find((c) => c.end <= clip.start);
    const next = others.find((c) => c.start >= clip.end);
    const minStart = prev ? prev.end : 0;
    const maxStart = (next ? next.start : limit) - len;
    if (maxStart < minStart) return stack;
    nextStart = Math.max(minStart, Math.min(maxStart, desired));
  } else {
    // Moving to another sound layer: accept desired position if free, else nearest fitting gap.
    const overlaps = others.some((c) => desired < c.end && desired + len > c.start);
    if (!overlaps) {
      nextStart = desired;
    } else {
      const gaps: Array<[number, number]> = [];
      let cursor = 0;
      for (const other of others) {
        if (other.start - cursor >= len) gaps.push([cursor, other.start - len]);
        cursor = Math.max(cursor, other.end);
      }
      if (limit - cursor >= len) gaps.push([cursor, limit - len]);
      if (!gaps.length) return stack;
      let best = gaps[0]![0];
      let bestDist = Infinity;
      for (const [lo, hi] of gaps) {
        const clamped = Math.max(lo, Math.min(hi, desired));
        const dist = Math.abs(clamped - desired);
        if (dist < bestDist) {
          bestDist = dist;
          best = clamped;
        }
      }
      nextStart = best;
    }
  }

  if (nextStart === null || (nextStart === clip.start && layerId === clip.layerId)) return stack;
  const updated: SoundClip = { ...clip, layerId, start: nextStart, end: nextStart + len };
  return {
    ...stack,
    soundClips: clips.map((c) => (c.id === clipId ? updated : c)),
  };
}

export function trimSoundClipStart(stack: LayerStack, clipId: string, nextStart: number): LayerStack {
  const clips = stack.soundClips ?? [];
  const clip = clips.find((c) => c.id === clipId);
  if (!clip) return stack;
  const others = clips
    .filter((c) => c.layerId === clip.layerId && c.id !== clipId)
    .sort((a, b) => a.start - b.start);
  const prev = [...others].reverse().find((c) => c.end <= clip.start);
  const minByNeighbor = prev ? prev.end : 0;
  const minBySource = Math.max(0, clip.start - clip.sourceStart);
  const minStart = Math.max(minByNeighbor, minBySource);
  const maxStart = clip.end - MIN_SOUND_CLIP_FRAMES;
  if (maxStart < minStart) return stack;
  const clampedStart = Math.max(minStart, Math.min(maxStart, Math.round(nextStart)));
  if (clampedStart === clip.start) return stack;
  const delta = clampedStart - clip.start;
  const { fadeIn, fadeOut } = clampSoundClipFades(clip.end - clampedStart, clip.fadeIn, clip.fadeOut);
  const updated: SoundClip = {
    ...clip,
    start: clampedStart,
    sourceStart: Math.max(0, clip.sourceStart + delta),
    fadeIn,
    fadeOut,
  };
  return {
    ...stack,
    soundClips: clips.map((c) => (c.id === clipId ? updated : c)),
  };
}

export function trimSoundClipEnd(
  stack: LayerStack,
  clipId: string,
  nextEnd: number,
  timelineTotal: number,
): LayerStack {
  const clips = stack.soundClips ?? [];
  const clip = clips.find((c) => c.id === clipId);
  if (!clip) return stack;
  const others = clips
    .filter((c) => c.layerId === clip.layerId && c.id !== clipId)
    .sort((a, b) => a.start - b.start);
  const next = others.find((c) => c.start >= clip.end);
  const limit = Math.max(clip.end, Math.round(timelineTotal));
  const maxByNeighbor = next ? next.start : limit;
  const maxBySource =
    clip.sourceDuration && clip.sourceDuration > 0
      ? clip.start + Math.max(MIN_SOUND_CLIP_FRAMES, clip.sourceDuration - clip.sourceStart)
      : limit;
  const maxEnd = Math.min(limit, maxByNeighbor, maxBySource);
  const minEnd = clip.start + MIN_SOUND_CLIP_FRAMES;
  if (maxEnd < minEnd) return stack;
  const clampedEnd = Math.max(minEnd, Math.min(maxEnd, Math.round(nextEnd)));
  if (clampedEnd === clip.end) return stack;
  const { fadeIn, fadeOut } = clampSoundClipFades(clampedEnd - clip.start, clip.fadeIn, clip.fadeOut);
  const updated: SoundClip = { ...clip, end: clampedEnd, fadeIn, fadeOut };
  return {
    ...stack,
    soundClips: clips.map((c) => (c.id === clipId ? updated : c)),
  };
}

export function setSoundClipFades(
  stack: LayerStack,
  clipId: string,
  delta: { fadeIn?: number; fadeOut?: number },
): LayerStack {
  const clips = stack.soundClips ?? [];
  const clip = clips.find((c) => c.id === clipId);
  if (!clip) return stack;
  const { fadeIn, fadeOut } = clampSoundClipFades(
    clip.end - clip.start,
    delta.fadeIn ?? clip.fadeIn,
    delta.fadeOut ?? clip.fadeOut,
  );
  if (fadeIn === clip.fadeIn && fadeOut === clip.fadeOut) return stack;
  return {
    ...stack,
    soundClips: clips.map((c) => (c.id === clipId ? { ...c, fadeIn, fadeOut } : c)),
  };
}

export function setSoundClipVolume(stack: LayerStack, clipId: string, volume: number): LayerStack {
  const clips = stack.soundClips ?? [];
  const clip = clips.find((c) => c.id === clipId);
  if (!clip) return stack;
  const nextVol = clampClipVolume(volume);
  if (nextVol === (clip.volume ?? 100)) return stack;
  return {
    ...stack,
    soundClips: clips.map((c) => (c.id === clipId ? { ...c, volume: nextVol } : c)),
  };
}

export function splitSoundClipAt(
  stack: LayerStack,
  clipId: string,
  splitFrame: number,
): { stack: LayerStack; leftClip: SoundClip; rightClip: SoundClip } | null {
  const clips = stack.soundClips ?? [];
  const clip = clips.find((c) => c.id === clipId);
  if (!clip) return null;
  const cut = Math.round(splitFrame);
  if (cut < clip.start + MIN_SPLIT_MARGIN_FRAMES || cut > clip.end - MIN_SPLIT_MARGIN_FRAMES) {
    return null;
  }
  const leftFades = clampSoundClipFades(cut - clip.start, clip.fadeIn, 0);
  const rightFades = clampSoundClipFades(clip.end - cut, 0, clip.fadeOut);
  const leftClip: SoundClip = {
    ...clip,
    end: cut,
    fadeIn: leftFades.fadeIn,
    fadeOut: 0,
  };
  const rightClip: SoundClip = {
    ...clip,
    id: `snd-${crypto.randomUUID().replace(/-/g, "").slice(0, 10)}`,
    start: cut,
    sourceStart: clip.sourceStart + (cut - clip.start),
    fadeIn: 0,
    fadeOut: rightFades.fadeOut,
  };
  const nextClips = clips.flatMap((c) => (c.id === clipId ? [leftClip, rightClip] : [c]));
  return {
    stack: { ...stack, soundClips: nextClips },
    leftClip,
    rightClip,
  };
}

export function removeSoundClip(stack: LayerStack, clipId: string): LayerStack {
  const clips = stack.soundClips ?? [];
  if (!clips.some((c) => c.id === clipId)) return stack;
  return {
    ...stack,
    soundClips: clips.filter((c) => c.id !== clipId),
  };
}

export function effectiveSoundClips(stack: LayerStack, timelineTotal: number): SoundClip[] {
  const explicit = stack.soundClips ?? [];
  const layersWithClips = new Set(explicit.map((c) => c.layerId));
  const out: SoundClip[] = [...explicit];
  const spanEnd = Math.max(1, Math.round(timelineTotal));
  for (const layer of stack.layers) {
    if (layer.kind !== "sound" || !layer.media?.id || layersWithClips.has(layer.id)) continue;
    out.push({
      id: `legacy-${layer.id}`,
      layerId: layer.id,
      mediaId: layer.media.id,
      name: layer.media.name,
      start: 0,
      end: spanEnd,
      sourceStart: 0,
      fadeIn: 0,
      fadeOut: 0,
      volume: 100,
    });
  }
  return out;
}

export function uniqueLayerName(layers: readonly TimelineLayer[], baseName: string): string {
  const clean = baseName.trim().slice(0, MAX_LAYER_NAME) || "Layer";
  const taken = new Set(layers.map((l) => l.name.toLowerCase()));
  if (!taken.has(clean.toLowerCase())) return clean;
  let n = 2;
  while (taken.has(`${clean} ${n}`.toLowerCase())) n += 1;
  return `${clean} ${n}`.slice(0, MAX_LAYER_NAME);
}

export function splitLayerGroups(stack: LayerStack): {
  upperPictures: TimelineLayer[];
  basePicture: TimelineLayer;
  textLayers: TimelineLayer[];
  soundLayers: TimelineLayer[];
} {
  const pics = stack.layers.filter((l) => l.kind === "picture");
  const basePicture = pics.find((l) => l.base) ?? pics[pics.length - 1]!;
  const upperPictures = pics.filter((l) => l.id !== basePicture.id);
  const textLayers = stack.layers.filter((l) => l.kind === "text");
  const soundLayers = stack.layers.filter((l) => l.kind === "sound");
  return { upperPictures, basePicture, textLayers, soundLayers };
}

export function addLayer(
  stack: LayerStack,
  kind: LayerKind,
  preferredName?: string,
): { stack: LayerStack; layer: TimelineLayer } {
  const groupCount = stack.layers.filter((l) => l.kind === kind).length;
  const fallbackName = `${defaultPrefix(kind)} ${groupCount + 1}`;
  const name = uniqueLayerName(stack.layers, preferredName?.trim() || fallbackName);
  const id = `${kind}-${crypto.randomUUID().replace(/-/g, "").slice(0, 10)}`;
  const layer: TimelineLayer =
    kind === "sound"
      ? { id, kind, name, muted: false, level: 100 }
      : { id, kind, name, hidden: false };

  const { upperPictures, basePicture, textLayers, soundLayers } = splitLayerGroups(stack);
  let layers: TimelineLayer[];
  if (kind === "picture") {
    // New upper picture layers sit on top of existing picture layers.
    layers = [layer, ...upperPictures, basePicture, ...textLayers, ...soundLayers];
  } else if (kind === "text") {
    layers = [...upperPictures, basePicture, ...textLayers, layer, ...soundLayers];
  } else {
    layers = [...upperPictures, basePicture, ...textLayers, ...soundLayers, layer];
  }
  return { stack: { ...stack, layers }, layer };
}

export function renameLayer(stack: LayerStack, layerId: string, nextName: string): LayerStack {
  const trimmed = nextName.trim().slice(0, MAX_LAYER_NAME);
  if (!trimmed) return stack;
  return {
    ...stack,
    layers: stack.layers.map((l) => (l.id === layerId ? { ...l, name: trimmed } : l)),
  };
}

export function toggleLayerHidden(stack: LayerStack, layerId: string): LayerStack {
  return {
    ...stack,
    layers: stack.layers.map((l) =>
      l.id === layerId && l.kind !== "sound" ? { ...l, hidden: !l.hidden } : l,
    ),
  };
}

export function toggleLayerMuted(stack: LayerStack, layerId: string): LayerStack {
  return {
    ...stack,
    layers: stack.layers.map((l) =>
      l.id === layerId && l.kind === "sound" ? { ...l, muted: !l.muted } : l,
    ),
  };
}

export function toggleLayerSolo(stack: LayerStack, layerId: string): LayerStack {
  return {
    ...stack,
    layers: stack.layers.map((l) =>
      l.id === layerId && l.kind === "sound" ? { ...l, solo: !l.solo } : l,
    ),
  };
}

export function resolveSoundChannel(layer: Pick<TimelineLayer, "channel" | "level">): ChannelStrip {
  return layer.channel ? sanitizeChannelStrip(layer.channel, layer.level) : defaultChannelStrip(layer.level);
}

export function updateSoundChannel(
  stack: LayerStack,
  layerId: string,
  updater: (prev: ChannelStrip) => ChannelStrip,
): LayerStack {
  return {
    ...stack,
    layers: stack.layers.map((l) => {
      if (l.id !== layerId || l.kind !== "sound") return l;
      const next = sanitizeChannelStrip(updater(resolveSoundChannel(l)), l.level);
      return {
        ...l,
        channel: next,
        level: dbToLevelPct(next.db),
      };
    }),
  };
}

export function setMasterDb(stack: LayerStack, db: number): LayerStack {
  return {
    ...stack,
    masterDb: clampMasterDb(db),
  };
}

export function setSoundLayerLevel(stack: LayerStack, layerId: string, level: number): LayerStack {
  const nextLevel = clampLevel(level);
  return {
    ...stack,
    layers: stack.layers.map((l) =>
      l.id === layerId && l.kind === "sound"
        ? {
            ...l,
            level: nextLevel,
            ...(l.channel ? { channel: { ...l.channel, db: defaultChannelStrip(nextLevel).db } } : {}),
          }
        : l,
    ),
  };
}

export function setSoundLayerMedia(
  stack: LayerStack,
  layerId: string,
  media: SoundLayerMedia | undefined,
): LayerStack {
  return {
    ...stack,
    layers: stack.layers.map((l) =>
      l.id === layerId && l.kind === "sound"
        ? { ...l, media, ...(media ? { muted: false } : {}) }
        : l,
    ),
  };
}

export function syncLegacyStems(stack: LayerStack): Stems {
  const stems: Stems = {};
  for (const layer of stack.layers) {
    if (layer.kind !== "sound" || !layer.legacyTrack || !layer.media) continue;
    stems[layer.legacyTrack] = {
      id: layer.media.id,
      name: layer.media.name,
      muted: Boolean(layer.muted),
      level: clampLevel(layer.level ?? 100),
    };
  }
  return stems;
}

export function applyLegacyStemsToStack(stack: LayerStack, stems: Stems): LayerStack {
  return {
    ...stack,
    layers: stack.layers.map((layer) => {
      if (layer.kind !== "sound" || !layer.legacyTrack) return layer;
      const lane = stems[layer.legacyTrack];
      if (!lane) {
        const { media: _drop, ...rest } = layer;
        return rest;
      }
      return {
        ...layer,
        muted: Boolean(lane.muted),
        level: clampLevel(lane.level),
        media: { id: lane.id, name: lane.name },
      };
    }),
  };
}

export function dropClipOntoPictureLayer(
  stack: LayerStack,
  input: {
    targetLayerId?: string;
    createNew?: boolean;
    name: string;
    start: number;
    end: number;
    sourceStart: number;
    mediaId?: string;
  },
): { stack: LayerStack; layerId: string; clip: PictureOverlayClip } {
  let working = stack;
  let layerId = input.targetLayerId;
  const target = layerId
    ? working.layers.find((l) => l.id === layerId && l.kind === "picture" && !l.base)
    : undefined;
  if (input.createNew || !target) {
    const created = addLayer(working, "picture", input.name);
    working = created.stack;
    layerId = created.layer.id;
  } else {
    layerId = target.id;
  }
  const clip: PictureOverlayClip = {
    id: `ov-${crypto.randomUUID().replace(/-/g, "").slice(0, 10)}`,
    layerId,
    name: input.name.trim().slice(0, MAX_LAYER_NAME) || "Clip",
    start: Math.max(0, Math.round(input.start)),
    end: Math.max(Math.round(input.start) + 1, Math.round(input.end)),
    sourceStart: Math.max(0, Math.round(input.sourceStart)),
    ...(input.mediaId ? { mediaId: input.mediaId } : {}),
    scale: 0.34,
  };
  return {
    stack: {
      ...working,
      pictureClips: [...working.pictureClips, clip],
    },
    layerId,
    clip,
  };
}

export function upsertTextLayerClip(
  stack: LayerStack,
  input: {
    layerId: string;
    text: string;
    start: number;
    end: number;
    style?: TextLayerClip["style"];
  },
): LayerStack {
  const clean = input.text.trim();
  const start = Math.max(0, Math.round(input.start));
  const end = Math.max(start + 1, Math.round(input.end));
  const existing = stack.textClips.find(
    (c) => c.layerId === input.layerId && c.start === start && c.end === end,
  );
  if (!clean) {
    if (!existing) return stack;
    return {
      ...stack,
      textClips: stack.textClips.filter((c) => c.id !== existing.id),
    };
  }
  if (existing) {
    return {
      ...stack,
      textClips: stack.textClips.map((c) =>
        c.id === existing.id ? { ...c, text: clean, style: input.style ?? c.style } : c,
      ),
    };
  }
  const clip: TextLayerClip = {
    id: `tx-${crypto.randomUUID().replace(/-/g, "").slice(0, 10)}`,
    layerId: input.layerId,
    text: clean,
    start,
    end,
    style: input.style ?? "Quiet title",
  };
  return {
    ...stack,
    textClips: [...stack.textClips, clip],
  };
}

export type OverlayBox = {
  /** Normalized 0..1 coordinates within the film frame. */
  x: number;
  y: number;
  w: number;
  h: number;
};

/**
 * Deterministic picture-in-picture placement for upper picture layers until
 * interactive move/resize in the film is designed. Multiple simultaneous upper
 * layers tile cleanly in a compact grid starting at the top-right corner so up
 * to 10+ picture layers stay visible simultaneously.
 */
export function overlayBoxForIndex(orderFromBottom: number, scale = 0.34): OverlayBox {
  const clampedScale = Math.max(0.16, Math.min(0.45, scale));
  // For 1..3 overlays keep larger inset; when stacking many, step across columns and rows.
  const idx = Math.max(0, orderFromBottom);
  const w = idx >= 3 ? Math.min(clampedScale, 0.24) : clampedScale;
  const h = w;
  const cols = 3;
  const col = idx % cols;
  const row = Math.floor(idx / cols) % 3;
  const margin = 0.04;
  const gap = 0.03;
  const x = Math.max(margin, 1 - margin - w - col * (w + gap));
  const y = Math.min(1 - margin - h, margin + row * (h + gap));
  return { x, y, w, h };
}

export type ActivePictureOverlay = {
  clip: PictureOverlayClip;
  layer: TimelineLayer;
  /** 0 = lowest upper picture layer (drawn first), higher = drawn on top. */
  zIndex: number;
  box: OverlayBox;
};

/** Active upper picture clips at ``frame``, ordered bottom-to-top for painting. */
export function activePictureOverlaysAt(stack: LayerStack, frame: number): ActivePictureOverlay[] {
  const { upperPictures } = splitLayerGroups(stack);
  // upperPictures is stored topmost-first; reverse so bottom-most upper layer renders first.
  const bottomToTop = [...upperPictures].reverse();
  const out: ActivePictureOverlay[] = [];
  bottomToTop.forEach((layer, idx) => {
    if (layer.hidden) return;
    const active = stack.pictureClips.filter(
      (c) => c.layerId === layer.id && frame >= c.start && frame < c.end,
    );
    for (const clip of active) {
      out.push({
        clip,
        layer,
        zIndex: idx,
        box: overlayBoxForIndex(idx, clip.scale ?? 0.34),
      });
    }
  });
  return out;
}

export type ActiveTextItem = {
  id: string;
  layerId: string;
  layerName: string;
  text: string;
  style: "Quiet title" | "Lower third" | "Chapter";
  /** Percentage from bottom edge of film (0..85). */
  bottomPct: number;
};

export function isBasePictureHidden(stack: LayerStack): boolean {
  return Boolean(splitLayerGroups(stack).basePicture.hidden);
}

export function isBaseTextHidden(stack: LayerStack): boolean {
  const { textLayers } = splitLayerGroups(stack);
  const base = textLayers.find((l) => l.base) ?? textLayers[0];
  return Boolean(base?.hidden);
}

/** Active visible text clips at ``frame`` across all non-hidden text layers. */
export function activeTextClipsAt(stack: LayerStack, frame: number, hasBaseCaption = false): ActiveTextItem[] {
  const { textLayers } = splitLayerGroups(stack);
  const layerById = new Map(textLayers.map((l, idx) => [l.id, { layer: l, idx }]));
  const items: Array<{ clip: TextLayerClip; layer: TimelineLayer; order: number }> = [];
  for (const clip of stack.textClips) {
    const entry = layerById.get(clip.layerId);
    if (!entry || entry.layer.hidden) continue;
    if (frame >= clip.start && frame < clip.end && clip.text.trim()) {
      items.push({ clip, layer: entry.layer, order: entry.idx });
    }
  }
  items.sort((a, b) => a.order - b.order);
  const baseOffset = hasBaseCaption ? 1 : 0;
  return items.map((entry, idx) => ({
    id: entry.clip.id,
    layerId: entry.layer.id,
    layerName: entry.layer.name,
    text: entry.clip.text,
    style: entry.clip.style ?? "Quiet title",
    bottomPct: Math.min(82, 6 + (idx + baseOffset) * 8),
  }));
}

export function audibleSoundLayers(stack: LayerStack): TimelineLayer[] {
  return stack.layers.filter(
    (l) => l.kind === "sound" && !l.muted && Boolean(l.media?.id) && (l.level ?? 100) > 0,
  );
}

export function canRemoveLayer(stack: LayerStack, layerId: string): boolean {
  const layer = stack.layers.find((l) => l.id === layerId);
  if (!layer) return false;
  if (layer.kind === "picture" && layer.base) return false;
  const sameKind = stack.layers.filter((l) => l.kind === layer.kind);
  return sameKind.length > 1;
}

export function layerHasContent(
  stack: LayerStack,
  layerId: string,
  hasBaseCaptions = false,
): boolean {
  const layer = stack.layers.find((l) => l.id === layerId);
  if (!layer) return false;
  if (layer.kind === "picture") {
    return Boolean(layer.base) || stack.pictureClips.some((c) => c.layerId === layerId);
  }
  if (layer.kind === "text") {
    return (
      (Boolean(layer.base) && hasBaseCaptions) ||
      stack.textClips.some((c) => c.layerId === layerId && c.text.trim().length > 0)
    );
  }
  return Boolean(layer.media?.id) || (stack.soundClips ?? []).some((c) => c.layerId === layerId);
}

export function removeLayer(stack: LayerStack, layerId: string): LayerStack {
  if (!canRemoveLayer(stack, layerId)) return stack;
  return {
    layers: stack.layers.filter((l) => l.id !== layerId),
    pictureClips: stack.pictureClips.filter((c) => c.layerId !== layerId),
    textClips: stack.textClips.filter((c) => c.layerId !== layerId),
    soundClips: (stack.soundClips ?? []).filter((c) => c.layerId !== layerId),
  };
}

export function reorderLayer(stack: LayerStack, sourceId: string, targetId: string): LayerStack {
  if (sourceId === targetId) return stack;
  const source = stack.layers.find((l) => l.id === sourceId);
  const target = stack.layers.find((l) => l.id === targetId);
  if (!source || !target || source.kind !== target.kind) return stack;
  // Base picture stays at the bottom of the picture group.
  if (source.kind === "picture" && (source.base || target.base)) return stack;

  const { upperPictures, basePicture, textLayers, soundLayers } = splitLayerGroups(stack);
  const moveIn = (list: TimelineLayer[]): TimelineLayer[] => {
    const from = list.findIndex((l) => l.id === sourceId);
    const to = list.findIndex((l) => l.id === targetId);
    if (from < 0 || to < 0 || from === to) return list;
    const next = [...list];
    const [picked] = next.splice(from, 1);
    next.splice(to, 0, picked!);
    return next;
  };

  if (source.kind === "picture") {
    return {
      ...stack,
      layers: [...moveIn(upperPictures), basePicture, ...textLayers, ...soundLayers],
    };
  }
  if (source.kind === "text") {
    return {
      ...stack,
      layers: [...upperPictures, basePicture, ...moveIn(textLayers), ...soundLayers],
    };
  }
  return {
    ...stack,
    layers: [...upperPictures, basePicture, ...textLayers, ...moveIn(soundLayers)],
  };
}
