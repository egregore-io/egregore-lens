import { useEffect, useRef, useState } from "react";
import { initialCut } from "./composition";
import type { SoundLibraryItem } from "./layers";
import type { VideoStorage } from "./storage";
import type { Workspace } from "./VideoEditor";
import { sampleProject } from "./Project";
import { lengthOf } from "./sequence";

export type Library = {
  version: 1;
  projects: Workspace[];
  index: number;
  soundLibrary?: SoundLibraryItem[];
};

function sanitizeSoundLibrary(items: unknown): SoundLibraryItem[] {
  if (!Array.isArray(items)) return [];
  const seen = new Set<string>();
  const out: SoundLibraryItem[] = [];
  for (const raw of items) {
    if (!raw || typeof raw !== "object") continue;
    const item = raw as Partial<SoundLibraryItem>;
    if (typeof item.mediaId !== "string" || !item.mediaId || seen.has(item.mediaId)) continue;
    seen.add(item.mediaId);
    out.push({
      id: typeof item.id === "string" && item.id ? item.id : `lib-${item.mediaId.slice(0, 10)}`,
      mediaId: item.mediaId,
      name: (typeof item.name === "string" ? item.name : "Sound").trim().slice(0, 120) || "Sound",
      durationSec:
        typeof item.durationSec === "number" && Number.isFinite(item.durationSec) && item.durationSec > 0
          ? item.durationSec
          : 1,
      ...(typeof item.category === "string" && item.category.trim()
        ? { category: item.category.trim().slice(0, 48) }
        : {}),
    });
  }
  return out;
}

const LEGACY_SAMPLE_BASELINES: Readonly<Record<string, { name: string; example: boolean; body: string }>> = {
  sample: {
    name: "Context trees",
    example: true,
    body: "Draw the fork when the narrator says “branch”. Keep voice and music unchanged.",
  },
  memory: { name: "Agent memory", example: false, body: "" },
  playback: { name: "Playback study", example: false, body: "" },
};

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a == null || b == null || typeof a !== "object") return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((item, idx) => deepEqual(item, b[idx]))
    );
  }
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  for (const key of keys) {
    if (!deepEqual(left[key], right[key])) return false;
  }
  return true;
}

/**
 * True only for an unmodified legacy sample workspace matching its exact
 * initial baseline. Any workspace with a composer draft, edited note, cut,
 * layer, media, stem, export setting, job, event, or revision bump is kept.
 */
export function isUntouchedSampleWorkspace(w: Workspace): boolean {
  const baseline = LEGACY_SAMPLE_BASELINES[w.project.id];
  if (!baseline) return false;
  if (w.revision !== 1) return false;
  if (w.job !== undefined) return false;
  if (w.outputs && w.outputs.length > 0) return false;
  if (w.events && w.events.length > 0) return false;
  if (w.undo !== undefined || w.undoCut !== undefined) return false;
  if (w.body !== baseline.body) return false;

  const baseProject = { ...sampleProject(), id: w.project.id, name: baseline.name };
  if (!deepEqual(w.project, baseProject)) return false;

  const baseCut = initialCut(baseline.example);
  if (!deepEqual(w.cut, baseCut)) return false;
  return true;
}

export function recover(value: Library): Library {
  if (value.version !== 1 || !Array.isArray(value.projects) || !Number.isInteger(value.index)) {
    throw Error("Unsupported library");
  }
  const kept: Workspace[] = [];
  for (const w of value.projects) {
    if (!w?.project?.id) throw Error("Invalid range");
    const total = lengthOf(w.cut.sequence);
    if (!Number.isSafeInteger(total) || total < 0) throw Error("Invalid range");
    if (total > 0) {
      if (!(0 <= w.range.start && w.range.start < w.range.end && w.range.end <= total)) {
        throw Error("Invalid range");
      }
    }
    if (w.tab === "Compare" && !w.cut.notes.some((n) => n.id === w.selected && n.status === "Ready")) {
      w.tab = "Range";
    }
    if (
      (w.job?.status === "running" || w.job?.status === "queued" || w.job?.status === "provisioning") &&
      w.job.engine !== "ffmpeg"
    ) {
      w.job = { ...w.job, status: "failed", error: "Render interrupted. Retry to restart." };
    }
    for (const n of w.cut.notes) {
      if (n.delivery?.state === "sending") n.delivery.state = "unknown";
    }
    if (!isUntouchedSampleWorkspace(w)) {
      kept.push(w);
    }
  }
  const soundLibrary = sanitizeSoundLibrary(value.soundLibrary);
  if (kept.length === 0) {
    return { version: 1, projects: [], index: -1, ...(soundLibrary.length ? { soundLibrary } : {}) };
  }
  if (value.index < 0 || value.index >= value.projects.length) {
    return { version: 1, projects: kept, index: 0, ...(soundLibrary.length ? { soundLibrary } : {}) };
  }
  const activeId = value.projects[value.index]?.project.id;
  const nextIndex = kept.findIndex((w) => w.project.id === activeId);
  return {
    version: 1,
    projects: kept,
    index: nextIndex >= 0 ? nextIndex : 0,
    ...(soundLibrary.length ? { soundLibrary } : {}),
  };
}

// Serialize writes and coalesce intermediate slider/typing updates. A stale pane
// never automatically rebases over another writer's revision.
export function writer(store: VideoStorage, revision: number, fail: () => void) {
  let latest: Library | undefined;
  let work: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  function flush(): Promise<void> {
    clearTimeout(timer);
    if (work) return work.then(() => (latest ? flush() : undefined));
    if (!latest) return Promise.resolve();
    work = (async () => {
      while (latest) {
        const next = latest;
        latest = undefined;
        try {
          revision = await store.save(next, revision);
        } catch (error) {
          latest = latest ?? next;
          fail();
          throw error;
        }
      }
    })().finally(() => {
      work = undefined;
    });
    return work;
  }
  return {
    flush,
    queue(value: Library) {
      latest = value;
      clearTimeout(timer);
      timer = setTimeout(() => void flush().catch(() => {}), 180);
    },
  };
}

export function useLibrary(store: VideoStorage | undefined, initial: () => Workspace[]) {
  const [projects, setProjects] = useState<Workspace[]>(initial);
  const [index, setIndex] = useState(() => (initial().length > 0 ? 0 : -1));
  const [soundLibrary, setSoundLibrary] = useState<SoundLibraryItem[]>([]);
  const [ready, setReady] = useState(!store);
  const [error, setError] = useState("");
  const saves = useRef<ReturnType<typeof writer>>();
  const previous = useRef<Library>();

  useEffect(() => {
    if (!store) return;
    let live = true;
    store
      .load<Library>()
      .then(({ state, revision }) => {
        if (!live) return;
        if (state) {
          const data = recover(state);
          previous.current = data;
          setProjects(data.projects);
          setIndex(data.index);
          setSoundLibrary(data.soundLibrary ?? []);
        }
        saves.current = writer(store, revision, () => {
          if (live) setError("Changes not saved. Check storage or another open Video pane.");
        });
        if (!state) {
          previous.current = { version: 1, projects, index, soundLibrary: [] };
        }
        setReady(true);
      })
      .catch(() => {
        if (live) setError("Cannot open saved video projects. Reopen Video to retry.");
      });
    const flush = () => void saves.current?.flush().catch(() => {});
    window.addEventListener("pagehide", flush);
    return () => {
      live = false;
      window.removeEventListener("pagehide", flush);
      flush();
    };
  }, [store]);

  useEffect(() => {
    if (!ready || !saves.current) return;
    const prev = previous.current;
    if (
      prev &&
      index === prev.index &&
      soundLibrary === (prev.soundLibrary ?? []) &&
      projects.length === prev.projects.length &&
      projects.every(
        (p, i) =>
          p === prev.projects[i] ||
          (Object.keys(p) as (keyof Workspace)[]).every((k) => k === "frame" || p[k] === prev.projects[i][k]),
      )
    ) {
      return;
    }
    const snapshot: Library = {
      version: 1,
      projects,
      index,
      ...(soundLibrary.length ? { soundLibrary } : {}),
    };
    previous.current = snapshot;
    saves.current.queue(snapshot);
  }, [ready, index, projects, soundLibrary]);

  return {
    projects,
    setProjects,
    index,
    setIndex,
    soundLibrary,
    setSoundLibrary,
    ready,
    error,
    flush: async () => {
      await saves.current?.flush();
      setError("");
    },
  };
}
