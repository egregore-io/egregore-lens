// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Agent, type ObjectBinding } from "@egregore/nexus-sdk/objects";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { bridgeRosterToFleet, parseBridgeAgentsRoster, writePersistedLocalNodeAddress } from "../bridgeAgents";
import { setBridgeFeatureEnabled } from "../bridgeSwitches";
import { acquireRuntimeWatch, retireIdleRuntimeWatchesForTests } from "../runtimeWatchHub";
import type { RuntimeSnapshotState } from "../runtimeSnapshotState";
import type { PluginContext } from "../plugin-api";
import { NexusUi } from "../runtime";
import { PHONE_GATEWAY_OFF } from "@/runtime/mobile";
import { LookedAtContext } from "@/stores/workbench/agentReach";
import { createAgentReach } from "../agentReach";
import { SurfaceFrameContext } from "@/ui/workbench/frame/surfaceHeader";
import { composerDraftRegistry, type ComposerDraft } from "@/ui/features/chat/composer/ComposerDraft";
import { makeConversation, registerNexusDraftCarrier } from "./Conversation";
import { exportTabState, releaseTabState } from "@/stores/workbench/windows/tabStateCarriers";
import type { SurfaceInstance } from "@/ui/workbench/protocol";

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
  node?: string;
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
        localOperatorName: "operator", localOperatorProject: "default",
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
            ...(options?.node ? { node: options.node, remote: true } : {}),
            agent: "claude",
            presence: "online",
          },
        ],
      };
    }
    if (verb === "prompt") return {
      ok: true, status: "accepted", sessionId: AUTHORITY.sessionId,
      commandId: "submitted", clientMessageId: args?.clientMessageId,
    };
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
  it("shares one editor when the pane and the corner mount together and hands over unsent words once", async () => {
    const { ui } = createHarness();
    await ui.store.refresh();
    const reach = createAgentReach(ui);
    disposers.push(() => reach.dispose());
    const Conversation = makeConversation(ui);
    const sourceEpoch = ui.store.getSnapshot().sourceEpoch ?? 0;
    const dock = { agentKey: AUTHORITY.agentId, gatewayUrl: GATEWAY, sourceEpoch, active: true, lookedAt: null };
    const views = (rail = dock) => <>
      <SurfaceFrameContext.Provider value={{ key: "pane", placement: "main", underAppHeader: false }}>
        <Conversation params={{ mode: "session", target: "worker", ...AUTHORITY }} active updateParams={() => {}} />
      </SurfaceFrameContext.Provider>
      {reach.renderDockedChat?.(rail)}
    </>;
    const { container, rerender } = render(views());
    const inputs = () => Array.from(container.querySelectorAll<HTMLTextAreaElement>(".lens-composer-input"));
    await waitFor(() => expect(inputs()).toHaveLength(2));
    fireEvent.change(inputs()[1]!, { target: { value: "Existing" } });
    expect(inputs()[0]!.value).toBe("Existing");
    rerender(views({ ...dock, sourceEpoch: sourceEpoch + 1 }));
    expect(inputs()).toHaveLength(1);
    fireEvent.change(inputs()[0]!, { target: { value: "Still here" } });
    rerender(views());
    expect(inputs()[1]!.value).toBe("Still here");
    rerender(<></>);
    await act(async () => {});
    rerender(views());
    expect(inputs().map(input => input.value)).toEqual(["Still here", "Still here"]);
  });

  it.each([undefined, "peer"])("undocks the live draft and never recovers cleared words on reopening (%s)", async node => {
    const previous = window.lensElectron;
    window.lensElectron = { draftUnsafe: vi.fn() } as unknown as Window["lensElectron"];
    disposers.push(() => { window.lensElectron = previous; sessionStorage.clear(); });
    const { ui } = createHarness({ node });
    await ui.store.refresh();
    const reach = createAgentReach(ui);
    disposers.push(() => reach.dispose());
    const Conversation = makeConversation(ui);
    const sourceEpoch = ui.store.getSnapshot().sourceEpoch ?? 0;
    const key = AUTHORITY.agentId + (node ? "@" + node : "");
    const dock = { agentKey: key, seat: AUTHORITY.sessionId, gatewayUrl: GATEWAY, sourceEpoch, active: true, lookedAt: null };
    const views = () => <>
      <SurfaceFrameContext.Provider value={{ key: "pane", placement: "main", underAppHeader: false }}>
        <Conversation params={{ mode: node ? "dm" : "session", target: "worker", ...AUTHORITY, gatewayUrl: GATEWAY, node }} active updateParams={() => {}} />
      </SurfaceFrameContext.Provider>
      {reach.renderDockedChat?.(dock)}
    </>;
    const { container, rerender } = render(views());
    const inputs = () => Array.from(container.querySelectorAll<HTMLTextAreaElement>(".lens-composer-input"));
    await waitFor(() => expect(inputs()).toHaveLength(2));
    const registry = composerDraftRegistry<{ draft: { store: ComposerDraft } }, unknown>(ui);
    const editor = registry.seats.get("surface:pane")!.draft.store;
    act(() => editor.addAttachment({ id: "file", path: "/plan.txt", media_kind: "file", label: "plan.txt" }));
    fireEvent.change(inputs()[1]!, { target: { value: "Unsent" } });
    window.dispatchEvent(new Event("pagehide"));
    expect(Object.values(sessionStorage)).toContain("Unsent");
    rerender(views());
    expect(inputs().map(input => input.value)).toEqual(["Unsent", "Unsent"]);
    expect(editor.getSnapshot().attachments.map(file => file.id)).toEqual(["file"]);
    act(() => editor.removeAttachment("file"));
    fireEvent.change(inputs()[0]!, { target: { value: "" } });
    expect(inputs()[1]!.value).toBe("");
    rerender(<></>);
    await act(async () => {});
    expect(Object.values(sessionStorage)).not.toContain("Unsent");
    rerender(<>{reach.renderDockedChat?.(dock)}</>);
    await waitFor(() => expect(inputs().map(field => field.value)).toEqual([""]));
  });

  it.each([false, true])("keeps a transferred remote draft checkpoint only for a remaining view (%s)", async keepCorner => {
    const previous = window.lensElectron;
    window.lensElectron = { draftUnsafe: vi.fn() } as unknown as Window["lensElectron"];
    disposers.push(() => { window.lensElectron = previous; sessionStorage.clear(); });
    const node = "peer";
    const { ui } = createHarness({ node });
    await ui.store.refresh();
    const reach = createAgentReach(ui);
    disposers.push(() => reach.dispose(), registerNexusDraftCarrier(ui));
    const Conversation = makeConversation(ui);
    const params = { mode: "dm", target: "worker", ...AUTHORITY, gatewayUrl: GATEWAY, node };
    const tab: SurfaceInstance = {
      id: "pane", kind: "extension", title: "Chat", params, closePolicy: "close-leaf", regionAffinity: "main",
    };
    const views = (corner: boolean) => <>
      <SurfaceFrameContext.Provider value={{ key: tab.id, placement: "main", underAppHeader: false }}>
        <Conversation params={params} active updateParams={() => {}} />
      </SurfaceFrameContext.Provider>
      {corner && reach.renderDockedChat?.({
        agentKey: AUTHORITY.agentId + "@" + node, seat: AUTHORITY.sessionId, gatewayUrl: GATEWAY,
        sourceEpoch: ui.store.getSnapshot().sourceEpoch ?? 0, active: true, lookedAt: null,
      })}
    </>;
    const view = render(views(true));
    const inputs = () => view.container.querySelectorAll<HTMLTextAreaElement>(".lens-composer-input");
    await waitFor(() => expect(inputs()).toHaveLength(2));
    fireEvent.change(inputs()[1]!, { target: { value: "Unsent" } });
    window.dispatchEvent(new Event("pagehide"));
    expect(Object.values(sessionStorage)).toContain("Unsent");
    view.rerender(views(keepCorner));
    await act(async () => {});
    expect(exportTabState(tab)["nexus-drafts"]).toMatchObject({ text: "Unsent" });
    releaseTabState(tab);
    expect(Object.values(sessionStorage).includes("Unsent")).toBe(keepCorner);
  });

  it.each([false, true])("moves a half-written message from corner through rail and center and sends once (omit context %s)", async omit => {
    const { ui, invoke } = createHarness();
    await ui.store.refresh();
    const reach = createAgentReach(ui);
    disposers.push(() => reach.dispose());
    const Conversation = makeConversation(ui);
    const dock = {
      agentKey: AUTHORITY.agentId, seat: AUTHORITY.sessionId, gatewayUrl: GATEWAY,
      sourceEpoch: ui.store.getSnapshot().sourceEpoch ?? 0, active: true,
      lookedAt: { words: "this file", title: "Plan", link: "lens://files/plan" },
    };
    const show = (place: "corner" | "rail" | "center") => <div key={place}>
      {place === "corner" ? reach.renderDockedChat?.(dock) : <LookedAtContext.Provider value={place === "rail" ? dock.lookedAt : null}>
        <SurfaceFrameContext.Provider value={{ key: "pane", placement: place === "rail" ? "rail" : "main", underAppHeader: false }}>
          <Conversation params={{ mode: "session", target: "worker", ...AUTHORITY, gatewayUrl: GATEWAY }} active updateParams={() => {}} />
        </SurfaceFrameContext.Provider>
      </LookedAtContext.Provider>}
    </div>;
    const view = render(show("corner"));
    const input = () => view.container.querySelector<HTMLTextAreaElement>(".lens-composer-input")!;
    await waitFor(() => expect(input()).toBeTruthy());
    input().focus();
    fireEvent.change(input(), { target: { value: "Start with" } });
    input().setSelectionRange(5, 5);
    fireEvent.select(input());
    for (const place of ["rail", "center", "corner"] as const) {
      view.rerender(show(place));
      await waitFor(() => expect(input()?.value).toBe("Start with"));
      await waitFor(() => expect(document.activeElement === input()).toBe(true));
      expect(input().selectionStart).toBe(5);
    }
    if (omit) fireEvent.click(view.getByRole("button", { name: "Leave out this file" }));
    fireEvent.change(input(), { target: { value: "Start with the wall" } });
    fireEvent.click(view.getByRole("button", { name: "Send" }));
    const prompts = () => invoke.mock.calls.filter(([verb]) => verb === "prompt");
    await waitFor(() => expect(prompts()).toHaveLength(1));
    expect(prompts()[0]![1]?.message).toBe(omit ? "Start with the wall" :
      "Start with the wall\n\n(I am looking at this file: lens://files/plan)");
    await waitFor(() => expect(input().value).toBe(""));
    view.rerender(show("rail"));
    await waitFor(() => expect(input()?.value).toBe(""));
    expect(prompts()).toHaveLength(1);
  });

  it.each([false, true])("switches the model once and preserves a phone Gateway failure (offline %s)", async offline => {
    const { ui, invoke, configureCalls } = createHarness(offline ? {
      onConfigureModel: () => { throw new Error(PHONE_GATEWAY_OFF); },
    } : undefined);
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
    if (offline) {
      await waitFor(() => expect(ui.sessionModelSnapshot("worker", AUTHORITY).nativeSwitch)
        .toMatchObject({ status: "unknown", failureReason: "gateway_off" }));
      expect(configureCalls).toHaveLength(1);
    } else {
      await waitFor(() => {
        expect(container.querySelector(".lens-composer-chip-model")?.textContent?.trim()).toBe("Model Beta");
      });
    }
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

  it("opens a local chat with Gateway off over the Agent SDK with no runtime_watch or agent.doctor error and shows the reported model", async () => {
    const LOCAL_NODE_ID = "node_local_host";
    setBridgeFeatureEnabled("agents", true);
    setBridgeFeatureEnabled("history", true);
    setBridgeFeatureEnabled("send", true);
    writePersistedLocalNodeAddress(LOCAL_NODE_ID, GATEWAY);

    const sdkCalls: Array<Record<string, unknown>> = [];
    const rosterPayload = {
      daemonBootId: "boot_local_1",
      nodeId: LOCAL_NODE_ID,
      localOperatorName: "operator",
      livePosition: { bootId: "boot_local_1", liveSeq: 1 },
      agents: [
        {
          agentId: AUTHORITY.agentId,
          sessionId: AUTHORITY.sessionId,
          name: "worker",
          harness: "claude",
          mode: "headless",
          computer: "local",
          project: "default",
          presence: "online",
          active: true,
          startedAt: 10,
          stoppedAt: null,
          incarnation: { id: AUTHORITY.sessionId, startedAt: 10 },
          incarnationRevision: 1,
          model: "claude-sonnet-4-6",
          runningModel: "claude-sonnet-4-6",
          modelReport: makeModelReport("claude-sonnet-4-6", 1, 100),
          subagents: [],
          openQuestions: [],
          backgroundTasks: 0,
          turnActive: false,
        },
      ],
    };

    const binding: ObjectBinding = {
      daemonBootId: "boot_local_1",
      nodeId: LOCAL_NODE_ID,
      capabilities: ["send", "operator_proof"],
      signal: new AbortController().signal,
      current: () => true,
      observe: () => () => {},
      transport: {
        async write(bytes: Uint8Array) {
          const call = JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
          sdkCalls.push(call);
          if (call.method === "agents.roster") {
            return new TextEncoder().encode(JSON.stringify(rosterPayload));
          }
          return new TextEncoder().encode(JSON.stringify({ ok: true }));
        },
      },
    } as ObjectBinding;

    const fail = vi.fn();
    const invoke = vi.fn(async (verb: string) => {
      if (verb === "status") {
        return {
          configured: false,
          connected: false,
          recordingMode: "bridge",
          localGatewayUrl: null,
        };
      }
      if (
        verb === "runtime_watch" ||
        verb === "runtime_unwatch" ||
        verb === "agent_doctor" ||
        verb === "agent_runtimes" ||
        verb === "models"
      ) {
        throw new Error("nexus gateway not configured");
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

    const ctx = {
      backend: { invoke },
      events: {
        on: (event: string) => {
          const stop = () => {};
          return event === "runtime-snapshot"
            ? Object.assign(stop, { ready: Promise.resolve() })
            : stop;
        },
      },
      storage: {
        get: (_key: string, fallback: unknown) => fallback,
        set: async () => {},
      },
      fail,
      chatPlane: createChatPlaneContract(),
      nexus: {
        connect: vi.fn(async () => binding),
        retire: vi.fn(),
      },
    } as unknown as PluginContext;

    const ui = new NexusUi(ctx);
    disposers.push(() => ui.dispose());

    const bridgeRequestSpy = vi
      .spyOn(ui.bridgeLive, "request")
      .mockImplementation(async (method: string, params?: Record<string, unknown>) => {
        if (method === "core.query" && params?.method === "agent.doctor") {
          throw new Error("agent.doctor requires admin authority for other agents");
        }
        if (method === "core.query" && params?.method === "session.history") {
          return {
            sessionId: AUTHORITY.sessionId,
            agentId: AUTHORITY.agentId,
            recordingSource: "pact",
            recordingSourceVersion: 1,
            recordingSegmentId: "seg_local_1",
            livePosition: { bootId: "boot_local_1", liveSeq: 1 },
            turns: [],
            openTurn: null,
            hasMore: false,
            nextBefore: null,
          };
        }
        return {};
      });

    // Seed local bridge authority with Gateway OFF (remembered local address + localGatewayUrl: null)
    // by reading the exact Agent.list() SDK object through ctx.nexus.connect().
    vi.spyOn(ui.bridgeLive, "isAvailable").mockReturnValue(true);
    vi.spyOn(ui.bridgeLive, "hasCapability").mockReturnValue(true);
    vi.spyOn(ui.bridgeLive, "daemonBootId").mockReturnValue("boot_local_1");
    vi.spyOn(ui.bridgeHistory, "isActive").mockReturnValue(true);
    vi.spyOn(ui.bridgeAgents, "isActive").mockReturnValue(true);
    vi.spyOn(ui.bridgeAgents, "nodeId").mockReturnValue(LOCAL_NODE_ID);
    vi.spyOn(ui.bridgeAgents, "refresh").mockResolvedValue(undefined);
    vi.spyOn(ui.bridgeCommands, "isAvailable").mockReturnValue(true);
    vi.spyOn(ui.bridgeCommands, "isAgentsQueryAvailable").mockReturnValue(true);
    const rosterAnswer = await Agent.list(await ctx.nexus!.connect());
    expect(rosterAnswer.state).toBe("done");
    expect(sdkCalls.some((call) => call.method === "agents.roster")).toBe(true);
    const parsedInitial = parseBridgeAgentsRoster(
      rosterAnswer.state === "done" ? rosterAnswer.value : null,
    )!;
    ui.store.applyBridgeRoster(
      bridgeRosterToFleet(parsedInitial, {
        localOperatorName: "operator",
        localOperatorProject: "default",
        nodeId: LOCAL_NODE_ID,
      }),
    );

    expect(ui.store.getSnapshot().status?.gatewayUrl).toBe(GATEWAY);
    expect(ui.store.getSnapshot().status?.localGatewayUrl).toBeNull();
    expect(ui.usesLocalAgentSdk(GATEWAY, AUTHORITY.agentId)).toBe(true);

    const Conversation = makeConversation(ui);
    const { container } = render(
      <Conversation
        params={{ mode: "session", target: "worker", ...AUTHORITY, gatewayUrl: GATEWAY }}
        active={true}
        updateParams={() => {}}
      />,
    );

    await waitFor(() => {
      const chip = container.querySelector(".lens-composer-chip-model");
      expect(chip?.textContent).toContain("Sonnet 4.6");
    });

    expect(container.textContent).not.toContain("Model not reported");
    expect(fail).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalledWith("runtime_watch", expect.anything(), expect.anything());
    expect(invoke).not.toHaveBeenCalledWith("runtime_unwatch", expect.anything(), expect.anything());
    expect(invoke).not.toHaveBeenCalledWith("agent_doctor", expect.anything(), expect.anything());
    expect(invoke).not.toHaveBeenCalledWith("agent_runtimes", expect.anything(), expect.anything());
    expect(
      bridgeRequestSpy.mock.calls.some(
        ([method, params]) =>
          method === "core.query" &&
          (params as Record<string, unknown> | undefined)?.method === "agent.doctor",
      ),
    ).toBe(false);

    // Live Agent event updates the reported model without triggering runtime_watch or agent.doctor.
    const updatedRoster = {
      ...rosterPayload,
      livePosition: { bootId: "boot_local_1", liveSeq: 2 },
      agents: [
        {
          ...rosterPayload.agents[0]!,
          presence: "busy",
          turnActive: true,
          model: "claude-opus-4-6",
          runningModel: "claude-opus-4-6",
          modelReport: makeModelReport("claude-opus-4-6", 2, 200),
        },
      ],
    };
    act(() => {
      ui.store.applyBridgeRoster(
        bridgeRosterToFleet(parseBridgeAgentsRoster(updatedRoster)!, {
          localOperatorName: "operator",
          localOperatorProject: "default",
          nodeId: LOCAL_NODE_ID,
        }),
      );
    });

    await waitFor(() => {
      const chip = container.querySelector(".lens-composer-chip-model");
      expect(chip?.textContent).toContain("Opus 4.6");
    });
    expect(fail).not.toHaveBeenCalled();
    expect(
      bridgeRequestSpy.mock.calls.some(
        ([method, params]) =>
          method === "core.query" &&
          (params as Record<string, unknown> | undefined)?.method === "agent.doctor",
      ),
    ).toBe(false);

    // The project link still carries the address from before discovery stopped.
    const lane = { ...AUTHORITY, gatewayUrl: GATEWAY };
    vi.spyOn(ui.bridgeCommands, "readSessionAcpState").mockResolvedValue(makeAcpCatalog());
    const modelCalls = vi.spyOn(ui.bridgeCommands, "setAgentModel").mockImplementation(async ({ callId }) =>
      ({ callId, status: "done", result: { configId: "model", value: "model-beta" } }));
    await act(async () => {
      const catalog = await ui.refreshSessionModelCatalog("worker", lane);
      const beta = catalog.acpCatalog!.choices.find(choice => choice.id === "model-beta")!;
      await ui.configureSessionModel("worker", beta, undefined, lane);
    });
    expect(modelCalls).toHaveBeenCalledTimes(1);
    expect(modelCalls).toHaveBeenCalledWith(expect.objectContaining({
      agentId: AUTHORITY.agentId, expectedSessionId: AUTHORITY.sessionId, model: "model-beta",
    }));
    expect(invoke.mock.calls.some(([verb]) => verb === "configure_model")).toBe(false);

    // Reloading the window resets the picker sequence, but Nexus still
    // holds the first command receipt for this same agent and session.
    const next = new NexusUi(ctx);
    disposers.push(() => next.dispose());
    vi.spyOn(next.store, "getSnapshot").mockReturnValue(ui.store.getSnapshot());
    vi.spyOn(next.bridgeAgents, "isActive").mockReturnValue(true);
    vi.spyOn(next.bridgeAgents, "nodeId").mockReturnValue(LOCAL_NODE_ID);
    vi.spyOn(next.bridgeCommands, "isAvailable").mockReturnValue(true);
    vi.spyOn(next.bridgeCommands, "isAgentsQueryAvailable").mockReturnValue(true);
    vi.spyOn(next.bridgeCommands, "readSessionAcpState").mockResolvedValue(makeAcpCatalog("model-beta"));
    const afterReload = vi.spyOn(next.bridgeCommands, "setAgentModel").mockImplementation(async ({ callId }) =>
      ({ callId, status: "done", result: { configId: "model", value: "model-alpha" } }));
    const fresh = await next.refreshSessionModelCatalog("worker", lane);
    const alpha = fresh.acpCatalog!.choices.find(choice => choice.id === "model-alpha")!;
    await next.configureSessionModel("worker", alpha, undefined, lane);
    expect(afterReload).toHaveBeenCalledTimes(1);
    expect(afterReload.mock.calls[0]![0].callId).not.toBe(modelCalls.mock.calls[0]![0].callId);

    // Linked/remote agents and unverified loopback tunnels stay on the Gateway path.
    const linkedRoster = {
      ...updatedRoster,
      livePosition: { bootId: "boot_local_1", liveSeq: 3 },
      agents: [
        ...updatedRoster.agents,
        {
          ...rosterPayload.agents[0]!,
          agentId: "a_remote_peer",
          sessionId: "s_remote_peer",
          name: "peer@remote-host",
          computer: "linked",
          node: "remote-host",
          remoteName: "peer",
        },
      ],
    };
    act(() => {
      ui.store.applyBridgeRoster(
        bridgeRosterToFleet(parseBridgeAgentsRoster(linkedRoster)!, {
          localOperatorName: "operator",
          localOperatorProject: "default",
          nodeId: LOCAL_NODE_ID,
        }),
      );
    });
    expect(ui.usesLocalAgentSdk(GATEWAY, "a_remote_peer")).toBe(false);
    expect(ui.usesLocalAgentSdk("http://127.0.0.1:14100", AUTHORITY.agentId)).toBe(false);
    expect(ui.usesLocalAgentSdk("https://remote.example:4100", AUTHORITY.agentId)).toBe(false);
  });

  it("defers Gateway-off local bridge history only during real startup/reconnect, loads actual rows on subscribe, preserves prior errors until success, and surfaces unavailable history without history capability", async () => {
    const LOCAL_NODE_ID = "node_local_host";
    const GATEWAY_ONLY_VERBS = new Set([
      "history",
      "session_transcript",
      "observe_tail",
      "queue_snapshot",
      "runtime_watch",
      "runtime_unwatch",
      "agent_doctor",
      "agent_runtimes",
      "models",
    ]);

    const makeScenario = async (options: {
      initialStatus: { available: boolean; reason?: string; daemonBootId?: string; capabilities?: string[] };
      initialSubscribed?: boolean;
      historyResponse?: () => Promise<Record<string, unknown>>;
    }) => {
      localStorage.clear();
      setBridgeFeatureEnabled("agents", true);
      setBridgeFeatureEnabled("history", true);
      setBridgeFeatureEnabled("send", true);
      writePersistedLocalNodeAddress(LOCAL_NODE_ID, GATEWAY);

      let eventListener: ((msg: Record<string, unknown>) => void) | null = null;
      const transportRequests: Array<{ method: string; params: Record<string, unknown> }> = [];
      const previousElectron = (window as { lensElectron?: unknown }).lensElectron;
      (window as { lensElectron?: unknown }).lensElectron = {
        bridgeLive: {
          status: async () => options.initialStatus,
          onEvent: (listener: (msg: Record<string, unknown>) => void) => {
            eventListener = listener;
            return () => {
              if (eventListener === listener) eventListener = null;
            };
          },
          request: async (method: string, params: Record<string, unknown> = {}) => {
            transportRequests.push({ method, params });
            if (method === "core.query" && params.method === "session.history") {
              if (options.historyResponse) {
                try {
                  return { ok: true, result: await options.historyResponse() };
                } catch (error) {
                  return {
                    ok: false,
                    error: error instanceof Error ? error.message : String(error),
                  };
                }
              }
              return {
                ok: true,
                result: {
                  sessionId: AUTHORITY.sessionId,
                  agentId: AUTHORITY.agentId,
                  recordingSource: "pact",
                  recordingSourceVersion: 1,
                  recordingSegmentId: "seg_local_1",
                  livePosition: { bootId: "boot_local_1", liveSeq: 2 },
                  contiguousFinishedStep: 1,
                  turns: [
                    {
                      turnId: "turn_local_1",
                      status: "completed",
                      firstStep: 1,
                      lastStep: 1,
                      startedAt: 1700000001000,
                      finalizedAt: 1700000002000,
                      messages: [
                        {
                          id: "msg_user_1",
                          ordinal: 0,
                          role: "user",
                          author: "operator",
                          createdAt: 1700000001000,
                          finalizedAt: 1700000001000,
                          blocks: [
                            {
                              blockId: "msg_user_1:0",
                              type: "text",
                              stepNumber: 1,
                              stepId: "st_1",
                              helperId: null,
                              callId: null,
                              finished: true,
                              truncated: false,
                              text: "Check local bridge history",
                              createdAt: 1700000001000,
                            },
                          ],
                        },
                        {
                          id: "msg_asst_1",
                          ordinal: 1,
                          role: "assistant",
                          author: "worker",
                          createdAt: 1700000002000,
                          finalizedAt: 1700000002000,
                          blocks: [
                            {
                              blockId: "msg_asst_1:0",
                              type: "text",
                              stepNumber: 1,
                              stepId: "st_2",
                              helperId: null,
                              callId: null,
                              finished: true,
                              truncated: false,
                              text: "Loaded from local bridge history",
                              createdAt: 1700000002000,
                            },
                          ],
                        },
                      ],
                    },
                  ],
                  openTurn: null,
                  hasMore: false,
                  nextBefore: null,
                },
              };
            }
            if (method === "core.query" && params.method === "agents.queue_snapshot") {
              return { ok: true, result: { sessionId: AUTHORITY.sessionId, commands: [] } };
            }
            return { ok: true, result: {} };
          },
        },
      };
      disposers.push(() => {
        if (previousElectron === undefined) {
          delete (window as { lensElectron?: unknown }).lensElectron;
        } else {
          (window as { lensElectron?: unknown }).lensElectron = previousElectron;
        }
      });

      const rosterPayload = {
        daemonBootId: "boot_local_1",
        nodeId: LOCAL_NODE_ID,
        localOperatorName: "operator",
        livePosition: { bootId: "boot_local_1", liveSeq: 1 },
        agents: [
          {
            agentId: AUTHORITY.agentId,
            sessionId: AUTHORITY.sessionId,
            name: "worker",
            harness: "claude",
            mode: "headless",
            computer: "local",
            project: "default",
            presence: "online",
            active: true,
            startedAt: 10,
            stoppedAt: null,
            incarnation: { id: AUTHORITY.sessionId, startedAt: 10 },
            incarnationRevision: 1,
            model: "claude-sonnet-4-6",
            runningModel: "claude-sonnet-4-6",
            modelReport: makeModelReport("claude-sonnet-4-6", 1, 100),
            subagents: [],
            openQuestions: [],
            backgroundTasks: 0,
            turnActive: false,
          },
          {
            agentId: "a_remote_peer",
            sessionId: "s_remote_peer",
            name: "peer@remote-host",
            harness: "claude",
            mode: "headless",
            computer: "linked",
            node: "remote-host",
            remoteName: "peer",
            project: "default",
            presence: "online",
            active: true,
            startedAt: 10,
            stoppedAt: null,
            incarnation: { id: "s_remote_peer", startedAt: 10 },
            incarnationRevision: 1,
            model: "claude-sonnet-4-6",
            runningModel: "claude-sonnet-4-6",
            modelReport: makeModelReport("claude-sonnet-4-6", 1, 100),
            subagents: [],
            openQuestions: [],
            backgroundTasks: 0,
            turnActive: false,
          },
        ],
      };

      const binding: ObjectBinding = {
        daemonBootId: "boot_local_1",
        nodeId: LOCAL_NODE_ID,
        capabilities: ["send", "operator_proof"],
        signal: new AbortController().signal,
        current: () => true,
        observe: () => () => {},
        transport: {
          async write(bytes: Uint8Array) {
            const call = JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
            if (call.method === "agents.roster") {
              return new TextEncoder().encode(JSON.stringify(rosterPayload));
            }
            return new TextEncoder().encode(JSON.stringify({ ok: true }));
          },
        },
      } as ObjectBinding;

      const fail = vi.fn();
      const gatewayCalls: string[] = [];
      const invoke = vi.fn(async (verb: string) => {
        if (GATEWAY_ONLY_VERBS.has(verb)) {
          gatewayCalls.push(verb);
          throw new Error("Gateway recording unavailable: this backend does not advertise Gateway-owned recording");
        }
        if (verb === "status") {
          return {
            configured: false,
            connected: false,
            recordingMode: "bridge",
            localGatewayUrl: null,
          };
        }
        return {};
      });

      const ctx = {
        backend: { invoke },
        events: {
          on: (event: string) => {
            const stop = () => {};
            return event === "runtime-snapshot"
              ? Object.assign(stop, { ready: Promise.resolve() })
              : stop;
          },
        },
        storage: {
          get: (_key: string, fallback: unknown) => fallback,
          set: async () => {},
        },
        fail,
        chatPlane: createChatPlaneContract(),
        nexus: {
          connect: vi.fn(async () => binding),
          retire: vi.fn(),
        },
      } as unknown as PluginContext;

      const ui = new NexusUi(ctx);
      disposers.push(() => ui.dispose());
      vi.spyOn(ui.bridgeAgents, "nodeId").mockReturnValue(LOCAL_NODE_ID);
      vi.spyOn(ui.bridgeAgents, "refresh").mockResolvedValue(undefined);
      // Let NexusUi's constructor startup refresh finish before seeding the local bridge roster.
      await Promise.resolve();
      await Promise.resolve();
      await ui.store.refreshForMount().catch(() => {});
      const parsed = parseBridgeAgentsRoster(rosterPayload)!;
      ui.store.applyBridgeRoster(
        bridgeRosterToFleet(parsed, {
          localOperatorName: "operator",
          localOperatorProject: "default",
          nodeId: LOCAL_NODE_ID,
        }),
      );

      const emit = (msg: Record<string, unknown>) => {
        act(() => {
          eventListener?.(msg);
        });
      };

      emit({ type: "status", status: options.initialStatus });
      if (options.initialSubscribed) {
        emit({
          type: "subscribed",
          daemonBootId: options.initialStatus.daemonBootId ?? "boot_local_1",
          snapshot: null,
          replay: [],
        });
      }

      return { ui, fail, gatewayCalls, transportRequests, emit };
    };

    // 0. Unretained local session and remote/node member with omitted authority must NOT defer quietly.
    const guardCheck = await makeScenario({
      initialStatus: { available: false, reason: "connecting" },
    });
    await expect(
      guardCheck.ui.bootstrapSession("worker", AUTHORITY.sessionId, true, {
        ...AUTHORITY,
        gatewayUrl: GATEWAY,
      }),
    ).rejects.toThrow();
    const guardRemote = await makeScenario({
      initialStatus: { available: false, reason: "connecting" },
    });
    const releaseRemote = guardRemote.ui.bridgeHistory.openSession("a_remote_peer", "s_remote_peer");
    await expect(
      guardRemote.ui.bootstrapSession("peer@remote-host", "s_remote_peer", false),
    ).rejects.toThrow();
    releaseRemote();

    // 1. Fresh inactive bridge -> subscribed WITH history -> loads actual history rows, zero Gateway calls.
    //    Also proves prior history errors stay intact across reconnect deferral until a read succeeds.
    let failHistoryRead = false;
    let startupHistoryReads = 0;
    let startupReplyText = "Loaded from local bridge history";
    const startup = await makeScenario({
      initialStatus: { available: false, reason: "connecting" },
      historyResponse: async () => {
        startupHistoryReads += 1;
        if (failHistoryRead) throw new Error("bridge history temporary timeout");
        return {
          sessionId: AUTHORITY.sessionId,
          agentId: AUTHORITY.agentId,
          recordingSource: "pact",
          recordingSourceVersion: 1,
          recordingSegmentId: "seg_local_1",
          livePosition: { bootId: "boot_local_1", liveSeq: 2 },
          contiguousFinishedStep: 1,
          turns: [
            {
              turnId: "turn_local_1",
              status: "completed",
              firstStep: 1,
              lastStep: 1,
              startedAt: 1700000001000,
              finalizedAt: 1700000002000,
              messages: [
                {
                  id: "msg_user_1",
                  ordinal: 0,
                  role: "user",
                  author: "operator",
                  createdAt: 1700000001000,
                  finalizedAt: 1700000001000,
                  blocks: [
                    {
                      blockId: "msg_user_1:0",
                      type: "text",
                      stepNumber: 1,
                      stepId: "st_1",
                      helperId: null,
                      callId: null,
                      finished: true,
                      truncated: false,
                      text: "Check local bridge history",
                      createdAt: 1700000001000,
                    },
                  ],
                },
                {
                  id: "msg_asst_1",
                  ordinal: 1,
                  role: "assistant",
                  author: "worker",
                  createdAt: 1700000002000,
                  finalizedAt: 1700000002000,
                  blocks: [
                    {
                      blockId: "msg_asst_1:0",
                      type: "text",
                      stepNumber: 1,
                      stepId: "st_2",
                      helperId: null,
                      callId: null,
                      finished: true,
                      truncated: false,
                      text: startupReplyText,
                      createdAt: 1700000002000,
                    },
                  ],
                },
              ],
            },
          ],
          openTurn: null,
          hasMore: false,
          nextBefore: null,
        };
      },
    });
    expect(startup.ui.store.getSnapshot().status?.gatewayUrl).toBe(GATEWAY);

    const StartupConversation = makeConversation(startup.ui);
    const startupView = render(
      <StartupConversation
        params={{ mode: "session", target: "worker", ...AUTHORITY }}
        active={true}
        updateParams={() => {}}
      />,
    );

    await waitFor(() => {
      expect(startup.ui.bridgeHistory.hasOpenSession(AUTHORITY.agentId, AUTHORITY.sessionId)).toBe(true);
    });
    expect(startup.gatewayCalls).toEqual([]);
    expect(startup.fail).not.toHaveBeenCalled();

    // Bridge finishes starting and subscribes with history capability -> loads actual rows.
    startup.emit({
      type: "status",
      status: {
        available: true,
        daemonBootId: "boot_local_1",
        capabilities: ["agents", "history", "live_wal", "send"],
      },
    });
    startup.emit({
      type: "subscribed",
      daemonBootId: "boot_local_1",
      snapshot: null,
      replay: [],
    });

    await waitFor(() => {
      expect(startupView.container.textContent).toContain("Loaded from local bridge history");
    });
    expect(startupView.container.querySelector(".lens-composer-chip-model")?.textContent).toContain(
      "Sonnet 4.6",
    );
    expect(startup.gatewayCalls).toEqual([]);
    expect(startup.fail).not.toHaveBeenCalled();

    // Prior history error is NOT cleared by reconnect deferral until a real read succeeds.
    failHistoryRead = true;
    await act(async () => {
      await startup.ui.retryBridgeSessionHistory(AUTHORITY.agentId, AUTHORITY.sessionId);
      await startup.ui
        .bootstrapSession("worker", AUTHORITY.sessionId, true, {
          ...AUTHORITY,
          gatewayUrl: GATEWAY,
        })
        .catch(() => {});
    });
    await waitFor(() => {
      expect(startupView.container.textContent).toContain("bridge history temporary timeout");
    });
    startup.emit({ type: "status", status: { available: false, reason: "reconnecting" } });
    await act(async () => {
      await startup.ui.bootstrapSession("worker", AUTHORITY.sessionId, true, {
        ...AUTHORITY,
        gatewayUrl: GATEWAY,
      });
    });
    expect(startupView.container.textContent).toContain("bridge history temporary timeout");

    // While disconnected the retained error keeps its retry disabled with reconnect feedback.
    const retryWhileDown = () =>
      Array.from(startupView.container.querySelectorAll("button")).find(
        (button) =>
          button.textContent === "Try again" ||
          button.textContent === "Reconnect to try again",
      ) as HTMLButtonElement | undefined;
    const downButton = retryWhileDown();
    expect(downButton).toBeDefined();
    expect(downButton!.disabled).toBe(true);
    expect(downButton!.textContent).toBe("Reconnect to try again");
    const readsBeforeClick = startupHistoryReads;
    fireEvent.click(downButton!);
    await act(async () => {
      await Promise.resolve();
    });
    expect(startupHistoryReads).toBe(readsBeforeClick);
    expect(startupView.container.textContent).toContain("bridge history temporary timeout");

    // Reconnect succeeds -> a real read returns distinct new text and settles ready.
    failHistoryRead = false;
    startupReplyText = "Loaded after reconnect";
    const readsBeforeReconnect = startupHistoryReads;
    startup.emit({
      type: "status",
      status: {
        available: true,
        daemonBootId: "boot_local_1",
        capabilities: ["agents", "history", "live_wal", "send"],
      },
    });
    startup.emit({
      type: "subscribed",
      daemonBootId: "boot_local_1",
      snapshot: null,
      replay: [],
    });
    await waitFor(() => {
      expect(startupHistoryReads).toBeGreaterThan(readsBeforeReconnect);
      expect(startupView.container.textContent).toContain("Loaded after reconnect");
      expect(startupView.container.textContent).not.toContain("bridge history temporary timeout");
    });
    await waitFor(() => {
      const state = startup.ui.bridgeSessionHistoryState(AUTHORITY.agentId, AUTHORITY.sessionId);
      expect(state?.status).toBe("ready");
      expect(state?.error).toBeNull();
    });
    expect(retryWhileDown()).toBeUndefined();
    expect(startup.gatewayCalls).toEqual([]);
    startupView.unmount();

    // 2a. Already subscribed WITHOUT history capability -> surfaces unavailable history immediately, zero Gateway calls.
    const subscribedWithoutHistory = await makeScenario({
      initialStatus: {
        available: true,
        daemonBootId: "boot_local_1",
        capabilities: ["agents", "live_wal"],
      },
      initialSubscribed: true,
    });
    const NoHistoryConversation = makeConversation(subscribedWithoutHistory.ui);
    const noHistoryView = render(
      <NoHistoryConversation
        params={{ mode: "session", target: "worker", ...AUTHORITY }}
        active={true}
        updateParams={() => {}}
      />,
    );
    await waitFor(() => {
      expect(noHistoryView.container.textContent).toContain(
        "Local Nexus does not advertise bridge chat history yet.",
      );
    });
    expect(noHistoryView.container.querySelector("[data-lens-opening-pending]")).toBeNull();
    expect(subscribedWithoutHistory.gatewayCalls).toEqual([]);
    noHistoryView.unmount();

    // 2b. Deferred while starting, then subscribed arrives WITHOUT history capability -> surfaces error, zero Gateway calls.
    const lateWithoutHistory = await makeScenario({
      initialStatus: { available: false, reason: "connecting" },
    });
    const LateNoHistoryConversation = makeConversation(lateWithoutHistory.ui);
    const lateNoHistoryView = render(
      <LateNoHistoryConversation
        params={{ mode: "session", target: "worker", ...AUTHORITY }}
        active={true}
        updateParams={() => {}}
      />,
    );
    await waitFor(() => {
      expect(
        lateWithoutHistory.ui.bridgeHistory.hasOpenSession(AUTHORITY.agentId, AUTHORITY.sessionId),
      ).toBe(true);
    });
    expect(lateWithoutHistory.gatewayCalls).toEqual([]);
    expect(lateWithoutHistory.fail).not.toHaveBeenCalled();

    lateWithoutHistory.emit({
      type: "status",
      status: {
        available: true,
        daemonBootId: "boot_local_1",
        capabilities: ["agents", "live_wal"],
      },
    });
    lateWithoutHistory.emit({
      type: "subscribed",
      daemonBootId: "boot_local_1",
      snapshot: null,
      replay: [],
    });
    await waitFor(() => {
      expect(lateNoHistoryView.container.textContent).toContain(
        "Local Nexus does not advertise bridge chat history yet.",
      );
    });
    expect(lateNoHistoryView.container.querySelector("[data-lens-opening-pending]")).toBeNull();
    expect(lateWithoutHistory.gatewayCalls).toEqual([]);
    lateNoHistoryView.unmount();

    // 3a. Already terminal unavailable status (bundle_missing_bridge_live) -> surfaces error immediately,
    //     no pending opening, zero Gateway calls.
    const terminalAtStart = await makeScenario({
      initialStatus: { available: false, reason: "bundle_missing_bridge_live" },
    });
    const TerminalStartConversation = makeConversation(terminalAtStart.ui);
    const terminalStartView = render(
      <TerminalStartConversation
        params={{ mode: "session", target: "worker", ...AUTHORITY }}
        active={true}
        updateParams={() => {}}
      />,
    );
    await waitFor(() => {
      expect(terminalStartView.container.textContent).toContain(
        "Local Nexus does not advertise bridge chat history yet.",
      );
    });
    expect(terminalStartView.container.querySelector("[data-lens-opening-pending]")).toBeNull();
    expect(terminalAtStart.gatewayCalls).toEqual([]);
    terminalStartView.unmount();

    // 3b. Deferred while connecting, then later terminal status (bundle_missing_bridge_live) arrives ->
    //     fails deferred lane with visible error, no pending opening, zero Gateway calls.
    const terminalAfterDefer = await makeScenario({
      initialStatus: { available: false, reason: "connecting" },
    });
    const TerminalLaterConversation = makeConversation(terminalAfterDefer.ui);
    const terminalLaterView = render(
      <TerminalLaterConversation
        params={{ mode: "session", target: "worker", ...AUTHORITY }}
        active={true}
        updateParams={() => {}}
      />,
    );
    await waitFor(() => {
      expect(
        terminalAfterDefer.ui.bridgeHistory.hasOpenSession(AUTHORITY.agentId, AUTHORITY.sessionId),
      ).toBe(true);
    });
    expect(terminalAfterDefer.gatewayCalls).toEqual([]);
    expect(terminalAfterDefer.fail).not.toHaveBeenCalled();

    terminalAfterDefer.emit({
      type: "status",
      status: { available: false, reason: "bundle_missing_bridge_live" },
    });
    await waitFor(() => {
      expect(terminalLaterView.container.textContent).toContain(
        "Local Nexus does not advertise bridge chat history yet.",
      );
    });
    expect(terminalLaterView.container.querySelector("[data-lens-opening-pending]")).toBeNull();
    expect(terminalAfterDefer.gatewayCalls).toEqual([]);
    terminalLaterView.unmount();
  });

  it("honors Agents off, rejects discovery-only or mismatched-node bindings, fences held connect across unsubscribe/retry, and discards delayed rosters behind live snapshots", async () => {
    const LOCAL_NODE_ID = "node_local_host";
    const makeCtxAndUi = (options: {
      connect: () => Promise<ObjectBinding>;
    }) => {
      const ctx = {
        backend: {
          invoke: vi.fn(async () => ({
            configured: true,
            connected: true,
            recordingMode: "bridge",
            gatewayUrl: GATEWAY,
            localGatewayUrl: GATEWAY,
            nodeId: LOCAL_NODE_ID,
            sourceGeneration: "gen-1",
          })),
        },
        events: {
          on: (event: string) => {
            const stop = () => {};
            return event === "runtime-snapshot"
              ? Object.assign(stop, { ready: Promise.resolve() })
              : stop;
          },
        },
        storage: { get: (_k: string, fb: unknown) => fb, set: async () => {} },
        fail: vi.fn(),
        chatPlane: createChatPlaneContract(),
        nexus: { connect: options.connect, retire: vi.fn() },
      } as unknown as PluginContext;
      const ui = new NexusUi(ctx);
      disposers.push(() => ui.dispose());
      return { ctx, ui };
    };

    const seedStatus = (
      ui: NexusUi,
      overrides: Record<string, unknown> = {},
      snapOverrides: Record<string, unknown> = {},
    ) => {
      const store = ui.store as unknown as {
        snapshot: Record<string, unknown>;
        listeners: Set<() => void>;
      };
      store.snapshot = {
        ...store.snapshot,
        loading: false,
        gatewayOffline: false,
        statusRetryPending: false,
        runtimesAuthoritative: false,
        sourceEpoch: 1,
        members: [
          {
            agentId: AUTHORITY.agentId,
            sessionId: AUTHORITY.sessionId,
            name: "worker",
            agent: "claude",
            presence: "online",
          },
        ],
        runtimes: [],
        status: {
          configured: true,
          connected: true,
          recordingMode: "bridge",
          gatewayUrl: GATEWAY,
          localGatewayUrl: GATEWAY,
          nodeId: LOCAL_NODE_ID,
          sourceGeneration: "gen-1",
          ...overrides,
        },
        ...snapOverrides,
      };
      for (const listener of store.listeners) listener();
    };

    const makeSdkBinding = (
      nodeId: string,
      onWrite: (call: Record<string, unknown>) => Promise<Record<string, unknown>> | Record<string, unknown>,
    ): ObjectBinding =>
      ({
        daemonBootId: "boot_local_1",
        nodeId,
        capabilities: ["send", "operator_proof"],
        signal: new AbortController().signal,
        current: () => true,
        observe: () => () => {},
        transport: {
          async write(bytes: Uint8Array) {
            const call = JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
            const reply = await onWrite(call);
            return new TextEncoder().encode(JSON.stringify(reply));
          },
        },
      }) as ObjectBinding;

    // 1. Agents off -> usesLocalAgentSdk is false even on bridge://local or matching local node.
    {
      setBridgeFeatureEnabled("agents", false);
      const { ui } = makeCtxAndUi({
        connect: vi.fn(async () => makeSdkBinding(LOCAL_NODE_ID, () => ({ ok: true }))),
      });
      vi.spyOn(ui.bridgeAgents, "nodeId").mockReturnValue(LOCAL_NODE_ID);
      seedStatus(ui, { gatewayUrl: "bridge://local" });
      expect(ui.usesLocalAgentSdk("bridge://local", AUTHORITY.agentId)).toBe(false);
      seedStatus(ui, { gatewayUrl: GATEWAY, localGatewayUrl: GATEWAY, nodeId: LOCAL_NODE_ID });
      expect(ui.usesLocalAgentSdk(GATEWAY, AUTHORITY.agentId)).toBe(false);
    }

    // 2. Discovery alone without selected authority or matching nodeId -> false.
    {
      setBridgeFeatureEnabled("agents", true);
      const { ui } = makeCtxAndUi({
        connect: vi.fn(async () => makeSdkBinding(LOCAL_NODE_ID, () => ({ ok: true }))),
      });
      vi.spyOn(ui.bridgeAgents, "nodeId").mockReturnValue(LOCAL_NODE_ID);
      // Remote gateway selected while localGatewayUrl happens to be discovered:
      seedStatus(ui, {
        recordingMode: "gateway",
        gatewayUrl: "https://remote.example:4100",
        localGatewayUrl: GATEWAY,
        nodeId: "node_remote",
      });
      expect(ui.usesLocalAgentSdk(GATEWAY, AUTHORITY.agentId)).toBe(false);
      // Local URL selected without matching nodeId (e.g. unverified tunnel):
      seedStatus(ui, {
        recordingMode: "gateway",
        gatewayUrl: GATEWAY,
        localGatewayUrl: GATEWAY,
        nodeId: null,
      });
      expect(ui.usesLocalAgentSdk(GATEWAY, AUTHORITY.agentId)).toBe(false);
    }

    // 3. Held connect + unsubscribe/retire OR unsubscribe+statusRetryPending -> zero Agent.list reads.
    for (const reason of ["retire", "unsubscribe_and_retry"] as const) {
      setBridgeFeatureEnabled("agents", true);
      let resolveConnect!: (b: ObjectBinding) => void;
      const writes: Array<Record<string, unknown>> = [];
      const { ctx, ui } = makeCtxAndUi({
        connect: () => new Promise<ObjectBinding>((resolve) => { resolveConnect = resolve; }),
      });
      vi.spyOn(ui.bridgeAgents, "isActive").mockReturnValue(false);
      vi.spyOn(ui.bridgeAgents, "nodeId").mockReturnValue(LOCAL_NODE_ID);
      seedStatus(ui);

      const events: unknown[] = [];
      const release = acquireRuntimeWatch(
        ctx,
        { gatewayUrl: GATEWAY, agentId: AUTHORITY.agentId },
        1,
        {
          binding: { gatewayUrl: GATEWAY, agentId: AUTHORITY.agentId, runtimeId: AUTHORITY.sessionId },
          onSeed: () => {},
          onEvent: (ev) => events.push(ev),
          onRestart: () => {},
          onFailed: () => {},
        },
      );
      expect(release).not.toBeNull();
      release!();
      if (reason === "retire") {
        retireIdleRuntimeWatchesForTests(ctx);
      } else {
        seedStatus(ui, {}, { statusRetryPending: true });
      }
      resolveConnect(
        makeSdkBinding(LOCAL_NODE_ID, (call) => {
          writes.push(call);
          return { ok: true };
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
      expect(writes).toHaveLength(0);
      retireIdleRuntimeWatchesForTests(ctx);
    }

    // 4. Wrong node on binding -> zero Agent.list calls, watch reports unavailable.
    {
      setBridgeFeatureEnabled("agents", true);
      const writes: Array<Record<string, unknown>> = [];
      const { ctx, ui } = makeCtxAndUi({
        connect: async () =>
          makeSdkBinding("node_wrong_host", (call) => {
            writes.push(call);
            return { ok: true };
          }),
      });
      vi.spyOn(ui.bridgeAgents, "isActive").mockReturnValue(false);
      vi.spyOn(ui.bridgeAgents, "nodeId").mockReturnValue(LOCAL_NODE_ID);
      seedStatus(ui);

      const frames: unknown[] = [];
      const release = acquireRuntimeWatch(
        ctx,
        { gatewayUrl: GATEWAY, agentId: AUTHORITY.agentId },
        1,
        {
          binding: { gatewayUrl: GATEWAY, agentId: AUTHORITY.agentId, runtimeId: AUTHORITY.sessionId },
          onSeed: () => {},
          onEvent: (ev) => frames.push(ev),
          onRestart: () => {},
          onFailed: () => {},
        },
      );
      await waitFor(() => {
        expect(
          frames.some(
            (ev) =>
              (ev as { frame?: { t?: string } })?.frame?.t === "runtime.unavailable",
          ),
        ).toBe(true);
      });
      expect(writes).toHaveLength(0);
      release?.();
    }

    // 5. Delayed Agent.list response behind a newer live store snapshot is discarded.
    {
      setBridgeFeatureEnabled("agents", true);
      let resolveRoster!: (payload: Record<string, unknown>) => void;
      const { ctx, ui } = makeCtxAndUi({
        connect: async () =>
          makeSdkBinding(LOCAL_NODE_ID, (call) => {
            if (call.method === "agents.roster") {
              return new Promise<Record<string, unknown>>((resolve) => {
                resolveRoster = resolve;
              });
            }
            return { ok: true };
          }),
      });
      vi.spyOn(ui.bridgeAgents, "isActive").mockReturnValue(false);
      vi.spyOn(ui.bridgeAgents, "nodeId").mockReturnValue(LOCAL_NODE_ID);
      seedStatus(ui);

      let latestSeed: RuntimeSnapshotState | undefined;
      const seenFrames: Array<{ t?: string; runtimes?: Array<{ modelReport?: { reportRevision?: number } }> }> = [];
      const release = acquireRuntimeWatch(
        ctx,
        { gatewayUrl: GATEWAY, agentId: AUTHORITY.agentId },
        1,
        {
          binding: { gatewayUrl: GATEWAY, agentId: AUTHORITY.agentId, runtimeId: AUTHORITY.sessionId },
          onSeed: (s) => { latestSeed = s; },
          onEvent: (ev) => {
            const frame = (ev as { frame?: { t?: string; runtimes?: Array<{ modelReport?: { reportRevision?: number } }> } })?.frame;
            if (frame) seenFrames.push(frame);
          },
          onRestart: () => {},
          onFailed: () => {},
        },
      );
      expect(latestSeed).toBeDefined();
      await waitFor(() => expect(resolveRoster).toBeTypeOf("function"));

      // Newer live store snapshot arrives with revision 2 before delayed Agent.list resolves.
      seedStatus(
        ui,
        {},
        {
          runtimesAuthoritative: true,
          runtimes: [makeRuntimeRow("claude-opus-4-6", 2, 200)],
        },
      );
      expect(seenFrames).toHaveLength(1);
      expect(seenFrames[0]?.runtimes?.[0]?.modelReport?.reportRevision).toBe(2);

      // Now delayed stale Agent.list (revision 1) resolves -> must be discarded!
      resolveRoster({
        daemonBootId: "boot_local_1",
        nodeId: LOCAL_NODE_ID,
        livePosition: { bootId: "boot_local_1", liveSeq: 1 },
        agents: [
          {
            agentId: AUTHORITY.agentId,
            sessionId: AUTHORITY.sessionId,
            name: "worker",
            harness: "claude",
            mode: "headless",
            computer: "local",
            project: "default",
            presence: "online",
            active: true,
            startedAt: 10,
            stoppedAt: null,
            modelReport: makeModelReport("claude-sonnet-4-6", 1, 100),
          },
        ],
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(seenFrames).toHaveLength(1);
      expect(seenFrames[0]?.runtimes?.[0]?.modelReport?.reportRevision).toBe(2);
      release?.();
    }
  });
});
