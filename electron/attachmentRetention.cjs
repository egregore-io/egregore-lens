"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");

const DEFAULT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const DEFAULT_MAX_TOTAL_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB
const DEFAULT_PRUNE_INTERVAL_MS = 6 * 60 * 60 * 1000; // 6 hours
const DEFAULT_STARTUP_DELAY_MS = 15_000;
const ACTIVE_PART_GRACE_MS = 60 * 60 * 1000; // keep in-progress .part-* uploads < 1h old

function isPathInside(filePath, rootPath) {
  const relative = path.relative(rootPath, filePath);
  return relative === "" || (!!relative && !relative.startsWith("..") && !path.isAbsolute(relative));
}

async function resolveSafeAttachmentRoot(rootEntry) {
  let rootDir = null;
  let allowedParent = null;
  if (typeof rootEntry === "string") {
    rootDir = rootEntry;
  } else if (rootEntry && typeof rootEntry === "object") {
    rootDir = rootEntry.rootDir;
    allowedParent = rootEntry.allowedParent ?? null;
  }
  if (typeof rootDir !== "string" || !rootDir.trim()) return null;

  if (typeof allowedParent === "string" && allowedParent.trim()) {
    let realParent;
    try {
      const parentStat = await fs.stat(allowedParent);
      if (!parentStat.isDirectory()) return null;
      realParent = await fs.realpath(allowedParent);
    } catch {
      return null;
    }
    const resolvedParent = path.resolve(allowedParent);
    const resolvedRoot = path.resolve(rootDir);
    let rel = null;
    if (isPathInside(resolvedRoot, resolvedParent)) {
      rel = path.relative(resolvedParent, resolvedRoot);
    } else if (isPathInside(resolvedRoot, realParent)) {
      rel = path.relative(realParent, resolvedRoot);
    } else {
      return null;
    }
    const segments = rel ? rel.split(path.sep).filter(Boolean) : [];
    let current = realParent;
    for (const seg of segments) {
      current = path.join(current, seg);
      let segStat;
      try {
        segStat = await fs.lstat(current);
      } catch {
        return null;
      }
      if (segStat.isSymbolicLink() || !segStat.isDirectory()) return null;
    }
    try {
      const realRoot = await fs.realpath(current);
      if (realRoot !== current || !isPathInside(realRoot, realParent)) return null;
      return realRoot;
    } catch {
      return null;
    }
  }

  // No explicit allowedParent: reject if rootDir itself is a symlink or escapes its real parent.
  let rootLstat;
  try {
    rootLstat = await fs.lstat(rootDir);
  } catch {
    return null;
  }
  if (rootLstat.isSymbolicLink() || !rootLstat.isDirectory()) return null;
  try {
    const resolved = path.resolve(rootDir);
    const realParent = await fs.realpath(path.dirname(resolved));
    const expected = path.join(realParent, path.basename(resolved));
    const realRoot = await fs.realpath(resolved);
    if (realRoot !== expected) return null;
    return realRoot;
  } catch {
    return null;
  }
}

async function collectFilesUnderRoot(rootEntry, seenRealRoots, outFiles) {
  const realRoot = await resolveSafeAttachmentRoot(rootEntry);
  if (!realRoot) return;
  if (seenRealRoots.has(realRoot)) return;
  seenRealRoots.add(realRoot);

  const stack = [realRoot];
  while (stack.length > 0) {
    const dir = stack.pop();
    let dirLstat;
    try {
      dirLstat = await fs.lstat(dir);
    } catch {
      continue;
    }
    if (dirLstat.isSymbolicLink() || !dirLstat.isDirectory()) continue;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const fullPath = path.join(dir, entry.name);
      if (!isPathInside(fullPath, realRoot)) continue;
      if (entry.isDirectory()) {
        stack.push(fullPath);
        continue;
      }
      if (!entry.isFile()) continue;
      let stat;
      try {
        stat = await fs.lstat(fullPath);
      } catch {
        continue;
      }
      if (!stat.isFile() || stat.isSymbolicLink()) continue;
      outFiles.push({
        filePath: fullPath,
        name: entry.name,
        size: Math.max(0, Number(stat.size) || 0),
        mtimeMs: Number(stat.mtimeMs) || 0,
        realRoot,
      });
    }
  }
}

async function safeUnlinkWithinRoot(file) {
  if (!isPathInside(file.filePath, file.realRoot)) return false;
  try {
    // Re-check ancestor realpath and leaf lstat immediately before unlink to prevent
    // symlink swaps between directory scan and deletion. Accepted residual race: Node
    // has no directory-handle-relative unlinkat, and this is a single-user local folder.
    const realDir = await fs.realpath(path.dirname(file.filePath));
    if (!isPathInside(realDir, file.realRoot)) return false;
    const stat = await fs.lstat(file.filePath);
    if (!stat.isFile() || stat.isSymbolicLink()) return false;
    await fs.unlink(file.filePath);
    return true;
  } catch {
    return false;
  }
}

async function normalizeActivePartPaths(activePartPaths) {
  const out = new Set();
  const source = typeof activePartPaths === "function" ? activePartPaths() : activePartPaths;
  if (!source || typeof source[Symbol.iterator] !== "function") return out;
  for (const rawPath of source) {
    if (typeof rawPath !== "string" || !rawPath.trim()) continue;
    const resolved = path.resolve(rawPath);
    out.add(resolved);
    try {
      const realDir = await fs.realpath(path.dirname(resolved));
      out.add(path.join(realDir, path.basename(resolved)));
    } catch {
      // Directory may not exist yet or was removed.
    }
  }
  return out;
}

/**
 * Prune chat attachment files strictly inside the provided attachment roots (T-1893):
 *  1. Delete files older than `maxAgeMs` (default 30 days) -> reason `"age_ttl"`.
 *  2. Cap total remaining bytes to `maxTotalBytes` (default 2 GiB), deleting oldest first
 *     -> reason `"size_cap"`.
 * Runs asynchronously via node:fs/promises in the Electron main process (off the
 * renderer UI thread and off the Python bridge event loop).
 */
async function pruneAttachments({
  roots,
  maxAgeMs = DEFAULT_MAX_AGE_MS,
  maxTotalBytes = DEFAULT_MAX_TOTAL_BYTES,
  nowMs = Date.now(),
  activePartPaths = null,
  onBatch = null,
} = {}) {
  const rootList = Array.isArray(roots) ? roots : [];
  const seenRealRoots = new Set();
  const files = [];
  for (const rootEntry of rootList) {
    await collectFilesUnderRoot(rootEntry, seenRealRoots, files);
  }
  const activeParts = await normalizeActivePartPaths(activePartPaths);

  const eligible = files.filter((file) => {
    if (file.name.startsWith(".part-")) {
      if (activeParts.has(file.filePath)) return false;
      if ((nowMs - file.mtimeMs) < ACTIVE_PART_GRACE_MS) return false;
    }
    return true;
  });

  let totalBytes = files.reduce((sum, f) => sum + f.size, 0);
  const kept = [];
  let ageDeletedCount = 0;
  let ageDeletedBytes = 0;

  for (const file of eligible) {
    if (maxAgeMs >= 0 && (nowMs - file.mtimeMs) > maxAgeMs) {
      if (await safeUnlinkWithinRoot(file)) {
        ageDeletedCount += 1;
        ageDeletedBytes += file.size;
        totalBytes = Math.max(0, totalBytes - file.size);
        continue;
      }
    }
    kept.push(file);
  }

  const batches = [];
  if (ageDeletedCount > 0) {
    const batch = {
      reason: "age_ttl",
      deletedCount: ageDeletedCount,
      deletedBytes: ageDeletedBytes,
      remainingBytes: totalBytes,
      maxAgeMs,
      maxTotalBytes,
    };
    batches.push(batch);
    if (typeof onBatch === "function") {
      try {
        await onBatch(batch);
      } catch {
        // Never let batch logging break retention.
      }
    }
  }

  let capDeletedCount = 0;
  let capDeletedBytes = 0;
  if (maxTotalBytes >= 0 && totalBytes > maxTotalBytes) {
    kept.sort((a, b) => (a.mtimeMs - b.mtimeMs) || a.filePath.localeCompare(b.filePath));
    for (const file of kept) {
      if (totalBytes <= maxTotalBytes) break;
      if (await safeUnlinkWithinRoot(file)) {
        capDeletedCount += 1;
        capDeletedBytes += file.size;
        totalBytes = Math.max(0, totalBytes - file.size);
      }
    }
  }

  if (capDeletedCount > 0) {
    const batch = {
      reason: "size_cap",
      deletedCount: capDeletedCount,
      deletedBytes: capDeletedBytes,
      remainingBytes: totalBytes,
      maxAgeMs,
      maxTotalBytes,
    };
    batches.push(batch);
    if (typeof onBatch === "function") {
      try {
        await onBatch(batch);
      } catch {
        // Never let batch logging break retention.
      }
    }
  }

  return {
    scannedCount: files.length,
    remainingBytes: totalBytes,
    batches,
  };
}

module.exports = {
  ACTIVE_PART_GRACE_MS,
  DEFAULT_MAX_AGE_MS,
  DEFAULT_MAX_TOTAL_BYTES,
  DEFAULT_PRUNE_INTERVAL_MS,
  DEFAULT_STARTUP_DELAY_MS,
  pruneAttachments,
};
