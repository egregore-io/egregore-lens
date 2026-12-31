// @vitest-environment node
// The local Nexus as its two files and its socket show it, with a stand-in daemon.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { localDiscussionsSource, onLocalGatewayChange } from "./localGateway";

let home: string;
let daemon: Server | null = null;
beforeEach(() => { home = mkdtempSync(path.join(tmpdir(), "lens-nexus-")); });
afterEach(async () => {
  await new Promise<void>(resolve => { daemon ? daemon.close(() => resolve()) : resolve(); });
  daemon = null;
  rmSync(home, { recursive: true, force: true });
});

async function nexus(answer: object, url = "http://127.0.0.1:47000/") {
  const socket = path.join(home, "daemon.sock");
  daemon = createServer(connection => connection.once("data", (request: Buffer) => {
    const { requestId } = JSON.parse(request.subarray(4).toString("utf8"));
    const body = Buffer.from(JSON.stringify({ version: 1, requestId, ...answer }));
    const head = Buffer.alloc(4);
    head.writeUInt32BE(body.length);
    connection.end(Buffer.concat([head, body]));
  }));
  await new Promise<void>(resolve => { daemon!.listen(socket, resolve); });
  writeFileSync(path.join(home, "gateway.json"), JSON.stringify({ url }));
  writeFileSync(path.join(home, "daemon-ipc-endpoint.json"), JSON.stringify({ path: socket, token: "made-up-endpoint-token", daemonBootId: "boot-local" }));
}

it("requires a daemon endpoint even when discovery exists", async () => {
  writeFileSync(path.join(home, "gateway.json"), JSON.stringify({ url: "http://localhost/" }));
  await expect(localDiscussionsSource(home)()).rejects.toThrow("The local Nexus did not answer");
});

it("tells when Nexus writes one of its files, until nobody asks any more", async () => {
  const listener = vi.fn();
  const stop = onLocalGatewayChange(home, listener);
  writeFileSync(path.join(home, "other.json"), "{}");
  await new Promise(resolve => setTimeout(resolve, 100));
  expect(listener).not.toHaveBeenCalled();
  writeFileSync(path.join(home, "gateway.json"), "{}");
  await vi.waitFor(() => expect(listener).toHaveBeenCalled());
  stop();
  listener.mockClear();
  writeFileSync(path.join(home, "gateway.json"), "{ }");
  await new Promise(resolve => setTimeout(resolve, 100));
  expect(listener).not.toHaveBeenCalled();
  expect(() => onLocalGatewayChange(path.join(home, "missing"), listener)()).not.toThrow();
});

it("localDiscussionsSource falls back to bridge://local only when gateway.json is absent and daemon IPC is present", async () => {
  const socket = path.join(home, "daemon.sock");
  writeFileSync(path.join(home, "daemon-ipc-endpoint.json"), JSON.stringify({ path: socket, token: "made-up-endpoint-token", daemonBootId: "boot-local" }));
  expect(await localDiscussionsSource(home)()).toEqual({ url: "bridge://local", token: null, daemonBootId: "boot-local" });

  // Corrupt gateway.json must not silently downgrade to bridge://local.
  writeFileSync(path.join(home, "gateway.json"), "{not-json");
  await expect(localDiscussionsSource(home)()).rejects.toThrow(/^The local Nexus did not answer$/);
});

it("uses a loopback Gateway only as a local alias without requesting a bearer", async () => {
  await nexus({ error: { code: -32015 } });
  const connected = vi.fn();
  daemon!.on("connection", connected);
  expect(await localDiscussionsSource(home)()).toEqual({
    url: "bridge://local", token: null, daemonBootId: "boot-local", localGateway: "http://127.0.0.1:47000/",
  });
  writeFileSync(path.join(home, "gateway.json"), JSON.stringify({ url: "http://example.org:47000/" }));
  await expect(localDiscussionsSource(home)()).rejects.toThrow(/^The local Nexus did not answer$/);
  expect(connected).not.toHaveBeenCalled();
});
