// @vitest-environment node
import { createPublicKey, verify as cryptoVerify } from "node:crypto";
import { createServer, type Server, type Socket } from "node:net";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  canonicalTargetDigest,
  createBridgeLiveClient,
  type BridgeLiveEvent,
  type SignedOperatorProof,
} from "./bridgeLive";

const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

function verifyProofSignature(proof: SignedOperatorProof): boolean {
  const rawPubkey = Buffer.from(proof.attestation.pubkey, "base64");
  const publicKey = createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, rawPubkey]),
    format: "der",
    type: "spki",
  });
  const payload = Buffer.from(
    `nexus-operator-proof-v1\n${proof.daemonBootId}\n${proof.action}\n${proof.targetDigest}\n${proof.nonce}\n${proof.issuedAtMs}`,
    "utf8",
  );
  return cryptoVerify(null, payload, publicKey, Buffer.from(proof.sig, "base64"));
}

function frame(obj: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(obj), "utf8");
  const head = Buffer.alloc(4);
  head.writeUInt32BE(body.length);
  return Buffer.concat([head, body]);
}

function readFrames(socket: Socket, onFrame: (msg: Record<string, unknown>) => void) {
  let buf = Buffer.alloc(0);
  socket.on("data", (chunk: Buffer) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 4) {
      const len = buf.readUInt32BE();
      if (buf.length < 4 + len) return;
      const msg = JSON.parse(buf.subarray(4, 4 + len).toString("utf8")) as Record<string, unknown>;
      buf = buf.subarray(4 + len);
      onFrame(msg);
    }
  });
}

async function startMockBridge(
  handler: (socket: Socket, msg: Record<string, unknown>) => void,
): Promise<{ sockPath: string; dir: string; close: () => Promise<void> }> {
  const dir = mkdtempSync(join(tmpdir(), "lens-bridge-test-"));
  const sockPath = join(dir, "lens-bridge.sock");
  const server: Server = createServer((socket) => {
    readFrames(socket, (msg) => handler(socket, msg));
  });
  await new Promise<void>((resolve) => server.listen(sockPath, resolve));
  return {
    sockPath,
    dir,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) {
    await cleanups.pop()!();
  }
});

async function startDaemon(home: string, daemonBootId: string, calls: Record<string, unknown>[] = [],
    options: { refuseFirst?: boolean; timeout?: boolean } = {}) {
  let registrations = 0;
  const daemon = await startMockBridge((socket, msg) => {
    const call = msg.call as Record<string, unknown>;
    const params = call.params as Record<string, unknown>;
    const envelope = { version: 1, requestId: msg.requestId };
    if (call.method === "local.operator.proof.register") {
      registrations++;
      expect(msg.operatorProof).toBeUndefined();
      if (options.refuseFirst && registrations === 1) {
        socket.end(frame({ ...envelope, error: { code: -32015 } }));
        return;
      }
      socket.end(frame({ ...envelope, result: { daemonBootId, attestation: {
        daemonBootId, pubkey: params.pubkey, pid: process.pid, issuedAtMs: Date.now(),
        expiresAtMs: Date.now() + 600_000, sig: "fake-daemon-sig",
      } } }));
      return;
    }
    const outer = msg.operatorProof as SignedOperatorProof;
    expect(outer.action).toBe("daemon.ipc");
    expect(outer.targetDigest).toBe(canonicalTargetDigest(call));
    expect(verifyProofSignature(outer)).toBe(true);
    expect(outer.nonce).not.toBe((params.operatorProof as SignedOperatorProof)?.nonce);
    calls.push(call);
    if (!options.timeout) socket.end(frame({ ...envelope, result: { ok: true, callId: params.callId, status: "checking" } }));
  });
  cleanups.push(daemon.close);
  writeFileSync(join(home, "daemon-ipc-endpoint.json"), JSON.stringify({
    path: daemon.sockPath, daemonBootId, token: "stand-in", version: 1,
  }));
  return () => registrations;
}

describe("createBridgeLiveClient", () => {
  it("reports a refused hello without a boot ID or private details and reconnects", async () => {
    const events: BridgeLiveEvent[] = [];
    let attempts = 0;
    const server = await startMockBridge((socket, msg) => {
      if (msg.type === "hello" && ++attempts === 1) {
        socket.end(frame({ type: "hello", version: 1, error: { kind: "private", message: "sensitive" } }));
      } else if (msg.type === "hello") {
        socket.write(frame({ type: "hello", version: 1, daemonBootId: "boot", liveStatus: "connected", capabilities: ["live_wal"] }));
      } else if (msg.method === "live.subscribe") {
        socket.write(frame({ id: msg.id, result: { subscribed: true, cutoffSeq: 0, replay: [] } }));
      }
    });
    cleanups.push(server.close);
    await startDaemon(server.dir, "boot");
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("no reconnect")), 3000);
      const client = createBridgeLiveClient({
        nexusHome: server.dir, retryScheduleMs: [20],
        readBridgeEndpoint: async () => ({ version: 1, transport: "unix", path: server.sockPath }),
        onEvent(event) {
          events.push(event);
          if (event.type === "status" && event.status.available) {
            clearTimeout(timer);
            resolve();
          }
        },
      });
      cleanups.push(async () => client.stop());
      client.start();
    });
    expect(events[0]).toEqual({ type: "status", status: { available: false, reason: "bridge_hello_refused" } });
    expect(JSON.stringify(events)).not.toContain("sensitive");
    expect(attempts).toBe(2);
  });

  it("completes hello + live.subscribe, reassembles piece frames, and tracks WAL offsets", async () => {
    const receivedRequests: Record<string, unknown>[] = [];
    const server = await startMockBridge((socket, msg) => {
      receivedRequests.push(msg);
      if (msg.type === "hello") {
        socket.write(
          frame({
            type: "hello",
            version: 1,
            capabilities: ["storage_v1", "piece_256k", "live_events", "live_wal", "core_commands", "operator_proof", "session_facts"],
            identity: "operator",
            daemonBootId: "boot-live",
            maxPieceBytes: 262144,
            liveStatus: "connected",
          }),
        );
        return;
      }
      if (msg.method === "live.subscribe") {
        // Send response split into 2 base64 pieces to verify reassembly.
        const full = Buffer.from(
          JSON.stringify({
            subscribed: true,
            cutoffSeq: 5,
            snapshot: { agents: [{ agentId: "a_1", state: "working" }] },
            replay: [
              {
                walKey: "s_1:t_1",
                frames: [
                  {
                    event: "live.piece",
                    bootId: "boot-live",
                    liveSeq: 4,
                    bridgeSeq: 4,
                    agentId: "a_1",
                    sessionId: "s_1",
                    step: 1_000_000_001,
                    walKey: "s_1:t_1",
                    walOffset: 120,
                    data: { pieceKind: "text", turnId: "t_1", payload: { text: "hello " } },
                  },
                ],
                nextOffset: 120,
              },
            ],
          }),
          "utf8",
        );
        const mid = Math.floor(full.length / 2);
        socket.write(
          frame({
            id: msg.id,
            piece: { index: 0, total: 2, more: true, encoding: "base64", data: full.subarray(0, mid).toString("base64") },
          }),
        );
        socket.write(
          frame({
            id: msg.id,
            piece: { index: 1, total: 2, more: false, encoding: "base64", data: full.subarray(mid).toString("base64") },
          }),
        );
        // Push a live frame right after
        socket.write(
          frame({
            event: "live.piece",
            data: {
              event: "live.piece",
              bootId: "boot-live",
              liveSeq: 6,
              bridgeSeq: 6,
              agentId: "a_1",
              sessionId: "s_1",
              step: 1_000_000_002,
              walKey: "s_1:t_1",
              walOffset: 240,
              data: { pieceKind: "text", turnId: "t_1", payload: { text: "world" } },
            },
          }),
        );
      }
    });
    cleanups.push(server.close);
    await startDaemon(server.dir, "boot-live");

    const events: BridgeLiveEvent[] = [];
    const client = createBridgeLiveClient({
      nexusHome: server.dir,
      readBridgeEndpoint: async () => ({ version: 1, transport: "unix", path: server.sockPath }),
      retryScheduleMs: [50],
      onEvent: (event) => events.push(event),
    });
    cleanups.push(async () => client.stop());

    client.start();
    await new Promise<void>((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error("timed out waiting for live event")), 3000);
      const poll = setInterval(() => {
        if (events.some((e) => e.type === "event")) {
          clearInterval(poll);
          clearTimeout(deadline);
          resolve();
        }
      }, 20);
    });

    expect(receivedRequests[0]).toMatchObject({
      type: "hello",
      version: 1,
      auth: { kind: "operator", operatorProof: { action: "bridge.connect" } },
    });
    const hello = receivedRequests[0]!.auth as { operatorProof: SignedOperatorProof };
    expect(hello).not.toHaveProperty("token");
    expect(verifyProofSignature(hello.operatorProof)).toBe(true);
    const { method, params, operatorProof } = receivedRequests[1]!;
    expect((operatorProof as SignedOperatorProof).targetDigest).toBe(canonicalTargetDigest({ method, params }));
    expect(verifyProofSignature(operatorProof as SignedOperatorProof)).toBe(true);
    const sub = events.find((e) => e.type === "subscribed");
    expect(sub).toMatchObject({
      type: "subscribed",
      daemonBootId: "boot-live",
      cutoffSeq: 5,
    });
    const live = events.find((e) => e.type === "event");
    expect(live).toMatchObject({
      type: "event",
      event: "live.piece",
      data: { step: 1_000_000_002, walOffset: 240 },
    });
    expect(client.currentOffsets()).toEqual({ "s_1:t_1": 240 });
  });

  it("reports unavailable cleanly when Nexus does not support live.subscribe", async () => {
    const server = await startMockBridge((socket, msg) => {
      if (msg.type === "hello") {
        socket.write(
          frame({
            type: "hello",
            version: 1,
            capabilities: ["storage_v1", "live_wal"],
            identity: "operator",
            daemonBootId: "boot-old",
            liveStatus: "unsupported",
            liveReason: "Nexus does not expose live.subscribe",
          }),
        );
      }
    });
    cleanups.push(server.close);
    await startDaemon(server.dir, "boot-old");

    const events: BridgeLiveEvent[] = [];
    const client = createBridgeLiveClient({
      nexusHome: server.dir,
      readBridgeEndpoint: async () => ({ version: 1, transport: "unix", path: server.sockPath }),
      retryScheduleMs: [5000],
      onEvent: (event) => events.push(event),
    });
    cleanups.push(async () => client.stop());

    client.start();
    await new Promise<void>((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error("timed out waiting for status")), 3000);
      const poll = setInterval(() => {
        if (events.some((e) => e.type === "status")) {
          clearInterval(poll);
          clearTimeout(deadline);
          resolve();
        }
      }, 20);
    });

    expect(events[0]).toEqual({
      type: "status",
      status: {
        available: false,
        reason: "Nexus does not expose live.subscribe",
        daemonBootId: "boot-old",
        liveStatus: "unsupported",
      },
    });
  });

  it("re-subscribes from empty offsets when live.gap arrives mid-answer", async () => {
    let subscribeCalls = 0;
    const server = await startMockBridge((socket, msg) => {
      if (msg.type === "hello") {
        socket.write(
          frame({
            type: "hello",
            version: 1,
            capabilities: ["tables", "read", "batch", "changes", "live_wal"],
            daemonBootId: "boot-gap",
            liveStatus: "connected",
          }),
        );
        return;
      }
      if (msg.method === "live.subscribe") {
        subscribeCalls += 1;
        if (subscribeCalls === 1) {
          socket.write(
            frame({
              id: msg.id,
              result: {
                subscribed: true,
                cutoffSeq: 1,
                snapshot: null,
                replay: [
                  {
                    walKey: "s_1:t_1",
                    frames: [
                      {
                        event: "live.piece",
                        bootId: "boot-gap",
                        liveSeq: 1,
                        bridgeSeq: 1,
                        agentId: "a_1",
                        sessionId: "s_1",
                        step: 100,
                        walKey: "s_1:t_1",
                        walOffset: 50,
                        data: { pieceKind: "text", turnId: "t_1", payload: { text: "Part 1 " } },
                      },
                    ],
                    nextOffset: 50,
                  },
                ],
              },
            }),
          );
          // Emit live.gap right in the middle of the answer
          socket.write(
            frame({
              event: "live.gap",
              data: { reason: "wal_rotated" },
            }),
          );
        } else {
          // Second subscribe after gap: full clean replay with both parts
          expect(msg.params).toEqual({});
          socket.write(
            frame({
              id: msg.id,
              result: {
                subscribed: true,
                cutoffSeq: 3,
                snapshot: null,
                replay: [
                  {
                    walKey: "s_1:t_1",
                    frames: [
                      {
                        event: "live.piece",
                        bootId: "boot-gap",
                        liveSeq: 1,
                        bridgeSeq: 1,
                        agentId: "a_1",
                        sessionId: "s_1",
                        step: 100,
                        walKey: "s_1:t_1",
                        walOffset: 50,
                        data: { pieceKind: "text", turnId: "t_1", payload: { text: "Part 1 " } },
                      },
                      {
                        event: "live.piece",
                        bootId: "boot-gap",
                        liveSeq: 2,
                        bridgeSeq: 2,
                        agentId: "a_1",
                        sessionId: "s_1",
                        step: 100,
                        walKey: "s_1:t_1",
                        walOffset: 100,
                        data: { pieceKind: "text", turnId: "t_1", payload: { text: "Part 2" } },
                      },
                    ],
                    nextOffset: 100,
                  },
                ],
              },
            }),
          );
        }
      }
    });
    cleanups.push(server.close);
    await startDaemon(server.dir, "boot-gap");

    const events: BridgeLiveEvent[] = [];
    const client = createBridgeLiveClient({
      nexusHome: server.dir,
      readBridgeEndpoint: async () => ({ version: 1, transport: "unix", path: server.sockPath }),
      retryScheduleMs: [50],
      onEvent: (event) => events.push(event),
    });
    cleanups.push(async () => client.stop());

    client.start();
    await new Promise<void>((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error("timed out waiting for post-gap subscribe")), 3000);
      const poll = setInterval(() => {
        const subs = events.filter((e) => e.type === "subscribed");
        if (subs.length >= 2) {
          clearInterval(poll);
          clearTimeout(deadline);
          resolve();
        }
      }, 20);
    });

    expect(subscribeCalls).toBe(2);
    expect(events.some((e) => e.type === "gap" && e.reason === "wal_rotated")).toBe(true);
    const secondSub = events.filter((e) => e.type === "subscribed")[1];
    expect(secondSub?.type === "subscribed" && secondSub.replay[0]?.frames).toHaveLength(2);
  });

  it("refuses a bridge that omits live_wal and passes advertised capabilities through", async () => {
    const server = await startMockBridge((socket, msg) => {
      if (msg.type === "hello") {
        socket.write(
          frame({
            type: "hello",
            version: 1,
            capabilities: ["storage_v1", "piece_256k", "live_events", "live_wal_v1"],
            identity: "operator",
            daemonBootId: "boot-no-wal",
            liveStatus: "connected",
          }),
        );
      }
    });
    cleanups.push(server.close);
    await startDaemon(server.dir, "boot-no-wal");

    const events: BridgeLiveEvent[] = [];
    const client = createBridgeLiveClient({
      nexusHome: server.dir,
      readBridgeEndpoint: async () => ({ version: 1, transport: "unix", path: server.sockPath }),
      retryScheduleMs: [5000],
      onEvent: (event) => events.push(event),
    });
    cleanups.push(async () => client.stop());

    client.start();
    await new Promise<void>((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error("timed out waiting for status")), 3000);
      const poll = setInterval(() => {
        if (events.some((e) => e.type === "status")) {
          clearInterval(poll);
          clearTimeout(deadline);
          resolve();
        }
      }, 20);
    });

    expect(events[0]).toEqual({
      type: "status",
      status: {
        available: false,
        reason: "missing_live_wal",
        daemonBootId: "boot-no-wal",
        liveStatus: "connected",
      },
    });
  });

  it("multiplexes session.facts requests over the live socket including full-envelope chunked pieces and errors", async () => {
    const server = await startMockBridge((socket, msg) => {
      if (msg.type === "hello") {
        socket.write(
          frame({
            type: "hello",
            version: 1,
            capabilities: ["agents", "history", "live_wal", "send", "piece_256k"],
            identity: "operator",
            daemonBootId: "boot-rpc",
            liveStatus: "connected",
          }),
        );
        return;
      }
      if (msg.method === "live.subscribe") {
        socket.write(
          frame({
            id: msg.id,
            result: { subscribed: true, cutoffSeq: 7, snapshot: null, replay: [] },
          }),
        );
        return;
      }
      if (msg.method === "session.facts") {
        const params = msg.params as Record<string, unknown>;
        if (params.method === "agents.roster") {
          const fullResponse = Buffer.from(
            JSON.stringify({
              id: msg.id,
              result: {
                livePosition: { bootId: "boot-rpc", liveSeq: 7 },
                agents: [
                  {
                    agentId: "a_worker",
                    sessionId: "s_worker",
                    name: "worker",
                    harness: "claude",
                    mode: "headless",
                    computer: "local",
                    project: "default",
                    avatar: null,
                    presence: "online",
                    currentWork: null,
                    turnActive: false,
                    backgroundTasks: 0,
                    subagents: [],
                    openQuestions: [],
                    lastActiveAt: 1700000000000,
                  },
                ],
              },
            }),
            "utf8",
          );
          const half = Math.ceil(fullResponse.length / 2);
          socket.write(
            frame({
              id: msg.id,
              piece: {
                index: 0,
                total: 2,
                more: true,
                encoding: "base64",
                data: fullResponse.subarray(0, half).toString("base64"),
              },
            }),
          );
          socket.write(
            frame({
              id: msg.id,
              piece: {
                index: 1,
                total: 2,
                more: false,
                encoding: "base64",
                data: fullResponse.subarray(half).toString("base64"),
              },
            }),
          );
          return;
        }
        socket.write(
          frame({
            id: msg.id,
            error: { kind: "not_found", message: "Unknown query method" },
          }),
        );
      }
    });
    cleanups.push(server.close);
    await startDaemon(server.dir, "boot-rpc");

    const client = createBridgeLiveClient({
      nexusHome: server.dir,
      readBridgeEndpoint: async () => ({ version: 1, transport: "unix", path: server.sockPath }),
      retryScheduleMs: [50],
      onEvent: () => {},
    });
    cleanups.push(async () => client.stop());

    client.start();
    // Request issued immediately (while connecting/subscribing) queues until live.subscribe completes.
    const roster = await client.request("session.facts", { method: "agents.roster", params: {} });
    expect(roster).toEqual({
      livePosition: { bootId: "boot-rpc", liveSeq: 7 },
      agents: [
        expect.objectContaining({
          agentId: "a_worker",
          sessionId: "s_worker",
          name: "worker",
          mode: "headless",
          presence: "online",
        }),
      ],
    });

    await expect(
      client.request("session.facts", { method: "missing.query", params: {} }),
    ).rejects.toMatchObject({
      message: "Unknown query method",
      kind: "not_found",
    });
  });

  it("refuses to queue commands while disconnected and reports command timeout as unknown without retrying", async () => {
    const commandCalls: Record<string, unknown>[] = [];
    const server = await startMockBridge((socket, msg) => {
      if (msg.type === "hello") {
        socket.write(
          frame({
            type: "hello",
            version: 1,
            capabilities: ["agents", "history", "live_wal", "send"],
            identity: "operator",
            daemonBootId: "boot-cmd",
            liveStatus: "connected",
          }),
        );
        return;
      }
      if (msg.method === "live.subscribe") {
        socket.write(
          frame({
            id: msg.id,
            result: { subscribed: true, cutoffSeq: 1, snapshot: null, replay: [] },
          }),
        );
        return;
      }
      if (msg.method === "live.command") {
        throw new Error("command forwarded by bridge");
        // Intentionally never reply to test timeout semantics.
      }
    });
    cleanups.push(server.close);
    await startDaemon(server.dir, "boot-cmd", commandCalls, { timeout: true });

    const events: BridgeLiveEvent[] = [];
    const client = createBridgeLiveClient({
      nexusHome: server.dir,
      readBridgeEndpoint: async () => ({ version: 1, transport: "unix", path: server.sockPath }),
      retryScheduleMs: [50],
      onEvent: (event) => events.push(event),
    });
    cleanups.push(async () => client.stop());

    // Before live connection is established, a command must NOT be queued — it rejects immediately as not_sent.
    await expect(
      client.request("live.command", { callId: "c_offline", method: "chat.send", params: {} }),
    ).rejects.toMatchObject({ kind: "not_sent" });
    expect(commandCalls).toHaveLength(0);

    // Connect and wait for subscribed.
    client.start();
    await new Promise<void>((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error("timed out waiting for subscribe")), 3000);
      const poll = setInterval(() => {
        if (events.some((e) => e.type === "subscribed")) {
          clearInterval(poll);
          clearTimeout(deadline);
          resolve();
        }
      }, 15);
    });

    // Once sent, a timeout reports kind: "unknown" (never "failed") and never retries by itself.
    await expect(
      client.request("live.command", { callId: "c_timeout", method: "chat.send", params: {} }, { timeoutMs: 80 }),
    ).rejects.toMatchObject({ kind: "unknown" });
    await new Promise((r) => setTimeout(r, 120));
    expect(commandCalls).toHaveLength(1);
  });

  it("signs live.command and live.command.status with an ephemeral per-boot Ed25519 operatorProof after recovering from a refused registration", async () => {
    const receivedFrames: Array<Record<string, unknown>> = [];
    const server = await startMockBridge((socket, msg) => {
      if (msg.type === "hello") {
        socket.write(
          frame({
            type: "hello",
            version: 1,
            capabilities: ["live_wal", "agents", "history", "send"],
            liveStatus: "connected",
            daemonBootId: "boot-proof",
          }),
        );
        return;
      }
      if (msg.method === "live.subscribe") {
        socket.write(
          frame({
            id: msg.id,
            result: { subscribed: true, cutoffSeq: 1, snapshot: null, replay: [] },
          }),
        );
        return;
      }
      if (msg.method === "terminal.attach") {
        receivedFrames.push(msg);
        socket.write(
          frame({
            id: msg.id,
            result: { ok: true, callId: (msg.params as Record<string, unknown>).callId, status: "checking" },
          }),
        );
      }
    });
    cleanups.push(server.close);
    const registerCalls = await startDaemon(server.dir, "boot-proof", receivedFrames, { refuseFirst: true });


    const events: BridgeLiveEvent[] = [];
    const client = createBridgeLiveClient({
      nexusHome: server.dir,
      readBridgeEndpoint: async () => ({ version: 1, transport: "unix", path: server.sockPath }),
      retryScheduleMs: [50],
      onEvent: (event) => events.push(event),
    });
    cleanups.push(async () => client.stop());

    client.start();
    await new Promise<void>((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error("timed out waiting for subscribe")), 3000);
      const poll = setInterval(() => {
        if (events.some((e) => e.type === "subscribed")) {
          clearInterval(poll);
          clearTimeout(deadline);
          resolve();
        }
      }, 15);
    });

    expect(events[0]).toEqual({ type: "status", status: { available: false, reason: "desktop_enrollment_failed" } });
    // A refused registration was retried before hello, without sending a command.
    expect(receivedFrames).toHaveLength(0);
    const sendRes = await client.request("live.command", {
      callId: "cm_signed_1",
      method: "chat.send",
      params: { agentId: "a_1", text: "hello over bridge", clientMessageId: "cm_signed_1" },
    });
    expect(sendRes).toMatchObject({ ok: true, callId: "cm_signed_1", status: "checking" });

    const statusRes = await client.request("live.command.status", { callId: "cm_signed_1" });
    expect(statusRes).toMatchObject({ ok: true, callId: "cm_signed_1" });

    // Attestation was cached after succeeding once.
    expect(registerCalls()).toBe(2);
    expect(receivedFrames).toHaveLength(2);

    const cmdParams = receivedFrames[0]!.params as Record<string, unknown>;
    const cmdProof = cmdParams.operatorProof as SignedOperatorProof;
    expect(cmdProof.action).toBe("live.command");
    expect(cmdProof.daemonBootId).toBe("boot-proof");
    expect(cmdProof.targetDigest).toBe(
      canonicalTargetDigest({
        callId: "cm_signed_1",
        method: "chat.send",
        params: { agentId: "a_1", text: "hello over bridge", clientMessageId: "cm_signed_1" },
      }),
    );
    expect(verifyProofSignature(cmdProof)).toBe(true);

    const statusParams = receivedFrames[1]!.params as Record<string, unknown>;
    const statusProof = statusParams.operatorProof as SignedOperatorProof;
    expect(statusProof.action).toBe("live.command.status");
    expect(statusProof.targetDigest).toBe(canonicalTargetDigest({ callId: "cm_signed_1" }));
    expect(statusProof.nonce).not.toBe(cmdProof.nonce);
    expect(verifyProofSignature(statusProof)).toBe(true);

    // session.compact signs action="live.command" over `{ callId, method: "chat.compact", params }`
    // matching nexus-lens's translation of `session.compact` into `live.command` `chat.compact`.
    await client.request("session.compact", {
      callId: "cmp_signed_1",
      sessionId: "s_1",
      agentId: "a_1",
    });
    expect(receivedFrames).toHaveLength(3);
    const compactParams = receivedFrames[2]!.params as Record<string, unknown>;
    const compactProof = compactParams.operatorProof as SignedOperatorProof;
    expect(compactProof.action).toBe("live.command");
    expect(compactProof.targetDigest).toBe(
      canonicalTargetDigest({
        callId: "cmp_signed_1",
        method: "chat.compact",
        params: { sessionId: "s_1", agentId: "a_1" },
      }),
    );
    expect(verifyProofSignature(compactProof)).toBe(true);

    await client.request("terminal.attach", {
      callId: "term_signed_1",
      sessionId: "s_1",
      agentId: "a_1",
      cols: 120,
      rows: 40,
    });
    expect(receivedFrames).toHaveLength(4);
    const termParams = receivedFrames[3]!.params as Record<string, unknown>;
    expect(termParams.cols).toBe(120);
    expect(termParams.rows).toBe(40);
    const termProof = receivedFrames[3]!.operatorProof as SignedOperatorProof;
    expect(termProof.action).toBe("bridge.connect");
    expect(termProof.targetDigest).toBe(canonicalTargetDigest({ method: "terminal.attach", params: termParams }));
    expect(verifyProofSignature(termProof)).toBe(true);
    await client.request("core.query", { method: "agents.roster", params: {} });
    expect(receivedFrames[4]).toEqual({ mode: "query", method: "agents.roster", params: {} });
  });

  it("resets opaque 24-hex WAL keys by tracked sessionId (and unknown keys safely) and forwards subscribe walErrors", async () => {
    const keyS1 = "a1b2c3d4e5f60718293a4b5c";
    const keyS2 = "9f8e7d6c5b4a39281706f5e4";
    const keyUnknown = "00112233445566778899aabb";
    const server = await startMockBridge((socket, msg) => {
      if (msg.type === "hello") {
        socket.write(
          frame({
            type: "hello",
            version: 1,
            capabilities: ["history", "live_wal", "live_wal_read"],
            identity: "operator",
            daemonBootId: "boot-hex-wal",
            liveStatus: "connected",
          }),
        );
      } else if (msg.method === "live.subscribe") {
        socket.write(
          frame({
            id: msg.id,
            result: {
              subscribed: true,
              cutoffSeq: 3,
              snapshot: null,
              replay: [
                {
                  walKey: keyS1,
                  nextOffset: 256,
                  frames: [
                    {
                      event: "live.piece",
                      sessionId: "s_1",
                      walKey: keyS1,
                      walOffset: 256,
                      data: { pieceKind: "text", turnId: "t_1", pieceSeq: 1, payload: { text: "one" } },
                    },
                  ],
                },
                {
                  walKey: keyS2,
                  nextOffset: 512,
                  frames: [
                    {
                      event: "live.piece",
                      sessionId: "s_2",
                      walKey: keyS2,
                      walOffset: 512,
                      data: { pieceKind: "text", turnId: "t_2", pieceSeq: 1, payload: { text: "two" } },
                    },
                  ],
                },
                {
                  walKey: keyUnknown,
                  nextOffset: 128,
                  truncated: true,
                  frames: [],
                },
              ],
              walErrors: [
                {
                  walKey: "deadbeef0123456789abcdef",
                  sessionId: null,
                  path: "/tmp/unreadable.wal",
                  reason: "read_error",
                  message: "Permission denied",
                  corruptedLines: 0,
                },
              ],
            },
          }),
        );
      }
    });
    cleanups.push(server.close);
    await startDaemon(server.dir, "boot-hex-wal");

    const events: BridgeLiveEvent[] = [];
    const client = createBridgeLiveClient({
      nexusHome: server.dir,
      readBridgeEndpoint: async () => ({ version: 1, transport: "unix", path: server.sockPath }),
      retryScheduleMs: [5000],
      onEvent: (event) => events.push(event),
    });
    cleanups.push(async () => client.stop());

    client.start();
    await new Promise<void>((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error("timed out waiting for subscribed")), 3000);
      const poll = setInterval(() => {
        if (events.some((e) => e.type === "subscribed")) {
          clearInterval(poll);
          clearTimeout(deadline);
          resolve();
        }
      }, 20);
    });

    const sub = events.find((e) => e.type === "subscribed");
    expect(sub?.type === "subscribed" ? sub.walErrors : undefined).toEqual([
      {
        walKey: "deadbeef0123456789abcdef",
        sessionId: null,
        path: "/tmp/unreadable.wal",
        reason: "read_error",
        message: "Permission denied",
        corruptedLines: 0,
      },
    ]);
    expect(
      sub?.type === "subscribed"
        ? sub.replay.find((r) => r.walKey === keyUnknown)?.truncated
        : undefined,
    ).toBe(true);
    expect(client.currentOffsets()).toEqual({
      [keyS1]: 256,
      [keyS2]: 512,
      [keyUnknown]: 128,
    });

    // Resetting session s_1 removes s_1's opaque 24-hex key and any unknown-session key,
    // while preserving s_2's tracked 24-hex key!
    client.resetOffsets("s_1");
    expect(client.currentOffsets()).toEqual({
      [keyS2]: 512,
    });

    // Full reset clears everything.
    client.resetOffsets();
    expect(client.currentOffsets()).toEqual({});
  });
});
