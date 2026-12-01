// The reads behind chips and peeks, through verbs Lens already has (no new
// backend route): the store's alias lookup for tickets and decisions
// (`projects.ref_lookup`), the workspace file read for files
// (`workspace.read_workspace_file`, metadata for the chip, the first lines
// for the peek), the desktop bridge's image thumbnail, and a plugin kind's
// own peek for agents, channels and messages.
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
  peekScopedReference,
  type Reference,
  type ReferencePeekData,
  type ReferenceScope,
  type ScopedReferenceEntry,
} from "../references";
import { useReferenceData, type ReferenceDataState, type ReferenceLoader } from "./referenceData";

export type AliasTarget =
  | { kind: "task"; task: PersistedActionItem }
  | { kind: "decision"; decision: ActionDecision };

const MISSING = /not found|invalid reference|no such|no file at|does not exist|enoent/i;

function failure<T>(error: unknown): ReferenceDataState<T> {
  return MISSING.test(String(error instanceof Error ? error.message : error)) ? { status: "missing" } : { status: "unavailable" };
}

/** A ticket or decision alias (`T-24`, `D-8`): the store's own record, by its exact alias. */
export const aliasKey = (alias: string) => `ref:${lensRuntimeVisit()}:${alias}`;

/** The view, cache key and lookup belong to the same installed runtime visit. */
export function useAliasData(alias: string, kind: "task" | "decision") {
  const runtime = useLensRuntimeOptional();
  const visit = lensRuntimeVisitFor(runtime);
  const key = visit !== null ? `ref:${visit}:${alias}` : null;
  const state = useReferenceData(key, aliasLoader(alias, kind, runtime));
  return state ?? { status: "unavailable" as const };
}

export function aliasLoader(
  alias: string,
  want: "task" | "decision",
  runtime: LensRuntimeContract | null = null,
): ReferenceLoader<AliasTarget> {
  const lookup = runtime?.projects?.lookupRef;
  return async () => {
    if (!lookup) return { status: "unavailable" };
    try {
      const found = await lookup(alias);
      if (want === "task" && found?.kind === "task" && found.task) return { status: "ready", data: { kind: "task", task: found.task } };
      if (want === "decision" && found?.kind === "decision" && found.decision && found.decision.ref === alias) {
        return { status: "ready", data: { kind: "decision", decision: found.decision } };
      }
      return { status: "missing" };
    } catch (error) {
      return failure(error);
    }
  };
}

export type FileFacts = { folder: boolean; size: number | null; resolvedPath?: string };

const FOLDER_ERROR = /is a folder|is a directory/i;
const INVALID_PATH_ERROR = /\bEINVAL\b|invalid path|illegal character/i;
const message = (error: unknown) => String(error instanceof Error ? error.message : error);

function fileFailure(error: unknown): ReferenceDataState<never> {
  // Bridge failures (e.g. a missing command or lost connection) say nothing about the file.
  const missing = /(?:^|:\s+)(?:No file at |ENOENT\b|ENOTDIR\b|\[Errno 2\] No such file or directory)/i;
  return { status: missing.test(message(error)) ? "missing" : "unavailable" };
}

/** Ask for metadata only. A message rendering a path never reads its contents. */
export const fileKey = (path: string, exactCandidates?: readonly string[]) =>
  exactCandidates?.length ? `file:${path}?exact=${JSON.stringify(exactCandidates)}` : `file:${path}`;

type ProbeOutcome = ReferenceDataState<FileFacts> | { status: "invalid" };

async function probeFileMetadata(
  read: NonNullable<NonNullable<LensRuntimeContract["workspace"]>["readFile"]>,
  path: string,
): Promise<ProbeOutcome> {
  try {
    const file = await read(path, null, 0);
    return { status: "ready", data: { folder: false, size: typeof file?.size_bytes === "number" ? file.size_bytes : null } };
  } catch (error) {
    if (FOLDER_ERROR.test(message(error))) return { status: "ready", data: { folder: true, size: null } };
    const failure = fileFailure(error);
    if (failure.status === "unavailable" && INVALID_PATH_ERROR.test(message(error))) {
      return { status: "invalid" };
    }
    return failure;
  }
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
  return async (signal) => {
    const read = runtime?.workspace?.readFile;
    if (!read) return { status: "unavailable" };
    for (const candidate of exactCandidates) {
      if (signal.aborted) return { status: "unavailable" };
      const result = await probeFileMetadata(read, candidate);
      if (result.status === "ready") {
        return { status: "ready", data: { ...result.data, resolvedPath: candidate } };
      }
      if (result.status === "unavailable") {
        return result;
      }
    }
    if (signal.aborted) return { status: "unavailable" };
    const fallback = await probeFileMetadata(read, path);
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
