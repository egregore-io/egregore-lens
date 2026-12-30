import { Input } from "@lens/plugin";
import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { Headphones, Volume2, VolumeX, X } from "lucide-react";
import { FPS } from "./cut";
import { MIN_SPLIT_MARGIN_FRAMES, type SoundClip, type TimelineLayer } from "./layers";
import {
  applyChannelPreset,
  CHANNEL_PRESETS,
  dbFromFaderPosition,
  EQ_BAND_LABELS,
  EQ_POINT_POSITIONS,
  faderPositionFromDb,
  formatDb,
  type ChannelPresetName,
  type ChannelSections,
  type ChannelStrip,
  type MixerMetersSnapshot,
} from "./mixer";

const MARK_DBS = [12, 6, 0, -6, -12, -24, -40, -60] as const;
const LIT_COLOR = "#8fd3b6";
const WARN_COLOR = "#f0b04a";
const INK_COLOR = "#d5d6d5";
const TRACK_COLOR = "#3b3f42";
const PRESET_NAMES = Object.keys(CHANNEL_PRESETS) as ChannelPresetName[];

type KnobSpec = {
  label: string;
  min: number;
  max: number;
  step: number;
  defaultValue: number;
  bipolar?: boolean;
  format: (v: number) => string;
};

const KNOB_SPECS: Record<
  "gain" | "pan" | "threshold" | "ratio" | "makeup" | "noise" | "deEss" | "reverb" | "delay",
  KnobSpec
> = {
  gain: {
    label: "Gain",
    min: -24,
    max: 24,
    step: 1,
    defaultValue: 0,
    bipolar: true,
    format: (v) => `${v > 0 ? "+" : ""}${Math.round(v)} dB`,
  },
  pan: {
    label: "Pan",
    min: -100,
    max: 100,
    step: 5,
    defaultValue: 0,
    bipolar: true,
    format: (v) => (Math.round(v) === 0 ? "middle" : `${Math.abs(Math.round(v))} ${v < 0 ? "left" : "right"}`),
  },
  threshold: {
    label: "Threshold",
    min: -60,
    max: 0,
    step: 1,
    defaultValue: -18,
    format: (v) => `${Math.round(v)} dB`,
  },
  ratio: {
    label: "Ratio",
    min: 1,
    max: 20,
    step: 0.5,
    defaultValue: 3,
    format: (v) => `${v.toFixed(1)} : 1`,
  },
  makeup: {
    label: "Make-up",
    min: 0,
    max: 24,
    step: 1,
    defaultValue: 0,
    format: (v) => `${Math.round(v)} dB`,
  },
  noise: {
    label: "Noise off",
    min: 0,
    max: 100,
    step: 5,
    defaultValue: 0,
    format: (v) => `${Math.round(v)} %`,
  },
  deEss: {
    label: "De-esser",
    min: 0,
    max: 100,
    step: 5,
    defaultValue: 0,
    format: (v) => `${Math.round(v)} %`,
  },
  reverb: {
    label: "Reverb",
    min: 0,
    max: 100,
    step: 5,
    defaultValue: 0,
    format: (v) => `${Math.round(v)} %`,
  },
  delay: {
    label: "Delay",
    min: 0,
    max: 100,
    step: 5,
    defaultValue: 0,
    format: (v) => `${Math.round(v)} %`,
  },
};

function StampedChannelIcon({ name }: { name?: string }) {
  const lower = (name ?? "").toLowerCase();
  return (
    <svg className="lv-ch-stamp" viewBox="0 0 24 24" aria-hidden="true">
      {lower === "voice" ? (
        <>
          <path d="M9 3h6v10l-3 2-3-2z" fill="currentColor" />
          <path d="M5.5 10.5v3L12 18l6.5-4.5v-3M12 18v3.5" fill="none" stroke="currentColor" strokeWidth="2" />
        </>
      ) : lower === "music" ? (
        <path
          d="M9 4l11-2v12.5l-3 2.5-3-1.2v-2l3-1.6V7L12 8v9.5L9 20l-3.5-1.4v-2.2L9 15z"
          fill="currentColor"
        />
      ) : lower === "effects" ? (
        <path d="M13.5 2L5 13.5h5.5L9.5 22 19 9.5h-6z" fill="currentColor" />
      ) : (
        <path
          d="M12 3l8 4.5v9L12 21l-8-4.5v-9zM12 9l-2.6 1.5v3L12 15l2.6-1.5v-3z"
          fill="currentColor"
          fillRule="evenodd"
        />
      )}
    </svg>
  );
}

function DecoKnob({
  spec,
  value,
  onChange,
}: {
  spec: KnobSpec;
  value: number;
  onChange: (next: number) => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const dragRef = useRef<{ pointerId: number; startY: number; startVal: number } | null>(null);

  useEffect(() => {
    const c = canvasRef.current;
    if (!c) return;
    const g = c.getContext("2d");
    if (!g) return;
    const half = c.width / 2;
    const frac = (value - spec.min) / Math.max(1e-6, spec.max - spec.min);
    g.clearRect(0, 0, c.width, c.height);
    g.save();
    g.translate(half, half);
    for (let i = 0; i <= 30; i += 1) {
      const p = i / 30;
      const lit = spec.bipolar
        ? frac >= 0.5
          ? p >= 0.5 && p <= frac + 0.001
          : p <= 0.5 && p >= frac - 0.001
        : p <= frac + 0.001;
      g.save();
      g.rotate(-Math.PI * 0.76 + p * Math.PI * 1.52);
      g.fillStyle = lit ? INK_COLOR : TRACK_COLOR;
      g.fillRect(-1.2, -half + 2, 2.4, i % 15 === 0 ? 15 : 10);
      g.restore();
    }
    g.rotate(-Math.PI * 0.76 + frac * Math.PI * 1.52);
    g.fillStyle = "#232526";
    g.beginPath();
    g.arc(0, 0, half - 20, 0, Math.PI * 2);
    g.fill();
    g.strokeStyle = "rgba(223, 228, 232, 0.2)";
    g.lineWidth = 2;
    g.stroke();
    g.fillStyle = INK_COLOR;
    g.fillRect(-1.5, -half + 24, 3, 14);
    g.restore();
  }, [value, spec]);

  const clampVal = (n: number) => Math.max(spec.min, Math.min(spec.max, n));

  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      /* jsdom */
    }
    dragRef.current = { pointerId: e.pointerId, startY: e.clientY, startVal: value };
  };

  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    if (!d || d.pointerId !== e.pointerId) return;
    const raw = d.startVal + ((d.startY - e.clientY) * (spec.max - spec.min)) / 180;
    const stepped = Math.round(raw / spec.step) * spec.step;
    onChange(clampVal(Math.round(stepped * 100) / 100));
  };

  const onPointerUp = (e: PointerEvent<HTMLDivElement>) => {
    if (dragRef.current?.pointerId === e.pointerId) dragRef.current = null;
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const mult = e.shiftKey ? 4 : 1;
    if (e.key === "ArrowUp" || e.key === "ArrowRight") {
      e.preventDefault();
      onChange(clampVal(Math.round((value + spec.step * mult) * 100) / 100));
    } else if (e.key === "ArrowDown" || e.key === "ArrowLeft") {
      e.preventDefault();
      onChange(clampVal(Math.round((value - spec.step * mult) * 100) / 100));
    } else if (e.key === "Home") {
      e.preventDefault();
      onChange(spec.min);
    } else if (e.key === "End") {
      e.preventDefault();
      onChange(spec.max);
    }
  };

  return (
    <div className="lv-ch-knob">
      <div
        className="lv-ch-dial"
        role="slider"
        tabIndex={0}
        aria-label={spec.label}
        aria-valuemin={spec.min}
        aria-valuemax={spec.max}
        aria-valuenow={value}
        aria-valuetext={spec.format(value)}
        title="Pull up or down, press twice to reset"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onLostPointerCapture={onPointerUp}
        onDoubleClick={() => onChange(spec.defaultValue)}
        onKeyDown={onKeyDown}
      >
        <canvas ref={canvasRef} width={112} height={112} aria-hidden="true" />
      </div>
      <output>{spec.format(value)}</output>
      <small>{spec.label}</small>
    </div>
  );
}

function EqCurveEditor({
  eq,
  enabled,
  onChangeBand,
}: {
  eq: [number, number, number, number];
  enabled: boolean;
  onChangeBand: (index: number, db: number) => void;
}) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const dragBandRef = useRef<{ pointerId: number; index: number } | null>(null);

  useEffect(() => {
    const c = canvasRef.current;
    if (!c) return;
    const g = c.getContext("2d");
    if (!g) return;
    const W = c.width;
    const H = c.height;
    const toY = (v: number) => H / 2 - (v / 18) * H * 0.46;
    const evalAt = (x: number) =>
      eq.reduce(
        (sum, v, i) =>
          sum +
          ((i === 0 && x < EQ_POINT_POSITIONS[0]) || (i === 3 && x > EQ_POINT_POSITIONS[3])
            ? v
            : v * Math.exp(-(((x - EQ_POINT_POSITIONS[i]!) / 0.13) ** 2))),
        0,
      );
    g.clearRect(0, 0, W, H);
    for (let i = 0; i <= 74; i += 1) {
      const x = i / 74;
      const v = evalAt(x);
      const y = toY(v);
      g.fillStyle = "#24282a";
      g.fillRect(x * (W - 3), 8, 2, H - 16);
      if (Math.abs(v) > 0.2) {
        g.fillStyle = enabled ? "#6f9f8b" : "#3f4447";
        g.fillRect(x * (W - 3), Math.min(y, H / 2), 2, Math.abs(y - H / 2));
      }
    }
    g.fillStyle = "#4a4f52";
    g.fillRect(0, H / 2 - 1, W, 1);
    g.strokeStyle = enabled ? INK_COLOR : "#5a5f63";
    g.lineWidth = 3;
    g.beginPath();
    for (let i = 0; i <= 150; i += 1) {
      const px = (i / 150) * W;
      const py = toY(evalAt(i / 150));
      if (i === 0) g.moveTo(px, py);
      else g.lineTo(px, py);
    }
    g.stroke();
  }, [eq, enabled]);

  const updateFromY = (index: number, clientY: number) => {
    const rect = wrapRef.current?.getBoundingClientRect();
    if (!rect || rect.height <= 0) return;
    const raw = ((0.5 - (clientY - rect.top) / rect.height) / 0.46) * 18;
    const clamped = Math.max(-18, Math.min(18, Math.abs(raw) < 0.7 ? 0 : Math.round(raw * 2) / 2));
    onChangeBand(index, clamped);
  };

  return (
    <>
      <div ref={wrapRef} className="lv-ch-eq">
        <canvas ref={canvasRef} width={600} height={236} aria-hidden="true" />
        {eq.map((val, idx) => (
          <div
            key={EQ_BAND_LABELS[idx]}
            className="lv-ch-eq-pt"
            role="slider"
            tabIndex={0}
            aria-label={`EQ ${EQ_BAND_LABELS[idx]}`}
            aria-valuemin={-18}
            aria-valuemax={18}
            aria-valuenow={val}
            aria-valuetext={`${val > 0 ? "+" : ""}${val.toFixed(1)} dB`}
            title={`${EQ_BAND_LABELS[idx]} (${val > 0 ? "+" : ""}${val.toFixed(1)} dB)`}
            style={{
              left: `${EQ_POINT_POSITIONS[idx]! * 100}%`,
              top: `${50 - (val / 18) * 46}%`,
            }}
            onPointerDown={(e) => {
              if (e.button !== 0) return;
              e.preventDefault();
              try {
                e.currentTarget.setPointerCapture(e.pointerId);
              } catch {
                /* jsdom */
              }
              dragBandRef.current = { pointerId: e.pointerId, index: idx };
              updateFromY(idx, e.clientY);
            }}
            onPointerMove={(e) => {
              const d = dragBandRef.current;
              if (!d || d.pointerId !== e.pointerId) return;
              updateFromY(d.index, e.clientY);
            }}
            onPointerUp={(e) => {
              if (dragBandRef.current?.pointerId === e.pointerId) dragBandRef.current = null;
            }}
            onLostPointerCapture={() => {
              dragBandRef.current = null;
            }}
            onDoubleClick={() => onChangeBand(idx, 0)}
            onKeyDown={(e) => {
              const step = e.shiftKey ? 3 : 1;
              if (e.key === "ArrowUp" || e.key === "ArrowRight") {
                e.preventDefault();
                onChangeBand(idx, Math.min(18, val + step));
              } else if (e.key === "ArrowDown" || e.key === "ArrowLeft") {
                e.preventDefault();
                onChangeBand(idx, Math.max(-18, val - step));
              }
            }}
          />
        ))}
      </div>
      <div className="lv-ch-fr" aria-hidden="true">
        <span>60</span>
        <span>250</span>
        <span>1k</span>
        <span>4k</span>
        <span>12k</span>
      </div>
    </>
  );
}

export function WholeFilmDial({
  masterDb,
  soundLayerCount,
  playing,
  readMeters,
  onChangeMasterDb,
}: {
  masterDb: number;
  soundLayerCount: number;
  playing?: boolean;
  readMeters?: () => MixerMetersSnapshot | null;
  onChangeMasterDb: (db: number) => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const dragRef = useRef<{ pointerId: number; startY: number; startDb: number } | null>(null);

  useEffect(() => {
    let raf = 0;
    const draw = () => {
      const c = canvasRef.current;
      if (c) {
        const g = c.getContext("2d");
        if (g) {
          const half = c.width / 2;
          const snap = playing ? readMeters?.() : null;
          const liveDb = snap?.masterDb ?? -90;
          const livePos = liveDb <= -60 ? 0 : faderPositionFromDb(liveDb);
          const setPos = faderPositionFromDb(masterDb);
          g.clearRect(0, 0, c.width, c.height);
          g.save();
          g.translate(half, half);
          for (let i = 0; i <= 96; i += 1) {
            const k = i / 96;
            g.save();
            g.rotate(-Math.PI * 0.8 + k * Math.PI * 1.6);
            g.fillStyle =
              k < livePos ? (k > 0.78 ? WARN_COLOR : LIT_COLOR) : k <= setPos ? INK_COLOR : TRACK_COLOR;
            g.fillRect(-1.2, -half + 2, 2.4, i % 12 === 0 ? 22 : 14);
            g.restore();
          }
          g.restore();
        }
      }
      if (playing) raf = requestAnimationFrame(draw);
    };
    draw();
    return () => cancelAnimationFrame(raf);
  }, [masterDb, playing, readMeters]);

  const clampDb = (v: number) => {
    const c = Math.max(-60, Math.min(12, v));
    return Math.abs(c) < 0.35 ? 0 : Math.round(c * 10) / 10;
  };

  return (
    <div className="lv-film-dial-bar">
      <div
        className="lv-film-dial"
        role="slider"
        tabIndex={0}
        aria-label="Volume of the whole film"
        aria-valuemin={-60}
        aria-valuemax={12}
        aria-valuenow={masterDb}
        aria-valuetext={`${formatDb(masterDb)} dB`}
        title="Pull up or down, press twice to reset"
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          e.preventDefault();
          try {
            e.currentTarget.setPointerCapture(e.pointerId);
          } catch {
            /* jsdom */
          }
          dragRef.current = { pointerId: e.pointerId, startY: e.clientY, startDb: masterDb };
        }}
        onPointerMove={(e) => {
          const d = dragRef.current;
          if (!d || d.pointerId !== e.pointerId) return;
          onChangeMasterDb(clampDb(d.startDb + (d.startY - e.clientY) * 0.15));
        }}
        onPointerUp={(e) => {
          if (dragRef.current?.pointerId === e.pointerId) dragRef.current = null;
        }}
        onLostPointerCapture={() => {
          dragRef.current = null;
        }}
        onDoubleClick={() => onChangeMasterDb(0)}
        onKeyDown={(e) => {
          const step = e.shiftKey ? 3 : 1;
          if (e.key === "ArrowUp" || e.key === "ArrowRight") {
            e.preventDefault();
            onChangeMasterDb(clampDb(masterDb + step));
          } else if (e.key === "ArrowDown" || e.key === "ArrowLeft") {
            e.preventDefault();
            onChangeMasterDb(clampDb(masterDb - step));
          }
        }}
      >
        <canvas ref={canvasRef} width={176} height={176} aria-hidden="true" />
        <b>{formatDb(masterDb)}</b>
      </div>
      <div className="lv-film-dial-copy">
        <b>Whole film</b>
        <p>
          All {soundLayerCount} sound {soundLayerCount === 1 ? "layer" : "layers"} together, in dB.
        </p>
      </div>
    </div>
  );
}

export function ChannelMixer({
  layer,
  selectedNonSoundLayerName,
  channel,
  selectedSoundClip,
  frame,
  playing,
  readMeters,
  duck,
  onToggleDuck,
  onToggleMute,
  onToggleSolo,
  onRenameLayer,
  onChangeChannel,
  onClearSoundClip,
  onChangeSoundClipVolume,
  onChangeSoundClipFades,
  onSplitSoundClip,
  onRemoveSoundClip,
}: {
  layer?: TimelineLayer;
  selectedNonSoundLayerName?: string;
  channel?: ChannelStrip;
  selectedSoundClip?: SoundClip;
  frame: number;
  playing?: boolean;
  readMeters?: () => MixerMetersSnapshot | null;
  duck?: boolean;
  onToggleDuck?: () => void;
  onToggleMute?: (layerId: string) => void;
  onToggleSolo?: (layerId: string) => void;
  onRenameLayer?: (layerId: string, name: string) => void;
  onChangeChannel?: (layerId: string, updater: (prev: ChannelStrip) => ChannelStrip) => void;
  onClearSoundClip?: () => void;
  onChangeSoundClipVolume?: (clipId: string, volume: number) => void;
  onChangeSoundClipFades?: (clipId: string, delta: { fadeIn?: number; fadeOut?: number }) => void;
  onSplitSoundClip?: (clipId: string, splitFrame: number) => void;
  onRemoveSoundClip?: (clipId: string) => void;
}) {
  const faderRef = useRef<HTMLDivElement>(null);
  const scaleRef = useRef<HTMLCanvasElement>(null);
  const meterRef = useRef<HTMLCanvasElement>(null);
  const grRef = useRef<HTMLCanvasElement>(null);
  const faderDragRef = useRef<number | null>(null);
  const peakHoldRef = useRef<[number, number]>([0, 0]);
  const [renaming, setRenaming] = useState(false);
  const [nameDraft, setNameDraft] = useState("");

  useEffect(() => {
    setRenaming(false);
  }, [layer?.id]);

  // Draw fader scale strokes whenever channel.db changes.
  useEffect(() => {
    const c = scaleRef.current;
    if (!c || !channel) return;
    const g = c.getContext("2d");
    if (!g) return;
    const H = c.height;
    const half = c.width / 2;
    const yAt = (d: number) => H - 10 - faderPositionFromDb(d) * (H - 20);
    const setPos = faderPositionFromDb(channel.db);
    g.clearRect(0, 0, c.width, H);
    for (let i = 0; i <= 42; i += 1) {
      const p = i / 42;
      g.fillStyle = p <= setPos ? "#7c8286" : TRACK_COLOR;
      const Y = Math.round(H - 10 - p * (H - 20));
      const len = 11 + 5 * Math.sin(p * Math.PI);
      g.fillRect(half - 7 - len, Y, len, 2);
      g.fillRect(half + 7, Y, len, 2);
    }
    g.fillStyle = INK_COLOR;
    for (const d of MARK_DBS) {
      const y = Math.round(yAt(d));
      g.fillRect(half - 33, y, 26, 2);
      g.fillRect(half + 7, y, 26, 2);
    }
    g.fillStyle = "#000000";
    g.fillRect(half - 2, 8, 4, H - 16);
  }, [channel?.db, layer?.id]);

  // Draw stereo peak-hold level meter & compressor gain reduction meter.
  useEffect(() => {
    if (!layer || !channel) return;
    let raf = 0;
    const drawMeters = () => {
      const snap = playing ? readMeters?.()?.channels[layer.id] : undefined;
      const leftDb = snap?.leftDb ?? -90;
      const rightDb = snap?.rightDb ?? -90;
      const reductionDb = snap?.reductionDb ?? 0;

      const mc = meterRef.current;
      if (mc) {
        const g = mc.getContext("2d");
        if (g) {
          const H = mc.height;
          g.clearRect(0, 0, mc.width, H);
          g.font = "19px sans-serif";
          g.textBaseline = "middle";
          [leftDb, rightDb].forEach((db, side) => {
            const p = db <= -60 ? 0 : faderPositionFromDb(db);
            peakHoldRef.current[side] = Math.max(p, peakHoldRef.current[side]! - 0.006);
            const hold = peakHoldRef.current[side]!;
            for (let i = 0; i <= 58; i += 1) {
              const q = i / 58;
              g.fillStyle =
                q < p
                  ? q > 0.75
                    ? WARN_COLOR
                    : LIT_COLOR
                  : Math.abs(q - hold) < 0.009 && hold > 0.02 && playing
                    ? INK_COLOR
                    : "#2b2f31";
              g.fillRect(6 + side * 38, Math.round(H - 11 - q * (H - 20)), 32, 3);
            }
          });
          g.fillStyle = "#868c91";
          for (const d of MARK_DBS) {
            g.fillText(d > 0 ? `+${d}` : d === -60 ? "off" : String(d), 90, H - 10 - faderPositionFromDb(d) * (H - 20));
          }
        }
      }

      const gr = grRef.current;
      if (gr) {
        const g = gr.getContext("2d");
        if (g) {
          g.clearRect(0, 0, gr.width, gr.height);
          for (let i = 0; i < 22; i += 1) {
            g.fillStyle = i < reductionDb * 1.4 && channel.enabled.comp ? INK_COLOR : "#2b2f31";
            g.fillRect(2, 3 + i * 5, 24, 3);
          }
        }
      }
      if (playing) raf = requestAnimationFrame(drawMeters);
    };
    drawMeters();
    return () => cancelAnimationFrame(raf);
  }, [layer?.id, channel?.enabled.comp, playing, readMeters]);

  if (!layer || !channel || !onChangeChannel) {
    return (
      <div className="lv-ch-empty">
        <StampedChannelIcon />
        <b>{selectedNonSoundLayerName ? `${selectedNonSoundLayerName} has no sound` : "No layer is chosen"}</b>
        <p>Press a sound layer in the timeline. Its mixer opens here.</p>
      </div>
    );
  }

  const patchChannel = (delta: Partial<ChannelStrip>) =>
    onChangeChannel(layer.id, (prev) => ({ ...prev, ...delta }));

  const toggleSection = (key: keyof ChannelSections) =>
    onChangeChannel(layer.id, (prev) => ({
      ...prev,
      enabled: { ...prev.enabled, [key]: !prev.enabled[key] },
    }));

  const updateFaderFromY = (clientY: number) => {
    const rect = faderRef.current?.getBoundingClientRect();
    if (!rect || rect.height <= 10) return;
    const pos = Math.max(0, Math.min(1, (rect.bottom - 5 - clientY) / (rect.height - 10)));
    const rawDb = dbFromFaderPosition(pos);
    const snapped = Math.abs(rawDb) < 0.4 ? 0 : Math.round(rawDb * 10) / 10;
    patchChannel({ db: snapped });
  };

  const isMusicLayer = layer.legacyTrack === "Music" || /music/i.test(layer.name);
  const clipForLayer = selectedSoundClip && selectedSoundClip.layerId === layer.id ? selectedSoundClip : undefined;

  return (
    <div className="lv-ch-strip" data-channel-layer-id={layer.id}>
      <header className="lv-ch-head">
        <StampedChannelIcon name={layer.name} />
        {renaming && onRenameLayer ? (
          <Input bare
            type="text"
            className="lv-lab-input"
            aria-label={`Rename ${layer.name}`}
            autoFocus
            maxLength={48}
            value={nameDraft}
            onChange={(e) => setNameDraft(e.target.value)}
            onBlur={() => {
              if (nameDraft.trim()) onRenameLayer(layer.id, nameDraft.trim());
              setRenaming(false);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                if (nameDraft.trim()) onRenameLayer(layer.id, nameDraft.trim());
                setRenaming(false);
              } else if (e.key === "Escape") {
                e.preventDefault();
                setRenaming(false);
              }
            }}
          />
        ) : (
          <b
            title="Press twice to rename"
            onDoubleClick={() => {
              if (!onRenameLayer) return;
              setNameDraft(layer.name);
              setRenaming(true);
            }}
          >
            {layer.name}
          </b>
        )}
        {onToggleMute && (
          <button
            type="button"
            className="lv-tool"
            aria-label={`Mute ${layer.name} channel`}
            aria-pressed={Boolean(layer.muted)}
            title={layer.muted ? "Sound on" : "Mute"}
            onClick={() => onToggleMute(layer.id)}
          >
            {layer.muted ? <VolumeX size={15} aria-hidden="true" /> : <Volume2 size={15} aria-hidden="true" />}
          </button>
        )}
        {onToggleSolo && (
          <button
            type="button"
            className="lv-tool"
            aria-label={`Solo ${layer.name}`}
            aria-pressed={Boolean(layer.solo)}
            title="Solo: hear only this layer"
            onClick={() => onToggleSolo(layer.id)}
          >
            <Headphones size={15} aria-hidden="true" />
          </button>
        )}
      </header>

      {clipForLayer && (
        <section className="lv-ch-plate" data-on="true">
          <div className="lv-snd-clip-head">
            <b>Only &ldquo;{clipForLayer.name}&rdquo;</b>
            {onClearSoundClip && (
              <button
                type="button"
                className="lv-tool"
                aria-label="Back to the whole layer"
                title="Back to the whole layer"
                onClick={onClearSoundClip}
              >
                <X size={13} aria-hidden="true" />
              </button>
            )}
          </div>
          {onChangeSoundClipVolume && (
            <label className="lv-sl">
              <span>Clip volume</span>
              <output>{clipForLayer.volume ?? 100}%</output>
              <i aria-hidden="true" />
              <input
                type="range"
                aria-label="Clip volume"
                min={0}
                max={150}
                value={clipForLayer.volume ?? 100}
                style={{ "--lv-v": `${((clipForLayer.volume ?? 100) / 150) * 100}%` } as React.CSSProperties}
                onChange={(ev) => onChangeSoundClipVolume(clipForLayer.id, Number(ev.target.value))}
              />
            </label>
          )}
          {onChangeSoundClipFades && (() => {
            const clipDurSec = Math.max(0.1, (clipForLayer.end - clipForLayer.start) / FPS);
            const maxFade = Math.max(0.1, Math.round((clipDurSec - 0.05) * 10) / 10);
            return (
              <>
                <label className="lv-sl">
                  <span>Clip fade in</span>
                  <output>{clipForLayer.fadeIn.toFixed(1)} s</output>
                  <i aria-hidden="true" />
                  <input
                    type="range"
                    aria-label="Clip fade in"
                    min={0}
                    max={maxFade}
                    step={0.1}
                    value={clipForLayer.fadeIn}
                    style={{ "--lv-v": `${Math.min(100, (clipForLayer.fadeIn / maxFade) * 100)}%` } as React.CSSProperties}
                    onChange={(ev) => onChangeSoundClipFades(clipForLayer.id, { fadeIn: Number(ev.target.value) })}
                  />
                </label>
                <label className="lv-sl">
                  <span>Clip fade out</span>
                  <output>{clipForLayer.fadeOut.toFixed(1)} s</output>
                  <i aria-hidden="true" />
                  <input
                    type="range"
                    aria-label="Clip fade out"
                    min={0}
                    max={maxFade}
                    step={0.1}
                    value={clipForLayer.fadeOut}
                    style={{ "--lv-v": `${Math.min(100, (clipForLayer.fadeOut / maxFade) * 100)}%` } as React.CSSProperties}
                    onChange={(ev) => onChangeSoundClipFades(clipForLayer.id, { fadeOut: Number(ev.target.value) })}
                  />
                </label>
              </>
            );
          })()}
          <div className="lv-snd-clip-actions">
            {onSplitSoundClip && (
              <button
                type="button"
                className="lv-key"
                disabled={
                  frame < clipForLayer.start + MIN_SPLIT_MARGIN_FRAMES ||
                  frame > clipForLayer.end - MIN_SPLIT_MARGIN_FRAMES
                }
                onClick={() => onSplitSoundClip(clipForLayer.id, frame)}
              >
                Split at playhead
              </button>
            )}
            {onRemoveSoundClip && (
              <button type="button" className="lv-key" onClick={() => onRemoveSoundClip(clipForLayer.id)}>
                Take sound out
              </button>
            )}
          </div>
        </section>
      )}

      <section className="lv-ch-plate lv-ch-main" data-on="true">
        <div
          ref={faderRef}
          className="lv-ch-fader"
          role="slider"
          tabIndex={0}
          aria-label={`${layer.name} volume`}
          aria-valuemin={-60}
          aria-valuemax={12}
          aria-valuenow={channel.db}
          aria-valuetext={`${formatDb(channel.db)} dB`}
          style={{ "--lv-fn": faderPositionFromDb(channel.db) } as React.CSSProperties}
          onPointerDown={(e) => {
            if (e.button !== 0) return;
            e.preventDefault();
            try {
              e.currentTarget.setPointerCapture(e.pointerId);
            } catch {
              /* jsdom */
            }
            faderDragRef.current = e.pointerId;
            updateFaderFromY(e.clientY);
          }}
          onPointerMove={(e) => {
            if (faderDragRef.current !== e.pointerId) return;
            updateFaderFromY(e.clientY);
          }}
          onPointerUp={(e) => {
            if (faderDragRef.current === e.pointerId) faderDragRef.current = null;
          }}
          onLostPointerCapture={() => {
            faderDragRef.current = null;
          }}
          onDoubleClick={() => patchChannel({ db: 0 })}
          onKeyDown={(e) => {
            const step = e.shiftKey ? 3 : 1;
            if (e.key === "ArrowUp" || e.key === "ArrowRight") {
              e.preventDefault();
              patchChannel({ db: Math.min(12, Math.round((channel.db + step) * 10) / 10) });
            } else if (e.key === "ArrowDown" || e.key === "ArrowLeft") {
              e.preventDefault();
              patchChannel({ db: Math.max(-60, Math.round((channel.db - step) * 10) / 10) });
            }
          }}
        >
          <canvas ref={scaleRef} width={112} height={352} aria-hidden="true" />
          <s aria-hidden="true" />
        </div>
        <div className="lv-ch-meter">
          <canvas ref={meterRef} width={150} height={352} aria-hidden="true" />
        </div>
        <div className="lv-ch-side">
          <div className="lv-ch-big">
            <output data-channel-db-out="true">{formatDb(channel.db)}</output>
            <small>dB</small>
          </div>
          <DecoKnob spec={KNOB_SPECS.gain} value={channel.gain} onChange={(v) => patchChannel({ gain: v })} />
          <DecoKnob spec={KNOB_SPECS.pan} value={channel.pan} onChange={(v) => patchChannel({ pan: v })} />
        </div>
      </section>

      <div className="lv-ch-presets" role="group" aria-label="Channel presets">
        {PRESET_NAMES.map((preset) => (
          <button
            key={preset}
            type="button"
            onClick={() => onChangeChannel(layer.id, (prev) => applyChannelPreset(prev, preset))}
          >
            {preset}
          </button>
        ))}
      </div>

      <section className="lv-ch-plate" data-on={String(channel.enabled.eq)}>
        <button
          type="button"
          className="lv-sw"
          role="switch"
          aria-checked={channel.enabled.eq}
          onClick={() => toggleSection("eq")}
        >
          <b>Equalizer</b>
          <i aria-hidden="true" />
        </button>
        <EqCurveEditor
          eq={channel.eq}
          enabled={channel.enabled.eq}
          onChangeBand={(idx, db) =>
            onChangeChannel(layer.id, (prev) => {
              const nextEq: [number, number, number, number] = [...prev.eq];
              nextEq[idx] = db;
              return { ...prev, eq: nextEq, enabled: { ...prev.enabled, eq: true } };
            })
          }
        />
      </section>

      <section className="lv-ch-plate" data-on={String(channel.enabled.comp)}>
        <button
          type="button"
          className="lv-sw"
          role="switch"
          aria-checked={channel.enabled.comp}
          onClick={() => toggleSection("comp")}
        >
          <b>Compressor</b>
          <i aria-hidden="true" />
        </button>
        <div className="lv-ch-krow">
          <DecoKnob
            spec={KNOB_SPECS.threshold}
            value={channel.threshold}
            onChange={(v) => patchChannel({ threshold: v })}
          />
          <DecoKnob
            spec={KNOB_SPECS.ratio}
            value={channel.ratio}
            onChange={(v) => patchChannel({ ratio: v })}
          />
          <DecoKnob
            spec={KNOB_SPECS.makeup}
            value={channel.makeup}
            onChange={(v) => patchChannel({ makeup: v })}
          />
          <div className="lv-ch-gr" title="How much it takes away now">
            <canvas ref={grRef} width={28} height={112} aria-hidden="true" />
            <small>Reduction</small>
          </div>
        </div>
      </section>

      <section className="lv-ch-plate" data-on={String(channel.enabled.noise)}>
        <button
          type="button"
          className="lv-sw"
          role="switch"
          aria-checked={channel.enabled.noise}
          onClick={() => toggleSection("noise")}
        >
          <b>Noise</b>
          <i aria-hidden="true" />
        </button>
        <div className="lv-ch-krow">
          <DecoKnob
            spec={KNOB_SPECS.noise}
            value={channel.noise}
            onChange={(v) => patchChannel({ noise: v })}
          />
          <DecoKnob
            spec={KNOB_SPECS.deEss}
            value={channel.deEss}
            onChange={(v) => patchChannel({ deEss: v })}
          />
        </div>
      </section>

      <section className="lv-ch-plate" data-on={String(channel.enabled.room)}>
        <button
          type="button"
          className="lv-sw"
          role="switch"
          aria-checked={channel.enabled.room}
          onClick={() => toggleSection("room")}
        >
          <b>Reverb and delay</b>
          <i aria-hidden="true" />
        </button>
        <div className="lv-ch-krow">
          <DecoKnob
            spec={KNOB_SPECS.reverb}
            value={channel.reverb}
            onChange={(v) => patchChannel({ reverb: v })}
          />
          <DecoKnob
            spec={KNOB_SPECS.delay}
            value={channel.delay}
            onChange={(v) => patchChannel({ delay: v })}
          />
        </div>
      </section>

      {isMusicLayer && onToggleDuck && (
        <section className="lv-ch-plate" data-on="true">
          <button
            type="button"
            className="lv-sw"
            role="switch"
            aria-checked={Boolean(duck)}
            onClick={onToggleDuck}
          >
            <span>Goes down when somebody speaks</span>
            <i aria-hidden="true" />
          </button>
        </section>
      )}
    </div>
  );
}
