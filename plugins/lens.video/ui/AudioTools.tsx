import { useEffect, useState } from "react";
import { decodeSound, SoundTooLong } from "./audio";
import { type Span, FPS, timecode } from "./cut";
import { type Sequence, sourceFrame, trim } from "./sequence";
import type { SpeechModelOption } from "./storage";

type Cue = Span & { text: string };
type Props = {
  tool: "Auto captions" | "Cut silences";
  url: string;
  range: Span;
  sequence: Sequence;
  speechModel?: string;
  speechModels?: SpeechModelOption[];
  onSpeechModel?: (model: string) => void;
  transcribe?: (pcm: string, model?: string) => Promise<Cue[]>;
  onClose: () => void;
  onCut: (s: Sequence) => void;
  onCaptions: (lines: Cue[]) => void;
};

export function silences(samples: Float32Array, range: Span) {
  const spans: Span[] = [];
  let start = 0;
  const frames = range.end - range.start;
  for (let f = 0; f <= frames; f++) {
    const a = Math.round(f * 16000 / FPS);
    const b = Math.round((f + 1) * 16000 / FPS);
    let power = 0;
    for (let i = a; i < b; i++) power += (samples[i] ?? 0) ** 2;
    if (f === frames || power / Math.max(1, b - a) > 0.0001) {
      if (f - start >= 15) spans.push({ start: range.start + start + 3, end: range.start + f - 3 });
      start = f + 1;
    }
  }
  return spans;
}

function encode(samples: Float32Array) {
  const pcm = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i++) pcm[i] = Math.round(Math.max(-1, Math.min(1, samples[i])) * 32767);
  let raw = "";
  const bytes = new Uint8Array(pcm.buffer);
  for (let i = 0; i < bytes.length; i += 8192) raw += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(raw);
}

const FALLBACK_MODELS: SpeechModelOption[] = [
  { id: "openai/whisper-base", label: "Whisper Base (fast, default)", cached: true },
  { id: "openai/whisper-large-v3-turbo", label: "Whisper Large v3 Turbo (higher accuracy)", cached: true },
];

export function AudioTools({
  tool,
  url,
  range,
  sequence,
  speechModel = "openai/whisper-base",
  speechModels,
  onSpeechModel,
  transcribe,
  onClose,
  onCut,
  onCaptions,
}: Props) {
  const [items, set] = useState<Cue[]>([]);
  const [status, message] = useState("Analysing audio…");
  const [model, setModel] = useState(speechModel);
  const cutting = tool === "Cut silences";
  const models = speechModels?.length ? speechModels : FALLBACK_MODELS;

  useEffect(() => {
    const ctl = new AbortController();
    const signal = ctl.signal;
    set([]);
    message(cutting ? "Scanning for silent pauses…" : `Transcribing with ${model}…`);
    async function run() {
      if (!url) throw Error("Open the clip first.");
      const source = await fetch(url, { signal });
      const audio = await decodeSound(await source.blob(), 16000);
      signal.throwIfAborted();
      const count = range.end - range.start;
      const samples = new Float32Array(Math.ceil(count * 16000 / FPS));
      for (let c = 0; c < audio.numberOfChannels; c++) {
        const data = audio.getChannelData(c);
        for (let f = 0; f < count; f++) {
          const i = Math.round(f * 16000 / FPS);
          const j = Math.round((f + 1) * 16000 / FPS);
          const offset = Math.round(sourceFrame(sequence, f + range.start) * 16000 / FPS);
          for (let k = i; k < j; k++) samples[k] += (data[offset + k - i] ?? 0) / audio.numberOfChannels;
        }
      }
      if (cutting) {
        const spans = silences(samples, range);
        set(spans.map((s) => ({ ...s, text: "Silence" })));
        message(spans.length ? `Found ${spans.length} silent pause${spans.length === 1 ? "" : "s"}. Review before ripple delete.` : "No pauses over half a second.");
        return;
      }
      if (!transcribe) throw Error("Local transcription is unavailable.");
      const lines: Cue[] = [];
      // Send up to 90 seconds per single-pass backend call so Whisper weights load once instead of every 10s.
      const windowFrames = FPS * 90;
      for (let offset = 0; offset < count; offset += windowFrames) {
        signal.throwIfAborted();
        const start = range.start + offset;
        const endOffset = Math.min(count, offset + windowFrames);
        message(`Transcribing ${timecode(start).slice(0, 5)}–${timecode(range.start + endOffset).slice(0, 5)} (${model})…`);
        const slice = samples.subarray(Math.round(offset * 16000 / FPS), Math.round(endOffset * 16000 / FPS));
        const result = await transcribe(encode(slice), model);
        signal.throwIfAborted();
        for (const line of result) {
          const a = start + line.start;
          const b = Math.min(range.end, start + line.end);
          if (b > a && a >= start && line.text.trim()) lines.push({ start: a, end: b, text: line.text.trim() });
        }
      }
      set(lines);
      message(lines.length ? `Generated ${lines.length} caption line${lines.length === 1 ? "" : "s"}. Edit before applying.` : "No speech detected.");
    }
    void run().catch((reason) => {
      if (!signal.aborted) {
        message(reason instanceof SoundTooLong ? reason.message : cutting ? "Could not decode audio (clip may have no audio track)." : `Could not transcribe with ${model}. Check clip audio and cached offline Whisper models.`);
      }
    });
    return () => ctl.abort();
  }, [url, range, sequence, cutting, transcribe, model]);

  return <section className="lv-tool-panel">
    <div className="lv-tool-head">
      <h3>{tool}</h3>
      <button type="button" className="lv-key lv-key-bare" onClick={onClose}>Close</button>
    </div>
    {!cutting && (
      <details className="lv-model-disclosure">
        <summary>Speech model · {models.find((m) => m.id === model)?.label ?? model}</summary>
        <label>
          <select
            aria-label="Speech model"
            value={model}
            onChange={(e) => {
              setModel(e.target.value);
              onSpeechModel?.(e.target.value);
            }}
          >
            {models.map((m) => (
              <option key={m.id} value={m.id}>{m.label}{m.cached ? "" : " (not cached)"}</option>
            ))}
          </select>
        </label>
      </details>
    )}
    <p className="lv-hint" role="status">{status}</p>
    {items.map((item, i) => <label key={i} className="lv-tool-item"><span>{timecode(item.start)} – {timecode(item.end)}</span>
      {!cutting && <textarea className="lv-write" rows={2} aria-label={"Caption " + (i + 1)} maxLength={120} value={item.text}
        onChange={(e) => set(items.map((x, n) => n === i ? { ...x, text: e.target.value } : x))} />}</label>)}
    <div className="lv-actions">
      {items.length > 0 && <button type="button" className="lv-key lv-key-main" onClick={() => {
        if (cutting) onCut(items.reduceRight((s, item) => trim(s, item, true), sequence));
        else onCaptions(items.filter((i) => i.text.trim()));
      }}>{cutting ? "Ripple delete pauses" : "Apply captions"}</button>}
      <button type="button" className="lv-key" onClick={onClose}>Cancel</button>
    </div>
  </section>;
}
