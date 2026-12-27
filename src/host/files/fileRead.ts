import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const WORKSPACE_FILE_PREVIEW_MAX_BYTES = 2 * 1024 * 1024;
const BINARY_PREVIEW_PROBE_BYTES = 4096;
const KNOWN_BINARY_EXTENSIONS = new Set([".pptx", ".ppt"]);
const IMAGE_EXTENSIONS = new Set([".png", ".apng", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".avif"]);
const MAX_IMAGE_BYTES = 25_000_000;

export interface FileStamp {
  mtime_ns: number;
  size: number;
  ino?: number;
  dev?: number;
}

export interface WorkspaceFileReadResult {
  path: string;
  contents: string;
  lines: number;
  tokens: number;
  size_bytes: number;
  truncated: boolean;
  binary: boolean;
  automatic_preview: boolean;
  content_hash: string | null;
  file_stamp: FileStamp | null;
}

export function expandUserPath(raw: string): string {
  if (raw === "~") return os.homedir();
  if (raw.startsWith("~/") || raw.startsWith("~\\")) {
    return path.join(os.homedir(), raw.slice(2));
  }
  return raw;
}

export function fileStampOf(stat: fs.Stats): FileStamp {
  return {
    mtime_ns: Math.round(stat.mtimeMs * 1_000_000),
    size: Number(stat.size),
    ino: Number(stat.ino),
    dev: Number(stat.dev),
  };
}

function sameFileState(a: FileStamp, b: FileStamp): boolean {
  return a.mtime_ns === b.mtime_ns && a.size === b.size && a.ino === b.ino && a.dev === b.dev;
}

export function canonicalPathKey(p: string): string {
  const normalized = path.resolve(p);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

export function resolveRealTarget(rawPath: string, cwd?: string | null, defaultCwd?: string): string {
  const expanded = expandUserPath(rawPath);
  const base = expandUserPath(cwd || defaultCwd || process.cwd());
  const candidate = path.isAbsolute(expanded) ? expanded : path.resolve(base, expanded);
  try {
    return fs.realpathSync(candidate);
  } catch {
    return path.resolve(candidate);
  }
}

function statRegularFile(rawPath: string, cwd?: string | null, defaultCwd?: string, expectedPath?: string | null): { resolved: string; stat: fs.Stats } {
  const resolved = resolveRealTarget(rawPath, cwd, defaultCwd);
  if (expectedPath != null && canonicalPathKey(resolved) !== canonicalPathKey(expectedPath)) {
    throw new Error("File preview target changed");
  }
  let stat: fs.Stats;
  try {
    stat = fs.statSync(resolved);
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      throw new Error(`No file at ${resolved}`);
    }
    throw err;
  }
  if (stat.isDirectory()) {
    throw new Error(`${resolved} is a folder, not a file`);
  }
  if (!stat.isFile()) {
    throw new Error(`${resolved} is not a regular file`);
  }
  return { resolved, stat };
}

function openRegularFileFd(resolved: string, expectedStat: fs.Stats, expectedPath?: string | null): number {
  const flags =
    fs.constants.O_RDONLY |
    (fs.constants.O_NONBLOCK ?? 0) |
    (fs.constants.O_NOFOLLOW ?? 0);
  const fd = fs.openSync(resolved, flags);
  try {
    const actual = fs.fstatSync(fd);
    if (!actual.isFile() || actual.ino !== expectedStat.ino || actual.dev !== expectedStat.dev) {
      throw new Error("File preview target changed");
    }
    if (expectedPath != null && canonicalPathKey(fs.realpathSync(resolved)) !== canonicalPathKey(expectedPath)) {
      throw new Error("File preview target changed");
    }
    return fd;
  } catch (err) {
    fs.closeSync(fd);
    throw err;
  }
}

export function readWorkspaceFile(input: {
  path: string;
  cwd?: string | null;
  defaultCwd?: string;
  max_bytes?: number | null;
  expected_path?: string | null;
  preview_project_id?: string | null;
}): WorkspaceFileReadResult {
  const { resolved, stat } = statRegularFile(input.path, input.cwd, input.defaultCwd, input.expected_path);
  const sizeBytes = stat.size;
  let stamp: FileStamp | null = input.preview_project_id == null ? fileStampOf(stat) : null;
  const automatic = false;

  if (input.max_bytes === 0) {
    return {
      path: resolved,
      contents: "",
      lines: 0,
      tokens: 0,
      size_bytes: sizeBytes,
      truncated: sizeBytes > 0,
      binary: false,
      automatic_preview: automatic,
      content_hash: null,
      file_stamp: stamp,
    };
  }

  const limit = Math.max(1, Math.min(Math.trunc(input.max_bytes ?? WORKSPACE_FILE_PREVIEW_MAX_BYTES), 10 * 1024 * 1024));
  const fd = openRegularFileFd(resolved, stat, input.expected_path);
  let rawBytes: Buffer;
  let isBinary = false;
  try {
    const openedStamp = fileStampOf(fs.fstatSync(fd));
    const probeLen = Math.min(limit + 1, BINARY_PREVIEW_PROBE_BYTES);
    const probeBuf = Buffer.allocUnsafe(probeLen);
    const probeRead = fs.readSync(fd, probeBuf, 0, probeLen, 0);
    const head = probeBuf.subarray(0, probeRead);
    const ext = path.extname(resolved).toLowerCase();
    isBinary = head.includes(0) || KNOWN_BINARY_EXTENSIONS.has(ext);
    if (isBinary) {
      rawBytes = head;
    } else {
      const remaining = limit + 1 - head.length;
      if (remaining > 0 && probeRead === probeLen) {
        const restBuf = Buffer.allocUnsafe(remaining);
        const restRead = fs.readSync(fd, restBuf, 0, remaining, probeRead);
        rawBytes = Buffer.concat([head, restBuf.subarray(0, restRead)]);
      } else {
        rawBytes = head;
      }
    }
    const endStamp = fileStampOf(fs.fstatSync(fd));
    if (stamp && (!sameFileState(stamp, openedStamp) || !sameFileState(openedStamp, endStamp))) {
      stamp = null;
    }
  } finally {
    fs.closeSync(fd);
  }

  if (isBinary) {
    return {
      path: resolved,
      contents: "",
      lines: 0,
      tokens: 0,
      size_bytes: sizeBytes,
      truncated: sizeBytes > limit,
      binary: true,
      automatic_preview: automatic,
      content_hash: null,
      file_stamp: stamp,
    };
  }

  const truncated = rawBytes.length > limit;
  const previewBytes = truncated ? rawBytes.subarray(0, limit) : rawBytes;
  const contents = previewBytes.toString("utf8");
  const contentHash =
    !truncated && stamp !== null && rawBytes.length === sizeBytes && sizeBytes <= WORKSPACE_FILE_PREVIEW_MAX_BYTES
      ? `sha256:${createHash("sha256").update(rawBytes).digest("hex")}`
      : null;
  let lines = 0;
  if (contents.length > 0) {
    lines = 1;
    for (let i = 0; i < contents.length; i++) {
      if (contents.charCodeAt(i) === 10) lines++;
    }
  }
  const tokens = Math.max(0, Math.floor(contents.length / 4));

  return {
    path: resolved,
    contents,
    lines,
    tokens,
    size_bytes: sizeBytes,
    truncated,
    binary: false,
    automatic_preview: automatic,
    content_hash: contentHash,
    file_stamp: stamp,
  };
}

export type ImageThumbnailEncoder = (buffer: Buffer, ext: string) => string;

export function readWorkspaceImageThumbnail(
  input: { path: string; expected_path?: string | null; max_bytes?: number },
  encodeThumbnail?: ImageThumbnailEncoder,
): { data_url: string } {
  const ext = path.extname(input.path).toLowerCase();
  if (!IMAGE_EXTENSIONS.has(ext)) {
    throw new Error("Unsupported image format");
  }
  const limit = Math.min(input.max_bytes ?? MAX_IMAGE_BYTES, MAX_IMAGE_BYTES);
  const { resolved, stat } = statRegularFile(input.path, null, undefined, input.expected_path);
  if (stat.size > limit) {
    throw new Error("Image is too large to preview");
  }
  const fd = openRegularFileFd(resolved, stat, input.expected_path);
  let buf: Buffer;
  try {
    const out = Buffer.allocUnsafe(stat.size + 1);
    const read = fs.readSync(fd, out, 0, out.length, 0);
    if (read > limit) {
      throw new Error("Image is too large to preview");
    }
    buf = out.subarray(0, read);
  } finally {
    fs.closeSync(fd);
  }

  if (encodeThumbnail) {
    return { data_url: encodeThumbnail(buf, ext) };
  }
  const mime =
    ext === ".jpg" || ext === ".jpeg"
      ? "image/jpeg"
      : ext === ".webp"
        ? "image/webp"
        : ext === ".gif"
          ? "image/gif"
          : "image/png";
  return { data_url: `data:${mime};base64,${buf.toString("base64")}` };
}

function parseCommandLine(raw: string): string[] {
  const args: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let hasToken = false;

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else if (
        ch === "\\" &&
        quote === '"' &&
        i + 1 < raw.length &&
        (raw[i + 1] === '"' || (process.platform !== "win32" && raw[i + 1] === "\\"))
      ) {
        current += raw[i + 1];
        i++;
      } else {
        current += ch;
      }
      hasToken = true;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        args.push(current);
        current = "";
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (hasToken) args.push(current);
  return args;
}

export function openExternalEditor(input: {
  path: string;
  cwd?: string | null;
  defaultCwd?: string;
  command?: string | null;
  openPath?: (resolvedPath: string) => unknown;
}): { ok: true; path: string; command: string[] } {
  const resolved = resolveRealTarget(input.path, input.cwd, input.defaultCwd);
  if (!fs.existsSync(resolved)) {
    throw new Error(`No file at ${resolved}`);
  }
  const override = (input.command || process.env.EGREGORE_LENS_EXTERNAL_EDITOR || "").trim();
  let argv: string[];
  if (override) {
    const parts = parseCommandLine(override).filter(Boolean);
    if (parts.length === 0) {
      throw new Error("External editor command is empty");
    }
    if (parts.some((p) => p.includes("{path}"))) {
      argv = parts.map((p) => p.replaceAll("{path}", resolved));
    } else {
      argv = [...parts, resolved];
    }
  } else if (input.openPath) {
    const maybePromise = input.openPath(resolved);
    if (maybePromise && typeof (maybePromise as Promise<unknown>).catch === "function") {
      (maybePromise as Promise<unknown>).catch(() => {});
    }
    return { ok: true, path: resolved, command: [] };
  } else if (process.platform === "darwin") {
    argv = ["open", resolved];
  } else if (process.platform === "win32") {
    argv = ["explorer.exe", resolved];
  } else {
    argv = ["xdg-open", resolved];
  }

  const child = spawn(argv[0], argv.slice(1), {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  child.on("error", () => {});
  child.unref();
  return { ok: true, path: resolved, command: argv };
}
