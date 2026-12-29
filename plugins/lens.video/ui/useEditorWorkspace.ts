import { useEffect, useState } from "react";
import { computeWaveformPeaks } from "./audio";
import { initialCut, type Cut } from "./composition";
import { FPS, type Span } from "./cut";
import { useRender, type Job } from "./Jobs";
import { useLibrary } from "./library";
import type { Media } from "./media";
import type { Project } from "./Project";
import { loadAudioLayerBuffers, soundEntriesFrom, tracks as stemTracks } from "./Stems";
import type { SoundClip, SoundLibraryItem, TimelineLayer } from "./layers";
import type { SpeechModelOption, VideoStorage } from "./storage";

export type ActivityItem = { at: string; text: string; agent?: string };

export function createWorkspace(project: Project, example = false) {
  return {
    project,
    undoCut: undefined as
      | { cut: Cut; frame: number; range: Span; selected: number | null; project?: Project }
      | undefined,
    job: undefined as Job | undefined,
    outputs: [] as Job[],
    events: [] as ActivityItem[],
    undo: undefined as Cut | undefined,
    revising: null as number | null,
    cut: initialCut(example),
    revision: 1,
    selected: example ? 3 : (null as number | null),
    range: { start: 930, end: 1140 },
    frame: 33 * FPS,
    body: example ? "Draw the fork when the narrator says “branch”. Keep voice and music unchanged." : "",
    tab: "Range" as "Range" | "Compare" | "Picture" | "Sound" | "Export",
  };
}

export type Workspace = ReturnType<typeof createWorkspace>;

export function createEmptyWorkspace(name: string): Workspace {
  const project: Project = {
    id: crypto.randomUUID(),
    name,
    brief: "",
    direction: "",
    storyboard: [],
    approved: false,
    preset: "Source",
  };
  return {
    project,
    undoCut: undefined,
    job: undefined,
    outputs: [],
    events: [],
    undo: undefined,
    revising: null,
    cut: { sequence: { clips: [], markers: [] }, notes: [], accepted: [], layers: [] },
    revision: 1,
    selected: null,
    range: { start: 0, end: 0 },
    frame: 0,
    body: "",
    tab: "Range",
  };
}

export function createMediaWorkspace(media: Media): Workspace {
  const project: Project = {
    id: crypto.randomUUID(),
    name: media.name,
    media,
    brief: "",
    direction: "",
    storyboard: [],
    approved: true,
    preset: "Source",
  };
  return {
    project,
    undoCut: undefined,
    job: undefined,
    outputs: [],
    events: recordActivityEvent([], `Imported ${media.name}`),
    undo: undefined,
    revising: null,
    cut: { sequence: { clips: [{ start: 0, end: media.frames }], markers: [] }, notes: [], accepted: [], layers: [] },
    revision: 1,
    selected: null,
    range: { start: 0, end: Math.min(media.frames, 7 * FPS) },
    frame: 0,
    body: "",
    tab: "Range",
  };
}

export function recordActivityEvent(prev: ActivityItem[] | undefined, text: string, agent?: string): ActivityItem[] {
  const at = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return [{ at, text, ...(agent ? { agent } : {}) }, ...(prev ?? [])].slice(0, 20);
}

export function useEditorWorkspace(
  store?: VideoStorage,
  initialSpeechModel?: string,
  initialProjects?: Workspace[],
) {
  const { projects, setProjects, index, setIndex, soundLibrary, setSoundLibrary, ready, error, flush } = useLibrary(
    store,
    () => (initialProjects ? [...initialProjects] : []),
  );

  const [speechModels, setSpeechModels] = useState<SpeechModelOption[]>();
  const [activeSpeechModel, setActiveSpeechModel] = useState(initialSpeechModel || "openai/whisper-base");

  useEffect(() => {
    if (!store?.speechModels) return;
    let alive = true;
    void store
      .speechModels()
      .then((res) => {
        if (alive && res?.models?.length) setSpeechModels(res.models);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [store]);

  const current: Workspace | undefined = index >= 0 ? projects[index] : undefined;
  const patch = (delta: Partial<Workspace>) =>
    setProjects((all) => all.map((p, i) => (i === index ? { ...p, ...delta } : p)));
  const mutate = (fn: (w: Workspace) => Workspace) =>
    setProjects((all) => all.map((w, i) => (i === index ? fn(w) : w)));

  const jobs = useRender(
    store,
    (job) =>
      setProjects((all) =>
        all.map((w, i) => {
          if (i !== index) return w;
          const keepPrev = w.job?.output && w.job.output !== job.output;
          const events =
            job.status === "complete" && w.job?.status !== "complete"
              ? recordActivityEvent(
                  w.events,
                  `Exported ${w.project.name} v${job.revision}${job.mime === "video/mp4" ? " (.mp4)" : ""}`,
                )
              : w.events;
          return {
            ...w,
            job,
            events,
            outputs: keepPrev ? [w.job!, ...(w.outputs ?? [])] : (w.outputs ?? []),
          };
        }),
      ),
    current?.job,
  );

  const busy = projects.some(
    (w) => w.job?.status === "provisioning" || w.job?.status === "queued" || w.job?.status === "running",
  );

  function addMedia(media: Media) {
    if (current && !current.project.media && current.cut.sequence.clips.length === 0) {
      const keepName = current.project.name && !/^Untitled(\s+\d+)?$/.test(current.project.name);
      patch({
        project: {
          ...current.project,
          name: keepName ? current.project.name : media.name,
          media,
          approved: true,
        },
        cut: {
          ...current.cut,
          sequence: { clips: [{ start: 0, end: media.frames }], markers: [] },
        },
        frame: 0,
        range: { start: 0, end: Math.min(media.frames, 7 * FPS) },
        revision: current.revision + 1,
        events: recordActivityEvent(current.events, `Imported ${media.name}`),
      });
      return;
    }
    const w = createMediaWorkspace(media);
    setProjects((all) => [...all, w]);
    setIndex(projects.length);
  }

  function createNewProject() {
    const label = projects.length === 0 ? "Untitled" : `Untitled ${projects.length + 1}`;
    const w = createEmptyWorkspace(label);
    setProjects((all) => [...all, w]);
    setIndex(projects.length);
  }

  function addSoundToLibrary(item: SoundLibraryItem) {
    setSoundLibrary((prev) => {
      if (prev.some((existing) => existing.mediaId === item.mediaId)) return prev;
      return [...prev, item];
    });
  }

  function removeSoundFromLibrary(id: string) {
    setSoundLibrary((prev) => prev.filter((item) => item.id !== id));
  }

  return {
    projects,
    index,
    setIndex,
    soundLibrary,
    addSoundToLibrary,
    removeSoundFromLibrary,
    current,
    ready,
    error,
    flush,
    patch,
    mutate,
    jobs,
    busy,
    addMedia,
    createNewProject,
    speechModels,
    activeSpeechModel,
    setActiveSpeechModel,
  };
}

export function useStemWaveforms(
  store: VideoStorage | undefined,
  stems: Project["stems"],
  soundLayers?: readonly TimelineLayer[],
  soundClips?: readonly SoundClip[],
) {
  const [stemPeaks, setStemPeaks] = useState<Record<string, number[]>>({});
  const entries = soundEntriesFrom(stems, soundLayers);
  const clipSig = (soundClips ?? []).map((c) => c.mediaId).filter(Boolean).sort().join(",");
  const sig = `${entries.map((e) => `${e.id}:${e.mediaId ?? ""}`).join("|")}#${clipSig}`;

  useEffect(() => {
    const hasAny = entries.some((e) => Boolean(e.mediaId)) || (soundClips ?? []).some((c) => Boolean(c.mediaId));
    if (!store || !hasAny) {
      setStemPeaks({});
      return;
    }
    const ctl = new AbortController();
    void loadAudioLayerBuffers(store, entries, ctl.signal, soundClips)
      .then((bufs) => {
        if (ctl.signal.aborted) return;
        const next: Record<string, number[]> = {};
        const peaksByMedia = new Map<string, number[]>();
        const peaksFor = (key: string, buf: AudioBuffer) => {
          let p = peaksByMedia.get(key);
          if (!p) {
            p = computeWaveformPeaks(buf);
            peaksByMedia.set(key, p);
          }
          return p;
        };
        for (const entry of entries) {
          if (bufs[entry.id]) {
            const peaks = peaksFor(entry.mediaId ?? entry.id, bufs[entry.id]!);
            next[entry.id] = peaks;
            if (entry.mediaId) next[entry.mediaId] = peaks;
            if (entry.legacyTrack) next[entry.legacyTrack] = peaks;
          }
        }
        for (const clip of soundClips ?? []) {
          if (bufs[clip.mediaId] && !next[clip.mediaId]) {
            next[clip.mediaId] = peaksFor(clip.mediaId, bufs[clip.mediaId]!);
          }
        }
        for (const t of stemTracks) {
          if (bufs[t] && !next[t]) next[t] = computeWaveformPeaks(bufs[t]!);
        }
        setStemPeaks(next);
      })
      .catch(() => {});
    return () => ctl.abort();
  }, [store, sig]);

  return stemPeaks;
}
