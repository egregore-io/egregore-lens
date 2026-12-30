// @vitest-environment jsdom
import "@/testing/composerItems";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import type { PluginContext } from "../plugin-api";
import { NexusUi } from "../runtime";
import { makeConversation } from "./Conversation";

vi.mock("@/stores/ai/providers", () => ({
  useProviderPort: () => ({ listProviders: async () => ({ groups: [] }) }),
}));

vi.mock("@/runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/runtime")>()),
  useLensRuntimeOptional: () => null,
}));

const AUTHORITY = { agentId: "a_worker_1", sessionId: "s_worker_1" };
const GATEWAY = "http://127.0.0.1:4100";
const disposers: Array<() => void> = [];

function makeModelReport(modelId: string, revision: number, observedAt: number) {
  return {
    backend: "acp" as const,
    observerActive: true,
    reportRevision: revision,
    configured: {
      status: "observed" as const,
      capability: "supported" as const,
      observation: {
        modelId,
        providerId: "anthropic",
        source: "acp",
        observedAt,
      },
    },
    turnSelected: {
      status: "unknown" as const,
      capability: "supported" as const,
    },
    responseReported: {
      status: "observed" as const,
      capability: "supported" as const,
      observation: {
        modelId,
        providerId: "anthropic",
        source: "acp",
        observedAt,
      },
    },
  };
}

function makeRuntimeRow(modelId: string, revision: number, observedAt: number) {
  return {
    agentId: AUTHORITY.agentId,
    runtimeId: AUTHORITY.sessionId,
    harness: "claude",
    transport: "acp",
    active: true,
    presence: "online",
    startedAt: 10,
    stoppedAt: null,
    updatedAt: observedAt,
    modelReport: makeModelReport(modelId, revision, observedAt),
  };
}

function makeAcpCatalog(currentModelId = "model-alpha") {
  return {
    version: 1,
    binding: {
      agentId: AUTHORITY.agentId,
      runtimeId: AUTHORITY.sessionId,
      sessionId: AUTHORITY.sessionId,
    },
    backend: "acp",
    revision: 3,
    availability: "available",
    effortAvailability: "unavailable",
    reason: null,
    configOptions: [
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: currentModelId,
        options: [
          { value: "model-alpha", name: "Model Alpha" },
          { value: "model-beta", name: "Model Beta" },
        ],
      },
    ],
    selectors: [
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: currentModelId,
        options: [
          { value: "model-alpha", name: "Model Alpha" },
          { value: "model-beta", name: "Model Beta" },
        ],
      },
    ],
    configured: [{ configId: "model", value: currentModelId }],
    reportedActive: null,
    methods: ["session/set_config_option"],
  };
}

function createHarness(options?: {
  fleetRuntime?: ReturnType<typeof makeRuntimeRow> | null;
  onConfigureModel?: (args: Record<string, unknown>) => unknown;
}) {
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  let currentModel = "model-alpha";
  const configureCalls: Array<Record<string, unknown>> = [];
  const fleetRuntime =
    options && "fleetRuntime" in options
      ? options.fleetRuntime
      : makeRuntimeRow("model-alpha", 1, 100);

  const invoke = vi.fn(async (verb: string, args?: Record<string, unknown>) => {
    if (verb === "status") {
      return {
        configured: true,
        connected: true,
        writeAuthenticated: true,
        gatewayUrl: GATEWAY,
        recordingMode: "gateway",
      };
    }
    if (verb === "members") {
      return {
        members: [
          {
            name: "worker",
            ...AUTHORITY,
            agent: "claude",
            presence: "online",
          },
        ],
      };
    }
    if (verb === "threads") return { threads: [] };
    if (verb === "runtimes") {
      return { runtimes: fleetRuntime ? [fleetRuntime] : [] };
    }
    if (verb === "runtime_watch" || verb === "runtime_unwatch") return { ok: true };
    if (verb === "models") return makeAcpCatalog(currentModel);
    if (verb === "configure_model") {
      configureCalls.push(args ?? {});
      if (options?.onConfigureModel) return options.onConfigureModel(args ?? {});
      if (typeof args?.modelId === "string") currentModel = args.modelId;
      return {
        method: "session/set_config_option",
        status: "acknowledged",
        configured: { configId: "model", value: currentModel },
        catalog: { ...makeAcpCatalog(currentModel), revision: 4 },
      };
    }
    if (verb === "queue_snapshot") {
      return { sessionId: AUTHORITY.sessionId, commands: [] };
    }
    if (verb === "observe_tail") {
      return { live: true, turnActive: false, events: [] };
    }
    if (verb === "session_transcript") {
      return {
        events: [],
        head: { root_id: "root-worker", revision: 0 },
        cursors: { before: null, after: null },
        has_before: false,
        has_after: false,
      };
    }
    if (verb === "submission_recovery") {
      return {
        sessionId: AUTHORITY.sessionId,
        sourceGeneration: "g1",
        entries: [],
        dismissed: [],
      };
    }
    if (verb === "history") return { messages: [] };
    return {};
  });

  const emit = (event: string, payload: unknown) => {
    for (const listener of listeners.get(event) ?? []) {
      listener(payload);
    }
  };

  const ctx = {
    backend: { invoke },
    events: {
      on: (event: string, listener: (payload: unknown) => void) => {
        const set = listeners.get(event) ?? new Set();
        set.add(listener);
        listeners.set(event, set);
        const stop = () => {
          set.delete(listener);
        };
        return event === "runtime-snapshot"
          ? Object.assign(stop, { ready: Promise.resolve() })
          : stop;
      },
    },
    storage: {
      get: (_key: string, fallback: unknown) => fallback,
      set: async () => {},
    },
    fail: vi.fn(),
    chatPlane: createChatPlaneContract(),
  } as unknown as PluginContext;

  const ui = new NexusUi(ctx);
  disposers.push(() => ui.dispose());
  return { ui, invoke, emit, configureCalls };
}

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  if (!Element.prototype.scrollIntoView) {
    Element.prototype.scrollIntoView = () => {};
  }
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  for (const dispose of disposers.splice(0)) dispose();
  vi.unstubAllGlobals();
});

describe("Conversation model choice with bridge switches off", () => {
  it("falls back to fleet telemetry before runtime_watch arrives and lets the operator switch models over Gateway", async () => {
    const { ui, invoke, configureCalls } = createHarness();
    await ui.store.refresh();
    const Conversation = makeConversation(ui);

    const { container } = render(
      <Conversation
        params={{ mode: "session", target: "worker", ...AUTHORITY }}
        active={true}
        updateParams={() => {}}
      />,
    );

    await waitFor(() => {
      expect(container.querySelector(".lens-composer-chip-model")?.textContent?.trim()).toBe("Model Alpha");
    });

    const chipButton = container.querySelector(".lens-composer-model-chip") as HTMLButtonElement | null;
    expect(chipButton).not.toBeNull();
    fireEvent.pointerDown(chipButton!);
    fireEvent.click(chipButton!);

    const betaItem = await waitFor(() => {
      const items = [...document.querySelectorAll<HTMLElement>('[role="menuitemcheckbox"]')];
      const match = items.find((el) => el.textContent?.includes("Model Beta"));
      expect(match).toBeTruthy();
      return match!;
    });

    fireEvent.pointerDown(betaItem);
    fireEvent.click(betaItem);

    await waitFor(() => {
      expect(configureCalls).toHaveLength(1);
    });
    expect(configureCalls[0]).toMatchObject({
      name: "worker",
      agentId: AUTHORITY.agentId,
      sessionId: AUTHORITY.sessionId,
      expectedGatewayUrl: GATEWAY,
      modelId: "model-beta",
      configId: "model",
    });
    await waitFor(() => {
      expect(container.querySelector(".lens-composer-chip-model")?.textContent?.trim()).toBe("Model Beta");
    });
    expect(invoke).toHaveBeenCalledWith("runtime_watch", expect.anything(), { read: true });
  });

  it("prefers live runtime_watch modelReport over stale fleet runtimes once the watch is ready", async () => {
    const { ui, invoke, emit } = createHarness({
      fleetRuntime: makeRuntimeRow("model-alpha", 1, 100),
    });
    await ui.store.refresh();
    const Conversation = makeConversation(ui);

    const { container } = render(
      <Conversation
        params={{ mode: "session", target: "worker", ...AUTHORITY }}
        active={true}
        updateParams={() => {}}
      />,
    );

    await waitFor(() => {
      expect(container.querySelector(".lens-composer-chip-model")?.textContent?.trim()).toBe("Model Alpha");
    });

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("runtime_watch", expect.anything(), { read: true });
    });
    const watchCall = invoke.mock.calls.find(([verb]) => verb === "runtime_watch")!;
    const watchId = (watchCall[1] as { watchId: string }).watchId;

    const liveRow = makeRuntimeRow("model-beta", 2, 200);
    const common = {
      watchId,
      gatewayUrl: GATEWAY,
      agentId: AUTHORITY.agentId,
      connectionGeneration: 1,
      subscriptionId: "watch-sub-1",
    };
    act(() => {
      emit("runtime-snapshot", { ...common, kind: "connecting" });
      emit("runtime-snapshot", {
        ...common,
        kind: "frame",
        frame: {
          t: "runtime.snapshot",
          subscriptionId: "watch-sub-1",
          agentId: AUTHORITY.agentId,
          sequence: 1,
          runtimes: [liveRow],
        },
      });
    });

    await waitFor(() => {
      expect(container.querySelector(".lens-composer-chip-model")?.textContent?.trim()).toBe("Model Beta");
    });
  });

  it("keeps model selection fail-closed on runtime_watch disconnect and while recovering after disconnect", async () => {
    const { ui, invoke, emit } = createHarness({
      fleetRuntime: makeRuntimeRow("model-alpha", 1, 100),
    });
    await ui.store.refresh();
    const Conversation = makeConversation(ui);

    const { container } = render(
      <Conversation
        params={{ mode: "session", target: "worker", ...AUTHORITY }}
        active={true}
        updateParams={() => {}}
      />,
    );

    await waitFor(() => {
      expect(container.querySelector(".lens-composer-model-chip")).not.toBeNull();
    });
    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("runtime_watch", expect.anything(), { read: true });
    });
    const watchCall = invoke.mock.calls.find(([verb]) => verb === "runtime_watch")!;
    const watchId = (watchCall[1] as { watchId: string }).watchId;
    const common = {
      watchId,
      gatewayUrl: GATEWAY,
      agentId: AUTHORITY.agentId,
      connectionGeneration: 1,
      subscriptionId: "watch-sub-2",
    };

    const unhealthyRow = {
      ...makeRuntimeRow("model-alpha", 2, 200),
      presence: "not_responding",
    };
    act(() => {
      emit("runtime-snapshot", { ...common, kind: "connecting" });
      emit("runtime-snapshot", {
        ...common,
        kind: "frame",
        frame: {
          t: "runtime.snapshot",
          subscriptionId: "watch-sub-2",
          agentId: AUTHORITY.agentId,
          sequence: 1,
          runtimes: [unhealthyRow],
        },
      });
    });

    // Unhealthy live runtime must lock model selection read-only even when fleet runtimes still says online.
    await waitFor(() => {
      expect(container.querySelector(".lens-composer-model-chip")).toBeNull();
    });

    // Disconnect must keep the model chip read-only instead of falling back to fleet runtimes.
    act(() => {
      emit("runtime-snapshot", { ...common, kind: "disconnected" });
    });
    await waitFor(() => {
      expect(container.querySelector(".lens-composer-model-chip")).toBeNull();
    });

    // Reconnecting (awaitingSnapshot after an unwell frame) must keep the last unhealthy
    // watch evidence closed until a fresh ready frame arrives, never reopening from stale fleet runtimes.
    act(() => {
      emit("runtime-snapshot", { ...common, connectionGeneration: 2, subscriptionId: "watch-sub-5", kind: "connecting" });
    });
    await act(async () => {});
    expect(container.querySelector(".lens-composer-model-chip")).toBeNull();
  });

  it("shows the model of a healthy agent again as soon as the watch reconnects", async () => {
    const { ui, invoke, emit } = createHarness({
      fleetRuntime: makeRuntimeRow("model-alpha", 1, 100),
    });
    await ui.store.refresh();
    const Conversation = makeConversation(ui);

    const { container } = render(
      <Conversation
        params={{ mode: "session", target: "worker", ...AUTHORITY }}
        active={true}
        updateParams={() => {}}
      />,
    );

    await waitFor(() => {
      expect(container.querySelector(".lens-composer-model-chip")).not.toBeNull();
    });
    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("runtime_watch", expect.anything(), { read: true });
    });
    const watchCall = invoke.mock.calls.find(([verb]) => verb === "runtime_watch")!;
    const watchId = (watchCall[1] as { watchId: string }).watchId;
    const common = {
      watchId,
      gatewayUrl: GATEWAY,
      agentId: AUTHORITY.agentId,
      connectionGeneration: 1,
      subscriptionId: "watch-sub-3",
    };

    const healthyRow = {
      ...makeRuntimeRow("model-alpha", 2, 200),
      presence: "online",
    };
    act(() => {
      emit("runtime-snapshot", { ...common, kind: "connecting" });
      emit("runtime-snapshot", {
        ...common,
        kind: "frame",
        frame: {
          t: "runtime.snapshot",
          subscriptionId: "watch-sub-3",
          agentId: AUTHORITY.agentId,
          sequence: 1,
          runtimes: [healthyRow],
        },
      });
    });

    act(() => {
      emit("runtime-snapshot", { ...common, kind: "disconnected" });
    });
    // No new frame yet: what the fleet says about a healthy agent is enough, so the name does not stay away.
    act(() => {
      emit("runtime-snapshot", {
        ...common, connectionGeneration: 2, subscriptionId: "watch-sub-4", kind: "connecting",
      });
    });
    await waitFor(() => {
      expect(container.querySelector(".lens-composer-model-chip")).not.toBeNull();
    });
  });
});
