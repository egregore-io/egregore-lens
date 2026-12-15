import { Artwork } from "./Artwork";
import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { FPS, timecode, type Span } from "./cut";
import { type Sequence, indexOfSource, lengthOf, splitAt, trim } from "./sequence";
import type { Stems, Track } from "./Stems";

const lanes = ["Video", "Overlay", "Captions", "Voice", "Music", "Effects"];
type Props = Span & {
  sample?: boolean;
  sourceUrl?: string;
  stems?: Stems;
  stemPeaks?: Partial<Record<Track, number[]>>;
  sequence: Sequence;
  onSequence: (updated: Sequence) => void;
  locked: boolean;
  onTransition: () => void;
  captions: Array<Span & { text: string }>;
  beats: number[];
  frame: number;
  onSeek: (frame: number) => void;
  onRange: (start: number, end: number) => void;
};
type Target = "start" | "end" | "frame";
const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(n, max));

function ClipThumb({ url, seconds, label }: { url: string; seconds: number; label: string }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const el = canvas.current;
    if (!url || !el) return;
    const decoder = document.createElement("video");
    decoder.muted = true;
    decoder.playsInline = true;
    const seek = () => { decoder.currentTime = Math.max(0, seconds); };
    decoder.onloadedmetadata = seek;
    decoder.onseeked = () => {
      el.getContext("2d")?.drawImage(decoder, 0, 0, el.width, el.height);
      decoder.removeAttribute("src");
    };
    decoder.src = url;
    return () => {
      decoder.onloadedmetadata = null;
      decoder.onseeked = null;
      decoder.removeAttribute("src");
      decoder.load();
    };
  }, [url, seconds]);
  return <canvas ref={canvas} width={96} height={30} className="lv-clip-thumb" aria-label={label} />;
}

function StemWaveform({ track, name, peaks }: { track: Track; name: string; peaks?: number[] }) {
  if (!peaks?.length) return <span title={name}>{name}</span>;
  const count = peaks.length;
  const barW = 480 / count;
  return <svg viewBox="0 0 480 30" preserveAspectRatio="none" aria-label={`${track} waveform: ${name}`}>
    {peaks.map((amp, k) => {
      const h = Math.max(2, Math.round(amp * 26));
      return <rect key={k} x={k * barW} y={(30 - h) / 2} width={Math.max(1, barW - 0.8)} height={h} />;
    })}
  </svg>;
}

export function Timeline({ sample = true, sourceUrl, stems, stemPeaks, frame, start, end, onSeek, onRange, sequence, onSequence, locked,
  captions, beats, onTransition }: Props) {
  const [snap, setSnap] = useState(true);
  const total = lengthOf(sequence);
  const pct = (n: number) => n / total * 100 + "%";
  const starts = sequence.clips.map(c => indexOfSource(sequence, c.start));
  const marker = sequence.markers.includes(frame);
  const drag = useRef<{ id: number; target: Target; offset: number }>();
  const position = (event: PointerEvent<HTMLDivElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    return Math.round((event.clientX - box.left) / Math.max(1, box.width) * total);
  };
  const nearest = (f: number) => {
    if (!snap) return f;
    const targets = [...starts, ...sequence.markers, ...beats, total];
    const best = targets.reduce((a, b) => Math.abs(f - a) <= Math.abs(f - b) ? a : b);
    return Math.abs(best - f) <= Math.min(8, total / 50) ? best : f;
  };
  function set(target: Target, n: number) {
    if (target === "start") onRange(clamp(n, 0, end - 1), end);
    else if (target === "end") onRange(start, clamp(n, start + 1, total));
    else onSeek(clamp(n, 0, total - 1));
  }
  function handle(target: Target, name: string, value: number, min: number, max: number) {
    function key(e: KeyboardEvent) {
      const step = e.shiftKey ? FPS : 1;
      const next: Record<string, number> = {
        ArrowRight: value + step, ArrowLeft: value - step, Home: min, End: max,
      };
      if (!Object.prototype.hasOwnProperty.call(next, e.key)) return;
      e.preventDefault();
      set(target, next[e.key]);
    }
    return <div role="slider" tabIndex={0} className={"lv-" + target}
      aria-label={name} aria-valuetext={timecode(value)} aria-valuenow={value}
      aria-valuemin={min} aria-valuemax={max} onKeyDown={key}
      data-handle={target} style={{ left: pct(value) }} />;
  }
  const renderAudioLane = (track: Track, fallbackIdx?: number) => {
    const lane = stems?.[track];
    if (lane) {
      return <div key={track} className="lv-lane" data-track={track} data-muted={lane.muted || undefined}>
        <StemWaveform track={track} name={lane.name} peaks={stemPeaks?.[track]} />
      </div>;
    }
    if (sample && fallbackIdx !== undefined) return tracks[fallbackIdx];
    if (sample && track === "Effects") return <div key={track} className="lv-lane" data-track={track}><span>Pop</span><span>Impact</span></div>;
    return <div key={track} className="lv-lane" data-track={track} />;
  };
  return <>
    <div className="lv-tools lv-cut-tools">
      <button disabled={locked || starts.includes(frame)} onClick={() => onSequence(splitAt(sequence, frame))}>Split</button>
      <button aria-label="Trim to range" disabled={locked || end - start === total} onClick={() => onSequence(trim(sequence, { start, end }, false))}>Trim</button>
      <button disabled={locked || end - start === total} onClick={() => onSequence(trim(sequence, { start, end }, true))}>Ripple delete</button>
      <button aria-pressed={snap} onClick={() => setSnap(!snap)} aria-label="Snap">Snap{snap && " ✓"}</button>
      <button aria-pressed={marker} disabled={locked} onClick={() => onSequence({ ...sequence, markers: marker ?
        sequence.markers.filter(m => m !== frame) : [...sequence.markers, frame].sort((a,b) => a-b) })}>
        ⚑ Marker</button>
      <button onClick={onTransition} disabled={locked}>Transition</button>
    </div>
    <div className="lv-timeline">
    <div className="lv-labels"><span>Time</span>{lanes.map((label) => <span key={label}>{label}</span>)}</div>
    <div className="lv-tracks" onPointerDown={e => {
      if (e.button !== 0 || drag.current) return;
      const target = ((e.target as HTMLElement).dataset.handle || "frame") as Target;
      e.currentTarget.setPointerCapture(e.pointerId);
      const n = position(e);
      drag.current = { id: e.pointerId, target, offset: target === "frame" ? 0 : n - (target === "start" ? start : end) };
      if (target === "frame") set(target, nearest(n));
    }} onPointerMove={e => {
      const d = drag.current;
      if (d?.id === e.pointerId) set(d.target, nearest(position(e) - d.offset));
    }} onLostPointerCapture={() => { drag.current = undefined; }}>
      <div className="lv-ruler">{[0,1,2,3,4].map(i => {
        const stamp = timecode(Math.round(total * i / 4));
        return <span key={i}>{total >= FPS * 4 ? stamp.slice(0,5) : stamp.slice(3)}</span>;
      })}</div>
      <div className="lv-lane" data-track="Video">{sequence.clips.map(c =>
        <span key={c.start} style={{ width: pct(c.end - c.start) }} title={timecode(c.start)}>
          {sample ? <Artwork source={c.start} /> : sourceUrl ? <ClipThumb url={sourceUrl} seconds={(c.start + (c.end - c.start) / 2) / FPS} label={timecode(c.start)} /> : "Clip"}
        </span>)}</div>
      <div className="lv-lane" data-track="Overlay">{sample&&<><span>Tree</span><span>◆ Fork</span></>}</div>
      <div className="lv-lane lv-captions" data-track="Captions">{sample&&!captions.length && <><span>Context</span><span>Memory</span><span>Replay</span></>}{captions.map((c,i) =>
        <span key={i} style={{left:pct(c.start),width:pct(c.end-c.start)}}>{c.text}</span>)}</div>
      {renderAudioLane("Voice", 0)}
      {renderAudioLane("Music", 1)}
      {renderAudioLane("Effects")}
      {[...sequence.markers, ...beats].map((m,i) =>
        <i className="lv-mark" data-ruler-label={m > 0 && m*4 % total === 0} key={i} style={{left:pct(m)}} />)}
      <div className="lv-window" style={{ left: pct(start), width: pct(end - start) }} />
      {handle("frame", "Playhead", frame, 0, total - 1)}
      {handle("start", "Range start", start, 0, end - 1)}
      {handle("end", "Range end", end, start + 1, total)}
    </div>
    </div>
  </>;
}

// Sample clip geometry and illustrative audio bars are static, not rebuilt per frame.
const tracks = lanes.slice(3,5).map((name, index) => {
  const i = index + 3;
  return <div key={name} className="lv-lane" data-track={name}>
          <svg viewBox="0 0 480 30" preserveAspectRatio="none" aria-hidden="true">
            {Array.from({ length: 160 }, (_, k) => {
              const height = 3 + Math.round(24 * Math.abs(Math.cos(k * i) * Math.sin(k / (i * 2))));
              return <rect key={k} x={k * 3} y={(30 - height) / 2} width="2" height={height} />;
            })}
          </svg>
  </div>;
});
