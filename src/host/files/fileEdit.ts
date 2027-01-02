import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { resolveRealTarget } from "./fileRead";

const MAX_TEXT_EDIT_BYTES = 2 * 1024 * 1024;
const MAX_BINARY_EDIT_BYTES = 50 * 1024 * 1024;
const MAX_BINARY_CHUNK_BYTES = 1024 * 1024;
const PREVIEW_HEAD_BYTES = 12;
const MOVIE_PARTS = new Set(["ftyp", "moov", "mdat", "wide", "free", "skip"]);

/** A PDF or a video, by its own first bytes: a name can say anything. */
function isPreview(head: Buffer): boolean {
  const word = (from: number, to: number) => head.toString("latin1", from, to);
  return word(0, 5) === "%PDF-" || word(0, 4) === "OggS" || head.readUInt32BE(0) === 0x1a45dfa3
    || (word(0, 4) === "RIFF" && word(8, 12) === "AVI ") || MOVIE_PARTS.has(word(4, 8));
}
const RENAME_MAX_ATTEMPTS = 5;
const RENAME_RETRY_BASE_MS = 25;
const RETRYABLE_FS_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const LINK_FALLBACK_CODES = new Set(["ENOTSUP", "EXDEV", "EPERM", "EACCES"]);
const WINDOWS_FORBIDDEN = /[<>:"|?*]/;
const WINDOWS_RESERVED = new Set([
  "CON", "PRN", "AUX", "NUL",
  ...Array.from({ length: 9 }, (_, i) => `COM${i + 1}`),
  ...Array.from({ length: 9 }, (_, i) => `LPT${i + 1}`),
]);

export interface TextEditGrant {
  grantId: string;
  resolvedPath: string;
  sizeBytes: number;
  mtimeMs: number;
  ino: number;
  sha256: string;
  lineEnding: "lf" | "crlf" | "cr" | "none";
  bom: boolean;
  mode: number;
  lastActionId?: string;
  lastSaveResult?: WorkspaceFileEditSaveResult;
}

export interface BinaryEditGrant {
  grantId: string;
  resolvedPath: string;
  sizeBytes: number;
  mtimeMs: number;
  ino: number;
  sha256: string;
  mode: number;
  stagedChunks: Map<number, Buffer>;
  lastActionId?: string;
  lastSaveResult?: WorkspaceFileEditSaveResult;
}

export interface WorkspaceFileEditBeginResult {
  path: string;
  editable: boolean;
  reason: string | null;
  grant_id: string | null;
  text: string | null;
  size_bytes: number | null;
  sha256: string | null;
  line_ending: "lf" | "crlf" | "cr" | "none" | null;
  bom: boolean;
}

export interface WorkspaceFileEditSaveResult {
  path: string;
  status: "saved" | "refused" | "failed" | "uncertain";
  refusal: string | null;
  message: string | null;
  written: boolean;
  replayed: boolean;
  size_bytes: number | null;
  sha256?: string | null;
}

export interface WorkspaceFileNameResult {
  status: "created" | "renamed" | "exists" | "refused" | "failed";
  path: string;
  message: string | null;
}

function sha256Hex(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

function detectLineEnding(text: string): "lf" | "crlf" | "cr" | "none" {
  if (text.includes("\r\n")) return "crlf";
  if (text.includes("\n")) return "lf";
  if (text.includes("\r")) return "cr";
  return "none";
}

export type AtomicWriteHook = (fd: number, data: Buffer) => void;

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function isRetryableFsError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException)?.code;
  return typeof code === "string" && RETRYABLE_FS_CODES.has(code);
}

function renameWithRetry(fromPath: string, toPath: string, attempts = RENAME_MAX_ATTEMPTS): void {
  let lastErr: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      fs.renameSync(fromPath, toPath);
      return;
    } catch (err) {
      lastErr = err;
      if (!isRetryableFsError(err) || i === attempts - 1) {
        throw err;
      }
      sleepSync(RENAME_RETRY_BASE_MS * (i + 1));
    }
  }
  throw lastErr;
}

function mapSharingError(err: unknown): unknown {
  const code = (err as NodeJS.ErrnoException)?.code;
  const isSharing = code === "EBUSY" || (process.platform === "win32" && (code === "EPERM" || code === "EACCES"));
  if (!isSharing) return err;
  const detail = err instanceof Error ? err.message : String(err);
  const mapped = new Error(
    `This file is locked or in use by another program. Close it and try again. (${detail})`,
  ) as NodeJS.ErrnoException;
  mapped.code = code;
  return mapped;
}

function atomicWriteFile(targetPath: string, data: Buffer, mode: number, writeHook?: AtomicWriteHook): void {
  const dir = path.dirname(targetPath);
  const tmpPath = path.join(dir, `.lens-edit-${randomUUID()}.tmp`);
  const openMode = process.platform === "win32" ? 0o666 : mode & 0o777;
  try {
    const fd = fs.openSync(tmpPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, openMode);
    try {
      if (writeHook) {
        writeHook(fd, data);
      } else {
        fs.writeFileSync(fd, data);
      }
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    renameWithRetry(tmpPath, targetPath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw mapSharingError(err);
  }
}

function nameReason(name: string): string | null {
  if (!name.trim()) return "Type a name for the file.";
  if (name === "." || name === ".." || name.includes("/") || name.includes("\\")) {
    return "A file name cannot contain a slash or a control character.";
  }
  for (let i = 0; i < name.length; i++) {
    const c = name.charCodeAt(i);
    if (c < 32 || c === 127) {
      return "A file name cannot contain a slash or a control character.";
    }
  }
  if (process.platform === "win32") {
    const stem = name.split(".", 1)[0].trimEnd().toUpperCase();
    if (WINDOWS_FORBIDDEN.test(name) || name.endsWith(" ") || name.endsWith(".") || WINDOWS_RESERVED.has(stem)) {
      return "Windows does not allow this file name.";
    }
  }
  if (Buffer.byteLength(name, "utf8") > 255) return "This file name is too long.";
  return null;
}

export class CoreFileEditor {
  private readonly textGrants = new Map<string, TextEditGrant>();
  private readonly binaryGrants = new Map<string, BinaryEditGrant>();
  private readonly defaultCwd: string;
  private readonly writeHook?: AtomicWriteHook;

  constructor(defaultCwd = process.cwd(), writeHook?: AtomicWriteHook) {
    this.defaultCwd = defaultCwd;
    this.writeHook = writeHook;
  }

  beginTextEdit(input: { path: string; cwd?: string | null }): WorkspaceFileEditBeginResult {
    const resolved = resolveRealTarget(input.path, input.cwd, this.defaultCwd);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(resolved);
    } catch {
      return {
        path: resolved, editable: false, reason: "This file no longer exists.",
        grant_id: null, text: null, size_bytes: null, sha256: null, line_ending: null, bom: false,
      };
    }
    if (!stat.isFile()) {
      return {
        path: resolved, editable: false, reason: "Only an ordinary file can be edited here.",
        grant_id: null, text: null, size_bytes: null, sha256: null, line_ending: null, bom: false,
      };
    }
    if (stat.size > MAX_TEXT_EDIT_BYTES) {
      return {
        path: resolved, editable: false, reason: "This file is too large to edit here.",
        grant_id: null, text: null, size_bytes: stat.size, sha256: null, line_ending: null, bom: false,
      };
    }
    const raw = fs.readFileSync(resolved);
    if (raw.includes(0)) {
      return {
        path: resolved, editable: false, reason: "This file is binary and cannot be edited as text.",
        grant_id: null, text: null, size_bytes: raw.length, sha256: null, line_ending: null, bom: false,
      };
    }
    const bom = raw.length >= 3 && raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf;
    const bodyBuf = bom ? raw.subarray(3) : raw;
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bodyBuf);
    } catch {
      return {
        path: resolved, editable: false, reason: "This file is not valid UTF-8 text.",
        grant_id: null, text: null, size_bytes: raw.length, sha256: null, line_ending: null, bom: false,
      };
    }
    const lineEnding = detectLineEnding(text);
    const digest = sha256Hex(raw);
    const grantId = randomUUID();
    this.textGrants.set(grantId, {
      grantId,
      resolvedPath: resolved,
      sizeBytes: raw.length,
      mtimeMs: stat.mtimeMs,
      ino: stat.ino,
      sha256: digest,
      lineEnding,
      bom,
      mode: stat.mode,
    });
    return {
      path: resolved,
      editable: true,
      reason: null,
      grant_id: grantId,
      text,
      size_bytes: raw.length,
      sha256: digest,
      line_ending: lineEnding,
      bom,
    };
  }

  saveTextEdit(input: {
    grant_id: string;
    path: string;
    content: string;
    action_id: string;
    confirmed?: boolean;
  }): WorkspaceFileEditSaveResult {
    const grant = this.textGrants.get(input.grant_id);
    if (!grant) {
      return {
        path: input.path, status: "refused", refusal: "not_admitted",
        message: "Edit session is no longer active. Reopen the file to edit.",
        written: false, replayed: false, size_bytes: null,
      };
    }
    if (grant.lastActionId === input.action_id && grant.lastSaveResult) {
      return { ...grant.lastSaveResult, replayed: true };
    }
    if (input.confirmed === false) {
      return {
        path: grant.resolvedPath, status: "refused", refusal: "not_admitted",
        message: "Save was not confirmed.",
        written: false, replayed: false, size_bytes: null,
      };
    }

    let currentStat: fs.Stats;
    try {
      currentStat = fs.lstatSync(grant.resolvedPath);
    } catch {
      return {
        path: grant.resolvedPath, status: "refused", refusal: "target_missing",
        message: "This file no longer exists on disk.",
        written: false, replayed: false, size_bytes: null,
      };
    }
    if (currentStat.ino !== grant.ino || currentStat.size !== grant.sizeBytes || currentStat.mtimeMs !== grant.mtimeMs) {
      let currentHash: string;
      try {
        currentHash = sha256Hex(fs.readFileSync(grant.resolvedPath));
      } catch (err) {
        const mapped = mapSharingError(err);
        return {
          path: grant.resolvedPath, status: "failed", refusal: null,
          message: mapped instanceof Error ? mapped.message : String(mapped),
          written: false, replayed: false, size_bytes: null,
        };
      }
      if (currentHash !== grant.sha256) {
        return {
          path: grant.resolvedPath, status: "refused", refusal: "stale",
          message: "This file changed on disk after you opened it.",
          written: false, replayed: false, size_bytes: currentStat.size,
        };
      }
    }

    const encoded = Buffer.from(input.content, "utf8");
    const out = grant.bom ? Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), encoded]) : encoded;
    if (out.length > MAX_TEXT_EDIT_BYTES) {
      return {
        path: grant.resolvedPath, status: "refused", refusal: "too_large",
        message: "The edited file exceeds the size limit.",
        written: false, replayed: false, size_bytes: out.length,
      };
    }

    try {
      atomicWriteFile(grant.resolvedPath, out, grant.mode, this.writeHook);
    } catch (err) {
      return {
        path: grant.resolvedPath, status: "failed", refusal: null,
        message: err instanceof Error ? err.message : String(err),
        written: false, replayed: false, size_bytes: null,
      };
    }

    let updated: fs.Stats;
    try {
      updated = fs.lstatSync(grant.resolvedPath);
    } catch (err) {
      const mapped = mapSharingError(err);
      return {
        path: grant.resolvedPath, status: "failed", refusal: null,
        message: mapped instanceof Error ? mapped.message : String(mapped),
        written: true, replayed: false, size_bytes: out.length,
      };
    }
    const nextHash = sha256Hex(out);
    grant.sizeBytes = out.length;
    grant.mtimeMs = updated.mtimeMs;
    grant.ino = updated.ino;
    grant.sha256 = nextHash;
    const result: WorkspaceFileEditSaveResult = {
      path: grant.resolvedPath,
      status: "saved",
      refusal: null,
      message: null,
      written: true,
      replayed: false,
      size_bytes: out.length,
      sha256: nextHash,
    };
    grant.lastActionId = input.action_id;
    grant.lastSaveResult = result;
    return result;
  }

  beginBinaryEdit(input: { path: string; cwd?: string | null }) {
    const resolved = resolveRealTarget(input.path, input.cwd, this.defaultCwd);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(resolved);
    } catch {
      return { path: resolved, editable: false, reason: "This file no longer exists.", grant_id: null, size_bytes: null, sha256: null };
    }
    if (!stat.isFile() || stat.size > MAX_BINARY_EDIT_BYTES) {
      return { path: resolved, editable: false, reason: "This file cannot be edited here.", grant_id: null, size_bytes: stat.size, sha256: null };
    }
    const raw = fs.readFileSync(resolved);
    const digest = sha256Hex(raw);
    const grantId = randomUUID();
    this.binaryGrants.set(grantId, {
      grantId,
      resolvedPath: resolved,
      sizeBytes: raw.length,
      mtimeMs: stat.mtimeMs,
      ino: stat.ino,
      sha256: digest,
      mode: stat.mode,
      stagedChunks: new Map(),
    });
    return { path: resolved, editable: true, reason: null, grant_id: grantId, size_bytes: raw.length, sha256: digest };
  }

  /** One piece of a PDF or a video, by its path. Every other file is refused: a phone can ask for this too. */
  readBinaryChunk(input: { path: string; cwd?: string | null; offset: number; length: number }) {
    const resolved = resolveRealTarget(input.path, input.cwd, this.defaultCwd);
    if (!fs.statSync(resolved).isFile()) throw new Error("Not a regular file");
    const fd = fs.openSync(resolved, fs.constants.O_RDONLY);
    try {
      const total = fs.fstatSync(fd).size;
      if (total > MAX_BINARY_EDIT_BYTES) throw new Error("File exceeds the 50 MiB binary preview/edit limit");
      const head = Buffer.alloc(PREVIEW_HEAD_BYTES);
      fs.readSync(fd, head, 0, head.length, 0);
      if (!isPreview(head)) throw new Error("Only PDF and video files can be previewed here.");
      const offset = Math.max(0, input.offset);
      const buf = Buffer.allocUnsafe(Math.max(1, Math.min(input.length, MAX_BINARY_CHUNK_BYTES)));
      const read = fs.readSync(fd, buf, 0, buf.length, offset);
      return {
        path: resolved,
        offset,
        size_bytes: read,
        total_bytes: total,
        eof: offset + read >= total,
        data_base64: buf.subarray(0, read).toString("base64"),
      };
    } finally {
      fs.closeSync(fd);
    }
  }

  stageBinaryChunk(input: { grant_id: string; offset: number; bytes_base64: string }) {
    const grant = this.binaryGrants.get(input.grant_id);
    if (!grant) throw new Error("Binary edit grant not found");
    const chunk = Buffer.from(input.bytes_base64, "base64");
    grant.stagedChunks.set(input.offset, chunk);
    return { ok: true, grant_id: grant.grantId, offset: input.offset, length: chunk.length };
  }

  saveBinaryEdit(input: { grant_id: string; path: string; bytes_base64?: string; action_id: string }): WorkspaceFileEditSaveResult {
    const grant = this.binaryGrants.get(input.grant_id);
    if (!grant) {
      return {
        path: input.path, status: "refused", refusal: "not_admitted",
        message: "Binary edit grant is no longer active.",
        written: false, replayed: false, size_bytes: null,
      };
    }
    if (grant.lastActionId === input.action_id && grant.lastSaveResult) {
      return { ...grant.lastSaveResult, replayed: true };
    }
    let out: Buffer;
    if (typeof input.bytes_base64 === "string") {
      out = Buffer.from(input.bytes_base64, "base64");
    } else {
      const ordered = [...grant.stagedChunks.entries()].sort((a, b) => a[0] - b[0]).map(([, buf]) => buf);
      out = Buffer.concat(ordered);
      grant.stagedChunks.clear();
    }
    if (out.length > MAX_BINARY_EDIT_BYTES) {
      return {
        path: grant.resolvedPath, status: "refused", refusal: "too_large",
        message: "Binary file exceeds 50 MiB limit.",
        written: false, replayed: false, size_bytes: out.length,
      };
    }
    try {
      atomicWriteFile(grant.resolvedPath, out, grant.mode);
    } catch (err) {
      return {
        path: grant.resolvedPath, status: "failed", refusal: null,
        message: err instanceof Error ? err.message : String(err),
        written: false, replayed: false, size_bytes: null,
      };
    }
    let updated: fs.Stats;
    try {
      updated = fs.lstatSync(grant.resolvedPath);
    } catch (err) {
      const mapped = mapSharingError(err);
      return {
        path: grant.resolvedPath, status: "failed", refusal: null,
        message: mapped instanceof Error ? mapped.message : String(mapped),
        written: true, replayed: false, size_bytes: out.length,
      };
    }
    const nextHash = sha256Hex(out);
    grant.sizeBytes = out.length;
    grant.mtimeMs = updated.mtimeMs;
    grant.ino = updated.ino;
    grant.sha256 = nextHash;
    const result: WorkspaceFileEditSaveResult = {
      path: grant.resolvedPath, status: "saved", refusal: null, message: null,
      written: true, replayed: false, size_bytes: out.length, sha256: nextHash,
    };
    grant.lastActionId = input.action_id;
    grant.lastSaveResult = result;
    return result;
  }

  discardBinaryEdit(input: { grant_id: string }) {
    const existed = this.binaryGrants.delete(input.grant_id);
    return { discarded: existed, grant_id: input.grant_id, reason: existed ? null : "Grant not found" };
  }

  createFile(folder: string, name: string): WorkspaceFileNameResult {
    if (!path.isAbsolute(folder)) {
      return { status: "refused", path: folder, message: "Choose a folder first." };
    }
    let realFolder: string;
    try {
      realFolder = fs.realpathSync(folder);
    } catch {
      return { status: "refused", path: path.join(folder, name), message: "This folder no longer exists." };
    }
    const target = path.join(realFolder, name);
    if (!fs.statSync(realFolder).isDirectory()) {
      return { status: "refused", path: target, message: "This folder no longer exists." };
    }
    const reason = nameReason(name);
    if (reason) return { status: "refused", path: target, message: reason };
    try {
      const flags = fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW ?? 0);
      const fd = fs.openSync(target, flags, 0o666);
      fs.closeSync(fd);
      return { status: "created", path: target, message: null };
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "EEXIST") {
        return { status: "exists", path: target, message: "That name is already taken in this folder." };
      }
      return { status: "failed", path: target, message: err instanceof Error ? err.message : String(err) };
    }
  }

  renameFile(rawPath: string, name: string): WorkspaceFileNameResult {
    if (!path.isAbsolute(rawPath)) {
      return { status: "refused", path: rawPath, message: "Choose a file first." };
    }
    let realDir: string;
    try {
      realDir = fs.realpathSync(path.dirname(rawPath));
    } catch {
      return { status: "refused", path: rawPath, message: "This folder no longer exists." };
    }
    const source = path.join(realDir, path.basename(rawPath));
    const target = path.join(realDir, name);
    const reason = nameReason(name);
    if (reason) return { status: "refused", path: source, message: reason };

    let found: fs.Stats;
    try {
      found = fs.lstatSync(source);
    } catch {
      return { status: "refused", path: source, message: "This file no longer exists." };
    }
    if (!found.isFile()) {
      return { status: "refused", path: source, message: "Only an ordinary file can be renamed here." };
    }
    if (target === source) {
      return { status: "renamed", path: source, message: null };
    }
    if (process.platform === "win32" && source.toLowerCase() === target.toLowerCase()) {
      const tmpPath = path.join(realDir, `.lens-rename-${randomUUID()}.tmp`);
      try {
        renameWithRetry(source, tmpPath);
        try {
          renameWithRetry(tmpPath, target);
        } catch (step2Err) {
          try {
            renameWithRetry(tmpPath, source);
          } catch {
            // ignore rollback error
          }
          throw step2Err;
        }
        return { status: "renamed", path: target, message: null };
      } catch (err: unknown) {
        const mapped = mapSharingError(err);
        return { status: "failed", path: source, message: mapped instanceof Error ? mapped.message : String(mapped) };
      }
    }
    if (fs.existsSync(target)) {
      return { status: "exists", path: target, message: "That name is already taken in this folder." };
    }
    let linked = false;
    try {
      fs.linkSync(source, target);
      linked = true;
      try {
        fs.unlinkSync(source);
      } catch (unlinkErr) {
        try {
          fs.unlinkSync(target);
        } catch {
          // ignore cleanup error
        }
        throw unlinkErr;
      }
      return { status: "renamed", path: target, message: null };
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "EEXIST") {
        return { status: "exists", path: target, message: "That name is already taken in this folder." };
      }
      if (!linked && typeof code === "string" && LINK_FALLBACK_CODES.has(code)) {
        try {
          if (fs.existsSync(target)) {
            return { status: "exists", path: target, message: "That name is already taken in this folder." };
          }
          renameWithRetry(source, target);
          return { status: "renamed", path: target, message: null };
        } catch (renameErr: unknown) {
          const renameCode = (renameErr as NodeJS.ErrnoException)?.code;
          if (renameCode === "EEXIST") {
            return { status: "exists", path: target, message: "That name is already taken in this folder." };
          }
          const mapped = mapSharingError(renameErr);
          return { status: "failed", path: source, message: mapped instanceof Error ? mapped.message : String(mapped) };
        }
      }
      const mapped = mapSharingError(err);
      return { status: "failed", path: source, message: mapped instanceof Error ? mapped.message : String(mapped) };
    }
  }
}
