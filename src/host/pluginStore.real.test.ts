// @vitest-environment node
import { afterEach, expect, it } from "vitest";
import { realWorker } from "@/stores/threads/__tests__/realWorker";
import { pluginStore } from "./pluginStore";

const programs = new Set<ReturnType<typeof realWorker>>();
afterEach(() => { for (const worker of programs) worker.close(); programs.clear(); });
const run = it.skipIf(!process.env.LENS_PLUGIN_BIN);
function start() {
  const worker = realWorker();
  programs.add(worker);
  return worker;
}
const file = (name: string) => ({
  subject: "file:" + name, mutationId: name, expectedRevision: 0,
  operations: [{ op: "insert" as const, table: "file_identities", row: {
    file_id: "file_" + name.repeat(32), project_id: null, path: "/a", location: "/a", revision: 1,
  } }],
});

run("a window loses a location between its check and its commit, so it rechecks the other subject", async () => {
  const worker = start();
  const second = await pluginStore(worker.invoke);
  let attempts = 0;
  const first = await pluginStore(async (method, args) => {
    if (method === "batch") {
      expect(args.expectedSeq).toBe(1);
      attempts++;
      await second.batch(file("b"));
    }
    return worker.invoke(method, args);
  });
  await expect(first.batch(file("a"))).rejects.toMatchObject({kind: "file_identity_conflict"});
  expect(attempts).toBe(1);
  expect((await first.receipt("a")).found).toBe(false);
  expect((await first.read({subject: "files", table: "file_identities"})).rows).toEqual([file("b").operations[0].row]);
});

run("cross-subject contention stops after three checks and ordinary writes use only their revision", async () => {
  const worker = start();
  let attempts = 0;
  const other = await pluginStore(async (method,args) => {
    if (method === "batch") expect(args.expectedSeq).toBeUndefined();
    return worker.invoke(method,args);
  });
  const store = await pluginStore(async (method,args) => {
    if (method === "batch") {
      const id = "item-" + attempts++;
      await other.batch({subject:id,expectedRevision:0,mutationId:id,operations:[
        {op:"insert",table:"ref_counters",row:{name:id,value:1}},
      ]});
    }
    return worker.invoke(method,args);
  });
  await expect(store.batch(file("a"))).rejects.toMatchObject({kind:"conflict"});
  expect(attempts).toBe(3);
  expect((await store.receipt("a")).found).toBe(false);
});

run("a commit between read pieces restarts the complete read, including split UTF-8", async () => {
  const worker = start();
  const second = await pluginStore(worker.invoke);
  await second.batch(file("a"));
  const subject = file("a").subject;
  const table = "file_comment_baselines";
  const content = "字📌".repeat(170000);
  let intercepted = false;
  const first = await pluginStore(async (method,args) => {
    if (!intercepted && method === "read" && args.piece) {
      intercepted = true;
      await second.batch({ subject, expectedRevision:2, mutationId:"replace",
        operations:[{op:"update",table,filter:[{col:"file_id",op:"eq",value:file("a").operations[0].row.file_id}],set:{content:"new",size:3,content_hash:"new"}}] });
    }
    return worker.invoke(method,args);
  });
  const write = { subject, expectedRevision:1, mutationId:"large", operations:[{op:"insert" as const,table,
    row:{ file_id:file("a").operations[0].row.file_id, content, content_hash:"old",size:Buffer.byteLength(content),observed_at:1 } }] };
  expect((await second.batch(write)).seq).toBe(3);
  expect((await second.read({subject,table})).rows[0].content).toBe(content);
  expect((await first.read({subject,table})).rows[0].content).toBe("new");
  expect(intercepted).toBe(true);
  expect((await first.changes({afterSeq:2})).events.map(event=>event.seq)).toEqual([3,4]);
},15000);

run("worker death mid-upload leaves no receipt or partial rows", async () => {
  const worker = start();
  const store = await pluginStore(async (method, args) => {
    const answer = await worker.invoke(method,args);
    if (method === "batch" && args.piece && "received" in (answer as object)) worker.restart();
    return answer;
  });
  await store.batch(file("a"));
  const subject = file("a").subject;
  const table = "file_comment_baselines";
  await expect(store.batch({ subject, expectedRevision:1, mutationId:"lost", operations:[{op:"insert",table,
    row:{ file_id:file("a").operations[0].row.file_id, content:"a".repeat(800000), content_hash:"old",size:800000,observed_at:1 } }] })).rejects.toMatchObject({kind:"invalid_params"});
  expect((await store.receipt("lost")).found).toBe(false);
  expect((await store.read({subject,table})).rows).toEqual([]);
  expect((await store.changes({afterSeq:2})).latestSeq).toBe(2);
});
