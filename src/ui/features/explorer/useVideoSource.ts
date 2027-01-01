import { useEffect, useState } from "react";
import { useLensRuntimeOptional } from "@/runtime";

/** Where a file cannot be sent in parts, as on a phone, a video is held whole while it is open. */
const LARGEST_WHOLE = 120 * 1024 * 1024;

/** An address from which a video plays. `path` null: nothing to play. `version` changes when the file does. */
export function useVideoSource(path: string | null, size?: number, version?: string | null) {
  const runtime = useLensRuntimeOptional();
  const [src, setSrc] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    let gone = false;
    let url: string | null = null;
    setSrc(null);
    setProblem(null);
    if (!path) return;
    const open = async () => {
      if (!runtime) throw new Error("No runtime");
      try {
        // Only this file is handed out, nothing beside it.
        await runtime.artifacts.registerArtifactRoot("project", path);
        const parts = await runtime.artifacts.artifactUrlForPath("project", path, path);
        if (!gone) setSrc(parts);
        return;
      } catch {
        // No local server here: read it whole.
      }
      if (gone) return;
      const bytesIn = size ?? (await runtime.workspace.readTree(path, { maxDepth: 0, maxItems: 1 })).root?.size;
      if (gone) return;
      if (bytesIn === undefined || bytesIn > LARGEST_WHOLE) {
        setProblem("This video is too large to play here.");
        return;
      }
      const bytes = await runtime.workspace.readBinaryFile(path);
      if (gone) return;
      url = URL.createObjectURL(new Blob([bytes.slice()]));
      setSrc(url);
    };
    open().catch(() => { if (!gone) setProblem("The video could not be read."); });
    return () => {
      gone = true;
      if (url) URL.revokeObjectURL(url);
    };
  }, [path, size, version, runtime]);

  return { src, problem, refuse: () => setProblem("This kind of video cannot be played here.") };
}
