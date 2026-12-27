// The reads behind chips and peeks, through verbs Lens already has (no new
// backend route): the store's alias lookup for tickets and decisions
// (`projects.ref_lookup`), the workspace file read for files
// (`workspace.read_workspace_file`, metadata for the chip, the first lines
// for the peek), the desktop bridge's image thumbnail, and a plugin kind's
// own peek for agents, channels and messages.
import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import { isCredentialPreviewPath } from "@/lib/filePreviewName";
import {
  lensRuntimeVisit,
  lensRuntimeVisitFor,
  useLensRuntimeOptional,
  type ActionDecision,
  type LensRuntimeContract,
  type PersistedActionItem,
} from "@/runtime";
import {
  ensureDecision,
  ensureTicket,
  entityDoorFromRuntime,
  getDecisionByIdOrRef,
  getTicketByIdOrRef,
  isDecisionStale,
  isTicketStale,
  subscribeDecisionEntity,
  subscribeTicketEntity,
  syncBoardEntityVisit,
} from "@/stores/entities/boardEntityStore";
import type { ProjectCommit, ProjectSymbolMatch } from "@/runtime/types/projects";
import type { CommitLinkTarget } from "@/ui/features/projects/commitUri";
import type { SymbolLinkTarget } from "@/ui/features/projects/symbolUri";
import {
  peekScopedReference,
  type Reference,
  type ReferencePeekData,
  type ReferenceScope,
  type ScopedReferenceEntry,
} from "../references";
import {
  onReferenceDataResetForTests,
  useReferenceData,
  type ReferenceDataState,
  type ReferenceLoadPriority,
  type ReferenceLoader,
} from "./referenceData";

export type AliasTarget =
  | { kind: "task"; task: PersistedActionItem }
  | { kind: "decision"; decision: ActionDecision };

const MISSING = /not found|invalid reference|no such|no file at|does not exist|enoent/i;

function failure<T>(error: unknown): ReferenceDataState<T> {
  return MISSING.test(String(error instanceof Error ? error.message : error)) ? { status: "missing" } : { status: "unavailable" };
}

/** A ticket or decision alias (`T-24`, `D-8`): the store's own record, by its exact alias. */
export const aliasKey = (alias: string) => `ref:${lensRuntimeVisit()}:${alias}`;

export type AliasDataOptions = {
  enabled?: boolean;
  priority?: ReferenceLoadPriority;
  cancelIfQueued?: boolean;
  retryNonce?: number;
};

function entityDoorForRuntime(runtime: LensRuntimeContract | null) {
  return entityDoorFromRuntime(runtime);
}

/** The view, cache key and lookup belong to the same installed runtime visit. */
export function useAliasData(
  alias: string,
  kind: "task" | "decision",
): ReferenceDataState<AliasTarget>;
export function useAliasData(
  alias: string,
  kind: "task" | "decision",
  options: AliasDataOptions & { enabled: boolean },
): ReferenceDataState<AliasTarget> | null;
export function useAliasData(
  alias: string,
  kind: "task" | "decision",
  options?: AliasDataOptions,
): ReferenceDataState<AliasTarget> | null;
export function useAliasData(
  alias: string,
  kind: "task" | "decision",
  options: AliasDataOptions = {},
): ReferenceDataState<AliasTarget> | null {
  const runtime = useLensRuntimeOptional();
  const visit = lensRuntimeVisitFor(runtime);
  syncBoardEntityVisit(visit);

  const subscribeEntity = useCallback(
    (listener: () => void) =>
      kind === "task"
        ? subscribeTicketEntity(alias, listener)
        : subscribeDecisionEntity(alias, listener),
    [alias, kind],
  );
  const readTicket = useCallback(() => (kind === "task" ? getTicketByIdOrRef(alias) : null), [alias, kind]);
  const readDecision = useCallback(() => (kind === "decision" ? getDecisionByIdOrRef(alias) : null), [alias, kind]);
  const liveTicket = useSyncExternalStore(subscribeEntity, readTicket, readTicket);
  const liveDecision = useSyncExternalStore(subscribeEntity, readDecision, readDecision);

  const key = visit !== null ? `ref:${visit}:${alias}` : null;
  // Interactive callers (peeks, overlays) omit `priority` and run ahead of passive chips.
  const priority = options.priority ?? "high";
  const hasLive = kind === "task" ? liveTicket !== null : liveDecision !== null;
  const liveStale = hasLive && (kind === "task" ? isTicketStale(alias) : isDecisionStale(alias));
  // When a held record was marked stale by a disconnect/catch-up gap, keep showing the
  // held copy immediately (never blank!) while revalidating once on first use.
  useEffect(() => {
    if (options.enabled === false || !hasLive || !liveStale) return;
    const door = entityDoorForRuntime(runtime);
    if (!door) return;
    if (kind === "task" && (door.getBatch || door.get)) {
      void ensureTicket(alias, door, { allowLean: true });
    } else if (kind === "decision" && (door.getDecisionsBatch || door.getDecision)) {
      void ensureDecision(alias, door);
    }
  }, [alias, hasLive, kind, liveStale, options.enabled, runtime]);

  // Keep referenceData subscribed whenever enabled so refreshReferenceData and board
  // refresh events always find active readers; acquireReferenceData skips redundant RPCs
  // when the entity store already holds a fresh record.
  const state = useReferenceData(key, aliasLoader(alias, kind, runtime), {
    ...options,
    priority,
  });

  const liveState = useMemo<ReferenceDataState<AliasTarget> | null>(() => {
    if (kind === "task" && liveTicket) {
      return { status: "ready", data: { kind: "task", task: liveTicket } };
    }
    if (kind === "decision" && liveDecision) {
      return { status: "ready", data: { kind: "decision", decision: liveDecision } };
    }
    return null;
  }, [kind, liveDecision, liveTicket]);

  // Held copy ALWAYS wins over transient `unavailable` so a line cut never blanks known chips.
  // An authoritative `missing` clears the held copy in boardEntityStore (making liveState null),
  // so `missing` wins only when it is newer than any held copy.
  if (liveState) return liveState;
  if (options.enabled === false) return state;
  return state ?? { status: "unavailable" as const };
}

export function aliasLoader(
  alias: string,
  want: "task" | "decision",
  runtime: LensRuntimeContract | null = null,
): ReferenceLoader<AliasTarget> {
  const door = entityDoorForRuntime(runtime);
  const lookup = runtime?.projects?.lookupRef;
  return async () => {
    if (want === "task" && door?.getBatch) {
      const res = await ensureTicket(alias, door, { allowLean: true, forceRefresh: true });
      if (res.status === "ready") return { status: "ready", data: { kind: "task", task: res.entity } };
      if (res.status === "missing") return { status: "missing" };
    }
    if (want === "decision" && door?.getDecisionsBatch) {
      const res = await ensureDecision(alias, door, { forceRefresh: true });
      if (res.status === "ready") return { status: "ready", data: { kind: "decision", decision: res.entity } };
      if (res.status === "missing") return { status: "missing" };
    }
    if (!lookup) {
      if (want === "task" && door?.get) {
        const res = await ensureTicket(alias, door, { allowLean: true, forceRefresh: true });
        if (res.status === "ready") return { status: "ready", data: { kind: "task", task: res.entity } };
        if (res.status === "missing") return { status: "missing" };
      }
      if (want === "decision" && door?.getDecision) {
        const res = await ensureDecision(alias, door, { forceRefresh: true });
        if (res.status === "ready") return { status: "ready", data: { kind: "decision", decision: res.entity } };
        if (res.status === "missing") return { status: "missing" };
      }
      return { status: "unavailable" };
    }
    try {
      const found = await lookup(alias);
      if (want === "task" && found?.kind === "task" && found.task) {
        return { status: "ready", data: { kind: "task", task: found.task } };
      }
      if (want === "decision" && found?.kind === "decision" && found.decision && found.decision.ref === alias) {
        return { status: "ready", data: { kind: "decision", decision: found.decision } };
      }
      return { status: "missing" };
    } catch (error) {
      return failure(error);
    }
  };
}

/**
 * A file chip's metadata. `resolvedPath` is the WRITTEN candidate that exists
 * (a bare or punctuated path resolved to its spelling): chips link, open, copy
 * and peek that spelling. `canonicalPath` is the host's real path for it (a
 * link's target); it never replaces the spelling (a link to
 * ~/.aws/credentials stays the spelled path, and the spelled name decides
 * the metadata-only rule).
 */
export type FileFacts = { folder: boolean; size: number | null; resolvedPath?: string; canonicalPath?: string };

const FOLDER_ERROR = /is a folder|is a directory/i;
const INVALID_PATH_ERROR = /\bEINVAL\b|invalid path|illegal character/i;
const message = (error: unknown) => String(error instanceof Error ? error.message : error);

function fileFailure(error: unknown): ReferenceDataState<never> {
  // Bridge failures (e.g. a missing command or lost connection) say nothing about the file.
  const missing = /(?:^|:\s+)(?:No file at |ENOENT\b|ENOTDIR\b|\[Errno 2\] No such file or directory)/i;
  return { status: missing.test(message(error)) ? "missing" : "unavailable" };
}

/** Existing file metadata rarely flips mid-chat; keep positive probes cached for 5 minutes. */
export const FILE_METADATA_TTL_MS = 5 * 60_000;
/** Keep missing-file probes cached briefly so bursts dedupe without pinning newly generated files. */
export const FILE_MISSING_TTL_MS = 30_000;
const PATH_PROBE_CACHE_MAX_ENTRIES = 1_000;

/**
 * Ask for metadata only. A message rendering a path never reads its contents.
 * Ordered `exactCandidates` are preserved byte-for-byte so literal punctuated
 * filenames never collide with stripped siblings; optional `visit`
 * scopes the cache entry to the active runtime authority.
 */
export const fileKey = (
  path: string,
  exactCandidates?: readonly string[],
  visit?: number | null,
) => {
  const prefix = visit != null ? `file:${visit}:${path}` : `file:${path}`;
  return exactCandidates?.length ? `${prefix}?exact=${JSON.stringify(exactCandidates)}` : prefix;
};

type ProbeOutcome = ReferenceDataState<FileFacts> | { status: "invalid" };
type WorkspaceReadFn = NonNullable<NonNullable<LensRuntimeContract["workspace"]>["readFile"]>;
type PathProbeEntry = { outcome: ProbeOutcome; at: number; ttl: number };
type PathProbeCache = {
  settled: Map<string, PathProbeEntry>;
  flights: Map<string, Promise<ProbeOutcome>>;
};

let pathProbeCaches = new WeakMap<WorkspaceReadFn, Map<number | null, PathProbeCache>>();
onReferenceDataResetForTests(() => {
  pathProbeCaches = new WeakMap();
});

function getPathProbeCache(read: WorkspaceReadFn, visit: number | null): PathProbeCache {
  let byVisit = pathProbeCaches.get(read);
  if (!byVisit) {
    byVisit = new Map();
    pathProbeCaches.set(read, byVisit);
  }
  let cache = byVisit.get(visit);
  if (!cache) {
    cache = { settled: new Map(), flights: new Map() };
    byVisit.set(visit, cache);
  }
  return cache;
}

async function probeFileMetadata(
  read: WorkspaceReadFn,
  path: string,
  visit: number | null,
): Promise<ProbeOutcome> {
  const cache = getPathProbeCache(read, visit);
  const cached = cache.settled.get(path);
  if (cached && Date.now() - cached.at <= cached.ttl) {
    // Refresh LRU order.
    cache.settled.delete(path);
    cache.settled.set(path, cached);
    return cached.outcome;
  }
  const existingFlight = cache.flights.get(path);
  if (existingFlight) return existingFlight;

  const flight = (async (): Promise<ProbeOutcome> => {
    try {
      const file = await read(path, null, 0);
      const canonicalPath =
        typeof file?.path === "string" && file.path.trim()
          ? file.path.trim()
          : undefined;
      return {
        status: "ready",
        data: {
          folder: false,
          size: typeof file?.size_bytes === "number" ? file.size_bytes : null,
          ...(canonicalPath ? { canonicalPath } : {}),
        },
      };
    } catch (error) {
      if (FOLDER_ERROR.test(message(error))) return { status: "ready", data: { folder: true, size: null } };
      const failure = fileFailure(error);
      if (failure.status === "unavailable" && INVALID_PATH_ERROR.test(message(error))) {
        return { status: "invalid" };
      }
      return failure;
    }
  })().then((outcome) => {
    if (cache.flights.get(path) === flight) cache.flights.delete(path);
    // Keep settled metadata/missing/invalid outcomes in the shared per-path cache;
    // transient bridge "unavailable" errors stay uncached here so fresh interactions can retry.
    if (outcome.status !== "unavailable") {
      const ttl = outcome.status === "ready" ? FILE_METADATA_TTL_MS : FILE_MISSING_TTL_MS;
      cache.settled.delete(path);
      cache.settled.set(path, { outcome, at: Date.now(), ttl });
      while (cache.settled.size > PATH_PROBE_CACHE_MAX_ENTRIES) {
        const oldest = cache.settled.keys().next().value;
        if (oldest === undefined) break;
        cache.settled.delete(oldest);
      }
    }
    return outcome;
  });

  cache.flights.set(path, flight);
  return flight;
}

export function fileLoader(
  path: string,
  runtime: LensRuntimeContract | null = null,
): ReferenceLoader<FileFacts> {
  return fileLoaderWithCandidates(path, [], runtime);
}

export function fileLoaderWithCandidates(
  path: string,
  exactCandidates: readonly string[],
  runtime: LensRuntimeContract | null = null,
): ReferenceLoader<FileFacts> {
  // Capture ordered literal candidates and runtime visit immutably at loader creation.
  const candidates = exactCandidates.length ? [...exactCandidates] : [];
  const visit = lensRuntimeVisitFor(runtime);
  const read = runtime?.workspace?.readFile;
  return async (signal) => {
    if (!read) return { status: "unavailable" };
    for (const candidate of candidates) {
      if (signal.aborted) return { status: "unavailable" };
      const result = await probeFileMetadata(read, candidate, visit);
      if (result.status === "ready") {
        return { status: "ready", data: { ...result.data, resolvedPath: candidate } };
      }
      if (result.status === "unavailable") {
        return result;
      }
    }
    if (signal.aborted) return { status: "unavailable" };
    const fallback = await probeFileMetadata(read, path, visit);
    return fallback.status === "invalid" ? { status: "unavailable" } : fallback;
  };
}

/** What a file peek keeps: only the lines it shows (never the file), or a capped thumbnail. */
export type FilePeek =
  | { type: "text"; lines: readonly string[]; start: number; size: number | null; binary: boolean; empty: boolean }
  | { type: "image"; src: string | null; size: number | null }
  | { type: "metadata"; size: number | null }
  | { type: "folder" };

const IMAGE = /\.(png|jpe?g|gif|webp|bmp|svg|avif)$/i;
const TEXT_DOC = /\.(md|mdx|txt|rst|adoc)$/i;
/** The most a peek reads of a text file, and the largest thumbnail it keeps. */
export const FILE_PEEK_MAX_BYTES = 65_536;
export const THUMBNAIL_MAX_CHARS = 1_500_000;

export function isImagePath(path: string): boolean {
  return IMAGE.test(path);
}

/** The captured project authorizes automatic peeks. Expand is an explicit read. */
export function filePeekLoader(
  path: string, line: number | undefined, projectId: string | null, expanded: boolean,
  target: { current: string | null },
  runtime: LensRuntimeContract | null = null,
): ReferenceLoader<FilePeek> {
  return async (signal) => {
    const read = runtime?.workspace?.readFile;
    if (!read) return { status: "unavailable" };
    if (signal.aborted) return { status: "unavailable" };
    const automaticProject = expanded ? undefined : projectId ?? undefined;
    let canonical: string;
    let size: number | null;
    try {
      const facts = await read(path, null, 0, null, target.current, automaticProject);
      if (signal.aborted || !facts?.path || (target.current && facts.path !== target.current)) return { status: "unavailable" };
      canonical = facts.path;
      target.current = canonical;
      size = typeof facts.size_bytes === "number" ? facts.size_bytes : null;
      if (!expanded && (!projectId || !facts.automatic_preview || isCredentialPreviewPath(path) || isCredentialPreviewPath(canonical))) {
        return { status: "ready", data: { type: "metadata", size } };
      }
    } catch (error) {
      if (FOLDER_ERROR.test(message(error))) return { status: "ready", data: { type: "folder" } };
      return fileFailure(error);
    }
    if (signal.aborted) return { status: "unavailable" };
    if (isImagePath(path)) {
      // Only bounded thumbnail pixels cross this bridge.
      const thumbnail = (typeof window !== "undefined" ? window.lensElectron?.readToolImageThumbnail : null)
        ?? runtime?.workspace?.readImageThumbnail;
      if (!thumbnail) return { status: "ready", data: { type: "image", src: null, size } };
      try {
        const src = await thumbnail(path, canonical, automaticProject);
        const ok = typeof src === "string" && src.startsWith("data:image/") && src.length <= THUMBNAIL_MAX_CHARS;
        return { status: "ready", data: { type: "image", src: ok ? src : null, size } };
      } catch {
        return { status: "ready", data: { type: "image", src: null, size } };
      }
    }
    // Enough for the lines at a referenced line, never more than 64 KB.
    const bytes = line ? Math.min(FILE_PEEK_MAX_BYTES, Math.max(8_192, line * 120)) : 8_192;
    try {
      const file = await read(path, null, bytes, null, canonical, automaticProject);
      if (!expanded && !file.automatic_preview) return { status: "ready", data: { type: "metadata", size } };
      const all = String(file?.contents ?? "").split(/\r?\n/);
      size = typeof file?.size_bytes === "number" ? file.size_bytes : null;
      if (TEXT_DOC.test(path) && !line) {
        const first = all.filter((text) => text.trim()).slice(0, 3).map((text) => text.slice(0, 220));
        return { status: "ready", data: { type: "text", lines: first, start: 0, size, binary: Boolean(file?.binary), empty: first.length === 0 } };
      }
      const start = line && line <= all.length ? line : 1;
      const lines = all.slice(start - 1, start + 4).map((text) => text.slice(0, 400));
      return { status: "ready", data: { type: "text", lines, start, size, binary: Boolean(file?.binary), empty: !lines.some((text) => text.trim()) } };
    } catch (error) {
      if (FOLDER_ERROR.test(message(error))) return { status: "ready", data: { type: "folder" } };
      return fileFailure(error);
    }
  };
}

/** A plugin kind's peek (an agent, a channel, a message): its owner's answer for this scope. */
export function scopedPeekLoader(
  ref: Reference,
  entry: ScopedReferenceEntry,
  scope: ReferenceScope | null,
): ReferenceLoader<ReferencePeekData> {
  return async (signal) => {
    const data = await peekScopedReference(ref, entry, scope, signal);
    return data ? { status: "ready", data } : { status: "unavailable" };
  };
}

/** A verified Git commit in a project's linked repository. */
export const commitKey = (projectId: string, sha: string, repo?: string) =>
  `commit:${lensRuntimeVisit()}:${projectId}:${(repo ?? "").toLowerCase()}:${sha.toLowerCase()}`;

export function commitLoader(
  projectId: string,
  sha: string,
  repo: string | undefined,
  runtime: LensRuntimeContract | null = null,
): ReferenceLoader<ProjectCommit> {
  const resolve = runtime?.projects?.resolveCommits;
  const normalized = sha.toLowerCase();
  return async () => {
    if (!resolve || !projectId) return { status: "unavailable" };
    try {
      const rows = await resolve(projectId, [normalized], repo);
      const match = rows.find((row) => row.prefix.toLowerCase() === normalized) ?? rows[0] ?? null;
      return match ? { status: "ready", data: match } : { status: "missing" };
    } catch {
      return { status: "unavailable" };
    }
  };
}

export function useCommitData(
  target: CommitLinkTarget,
  projectId: string | null | undefined,
  options: AliasDataOptions = {},
): ReferenceDataState<ProjectCommit> | null {
  const runtime = useLensRuntimeOptional();
  const visit = lensRuntimeVisitFor(runtime);
  const effectiveProjectId = target.projectId ?? projectId ?? "";
  const key =
    visit !== null && effectiveProjectId
      ? `commit:${visit}:${effectiveProjectId}:${(target.repo ?? "").toLowerCase()}:${target.sha.toLowerCase()}`
      : null;
  const priority = options.priority ?? "normal";
  const state = useReferenceData(
    key,
    commitLoader(effectiveProjectId, target.sha, target.repo, runtime),
    { ...options, priority },
  );
  if (options.enabled === false) return state;
  if (!effectiveProjectId) return { status: "unavailable" };
  return state ?? { status: "unavailable" };
}

/** A function or symbol definition in a project's linked repositories. */
export const symbolKey = (projectId: string, target: SymbolLinkTarget) =>
  `symbol:${lensRuntimeVisit()}:${projectId}:${(target.repo ?? "").toLowerCase()}:${(target.path ?? "").toLowerCase()}:${target.name}`;

export function symbolLoader(
  projectId: string,
  target: SymbolLinkTarget,
  runtime: LensRuntimeContract | null = null,
): ReferenceLoader<ProjectSymbolMatch> {
  const resolve = runtime?.projects?.resolveSymbols;
  return async () => {
    if (!resolve || !projectId) return { status: "unavailable" };
    try {
      const rows = await resolve(projectId, [
        {
          name: target.name,
          ...(target.repo ? { repo: target.repo } : {}),
          ...(target.path ? { path: target.path } : {}),
        },
      ]);
      const match = rows.find((row) => row.name === target.name) ?? rows[0] ?? null;
      return match ? { status: "ready", data: match } : { status: "missing" };
    } catch {
      return { status: "unavailable" };
    }
  };
}

export function useSymbolData(
  target: SymbolLinkTarget,
  projectId: string | null | undefined,
  options: AliasDataOptions = {},
): ReferenceDataState<ProjectSymbolMatch> | null {
  const runtime = useLensRuntimeOptional();
  const visit = lensRuntimeVisitFor(runtime);
  const effectiveProjectId = target.projectId ?? projectId ?? "";
  const key =
    visit !== null && effectiveProjectId
      ? `symbol:${visit}:${effectiveProjectId}:${(target.repo ?? "").toLowerCase()}:${(target.path ?? "").toLowerCase()}:${target.name}`
      : null;
  const priority = options.priority ?? "normal";
  const state = useReferenceData(
    key,
    symbolLoader(effectiveProjectId, target, runtime),
    { ...options, priority },
  );
  if (options.enabled === false) return state;
  if (!effectiveProjectId) return { status: "unavailable" };
  return state ?? { status: "unavailable" };
}
