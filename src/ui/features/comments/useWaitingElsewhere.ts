import { useEffect, useState } from "react";
import type { CommentsPort } from "@/ports/comments/CommentsPort";
import { isWaitingFileComment } from "./sendFileComments";

export type WaitingFile = Readonly<{ path: string; count: number }>;
const NONE: readonly WaitingFile[] = [];

/** Which of these files have comments that are saved and not sent. */
export function useWaitingElsewhere(port: CommentsPort | null, paths: readonly string[]): readonly WaitingFile[] {
  const [waiting, setWaiting] = useState<{ port: CommentsPort; files: readonly WaitingFile[] } | null>(null);
  const wanted = paths.join("\u0000");
  useEffect(() => {
    const files = wanted ? wanted.split("\u0000") : [];
    if (!port?.listFileUnsent || !files.length) {
      setWaiting(null);
      return;
    }
    let live = true;
    let latest = 0;
    const read = async () => {
      const mine = ++latest;
      const found = await Promise.all(files.map(async (path) => {
        // A file that cannot be read now says nothing; the next change asks again.
        const items = await port.listFileUnsent!(path).catch(() => []);
        return { path, count: items.filter(isWaitingFileComment).length };
      }));
      if (live && mine === latest) setWaiting({ port, files: found.filter(({ count }) => count > 0) });
    };
    let asked = false;
    const again = () => {
      if (asked) return;
      asked = true;
      queueMicrotask(() => {
        asked = false;
        if (live) void read();
      });
    };
    void read();
    const stops = files.map((path) => port.subscribe((change) => {
      if (change.subjectKind === null || (change.subjectKind === "file" && change.subjectKey === path)) again();
    }, { kind: "file", path }));
    return () => {
      live = false;
      for (const stop of stops) stop();
    };
  }, [port, wanted]);
  return waiting && waiting.port === port ? waiting.files : NONE;
}
