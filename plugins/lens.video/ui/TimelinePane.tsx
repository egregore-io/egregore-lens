import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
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
import { indexOfSource, lengthOf, splitAt, trim, type Sequence } from "./sequence";
import type { Stems, Track } from "./Stems";

type Props = Span & {
  sample?: boolean;
  sourceUrl?: string;
  stems?: Stems;
  stemPeaks?: Partial<Record<Track, number[]>>;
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
const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(n, max));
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

function StemWaveform({ track, name, peaks }: { track: Track; name: string; peaks?: number[] }) {
  if (!peaks?.length) return <span className="lv-snd-label" title={name}>{name}</span>;
  const count = peaks.length;
  const barW = 480 / count;
  return (
    <svg viewBox="0 0 480 24" preserveAspectRatio="none" aria-label={`${track} waveform: ${name}`}>
      {peaks.map((amp, k) => {
        const h = Math.max(2, Math.round(amp * 20));
        return <rect key={k} x={k * barW} y={(24 - h) / 2} width={Math.max(1, barW - 0.8)} height={h} />;
      })}
    </svg>
  );
}

const SAMPLE_WAVEFORMS = (["Voice", "Music"] as const).map((name, idx) => {
  const k = idx === 0 ? 3.5 : 1.7;
  return (
    <div key={name} className="lv-tl-lane lv-wave-lane" data-track={name}>
      <svg viewBox="0 0 480 24" preserveAspectRatio="none" aria-hidden="true">
        {Array.from({ length: 160 }, (_, i) => {
          const h = 2 + Math.round(18 * Math.abs(Math.cos(i * k) * Math.sin(i / (k * 2.1))));
          return <rect key={i} x={i * 3} y={(24 - h) / 2} width="1.8" height={h} />;
        })}
      </svg>
    </div>
  );
});

export function TimelinePane({
  sample = true,
  sourceUrl,
  stems,
  stemPeaks,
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

  const renderAudioLane = (track: Track, fallbackIdx?: number) => {
    const lane = stems?.[track];
    if (lane) {
      return (
        <div key={track} className="lv-tl-lane lv-wave-lane" data-track={track} data-muted={lane.muted || undefined}>
          <StemWaveform track={track} name={lane.name} peaks={stemPeaks?.[track]} />
        </div>
      );
    }
    if (sample && fallbackIdx !== undefined) return SAMPLE_WAVEFORMS[fallbackIdx];
    if (sample && track === "Effects") {
      return (
        <div key={track} className="lv-tl-lane" data-track={track}>
          <span className="lv-bit" style={{ left: "16%", width: "12%" }}>Pop</span>
          <span className="lv-bit" style={{ left: "72%", width: "14%" }}>Impact</span>
        </div>
      );
    }
    return <div key={track} className="lv-tl-lane" data-track={track} />;
  };

  const rulerStops = zoom > 2 ? 12 : zoom > 1.4 ? 9 : 7;

  return (
    <section className="lv-low" aria-label="Timeline">
      <div className="lv-tools-bar">
        <button
          type="button"
          className="lv-tool"
          aria-label="Split"
          title="Split at the line"
          disabled={locked || starts.includes(frame)}
          onClick={() => onSequence(splitAt(sequence, frame))}
        >
          <SplitIcon size={16} />
        </button>
        <button
          type="button"
          className="lv-tool"
          aria-label="Trim to range"
          title="Keep only the chosen part"
          disabled={locked || end - start === total}
          onClick={() => onSequence(trim(sequence, { start, end }, false))}
        >
          <TrimIcon size={16} />
        </button>
        <button
          type="button"
          className="lv-tool"
          aria-label="Ripple delete"
          title="Take the chosen part out"
          disabled={locked || end - start === total}
          onClick={() => onSequence(trim(sequence, { start, end }, true))}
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
          {whole ? `${shortTime(total)} · ${FPS} fps` : `${shortTime(start)} to ${shortTime(end)} chosen`}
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

      <div className="lv-tl">
        <div className="lv-labs">
          <span className="lv-corner" />
          <span>Changes</span>
          <span>Overlay</span>
          <span>Picture</span>
          <span>Titles</span>
          <span>Voice</span>
          <span>Music</span>
          <span>Effects</span>
        </div>

        <div className="lv-tl-wrap">
          <div
            ref={trackGridRef}
            className="lv-tr"
            style={{ "--lv-z": zoom } as React.CSSProperties}
            onPointerDown={(e: PointerEvent<HTMLDivElement>) => {
              if (e.button !== 0 || drag.current) return;
              if ((e.target as HTMLElement).closest(".lv-ask")) return;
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

            <div className="lv-tl-lane lv-lane-no" data-track="Changes">
              {notes.map((note) => {
                const who = note.delivery?.agentName ?? note.agentName ?? defaultAgentName;
                return (
                  <button
                    key={note.id}
                    type="button"
                    className="lv-ask"
                    data-s={note.status}
                    aria-label={`Change by ${who} (${note.status})`}
                    aria-current={note.id === selectedNoteId || undefined}
                    title={note.body}
                    style={{ left: pct(note.start), width: pct(Math.max(1, note.end - note.start)) }}
                    onClick={() => onOpenNote(note)}
                  >
                    <AgentFace name={who} seed={note.delivery?.agentId || who} />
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

            <div className="lv-tl-lane" data-track="Overlay">
              {sample && (
                <>
                  <span className="lv-bit" style={{ left: "8%", width: "26%" }}>Tree</span>
                  <span className="lv-bit" style={{ left: "70%", width: "16%" }}>◆ Fork</span>
                </>
              )}
            </div>

            <div className="lv-tl-lane lv-lane-no lv-video-lane" data-track="Video">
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

            <div className="lv-tl-lane" data-track="Captions">
              {sample && !captions.length && (
                <>
                  <span className="lv-bit" style={{ left: "4%", width: "16%" }}>Context</span>
                  <span className="lv-bit" style={{ left: "26%", width: "20%" }}>Memory</span>
                  <span className="lv-bit" style={{ left: "70%", width: "18%" }}>Replay</span>
                </>
              )}
              {captions.map((c, i) => (
                <span
                  key={i}
                  className="lv-bit"
                  style={{ left: pct(c.start), width: pct(Math.max(1, c.end - c.start)) }}
                >
                  {c.text}
                </span>
              ))}
            </div>

            {renderAudioLane("Voice", 0)}
            {renderAudioLane("Music", 1)}
            {renderAudioLane("Effects")}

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
