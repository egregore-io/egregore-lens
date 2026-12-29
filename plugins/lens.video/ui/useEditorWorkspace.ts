import { useEffect, useState } from "react";
import { computeWaveformPeaks } from "./audio";
import { initialCut, type Cut } from "./composition";
import { FPS, type Span } from "./cut";
import { useRender, type Job } from "./Jobs";
import { useLibrary } from "./library";
import type { Media } from "./media";
import { sampleProject, type Project } from "./Project";
import { loadStems, tracks as stemTracks, type Track } from "./Stems";
import type { SpeechModelOption, VideoStorage } from "./storage";

export type ActivityItem = { at: string; text: string; agent?: string };

export function createWorkspace(project: Project, example = false) {
  return {
    project,
    undoCut: undefined as { cut: Cut; frame: number; range: Span; selected: number | null } | undefined,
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

export function recordActivityEvent(prev: ActivityItem[] | undefined, text: string, agent?: string): ActivityItem[] {
  const at = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return [{ at, text, ...(agent ? { agent } : {}) }, ...(prev ?? [])].slice(0, 20);
}

export function useEditorWorkspace(store?: VideoStorage, initialSpeechModel?: string) {
  const { projects, setProjects, index, setIndex, ready, error, flush } = useLibrary(store, () => [
    createWorkspace(sampleProject(), true),
    createWorkspace({ ...sampleProject(), id: "memory", name: "Agent memory" }),
    createWorkspace({ ...sampleProject(), id: "playback", name: "Playback study" }),
  ]);

  const [speechModels, setSpeechModels] = useState<SpeechModelOption[]>();
  const [activeSpeechModel, setActiveSpeechModel] = useState(initialSpeechModel || "openai/whisper-base");

  useEffect(() => {
    if (!store?.speechModels) return;
    let alive = true;
    void store.speechModels().then((res) => {
      if (alive && res?.models?.length) setSpeechModels(res.models);
    }).catch(() => {});
    return () => {
      alive = false;
    };
  }, [store]);

  const current = projects[index];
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
    const w = createWorkspace({
      ...sampleProject(),
      id: crypto.randomUUID(),
      name: media.name,
      media,
      approved: false,
      brief: "Edit " + media.name,
      direction: "Keep source framing and timing.",
      storyboard: [
        "Opening shot of " + media.name,
        "Key moment",
        "Main sequence",
        "Highlight beat",
        "Closing beat",
      ],
    });
    w.cut.sequence = { clips: [{ start: 0, end: media.frames }], markers: [] };
    w.frame = 0;
    w.range = { start: 0, end: Math.min(media.frames, 7 * FPS) };
    w.events = recordActivityEvent([], `Imported ${media.name}`);
    setProjects((all) => [...all, w]);
    setIndex(projects.length);
  }

  function createNewProject() {
    const id = crypto.randomUUID();
    setProjects((all) => [
      ...all,
      createWorkspace({
        ...sampleProject(),
        id,
        approved: false,
        name: "Untitled " + (all.length + 1),
        brief: "",
        direction: "",
        storyboard: sampleProject().storyboard.map(() => ""),
      }),
    ]);
    setIndex(projects.length);
  }

  return {
    projects,
    index,
    setIndex,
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

export function useStemWaveforms(store: VideoStorage | undefined, stems: Project["stems"]) {
  const [stemPeaks, setStemPeaks] = useState<Partial<Record<Track, number[]>>>({});
  const stemIds = stemTracks.map((t) => stems?.[t]?.id ?? "").join(":");

  useEffect(() => {
    if (!store || stemIds === "::") {
      setStemPeaks({});
      return;
    }
    const ctl = new AbortController();
    void loadStems(store, stems, ctl.signal)
      .then((bufs) => {
        if (ctl.signal.aborted) return;
        const next: Partial<Record<Track, number[]>> = {};
        for (const t of stemTracks) {
          if (bufs[t]) next[t] = computeWaveformPeaks(bufs[t]!);
        }
        setStemPeaks(next);
      })
      .catch(() => {});
    return () => ctl.abort();
  }, [store, stemIds]);

  return stemPeaks;
}
