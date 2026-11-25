// The reads behind chips and peeks, through verbs Lens already has (no new
// backend route): the store's alias lookup for tickets and decisions
// (`projects.ref_lookup`), the workspace file read for files
// (`workspace.read_workspace_file`, a few bytes for the chip, the first lines
// for the peek), the desktop bridge's image thumbnail, and a plugin kind's
// own peek for agents, channels and messages.
import { getLensRuntime } from "@/runtime/LensRuntimeProvider";
import type { ActionDecision, PersistedActionItem } from "@/runtime/implementations/tauriDomains";
import {
  peekScopedReference,
  type Reference,
  type ReferencePeekData,
  type ReferenceScope,
  type ScopedReferenceEntry,
} from "../references";
import type { ReferenceDataState, ReferenceLoader } from "./referenceData";
import { plainLocalPath, projectFileRoots, readableLocalPath } from "./localFileGuard";

export type AliasTarget =
  | { kind: "task"; task: PersistedActionItem }
  | { kind: "decision"; decision: ActionDecision };

const MISSING = /not found|invalid reference|no such|no file at|does not exist|enoent/i;

function failure<T>(error: unknown): ReferenceDataState<T> {
  return MISSING.test(String(error instanceof Error ? error.message : error)) ? { status: "missing" } : { status: "unavailable" };
}

function runtimeOrNull() {
  try {
    return getLensRuntime();
  } catch {
    return null;
  }
}

/** A ticket or decision alias (`T-24`, `D-8`): the store's own record, by its exact alias. */
export const aliasKey = (alias: string) => `ref:${alias}`;

export function aliasLoader(alias: string, want: "task" | "decision"): ReferenceLoader<AliasTarget> {
  return async () => {
    const lookup = runtimeOrNull()?.projects?.lookupRef;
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

export type FileFacts = { folder: boolean; size: number | null };

const FOLDER_ERROR = /is a folder|is a directory/i;
const message = (error: unknown) => String(error instanceof Error ? error.message : error);

/**
 * Whether a path names a file now (one byte read): the chip's missing
 * state. Only a plain path inside a project's folders is probed at all;
 * any other path is `blocked` with no filesystem call (localFileGuard).
 */
export const fileKey = (path: string) => `file:${path}`;

export function fileLoader(path: string): ReferenceLoader<FileFacts> {
  return async () => {
    if (!plainLocalPath(path)) return { status: "blocked" };
    const read = runtimeOrNull()?.workspace?.readFile;
    if (!read) return { status: "unavailable" };
    if (!readableLocalPath(path, await projectFileRoots())) return { status: "blocked" };
    try {
      const file = await read(path, null, 1);
      // The host resolves links: what it read must still be inside the project folders.
      if (typeof file?.path === "string" && file.path !== path && !readableLocalPath(file.path, await projectFileRoots())) {
        return { status: "blocked" };
      }
      return { status: "ready", data: { folder: false, size: typeof file?.size_bytes === "number" ? file.size_bytes : null } };
    } catch (error) {
      if (FOLDER_ERROR.test(message(error))) return { status: "ready", data: { folder: true, size: null } };
      return failure(error);
    }
  };
}

/** What a file peek keeps: only the lines it shows (never the file), or a capped thumbnail. */
export type FilePeek =
  | { type: "text"; lines: readonly string[]; start: number; size: number | null; binary: boolean; empty: boolean }
  | { type: "image"; src: string | null; size: number | null }
  | { type: "folder" };

const IMAGE = /\.(png|jpe?g|gif|webp|bmp|svg|avif)$/i;
const TEXT_DOC = /\.(md|mdx|txt|rst|adoc)$/i;
/** The most a peek reads of a text file, and the largest thumbnail it keeps. */
export const FILE_PEEK_MAX_BYTES = 65_536;
export const THUMBNAIL_MAX_CHARS = 1_500_000;

export function isImagePath(path: string): boolean {
  return IMAGE.test(path);
}

type ThumbnailBridge = { readToolImageThumbnail?: (path: string) => Promise<string> };

/** The peek's file read: the lines at the reference (or the first lines), or an image thumbnail. */
export const filePeekKey = (path: string, line: number | undefined) => `filepeek:${path}:${line ?? 0}`;

export function filePeekLoader(path: string, line: number | undefined): ReferenceLoader<FilePeek> {
  return async (signal) => {
    if (!plainLocalPath(path)) return { status: "blocked" };
    const runtime = runtimeOrNull();
    const read = runtime?.workspace?.readFile;
    if (!read) return { status: "unavailable" };
    if (!readableLocalPath(path, await projectFileRoots())) return { status: "blocked" };
    if (signal.aborted) return { status: "unavailable" };
    let size: number | null = null;
    if (isImagePath(path)) {
      try {
        const facts = await read(path, null, 1);
        if (typeof facts?.path === "string" && facts.path !== path && !readableLocalPath(facts.path, await projectFileRoots())) {
          return { status: "blocked" };
        }
        size = typeof facts?.size_bytes === "number" ? facts.size_bytes : null;
      } catch (error) {
        return failure(error);
      }
      // Images only through the desktop bridge's thumbnail (never the full image), capped.
      const bridge = (typeof window !== "undefined" ? window.lensElectron : undefined) as unknown as ThumbnailBridge | undefined;
      if (signal.aborted || !bridge?.readToolImageThumbnail) return { status: "ready", data: { type: "image", src: null, size } };
      try {
        const src = await bridge.readToolImageThumbnail(path);
        const ok = typeof src === "string" && src.startsWith("data:image/") && src.length <= THUMBNAIL_MAX_CHARS;
        return { status: "ready", data: { type: "image", src: ok ? src : null, size } };
      } catch {
        return { status: "ready", data: { type: "image", src: null, size } };
      }
    }
    // Enough for the lines at a referenced line, never more than 64 KB.
    const bytes = line ? Math.min(FILE_PEEK_MAX_BYTES, Math.max(8_192, line * 120)) : 8_192;
    try {
      const file = await read(path, null, bytes);
      if (typeof file?.path === "string" && file.path !== path && !readableLocalPath(file.path, await projectFileRoots())) {
        return { status: "blocked" };
      }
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
      return failure(error);
    }
  };
}

/** A plugin kind's peek (an agent, a channel, a message): its owner's answer for this scope. */
export const scopedPeekKey = (kind: string, entry: ScopedReferenceEntry) => `peek:${kind}:${entry.id}`;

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
