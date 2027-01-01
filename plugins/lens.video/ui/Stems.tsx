import { useEffect, useState } from "react";
import { FPS } from "./cut";
import { decodeSound, measureSound, SOUND_RATE, SoundTooLong } from "./audio";
import { useMedia } from "./media";
import {
  resolveSoundChannel,
  soundClipEnvelope,
  type SoundClip,
  type SoundLayerMedia,
  type TimelineLayer,
} from "./layers";
import {
  dbToLinear,
  defaultChannelStrip,
  EQ_BAND_FREQUENCIES,
  isSoundLayerAudible,
  type ChannelStrip,
  type MixerMetersSnapshot,
} from "./mixer";
import type { VideoStorage } from "./storage";

export const tracks = ["Voice", "Music", "Effects"] as const;
export type Track = (typeof tracks)[number];
export type Stems = Partial<Record<Track, { name: string; id: string; muted: boolean; level: number }>>;

export type AudioLayerEntry = {
  id: string;
  name: string;
  mediaId?: string;
  mediaName?: string;
  muted: boolean;
  solo: boolean;
  level: number;
  channel: ChannelStrip;
  legacyTrack?: Track;
};

export function soundEntriesFrom(
  stems?: Stems,
  soundLayers?: readonly TimelineLayer[],
): AudioLayerEntry[] {
  if (soundLayers && soundLayers.length > 0) {
    return soundLayers.map((layer) => ({
      id: layer.id,
      name: layer.name,
      mediaId: layer.media?.id,
      mediaName: layer.media?.name,
      muted: Boolean(layer.muted),
      solo: Boolean(layer.solo),
      level: layer.level ?? 100,
      channel: resolveSoundChannel(layer),
      legacyTrack: layer.legacyTrack,
    }));
  }
  return tracks.map((track) => {
    const lane = stems?.[track];
    const level = lane?.level ?? 100;
    return {
      id: track,
      name: track,
      mediaId: lane?.id,
      mediaName: lane?.name,
      muted: Boolean(lane?.muted),
      solo: false,
      level,
      channel: defaultChannelStrip(level),
      legacyTrack: track,
    };
  });
}

function SoundLayerRow({
  entry,
  store,
  onMedia,
  onLevel,
  onToggleMute,
}: {
  entry: AudioLayerEntry;
  store?: VideoStorage;
  onMedia: (media: SoundLayerMedia | undefined) => void;
  onLevel: (level: number) => void;
  onToggleMute: () => void;
}) {
  const source = useMedia(store, entry.mediaId);
  const [status, set] = useState("");
  const placeholder =
    entry.legacyTrack === "Voice"
      ? "Narration"
      : entry.legacyTrack === "Music"
        ? "Music"
        : entry.legacyTrack === "Effects"
          ? "Impact"
          : entry.name;

  return (
    <div className="lv-stem">
      <label>
        ∿　{entry.mediaName ?? `${placeholder} · Import`}
        <input
          type="file"
          aria-label={`Import ${entry.name}`}
          disabled={!store || status === "Loading…"}
          accept="audio/wav,audio/mpeg,audio/ogg,audio/webm,audio/mp4,audio/x-wav"
          onChange={async (e) => {
            const file = e.currentTarget.files?.[0];
            e.currentTarget.value = "";
            if (!file || !store) return;
            set("Loading…");
            try {
              if (!file.type.startsWith("audio/")) throw Error("Choose a sound file.");
              await measureSound(file, SOUND_RATE);
              const id = await store.putMedia(file);
              onMedia({ name: file.name.slice(0, 120), id });
              set("");
            } catch (reason) {
              set(reason instanceof Error ? reason.message : "This sound could not be loaded.");
            }
          }}
        />
      </label>
      {(status || source?.error) && <small role="status">{status || source?.error}</small>}
      {entry.mediaId && (
        <>
          {source?.url && <audio aria-label={`Audition ${entry.name}`} controls src={source.url} />}
          <div className="lv-actions">
            <input
              type="range"
              min={0}
              max={100}
              aria-label={`${entry.name} level`}
              value={entry.level}
              onChange={(e) => onLevel(Number(e.target.value))}
            />
            <button type="button" aria-pressed={entry.muted} onClick={onToggleMute}>
              {entry.muted ? "Unmute" : "Mute"} {entry.name}
            </button>
            <button type="button" aria-label={`Remove ${entry.name}`} onClick={() => onMedia(undefined)}>
              ×
            </button>
          </div>
        </>
      )}
    </div>
  );
}

export function AudioBin({
  store,
  stems = {},
  change,
  soundLayers,
  onSetLayerMedia,
  onSetLayerLevel,
  onToggleLayerMute,
}: {
  store?: VideoStorage;
  stems?: Stems;
  change: (s: Stems) => void;
  soundLayers?: readonly TimelineLayer[];
  onSetLayerMedia?: (layerId: string, media: SoundLayerMedia | undefined) => void;
  onSetLayerLevel?: (layerId: string, level: number) => void;
  onToggleLayerMute?: (layerId: string) => void;
}) {
  if (soundLayers && soundLayers.length > 0 && onSetLayerMedia && onSetLayerLevel && onToggleLayerMute) {
    const entries = soundEntriesFrom(stems, soundLayers);
    return (
      <>
        {entries.map((entry) => (
          <SoundLayerRow
            key={entry.id}
            entry={entry}
            store={store}
            onMedia={(media) => onSetLayerMedia(entry.id, media)}
            onLevel={(level) => onSetLayerLevel(entry.id, level)}
            onToggleMute={() => onToggleLayerMute(entry.id)}
          />
        ))}
      </>
    );
  }
  return (
    <>
      {tracks.map((track) => {
        const lane = stems[track];
        return (
          <SoundLayerRow
            key={track}
            entry={{
              id: track,
              name: track,
              mediaId: lane?.id,
              mediaName: lane?.name,
              muted: Boolean(lane?.muted),
              solo: false,
              level: lane?.level ?? 100,
              channel: defaultChannelStrip(lane?.level ?? 100),
              legacyTrack: track,
            }}
            store={store}
            onMedia={(media) =>
              change({
                ...stems,
                [track]: media ? { name: media.name, id: media.id, muted: false, level: 100 } : undefined,
              })
            }
            onLevel={(level) => {
              if (!lane) return;
              change({ ...stems, [track]: { ...lane, level } });
            }}
            onToggleMute={() => {
              if (!lane) return;
              change({ ...stems, [track]: { ...lane, muted: !lane.muted } });
            }}
          />
        );
      })}
    </>
  );
}

export type Buffers = Record<string, AudioBuffer>;

export function useStemBuffers(
  store?: VideoStorage,
  stems?: Stems,
  soundLayers?: readonly TimelineLayer[],
  soundClips?: readonly SoundClip[],
) {
  const [data, set] = useState<{ buffers: Buffers; error?: string }>({ buffers: {} });
  const entries = soundEntriesFrom(stems, soundLayers);
  const clipSig = (soundClips ?? []).map((c) => c.mediaId).filter(Boolean).sort().join(",");
  const sig = `${entries.map((e) => `${e.id}:${e.mediaId ?? ""}`).join("|")}#${clipSig}`;

  useEffect(() => {
    const ctl = new AbortController();
    set({ buffers: {} });
    const hasAny = entries.some((e) => Boolean(e.mediaId)) || (soundClips ?? []).some((c) => Boolean(c.mediaId));
    if (store && hasAny) {
      void loadAudioLayerBuffers(store, entries, ctl.signal, soundClips)
        .then((buffers) => {
          if (!ctl.signal.aborted) set({ buffers });
        })
        .catch((reason) => {
          if (!ctl.signal.aborted) set({ buffers: {}, error: reason instanceof SoundTooLong ? reason.message : "Audio lane unavailable" });
        });
    }
    return () => ctl.abort();
  }, [store, sig]);
  return data;
}

export async function loadAudioLayerBuffers(
  store: VideoStorage,
  entries: readonly AudioLayerEntry[],
  signal: AbortSignal,
  soundClips?: readonly SoundClip[],
): Promise<Buffers> {
  const buffers: Buffers = {};
  const byMediaId = new Map<string, AudioBuffer>();
  let held = 0;
  const decodeMedia = async (mediaId: string): Promise<AudioBuffer> => {
    let decoded = byMediaId.get(mediaId);
    if (!decoded) {
      const blob = await store.getMedia(mediaId, signal);
      decoded = await decodeSound(blob, SOUND_RATE, held);
      signal.throwIfAborted();
      held += decoded.length * decoded.numberOfChannels * Float32Array.BYTES_PER_ELEMENT;
      byMediaId.set(mediaId, decoded);
    }
    buffers[mediaId] = decoded;
    return decoded;
  };
  for (const entry of entries) {
    if (!entry.mediaId) continue;
    const decoded = await decodeMedia(entry.mediaId);
    buffers[entry.id] = decoded;
    if (entry.legacyTrack) buffers[entry.legacyTrack] = decoded;
  }
  for (const clip of soundClips ?? []) {
    if (!clip.mediaId) continue;
    await decodeMedia(clip.mediaId);
  }
  return buffers;
}

export async function loadStems(
  store: VideoStorage,
  stems: Stems | undefined,
  signal: AbortSignal,
): Promise<Buffers> {
  return loadAudioLayerBuffers(store, soundEntriesFrom(stems), signal);
}

function createRoomImpulse(context: AudioContext): AudioBuffer | null {
  if (typeof context.createBuffer !== "function") return null;
  const sampleRate = context.sampleRate || 44100;
  const length = Math.max(1, Math.floor(sampleRate * 0.9));
  const buffer = context.createBuffer(2, length, sampleRate);
  let seed = 0x51a7c3d1;
  const nextRand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return (seed / 0xffffffff) * 2 - 1;
  };
  for (let ch = 0; ch < 2; ch += 1) {
    const data = buffer.getChannelData(ch);
    for (let i = 0; i < length; i += 1) {
      const decay = Math.exp((-4.5 * i) / length);
      data[i] = nextRand() * decay;
    }
  }
  return buffer;
}

type ChannelNodes = {
  input: GainNode;
  eq: BiquadFilterNode[];
  noiseHp?: BiquadFilterNode;
  noiseLp?: BiquadFilterNode;
  deEss?: BiquadFilterNode;
  comp?: DynamicsCompressorNode;
  makeup: GainNode;
  dry: GainNode;
  delay?: DelayNode;
  delayWet?: GainNode;
  reverb?: ConvolverNode;
  reverbWet?: GainNode;
  panner?: StereoPannerNode;
  fader: GainNode;
  leftAnalyser?: AnalyserNode;
  rightAnalyser?: AnalyserNode;
  disconnect: () => void;
};

function buildChannelNodes(
  context: AudioContext,
  master: AudioNode,
  impulse: AudioBuffer | null,
): ChannelNodes {
  const input = context.createGain();
  if ("channelCount" in input) {
    try {
      input.channelCount = 2;
      input.channelCountMode = "explicit";
      input.channelInterpretation = "speakers";
    } catch {
      /* mock AudioContext */
    }
  }
  const makeup = context.createGain();
  const dry = context.createGain();
  const fader = context.createGain();
  const disposable: AudioNode[] = [input, makeup, dry, fader];

  let head: AudioNode = input;
  const eq: BiquadFilterNode[] = [];
  if (typeof context.createBiquadFilter === "function") {
    const types: BiquadFilterType[] = ["lowshelf", "peaking", "peaking", "highshelf"];
    for (let i = 0; i < 4; i += 1) {
      const f = context.createBiquadFilter();
      f.type = types[i]!;
      f.frequency.value = EQ_BAND_FREQUENCIES[i]!;
      if (types[i] === "peaking") f.Q.value = 1.0;
      f.gain.value = 0;
      head.connect(f);
      head = f;
      eq.push(f);
      disposable.push(f);
    }
  }

  let noiseHp: BiquadFilterNode | undefined;
  let noiseLp: BiquadFilterNode | undefined;
  let deEss: BiquadFilterNode | undefined;
  if (typeof context.createBiquadFilter === "function") {
    noiseHp = context.createBiquadFilter();
    noiseHp.type = "highpass";
    noiseHp.frequency.value = 20;
    noiseLp = context.createBiquadFilter();
    noiseLp.type = "lowpass";
    noiseLp.frequency.value = 20000;
    deEss = context.createBiquadFilter();
    deEss.type = "peaking";
    deEss.frequency.value = 6500;
    deEss.Q.value = 2.4;
    deEss.gain.value = 0;
    head.connect(noiseHp);
    noiseHp.connect(noiseLp);
    noiseLp.connect(deEss);
    head = deEss;
    disposable.push(noiseHp, noiseLp, deEss);
  }

  let comp: DynamicsCompressorNode | undefined;
  if (typeof context.createDynamicsCompressor === "function") {
    comp = context.createDynamicsCompressor();
    comp.threshold.value = 0;
    comp.ratio.value = 1;
    if (comp.attack) comp.attack.value = 0.01;
    if (comp.release) comp.release.value = 0.2;
    head.connect(comp);
    head = comp;
    disposable.push(comp);
  }

  head.connect(makeup);
  const mixPoint = context.createGain();
  disposable.push(mixPoint);
  makeup.connect(dry);
  dry.connect(mixPoint);

  let delay: DelayNode | undefined;
  let delayWet: GainNode | undefined;
  if (typeof context.createDelay === "function") {
    delay = context.createDelay(1.0);
    delay.delayTime.value = 0.22;
    delayWet = context.createGain();
    delayWet.gain.value = 0;
    makeup.connect(delay);
    delay.connect(delayWet);
    delayWet.connect(mixPoint);
    disposable.push(delay, delayWet);
  }

  let reverb: ConvolverNode | undefined;
  let reverbWet: GainNode | undefined;
  if (impulse && typeof context.createConvolver === "function") {
    reverb = context.createConvolver();
    reverb.buffer = impulse;
    reverbWet = context.createGain();
    reverbWet.gain.value = 0;
    makeup.connect(reverb);
    reverb.connect(reverbWet);
    reverbWet.connect(mixPoint);
    disposable.push(reverb, reverbWet);
  }

  let panner: StereoPannerNode | undefined;
  let tail: AudioNode = mixPoint;
  if (typeof context.createStereoPanner === "function") {
    panner = context.createStereoPanner();
    panner.pan.value = 0;
    tail.connect(panner);
    tail = panner;
    disposable.push(panner);
  }

  tail.connect(fader);
  fader.connect(master);

  let leftAnalyser: AnalyserNode | undefined;
  let rightAnalyser: AnalyserNode | undefined;
  if (typeof context.createChannelSplitter === "function" && typeof context.createAnalyser === "function") {
    const splitter = context.createChannelSplitter(2);
    leftAnalyser = context.createAnalyser();
    rightAnalyser = context.createAnalyser();
    leftAnalyser.fftSize = 256;
    rightAnalyser.fftSize = 256;
    fader.connect(splitter);
    splitter.connect(leftAnalyser, 0);
    splitter.connect(rightAnalyser, 1);
    disposable.push(splitter, leftAnalyser, rightAnalyser);
  }

  return {
    input,
    eq,
    noiseHp,
    noiseLp,
    deEss,
    comp,
    makeup,
    dry,
    delay,
    delayWet,
    reverb,
    reverbWet,
    panner,
    fader,
    leftAnalyser,
    rightAnalyser,
    disconnect: () => {
      for (const n of disposable) {
        try {
          n.disconnect();
        } catch {
          /* ignore */
        }
      }
    },
  };
}

function applyChannelParams(
  nodes: ChannelNodes,
  channel: ChannelStrip,
  linearOutputScale: number,
  now: number,
) {
  const setParam = (param: AudioParam | undefined, val: number) => {
    if (!param) return;
    if (typeof param.setTargetAtTime === "function") param.setTargetAtTime(val, now, 0.01);
    else param.value = val;
  };
  setParam(nodes.input.gain, dbToLinear(channel.gain));
  for (let i = 0; i < nodes.eq.length; i += 1) {
    setParam(nodes.eq[i]!.gain, channel.enabled.eq ? channel.eq[i]! : 0);
  }
  if (nodes.noiseHp && nodes.noiseLp && nodes.deEss) {
    const noiseActive = channel.enabled.noise && channel.noise > 0;
    setParam(nodes.noiseHp.frequency, noiseActive ? 60 + channel.noise * 1.4 : 20);
    setParam(nodes.noiseLp.frequency, noiseActive ? Math.max(4000, 16000 - channel.noise * 60) : 20000);
    setParam(
      nodes.deEss.gain,
      channel.enabled.noise && channel.deEss > 0 ? -(channel.deEss / 100) * 12 : 0,
    );
  }
  if (nodes.comp) {
    setParam(nodes.comp.threshold, channel.enabled.comp ? channel.threshold : 0);
    setParam(nodes.comp.ratio, channel.enabled.comp ? channel.ratio : 1);
  }
  setParam(nodes.makeup.gain, channel.enabled.comp ? dbToLinear(channel.makeup) : 1);
  if (nodes.delayWet) {
    setParam(nodes.delayWet.gain, channel.enabled.room ? (channel.delay / 100) * 0.45 : 0);
  }
  if (nodes.reverbWet) {
    setParam(nodes.reverbWet.gain, channel.enabled.room ? (channel.reverb / 100) * 0.5 : 0);
  }
  if (nodes.panner) {
    setParam(nodes.panner.pan, Math.max(-1, Math.min(1, channel.pan / 100)));
  }
  setParam(nodes.fader.gain, dbToLinear(channel.db) * linearOutputScale);
}

function analyserRmsDb(analyser: AnalyserNode | undefined, scratch: Float32Array): number {
  if (!analyser || typeof analyser.getFloatTimeDomainData !== "function") return -90;
  analyser.getFloatTimeDomainData(scratch as unknown as Parameters<AnalyserNode["getFloatTimeDomainData"]>[0]);
  let sum = 0;
  for (let i = 0; i < scratch.length; i += 1) sum += scratch[i]! * scratch[i]!;
  const rms = Math.sqrt(sum / Math.max(1, scratch.length));
  return rms > 1e-5 ? Math.max(-60, Math.min(12, 20 * Math.log10(rms * 1.4))) : -90;
}

export function stemMixer(context: AudioContext, out: AudioNode) {
  const master = context.createGain();
  master.connect(out);
  let masterAnalyser: AnalyserNode | undefined;
  if (typeof context.createAnalyser === "function") {
    masterAnalyser = context.createAnalyser();
    masterAnalyser.fftSize = 256;
    master.connect(masterAnalyser);
  }
  const impulse = createRoomImpulse(context);
  const channels = new Map<string, ChannelNodes>();
  const active = new Map<
    string,
    { node: AudioBufferSourceNode; offset: number; when: number; clipId?: string }
  >();
  const scratch = new Float32Array(new ArrayBuffer(256 * 4));
  let lastMasterDb = 0;

  function ensureChannel(key: string): ChannelNodes {
    let ch = channels.get(key);
    if (!ch) {
      ch = buildChannelNodes(context, master, impulse);
      channels.set(key, ch);
    }
    return ch;
  }

  function stop(key: string) {
    const item = active.get(key);
    if (item) {
      try {
        item.node.stop();
      } catch {
        /* ignore */
      }
      try {
        item.node.disconnect();
      } catch {
        /* ignore */
      }
      active.delete(key);
    }
  }

  function disposeChannel(key: string) {
    stop(key);
    const ch = channels.get(key);
    if (ch) {
      try {
        if (typeof ch.fader.gain.cancelScheduledValues === "function") {
          ch.fader.gain.cancelScheduledValues(context.currentTime);
        }
        if (typeof ch.fader.gain.setValueAtTime === "function") {
          ch.fader.gain.setValueAtTime(0, context.currentTime);
        } else {
          ch.fader.gain.value = 0;
        }
      } catch {
        /* ignore */
      }
      ch.disconnect();
      channels.delete(key);
    }
  }

  return {
    master,
    pause: () => {
      for (const key of [...active.keys()]) stop(key);
      for (const key of [...channels.keys()]) disposeChannel(key);
    },
    setMasterDb: (masterDb: number) => {
      lastMasterDb = masterDb;
      const masterLinear = dbToLinear(masterDb);
      if (typeof master.gain.setTargetAtTime === "function") {
        master.gain.setTargetAtTime(masterLinear, context.currentTime, 0.01);
      } else {
        master.gain.value = masterLinear;
      }
    },
    readMeters: (): MixerMetersSnapshot => {
      const chSnap: MixerMetersSnapshot["channels"] = {};
      for (const [id, nodes] of channels.entries()) {
        const leftDb = analyserRmsDb(nodes.leftAnalyser, scratch);
        const rightDb = analyserRmsDb(nodes.rightAnalyser, scratch);
        const reductionDb =
          nodes.comp && typeof nodes.comp.reduction === "number" ? Math.max(0, -nodes.comp.reduction) : 0;
        chSnap[id] = { leftDb, rightDb, reductionDb };
      }
      const mDb = analyserRmsDb(masterAnalyser, scratch);
      return {
        channels: chSnap,
        masterDb: lastMasterDb <= -59.5 ? -90 : mDb,
      };
    },
    tick(
      stems: Stems | undefined,
      buffers: Buffers,
      at: number,
      speed: number,
      mix: { track: string; gain: number; duck: boolean; reduceNoise: boolean },
      soundLayers?: readonly TimelineLayer[],
      soundClips?: readonly SoundClip[],
      timelineAt?: number,
      masterDb = 0,
    ) {
      lastMasterDb = masterDb;
      const masterLinear = dbToLinear(masterDb);
      if (typeof master.gain.setTargetAtTime === "function") {
        master.gain.setTargetAtTime(masterLinear, context.currentTime, 0.01);
      } else {
        master.gain.value = masterLinear;
      }

      const entries = soundEntriesFrom(stems, soundLayers);
      const entryIds = new Set(entries.map((e) => e.id));
      for (const key of [...active.keys()]) {
        if (!entryIds.has(key)) stop(key);
      }
      for (const key of [...channels.keys()]) {
        if (!entryIds.has(key)) disposeChannel(key);
      }

      const clipsByLayer = new Map<string, SoundClip[]>();
      for (const clip of soundClips ?? []) {
        const list = clipsByLayer.get(clip.layerId) ?? [];
        list.push(clip);
        clipsByLayer.set(clip.layerId, list);
      }
      const tlSec = timelineAt ?? at;

      const voiceEntry = entries.find((e) => e.legacyTrack === "Voice" || e.name.toLowerCase() === "voice");
      let duck = false;
      if (
        mix.duck &&
        voiceEntry &&
        isSoundLayerAudible(entries, voiceEntry.id) &&
        dbToLinear(voiceEntry.channel.db) > 0
      ) {
        const voiceClips = clipsByLayer.get(voiceEntry.id);
        if (voiceClips && voiceClips.length > 0) {
          const activeVoice = voiceClips.find((c) => tlSec >= c.start / FPS && tlSec < c.end / FPS);
          const vBuf = activeVoice ? buffers[activeVoice.mediaId] : undefined;
          if (activeVoice && vBuf) {
            const vOffset = activeVoice.sourceStart / FPS + (tlSec - activeVoice.start / FPS);
            const data = vBuf.getChannelData(0);
            const idx = Math.floor(vOffset * vBuf.sampleRate);
            const env = soundClipEnvelope(activeVoice, tlSec);
            if (idx >= 0 && idx < data.length && env > 0.05) {
              duck = data.subarray(idx, idx + 1024).some((x) => Math.abs(x * env) > 0.035);
            }
          }
        } else {
          const voiceBuf = buffers[voiceEntry.id] ?? buffers.Voice;
          if (voiceBuf) {
            const data = voiceBuf.getChannelData(0);
            const i = Math.floor(at * voiceBuf.sampleRate);
            duck = data.subarray(i, i + 1024).some((x) => Math.abs(x) > 0.035);
          }
        }
      }

      for (const entry of entries) {
        if (!isSoundLayerAudible(entries, entry.id) || dbToLinear(entry.channel.db) <= 0) {
          disposeChannel(entry.id);
          continue;
        }
        const layerClips = clipsByLayer.get(entry.id);
        let buf: AudioBuffer | undefined;
        let offset = at;
        let clipGain = 1;
        let clipId: string | undefined;

        if (layerClips && layerClips.length > 0) {
          const activeClip = layerClips.find((c) => tlSec >= c.start / FPS && tlSec < c.end / FPS);
          if (!activeClip) {
            stop(entry.id);
            continue;
          }
          buf = buffers[activeClip.mediaId];
          offset = activeClip.sourceStart / FPS + (tlSec - activeClip.start / FPS);
          const env = soundClipEnvelope(activeClip, tlSec);
          clipGain = ((activeClip.volume ?? 100) / 100) * env;
          clipId = activeClip.id;
          if (!buf || offset < 0 || offset >= buf.duration) {
            stop(entry.id);
            continue;
          }
        } else {
          buf = buffers[entry.id];
          if (!buf || !entry.mediaId || at >= buf.duration) {
            stop(entry.id);
            continue;
          }
        }

        const chNodes = ensureChannel(entry.id);
        let item = active.get(entry.id);
        if (
          !item ||
          item.clipId !== clipId ||
          item.node.buffer !== buf ||
          speed !== item.node.playbackRate.value ||
          Math.abs(item.offset + (context.currentTime - item.when) * speed - offset) > 0.12
        ) {
          stop(entry.id);
          const node = context.createBufferSource();
          node.buffer = buf;
          node.playbackRate.value = speed;
          node.connect(chNodes.input);
          node.start(0, offset);
          item = { node, offset, when: context.currentTime, clipId };
          active.set(entry.id, item);
        }
        const matchesTrack =
          mix.track === "Mix" || mix.track === entry.id || mix.track === entry.name || mix.track === entry.legacyTrack;
        const isMusic = entry.legacyTrack === "Music" || entry.name.toLowerCase() === "music";
        const outputScale = clipGain * (matchesTrack ? mix.gain : 1) * (duck && isMusic ? 0.25 : 1);
        applyChannelParams(chNodes, entry.channel, outputScale, context.currentTime);
      }
    },
  };
}
