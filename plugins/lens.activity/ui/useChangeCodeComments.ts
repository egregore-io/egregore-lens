import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  CommentEntryView,
  CommentSubjectInput,
  CommentThreadView,
  CommentsPort,
  ProjectSurfaceThread,
} from "@/ports/comments/CommentsPort";
import { rememberShownFile } from "@/ui/features/comments/useCommentThreads";
import {
  placeFileThreadsOnDiff,
  resolveChangeFilePath,
  threadBelongsToChange,
  toEpochMs,
  type ChangeFileThread,
  type ChangeOwnershipContext,
  type PlacedChangeFileComments,
  type PlacedCodeThread,
} from "./changeCodeAnchors";
import type { ChangeDetail, FileDiff } from "./changesStore";
import type { ChangeSubject } from "./changeSubject";

const THREADS_PAGE = 50;
const THREADS_MAX = 100;
const MAX_CONCURRENT_FILE_READS = 4;

export type ChangeCodeCommentsState = Readonly<{
  byRelPath: ReadonlyMap<string, PlacedChangeFileComments>;
  changeThreads: readonly PlacedCodeThread[];
  otherThreads: readonly PlacedCodeThread[];
  allThreads: readonly PlacedCodeThread[];
  /** The threads on the change as a whole. */
  wholeThreads: readonly ChangeFileThread[];
  openChangeCount: number;
  userOpenChangeCount: number;
  stopEligibleCommentId: string | null;
  error: string | null;
  refreshFile: (relPath: string) => void;
}>;

function previewAsEntry(row: ProjectSurfaceThread): CommentEntryView | null {
  const latest = row.latest;
  if (!latest) return null;
  return {
    id: latest.id,
    alias: row.alias,
    number: row.count,
    threadId: row.threadId,
    author: latest.author,
    provenance: latest.author.kind === "user" ? "local" : "relay",
    body: latest.preview,
    createdAt: latest.createdAt,
    delivery: [],
  };
}

function latestUserTimestampOf(entries: readonly CommentEntryView[]): number | null {
  let newest: number | null = null;
  for (const entry of entries) {
    if (entry.author.kind !== "user") continue;
    const ms = toEpochMs(entry.createdAt);
    if (newest === null || ms > newest) newest = ms;
  }
  return newest;
}

/**
 * When the person last wrote in a thread, however many answers came after it. Comments stand in the order they were
 * written, so the first one found from the end is the last one.
 */
async function lastWrittenByPerson(port: CommentsPort, threadId: string, live: () => boolean): Promise<number | null> {
  const seen = new Set<number>();
  let olderThan: number | undefined;
  while (live()) {
    const page = await port.listEntries(threadId, { olderThan, limit: olderThan === undefined ? 50 : 200 });
    const at = latestUserTimestampOf(page.entries);
    if (at !== null || page.olderEntries === null || seen.has(page.olderEntries)) return at;
    seen.add(page.olderEntries);
    olderThan = page.olderEntries;
  }
  return null;
}

/** One look per comment that came since: what was found before says nothing about it. */
const lookOf = (thread: CommentThreadView) => `${thread.id}#${thread.entryCount}`;

function threadFromRow(row: ProjectSurfaceThread): ChangeFileThread {
  const latest = previewAsEntry(row);
  return {
    thread: row.thread,
    latest,
    latestUserEntryAt: latest && latest.author.kind === "user" ? toEpochMs(latest.createdAt) : null,
  };
}

/**
 * Read and watch Lens's unified `file` comment threads for every changed file
 * in an open change, and with `whole` the threads on the change itself. Uses `listProjectSurfaceThreads` (one call for the whole
 * project) when supported by the port, otherwise caps per-file reads to 4
 * concurrent requests. Ignores unrelated file events and never uses timers.
 */
export type CodeCommentsTarget = Pick<
  ChangeDetail,
  "repoPath" | "files" | "oid" | "headOid" | "branchTipOid" | "branch" | "commitOids" | "startedAt" | "beganAt"
>;

export function useChangeCodeComments(
  port: CommentsPort | null,
  projectId: string,
  detail: CodeCommentsTarget | null,
  filesByPath: ReadonlyMap<string, FileDiff>,
  whole: ChangeSubject | null = null,
): ChangeCodeCommentsState {
  const repoPath = detail?.repoPath ?? null;
  const pathPairs = useMemo(() => {
    const out: Array<{ relPath: string; absPath: string }> = [];
    const seen = new Set<string>();
    for (const file of detail?.files ?? []) {
      const relPath = file.path;
      if (seen.has(relPath)) continue;
      const absPath = resolveChangeFilePath(repoPath, relPath);
      if (!absPath) continue;
      seen.add(relPath);
      out.push({ relPath, absPath });
    }
    return out;
  }, [repoPath, detail?.files]);

  const scopeKey = useMemo(
    () => `${projectId}|${repoPath ?? ""}|${pathPairs.map((p) => p.relPath).join("\0")}`,
    [projectId, repoPath, pathPairs],
  );

  const [rawByRelPath, setRawByRelPath] = useState<ReadonlyMap<string, readonly ChangeFileThread[]>>(
    () => new Map(),
  );
  const [rawWhole, setRawWhole] = useState<readonly ChangeFileThread[]>([]);
  // A new title is no reason to read everything again.
  const wholeRef = useRef(whole);
  wholeRef.current = whole;
  const wholeId = whole ? `${whole.projectId}|${whole.owner}|${whole.elementId}` : null;
  const [userEntryAtByThread, setUserEntryAtByThread] = useState<ReadonlyMap<string, number | null>>(
    () => new Map(),
  );
  const [error, setError] = useState<string | null>(null);
  const generationRef = useRef(0);
  const checkedMultiEntryThreadsRef = useRef<Set<string>>(new Set());

  const loadOne = useCallback(
    async (
      activePort: CommentsPort,
      subject: CommentSubjectInput,
      mine: number,
      onFileId?: (fileId: string) => void,
    ): Promise<readonly ChangeFileThread[] | null> => {
      const threads: ChangeFileThread[] = [];
      let olderThan: number | undefined;
      do {
        if (generationRef.current !== mine) return null;
        const page = await activePort.listThreads(
          subject,
          { entryLimit: 5, threadLimit: THREADS_PAGE, olderThan },
        );
        if (olderThan === undefined && page.file) {
          rememberShownFile(activePort, subject, page.file);
          if (page.file.fileId) onFileId?.(page.file.fileId);
        }
        for (const item of page.threads) {
          const latest = item.entries.at(-1) ?? null;
          threads.push({
            thread: item.thread,
            latest,
            latestUserEntryAt: latestUserTimestampOf(item.entries),
          });
        }
        olderThan = page.olderThreads ?? undefined;
      } while (olderThan !== undefined && threads.length < THREADS_MAX);
      if (generationRef.current !== mine) return null;
      return threads;
    },
    [],
  );

  useEffect(() => {
    const mine = ++generationRef.current;
    checkedMultiEntryThreadsRef.current.clear();
    setRawByRelPath(new Map());
    setRawWhole([]);
    setUserEntryAtByThread(new Map());
    setError(null);
    if (!port || (pathPairs.length === 0 && wholeId === null)) return;

    const wholeNow = () => (wholeId === null ? null : wholeRef.current);
    let wholeKey: string | null = null;
    try {
      const subject = wholeNow();
      wholeKey = subject && port.subjectKey(subject);
    } catch {
      // It is then read again with every change that may be its own.
    }

    const absToRel = new Map<string, string>();
    const subjectKeyToPair = new Map<string, { relPath: string; absPath: string }>();
    for (const pair of pathPairs) {
      absToRel.set(pair.absPath, pair.relPath);
      try {
        subjectKeyToPair.set(port.subjectKey({ kind: "file", path: pair.absPath }), pair);
      } catch {
        // Fallback to raw path matching if subjectKey throws.
      }
      subjectKeyToPair.set(pair.absPath, pair);
    }

    let readAllInFlight = false;
    let readAllQueued = false;

    const readAllOnce = async () => {
      try {
        if (port.listProjectSurfaceThreads && projectId) {
          const rows = await port.listProjectSurfaceThreads(projectId);
          if (generationRef.current !== mine) return;
          const next = new Map<string, ChangeFileThread[]>();
          const wanted = wholeNow();
          setRawWhole(rows
            .filter(({ subject }) => wanted && subject?.kind === "element" && subject.owner === wanted.owner
              && subject.elementId === wanted.elementId && subject.projectId === wanted.projectId)
            .map(threadFromRow));
          for (const row of rows) {
            if (row.source !== "file" && row.source !== "page") continue;
            const candidatePath = row.thread.location?.path || row.path;
            const relPath = candidatePath ? absToRel.get(candidatePath) : undefined;
            if (!relPath) continue;
            const list = next.get(relPath);
            const item = threadFromRow(row);
            if (list) list.push(item);
            else next.set(relPath, [item]);
          }
          setRawByRelPath(next);
          setError(null);
          return;
        }

        // Bounded concurrency fallback when the port does not offer a project-wide surface list.
        const next = new Map<string, readonly ChangeFileThread[]>();
        let firstError: string | null = null;
        const wanted = wholeNow();
        if (wanted) {
          try {
            const threads = await loadOne(port, wanted, mine);
            if (threads) setRawWhole(threads);
          } catch (err) {
            firstError = err instanceof Error && err.message ? err.message : "Could not read the comments on this change.";
          }
        }
        let cursor = 0;
        const worker = async () => {
          while (cursor < pathPairs.length && generationRef.current === mine) {
            const pair = pathPairs[cursor++]!;
            try {
              const threads = await loadOne(port, { kind: "file", path: pair.absPath }, mine, (fid) => {
                subjectKeyToPair.set(fid, pair);
              });
              if (threads && generationRef.current === mine) {
                next.set(pair.relPath, threads);
              }
            } catch (err) {
              if (!firstError) {
                firstError =
                  err instanceof Error && err.message
                    ? err.message
                    : "Could not read comments on these files.";
              }
            }
          }
        };
        const workers = Array.from(
          { length: Math.min(MAX_CONCURRENT_FILE_READS, pathPairs.length) },
          () => worker(),
        );
        await Promise.all(workers);
        if (generationRef.current !== mine) return;
        setRawByRelPath(next);
        setError(firstError);
      } catch (err) {
        if (generationRef.current !== mine) return;
        setError(
          err instanceof Error && err.message
            ? err.message
            : "Could not read comments on these files.",
        );
      }
    };

    const requestReadAll = () => {
      if (readAllInFlight) {
        readAllQueued = true;
        return;
      }
      readAllInFlight = true;
      void readAllOnce().finally(() => {
        if (generationRef.current !== mine) return;
        readAllInFlight = false;
        if (readAllQueued) {
          readAllQueued = false;
          requestReadAll();
        }
      });
    };

    const readSingle = async (pair: { relPath: string; absPath: string }) => {
      try {
        const threads = await loadOne(port, { kind: "file", path: pair.absPath }, mine, (fid) => {
          subjectKeyToPair.set(fid, pair);
        });
        if (!threads || generationRef.current !== mine) return;
        setRawByRelPath((prev) => {
          const next = new Map(prev);
          next.set(pair.relPath, threads);
          return next;
        });
        setError(null);
      } catch (err) {
        if (generationRef.current !== mine) return;
        setError(
          err instanceof Error && err.message
            ? err.message
            : "Could not refresh comments on this file.",
        );
      }
    };

    const readWhole = async (subject: ChangeSubject) => {
      try {
        const threads = await loadOne(port, subject, mine);
        if (!threads || generationRef.current !== mine) return;
        setRawWhole(threads);
        setError(null);
      } catch (err) {
        if (generationRef.current !== mine) return;
        setError(err instanceof Error && err.message ? err.message : "Could not refresh the comments on this change.");
      }
    };

    requestReadAll();

    let unsub: (() => void) | null = null;
    try {
      unsub = port.subscribe((change) => {
        if (generationRef.current !== mine) return;
        if (change.subjectKind === "element") {
          const subject = wholeNow();
          if (!subject || (change.subjectKey && wholeKey && change.subjectKey !== wholeKey)) return;
          void readWhole(subject);
          return;
        }
        if (change.subjectKind && change.subjectKind !== "file") return;
        if (change.subjectKey) {
          const matched = subjectKeyToPair.get(change.subjectKey);
          if (matched) {
              void readSingle(matched);
          }
          // Ignore events for files outside this change instead of re-reading all files.
          return;
        }
        requestReadAll();
      });
    } catch {
      // Host without live subscriptions still loads initial threads cleanly.
    }

    return () => {
      generationRef.current += 1;
      unsub?.();
    };
  }, [port, projectId, scopeKey, pathPairs, wholeId, loadOne]);

  const refreshFile = useCallback(
    (relPath: string) => {
      if (!port) return;
      const pair = pathPairs.find((item) => item.relPath === relPath);
      if (!pair) return;
      const mine = generationRef.current;
      void loadOne(port, { kind: "file", path: pair.absPath }, mine)
        .then((threads) => {
          if (!threads || generationRef.current !== mine) return;
          setRawByRelPath((prev) => {
            const next = new Map(prev);
            next.set(pair.relPath, threads);
            return next;
          });
        })
        .catch(() => {});
    },
    [port, pathPairs, loadOne],
  );

  const ownership = useMemo<ChangeOwnershipContext | null>(
    () =>
      detail
        ? {
            oid: detail.oid,
            headOid: detail.headOid,
            branchTipOid: detail.branchTipOid,
            branch: detail.branch,
            commitOids: detail.commitOids,
            startedAt: detail.startedAt,
            beganAt: detail.beganAt,
          }
        : null,
    [detail],
  );

  const partitioned = useMemo(() => {
    const byRelPath = new Map<string, PlacedChangeFileComments>();
    const changeThreads: PlacedCodeThread[] = [];
    const otherThreads: PlacedCodeThread[] = [];
    const needsUserCheck: CommentThreadView[] = [];

    for (const { relPath, absPath } of pathPairs) {
      const threads = rawByRelPath.get(relPath);
      if (!threads || threads.length === 0) continue;
      const fileDiff = filesByPath.get(relPath) ?? null;
      const allPlaced = placeFileThreadsOnDiff(relPath, absPath, fileDiff, threads);
      const ownedRaw: ChangeFileThread[] = [];

      for (let i = 0; i < allPlaced.all.length; i += 1) {
        const placed = allPlaced.all[i]!;
        const raw = threads[i]!;
        // Only where the newest comment is not the person's own.
        const overrideUserAt = placed.latestUserEntryAt === null ? userEntryAtByThread.get(placed.thread.id) : undefined;
        const enriched: PlacedCodeThread =
          overrideUserAt !== undefined ? { ...placed, latestUserEntryAt: overrideUserAt } : placed;
        if (threadBelongsToChange(enriched.thread, enriched, ownership, fileDiff !== null)) {
          ownedRaw.push(
            overrideUserAt !== undefined ? { ...raw, latestUserEntryAt: overrideUserAt } : raw,
          );
          changeThreads.push(enriched);
          if (
            enriched.thread.state === "open" &&
            enriched.latestUserEntryAt === null &&
            enriched.thread.entryCount > 1 &&
            !checkedMultiEntryThreadsRef.current.has(lookOf(enriched.thread))
          ) {
            needsUserCheck.push(enriched.thread);
          }
        } else {
          otherThreads.push(enriched);
        }
      }

      if (ownedRaw.length > 0) {
        byRelPath.set(relPath, placeFileThreadsOnDiff(relPath, absPath, fileDiff, ownedRaw));
      }
    }

    const changeBeganMs = ownership ? ownership.beganAt ?? ownership.startedAt ?? 0 : 0;
    const wholeThreads = rawWhole.map((item) => {
      const overrideUserAt = item.latestUserEntryAt === null ? userEntryAtByThread.get(item.thread.id) : undefined;
      return overrideUserAt === undefined ? item : { ...item, latestUserEntryAt: overrideUserAt };
    });
    for (const { thread, latestUserEntryAt } of wholeThreads) {
      if (thread.state === "open" && latestUserEntryAt === null && thread.entryCount > 1
        && !checkedMultiEntryThreadsRef.current.has(lookOf(thread))) needsUserCheck.push(thread);
    }
    const ownThreads = [...wholeThreads, ...changeThreads];
    const openChangeCount = ownThreads.filter((item) => item.thread.state === "open").length;
    const stopEligible = ownThreads.filter(
      (item) =>
        item.thread.state === "open" &&
        item.latestUserEntryAt != null &&
        item.latestUserEntryAt >= changeBeganMs,
    );

    return {
      byRelPath,
      changeThreads,
      otherThreads,
      allThreads: [...changeThreads, ...otherThreads],
      wholeThreads,
      openChangeCount,
      userOpenChangeCount: stopEligible.length,
      stopEligibleCommentId: stopEligible[0]?.thread.id ?? null,
      needsUserCheck,
    };
  }, [pathPairs, rawByRelPath, rawWhole, filesByPath, ownership, userEntryAtByThread]);

  // If an agent replied after the user on an open thread of this change, inspect its entries once
  // so the user's prior open comment still counts for Stop it.
  useEffect(() => {
    if (!port || partitioned.needsUserCheck.length === 0) return;
    const mine = generationRef.current;
    const toCheck = partitioned.needsUserCheck.slice(0, 8);
    for (const thread of toCheck) checkedMultiEntryThreadsRef.current.add(lookOf(thread));
    void Promise.allSettled(
      toCheck.map(async ({ id: threadId }) => ({
        threadId, userAt: await lastWrittenByPerson(port, threadId, () => generationRef.current === mine),
      })),
    ).then((results) => {
      if (generationRef.current !== mine) return;
      setUserEntryAtByThread((prev) => {
        const next = new Map(prev);
        let changed = false;
        for (const res of results) {
          if (res.status === "fulfilled") {
            next.set(res.value.threadId, res.value.userAt);
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    });
  }, [port, partitioned.needsUserCheck]);

  return {
    byRelPath: partitioned.byRelPath,
    changeThreads: partitioned.changeThreads,
    otherThreads: partitioned.otherThreads,
    allThreads: partitioned.allThreads,
    wholeThreads: partitioned.wholeThreads,
    openChangeCount: partitioned.openChangeCount,
    userOpenChangeCount: partitioned.userOpenChangeCount,
    stopEligibleCommentId: partitioned.stopEligibleCommentId,
    error,
    refreshFile,
  };
}
