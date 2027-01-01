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
    for (const dir of [join(data,"cache"), join(data,"attachments"),join(plugins,"example"),join(data,"plugins","example")])
      await mkdir(dir, { recursive: true });
    await writeFile(file, "hello");
    await link(file, join(data,"cache","two"));
    await writeFile(join(root,"outside"), "untouched");
    if (process.platform !== "win32") await symlink(root,join(data,"cache","outside"));
    await writeFile(join(plugins,"example","lens-plugin.json"),JSON.stringify({ data:{ files:[{name:"state"},{name:"../../../outside"}] } }));
    await writeFile(join(data,"plugins","example","state"), "abc");
    const service = createStorageService({ data, plugins, runtime:join(root,"runtime"), userData:join(root,"user") });
    const read = vi.fn(async () => { throw new Error("offline"); });
    const [first, same] = await Promise.all([service.read(read,false),service.read(read,false)]);
    expect(first).toBe(same);
    expect(first.entries.reduce((sum,e)=>sum+(e.bytes ?? 0),0)).toBe(8);
    expect(first.entries.find(e=>e.kind==="recording")?.bytes).toBeNull();
    expect(first.entries.find(e=>e.kind==="cache" && e.label==="Lens cache")?.bytes).toBe(0);
    expect(JSON.stringify(first)).not.toContain(root);
    await writeFile(file,"updated");
    expect(await service.read(read,false)).toBe(first);
    const fresh = await service.read(read,true);
    expect(fresh.entries[0].bytes).toBe(7);
    expect(read).toHaveBeenCalledTimes(2);
  } finally { await rm(root, { recursive:true, force:true }); }
});
