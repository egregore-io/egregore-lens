// @vitest-environment node
import { expect, it, vi } from "vitest";
import { link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Storage } from "@egregore/nexus-sdk/objects";
import { createStorageService } from "./index";

it("separates the UI cache database from ordinary cache, treats absent plugin stores as zero and retries when Nexus is offline", async () => {
  const root = await mkdtemp(join(tmpdir(), "lens-storage-"));
  try {
    const data = join(root, "data");
    const plugins = join(root, "plugins");
    const file = join(data, "attachments", "one");
    for (const dir of [
      join(data,"cache"),
      join(data,"attachments"),
      join(data,"kernel"),
      join(data,"review-snapshots"),
      join(data,"projects","alpha"),
      join(plugins,"example"),
      join(data,"plugins","example","data"),
    ])
      await mkdir(dir, { recursive: true });
    await writeFile(join(data,"kernel","state.db"), "db");
    await writeFile(join(data,"review-snapshots","snap"), "s");
    await writeFile(join(data,"projects","alpha","page.md"), "p");
    await writeFile(file, "hello");
    await link(file, join(data,"cache","two"));
    await writeFile(join(data,"cache","plain-cache"), "temp");
    await writeFile(join(data,"cache","ui-cache.sqlite3"), "sqlite");
    await writeFile(join(data,"cache","ui-cache.sqlite3-wal"), "journal");
    await writeFile(join(root,"outside"), "untouched");
    if (process.platform !== "win32") await symlink(root,join(data,"cache","outside"));
    await writeFile(join(plugins,"example","lens-plugin.json"),JSON.stringify({
      name:"Example",
      data:{ stores:[{slug:"notes"}, {slug:"empty"}], files:[{name:"state"},{name:"../../../outside"}] },
    }));
    await writeFile(join(data,"plugins","example","state"), "abc");
    const db = join(data,"plugins","example","data","lens.plugins.example.notes.db");
    await writeFile(db, "store");
    await writeFile(db+"-wal", "pending");
    await link(db,join(data,"plugins","example","notes.sqlite3"));
    const service = createStorageService({ data, plugins, runtime:join(root,"runtime"), userData:join(root,"user") });
    const offline = vi.fn(async () => { throw new Error("offline"); });
    const [first, same] = await Promise.all([service.read(offline,false),service.read(offline,false)]);
    expect(first).toBe(same);
    expect(first.entries.find(e=>e.key==="lens:attachments")?.details).toMatchObject([{label:"one",bytes:5}]);
    expect(first.entries.find(e=>e.key==="lens:ui-cache")).toMatchObject({ kind:"projects", bytes:13, files:2 });
    expect(first.entries.find(e=>e.key==="lens:cache")).toMatchObject({ kind:"other", label:"Lens working data", bytes:4, files:1 });
    expect(first.entries.find(e=>e.key==="lens:cache")?.details).toMatchObject([{label:"plain-cache",bytes:4}]);
    expect(first.entries.reduce((sum,e)=>sum+(e.bytes ?? 0),0)).toBe(41);
    expect(first.entries.filter(e=>e.key.startsWith("lens:projects:")).map(e=>e.owner)).toEqual(["alpha"]);
    expect(first.entries.find(e=>e.label==="Project 1")?.owner).toBe("alpha");
    expect(first.entries.find(e=>e.label==="Example · notes")).toMatchObject({bytes:12,files:2});
    expect(first.entries.find(e=>e.label==="Example · empty")).toMatchObject({bytes:0,files:0});
    expect(first.entries.find(e=>e.kind==="recording")?.bytes).toBeNull();
    expect(JSON.stringify(first)).not.toContain(root);

    let incomplete = true;
    const online = vi.fn(async () => {
      const answer = await Storage.list({
        daemonBootId: "boot",
        capabilities: [],
        observe: () => () => {},
        signal: new AbortController().signal,
        current: () => true,
        transport: {
          write: async () => new TextEncoder().encode(JSON.stringify({ measuredAt: 1, incomplete, entries: [] })),
        },
      });
      if (answer.state !== "done") throw new Error("Storage unavailable");
      return answer.value;
    });
    const retried = await service.read(online, false);
    expect(online).toHaveBeenCalledTimes(1);
    expect(retried.incomplete).toBe(true);
    await writeFile(file,"updated");
    expect(await service.read(online,false)).toBe(retried);
    const fresh = await service.read(online,true);
    expect(fresh.entries.find(e=>e.key==="lens:attachments")?.bytes).toBe(7);
    expect(online).toHaveBeenCalledTimes(2);

    const outage = await service.read(offline, true);
    expect(outage.entries.find(e => e.kind === "recording")?.bytes).toBeNull();
    incomplete = false;
    await writeFile(file, "recovered");
    const recovered = await service.read(online, false);
    expect(online).toHaveBeenCalledTimes(3);
    expect(recovered).not.toBe(fresh);
    expect(recovered.incomplete).toBe(false);
    expect(recovered.nexusStatus).toBe("ok");
    expect(recovered.entries.find(e => e.key === "lens:attachments")?.bytes).toBe(9);

    const unsupported = vi.fn(async () => ({ entries: [], unsupported: true }));
    const oldNexus = await service.read(unsupported, true);
    expect(oldNexus.nexusStatus).toBe("unsupported");
    expect(oldNexus.entries.some(e => e.label === "Nexus unavailable")).toBe(false);
    expect(oldNexus.entries.find(e => e.key === "lens:attachments")?.bytes).toBe(9);
    // Unsupported snapshots stay uncacheable so upgrading Nexus takes effect without manual refresh.
    const afterUpgrade = await service.read(online, false);
    expect(online).toHaveBeenCalledTimes(4);
    expect(afterUpgrade.nexusStatus).toBe("ok");
  } finally { await rm(root, { recursive:true, force:true }); }
});

it("clears only Window cache and Code cache through Electron session APIs while preserving mixed cache folder contents byte-for-byte", async () => {
  const root = await mkdtemp(join(tmpdir(), "lens-storage-clear-"));
  try {
    const data = join(root, "data");
    const userData = join(root, "user");
    const cacheDir = join(data, "cache");
    const renditionsDir = join(data, "review-renditions");
    const httpCacheDir = join(userData, "Cache");
    const codeCacheDir = join(userData, "Code Cache");
    for (const dir of [
      join(cacheDir, "page-decisions"),
      join(cacheDir, "looked-at-packs"),
      renditionsDir,
      httpCacheDir,
      codeCacheDir,
    ]) {
      await mkdir(dir, { recursive: true });
    }

    // Synthetic mixed $LENS_DATA/cache matching real folder layout (made-up contents).
    const preservedFiles: Record<string, string> = {
      [join(cacheDir, "jira-secrets.json")]: '{"fake":"jira-secret"}',
      [join(cacheDir, "push-vapid.json")]: '{"fake":"vapid-key"}',
      [join(cacheDir, "page-decisions", "d1.json")]: '{"decision":"keep"}',
      [join(cacheDir, "looked-at-packs", "p1.json")]: '{"pack":"seen"}',
      [join(cacheDir, "lens.lock")]: "12345",
      [join(renditionsDir, `${"a".repeat(64)}.json`)]: '{"preview":true}',
    };
    for (const db of [
      "ui-cache.sqlite3",
      "logs.sqlite3",
      "session-events.sqlite3",
      "session-ui.sqlite3",
      "ticket-search-index.sqlite3",
      "ticket-dedupe-index.sqlite3",
      "workspace-state.sqlite3",
    ]) {
      preservedFiles[join(cacheDir, db)] = `main:${db}`;
      preservedFiles[join(cacheDir, `${db}-wal`)] = `wal:${db}`;
      preservedFiles[join(cacheDir, `${db}-shm`)] = `shm:${db}`;
      preservedFiles[join(cacheDir, `${db}-journal`)] = `journal:${db}`;
    }
    for (const [filePath, content] of Object.entries(preservedFiles)) {
      await writeFile(filePath, content);
    }
    await writeFile(join(httpCacheDir, "entry-1"), "x".repeat(500));
    await writeFile(join(codeCacheDir, "bytecode-1"), "y".repeat(300));

    const service = createStorageService({
      data,
      plugins: join(root, "plugins"),
      runtime: join(root, "runtime"),
      userData,
    });
    const nexusOk = vi.fn(async () => ({ entries: [], incomplete: false }));
    const clearHttpCache = vi.fn(async () => {
      await rm(join(httpCacheDir, "entry-1"), { force: true });
    });
    const clearCodeCache = vi.fn(async () => {
      await rm(join(codeCacheDir, "bytecode-1"), { force: true });
    });
    const clearers = {
      getSessionStoragePath: () => userData,
      clearHttpCache,
      clearCodeCache,
    };

    // Refuses lens:cache, lens:review-renditions, lens:ui-cache, and mismatched session path.
    for (const refused of ["lens:cache", "lens:review-renditions", "lens:ui-cache", "lens:attachments", "recording:agent:a"]) {
      await expect(service.clearCache(refused, nexusOk, clearers)).rejects.toThrow();
    }
    await expect(
      service.clearCache("lens:Cache", nexusOk, {
        ...clearers,
        getSessionStoragePath: () => join(root, "other-profile"),
      }),
    ).rejects.toThrow(/does not match/i);
    expect(clearHttpCache).not.toHaveBeenCalled();
    expect(clearCodeCache).not.toHaveBeenCalled();

    // Clears lens:Cache cleanly and reports measured delta.
    const resHttp = await service.clearCache("lens:Cache", nexusOk, clearers);
    expect(clearHttpCache).toHaveBeenCalledTimes(1);
    expect(clearCodeCache).toHaveBeenCalledTimes(0);
    expect(resHttp.measuredBeforeBytes).toBe(500);
    expect(resHttp.measuredAfterBytes).toBe(0);
    expect(resHttp.measuredDeltaBytes).toBe(500);

    // Clears lens:Code Cache cleanly and reports measured delta.
    const resCode = await service.clearCache("lens:Code Cache", nexusOk, clearers);
    expect(clearCodeCache).toHaveBeenCalledTimes(1);
    expect(resCode.measuredBeforeBytes).toBe(300);
    expect(resCode.measuredAfterBytes).toBe(0);
    expect(resCode.measuredDeltaBytes).toBe(300);

    // Every single synthetic secret, folder, lock, 7 SQLite DB families + sidecars, and preview survives byte-for-byte!
    for (const [filePath, expected] of Object.entries(preservedFiles)) {
      expect(await readFile(filePath, "utf8")).toBe(expected);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("serializes overlapping read and clear without deadlock and recovers cleanly after a rejected clearer", async () => {
  const root = await mkdtemp(join(tmpdir(), "lens-storage-concurrency-"));
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    const data = join(root, "data");
    const userData = join(root, "user-data");
    const httpCacheDir = join(userData, "Cache");
    await mkdir(data, { recursive: true });
    await mkdir(httpCacheDir, { recursive: true });
    await writeFile(join(httpCacheDir, "entry-1"), "x".repeat(400));

    const service = createStorageService({
      data,
      plugins: join(root, "plugins"),
      runtime: join(root, "runtime"),
      userData,
    });

    let releaseFirstRead!: () => void;
    const firstReadGate = new Promise<void>((resolveGate) => {
      releaseFirstRead = resolveGate;
    });
    const order: string[] = [];
    const nexusRead = vi
      .fn<() => Promise<{ entries: []; incomplete: false }>>()
      .mockImplementationOnce(async () => {
        order.push("read-start");
        await firstReadGate;
        order.push("read-end");
        return { entries: [], incomplete: false };
      })
      .mockResolvedValue({ entries: [], incomplete: false });

    let shouldFailClear = true;
    const clearHttpCache = vi.fn(async () => {
      order.push("clear-attempt");
      if (shouldFailClear) {
        shouldFailClear = false;
        throw new Error("clear failed");
      }
      await rm(join(httpCacheDir, "entry-1"), { force: true });
    });
    const clearers = {
      getSessionStoragePath: () => userData,
      clearHttpCache,
      clearCodeCache: vi.fn(async () => {}),
    };

    // Start a read, then invoke clearCache while that read is still in flight.
    const readPromise = service.read(nexusRead, true);
    const failedClearPromise = service.clearCache("lens:Cache", nexusRead, clearers);
    releaseFirstRead();

    const firstSnapshot = await readPromise;
    expect(firstSnapshot.entries.find((e) => e.key === "lens:Cache")?.bytes).toBe(400);
    await expect(failedClearPromise).rejects.toThrow("clear failed");
    expect(order).toEqual(["read-start", "read-end", "clear-attempt"]);

    // Flush microtasks/macrotasks to verify zero unhandled rejections were leaked.
    await new Promise((resolveTick) => setTimeout(resolveTick, 0));
    expect(unhandled).toEqual([]);

    // Retrying clearCache after the rejection succeeds and reports the measured byte delta.
    const retryResult = await service.clearCache("lens:Cache", nexusRead, clearers);
    expect(retryResult.measuredBeforeBytes).toBe(400);
    expect(retryResult.measuredAfterBytes).toBe(0);
    expect(retryResult.measuredDeltaBytes).toBe(400);
    expect(clearHttpCache).toHaveBeenCalledTimes(2);
  } finally {
    process.off("unhandledRejection", onUnhandled);
    await rm(root, { recursive: true, force: true });
  }
});
