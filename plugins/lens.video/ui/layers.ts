import type { Project } from "./Project";
import type { Stems, Track } from "./Stems";

export type LayerKind = "picture" | "text" | "sound";

export type SoundLayerMedia = {
  id: string;
  name: string;
};

export type TimelineLayer = {
  id: string;
  kind: LayerKind;
  name: string;
  base?: boolean;
  hidden?: boolean;
  muted?: boolean;
  level?: number;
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
};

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
    layers.push({
      ...raw,
      name: (raw.name || "").trim().slice(0, MAX_LAYER_NAME) || defaultPrefix(raw.kind),
      level: raw.kind === "sound" ? clampLevel(raw.level ?? legacy?.level ?? 100) : undefined,
      muted: raw.kind === "sound" ? Boolean(raw.muted ?? legacy?.muted) : undefined,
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
  const pictureClips = Array.isArray(project.layers.pictureClips)
    ? project.layers.pictureClips.filter((c) => c && validIds.has(c.layerId) && c.end > c.start)
    : [];
  const textClips = Array.isArray(project.layers.textClips)
    ? project.layers.textClips.filter((c) => c && validIds.has(c.layerId) && c.end > c.start)
    : [];
  return { layers, pictureClips, textClips };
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

export function setSoundLayerLevel(stack: LayerStack, layerId: string, level: number): LayerStack {
  const nextLevel = clampLevel(level);
  return {
    ...stack,
    layers: stack.layers.map((l) =>
      l.id === layerId && l.kind === "sound" ? { ...l, level: nextLevel } : l,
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
  return Boolean(layer.media?.id);
}

export function removeLayer(stack: LayerStack, layerId: string): LayerStack {
  if (!canRemoveLayer(stack, layerId)) return stack;
  return {
    layers: stack.layers.filter((l) => l.id !== layerId),
    pictureClips: stack.pictureClips.filter((c) => c.layerId !== layerId),
    textClips: stack.textClips.filter((c) => c.layerId !== layerId),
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
