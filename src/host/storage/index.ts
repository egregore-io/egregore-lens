import { lstat, opendir, readFile, statfs } from "node:fs/promises";
import { createHash } from "node:crypto";
import { basename, dirname, join, relative, resolve } from "node:path";
import type {
  ClearCacheResult,
  ClearableCacheKey,
  StorageEntry,
  StorageSnapshot,
} from "../../runtime/storage";

const CLEARABLE_CACHE_KEYS = ["lens:Cache", "lens:Code Cache"] as const;
function isClearableCacheKey(key: string): key is ClearableCacheKey {
  return (CLEARABLE_CACHE_KEYS as readonly string[]).includes(key);
}

interface Roots {
  data: string;
  userData: string;
  plugins: string;
  runtime: string;
}
export interface BrowserCacheClearers {
  getSessionStoragePath: () => string | null;
  clearHttpCache: () => Promise<void>;
  clearCodeCache: () => Promise<void>;
}
type NexusRead = () => Promise<{ entries: readonly StorageEntry[]; incomplete?: boolean; unsupported?: boolean }>;
const uiCacheFiles = [
  "ui-cache.sqlite3",
  "ui-cache.sqlite3-wal",
  "ui-cache.sqlite3-shm",
  "ui-cache.sqlite3-journal",
] as const;
const folders = [
  ["files", "attachments", "Chat attachments"], ["files", "review-files", "Files under review"],
  ["files", "comment-files", "Files in comments"], ["cache", "review-renditions", "Review previews"],
  ["projects", "kernel", "Lens databases"], ["logs", "logs", "Lens logs"],
  ["backups", "backups", "Lens backups"], ["projects", "projects.db", "Projects database"],
  ["projects", "action_board.db", "Tickets"], ["projects", "review-snapshots", "Review snapshots"],
] as const;
const browser = [
  ["cache", "Cache", "Window cache"], ["cache", "Code Cache", "Code cache"],
  ["cache", "GPUCache", "Graphics cache"], ["browser", "Partitions", "Browser profiles"],
  ["browser", "Local Storage", "Site data"], ["downloads", "updates", "Downloaded updates"],
] as const;
const safeName = (s: unknown): s is string => typeof s === "string" && /^[a-z0-9][a-z0-9_.-]{0,154}$/i.test(s);

async function plain(path: string) {
  for (let p = path; ; p = dirname(p)) {
    const stat = await lstat(p);
    if (stat.isSymbolicLink()) throw new Error("Linked storage");
    if (dirname(p) === p) return;
  }
}

async function children(path: string) {
  await plain(path);
  const names: string[] = [];
  let visits = 0;
  for await (const entry of await opendir(path)) {
    if (++visits > 2000) throw new Error("Too many entries");
    if (entry.isDirectory() && safeName(entry.name)) names.push(entry.name);
  }
  return names.sort();
}

async function measure(roots: Roots, nexus: NexusRead): Promise<{ snapshot: StorageSnapshot; cacheable: boolean }> {
  const seen = new Set<string>();
  const entries: StorageEntry[] = [];
  const remote = nexus().catch(() => null);
  const device = await lstat(roots.data, { bigint: true }).then(stat => stat.dev).catch(() => null);
  let localBytes = 0;
  let visits = 0;
  function addEmpty(kind: string, key: string, label: string, owner: string | null = null) {
    entries.push({ key: "lens:" + key, kind, label, owner, bytes: 0, files: 0, modifiedAt: null, inUse: null, former: false });
  }
  async function add(
    kind: string,
    key: string,
    label: string,
    paths: string[],
    owner: string | null = null,
    skip?: (path: string) => boolean,
  ) {
    const details: StorageEntry[] = [];
    const showFiles = ["files", "downloads", "backups"].includes(kind)
      || key.startsWith("projects:")
      || key === "ui-cache"
      || key === "cache";
    const pending = new Set<string>();
    let onDevice = 0, bytes = 0, files = 0, modifiedAt: number | null = null;
    const walk = async (path: string, depth: number): Promise<void> => {
      if (skip?.(path)) return;
      if (++visits > 250000 || depth > 48) throw new Error("Measurement limit");
      const stat = await lstat(path, { bigint: true });
      if (stat.isSymbolicLink()) return;
      if (stat.isDirectory()) {
        for await (const child of await opendir(path)) await walk(join(path, child.name), depth + 1);
      } else if (stat.isFile()) {
        const identity = stat.dev + ":" + stat.ino;
        if (seen.has(identity) || pending.has(identity)) return;
        pending.add(identity);
        bytes += Number(stat.size);
        if (stat.dev === device) onDevice += Number(stat.size);
        files++;
        if (showFiles && details.length < 2000 && visits < 30000) {
          const digest = createHash("sha256").update(relative(paths[0], path)).digest("hex");
          const name = basename(path).replace(/^[a-f0-9-]{24,}(?=\.|$)/i, "File");
          details.push({ key: "lens:" + key + ":" + digest, kind, label: name, owner, bytes: Number(stat.size),
            files: 1, modifiedAt: Number(stat.mtimeMs), inUse: null, former: false });
        }
        modifiedAt = Math.max(modifiedAt ?? 0, Number(stat.mtimeMs));
      }
    };
    let known = paths.length > 0;
    for (const path of paths) {
      try {
        await plain(path);
        await walk(path, 0);
        if (/\.(db|sqlite3)$/.test(path)) {
          for (const suffix of ["-wal", "-shm", "-journal"]) {
            try { await walk(path + suffix, 0); }
            catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
          }
        }
      } catch { known = false; }
    }
    if (known) {
      localBytes += onDevice;
      for (const identity of pending) seen.add(identity);
    } else modifiedAt = null;
    if (known && showFiles && files > details.length) {
      details.push({ key: "lens:" + key + ":remaining", kind, label: "More files", owner,
        bytes: bytes - details.reduce((sum, row) => sum + (row.bytes ?? 0), 0),
        files: files - details.length, modifiedAt: null, inUse: null, former: false });
    }
    entries.push({ ...(known && details.length ? { details } : {}), key: "lens:" + key, kind, label, owner, bytes: known ? bytes : null,
      files: known ? files : null, modifiedAt, inUse: null, former: false });
  }
  for (const [kind, file, label] of folders) await add(kind, file, label, [join(roots.data, file)]);
  const cacheDir = join(roots.data, "cache");
  const uiCachePaths = new Set(uiCacheFiles.map(name => join(cacheDir, name)));
  const uiCacheDb = join(cacheDir, "ui-cache.sqlite3");
  let uiCacheFound: string[] = [];
  let uiCacheFailed = false;
  let hasMainUiCache = false;
  for (const name of uiCacheFiles) {
    const candidate = join(cacheDir, name);
    try {
      await plain(candidate);
      if (candidate === uiCacheDb) hasMainUiCache = true;
      else uiCacheFound.push(candidate);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") uiCacheFailed = true;
    }
  }
  if (hasMainUiCache) uiCacheFound = [uiCacheDb];
  if (uiCacheFailed) await add("projects", "ui-cache", "Local UI cache database", []);
  else if (uiCacheFound.length === 0) addEmpty("projects", "ui-cache", "Local UI cache database");
  else await add("projects", "ui-cache", "Local UI cache database", uiCacheFound);
  try {
    await plain(cacheDir);
    await add("other", "cache", "Lens working data", [cacheDir], null, path => uiCachePaths.has(path));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") addEmpty("other", "cache", "Lens working data");
    else await add("other", "cache", "Lens working data", []);
  }
  for (const [kind, file, label] of browser) await add(kind, file, label, [join(roots.userData, file)]);
  for (const [kind, dir] of [["projects", join(roots.data,"projects")], ["versions", join(roots.runtime,"versions")]] as const) {
    const names = await children(dir).catch(() => null);
    if (!names) await add(kind, kind, kind === "versions" ? "Installed versions" : "Project files", []);
    for (const [i,name] of (names ?? []).entries()) {
      const label = kind === "projects" ? "Project " + (i + 1) : name;
      await add(kind, kind + ":" + name, label, [join(dir, name)], name);
    }
  }
  const plugins = await children(roots.plugins).catch(() => null);
  if (!plugins) await add("plugin", "plugins", "Plugin data", []);
  for (const id of plugins ?? []) {
    try {
      const manifest = join(roots.plugins, id, "lens-plugin.json");
      await plain(manifest);
      const stat = await lstat(manifest);
      if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error("Invalid plugin manifest");
      const { data, name: pluginName } = JSON.parse(await readFile(manifest, "utf8"));
      const dir = join(roots.data, "plugins", id);
      const title = typeof pluginName === "string" ? pluginName : "Plugin";
      const describe = (slug: string) => title + " · " + slug.replaceAll("-", " ");
      for (const { slug } of data?.stores ?? []) {
        if (!safeName(slug)) continue;
        const paths = [join(dir, "data", "lens.plugins." + id + "." + slug + ".db"), join(dir, slug + ".sqlite3")];
        if (slug === "read-marks") paths.push(join(dir, "rail-read-marks.sqlite3"));
        const available: string[] = [];
        let failed = false;
        for (const path of paths) {
          try { await plain(path); available.push(path); }
          catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") failed = true;
          }
        }
        if (failed) await add("plugin", id + ":store:" + slug, describe(slug), [], id);
        else if (available.length === 0) addEmpty("plugin", id + ":store:" + slug, describe(slug), id);
        else await add("plugin", id + ":store:" + slug, describe(slug), available, id);
      }
      for (const { name } of data?.files ?? []) {
        if (!safeName(name)) continue;
        await add("plugin", id + ":file:" + name, describe(name), [join(dir, name)], id);
      }
    } catch { await add("plugin", id, "Plugin data", [], id); }
  }
  const result = await remote;
  const nexusStatus = result == null ? "unavailable" : result.unsupported ? "unsupported" : "ok";
  if (nexusStatus === "ok" && result) entries.push(...result.entries);
  else if (nexusStatus === "unavailable") for (const kind of ["recording","harness","search","plugin","logs"])
    await add(kind, "unavailable:" + kind, "Nexus unavailable", []);
  const disk = await statfs(roots.data).then(s => ({
    localBytes, total: s.blocks * s.bsize, free: s.bavail * s.bsize,
  })).catch(() => null);
  return {
    snapshot: { entries, disk, measuredAt: Date.now(), incomplete: Boolean(result?.incomplete), nexusStatus },
    cacheable: nexusStatus === "ok",
  };
}

export function createStorageService(roots: Roots) {
  let last: StorageSnapshot | undefined;
  let running: Promise<StorageSnapshot> | undefined;
  let busy: Promise<void> | undefined;
  const runRead = (nexus: NexusRead) =>
    measure(roots, nexus).then(({ snapshot, cacheable }) => {
      last = cacheable ? snapshot : undefined;
      return snapshot;
    });
  return {
    read(nexus: NexusRead, refresh: boolean) {
      if (!refresh && last && !busy) return Promise.resolve(last);
      if (running) return running;
      const priorBusy = busy;
      let current: Promise<StorageSnapshot> | undefined;
      current = (async (): Promise<StorageSnapshot> => {
        try {
          if (priorBusy) await priorBusy;
          return await runRead(nexus);
        } finally {
          if (running === current) running = undefined;
        }
      })();
      running = current;
      return current;
    },
    clearCache(
      key: unknown,
      nexus: NexusRead,
      clearers: BrowserCacheClearers,
    ): Promise<ClearCacheResult> {
      if (typeof key !== "string" || !isClearableCacheKey(key)) {
        return Promise.reject(new Error("Only Window cache and Code cache can be cleared here."));
      }
      const sessionPath = clearers.getSessionStoragePath();
      if (!sessionPath || resolve(sessionPath) !== resolve(roots.userData)) {
        return Promise.reject(new Error("Electron session storage path does not match measured cache folder."));
      }
      const priorRunning = running;
      const priorBusy = busy;
      let finishGate!: () => void;
      const gate = new Promise<void>((resolveGate) => {
        finishGate = resolveGate;
      });
      busy = gate;
      return (async (): Promise<ClearCacheResult> => {
        try {
          if (priorRunning) await priorRunning.catch(() => {});
          if (priorBusy) await priorBusy;
          const before = last ?? (await runRead(nexus));
          const measuredBeforeBytes = before.entries.find((e) => e.key === key)?.bytes ?? null;
          if (key === "lens:Cache") {
            await clearers.clearHttpCache();
          } else {
            await clearers.clearCodeCache();
          }
          last = undefined;
          const snapshot = await runRead(nexus);
          const measuredAfterBytes = snapshot.entries.find((e) => e.key === key)?.bytes ?? null;
          const measuredDeltaBytes =
            measuredBeforeBytes != null && measuredAfterBytes != null
              ? Math.max(0, measuredBeforeBytes - measuredAfterBytes)
              : null;
          return {
            key,
            measuredBeforeBytes,
            measuredAfterBytes,
            measuredDeltaBytes,
            snapshot,
          };
        } finally {
          if (busy === gate) busy = undefined;
          finishGate();
        }
      })();
    },
  };
}
