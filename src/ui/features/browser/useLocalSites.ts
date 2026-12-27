import { useEffect, useState } from "react";
import { useLensRuntimeOptional } from "@/runtime";
import type { Site } from "./sitePlaces";

export type LocalSite = Site & Readonly<{ port: number; by: string }>;
const NONE: readonly LocalSite[] = [];
const AGAIN_MS = 5_000;

/** Sites Lens was told run on this computer. It never looks for others. */
export function useLocalSites(seen: boolean): readonly LocalSite[] {
  const runtime = useLensRuntimeOptional();
  const [sites, setSites] = useState(NONE);
  useEffect(() => {
    if (!runtime || !seen) return;
    let gone = false;
    const read = () => void runtime.artifacts.listLocalhost().then((entries) => {
      if (!gone) {
        setSites(entries.length ? entries.map(({ port, owner, purpose }) => ({
          url: `http://localhost:${port}/`, title: purpose || `localhost:${port}`, port, by: owner,
        })) : NONE);
      }
    }, () => undefined);
    read();
    const timer = window.setInterval(read, AGAIN_MS);
    return () => {
      gone = true;
      window.clearInterval(timer);
    };
  }, [runtime, seen]);
  return sites;
}
