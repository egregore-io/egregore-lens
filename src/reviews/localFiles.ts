// Node only: the main process and the command line. Never imported by a window.
import { createHash, randomUUID } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { chmod, lstat, mkdir, open, readFile, realpath, rename, stat, unlink, utimes } from "node:fs/promises";
import { dirname, extname, isAbsolute, join } from "node:path";
import { localFileLocation } from "../files/localLocation";
import { EXPORT_SCHEMA } from "./exported";
import { StoredVersionError, type ReviewHost, type VersionFiles } from "./host";
import { mediaOf } from "./input";

const READ = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const stampOf = (info: BigIntStats) => [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(":");
/**
 * Puts a finished file in its place. Windows neither replaces a read-only file nor one that a virus
 * scanner or another program has open for a moment, so it is made writable and tried a few times.
 */
async function moveInto(draft: string, at: string) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await rename(draft, at);
    } catch (error) {
      if (attempt >= 6 || !["EPERM", "EACCES", "EBUSY"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      await chmod(at, 0o600).catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 20 * 2 ** attempt));
    }
  }
}
const absent = (error: unknown) => ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "");

export function versionFiles(folder: string): VersionFiles {
  const at = (sha256: string) => {
    if (!/^[0-9a-f]{64}$/.test(sha256)) throw new Error("Invalid stored version");
    return join(folder, sha256);
  };
  async function read(sha256: string, byteSize: number) {
    let file;
    try {
      file = await open(at(sha256), READ);
    } catch (error) {
      if (absent(error)) throw new StoredVersionError("missing");
      throw error;
    }
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size !== byteSize) throw new StoredVersionError("damaged");
      const bytes = new Uint8Array(await file.readFile());
      if (bytes.byteLength !== byteSize || digest(bytes) !== sha256) throw new StoredVersionError("damaged");
      return bytes;
    } finally {
      await file.close();
    }
  }
  async function flushFolder() {
    // Windows cannot open a folder; there the rename itself is durable enough.
    const handle = await open(folder, constants.O_RDONLY).catch(() => null);
    await handle?.sync().catch(() => undefined);
    await handle?.close();
  }
  return {
    read,
    async path(sha256, byteSize) {
      await read(sha256, byteSize);
      return at(sha256);
    },
    async publish(bytes) {
      const sha256 = digest(bytes);
      const file = at(sha256);
      try {
        await read(sha256, bytes.byteLength);
        // In use again: the cleaning counts the days from now.
        const now = new Date();
        await utimes(file, now, now).catch(() => undefined);
        return sha256;
      } catch (error) {
        // A missing or damaged copy is written again from the true bytes.
        if (!(error instanceof StoredVersionError)) throw error;
      }
      await mkdir(folder, { recursive: true, mode: 0o700 });
      const draft = join(folder, ".new-" + randomUUID());
      try {
        const out = await open(draft, "wx", 0o400);
        try {
          await out.writeFile(bytes);
          await out.sync();
        } finally {
          await out.close();
        }
        await moveInto(draft, file);
        await flushFolder();
      } catch (error) {
        await unlink(draft).catch(() => undefined);
        throw error;
      }
      return sha256;
    },
  };
}

async function replaceFile(at: string, text: string | Uint8Array) {
  const draft = join(dirname(at), ".lens-review-" + randomUUID());
  try {
    const out = await open(draft, "wx", 0o600);
    try {
      await out.writeFile(text);
      await out.sync();
    } finally {
      await out.close();
    }
    await moveInto(draft, at);
  } catch (error) {
    await unlink(draft).catch(() => undefined);
    throw error;
  }
}

/** `folder` remembers the hash of what was written out, by file ID. It is a fact of this computer. */
export function reviewExports(folder: string): ReviewHost["exports"] {
  const noteOf = (fileId: string) => {
    if (!/^file_[0-9a-f]{32}$/.test(fileId)) throw new Error("Invalid file ID");
    return join(folder, fileId);
  };
  const remembered = async (fileId: string) => {
    try {
      return (await readFile(noteOf(fileId), "utf8")).split("\n").filter(Boolean);
    } catch (error) {
      if (absent(error)) return [];
      throw error;
    }
  };
  /** `before`: the copy that is there now, which is ours or was given up by the person. */
  async function put(fileId: string, at: string, text: string, before: Uint8Array | null, stillThere: () => Promise<boolean>) {
    const wanted = digest(new TextEncoder().encode(text));
    const existing = before && digest(before);
    await mkdir(folder, { recursive: true, mode: 0o700 });
    if (existing !== wanted) {
      // Both are ours until the new one is in place, also after a crash in between.
      await replaceFile(noteOf(fileId), [...new Set([wanted, ...(existing === null ? [] : [existing])])].join("\n"));
      await replaceFile(at, text);
      // No check can hold a place while it is written to. When the file left it just then, the place gets back what it had.
      if (!await stillThere()) {
        if (digest(new Uint8Array(await readFile(at))) !== wanted) return;
        if (before) await replaceFile(at, before);
        else await unlink(at);
        return;
      }
    }
    await replaceFile(noteOf(fileId), wanted);
  }
  const pending = (error: unknown) => "Sidecar pending: " + (error instanceof Error ? error.message : String(error));
  async function formerCopy(fileId: string, path: string): Promise<Uint8Array | null> {
    if ((await remembered(fileId)).length) return null;
    try {
      const at = path + ".review.json";
      if (!(await lstat(at)).isFile()) return null;
      const bytes = new Uint8Array(await readFile(at));
      const copy = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as Record<string, unknown> | null;
      return copy?.schema === EXPORT_SCHEMA && Array.isArray(copy.versions) && Array.isArray(copy.marks) ? bytes : null;
    } catch {
      return null;
    }
  }
  return {
    async former(fileId, path) {
      const copy = await formerCopy(fileId, path);
      return copy && digest(copy);
    },
    async replace(fileId, path, text, expected, stillThere) {
      try {
        const copy = await formerCopy(fileId, path);
        if (!copy || digest(copy) !== expected) return "Sidecar changed outside Lens";
        if (!await stillThere()) return "Sidecar pending: the file was moved";
        await put(fileId, path + ".review.json", text, copy, stillThere);
        return null;
      } catch (error) {
        return pending(error);
      }
    },
    known: async (fileId) => (await remembered(fileId).catch(() => [])).length > 0,
    async write(fileId, path, text, stillThere) {
      const at = path + ".review.json";
      const wanted = digest(new TextEncoder().encode(text));
      try {
        const ours = await remembered(fileId);
        const there = await lstat(at).catch((error) => {
          if (absent(error)) return null;
          throw error;
        });
        if (there && !there.isFile()) return "Sidecar path belongs to another file";
        const before = there ? new Uint8Array(await readFile(at)) : null;
        const existing = before && digest(before);
        if (existing !== null && existing !== wanted && !ours.includes(existing)) return "Sidecar changed outside Lens";
        if (existing === null && ours.length && !await stat(dirname(at)).catch(() => null)) return "Sidecar pending: the folder is gone";
        if (existing === wanted && ours.length === 1 && ours[0] === wanted) return null;
        if (!await stillThere()) return null;
        await put(fileId, at, text, before, stillThere);
        return null;
      } catch (error) {
        return pending(error);
      }
    },
  };
}

export const localDisk: ReviewHost["disk"] = {
  async stamp(path) {
    try {
      const info = await stat(path, { bigint: true });
      return info.isFile() ? stampOf(info) : null;
    } catch (error) {
      if (absent(error)) return null;
      throw error;
    }
  },
  async read(path, mostBytes) {
    // The file by its path is compared with itself, and the open one with itself: Windows can name the
    // drive differently in the two.
    const before = await localDisk.stamp(path);
    const file = await open(path, READ);
    try {
      const info = await file.stat({ bigint: true });
      if (!info.isFile() || info.size > BigInt(mostBytes)) {
        throw new Error(`A review needs a regular file up to ${mostBytes / 1024 / 1024} MiB`);
      }
      const bytes = new Uint8Array(await file.readFile());
      const stamp = await localDisk.stamp(path);
      const [, inode, size] = stamp?.split(":") ?? [];
      if (stamp === null || BigInt(bytes.byteLength) !== info.size || stampOf(await file.stat({ bigint: true })) !== stampOf(info)
          || stamp !== before || inode !== String(info.ino) || size !== String(info.size)) throw new Error("The file changed while it was read. Open it again.");
      return { bytes, stamp };
    } finally {
      await file.close();
    }
  },
};

/** The Node host. Its `source` resolves links the way Files does, also for a file that is gone. */
export function localReviewHost(source: Omit<ReviewHost["source"], "realpath">): ReviewHost {
  const folder = join(source.dataHome, "review-files");
  return {
    source: { ...source, realpath: localFileLocation }, disk: localDisk,
    versions: versionFiles(join(folder, "versions")), exports: reviewExports(join(folder, "exports")),
  };
}

/** The contents of the former store, named by hash and type. Null when there is none. Only read. */
export function formerVersionFiles(folder: string) {
  return async (path: string, sha256: string): Promise<Uint8Array | null> => {
    if (!/^[0-9a-f]{64}$/.test(sha256)) throw new StoredVersionError("missing");
    let file;
    try {
      file = await open(join(folder, sha256 + extname(path).toLowerCase()), READ);
    } catch (error) {
      if (absent(error)) return null;
      // A link is never followed.
      if ((error as NodeJS.ErrnoException).code === "ELOOP") throw new StoredVersionError("damaged");
      throw error;
    }
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size > 50 * 1024 * 1024) throw new StoredVersionError("damaged");
      return new Uint8Array(await file.readFile());
    } finally {
      await file.close();
    }
  };
}

const MOST_RETURNED_BYTES = 16 * 1024 * 1024;

/**
 * The file an agent on this computer names in its reply, under today's rules: an absolute path to a
 * regular PDF, picture or HTML file up to 16 MiB that stands still while it is read. The host calls
 * this only after it proved who asks. The commands take the bytes, never the path.
 */
export async function readReturnedFile(path: string) {
  if (!isAbsolute(path)) throw new Error("Name the returned file by its whole path");
  mediaOf(path);
  const target = await realpath(path);
  const { mime } = mediaOf(target);
  const { bytes } = await localDisk.read(target, MOST_RETURNED_BYTES);
  return { bytes, byteSize: bytes.byteLength, sha256: digest(bytes), mimeType: mime };
}
