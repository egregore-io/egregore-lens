// @vitest-environment node
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";
import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import { realWorker } from "@/stores/threads/__tests__/realWorker";
import { quietMessages } from "./__tests__/quietMessages";
import manifest from "../../plugins/lens.action-board/lens-plugin.json";
import { pluginStore } from "./pluginStore";
import { sharedDiscussionsHost } from "./sharedDiscussionsHost";
const require = createRequire(import.meta.url);
const { createMobilePeer } = require("../../electron/mobilePeer.cjs");
const { createSharedDiscussions } = require("../../electron/sharedDiscussions.cjs");

it.skipIf(!process.env.LENS_PLUGIN_BIN)("keeps a phone reply once through lost acknowledgement, new peer and desktop push", async () => {
  const worker = realWorker();
  const owner = "h_" + "b".repeat(32);
  const host = sharedDiscussionsHost({
    platform: "linux", boardManifest: manifest, dataHome: worker.home, warn() {},
    gateway: async () => ({ url: "http://127.0.0.1:47000", token: "fixture" }),
    person: async () => ({ id: owner, name: null }), messages: quietMessages,
    storage: ({ signal }) => pluginStore(worker.invoke, signal),
    fetch: async () => Response.json({ peers: [] }),
    invoke: async name => {
      if (name.startsWith("comments.")) throw new Error("Unexpected Python call");
      if (name === "board.item_get") return { id: "ticket", ref: "T-1", egregoreProjectId: "p", status: "todo", updatedAt: 1 };
      if (name === "projects.action_columns_list") return { project_scope: "p", columns: [{ id: "todo", project_scope: "p", kind: "not_started" }] };
      if (name === "projects.list_projects") return { projects: [{ id: "p" }] };
      if (name === "projects.get_project") return { project: { id: "p" }, runtime_links: [], resources: [{ kind: "folder", path: worker.home, role: null, project_id: "p" }] };
      return [];
    },
  });
  const discussions = createSharedDiscussions({ parts: {}, warn() {}, load: () => ({ localDiscussionsHost: () => host }),
    invoke: async () => ({ profile: "test" }) });
  const connections = new Set<() => void>();
  async function connect() {
    const frames: { type: string; id: string; envelope: { value: any } }[] = [];
    const socket = Object.assign(new EventEmitter(), { OPEN: 1, readyState: 1, bufferedAmount: 0,
      send: (text: string) => frames.push(JSON.parse(text)) });
    const peer = createMobilePeer(socket, { invoke: vi.fn() }, { count: 0, bytes: 0 }, discussions.phone);
    connections.add(peer.close);
    let count = 0;
    const send = (frame: object) => socket.emit("message", Buffer.from(JSON.stringify(frame)), false);
    const request = async (command: string, args: object) => {
      const id = String(++count);
      send({ type: "invoke", command, id, args });
      await vi.waitFor(() => expect(frames.some(row => row.id === id)).toBe(true), { interval: 5, timeout: 3000 });
      return frames.find(row => row.id === id)!.envelope.value;
    };
    expect((await request("comments.capabilities", {})).owner).toBe(owner);
    send({ type: "subscribe", event: "lens:phone-discussions" });
    return { close: peer.close, frames, call: (operation: string, ...args: unknown[]) => request("comments.discussion", { operation, args }) };
  }
  try {
    await discussions.start();
    await vi.waitFor(() => expect(host.visit()).not.toBeNull());
    const first = await connect();
    const start = { requestId: crypto.randomUUID(), body: "Here" };
    const subject = { kind: "task", v: 1, taskId: "ticket" };
    const opened = await first.call("openWithEntry", subject, {}, start);
    expect(opened).toMatchObject({ ok: true, value: { entry: { author: { id: owner } } } });
    const thread = opened.value.thread.id;
    const reply = { kind: "note", requestId: crypto.randomUUID(), body: "Once", author: { id: "wrong", label: "wrong" } };
    await first.call("append", thread, reply); // Discard the result, as on disconnect.
    first.close();
    const second = await connect();
    expect(await second.call("append", thread, reply)).toMatchObject({ ok: true, value: { author: { id: owner } } });
    expect((await host.comments.listEntries(thread)).entries.map(e => e.body)).toEqual(["Here", "Once"]);
    const file = join(worker.home, "notes.md");
    writeFileSync(file, "Totals\n");
    const fileThread = await second.call("openWithEntry", {
      kind: "file", v: 1, path: file, startLine: 1, endLine: 1, block: "paragraph", anchor: "Totals",
    }, {}, { requestId: crypto.randomUUID(), body: "Check totals" });
    expect(fileThread, JSON.stringify(fileThread)).toMatchObject({ ok: true, value: { entry: { author: { id: owner } } } });
    expect((await host.comments.listEntries(fileThread.value.thread.id)).entries[0].body).toBe("Check totals");
    second.frames.length = 0;
    await host.comments.append(thread, { kind: "note", body: "Desktop" });
    await vi.waitFor(() => expect(second.frames.some(frame => frame.type === "event")).toBe(true), { timeout: 3000 });
    expect((await second.call("listEntries", thread)).value.entries).toHaveLength(3);
  } finally {
    for (const close of connections) close();
    discussions.stop();
    worker.close();
  }
}, 15000);
