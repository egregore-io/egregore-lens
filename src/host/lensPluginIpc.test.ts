// @vitest-environment node
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, Socket, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { askNexus, nexusEndpoint } from "./nexusSocket";
import { lensPluginIpc } from "./lensPluginIpc";

let home: string;
let daemon: Server;
let requests: { requestId: string; call: { params: { tool: string } } }[];
let respond: (requestId: string) => object | Buffer;

function endpoint(boot: string) {
  writeFileSync(join(home, "daemon-ipc-endpoint.json"), JSON.stringify({
    path: daemon.address(), token: "stand-in-secret", daemonBootId: boot, version: 1,
  }));
}

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), "lens-bridge-"));
  requests = [];
  respond = requestId => ({ requestId, version: 1, result: { result: { rows: ["é🌿"] } } });
  daemon = createServer(socket => {
    let received = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      received = Buffer.concat([received, chunk]);
      if (received.length < 4 || received.length < received.readUInt32BE(0) + 4) return;
      const req = JSON.parse(received.subarray(4).toString());
      requests.push(req);
      const answer = respond(req.requestId);
      if (Buffer.isBuffer(answer)) return socket.end(answer);
      const body = Buffer.from(JSON.stringify(answer));
      const frame = Buffer.alloc(body.length + 4);
      frame.writeUInt32BE(body.length);
      body.copy(frame, 4);
      socket.write(frame.subarray(0, 2));
      setImmediate(() => socket.end(frame.subarray(2)));
    });
  });
  const address = process.platform === "win32"
    ? "\\\\.\\pipe\\nexus-daemon-ipc-" + randomBytes(8).toString("hex")
    : join(home, "daemon-ipc.sock");
  await new Promise<void>((resolve, reject) => daemon.once("error", reject).listen(address, resolve));
  endpoint("one");
});

afterEach(async () => {
  await new Promise<void>(resolve => daemon.close(() => resolve()));
  rmSync(home, { recursive: true, force: true });
});

it("uses one local operator query for each tool, counting UTF-8 bytes", async () => {
  const send = lensPluginIpc(home);
  for (const method of ["read", "tables", "batch", "receipt", "changes"] as const) {
    const args = { subject: "café", forAgentId: "untrusted" };
    await expect(send(method, args)).resolves.toEqual({ rows: ["é🌿"] });
    expect(requests[requests.length - 1]).toEqual({
      version: 1, token: "stand-in-secret", requestId: expect.any(String),
      caller: { name: "operator", project: "default", sessionId: "local-operator",
        runtimeId: "local-operator", kind: "human", locality: "local", tier: "admin" },
      call: { mode: "query", method: "plugin.mcp.call_tool", params: { tool: "lens__" + method, arguments: args } },
    });
  }
  expect(new Set(requests.map(r => r.requestId)).size).toBe(5);
});

it("preserves a guarded write refusal and never resends it", async () => {
  respond = requestId => ({ requestId, version: 1, result: { result: { refused: "revision changed", kind: "stale_revision" } } });
  await expect(lensPluginIpc(home)("batch", {})).rejects.toMatchObject({ kind: "stale_revision" });
  expect(requests).toHaveLength(1);
});

it("does not expose the daemon error or token", async () => {
  respond = requestId => ({ requestId, version: 1, error: { code: -32015, message: "stand-in-secret" } });
  await expect(lensPluginIpc(home)("read", {})).rejects.toMatchObject({
    kind: "forbidden", message: expect.not.stringContaining("stand-in-secret"),
  });
});

it("rejects another request's answer, a short frame and an excessive size", async () => {
  const send = lensPluginIpc(home);
  respond = () => ({ version: 1, requestId: "different", result: { result: {} } });
  await expect(send("batch", {})).rejects.toMatchObject({ kind: "invalid_response" });
  for (const bytes of [[0, 0, 0, 8, 1], [1, 0, 0, 1]]) {
    respond = () => Buffer.from(bytes);
    await expect(send("batch", {})).rejects.toMatchObject({ name: "LensStoreError" });
  }
  expect(requests).toHaveLength(3);
});

it("refuses an answer crossing a restart and sends no more writes on that binding", async () => {
  const send = lensPluginIpc(home);
  respond = requestId => {
    endpoint("two");
    return { version: 1, requestId, result: { result: {} } };
  };
  await expect(send("read", {})).rejects.toMatchObject({ kind: "conflict" });
  await expect(send("batch", {})).rejects.toMatchObject({ kind: "conflict" });
  expect(requests).toHaveLength(1);
});

it("distinguishes a missing or disabled plugin from an offline daemon", async () => {
  respond = requestId => ({ requestId, version: 1, error: { code: -32003, message: "missing tool" } });
  await expect(lensPluginIpc(home)("tables", {})).rejects.toMatchObject({ kind: "plugin_required" });
});

it.each(["ENOENT", "EBUSY"])("reports a Windows plugin inspection fault once on %s", async code => {
  const endpoint = await nexusEndpoint(home);
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const connect = vi.spyOn(Socket.prototype, "connect").mockImplementation(function (this: Socket) {
    queueMicrotask(() => this.destroy(Object.assign(new Error(code), { code })));
    return this;
  });
  try {
    Object.defineProperty(process, "platform", { value: "win32" });
    const inspect = () => askNexus(endpoint, { mode: "query", method: "plugin.list", params: {} });
    await expect(inspect()).rejects.toMatchObject({ kind: "not_sent" });
    expect(connect).toHaveBeenCalledTimes(1);
    await expect(inspect()).rejects.toMatchObject({ kind: "not_sent" });
    expect(connect).toHaveBeenCalledTimes(2);
  } finally {
    Object.defineProperty(process, "platform", platform);
    connect.mockRestore();
  }
});
