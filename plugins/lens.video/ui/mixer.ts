export type ChannelSections = {
  eq: boolean;
  comp: boolean;
  noise: boolean;
  room: boolean;
};

export type ChannelStrip = {
  /** Output fader in dB (-60 .. +12; <= -60 is silent). */
  db: number;
  /** Input trim gain in dB (-24 .. +24). */
  gain: number;
  /** Stereo pan (-100 left .. 0 middle .. +100 right). */
  pan: number;
  /** Four EQ band gains in dB (-18 .. +18): Low (100Hz), Low mid (400Hz), High mid (2.2kHz), High (8kHz). */
  eq: [number, number, number, number];
  /** Compressor threshold in dB (-60 .. 0). */
  threshold: number;
  /** Compressor ratio (1 .. 20). */
  ratio: number;
  /** Compressor make-up gain in dB (0 .. 24). */
  makeup: number;
  /** Noise reduction amount (0 .. 100 %). */
  noise: number;
  /** De-esser amount (0 .. 100 %). */
  deEss: number;
  /** Reverb wet amount (0 .. 100 %). */
  reverb: number;
  /** Delay wet amount (0 .. 100 %). */
  delay: number;
  /** Section enable flags. */
  enabled: ChannelSections;
};

export type ChannelPresetName = "Clear voice" | "Warm" | "Far away" | "Telephone";

export const CHANNEL_PRESETS: Readonly<Record<ChannelPresetName, Partial<ChannelStrip>>> = {
  "Clear voice": {
    eq: [-8, -2, 4, 3],
    threshold: -22,
    ratio: 3,
    noise: 45,
    deEss: 35,
    enabled: { eq: true, comp: true, noise: true, room: false },
  },
  Warm: {
    eq: [3, 2, -1, -3],
    enabled: { eq: true, comp: false, noise: false, room: false },
  },
  "Far away": {
    eq: [-9, -2, -4, -9],
    reverb: 55,
    enabled: { eq: true, comp: false, noise: false, room: true },
  },
  Telephone: {
    eq: [-15, 6, 5, -15],
    enabled: { eq: true, comp: false, noise: false, room: false },
  },
};

export const EQ_BAND_FREQUENCIES = [100, 400, 2200, 8000] as const;
export const EQ_BAND_LABELS = ["Low", "Low mid", "High mid", "High"] as const;
export const EQ_POINT_POSITIONS = [0.08, 0.33, 0.64, 0.9] as const;

const clampNum = (v: unknown, min: number, max: number, fallback: number): number => {
  const n = typeof v === "number" && Number.isFinite(v) ? v : fallback;
  return Math.max(min, Math.min(max, n));
};

export function levelPctToDb(levelPct: number | undefined): number {
  if (levelPct === undefined || !Number.isFinite(levelPct)) return 0;
  if (levelPct <= 0) return -60;
  if (levelPct >= 100) return 0;
  return Math.max(-60, Math.min(12, Math.round(20 * Math.log10(levelPct / 100) * 10) / 10));
}

export function dbToLevelPct(db: number): number {
  if (db <= -59.5) return 0;
  return Math.max(0, Math.min(100, Math.round(10 ** (Math.min(0, db) / 20) * 100)));
}

export function dbToLinear(db: number): number {
  if (!Number.isFinite(db) || db <= -59.5) return 0;
  return 10 ** (Math.max(-60, Math.min(24, db)) / 20);
}

/** Perceptual fader position [0..1] for a dB value in [-60..+12]. */
export function faderPositionFromDb(db: number): number {
  const clamped = Math.max(-60, Math.min(12, db));
  if (clamped >= 0) return 0.75 + (clamped / 12) * 0.25;
  return 0.75 * (1 - (-clamped / 60) ** (1 / 1.6));
}

/** Inverse of `faderPositionFromDb`: position [0..1] -> dB in [-60..+12]. */
export function dbFromFaderPosition(pos: number): number {
  const p = Math.max(0, Math.min(1, pos));
  if (p >= 0.75) return ((p - 0.75) / 0.25) * 12;
  return -60 * (1 - p / 0.75) ** 1.6;
}

export function formatDb(db: number): string {
  if (!Number.isFinite(db) || db <= -59.5) return "off";
  const rounded = Math.abs(db) < 0.05 ? 0 : Math.round(db * 10) / 10;
  return `${rounded > 0 ? "+" : ""}${rounded.toFixed(1)}`;
}

export type StereoPanMatrix = { ll: number; lr: number; rl: number; rr: number };

const snapZero = (v: number): number => (Math.abs(v) < 1e-12 ? 0 : v);

/** W3C Web Audio StereoPannerNode stereo panning law, mirrored identically in FFmpeg export. */
export function panStereoMatrix(pan: number): StereoPanMatrix {
  const p = Math.max(-100, Math.min(100, Number.isFinite(pan) ? pan : 0)) / 100;
  if (p <= 0) {
    const x = p + 1;
    return {
      ll: 1,
      lr: snapZero(Math.cos((x * Math.PI) / 2)),
      rl: 0,
      rr: snapZero(Math.sin((x * Math.PI) / 2)),
    };
  }
  const x = p;
  return {
    ll: snapZero(Math.cos((x * Math.PI) / 2)),
    lr: 0,
    rl: snapZero(Math.sin((x * Math.PI) / 2)),
    rr: 1,
  };
}

export function applyStereoPan(left: number, right: number, pan: number): { left: number; right: number } {
  const m = panStereoMatrix(pan);
  return {
    left: left * m.ll + right * m.lr,
    right: left * m.rl + right * m.rr,
  };
}

export function defaultChannelStrip(levelPct?: number): ChannelStrip {
  return {
    db: levelPctToDb(levelPct),
    gain: 0,
    pan: 0,
    eq: [0, 0, 0, 0],
    threshold: -18,
    ratio: 3,
    makeup: 0,
    noise: 0,
    deEss: 0,
    reverb: 0,
    delay: 0,
    enabled: { eq: false, comp: false, noise: false, room: false },
  };
}

export function sanitizeChannelStrip(raw: unknown, fallbackLevelPct?: number): ChannelStrip {
  const base = defaultChannelStrip(fallbackLevelPct);
  if (!raw || typeof raw !== "object") return base;
  const obj = raw as Partial<ChannelStrip>;
  const eqRaw = Array.isArray(obj.eq) ? obj.eq : base.eq;
  const eq: [number, number, number, number] = [
    clampNum(eqRaw[0], -18, 18, 0),
    clampNum(eqRaw[1], -18, 18, 0),
    clampNum(eqRaw[2], -18, 18, 0),
    clampNum(eqRaw[3], -18, 18, 0),
  ];
  const en = obj.enabled && typeof obj.enabled === "object" ? obj.enabled : base.enabled;
  return {
    db: clampNum(obj.db, -60, 12, base.db),
    gain: clampNum(obj.gain, -24, 24, base.gain),
    pan: clampNum(obj.pan, -100, 100, base.pan),
    eq,
    threshold: clampNum(obj.threshold, -60, 0, base.threshold),
    ratio: clampNum(obj.ratio, 1, 20, base.ratio),
    makeup: clampNum(obj.makeup, 0, 24, base.makeup),
    noise: clampNum(obj.noise, 0, 100, base.noise),
    deEss: clampNum(obj.deEss, 0, 100, base.deEss),
    reverb: clampNum(obj.reverb, 0, 100, base.reverb),
    delay: clampNum(obj.delay, 0, 100, base.delay),
    enabled: {
      eq: Boolean(en.eq),
      comp: Boolean(en.comp),
      noise: Boolean(en.noise),
      room: Boolean(en.room),
    },
  };
}

export function applyChannelPreset(strip: ChannelStrip, presetName: ChannelPresetName): ChannelStrip {
  const preset = CHANNEL_PRESETS[presetName];
  const next = sanitizeChannelStrip({
    ...strip,
    threshold: preset.threshold ?? -18,
    ratio: preset.ratio ?? 3,
    makeup: preset.makeup ?? 0,
    noise: preset.noise ?? 0,
    deEss: preset.deEss ?? 0,
    reverb: preset.reverb ?? 0,
    delay: preset.delay ?? 0,
    eq: preset.eq ? [...preset.eq] : [0, 0, 0, 0],
    enabled: preset.enabled ? { ...preset.enabled } : { eq: false, comp: false, noise: false, room: false },
  });
  return next;
}

export function clampMasterDb(db: unknown): number {
  return clampNum(db, -60, 12, 0);
}

export function isSoundLayerAudible(
  layers: ReadonlyArray<{ id: string; muted?: boolean; solo?: boolean }>,
  layerId: string,
): boolean {
  const target = layers.find((l) => l.id === layerId);
  if (!target || target.muted) return false;
  const anySolo = layers.some((l) => Boolean(l.solo));
  return !anySolo || Boolean(target.solo);
}

export type ChannelMeterSample = {
  leftDb: number;
  rightDb: number;
  reductionDb: number;
};

export type MixerMetersSnapshot = {
  channels: Record<string, ChannelMeterSample>;
  masterDb: number;
};
