// The reads behind chips and peeks, through verbs Lens already has (no new
// backend route): the store's alias lookup for tickets and decisions
// (`projects.ref_lookup`), the workspace file read for files
// (`workspace.read_workspace_file`, metadata for the chip, the first lines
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

function fileFailure(error: unknown): ReferenceDataState<never> {
  // Bridge failures (e.g. a missing command or lost connection) say nothing about the file.
  const missing = /(?:^|:\s+)(?:No file at |ENOENT\b|ENOTDIR\b|\[Errno 2\] No such file or directory)/i;
  return { status: missing.test(message(error)) ? "missing" : "unavailable" };
}

/** Ask for metadata only. A message rendering a path never reads its contents. */
export const fileKey = (path: string) => `file:${path}`;

export function fileLoader(path: string): ReferenceLoader<FileFacts> {
  return async () => {
    const read = runtimeOrNull()?.workspace?.readFile;
    if (!read) return { status: "unavailable" };
    try {
      const file = await read(path, null, 0);
      return { status: "ready", data: { folder: false, size: typeof file?.size_bytes === "number" ? file.size_bytes : null } };
    } catch (error) {
      if (FOLDER_ERROR.test(message(error))) return { status: "ready", data: { folder: true, size: null } };
      return fileFailure(error);
    }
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

// The Files surface may open these paths on request. An automatic hover/focus
// preview must not put their contents into the rendered transcript.
const CREDENTIAL_FOLDERS = new Set([
  ".ssh", ".aws", ".gnupg", ".password-store", ".kube", ".docker", ".pki",
  ".azure", ".gcloud", ".gnome2_private", "keyrings", "gcloud", "secrets", "tokens",
]);
const CREDENTIAL_FILE = /^(?:\.env(?:\..*)?|\.(?:netrc|npmrc|pypirc|git-credentials)|id_(?:rsa|dsa|ed25519|ecdsa)(?:[._-].*)?|auth\.json|shadow|gshadow)$/i;
const CREDENTIAL_PART = /(?:^|[._-])(?:tokens?|credentials?|secrets?|passwords?|api[-_]?keys?)(?:[._-]|$)/i;
const KEY_EXTENSION = /\.(?:key|pem|p12|pfx|ppk|keytab|keyring|jks|kdbx|env)$/i;

function privatePreviewPath(path: string): boolean {
  const normalized = path.replace(/\\/g, "/").replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase();
  const parts = normalized.split("/");
  const name = parts.pop() ?? "";
  return parts.some((part) => CREDENTIAL_FOLDERS.has(part))
    || CREDENTIAL_FILE.test(name) || CREDENTIAL_PART.test(name) || KEY_EXTENSION.test(name)
    || /\/\.git\/config$|\/\.config\/gh\/|^\/(?:dev|proc|sys)\//.test(normalized);
}

/** The peek's file read: the lines at the reference (or the first lines), or an image thumbnail. */
export const filePeekKey = (path: string, line: number | undefined) => `filepeek:${path}:${line ?? 0}`;

export function filePeekLoader(path: string, line: number | undefined): ReferenceLoader<FilePeek> {
  return async (signal) => {
    const runtime = runtimeOrNull();
    const read = runtime?.workspace?.readFile;
    if (!read) return { status: "unavailable" };
    if (signal.aborted) return { status: "unavailable" };
    let canonical: string;
    let size: number | null;
    try {
      const facts = await read(path, null, 0);
      if (!facts?.path) return { status: "unavailable" };
      canonical = facts.path;
      size = typeof facts.size_bytes === "number" ? facts.size_bytes : null;
      if (privatePreviewPath(path) || privatePreviewPath(canonical)) {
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
        const src = await thumbnail(path, canonical);
        const ok = typeof src === "string" && src.startsWith("data:image/") && src.length <= THUMBNAIL_MAX_CHARS;
        return { status: "ready", data: { type: "image", src: ok ? src : null, size } };
      } catch {
        return { status: "ready", data: { type: "image", src: null, size } };
      }
    }
    // Enough for the lines at a referenced line, never more than 64 KB.
    const bytes = line ? Math.min(FILE_PEEK_MAX_BYTES, Math.max(8_192, line * 120)) : 8_192;
    try {
      const file = await read(path, null, bytes, null, canonical);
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
