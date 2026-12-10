// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { makeConversation } from "./components/Conversation";
import type { PluginContext } from "./plugin-api";
import { NexusUi } from "./runtime";

vi.mock("@/stores/ai/providers", () => ({
  useProviderPort: () => ({ listProviders: async () => ({ groups: [] }) }),
}));

const gateway = "http://127.0.0.1:7777";
const ids = { agentId: "a_one", sessionId: "s_one" };
const disposers: Array<() => void> = [];
const TRANSPORT_LEAK_RE = /\b(?:pty|tmux|raw|acp|app-?server|opencode-plugin)\b/i;

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});

afterEach(() => {
  cleanup();
  for (const dispose of disposers.splice(0)) dispose();
  vi.unstubAllGlobals();
});

async function mountConversation(options: {
  mode?: "session" | "thread";
  transport?: string | null;
  connected?: boolean;
  gatewaySuffix?: string;
  active?: boolean;
  presence?: "online" | "busy" | "offline";
} = {}) {
  const mode = options.mode ?? "session";
  let connected = options.connected ?? true;
  const capturedGateway = gateway + (options.gatewaySuffix ?? "");
  let watchId: string | undefined;
  const watchIds: string[] = [];
  const runtimeListeners = new Set<(event: unknown) => void>();
  const invoke = vi.fn(async (verb: string, args?: Record<string, unknown>) => {
    switch (verb) {
      case "status":
        return {
          configured: true,
          connected,
          gatewayUrl: capturedGateway,
          writeAuthenticated: connected,
          recordingMode: "gateway",
        };
      case "members":
        return { members: [{ name: "one", ...ids, agent: "claude", presence: options.presence ?? "online" }] };
      case "runtimes":
        return {
          runtimes:
            options.transport === null
              ? []
              : [{ agentId: ids.agentId, runtimeId: ids.sessionId, active: options.active ?? true, harness: "claude", transport: options.transport ?? "pty", presence: options.presence ?? "online" }],
        };
      case "threads":
        return { threads: [{ name: "general", members: ["one"], lastAt: null }] };
      case "thread_history":
        return { entries: [] };
      case "observe_tail":
        return { events: [], turnActive: false };
      case "session_transcript":
        return { events: [] };
      case "queue_snapshot":
        return { target: "one", sessionId: ids.sessionId, commands: [], seq: 0, revision: 0 };
      case "commands":
        return { harness: "claude", catalogVersion: "v1", commands: [] };
      case "runtime_watch":
        watchId = String(args?.watchId ?? "");
        watchIds.push(watchId);
        return {};
      default:
        return {};
    }
  });
  const ctx = {
    backend: { invoke },
    events: {
      on: (stream: string, listener: (event: unknown) => void) => {
        if (stream === "runtime-snapshot") {
          runtimeListeners.add(listener);
          const off = Object.assign(() => {
            runtimeListeners.delete(listener);
          }, { ready: Promise.resolve() });
          return off;
        }
        return () => {};
      },
    },
    nav: { openSurface: vi.fn() },
    storage: { get: (_key: string, fallback: unknown) => fallback, set: async () => {} },
    fail: vi.fn(),
    chatPlane: createChatPlaneContract(),
  } as unknown as PluginContext;

  const ui = new NexusUi(ctx);
  disposers.push(() => ui.dispose());
  await ui.store.refresh();
  const Conversation = makeConversation(ui);
  const view = render(
    <Conversation
      active
      params={
        mode === "session"
          ? { mode: "session", target: "one", ...ids, gatewayUrl: capturedGateway }
          : { mode: "thread", target: "general", gatewayUrl: gateway }
      }
      updateParams={() => {}}
    />,
  );
  await act(async () => {});

  const emitSnapshot = (frame: Record<string, unknown>, targetWatchId = watchId) =>
    act(async () => {
      const payload = {
        watchId: targetWatchId,
        gatewayUrl: gateway,
        agentId: ids.agentId,
        connectionGeneration: 1,
        subscriptionId: "sub-1",
        ...frame,
      };
      for (const listener of [...runtimeListeners]) listener(payload);
    });

  const emitReadyRuntime = async (
    runtimeOver: Record<string, unknown> | null,
    targetWatchId = watchId,
    subscriptionId = "sub-1",
  ) => {
    await emitSnapshot({ kind: "connecting", subscriptionId }, targetWatchId);
    await emitSnapshot(
      {
        kind: "frame",
        subscriptionId,
        frame: {
          t: "runtime.snapshot",
          subscriptionId,
          agentId: ids.agentId,
          sequence: 1,
          runtimes: runtimeOver
            ? [
                {
                  agentId: ids.agentId,
                  runtimeId: ids.sessionId,
                  harness: "claude",
                  presence: "online",
                  active: true,
                  startedAt: 1,
                  ...runtimeOver,
                },
              ]
            : [],
        },
      },
      targetWatchId,
    );
  };

  const disconnect = () =>
    act(async () => {
      connected = false;
      await ui.store.refresh();
    });

  return { view, ui, invoke, watchIds, emitReadyRuntime, emitSnapshot, disconnect };
}

describe("Conversation chat bar headed/headless indicator", () => {
  it.each(["pty", "tmux", "raw", "codex-appserver"] as const)(
    "renders Headed icon without transport text for %s runtime",
    async (transport) => {
      const { view, emitReadyRuntime } = await mountConversation();
      expect(screen.queryByRole("img", { name: /Head/ })).toBeNull();
      await emitReadyRuntime({ transport });
      const indicator = screen.getByRole("img", { name: "Headed" });
      expect(indicator).toBeTruthy();
      expect(screen.queryByRole("img", { name: "Headless" })).toBeNull();
      expect(view.container.querySelector(".lens-composer-chrome")?.textContent ?? "").not.toMatch(TRANSPORT_LEAK_RE);
    },
  );

  it("renders Headless icon without ACP text for acp runtime", async () => {
    const { view, emitReadyRuntime } = await mountConversation();
    await emitReadyRuntime({ transport: "acp" });
    const indicator = screen.getByRole("img", { name: "Headless" });
    expect(indicator).toBeTruthy();
    expect(screen.queryByRole("img", { name: "Headed" })).toBeNull();
    expect(view.container.querySelector(".lens-composer-chrome")?.textContent ?? "").not.toMatch(TRANSPORT_LEAK_RE);
  });

  it("omits the icon when runtime is missing, retired, unknown, disconnected, or on a thread", async () => {
    const { emitReadyRuntime, emitSnapshot } = await mountConversation();
    await emitReadyRuntime({ transport: "pty" });
    expect(screen.getByRole("img", { name: "Headed" })).toBeTruthy();

    await emitSnapshot({
      kind: "frame",
      frame: {
        t: "runtime.snapshot",
        subscriptionId: "sub-1",
        agentId: ids.agentId,
        sequence: 2,
        runtimes: [],
      },
    });
    expect(screen.queryByRole("img", { name: "Headed" })).toBeNull();
    expect(screen.queryByRole("img", { name: "Headless" })).toBeNull();

    await emitSnapshot({
      kind: "frame",
      frame: {
        t: "runtime.snapshot",
        subscriptionId: "sub-1",
        agentId: ids.agentId,
        sequence: 3,
        runtimes: [
          {
            agentId: ids.agentId,
            runtimeId: ids.sessionId,
            harness: "claude",
            transport: "ws",
            presence: "online",
            active: true,
            startedAt: 1,
          },
        ],
      },
    });
    expect(screen.queryByRole("img", { name: /Head/ })).toBeNull();

    await emitSnapshot({ kind: "disconnected" });
    expect(screen.queryByRole("img", { name: /Head/ })).toBeNull();

    cleanup();
    await mountConversation({ mode: "thread" });
    expect(screen.queryByRole("img", { name: /Head/ })).toBeNull();
  });

  it.each(["", "/"])("retires A at authority change and restores only on a B-owned snapshot (Gateway suffix %j)", async (gatewaySuffix) => {
    const { ui, invoke, watchIds, emitReadyRuntime } = await mountConversation({ transport: "pty", gatewaySuffix });
    expect(watchIds).toHaveLength(1);
    const watchA = watchIds[0]!;

    await emitReadyRuntime({ transport: "pty" }, watchA, "sub-a");
    expect(screen.getByRole("img", { name: "Headed" })).toBeTruthy();

    // Same-Gateway authority change A -> B while Gateway stays connected.
    await act(async () => {
      ui.store.noteAuthorityChange();
    });
    expect(screen.queryByRole("img", { name: /Head/ })).toBeNull();
    expect(invoke).toHaveBeenCalledWith("runtime_unwatch", { watchId: watchA }, { cleanup: expect.anything() });
    expect(watchIds).toHaveLength(2);
    const watchB = watchIds[1]!;
    expect(watchB).not.toBe(watchA);

    // Late A-owned frame cannot resurrect A's mode.
    await emitReadyRuntime({ transport: "pty" }, watchA, "sub-a");
    expect(screen.queryByRole("img", { name: /Head/ })).toBeNull();

    // B's roster becomes ready on the same Gateway (still returning pty in fleet) before B's stream snapshot arrives:
    // icon must remain suppressed until a B-owned watch snapshot arrives.
    await act(async () => {
      await ui.store.refresh();
    });
    expect(ui.store.getSnapshot().rosterEpoch).toBe(ui.store.getSnapshot().sourceEpoch);
    expect(screen.queryByRole("img", { name: /Head/ })).toBeNull();

    // Only a B-owned snapshot on watchB restores the indicator.
    await emitReadyRuntime({ transport: "acp" }, watchB, "sub-b");
    expect(screen.getByRole("img", { name: "Headless" })).toBeTruthy();
    expect(screen.queryByRole("img", { name: "Headed" })).toBeNull();
  });
});
