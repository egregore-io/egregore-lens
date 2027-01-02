// @vitest-environment node
import { expect, it, vi } from "vitest";
import { link, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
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
