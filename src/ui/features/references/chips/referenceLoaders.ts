// The reads behind chips and peeks, through verbs Lens already has (no new
// backend route): the store's alias lookup for tickets and decisions
// (`projects.ref_lookup`), the workspace file read for files
// (`workspace.read_workspace_file`, a few bytes for the chip, the first lines
// for the peek), the desktop bridge's image thumbnail, and a plugin kind's
// own peek for agents, channels and messages.
import type { WorkspaceFileReadResult } from "@/lib/types";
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

/** Whether a path names a file now (one byte read): the chip's missing state. */
export const fileKey = (path: string) => `file:${path}`;

export function fileLoader(path: string): ReferenceLoader<FileFacts> {
  return async () => {
    const read = runtimeOrNull()?.workspace?.readFile;
    if (!read) return { status: "unavailable" };
    try {
      const file = await read(path, null, 1);
      return { status: "ready", data: { folder: false, size: typeof file?.size_bytes === "number" ? file.size_bytes : null } };
    } catch (error) {
      if (/is a folder|is a directory/i.test(String(error instanceof Error ? error.message : error))) {
        return { status: "ready", data: { folder: true, size: null } };
      }
      return failure(error);
    }
  };
}

export type FilePeek =
  | { type: "text"; file: WorkspaceFileReadResult }
  | { type: "image"; src: string | null; size: number | null }
  | { type: "folder" };

const IMAGE = /\.(png|jpe?g|gif|webp|bmp|svg|avif)$/i;

export function isImagePath(path: string): boolean {
  return IMAGE.test(path);
}

type ImageBridge = {
  readToolImageThumbnail?: (path: string) => Promise<string>;
  readWorkspaceImageDataUrl?: (path: string) => Promise<string>;
};

/** The peek's file read: the lines at the reference (or the first lines), or an image thumbnail. */
export const filePeekKey = (path: string, line: number | undefined) => `filepeek:${path}:${line ?? 0}`;

export function filePeekLoader(path: string, line: number | undefined): ReferenceLoader<FilePeek> {
  return async (signal) => {
    const runtime = runtimeOrNull();
    if (isImagePath(path)) {
      const bridge = (typeof window !== "undefined" ? window.lensElectron : undefined) as unknown as ImageBridge | undefined;
      const thumbnail = bridge?.readToolImageThumbnail ?? bridge?.readWorkspaceImageDataUrl;
      let size: number | null = null;
      try {
        const facts = await runtime?.workspace?.readFile(path, null, 1);
        size = typeof facts?.size_bytes === "number" ? facts.size_bytes : null;
      } catch (error) {
        return failure(error);
      }
      if (signal.aborted || !thumbnail) return { status: "ready", data: { type: "image", src: null, size } };
      try {
        const src = await thumbnail(path);
        return { status: "ready", data: { type: "image", src: src.startsWith("data:image/") ? src : null, size } };
      } catch {
        return { status: "ready", data: { type: "image", src: null, size } };
      }
    }
    const read = runtime?.workspace?.readFile;
    if (!read) return { status: "unavailable" };
    // Enough for the lines at a referenced line far down a file, never more than 256 KB.
    const bytes = line ? Math.min(262_144, Math.max(16_384, line * 160)) : 8_192;
    try {
      return { status: "ready", data: { type: "text", file: await read(path, null, bytes) } };
    } catch (error) {
      if (/is a folder|is a directory/i.test(String(error instanceof Error ? error.message : error))) {
        return { status: "ready", data: { type: "folder" } };
      }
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
