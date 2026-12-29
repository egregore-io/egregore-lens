import { useEffect, useState } from "react";
import { useMedia } from "./media";
import type { SoundLayerMedia, TimelineLayer } from "./layers";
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
  level: number;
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
      level: layer.level ?? 100,
      legacyTrack: layer.legacyTrack,
    }));
  }
  return tracks.map((track) => {
    const lane = stems?.[track];
    return {
      id: track,
      name: track,
      mediaId: lane?.id,
      mediaName: lane?.name,
      muted: Boolean(lane?.muted),
      level: lane?.level ?? 100,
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
              if (file.size > 32 * 1024 * 1024 || !file.type.startsWith("audio/")) throw Error();
              const data = await new OfflineAudioContext(1, 1, 24000).decodeAudioData(await file.arrayBuffer());
              if (!data.duration || data.duration > 1800) throw Error();
              const id = await store.putMedia(file);
              onMedia({ name: file.name.slice(0, 120), id });
              set("");
            } catch {
              set("Choose decodable audio up to 32 MiB and 30 minutes.");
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
              level: lane?.level ?? 100,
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
) {
  const [data, set] = useState<{ buffers: Buffers; error?: string }>({ buffers: {} });
  const entries = soundEntriesFrom(stems, soundLayers);
  const sig = entries.map((e) => `${e.id}:${e.mediaId ?? ""}`).join("|");

  useEffect(() => {
    const ctl = new AbortController();
    set({ buffers: {} });
    const hasAny = entries.some((e) => Boolean(e.mediaId));
    if (store && hasAny) {
      void loadAudioLayerBuffers(store, entries, ctl.signal)
        .then((buffers) => {
          if (!ctl.signal.aborted) set({ buffers });
        })
        .catch(() => {
          if (!ctl.signal.aborted) set({ buffers: {}, error: "Audio lane unavailable" });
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
): Promise<Buffers> {
  const buffers: Buffers = {};
  const byMediaId = new Map<string, AudioBuffer>();
  for (const entry of entries) {
    if (!entry.mediaId) continue;
    let decoded = byMediaId.get(entry.mediaId);
    if (!decoded) {
      const blob = await store.getMedia(entry.mediaId, signal);
      decoded = await new OfflineAudioContext(2, 1, 44100).decodeAudioData(await blob.arrayBuffer());
      signal.throwIfAborted();
      byMediaId.set(entry.mediaId, decoded);
    }
    buffers[entry.id] = decoded;
    if (entry.legacyTrack) buffers[entry.legacyTrack] = decoded;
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

export function stemMixer(context: AudioContext, out: AudioNode) {
  const active = new Map<
    string,
    { node: AudioBufferSourceNode; gain: GainNode; offset: number; when: number }
  >();
  function stop(key: string) {
    const item = active.get(key);
    if (item) {
      item.node.stop();
      item.node.disconnect();
      item.gain.disconnect();
      active.delete(key);
    }
  }
  return {
    pause: () => {
      for (const key of [...active.keys()]) stop(key);
    },
    tick(
      stems: Stems | undefined,
      buffers: Buffers,
      at: number,
      speed: number,
      mix: { track: string; gain: number; duck: boolean; reduceNoise: boolean },
      soundLayers?: readonly TimelineLayer[],
    ) {
      const entries = soundEntriesFrom(stems, soundLayers);
      const entryIds = new Set(entries.map((e) => e.id));
      for (const key of [...active.keys()]) {
        if (!entryIds.has(key)) stop(key);
      }
      const voiceEntry = entries.find((e) => e.legacyTrack === "Voice" || e.name.toLowerCase() === "voice");
      const voiceBuf = voiceEntry ? buffers[voiceEntry.id] : buffers.Voice;
      let duck = false;
      if (voiceBuf && mix.duck && voiceEntry && !voiceEntry.muted && voiceEntry.level > 0) {
        const data = voiceBuf.getChannelData(0);
        const i = Math.floor(at * voiceBuf.sampleRate);
        duck = data.subarray(i, i + 1024).some((x) => Math.abs(x) > 0.035);
      }
      for (const entry of entries) {
        const buf = buffers[entry.id];
        if (!buf || !entry.mediaId || entry.muted || entry.level <= 0 || at >= buf.duration) {
          stop(entry.id);
          continue;
        }
        let item = active.get(entry.id);
        if (
          !item ||
          item.node.buffer !== buf ||
          speed !== item.node.playbackRate.value ||
          Math.abs(item.offset + (context.currentTime - item.when) * speed - at) > 0.12
        ) {
          stop(entry.id);
          const node = context.createBufferSource();
          const gain = context.createGain();
          node.buffer = buf;
          node.playbackRate.value = speed;
          node.connect(gain).connect(out);
          node.start(0, at);
          item = { node, gain, offset: at, when: context.currentTime };
          active.set(entry.id, item);
        }
        const matchesTrack =
          mix.track === "Mix" || mix.track === entry.id || mix.track === entry.name || mix.track === entry.legacyTrack;
        const level = (entry.level / 100) * (matchesTrack ? mix.gain : 1);
        const isMusic = entry.legacyTrack === "Music" || entry.name.toLowerCase() === "music";
        item.gain.gain.setTargetAtTime(level * (duck && isMusic ? 0.25 : 1), context.currentTime, 0.01);
      }
    },
  };
}
