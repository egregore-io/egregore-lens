import type {evaluate} from "./effects";
import { FPS, type Span } from "./cut";
import { sourceFrame, type Sequence } from "./sequence";

// Mixed sources have no discrete stems. Process frequency bands; keep the
// default path dry so an untouched mix doesn't undergo filter phase shifts.
export function connectMix(audio:AudioContext,source:AudioNode,destination:AudioNode){
  const filter=(type:BiquadFilterType,hz:number,q:number)=>{
    const node=audio.createBiquadFilter();
    node.type=type;node.frequency.value=hz;node.Q.value=q;
    return node;
  };
  const speech=filter("bandpass",1550,.65);
  const detector=audio.createAnalyser();
  detector.fftSize=1024;
  const wave=new Float32Array(detector.fftSize);
  source.connect(speech).connect(detector);
  const low=filter("lowshelf",340,.7),mid=filter("peaking",1550,.65),high=filter("highshelf",4800,.7);
  source.connect(low).connect(mid).connect(high).connect(destination);
  return ({mix}:ReturnType<typeof evaluate>)=>{
    let voice=false;
    if(mix.duck){
      detector.getFloatTimeDomainData(wave);
      voice=wave.reduce((sum,v)=>sum+v*v,0)/wave.length>.0005;
    }

    const ramp=(node:BiquadFilterNode,value:number)=>{
      if(Math.abs(node.gain.value-value)>.01)node.gain.setTargetAtTime(Math.max(-60,value),audio.currentTime,.018);
    };
    ramp(low,-(voice?10:0)-(mix.reduceNoise?9:0));
    ramp(high,-(voice?6:0)-(mix.reduceNoise?10:0));
    ramp(mid,0);
  };
}

/** The rate the sounds of a film are mixed at. */
export const SOUND_RATE = 44100;

/** What one sound may take while it is read whole. Beyond it the window would stop. */
const RAM_FOR_SOUND = 2 * 1024 ** 3;

export class SoundTooLong extends Error {}

/** The length in seconds, or a word about the RAM it would need. Reads only the start of the file. */
export async function measureSound(blob: Blob, rate: number, held = 0): Promise<number> {
  const url = URL.createObjectURL(blob);
  const el = document.createElement("video");
  let seconds: number;
  try {
    seconds = await new Promise<number>((resolve, reject) => {
      el.preload = "metadata";
      el.onloadedmetadata = () => resolve(el.duration);
      el.onerror = () => reject(new Error("This sound cannot be played here."));
      el.src = url;
    });
  } finally {
    el.removeAttribute("src");
    el.load();
    URL.revokeObjectURL(url);
  }
  // Some recordings do not say how long they are: reckon with speech in small quality.
  if (!Number.isFinite(seconds)) seconds = blob.size / 8000;
  const needed = held + blob.size + seconds * rate * 2 * Float32Array.BYTES_PER_ELEMENT;
  if (needed > RAM_FOR_SOUND) {
    throw new SoundTooLong(`The sound is too long to be read whole: ${(needed / 1e9).toFixed(1)} GB of RAM needed, ${(RAM_FOR_SOUND / 1e9).toFixed(1)} GB is the most.`);
  }
  return seconds;
}

export async function decodeSound(blob: Blob, rate: number, held = 0): Promise<AudioBuffer> {
  const context = new OfflineAudioContext(2, 1, rate);
  await measureSound(blob, rate, held);
  return context.decodeAudioData(await blob.arrayBuffer());
}

/** Downsample an AudioBuffer into normalized [0..1] amplitude bars for timeline lanes. */
export function computeWaveformPeaks(buffer: AudioBuffer, bars = 96): number[] {
  const ch = buffer.getChannelData(0);
  if (!ch.length || bars < 1) return [];
  const step = Math.max(1, Math.floor(ch.length / bars));
  const out: number[] = [];
  let maxPeak = 0.001;
  for (let i = 0; i < bars; i++) {
    const a = i * step;
    const b = Math.min(ch.length, a + step);
    let peak = 0;
    for (let j = a; j < b; j += Math.max(1, Math.floor((b - a) / 64))) {
      const v = Math.abs(ch[j]);
      if (v > peak) peak = v;
    }
    if (peak > maxPeak) maxPeak = peak;
    out.push(peak);
  }
  return out.map((v) => Math.max(0.08, Math.min(1, v / maxPeak)));
}

/** Detect transient beat offsets (relative frames within range) from decoded audio energy peaks. */
export function detectBeatsInBuffer(buffer: AudioBuffer, range: Span, sequence: Sequence): number[] {
  const ch = buffer.getChannelData(0);
  const sr = buffer.sampleRate;
  const duration = Math.max(1, range.end - range.start);
  const energies: number[] = [];
  const win = Math.max(128, Math.floor(sr / FPS));
  for (let rel = 0; rel < duration; rel++) {
    const srcSec = sourceFrame(sequence, range.start + rel) / FPS;
    const startIdx = Math.floor(srcSec * sr);
    if (startIdx < 0 || startIdx >= ch.length) {
      energies.push(0);
      continue;
    }
    const endIdx = Math.min(ch.length, startIdx + win);
    let sum = 0;
    for (let i = startIdx; i < endIdx; i++) sum += ch[i] * ch[i];
    energies.push(Math.sqrt(sum / Math.max(1, endIdx - startIdx)));
  }
  if (!energies.length) return [];
  const avg = energies.reduce((a, b) => a + b, 0) / energies.length;
  if (avg < 0.001) return [];
  const threshold = avg * 1.45;
  const minGap = Math.max(6, Math.round(FPS * 0.35));
  const beats: number[] = [];
  for (let i = 1; i < energies.length - 1; i++) {
    if (energies[i] >= threshold && energies[i] >= energies[i - 1] && energies[i] > energies[i + 1]) {
      if (!beats.length || i - beats[beats.length - 1] >= minGap) beats.push(i);
    }
  }
  return beats.slice(0, 64);
}

/** Decode a media URL (or prefer an already-decoded Music stem) and detect real beat offsets. */
export async function detectAudioBeats(
  url: string,
  range: Span,
  sequence: Sequence,
  stemBuffer?: AudioBuffer,
): Promise<number[]> {
  if (stemBuffer) return detectBeatsInBuffer(stemBuffer, range, sequence);
  if (!url || typeof OfflineAudioContext === "undefined") return [];
  try {
    const res = await fetch(url);
    const decoded = await decodeSound(await res.blob(), 24000);
    return detectBeatsInBuffer(decoded, range, sequence);
  } catch (reason) {
    if (reason instanceof SoundTooLong) throw reason;
    return [];
  }
}
