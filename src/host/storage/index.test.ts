// @vitest-environment node
import { expect, it, vi } from "vitest";
import { link, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createStorageService } from "./index";

it("measures only declared roots once, caches until refresh and leaves unavailable sources unknown", async () => {
  const root = await mkdtemp(join(tmpdir(), "lens-storage-"));
  try {
    const data = join(root, "data");
    const plugins = join(root, "plugins");
    const file = join(data, "attachments", "one");
    for (const dir of [join(data,"cache"), join(data,"attachments"),join(plugins,"example"),join(data,"plugins","example","data")])
      await mkdir(dir, { recursive: true });
    await writeFile(file, "hello");
    await link(file, join(data,"cache","two"));
    await writeFile(join(root,"outside"), "untouched");
    if (process.platform !== "win32") await symlink(root,join(data,"cache","outside"));
    await writeFile(join(plugins,"example","lens-plugin.json"),JSON.stringify({ name:"Example", data:{ stores:[{slug:"notes"}], files:[{name:"state"},{name:"../../../outside"}] } }));
    await writeFile(join(data,"plugins","example","state"), "abc");
    const db = join(data,"plugins","example","data","lens.plugins.example.notes.db");
    await writeFile(db, "store");
    await writeFile(db+"-wal", "pending");
    await link(db,join(data,"plugins","example","notes.sqlite3"));
    const service = createStorageService({ data, plugins, runtime:join(root,"runtime"), userData:join(root,"user") });
    const read = vi.fn(async () => { throw new Error("offline"); });
    const [first, same] = await Promise.all([service.read(read,false),service.read(read,false)]);
    expect(first).toBe(same);
    expect(first.entries[0].details).toMatchObject([{label:"one",bytes:5}]);
    expect(first.entries.reduce((sum,e)=>sum+(e.bytes ?? 0),0)).toBe(20);
    expect(first.entries.find(e=>e.label==="Example · notes")).toMatchObject({bytes:12,files:2});
    expect(first.entries.find(e=>e.kind==="recording")?.bytes).toBeNull();
    expect(first.entries.find(e=>e.key==="lens:cache" && e.kind==="projects")?.bytes).toBe(0);
    expect(JSON.stringify(first)).not.toContain(root);
    await writeFile(file,"updated");
    expect(await service.read(read,false)).toBe(first);
    const fresh = await service.read(read,true);
    expect(fresh.entries[0].bytes).toBe(7);
    expect(read).toHaveBeenCalledTimes(2);
  } finally { await rm(root, { recursive:true, force:true }); }
});
