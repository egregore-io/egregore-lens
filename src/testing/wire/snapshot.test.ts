import { describe, expect, it, vi } from "vitest";
import type { BackendInvokeArgs } from "@lens/plugin";
import { readFileSync } from "node:fs";
import fixture from "@/testing/fixtures/wire/nexus-snapshot.json";
import {
  createWireSnapshotBackend,
  resolveWireSnapshotInvoke,
  type WireSnapshot,
} from "./snapshot";
import {
  validateWireSnapshot,
  WIRE_SNAPSHOT_SCHEMA,
} from "./wireSnapshotSchema";

function mockBackend(result?: unknown) {
  const invoke = vi.fn(async (_verb: string, _args: BackendInvokeArgs) => result);
  return {
    backend: {
      invoke: async <T = unknown>(
        verb: string,
        args: BackendInvokeArgs = {},
      ): Promise<T> => (await invoke(verb, args)) as T,
    },
    invoke,
  };
}

function snapshot(): WireSnapshot {
  return {
    capturedAt: 1,
    gatewayUrl: "http://gateway.test",
    identity: "Operator",
    threads: [{ name: "egregore-features", members: ["Operator"], lastAt: 10 }],
    members: [
      {
        name: "Operator",
        sessionId: "s_human",
        kind: "human",
        agent: "human",
        presence: "online",
      },
      {
        name: "percy",
        sessionId: "s_percy",
        kind: "agent",
        agent: "codex",
        presence: "online",
      },
    ],
    histories: {
      "egregore-features": [
        {
          messageId: "m_1",
          from: "percy",
          when: 10,
          summary: null,
          body: "wire work",
        },
      ],
    },
    sessions: {
      percy: {
        runtimes: [
          {
            harness: "codex",
            transport: "codex-appserver",
            presence: "online",
            cwd: "/repo",
          },
        ],
        dm: [],
      },
    },
  };
}

describe("wire snapshot backend", () => {
  it("validates the tracked fixture against the shared schema", () => {
    expect(() =>
      validateWireSnapshot(
        fixture,
        "/home/developer/Projects/egregore-lens/src/testing/fixtures/wire/nexus-snapshot.json",
      ),
    ).not.toThrow();
    expect(WIRE_SNAPSHOT_SCHEMA.requiredRootKeys).toContain("gatewayUrl");
    expect(WIRE_SNAPSHOT_SCHEMA.requiredRootKeys).toContain("identity");
  });

  it("rejects snapshots that omit hard-required identity fields", () => {
    const { identity: _identity, ...missingIdentity } = snapshot();
    expect(() =>
      validateWireSnapshot(missingIdentity, "missing identity fixture"),
    ).toThrow("missing identity fixture.identity is required");

    expect(() =>
      validateWireSnapshot(
        { ...snapshot(), identity: " " },
        "blank identity fixture",
      ),
    ).toThrow("blank identity fixture.identity must be a non-empty string");
  });

  it("rejects snapshots with incomplete history entries", () => {
    const broken = snapshot();
    broken.histories["egregore-features"] = [
      {
        messageId: "m_1",
        from: "percy",
        when: 10,
      } as never,
    ];

    expect(() => validateWireSnapshot(broken, "broken history fixture")).toThrow(
      "broken history fixture.histories.egregore-features[0].body is required",
    );
  });

  it("keeps the producer wired to the same snapshot schema descriptor", () => {
    const producer = readFileSync(
      new URL("../../../scripts/nexus-wire-snapshot.mjs", import.meta.url),
      "utf8",
    );

    expect(producer).toContain("wireSnapshot.schema.json");
    expect(producer).toContain(
      "validateSnapshotAgainstSchema(snapshot, WIRE_SNAPSHOT_SCHEMA)",
    );
  });

  it("resolves nexus read verbs from the in-memory snapshot", async () => {
    const backing = snapshot();
    const { backend, invoke } = mockBackend();
    const fail = vi.fn();
    const wire = createWireSnapshotBackend({
      namespace: "nexus",
      backend,
      fail,
      getSnapshot: () => backing,
      wireMode: () => true,
    });

    await expect(wire.invoke("status")).resolves.toMatchObject({
      connected: true,
      gatewayUrl: "http://gateway.test",
      identity: "Operator",
    });
    await expect(wire.invoke("threads")).resolves.toEqual({
      threads: backing.threads,
    });
    await expect(wire.invoke("members")).resolves.toMatchObject({
      members: [
        { agentId: "a_s_human", agent: "human" },
        { agentId: "a_s_percy", agent: "codex" },
      ],
    });
    await expect(
      wire.invoke("thread_history", { name: "egregore-features" }),
    ).resolves.toEqual({ entries: backing.histories["egregore-features"] });
    await expect(wire.invoke("runtimes")).resolves.toMatchObject({
      runtimes: [{ name: "percy", harness: "codex", transport: "codex-appserver" }],
    });
    expect(invoke).not.toHaveBeenCalled();
    expect(fail).not.toHaveBeenCalled();
  });

  it("mutates only the snapshot for write-like nexus verbs", async () => {
    const backing = snapshot();

    resolveWireSnapshotInvoke("nexus", backing, "create_thread", {
      name: "new-thread",
      members: ["percy"],
    });
    resolveWireSnapshotInvoke("nexus", backing, "post", {
      thread: "new-thread",
      message: "hello",
    });
    resolveWireSnapshotInvoke("nexus", backing, "prompt", {
      name: "percy",
      message: "continue",
    });

    expect(backing.threads.some((thread) => thread.name === "new-thread")).toBe(true);
    expect(backing.histories["new-thread"]?.at(-1)).toMatchObject({
      from: "Operator",
      body: "hello",
    });
    expect(
      resolveWireSnapshotInvoke("nexus", backing, "observe_tail", {
        name: "percy",
      }),
    ).toMatchObject({
      live: false,
      events: [{ role: "operator", from: "Operator", text: "continue" }],
    });
  });

  it("reports unknown wire verbs through the canonical failure reporter", async () => {
    const { backend, invoke } = mockBackend();
    const fail = vi.fn();
    const wire = createWireSnapshotBackend({
      namespace: "nexus",
      backend,
      fail,
      getSnapshot: snapshot,
      wireMode: () => true,
    });

    await expect(wire.invoke("missing_verb")).rejects.toThrow(
      "unsupported plugin backend verb nexus.missing_verb",
    );
    expect(fail).toHaveBeenCalledWith("backend.missing_verb", expect.any(Error));
    expect(invoke).not.toHaveBeenCalled();
  });

  it("falls through only when wire mode is disabled", async () => {
    const { backend, invoke } = mockBackend({ bridge: true });
    const fail = vi.fn();
    const wire = createWireSnapshotBackend({
      namespace: "nexus",
      backend,
      fail,
      getSnapshot: snapshot,
      wireMode: () => false,
    });

    await expect(wire.invoke("status")).resolves.toEqual({ bridge: true });
    expect(invoke).toHaveBeenCalledWith("status", {});
    expect(fail).not.toHaveBeenCalled();
  });
});
