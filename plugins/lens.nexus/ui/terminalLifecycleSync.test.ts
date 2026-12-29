// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import {
  attachTerminalLifecycleSync,
  runtimeStartSignature,
  shouldReattachTerminal,
  type OpenTerminalEntry,
} from "./terminalLifecycleSync";
import { agentTerminalEndpoint } from "./terminalEndpoint";
import type { NexusMember, NexusRuntime } from "./model";

const GATEWAY = "http://127.0.0.1:4100";

function makeMember(presence: NexusMember["presence"] = "online"): NexusMember {
  return {
    name: "worker",
    agentId: "a_worker",
    sessionId: "s_worker",
    kind: "agent",
    agent: "codex",
    presence,
  } as NexusMember;
}

function makeRuntime(overrides: Partial<NexusRuntime> = {}): NexusRuntime {
  return {
    agentId: "a_worker",
    runtimeId: "s_worker",
    active: true,
    presence: "online",
    stoppedAt: null,
    incarnation: { id: "inc_1", startedAt: 1_000 },
    incarnationRevision: 1,
    ...overrides,
  } as NexusRuntime;
}

function makeStore(initial: { members: NexusMember[]; runtimes: NexusRuntime[] }) {
  let snap = { status: { gatewayUrl: GATEWAY }, ...initial };
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => snap,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    emit: (next: { members: NexusMember[]; runtimes: NexusRuntime[] }) => {
      snap = { status: { gatewayUrl: GATEWAY }, ...next };
      for (const listener of listeners) listener();
    },
  };
}

function makeOpenEntry(): OpenTerminalEntry {
  const endpoint = agentTerminalEndpoint("worker", {
    gatewayUrl: GATEWAY,
    agentId: "a_worker",
    sessionId: "s_worker",
  });
  return {
    endpoint,
    target: {
      gatewayUrl: GATEWAY,
      agentId: "a_worker",
      sessionId: "s_worker",
      node: null,
    },
  };
}

describe("terminalLifecycleSync", () => {
  it("re-attaches an open terminal immediately when incarnation changes on Restart", () => {
    const store = makeStore({
      members: [makeMember("online")],
      runtimes: [makeRuntime({ incarnation: { id: "inc_1", startedAt: 100 }, incarnationRevision: 1 })],
    });
    const entry = makeOpenEntry();
    const retry = vi.fn();
    const dispose = attachTerminalLifecycleSync({
      store,
      listOpenEndpoints: () => [entry],
      retry,
    });

    try {
      // Unrelated presence/heartbeat changes must not re-attach.
      store.emit({
        members: [makeMember("busy")],
        runtimes: [makeRuntime({ presence: "busy", incarnation: { id: "inc_1", startedAt: 100 }, incarnationRevision: 1 })],
      });
      expect(retry).not.toHaveBeenCalled();

      // New incarnation from Restart triggers immediate event-driven re-attach.
      store.emit({
        members: [makeMember("online")],
        runtimes: [makeRuntime({ incarnation: { id: "inc_2", startedAt: 200 }, incarnationRevision: 2 })],
      });
      expect(retry).toHaveBeenCalledTimes(1);
      expect(retry).toHaveBeenCalledWith(entry.endpoint);

      // Duplicate emission of the same incarnation stays quiet.
      store.emit({
        members: [makeMember("online")],
        runtimes: [makeRuntime({ incarnation: { id: "inc_2", startedAt: 200 }, incarnationRevision: 2 })],
      });
      expect(retry).toHaveBeenCalledTimes(1);
    } finally {
      dispose();
    }
  });

  it("re-attaches an open terminal when transitioning from stopped to running on Resume", () => {
    const store = makeStore({
      members: [makeMember("offline")],
      runtimes: [
        makeRuntime({
          active: false,
          presence: "offline",
          stoppedAt: 150,
          supervisionReport: { state: "disabled", reason: "operator_stop" },
          incarnation: { id: "inc_1", startedAt: 100 },
          incarnationRevision: 1,
        }),
      ],
    });
    const entry = makeOpenEntry();
    const retry = vi.fn();
    const dispose = attachTerminalLifecycleSync({
      store,
      listOpenEndpoints: () => [entry],
      retry,
    });

    try {
      expect(retry).not.toHaveBeenCalled();
      store.emit({
        members: [makeMember("online")],
        runtimes: [
          makeRuntime({
            active: true,
            presence: "online",
            stoppedAt: null,
            incarnation: { id: "inc_2", startedAt: 200 },
            incarnationRevision: 2,
          }),
        ],
      });
      expect(retry).toHaveBeenCalledTimes(1);
      expect(retry).toHaveBeenCalledWith(entry.endpoint);
    } finally {
      dispose();
    }
  });

  it("never triggers re-attach or opens anything when no terminal is open", () => {
    const store = makeStore({
      members: [makeMember("offline")],
      runtimes: [makeRuntime({ active: false, presence: "offline", stoppedAt: 150 })],
    });
    const retry = vi.fn();
    const dispose = attachTerminalLifecycleSync({
      store,
      listOpenEndpoints: () => [],
      retry,
    });

    try {
      store.emit({
        members: [makeMember("online")],
        runtimes: [makeRuntime({ active: true, presence: "online", incarnation: { id: "inc_2", startedAt: 200 }, incarnationRevision: 2 })],
      });
      expect(retry).not.toHaveBeenCalled();
    } finally {
      dispose();
    }
  });

  it("seeds on terminal open and clears on close so restart as first store event re-attaches", () => {
    const store = makeStore({
      members: [makeMember("online")],
      runtimes: [makeRuntime({ incarnation: { id: "inc_1", startedAt: 100 }, incarnationRevision: 1 })],
    });
    const open: OpenTerminalEntry[] = [];
    const openListeners = new Set<() => void>();
    const notifyOpen = () => {
      for (const listener of openListeners) listener();
    };
    const retry = vi.fn();
    const dispose = attachTerminalLifecycleSync({
      store,
      listOpenEndpoints: () => open,
      subscribeOpenEndpoints: (listener) => {
        openListeners.add(listener);
        return () => openListeners.delete(listener);
      },
      retry,
    });

    try {
      // Terminal opens while store is already on inc_1 (no store event fires).
      const entry = makeOpenEntry();
      open.push(entry);
      notifyOpen();
      expect(retry).not.toHaveBeenCalled();

      // First store event after open is already inc_2 (no intervening heartbeat).
      store.emit({
        members: [makeMember("online")],
        runtimes: [makeRuntime({ incarnation: { id: "inc_2", startedAt: 200 }, incarnationRevision: 2 })],
      });
      expect(retry).toHaveBeenCalledTimes(1);
      expect(retry).toHaveBeenCalledWith(entry.endpoint);

      // Closing clears seen; reopening later at inc_3 seeds without a spurious retry.
      open.length = 0;
      notifyOpen();
      store.emit({
        members: [makeMember("online")],
        runtimes: [makeRuntime({ incarnation: { id: "inc_3", startedAt: 300 }, incarnationRevision: 3 })],
      });
      expect(retry).toHaveBeenCalledTimes(1);

      open.push(entry);
      notifyOpen();
      expect(retry).toHaveBeenCalledTimes(1);
    } finally {
      dispose();
    }
  });

  it("detects start signature transitions strictly", () => {
    const stopped = runtimeStartSignature(
      makeMember("offline"),
      makeRuntime({ active: false, presence: "offline", stoppedAt: 100 }),
    );
    const live = runtimeStartSignature(
      makeMember("online"),
      makeRuntime({ active: true, presence: "online", stoppedAt: null, incarnation: { id: "inc_2", startedAt: 200 }, incarnationRevision: 2 }),
    );
    expect(shouldReattachTerminal(undefined, live)).toBe(false);
    expect(shouldReattachTerminal(live, stopped)).toBe(false);
    expect(shouldReattachTerminal(stopped, live)).toBe(true);
  });
});
