// @vitest-environment node
import { expect, it, onTestFinished, vi } from "vitest";
import { storeFeed } from "@/threads/storage/storeFeed";
import { LensStoreError } from "@/threads/storage/transport";
import { realWorker } from "@/stores/threads/__tests__/realWorker";
import { pluginStore } from "./pluginStore";

it.skipIf(!process.env.LENS_PLUGIN_BIN)("notices on the next read that Nexus was started anew, and lets the connection go", async () => {
  const worker = realWorker();
  onTestFinished(() => worker.close());
  let restarted = false;
  const visit = new AbortController();
  // As lensPluginIpc: bound to one start of Nexus.
  const raw = await pluginStore(async (method, args) => {
    if (restarted) throw new LensStoreError("conflict", "Local Nexus changed");
    return worker.invoke(method, args);
  }, visit.signal);
  const { store, follow } = storeFeed(raw, () => !visit.signal.aborted, visit.signal);
  const ended = vi.fn();
  follow().then(ended, ended);
  await store.read({ subject: "lens", table: "comment_threads", limit: 1 });
  await new Promise(resolve => setTimeout(resolve, 1100));
  restarted = true;
  await expect(store.read({ subject: "lens", table: "comment_threads", limit: 2 })).rejects.toMatchObject({ kind: "conflict" });
  await new Promise(resolve => setTimeout(resolve, 1500));
  visit.signal.aborted || expect(ended).toHaveBeenCalled();
  visit.abort();
});
