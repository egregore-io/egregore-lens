// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { HookRequestStore } from "./hookRequests";
import type { PluginContext } from "./plugin-api";
import { useLaneAttention } from "./laneAttention";
import { agentTerminalEndpoint } from "./terminalEndpoint";
import type { NexusSnapshot } from "./store";

const lane = { gatewayUrl: "http://test", agentId: "a_one", sessionId: "s_one" };
const other = { ...lane, agentId: "a_two", sessionId: "s_two" };
const binding = { agentId: lane.agentId, sessionId: lane.sessionId, runtimeId: "rt_one" };
const option = { optionId: "once", name: "Allow once", kind: "allow_once" };
const item = (requestId: string) => ({
  ...binding,
  requestId,
  harness: "agy",
  method: "session/request_permission",
  createdAtMs: Date.now(),
  deadlineAtMs: Date.now() + 25_000,
  deadlineMs: 25_000,
  params: {
    sessionId: lane.sessionId,
    toolCall: { toolCallId: "tool", title: "Run Bash", rawInput: { command: "echo private" } },
    options: [option],
  },
});
const snap = (items: unknown[], inc = "inc") => ({
  t: "acp.requests.snapshot",
  ...binding,
  streamIncarnation: inc,
  seq: 0,
  items,
});
const opening = (id: string, seq: number) => ({
  t: "acp.request",
  ...item(id),
  streamIncarnation: "inc",
  seq,
});
const settlement = (id: string, seq: number) => ({
  t: "acp.request.settled",
  ...binding,
  streamIncarnation: "inc",
  seq,
  requestId: id,
  state: "settled",
  resolvedBy: "tui",
  settledAtMs: Date.now(),
});
const selected = { outcome: { outcome: "selected", optionId: "once" } } as const;
function source(epoch = 1, gatewayUrl = lane.gatewayUrl): NexusSnapshot {
  return {
    sourceEpoch: epoch,
    rosterEpoch: epoch,
    status: { configured: true, connected: true, gatewayUrl, writeAuthenticated: true },
    members: [
      {
        agentId: lane.agentId,
        sessionId: lane.sessionId,
        agent: "agy",
        name: "one",
        role: null,
        currentWork: null,
        presence: "busy",
      },
    ],
    threads: [],
    runtimes: [],
    avatars: new Map(),
    conversationRevisions: {},
    errors: {},
    loading: false,
  };
}
function fixture() {
  const invoke = vi.fn().mockResolvedValue({ ok: true });
  let event: (e: unknown) => void = () => {
    throw Error("listener missing");
  };
  let ready!: () => void;
  const off = Object.assign(vi.fn(), {
    ready: new Promise<void>((yes) => {
      ready = yes;
    }),
  });
  const ctx = {
    events: {
      on: vi.fn((_stream, h) => {
        event = h;
        return off;
      }),
    },
    backend: { invoke },
    fail: vi.fn(),
  } as unknown as PluginContext;
  const store = new HookRequestStore(ctx);
  const watches = () =>
    invoke.mock.calls.filter(([verb]) => verb === "hook_requests_watch").map(([, args]) => args);
  return {
    store,
    invoke,
    ctx,
    off,
    watches,
    async start() {
      store.reconcile(source());
      ready();
      await vi.waitFor(() => expect(watches()).toHaveLength(1));
    },
    emit(watch: ReturnType<typeof watches>[number], frame: unknown) {
      event({ ...watch, kind: "frame", frame });
    },
    signal(watch: ReturnType<typeof watches>[number], kind: string) {
      event({ ...watch, kind });
    },
  };
}
describe("hook request ownership", () => {
  it("watches current agy lanes before selection, after event registration, and shares attention across mounts", async () => {
    const f = fixture();
    const empty = f.store.forLane(other);
    await f.start();
    const [watch] = f.watches();
    const unmount = f.store.watchLane(lane);
    const attention = renderHook(() => useLaneAttention(agentTerminalEndpoint("one", lane).endpointId));
    try {
      act(() => f.emit(watch, snap([item("r1"), item("r2")])));
      expect(attention.result.current).toBe("waiting");
      expect(f.store.forLane(other)).toBe(empty);
      unmount();
      expect(f.watches()).toHaveLength(1);
      act(() => f.emit(watch, settlement("r1", 1)));
      expect(attention.result.current).toBe("waiting");
      expect(JSON.stringify(f.store.forLane(lane)[0])).not.toContain("echo private");
      act(() => f.emit(watch, settlement("r2", 2)));
      expect(attention.result.current).toBeNull();
    } finally {
      attention.unmount();
      f.store.dispose();
    }
  });
  it("rejects unoffered options, fences duplicate replies, and keeps the terminal winner after a delayed HTTP response", async () => {
    const f = fixture();
    await f.start();
    const [w] = f.watches();
    f.emit(w, snap([item("r")]));
    const row = f.store.forLane(lane)[0];
    await expect(
      f.store.reply(row, { outcome: { outcome: "selected", optionId: "invented" } }),
    ).rejects.toThrow();
    let resolve!: (v: unknown) => void;
    f.invoke.mockImplementation((verb) =>
      verb === "hook_request_reply"
        ? new Promise((r) => {
            resolve = r;
          })
        : Promise.resolve({ ok: true }),
    );
    const pending = f.store.reply(row, selected);
    await expect(f.store.reply(row, selected)).rejects.toThrow();
    expect(f.invoke.mock.calls.filter(([v]) => v === "hook_request_reply")).toEqual([
      [
        "hook_request_reply",
        {
          ...w,
          runtimeId: binding.runtimeId,
          requestId: "r",
          method: "session/request_permission",
          ...selected,
        },
      ],
    ]);
    f.emit(w, settlement("r", 1));
    resolve({ requestId: "r", state: "settled", resolvedBy: "lens", settledAtMs: Date.now() });
    await pending;
    expect(f.store.forLane(lane)[0]).toMatchObject({ state: "settled", resolvedBy: "tui" });
    f.store.dispose();
  });
  it("defers expiry to the Gateway when the Lens wall clock runs ahead", async () => {
    const f = fixture();
    try {
      await f.start();
      const [watch] = f.watches();
      const gatewayNow = Date.now() - 60_000;
      const open = { ...item("skew"), createdAtMs: gatewayNow, deadlineAtMs: gatewayNow + 25_000 };
      f.emit(watch, snap([open]));
      const [pending] = f.store.forLane(lane);
      f.invoke.mockResolvedValue({
        requestId: "skew", state: "expired", resolvedBy: "timeout", settledAtMs: open.deadlineAtMs,
      });
      await f.store.reply(pending, selected);
      expect(f.invoke).toHaveBeenCalledWith("hook_request_reply", expect.objectContaining({ requestId: "skew" }));
      expect(f.store.forLane(lane)[0]).toMatchObject({ state: "expired", resolvedBy: "timeout" });
      await expect(f.store.reply(pending, selected)).rejects.toThrow();
    } finally {
      f.store.dispose();
    }
  });
  it("hydrates on reconnect, rejects wrong scope, old sockets and out-of-order deltas", async () => {
    const f = fixture();
    await f.start();
    const [old] = f.watches();
    f.emit(old, snap([]));
    f.emit(old, opening("r", 1));
    f.emit(old, snap([]));
    expect(f.store.forLane(lane)).toHaveLength(1);
    f.emit({ ...old, agentId: other.agentId }, settlement("r", 2));
    expect(f.store.forLane(lane)[0].state).toBe("pending");
    f.emit(old, opening("gap", 3));
    expect(f.store.forLane(lane)).toHaveLength(0);
    await vi.waitFor(() => expect(f.watches().length).toBe(2));
    const fresh = f.watches()[1];
    f.emit(old, opening("late", 2));
    f.emit(fresh, snap([item("new")], "reconnected"));
    expect(f.store.forLane(lane).map((x) => x.requestId)).toEqual(["new"]);
    f.signal(fresh, "disconnected");
    expect(f.store.forLane(lane)).toHaveLength(0);
    f.store.dispose();
  });
  it("isolates simultaneous agy lanes even when their request IDs match", async () => {
    const f = fixture();
    await f.start();
    const roster = source();
    f.store.reconcile({
      ...roster,
      members: [...roster.members, { ...roster.members[0], ...other, name: "two" }],
    });
    await vi.waitFor(() => expect(f.watches()).toHaveLength(2));
    const [first, second] = f.watches();
    const firstItem = item("shared");
    const otherBinding = { agentId: other.agentId, sessionId: other.sessionId, runtimeId: "rt_two" };
    f.emit(first, snap([firstItem]));
    f.emit(second, {
      ...snap([]),
      ...otherBinding,
      items: [{ ...firstItem, ...otherBinding, params: { ...firstItem.params, sessionId: other.sessionId } }],
    });
    f.emit(first, settlement("shared", 1));
    expect(f.store.forLane(lane)[0].state).toBe("settled");
    expect(f.store.forLane(other)[0].state).toBe("pending");
    f.store.dispose();
  });
  it("sends form content only on accept and scrubs the schema on an authoritative 409 receipt", async () => {
    const f = fixture();
    await f.start();
    const [w] = f.watches();
    f.emit(
      w,
      snap([
        {
          ...item("form"),
          method: "elicitation/create",
          params: {
            mode: "form",
            message: "Private question",
            requestedSchema: { type: "object", properties: { branch: { type: "string" } } },
          },
        },
      ]),
    );
    const row = f.store.forLane(lane)[0];
    await expect(
      f.store.reply(row, { action: "decline", content: { branch: "sensitive" } }),
    ).rejects.toThrow();
    expect(f.invoke.mock.calls.filter(([v]) => v === "hook_request_reply")).toHaveLength(0);
    f.invoke.mockResolvedValue({
      requestId: "form",
      state: "settled",
      resolvedBy: "tui",
      settledAtMs: Date.now(),
    });
    await f.store.reply(row, { action: "accept", content: { branch: "main" } });
    expect(f.store.forLane(lane)[0]).toMatchObject({ state: "settled", resolvedBy: "tui" });
    expect(JSON.stringify(f.store.forLane(lane))).not.toMatch(/Private question|branch|main/);
    f.store.dispose();
  });
  it("scrubs open bodies on sign-out and waits for the authenticated roster before starting a new watch", async () => {
    const f = fixture();
    await f.start();
    const [original] = f.watches();
    f.emit(original, snap([item("r")]));
    const beforeSignOut = f.store.forLane(lane)[0];
    const signedOut = source(2);
    f.store.reconcile({ ...signedOut, status: { ...signedOut.status!, writeAuthenticated: false } });
    expect(f.store.forLane(lane)).toHaveLength(0);
    await expect(f.store.reply(beforeSignOut, selected)).rejects.toThrow();
    expect(f.watches()).toHaveLength(1);
    f.store.reconcile({ ...source(3), rosterEpoch: 2 });
    await Promise.resolve();
    expect(f.watches()).toHaveLength(1);
    f.store.reconcile(source(3));
    await vi.waitFor(() => expect(f.watches()).toHaveLength(2));
    f.store.dispose();
  });
  it("retiring an authority, including an A-B-A switch, invalidates captured entries and late snapshots", async () => {
    const f = fixture();
    await f.start();
    const [w] = f.watches();
    f.emit(w, snap([item("r")]));
    const row = f.store.forLane(lane)[0];
    f.store.reconcile(source(2, "http://other"));
    f.store.reconcile(source(3));
    f.emit(w, snap([item("r")]));
    expect(f.store.forLane(lane)).toHaveLength(0);
    await expect(f.store.reply(row, selected)).rejects.toThrow();
    f.store.dispose();
  });
});
