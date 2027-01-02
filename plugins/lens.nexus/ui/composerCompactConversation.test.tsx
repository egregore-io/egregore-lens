// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { registerChatRowRenderer } from "@/ui/features/chat/rendering/chatRenderRegistry";
import {
  CompactionTranscriptMarker,
  NEXUS_COMPACTION_KIND,
} from "./components/CompactionTranscriptMarker";
import { makeConversation } from "./components/Conversation";
import { compactLane } from "./composerCompact";
import type { PluginContext } from "./plugin-api";
import { NexusUi, type NexusCommandCatalog } from "./runtime";
import { COMPACTION_STALE_TIMEOUT_MS, type NexusSessionStreamMutation } from "./sessionStreamStore";

vi.mock("@/stores/ai/providers", () => ({
  useProviderPort: () => ({ listProviders: async () => ({ groups: [] }) }),
}));

const gateway = "http://127.0.0.1:7777";
const ids = { agentId: "a_one", sessionId: "s_one" };
const authority = { ...ids, gatewayUrl: gateway };
const selectors = { name: "one", ...ids, expectedGatewayUrl: gateway };
const note = "/compact keep the release plan";
const manualEpisode = { operationId: "cmp_one", source: "claude-hook", trigger: "manual" } as const;
const disposers: Array<() => void> = [];

it.each(["refusal", "duplicate"] as const)("review: early manual episode is provisional pending own bare RPC (%s)", async (scenario) => {
  let release!: () => void;
  const compactAck = new Promise<void>((done) => { release = done; });
  const reason = "unauthorized: command rejected before execution";
  const { apply, send, calls, input } = await mountLane({
    compactAck, compactError: scenario === "refusal" ? reason : undefined,
  });
  send("/compact");
  await waitFor(() => expect(calls("compact")).toHaveLength(1));
  apply({ op: "compaction_state", state: "active", compaction: { ...manualEpisode, phase: "started" } });
  apply({ op: "compaction_state", state: "completed", compaction: { ...manualEpisode, phase: "ended" } });
  if (scenario === "duplicate") {
    send("/compact");
    await act(async () => {});
    const beforeReply = calls("compact").length;
    await act(async () => { release(); await compactAck; });
    expect(beforeReply).toBe(1);
  } else {
    await act(async () => { release(); await compactAck; });
    expect(screen.queryByText("Could not compact")?.closest("[title]")?.getAttribute("title")).toBe(reason);
    expect(input.value).toBe("/compact");
  }
});

it("review: completed bare compact before its successful RPC reply does not lock the lane", async () => {
  let release!: () => void;
  const compactAck = new Promise<void>((done) => { release = done; });
  const { calls, send, apply } = await mountLane({ compactAck });
  send("/compact");
  await waitFor(() => expect(calls("compact")).toHaveLength(1));
  apply({ op: "compaction_state", state: "active", compaction: { ...manualEpisode, phase: "started" } });
  apply({ op: "compaction_state", state: "completed", compaction: { ...manualEpisode, phase: "ended" } });
  await act(async () => { release(); await compactAck; });
  send("/compact");
  await waitFor(() => expect(calls("compact")).toHaveLength(2), {timeout: 300});
});

it.each([undefined, "Command rejected before execution"])("settles an early bare episode refusal after the RPC reply (%s)", async (compactError) => {
  let release!: () => void;
  const compactAck = new Promise<void>((done) => { release = done; });
  const detail = "Not enough messages to compact.";
  const { apply, send, calls, input } = await mountLane({ compactAck, compactError });
  send("/compact");
  await waitFor(() => expect(calls("compact")).toHaveLength(1));
  apply({ op: "compaction_state", state: "active", compaction: { ...manualEpisode, phase: "started" } });
  apply({ op: "compaction_state", state: "cleared", reason: "cleared", detail,
    compaction: { ...manualEpisode, phase: "cleared" } });
  expect(screen.queryByText("Could not compact")).toBeNull();
  expect(input.value).toBe("");

  await act(async () => { release(); await compactAck; });
  const failedCue = screen.getByText("Could not compact").closest("[title]");
  expect(failedCue?.getAttribute("title")).toBe(compactError ?? detail);
  expect(failedCue?.hasAttribute("data-aux-notice-strip")).toBe(true);
  expect(failedCue?.getAttribute("data-tone")).toBe("danger");
  expect(input.value).toBe("/compact");
  fireEvent.click(screen.getByRole("button", { name: "Send it again" }));
  await waitFor(() => expect(calls("compact")).toHaveLength(2));
});

it("renders uncertain unconfirmed state preserving clientCommandId with no Retry button or fresh-ID resend after lost reply", async () => {
  const { send, calls, input } = await mountLane({
    compactPoll: async (verb) => {
      if (verb === "compact") {
        return { ok: true, status: "pending", clientCommandId: "cc_write_1", timeoutMs: 125000 };
      }
      return {
        ok: false,
        status: "uncertain",
        clientCommandId: "cc_write_1",
        timeoutMs: 125000,
        error: "nexus command /compact: observe websocket disconnected for one",
      };
    },
  });
  send("/compact");
  const stripLabel = await screen.findByText("Compact status unconfirmed");
  const strip = stripLabel.closest("[data-aux-notice-strip]");
  expect(strip?.getAttribute("data-tone")).toBe("warn");
  expect(strip?.hasAttribute("data-uncertain")).toBe(true);
  expect(strip?.getAttribute("data-client-command-id")).toBe("cc_write_1");
  expect(strip?.getAttribute("title")).toBe("observe websocket disconnected for one");
  expect(screen.queryByText("Could not compact")).toBeNull();
  expect(screen.queryByRole("button", { name: "Send it again" })).toBeNull();
  expect(input.value).toBe("");
  expect(calls("compact")).toHaveLength(1);

  // Attempting to submit /compact again must not issue a fresh-ID resend or show Retry.
  send("/compact");
  await act(async () => {});
  expect(calls("compact")).toHaveLength(1);
  expect(screen.queryByRole("button", { name: "Send it again" })).toBeNull();
  expect(screen.getByText("Compact status unconfirmed")).toBeTruthy();
});

it("review: a remote clock behind the renderer cannot strand an admitted compact", async () => {
  const { apply, calls, send } = await mountLane();
  send("/compact");
  await waitFor(() => expect(calls("compact")).toHaveLength(1));
  await act(async () => {});
  const episode = { ...manualEpisode, startedAt: Date.now() - 5000 };
  apply({ op: "compaction_state", state: "active", compaction: { ...episode, phase: "started" } });
  apply({ op: "compaction_state", state: "completed", compaction: { ...episode, phase: "ended" } });
  send("/compact");
  await waitFor(() => expect(calls("compact")).toHaveLength(2), {timeout: 300});
});

it("does not claim a manual start already buffered when bare compact is dispatched", async () => {
  const { emit, send, calls } = await mountLane();
  emit({ op: "compaction_state", state: "active", compaction: { ...manualEpisode, phase: "started" } });
  emit({ op: "compaction_state", state: "completed", compaction: { ...manualEpisode, phase: "ended" } });
  send("/compact");
  expect(calls("compact")).toHaveLength(1);
  await screen.findByText("Context compacted");
  expect(screen.getByText("Compacting one…")).toBeTruthy();
  const own = { ...manualEpisode, operationId: "after-dispatch" };
  emit({ op: "compaction_state", state: "active", compaction: { ...own, phase: "started" } });
  emit({ op: "compaction_state", state: "completed", compaction: { ...own, phase: "ended" } });
  await waitFor(() => expect(screen.queryByText("Compacting one…")).toBeNull());
  send("/compact");
  expect(calls("compact")).toHaveLength(2);
});

it("restores the draft when a keyed refusal is the first event after disconnect", async () => {
  const { apply, calls, send, input } = await mountLane();
  send(note);
  await waitFor(() => expect(calls("prompt")).toHaveLength(1));
  apply({ op: "compaction_state", state: "active", compaction: { ...manualEpisode, phase: "started" } });
  apply({ op: "compaction_state", state: "cleared", reason: "disconnect" });
  apply({ op: "compaction_state", state: "cleared", reason: "cleared", detail: "Separate refusal",
    compaction: { ...manualEpisode, source: "other-source", phase: "cleared" } });
  expect(screen.queryByText("Could not compact")).toBeNull();
  apply({ op: "compaction_state", state: "cleared", reason: "cleared", detail: "Not enough messages",
    compaction: { ...manualEpisode, phase: "cleared" } });
  expect(screen.getByText("Could not compact").closest("[title]")?.getAttribute("title")).toBe("Not enough messages");
  expect(input.value).toBe(note);
});

it("review: same owned episode recovered after disconnect still reports its keyed refusal", async () => {
  const { apply, calls, send, input } = await mountLane();
  send(note);
  await waitFor(() => expect(calls("prompt")).toHaveLength(1));
  const compaction = { ...manualEpisode, phase: "started" as const };
  apply({ op: "compaction_state", state: "active", compaction });
  apply({ op: "compaction_state", state: "cleared", reason: "disconnect" });
  apply({ op: "compaction_state", state: "active", compactionStartObserved: false, compaction });
  apply({ op: "compaction_state", state: "cleared", reason: "cleared", detail: "Not enough messages" });
  expect(screen.queryByText("Could not compact")).toBeTruthy();
  expect(input.value).toBe(note);
});

it("review: terminal refusal preceding separate manual start survives one React batch", async () => {
  const { apply, calls, send, input } = await mountLane();
  send(note);
  await waitFor(() => expect(calls("prompt")).toHaveLength(1));
  const clientMessageId = calls("prompt")[0]?.clientMessageId as string;
  act(() => {
    apply({ op: "queue_transition", runtimeSessionId: ids.sessionId, correlationCurrent: true,
      command: { commandId: "c_prompt", clientMessageId, sessionId: ids.sessionId, text: note,
        state: "failed", error: "Native refused before compaction", createdAt: 1, revision: 2,
        sequence: 2, correlationOwned: true } });
    apply({ op: "compaction_state", state: "active",
      compaction: { ...manualEpisode, operationId: "separate-terminal-operation", phase: "started" } });
  });
  expect(screen.queryByText("Could not compact")).toBeTruthy();
  expect(input.value).toBe(note);
});

it.each([
  { acknowledged: false, trigger: "manual", recovered: false, description: "a manual start without an admitted prompt" },
  { acknowledged: true, trigger: undefined, recovered: false, description: "a triggerless start" },
  { acknowledged: true, trigger: "manual", recovered: true, description: "an unknown recovered operation" },
] as const)("leaves $description independent of the request", async ({ acknowledged, trigger, recovered }) => {
  const { apply, calls, send, input } = await mountLane({ acknowledgePrompt: acknowledged });
  send(note);
  await waitFor(() => expect(calls("prompt")).toHaveLength(1));
  const clientMessageId = calls("prompt")[0]?.clientMessageId as string;
  const compaction = { ...manualEpisode, trigger, phase: "started" as const };
  apply({ op: "compaction_state", state: "active", compaction,
    compactionStartObserved: !recovered });
  apply({ op: "compaction_state", state: "completed", compaction: { ...compaction, phase: "ended" } });
  expect(screen.getByText("Compacting one…")).toBeTruthy();
  apply({ op: "queue_transition", runtimeSessionId: ids.sessionId, correlationCurrent: true,
    command: { commandId: "c_prompt", clientMessageId, sessionId: ids.sessionId, text: note,
      state: "failed", error: "Native refused the prompt", createdAt: 1, revision: 2,
      sequence: 2, correlationOwned: true } });
  expect(screen.getByText("Could not compact").closest("[title]")?.getAttribute("title")).toBe("Native refused the prompt");
  expect(input.value).toBe(note);
});

it("retains an owned episode across a gap and ignores a recovered episode from a different source", async () => {
  const { apply, calls, send, input } = await mountLane();
  send(note);
  await waitFor(() => expect(calls("prompt")).toHaveLength(1));
  const compaction = { ...manualEpisode, phase: "started" as const };
  apply({ op: "compaction_state", state: "active", compaction });
  apply({ op: "compaction_state", state: "cleared", reason: "disconnect" });
  apply({ op: "compaction_state", state: "active", compactionStartObserved: false,
    compaction: { ...compaction, source: "other-source" } });
  apply({ op: "compaction_state", state: "cleared", reason: "cleared", detail: "Separate refusal" });
  expect(screen.queryByText("Could not compact")).toBeNull();
  expect(input.value).toBe("");
  apply({ op: "compaction_state", state: "active", compactionStartObserved: false, compaction });
  apply({ op: "compaction_state", state: "cleared", reason: "cleared", detail: "Own refusal" });
  expect(screen.getByText("Could not compact").closest("[title]")?.getAttribute("title")).toBe("Own refusal");
  expect(input.value).toBe(note);
});

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
});

afterEach(() => {
  cleanup();
  for (const dispose of disposers.splice(0)) dispose();
  vi.unstubAllGlobals();
});

async function mountLane({ harness = "claude", transport = "pty", compactError, compactAck, compactPoll, onCompactAccepted, lateCatalog = false, acknowledgePrompt = true, runtimeStream = false, ownerNode, loginAck }: {
  compactAck?: Promise<void>;
  compactPoll?: (verb: "compact" | "compact_status", args?: Record<string, unknown>) => Promise<unknown> | unknown;
  onCompactAccepted?: () => void;
  harness?: string;
  transport?: string;
  compactError?: string;
  lateCatalog?: boolean;
  acknowledgePrompt?: boolean;
  runtimeStream?: boolean;
  ownerNode?: string;
  loginAck?: Promise<void>;
} = {}) {
  const target = ownerNode ? `one@${ownerNode}` : "one";
  const laneAuthority = ownerNode ? { ...authority, node: ownerNode } : authority;
  const locality = ownerNode ? { remote: true, node: ownerNode } : {};
  const catalog: NexusCommandCatalog = {
    harness,
    catalogVersion: "test-v1",
    commands: [
      { name: "compact", class: "harness", invocation: "structured", args: [{ name: "note", type: "string" }] },
      { name: "clear", class: "harness", invocation: "structured", args: [] },
    ],
  };
  let releaseCatalog = () => {};
  const deferredCatalog = new Promise<NexusCommandCatalog>((resolve) => {
    releaseCatalog = () => resolve(catalog);
  });
  let connectedGateway = gateway;
  let sourceGeneration: string | undefined;
  let localOperatorName: string | undefined;
  let compactFailure = compactError;
  const refusedByCid = new Map<string, string>();
  let memberPublished = true;
  let currentRuntimes: Array<Record<string, unknown>> = [
    { agentId: ids.agentId, runtimeId: ids.sessionId, active: true, harness, transport, presence: "online", ...locality },
  ];
  let onStream: ((mutation: NexusSessionStreamMutation) => void) | undefined;
  const runtimeSnapshotListeners = new Set<(event: unknown) => void>();
  const invoke = vi.fn(async (verb: string, args?: Record<string, unknown>) => {
    switch (verb) {
      case "status": return {
        configured: true,
        connected: true,
        gatewayUrl: connectedGateway,
        writeAuthenticated: true,
        recordingMode: "gateway",
        sourceGeneration,
        ...(localOperatorName ? { localOperatorName } : {}),
      };
      case "members": return { members: memberPublished ? [{ name: target, ...ids, agent: harness, presence: "online", ...locality }] : [] };
      case "runtimes": return { runtimes: currentRuntimes };
      case "threads": return { threads: [] };
      case "links_list": return { node: "desktop", links: ownerNode ? [{
        node: ownerNode, direction: "outbound", mode: "owner", generation: 1,
        status: "connected", rosterSynced: true, rosterRevision: 1,
        remoteAgentCount: 1, createdAt: 1000, updatedAt: 2000,
      }] : [] };
      case "observe_tail": return { events: [], turnActive: false };
      case "session_transcript": return { events: [] };
      case "queue_snapshot": return { target, sessionId: ids.sessionId, commands: [], seq: 0, revision: 0 };
      case "commands": return lateCatalog ? deferredCatalog : catalog;
      case "runtime_watch":
      case "runtime_unwatch":
        return { ok: true };
      case "login":
        await loginAck;
        throw new Error("Fixture sign-in refused");
      case "compact": {
        if (compactPoll) return await compactPoll("compact", args);
        if (compactAck) await compactAck;
        const error = compactFailure;
        compactFailure = undefined;
        if (error) {
          const cid = typeof args?.clientCommandId === "string" ? args.clientCommandId : "";
          if (cid) refusedByCid.set(cid, error);
          throw new Error(error);
        }
        onCompactAccepted?.();
        return { ok: true };
      }
      case "compact_status": {
        if (compactPoll) return await compactPoll("compact_status", args);
        const cid = typeof args?.clientCommandId === "string" ? args.clientCommandId : "";
        const refusedError = cid ? refusedByCid.get(cid) : undefined;
        if (refusedError) {
          return { ok: false, status: "refused", clientCommandId: cid, error: refusedError };
        }
        return { ok: true, status: "done" };
      }
      case "prompt": return {
        disposition: acknowledgePrompt ? "acknowledged" : "ack_pending_uncertain",
        sessionId: ids.sessionId,
        clientMessageId: args?.clientMessageId,
        ...(acknowledgePrompt ? { receipt: {
          commandId: "c_prompt", clientMessageId: args?.clientMessageId, sessionId: ids.sessionId,
          state: "queued", seq: 1, revision: 1,
        } } : {}),
      };
      default: return {};
    }
  });
  const ctx = {
    backend: { invoke },
    events: { on: (stream: string, listener: (mutation: NexusSessionStreamMutation) => void) => {
      if (stream === "session-stream") onStream = listener;
      if (runtimeStream && stream === "runtime-snapshot") {
        const handler = listener as unknown as (event: unknown) => void;
        runtimeSnapshotListeners.add(handler);
        const stop = () => { runtimeSnapshotListeners.delete(handler); };
        return Object.assign(stop, { ready: Promise.resolve() });
      }
      return () => {};
    } },
    nav: { openSurface: vi.fn() },
    storage: { get: (_key: string, fallback: unknown) => fallback, set: async () => {} },
    fail: vi.fn(),
    chatPlane: createChatPlaneContract(),
  } as unknown as PluginContext;
  const ui = new NexusUi(ctx);
  disposers.push(() => ui.dispose());
  await ui.store.refresh();
  if (ownerNode) await waitFor(() => expect(ui.isOwnerRemoteNode(ownerNode)).toBe(true));
  const Conversation = makeConversation(ui);
  const view = () => render(<Conversation active params={{ mode: "session", target, ...laneAuthority }} updateParams={() => {}} />);
  const handle = view();
  await act(async () => {});
  const input = screen.getByRole<HTMLTextAreaElement>("textbox");
  const calls = (verb: string) => invoke.mock.calls.filter(([name]) => name === verb).map(([, args]) => args);
  const key = ui.sessionLaneKey(target, laneAuthority);
  const apply = (mutation: Omit<Parameters<typeof ui.sessionStream.apply>[0], "session" | "laneKey">) =>
    act(() => ui.sessionStream.apply({ ...mutation, session: target, laneKey: key }));
  const emit = (mutation: Omit<NexusSessionStreamMutation, "session" | "laneKey">) =>
    onStream?.({ ...mutation, session: target, gateway, agentId: ids.agentId, runtimeSessionId: ids.sessionId });
  const emitRuntime = (event: unknown) =>
    act(() => {
      for (const listener of runtimeSnapshotListeners) listener(event);
    });
  const setRuntimes = async (next: Array<Record<string, unknown>>) => {
    currentRuntimes = next;
    await act(async () => {
      await ui.store.refresh();
    });
  };
  const type = (value: string) => fireEvent.change(input, { target: { value } });
  const send = (text: string) => {
    type(text);
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
  };
  const switchGateway = (nextGateway: string) => act(async () => {
    connectedGateway = nextGateway;
    await ui.store.refresh();
  });
  const switchSource = (nextGeneration: string, nextOperator?: string) => act(async () => {
    sourceGeneration = nextGeneration;
    if (nextOperator !== undefined) localOperatorName = nextOperator;
    ui.store.noteAuthorityChange();
    await ui.store.refresh();
  });
  const setMemberPublished = (published: boolean) => act(async () => {
    memberPublished = published;
    await ui.store.refresh();
  });
  return { ui, key, input, calls, apply, emit, emitRuntime, setRuntimes, type, send, releaseCatalog, switchGateway, switchSource, setMemberPublished, handle, view };
}

it("replacing the pane cannot arm the same lane twice before one turn end", async () => {
  const { apply, calls, send, handle, view } = await mountLane();
  apply({ op: "turn_active", turnActive: true });
  send("/compact");
  expect(await screen.findByText("Compact waits until one has finished")).toBeTruthy();
  handle.unmount();
  await act(async () => {});
  view();
  await act(async () => {});
  // If the new pane read a tail corrected to idle, reassert the same ongoing turn.
  apply({ op: "turn_active", turnActive: true });
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "/compact" } });
  fireEvent.click(screen.getByRole("button", { name: "Send" }));
  expect(calls("compact")).toHaveLength(0);
  apply({ op: "turn_active", turnActive: false, turnEndObserved: true });
  await act(async () => {});
  expect(calls("compact")).toHaveLength(1);
});

it("an intervening status read cannot swallow the live end of the held native turn", async () => {
  const { apply, calls, send } = await mountLane();
  const observe = (state: "nativeOpen" | "verifiedIdle", revision: number, read?: boolean) => apply({
    op: "queue_snapshot", runtimeSessionId: ids.sessionId, observationReadCurrent: read,
    observation: { sessionId: ids.sessionId, state, owner: "boot", revision, steerCapability: "none" },
  });
  observe("nativeOpen", 1);
  send("/compact");
  expect(await screen.findByText("Compact waits until one has finished")).toBeTruthy();
  observe("verifiedIdle", 2, true);
  await act(async () => {});
  expect(calls("compact")).toHaveLength(0);
  observe("verifiedIdle", 2);
  await act(async () => {});
  expect(calls("compact")).toHaveLength(1);
  observe("verifiedIdle", 2);
  await act(async () => {});
  expect(calls("compact")).toHaveLength(1);
});

it.each(["unknown", "unavailable"] as const)("review: a newer %s observation fences prior live idle at release", async (lost) => {
  const { apply, calls, send } = await mountLane();
  const observe = (state: "nativeOpen" | "verifiedIdle" | typeof lost, revision: number, read?: boolean) => apply({
    op: "queue_snapshot", runtimeSessionId: ids.sessionId, observationReadCurrent: read,
    observation: { sessionId: ids.sessionId, state, owner: "boot", revision, steerCapability: "none" },
  });
  observe("nativeOpen", 1);
  apply({ op: "compaction_state", state: "active",
    compaction: { operationId: "automatic", phase: "started", source: "claude", trigger: "auto" } });
  send("/compact");
  expect(await screen.findByText("Compact waits until one has finished")).toBeTruthy();
  observe("verifiedIdle", 2);
  observe(lost, 3, true);
  apply({ op: "compaction_state", state: "cleared", reason: "cancelled" });
  await act(async () => {});
  expect(calls("compact")).toHaveLength(0);
  observe("verifiedIdle", 2);
  await act(async () => {});
  expect(calls("compact")).toHaveLength(0);
  observe("verifiedIdle", 4);
  await act(async () => {});
  expect(calls("compact")).toHaveLength(1);
});

it.each([
  ["nativeOpen", true, "cancelled"],
  ["unknown", undefined, "disconnect"],
] as const)("keeps a %s veto after a later idle read", async (state, read, reason) => {
  const { apply, calls, send } = await mountLane();
  const observe = (state: "nativeOpen" | "verifiedIdle" | "unknown", revision: number, current?: boolean) => apply({
    op: "queue_snapshot", runtimeSessionId: ids.sessionId, observationReadCurrent: current,
    observation: { sessionId: ids.sessionId, state, owner: "boot", revision, steerCapability: "none" },
  });
  observe("nativeOpen", 1);
  apply({ op: "compaction_state", state: "active",
    compaction: { operationId: "automatic", phase: "started", source: "claude", trigger: "auto" } });
  send("/compact");
  expect(await screen.findByText("Compact waits until one has finished")).toBeTruthy();
  observe("verifiedIdle", 2);
  observe(state, 3, read);
  observe("verifiedIdle", 5, true);
  observe("unknown", 6, false);
  apply({ op: "compaction_state", state: "cleared", reason });
  observe("verifiedIdle", 3);
  await act(async () => {});
  expect(calls("compact")).toHaveLength(0);
  observe("verifiedIdle", 4);
  await act(async () => {});
  expect(calls("compact")).toHaveLength(1);
});

it("uses the native revision at submission and ignores later status read revisions", async () => {
  const { apply, calls, send } = await mountLane();
  const idle = (revision: number, read?: boolean) => apply({
    op: "queue_snapshot", runtimeSessionId: ids.sessionId, observationReadCurrent: read,
    observation: { sessionId: ids.sessionId, state: "verifiedIdle", owner: "boot", revision, steerCapability: "none" },
  });
  idle(2, true);
  apply({ op: "compaction_state", state: "active",
    compaction: { operationId: "automatic", phase: "started", source: "claude", trigger: "auto" } });
  send("/compact");
  expect(await screen.findByText("Compact waits until one has finished")).toBeTruthy();
  apply({ op: "compaction_state", state: "cleared", reason: "cancelled" });
  idle(2);
  idle(4, true);
  await act(async () => {});
  expect(calls("compact")).toHaveLength(0);
  idle(3);
  await act(async () => {});
  expect(calls("compact")).toHaveLength(1);
});

it("an identified own echo leaves the separate unkeyed same-text operator row visible", async () => {
  const { apply, calls, send } = await mountLane();
  send(note);
  await waitFor(() => expect(calls("prompt")).toHaveLength(1));
  const clientMessageId = calls("prompt")[0]?.clientMessageId as string;
  apply({ op: "upsert", row: { id: "independent-terminal-input", role: "operator", when: 20, text: note, settled: true } });
  apply({ op: "upsert", row: { id: "actual-sent-echo", messageId: clientMessageId, role: "operator", when: 21, text: note, settled: true } });
  await act(async () => {});
  expect(screen.queryAllByText(note)).toHaveLength(1);
});

it("updates an open picker when the lane catalog arrives and routes other commands as before", async () => {
  const { calls, input, type, send, releaseCatalog } = await mountLane({ lateCatalog: true });
  type("/");
  expect(screen.getByRole("option", { name: /\/compact/ })).toBeTruthy();
  expect(calls("commands")).toEqual([{ ...selectors, gateway }]);
  await act(async () => releaseCatalog());
  expect(await screen.findByRole("option", { name: /\/clear/ })).toBeTruthy();
  type("/cle");
  fireEvent.keyDown(input, { key: "Tab" });
  expect(input.value).toBe("/clear ");
  send(input.value);
  await waitFor(() => expect(calls("command")).toEqual([expect.objectContaining({ ...selectors, command: "clear" })]));
  expect(calls("prompt")).toEqual([]);
});

it.each([
  ["claude", "/compact "],
  ["codex", note],
])("sends %s's bare compact through the exact binding", async (harness, text) => {
  const { calls, send } = await mountLane({ harness });
  send(text);
  await waitFor(() => expect(calls("compact")).toEqual([expect.objectContaining(selectors)]));
  expect(calls("prompt")).toEqual([]);
  expect(calls("command")).toEqual([]);
});

it("releases a Codex request on its command reply and leaves triggerless episodes independent", async () => {
  const { calls, apply, send, input } = await mountLane({ harness: "codex" });
  send("/compact");
  await waitFor(() => expect(calls("compact")).toEqual([expect.objectContaining(selectors)]));
  expect(screen.queryByText("Compacting one…")).toBeNull();
  apply({ op: "compaction_state", state: "active",
    compaction: { operationId: "codex-item", source: "codex", phase: "started" } });
  apply({ op: "compaction_state", state: "cleared", reason: "cleared", detail: "Separate refusal" });
  expect(screen.queryByText("Could not compact")).toBeNull();
  expect(screen.queryByText("Compacting one…")).toBeNull();
  expect(input.value).toBe("");
  send("/compact");
  await waitFor(() => expect(calls("compact")).toEqual([
    expect.objectContaining(selectors),
    expect.objectContaining(selectors),
  ]));
});

it("sends a headed Claude note as a prompt without a queue bubble or operator echo", async () => {
  const { calls, apply, send } = await mountLane();
  send(note);
  await waitFor(() => expect(calls("prompt")).toEqual([expect.objectContaining({ ...selectors, message: note })]));
  expect(calls("compact")).toEqual([]);
  expect(calls("command")).toEqual([]);
  expect(screen.queryByText(note)).toBeNull();
  const clientMessageId = calls("prompt")[0]?.clientMessageId as string;
  apply({
    op: "queue_transition", runtimeSessionId: ids.sessionId, correlationCurrent: true,
    command: {
      commandId: "c_prompt", clientMessageId, sessionId: ids.sessionId, text: note,
      state: "completed", createdAt: 1, revision: 2, sequence: 2, correlationOwned: true,
    },
  });
  apply({ op: "upsert", row: { id: "echo", messageId: clientMessageId, role: "operator", when: 2, text: note, settled: true } });
  apply({ op: "upsert", row: { id: "ordinary", role: "operator", when: 3, text: `Please type ${note}`, settled: true } });
  expect(await screen.findByText(`Please type ${note}`)).toBeTruthy();
  expect(screen.queryByText(note)).toBeNull();
});

it("review: a separately observed operator input stays visible even when its text starts /compact", async () => {
  const { apply, calls } = await mountLane({ harness: "opencode" });
  apply({ op: "upsert", row: { id: "other-source", messageId: "external_prompt",
    role: "operator", when: 20, text: note, settled: true } });
  apply({ op: "upsert", row: { id: "ordinary-witness", messageId: "unrelated_witness",
    role: "operator", when: 21, text: "ordinary witness", settled: true } });
  expect(await screen.findByText("ordinary witness")).toBeTruthy();
  expect(calls("compact")).toHaveLength(0);
  expect(screen.queryByText(note)).not.toBeNull();
});

it("keeps equal text with a different client message id visible while compact is pending", async () => {
  const { apply, calls, send } = await mountLane();
  send(note);
  await waitFor(() => expect(calls("prompt")).toHaveLength(1));
  apply({ op: "upsert", row: { id: "external", messageId: "external_prompt",
    role: "operator", when: 20, text: note, settled: true } });
  expect(await screen.findByText(note)).toBeTruthy();
});

it.each(["queued", "completed"] as const)("keeps same-text inputs without client identity visible for a %s compact prompt", async (state) => {
  const { apply, calls, send } = await mountLane();
  const addOperatorRow = (id: string, when: number, generated = false) => {
    const occurrenceId = `nexus-occurrence:v1:${id}`;
    apply({ op: "upsert", row: { id, role: "operator", when, text: note, settled: true,
      ...(generated ? { messageId: occurrenceId, occurrenceId } : {}) } });
  };
  addOperatorRow("before-send", 20);
  expect(await screen.findByText(note)).toBeTruthy();
  send(note);
  await waitFor(() => expect(calls("prompt")).toHaveLength(1));
  if (state === "completed") {
    apply({ op: "queue_transition", runtimeSessionId: ids.sessionId, correlationCurrent: true,
      command: { commandId: "c_prompt", clientMessageId: calls("prompt")[0]?.clientMessageId as string,
        sessionId: ids.sessionId, text: note, state, createdAt: 1, revision: 2, sequence: 2, correlationOwned: true } });
  }
  addOperatorRow("independent-input", 21, state === "completed");
  expect(screen.getAllByText(note)).toHaveLength(2);
  apply({ op: "upsert", row: { id: "compact-echo", messageId: calls("prompt")[0]?.clientMessageId as string,
    role: "operator", when: 22, text: note, settled: true } });
  expect(screen.getAllByText(note)).toHaveLength(2);
});

it("shows the rejection visibly and on hover, restores the command and resends it", async () => {
  const reason = "headed_pre_entry_deferred: waiting for prompt";
  const wrappedReason = `Error invoking remote method 'lens:invoke': Error: nexus.compact: nexus command /compact: ${reason}`;
  const draft = "  /compact  ";
  const { calls, input, send } = await mountLane({ compactError: wrappedReason });
  send(draft);
  const label = await screen.findByText("Could not compact");
  const strip = label.closest("[data-aux-notice-strip]");
  expect(strip?.getAttribute("title")).toBe(reason);
  expect(strip?.textContent).toContain(reason);
  expect(screen.getByText(reason)).toBeTruthy();
  expect(input.value).toBe(draft);
  fireEvent.click(screen.getByRole("button", { name: "Send it again" }));
  await waitFor(() => expect(calls("compact")).toEqual([
    expect.objectContaining(selectors),
    expect.objectContaining(selectors),
  ]));
  expect(input.value).toBe("");
  expect(screen.queryByText("Could not compact")).toBeNull();
});

it("polls compact_status through pending ticks to visible daemon error and resend success", async () => {
  const reason = "headed_pre_entry_deferred: waiting for prompt";
  const wrappedPollReason = `Error invoking remote method 'lens:invoke': Error: nexus.compact_status: nexus command /compact: ${reason}`;
  let attempt = 0;
  let pollCount = 0;
  const { calls, input, send } = await mountLane({
    compactPoll: (verb) => {
      if (verb === "compact") {
        attempt += 1;
        pollCount = 0;
        return { ok: true, status: "pending", clientCommandId: `cc_${attempt}`, timeoutMs: 125000 };
      }
      pollCount += 1;
      if (attempt === 1) {
        if (pollCount === 1) return { ok: true, status: "pending", clientCommandId: "cc_1" };
        return { ok: false, status: "refused", clientCommandId: "cc_1", error: wrappedPollReason };
      }
      if (pollCount === 1) return { ok: true, status: "pending", clientCommandId: "cc_2" };
      return { ok: true, status: "done", clientCommandId: "cc_2" };
    },
  });

  send("  /compact  ");
  const label = await screen.findByText("Could not compact");
  const strip = label.closest("[data-aux-notice-strip]");
  expect(strip?.getAttribute("title")).toBe(reason);
  expect(strip?.textContent).toContain(reason);
  expect(screen.getByText(reason)).toBeTruthy();
  expect(calls("compact_status")).toHaveLength(2);
  expect(input.value).toBe("  /compact  ");

  fireEvent.click(screen.getByRole("button", { name: "Send it again" }));
  await waitFor(() => expect(calls("compact")).toHaveLength(2));
  await waitFor(() => expect(calls("compact_status")).toHaveLength(4));
  expect(screen.queryByText("Could not compact")).toBeNull();
  expect(input.value).toBe("");
});

it("stops compact_status polling immediately when the runtime disposes", async () => {
  let abortedPolls = 0;
  const disposedLane = await mountLane({
    compactPoll: (verb) => {
      if (verb === "compact") {
        return { ok: true, status: "pending", clientCommandId: "cc_dispose", timeoutMs: 125000 };
      }
      abortedPolls += 1;
      return { ok: true, status: "pending", clientCommandId: "cc_dispose" };
    },
  });
  disposedLane.send("/compact");
  await waitFor(() => expect(disposedLane.calls("compact")).toHaveLength(1));
  disposedLane.ui.dispose();
  await new Promise((resolve) => setTimeout(resolve, 350));
  expect(abortedPolls).toBe(0);
});

it("an unconfirmed Owner-peer compact must not offer a second dispatch", async () => {
  const reason = "Timed out waiting for peer compact acknowledgement; compaction may still have been dispatched on the remote session.";
  let release!: () => void;
  const compactAck = new Promise<void>((resolve) => { release = resolve; });
  const { calls, send } = await mountLane({ compactError: reason, compactAck, ownerNode: "compact-peer" });
  const peerSelectors = { ...selectors, name: "one@compact-peer", node: "compact-peer" };
  send("/compact");
  await waitFor(() => expect(calls("compact")).toEqual([expect.objectContaining(peerSelectors)]));
  await act(async () => { release(); await compactAck; });

  // The request came back with delivery unknown, not a proof it never ran.
  const retry = screen.queryByRole("button", { name: "Send it again" });
  expect.soft(retry, "a lost peer acknowledgement is not safe to resend").toBeNull();
  if (retry) fireEvent.click(retry);
  await act(async () => {});
  expect(calls("compact")).toEqual([expect.objectContaining(peerSelectors)]);
});

it("retyping Compact cannot issue a fresh request while the peer outcome is unknown", async () => {
  const reason = "Timed out waiting for peer compact acknowledgement; compaction may still have been dispatched on the remote session.";
  const { calls, send } = await mountLane({ compactError: reason, ownerNode: "compact-peer" });
  const peerSelectors = { ...selectors, name: "one@compact-peer", node: "compact-peer" };
  send("/compact");
  await screen.findByText("Compact status unconfirmed");
  expect(screen.queryByRole("button", { name: "Send it again" })).toBeNull();
  expect(calls("compact")).toEqual([expect.objectContaining(peerSelectors)]);

  // No source, binding, or native compaction evidence changed after the lost reply.
  await act(async () => { send("/compact"); });
  expect(calls("compact")).toEqual([expect.objectContaining(peerSelectors)]);
});

it("an in-flight Owner-peer Brief Compact prevents a second composer dispatch", async () => {
  const reason = "Timed out waiting for peer compact acknowledgement; compaction may still have been dispatched on the remote session.";
  let release!: () => void;
  const compactAck = new Promise<void>((resolve) => { release = resolve; });
  const { ui, calls, send } = await mountLane({ compactError: reason, compactAck, ownerNode: "compact-peer" });
  const peerSelectors = { ...selectors, name: "one@compact-peer", node: "compact-peer" };
  let brief!: Promise<unknown>;
  act(() => {
    // Agent Brief calls compactLane directly, without the composer's onDispatch callback.
    brief = compactLane(ui, peerSelectors.name, { ...ids, node: peerSelectors.node }, gateway)
      .catch((error: unknown) => error);
  });
  try {
    await waitFor(() => expect(calls("compact")).toEqual([expect.objectContaining(peerSelectors)]));
    await act(async () => { send("/compact"); });
    expect(calls("compact")).toEqual([expect.objectContaining(peerSelectors)]);
  } finally {
    await act(async () => { release(); await brief; });
  }
});

it("a late Brief Compact timeout cannot recreate a retired source's reservation", async () => {
  const reason = "Timed out waiting for peer compact acknowledgement; compaction may still have been dispatched on the remote session.";
  let release!: () => void;
  const compactAck = new Promise<void>((resolve) => { release = resolve; });
  const { ui, key, calls, switchSource } = await mountLane({ compactError: reason, compactAck, ownerNode: "compact-peer" });
  const peerSelectors = { ...selectors, name: "one@compact-peer", node: "compact-peer" };
  const beforeEpoch = ui.store.getSnapshot().sourceEpoch ?? 0;
  let brief!: Promise<unknown>;
  let reply: unknown;
  act(() => {
    brief = compactLane(ui, peerSelectors.name, { ...ids, node: peerSelectors.node }, gateway)
      .catch((error: unknown) => error);
  });
  try {
    await waitFor(() => expect(calls("compact")).toEqual([expect.objectContaining(peerSelectors)]));
    await switchSource("gen-2", "operator-next");
    expect(ui.store.getSnapshot().sourceEpoch).toBeGreaterThan(beforeEpoch);
    expect(ui.store.getSnapshot().status).toMatchObject({ gatewayUrl: gateway, sourceGeneration: "gen-2" });
    expect(ui.store.getSnapshot().members).toContainEqual(expect.objectContaining({
      name: peerSelectors.name, node: peerSelectors.node, ...ids,
    }));
    expect(ui.composerCompactRequest(key)).toBeNull();
  } finally {
    await act(async () => { release(); reply = await brief; });
  }
  expect(reply).toMatchObject({ message: reason });
  expect(ui.composerCompactRequest(key)).toBeNull();
});

it.each(["Brief", "composer"] as const)(
  "review rebase: a started-only Owner-peer receipt does not let %s resubmit Brief Compact",
  async (secondEntry) => {
    const node = "compact-peer";
    const peerSelectors = { ...selectors, name: "one@compact-peer", node };
    const { ui, send, calls } = await mountLane({
      ownerNode: node,
      // Peer REST only attests started:true. The rebased backend exposes that
      // receipt as RPC done before it sees any native terminal event.
      compactPoll: (_verb, args) => ({
        ok: true, status: "done", clientCommandId: args?.clientCommandId, timeoutMs: 20_000,
      }),
    });

    const fromBrief = () => compactLane(ui, peerSelectors.name, { ...ids, node }, gateway);
    await act(async () => { await fromBrief(); });
    expect(calls("compact")).toEqual([expect.objectContaining(peerSelectors)]);

    // No compaction stream event or authority change since the first receipt.
    await act(async () => {
      if (secondEntry === "composer") send("/compact");
      else await fromBrief().catch(() => {});
    });
    expect(calls("compact")).toEqual([expect.objectContaining(peerSelectors)]);
  },
);

it("review rebase: accepted Brief peer compact ignores unrelated auto compaction and releases only on its own post-dispatch manual completion", async () => {
  const node = "compact-peer";
  const peerSelectors = { ...selectors, name: "one@compact-peer", node };
  const { ui, apply, calls } = await mountLane({
    ownerNode: node,
    compactPoll: (_verb, args) => ({
      ok: true, status: "done", clientCommandId: args?.clientCommandId, timeoutMs: 20_000,
    }),
  });

  const fromBrief = () => compactLane(ui, peerSelectors.name, { ...ids, node }, gateway);
  await act(async () => { await fromBrief(); });
  expect(calls("compact")).toHaveLength(1);

  // Unrelated automatic compaction must NOT release the Brief reservation.
  apply({ op: "compaction_state", state: "active", compaction: { ...manualEpisode, operationId: "auto-1", trigger: "auto", phase: "started" } });
  apply({ op: "compaction_state", state: "completed", compaction: { ...manualEpisode, operationId: "auto-1", trigger: "auto", phase: "ended" } });
  await act(async () => { await fromBrief().catch(() => {}); });
  expect(calls("compact")).toHaveLength(1);

  // Matching post-dispatch manual compaction binds and releases on ended.
  apply({ op: "compaction_state", state: "active", compaction: { ...manualEpisode, operationId: "man-1", phase: "started" } });
  await act(async () => { await fromBrief().catch(() => {}); });
  expect(calls("compact")).toHaveLength(1);
  apply({ op: "compaction_state", state: "completed", compaction: { ...manualEpisode, operationId: "man-1", phase: "ended" } });

  // Once the owned manual episode completes, a subsequent Brief Compact is admitted.
  await act(async () => { await fromBrief(); });
  expect(calls("compact")).toHaveLength(2);
});

it("completed Owner-peer Codex Brief Compact does not strand the lane", async () => {
  const node = "compact-peer";
  const { ui, apply, calls } = await mountLane({
    ownerNode: node,
    harness: "codex",
    transport: "app_server",
    compactPoll: (_verb, args) => ({
      ok: true, status: "done", clientCommandId: args?.clientCommandId, timeoutMs: 20_000,
    }),
  });
  const fromBrief = () => compactLane(ui, "one@compact-peer", { ...ids, node }, gateway);
  await act(async () => { await fromBrief(); });
  expect(calls("compact")).toHaveLength(1);
  await act(async () => { await fromBrief().catch(() => {}); });
  expect(calls("compact")).toHaveLength(1);

  // The Codex App Server emits paired contextCompaction events without a trigger.
  const operation = { operationId: "codex-item-fixture", source: "codex" };
  apply({ op: "compaction_state", state: "active",
    compaction: { ...operation, phase: "started" }, compactionReceiveSequence: 1 });
  apply({ op: "compaction_state", state: "completed",
    compaction: { ...operation, phase: "ended" }, compactionReceiveSequence: 2 });

  await act(async () => { await fromBrief().catch(() => {}); });
  expect(calls("compact")).toHaveLength(2);
});

it.each(["accepted", "lost"] as const)(
  "an independent manual compaction does not unlock the lane with a %s Brief reply",
  async (reply) => {
    const node = "compact-peer";
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const { ui, apply, calls } = await mountLane({
      ownerNode: node,
      compactPoll: async (verb, args) => {
        if (verb === "compact") await held;
        if (reply === "lost" && verb === "compact") {
          throw new Error("Compaction may still have been dispatched on the remote session.");
        }
        return { ok: true, status: "done", clientCommandId: args?.clientCommandId };
      },
    });
    const fromBrief = () => compactLane(ui, "one@compact-peer", { ...ids, node }, gateway);
    let first!: Promise<unknown>;
    act(() => { first = fromBrief().catch((error: unknown) => error); });
    const independent = { ...manualEpisode, operationId: "independent-operator-compact" };
    try {
      await waitFor(() => expect(calls("compact")).toHaveLength(1));
      // The unrelated manual compaction begins before the fixture admits the
      // held REST request; it cannot witness that request's native completion.
      apply({ op: "compaction_state", state: "active",
        compaction: { ...independent, phase: "started" }, compactionReceiveSequence: 1 });
      if (reply === "accepted") {
        apply({ op: "compaction_state", state: "completed",
          compaction: { ...independent, phase: "ended" }, compactionReceiveSequence: 2 });
      }
    } finally {
      await act(async () => { release(); await first; });
    }
    if (reply === "lost") {
      apply({ op: "compaction_state", state: "completed",
        compaction: { ...independent, phase: "ended" }, compactionReceiveSequence: 2 });
    }

    await act(async () => { await fromBrief().catch(() => {}); });
    expect(calls("compact")).toHaveLength(1);
  },
);

it("a Brief Compact cannot dispatch while same-Gateway sign-in is pending", async () => {
  let releaseLogin!: () => void;
  const loginAck = new Promise<void>((resolve) => { releaseLogin = resolve; });
  const { calls, key, ui } = await mountLane({ loginAck });
  let login!: Promise<string | null>;
  act(() => { login = ui.completeFirstBoot("operator", "fixture-password"); });
  try {
    expect(calls("login")).toHaveLength(1);
    expect(ui.store.getSnapshot().status).toMatchObject({ gatewayUrl: gateway, connected: true });
    expect(ui.store.getSnapshot().rosterEpoch).not.toBe(ui.store.getSnapshot().sourceEpoch);
    // The last displayed Brief has the same old selectors while the replacement sign-in is pending.
    await act(async () => {
      await compactLane(ui, selectors.name, ids, gateway).catch(() => {});
    });
    expect.soft(calls("compact")).toHaveLength(0);
    expect.soft(ui.composerCompactRequest(key)).toBeNull();
  } finally {
    await act(async () => { releaseLogin(); await login; await ui.store.refresh(); });
  }
  expect(ui.store.getSnapshot().rosterEpoch).toBe(ui.store.getSnapshot().sourceEpoch);
  expect.soft(ui.composerCompactRequest(key), "failed sign-in must not strand a requested Compact").toBeNull();
  const before = calls("compact").length;
  await act(async () => { await compactLane(ui, selectors.name, ids, gateway).catch(() => {}); });
  expect(calls("compact")).toHaveLength(before + 1);
});

it("a proved Compact refusal cannot leave the same-source lane reserved after the peer is shared again", async () => {
  let release!: () => void;
  const compactAck = new Promise<void>((resolve) => { release = resolve; });
  const { calls, ui, setMemberPublished } = await mountLane({
    ownerNode: "compact-peer",
    compactAck,
    compactError: "Compact refused before dispatch",
  });
  const target = "one@compact-peer";
  const peerAuthority = { ...authority, node: "compact-peer" };
  const peerSelectors = { ...selectors, name: target, node: peerAuthority.node };
  const epoch = ui.store.getSnapshot().sourceEpoch;
  let result: ReturnType<NexusUi["runComposerCompact"]> = null;
  act(() => {
    result = ui.runComposerCompact(target, peerAuthority, {}, "full", {
      text: "/compact", draftKey: -1, draftRevision: -1,
    });
  });
  try {
    await waitFor(() => expect(calls("compact")).toEqual([expect.objectContaining(peerSelectors)]));
    // The home peer can omit a running agent from its roster without changing this Gateway source.
    await setMemberPublished(false);
    expect(ui.store.getSnapshot().sourceEpoch).toBe(epoch);
    expect(ui.store.getSnapshot().members).toEqual([]);
  } finally {
    await act(async () => { release(); await result; });
  }

  await setMemberPublished(true);
  expect(ui.store.getSnapshot().sourceEpoch).toBe(epoch);
  expect(ui.store.getSnapshot().members).toContainEqual(expect.objectContaining({
    name: target, node: peerAuthority.node, ...ids,
  }));
  await act(async () => {
    await ui.runComposerCompact(target, peerAuthority, {}, "full", {
      text: "/compact", draftKey: -1, draftRevision: -1,
    });
  });
  expect(calls("compact")).toEqual([
    expect.objectContaining(peerSelectors),
    expect.objectContaining(peerSelectors),
  ]);
});

it("an accepted Compact must not become retryable while its peer is temporarily unshared", async () => {
  let release!: () => void;
  const compactAck = new Promise<void>((resolve) => { release = resolve; });
  const onCompactAccepted = vi.fn();
  const { calls, key, ui, setMemberPublished } = await mountLane({
    ownerNode: "compact-peer", compactAck, onCompactAccepted,
  });
  const target = "one@compact-peer";
  const peerAuthority = { ...authority, node: "compact-peer" };
  const peerSelectors = { ...selectors, name: target, node: peerAuthority.node };
  const epoch = ui.store.getSnapshot().sourceEpoch;
  const submit = () => ui.runComposerCompact(target, peerAuthority, {}, "full", {
    text: "/compact", draftKey: -1, draftRevision: -1,
  });
  let result: ReturnType<NexusUi["runComposerCompact"]> = null;
  act(() => { result = submit(); });
  try {
    await waitFor(() => expect(calls("compact")).toEqual([expect.objectContaining(peerSelectors)]));
    await setMemberPublished(false);
    expect(ui.store.getSnapshot().sourceEpoch).toBe(epoch);
    expect(ui.store.getSnapshot().members).toEqual([]);
  } finally {
    await act(async () => { release(); await result; });
  }
  expect(onCompactAccepted).toHaveBeenCalledTimes(1);
  expect(ui.store.getSnapshot().members).toEqual([]);

  await setMemberPublished(true);
  expect(ui.store.getSnapshot().sourceEpoch).toBe(epoch);
  expect(ui.store.getSnapshot().members).toContainEqual(expect.objectContaining({
    name: target, node: peerAuthority.node, ...ids,
  }));
  // Same exact authority, with no native completion observation to release the request.
  expect.soft(ui.composerCompactRequest(key)?.outcome.kind).not.toBe("failed");
  await act(async () => { await submit(); });
  expect(calls("compact")).toEqual([expect.objectContaining(peerSelectors)]);
});

it.each([undefined, -32011])("shows a headed note's terminal failure (%s) before any episode", async (errorCode) => {
  const reason = "Claude rejected the compaction note.";
  const { calls, apply, input, send } = await mountLane();
  send(note);
  expect(await screen.findByText("Compacting one…")).toBeTruthy();
  await waitFor(() => expect(calls("prompt")).toHaveLength(1));
  const clientMessageId = calls("prompt")[0]?.clientMessageId as string;
  apply({
    op: "queue_transition", runtimeSessionId: ids.sessionId, correlationCurrent: true,
    command: {
      commandId: "c_prompt", clientMessageId, sessionId: ids.sessionId, text: note,
      state: "failed", error: reason, errorCode, createdAt: 1, revision: 2, sequence: 2, correlationOwned: true,
    },
  });
  expect((await screen.findByText("Could not compact")).closest("[title]")?.getAttribute("title")).toBe(reason);
  expect(input.value).toBe(note);
  expect(screen.queryAllByText(note).filter((element) => element !== input)).toEqual([]);
});

it.each([
  { phase: "started", state: "failed", outcome: "fails" },
  { phase: "ended", state: "failed", outcome: "fails" },
  { phase: "cleared", state: "cancelled", outcome: "is cancelled" },
  { phase: "ended", state: "failed", outcome: "reports delivery unknown", errorCode: -32011 },
] as const)("keeps the observed $phase episode when its prompt later $outcome", async ({ phase, state, errorCode }) => {
  const { apply, calls, input, send } = await mountLane();
  send(note);
  await waitFor(() => expect(calls("prompt")).toHaveLength(1));
  const clientMessageId = calls("prompt")[0]?.clientMessageId as string;
  apply({ op: "compaction_state", state: "active", compaction: { ...manualEpisode, phase: "started" } });
  expect(screen.getByTestId("nexus-compacting-strip").getAttribute("data-state")).toBe("active");
  if (phase === "ended") {
    apply({ op: "compaction_state", state: "completed", compaction: { ...manualEpisode, phase: "ended" } });
    expect(screen.getByTestId("nexus-compacting-strip").getAttribute("data-state")).toBe("done");
  } else if (phase === "cleared") {
    apply({ op: "compaction_state", state: "cleared", reason: "cleared" });
    expect(screen.queryByTestId("nexus-compacting-strip")).toBeNull();
  }
  apply({
    op: "queue_transition", runtimeSessionId: ids.sessionId, correlationCurrent: true,
    command: {
      commandId: "c_prompt", clientMessageId, sessionId: ids.sessionId, text: note,
      state, errorCode, error: "Delivery outcome is unknown; the agent may have received this message.",
      createdAt: 1, revision: 2, sequence: 2, correlationOwned: true,
    },
  });
  expect(screen.queryByText("Could not compact")).toBeNull();
  expect(screen.queryByText("Compacting one…")).toBeNull();
  expect(input.value).toBe("");
});

it.each(["Send", "Send it again"])("shows the refused episode, then accepts %s", async (button) => {
  const detail = "Not enough messages to compact.";
  const { apply, calls, input, send } = await mountLane();
  send("/compact");
  await waitFor(() => expect(calls("compact")).toEqual([expect.objectContaining(selectors)]));
  apply({ op: "compaction_state", state: "active", compaction: { ...manualEpisode, phase: "started" } });
  apply({ op: "compaction_state", state: "cleared", reason: "cleared", detail });
  expect(screen.queryByTestId("nexus-compacting-strip")).toBeNull();
  expect((await screen.findByText("Could not compact")).closest("[title]")?.getAttribute("title")).toBe(detail);
  expect(input.value).toBe("/compact");
  fireEvent.click(screen.getByRole("button", { name: button }));
  await waitFor(() => expect(calls("compact")).toEqual([
    expect.objectContaining(selectors),
    expect.objectContaining(selectors),
  ]));
  expect(screen.queryByText("Could not compact")).toBeNull();
  expect(input.value).toBe("");
});

it("does not apply a later manual episode's refusal to the completed compact", async () => {
  const { apply, calls, input, send } = await mountLane();
  send(note);
  await waitFor(() => expect(calls("prompt")).toHaveLength(1));
  apply({ op: "compaction_state", state: "active", compaction: { ...manualEpisode, phase: "started" } });
  apply({ op: "compaction_state", state: "completed", compaction: { ...manualEpisode, phase: "ended" } });
  apply({ op: "compaction_state", state: "active",
    compaction: { ...manualEpisode, operationId: "later-manual-compact", phase: "started" } });
  apply({ op: "compaction_state", state: "cleared", reason: "cleared", detail: "Not enough messages to compact." });
  expect(screen.queryByText("Could not compact")).toBeNull();
  expect(screen.queryByText("Compacting one…")).toBeNull();
  expect(input.value).toBe("");
});

it("shows the unsupported reason for a manually typed command on a harness that cannot compact", async () => {
  const { calls, input, send } = await mountLane({ harness: "opencode" });
  send(note);
  expect((await screen.findByText("Could not compact")).closest("[title]")?.getAttribute("title")).toBe("This agent can't compact from Lens.");
  expect(input.value).toBe(note);
  expect(calls("compact")).toEqual([]);
  expect(calls("prompt")).toEqual([]);
});

it("agy compacts too: a message after /compact goes verbatim, for agy to answer after compacting", async () => {
  const { calls, send } = await mountLane({ harness: "agy" });
  send("/compact what changed?");
  await waitFor(() => expect(calls("prompt").length).toBe(1));
  expect(JSON.stringify(calls("prompt")[0])).toContain("/compact what changed?");
  expect(calls("compact")).toEqual([]);
});

it("shows the headless Claude refusal", async () => {
  const reason = "Headless Claude does not support slash commands.";
  const { calls, input, send } = await mountLane({ transport: "headless", compactError: reason });
  send("/compact");
  expect((await screen.findByText("Could not compact")).closest("[title]")?.getAttribute("title")).toBe(reason);
  expect(input.value).toBe("/compact");
  expect(calls("compact")).toEqual([expect.objectContaining(selectors)]);
  expect(calls("prompt")).toEqual([]);
});

it("holds the command during its turn and dispatches it once the lane goes idle", async () => {
  const { calls, apply, send } = await mountLane();
  apply({ op: "turn_active", turnActive: true });
  send("/compact ");
  expect(await screen.findByText("Compact waits until one has finished")).toBeTruthy();
  expect(calls("compact")).toEqual([]);
  apply({ op: "turn_active", turnActive: false });
  await waitFor(() => expect(calls("compact")).toEqual([expect.objectContaining(selectors)]));
  apply({ op: "turn_active", turnActive: false });
  expect(calls("compact")).toEqual([expect.objectContaining(selectors)]);
  apply({
    op: "compaction_state", state: "active",
    compaction: { operationId: "cmp_one", phase: "started", source: "claude", trigger: "manual" },
  });
  expect(screen.getByTestId("nexus-compacting-strip").closest(".lens-chat-panel-header")).toBeTruthy();
  expect(screen.queryByText("Compact waits until one has finished")).toBeNull();
  expect(screen.queryByText("Compacting one…")).toBeNull();
});

it("review: independent automatic compaction cannot consume an undispatched request's guard", async () => {
  const { calls, apply, send } = await mountLane();
  apply({ op: "turn_active", turnActive: true });
  send("/compact");
  expect(await screen.findByText("Compact waits until one has finished")).toBeTruthy();
  apply({ op: "compaction_state", state: "active",
    compaction: { operationId: "automatic", phase: "started", source: "claude", trigger: "auto" } });
  apply({ op: "compaction_state", state: "cleared", reason: "cancelled" });
  expect(calls("compact")).toHaveLength(0);
  send("/compact");
  apply({ op: "turn_active", turnActive: false });
  await act(async () => {});
  expect(calls("compact")).toHaveLength(1);
});

it("review: losing the compaction observer is not proof a held request can be dispatched", async () => {
  const { calls, apply, send } = await mountLane();
  apply({ op: "compaction_state", state: "active",
    compaction: { operationId: "automatic", phase: "started", source: "claude", trigger: "auto" } });
  send("/compact");
  await act(async () => {});
  expect(calls("compact")).toHaveLength(0);
  // observe.py emits this on session-stream disconnect; fleet and write auth are still current.
  apply({ op: "compaction_state", state: "cleared", reason: "disconnect" });
  await act(async () => {});
  expect(calls("compact")).toHaveLength(0);
  expect(screen.getByText("Compact waits until one has finished")).toBeTruthy();
  apply({ op: "turn_active", turnActive: false });
  await waitFor(() => expect(calls("compact")).toHaveLength(1));
});

it("does not dispatch a held compaction after its Gateway visit is replaced", async () => {
  const { calls, apply, send, switchGateway } = await mountLane();
  apply({ op: "turn_active", turnActive: true });
  send("/compact");
  expect(await screen.findByText("Compact waits until one has finished")).toBeTruthy();
  await switchGateway("http://127.0.0.1:8888");
  expect(screen.getByTestId("nexus-linked-source-unavailable")).toBeTruthy();
  await switchGateway(gateway);
  await act(async () => apply({ op: "turn_active", turnActive: false }));
  expect(calls("compact")).toEqual([]);
});

it("shows compacting composer cue with 0 waiting messages and held cue when messages wait, clearing on end or clear", async () => {
  const { apply } = await mountLane();
  apply({
    op: "compaction_state",
    state: "active",
    compaction: { operationId: "cmp-cue", phase: "started", source: "claude", trigger: "auto" },
  });

  const cue = screen.getByTestId("nexus-compacting-composer-cue");
  expect(cue.hasAttribute("data-aux-notice-strip")).toBe(true);
  expect(cue.getAttribute("data-tone")).toBe("neutral");
  expect(cue.getAttribute("role")).toBe("status");
  expect(cue.getAttribute("title")).toBe("Compacting context · auto");
  expect(cue.textContent).toContain("Compacting context");
  expect(cue.textContent).toContain("auto");
  expect(cue.querySelector(".nx-compact-spin")).toBeTruthy();
  expect(screen.queryByTestId("nexus-compacting-held-cue")).toBeNull();

  // Queueing a message switches the composer cue to the held-messages cue.
  apply({
    op: "queue_snapshot",
    runtimeSessionId: ids.sessionId,
    queueRevision: 1,
    queueSequence: 1,
    commands: [
      { commandId: "q1", text: "follow up", state: "queued", createdAt: 1, sequence: 1, revision: 1 },
    ],
  });
  expect(screen.queryByTestId("nexus-compacting-composer-cue")).toBeNull();
  const held = screen.getByTestId("nexus-compacting-held-cue");
  expect(held.hasAttribute("data-aux-notice-strip")).toBe(true);
  expect(held.getAttribute("data-tone")).toBe("neutral");
  expect(held.textContent).toContain("Waiting · sent when compaction ends");

  // Completing compaction clears the composer cue.
  apply({
    op: "compaction_state",
    state: "completed",
    compaction: { operationId: "cmp-cue", phase: "ended", source: "claude", trigger: "auto" },
  });
  expect(screen.queryByTestId("nexus-compacting-composer-cue")).toBeNull();
  expect(screen.queryByTestId("nexus-compacting-held-cue")).toBeNull();

  // Fail-closed clear also removes the composer cue cleanly (with 0 waiting messages).
  apply({
    op: "queue_snapshot",
    runtimeSessionId: ids.sessionId,
    queueRevision: 2,
    queueSequence: 2,
    commands: [],
  });
  apply({
    op: "compaction_state",
    state: "active",
    compaction: { operationId: "cmp-cue-2", phase: "started", source: "claude", trigger: "manual" },
  });
  expect(screen.getByTestId("nexus-compacting-composer-cue").getAttribute("title")).toBe("Compacting context · manual");
  apply({
    op: "compaction_state",
    state: "cleared",
    reason: "disconnect",
  });
  expect(screen.queryByTestId("nexus-compacting-composer-cue")).toBeNull();
});

it("vetoes CompactingStrip and composer cues when exact runtime stops without fabricating completion or destroying transcript markers", async () => {
  const { apply, setRuntimes, ui, key } = await mountLane();
  apply({
    op: "upsert",
    row: {
      id: "cmp-marker-hist",
      role: "system",
      channel: "compaction",
      when: 10,
      text: "",
      compaction: { operationId: "cmp-hist", phase: "ended", source: "claude", trigger: "auto" },
    },
  });
  apply({
    op: "compaction_state",
    state: "active",
    compaction: { operationId: "cmp-stop", phase: "started", source: "claude", trigger: "auto" },
  });
  apply({
    op: "queue_snapshot",
    runtimeSessionId: ids.sessionId,
    queueRevision: 1,
    queueSequence: 1,
    commands: [
      { commandId: "q1", text: "queued msg", state: "queued", createdAt: 1, sequence: 1, revision: 1 },
    ],
  });
  expect(screen.getByTestId("nexus-compacting-strip").getAttribute("data-state")).toBe("active");
  expect(screen.getByTestId("nexus-compacting-held-cue")).toBeTruthy();

  // Contradictory stopped canonical runtime vetoes strip and composer cues quietly.
  await setRuntimes([
    { agentId: ids.agentId, runtimeId: ids.sessionId, active: false, harness: "claude", transport: "pty", presence: "offline", stoppedAt: 2 },
  ]);
  expect(screen.queryByTestId("nexus-compacting-strip")).toBeNull();
  expect(screen.queryByText("Context compacted")).toBeNull();
  expect(screen.queryByTestId("nexus-compacting-composer-cue")).toBeNull();
  expect(screen.queryByTestId("nexus-compacting-held-cue")).toBeNull();

  // Historical compaction marker in stream & transcript rows remains intact.
  expect(ui.sessionStream.getSnapshot(key).rows.get("cmp-marker-hist")?.channel).toBe("compaction");
  expect(
    ui.sessionConversationRows("one", ui.identityName(), authority).some(
      (row) => row.key.includes("cmp-marker-hist") || row.channel === "compaction",
    ),
  ).toBe(true);

  // Recovery without any manual clear: returning live runtime NEVER revives stale start.
  await setRuntimes([
    { agentId: ids.agentId, runtimeId: ids.sessionId, active: true, harness: "claude", transport: "pty", presence: "online" },
  ]);
  expect(screen.queryByTestId("nexus-compacting-strip")).toBeNull();
  expect(screen.queryByText("Context compacted")).toBeNull();
  expect(screen.queryByTestId("nexus-compacting-composer-cue")).toBeNull();
  expect(screen.queryByTestId("nexus-compacting-held-cue")).toBeNull();

  apply({
    op: "compaction_state",
    state: "active",
    compaction: { operationId: "cmp-recover", phase: "started", source: "claude", trigger: "manual" },
  });
  expect(screen.getByTestId("nexus-compacting-strip").getAttribute("data-state")).toBe("active");
  expect(screen.getByTestId("nexus-compacting-held-cue")).toBeTruthy();
});

it.each(["unavailable", "disconnected", "awaitingSnapshot", "ready-absent", "stopped"] as const)(
  "vetoes CompactingStrip and composer cue on %s and never revives old-op on ready recovery without a fresh start",
  async (phaseCase) => {
    const { apply, calls, emitRuntime, key, ui } = await mountLane({ runtimeStream: true });
    await waitFor(() => expect(calls("runtime_watch")).toHaveLength(1));
    const watchId = (calls("runtime_watch")[0] as { watchId: string }).watchId;
    const common = {
      watchId,
      gatewayUrl: gateway,
      agentId: ids.agentId,
      connectionGeneration: 1,
      subscriptionId: "conv-sub",
    };
    const liveRow = {
      agentId: ids.agentId,
      runtimeId: ids.sessionId,
      harness: "claude",
      transport: "pty",
      active: true,
      presence: "online",
      startedAt: 1,
    };

    // Start in ready live state with active old-op compaction + historical marker.
    emitRuntime({ ...common, kind: "connecting" });
    emitRuntime({
      ...common,
      kind: "frame",
      frame: { t: "runtime.snapshot", subscriptionId: "conv-sub", agentId: ids.agentId, sequence: 1, runtimes: [liveRow] },
    });
    apply({
      op: "upsert",
      row: {
        id: "cmp-hist-marker",
        role: "system",
        channel: "compaction",
        when: 50,
        text: "Earlier compaction summary",
        settled: true,
      },
    });
    apply({
      op: "compaction_state",
      state: "active",
      compaction: { operationId: "cmp-phase", phase: "started", source: "claude", trigger: "auto" },
    });
    expect(screen.getByTestId("nexus-compacting-strip").getAttribute("data-state")).toBe("active");
    expect(screen.getByTestId("nexus-compacting-composer-cue")).toBeTruthy();

    // Positive outage / contradictory runtime transition (NO manual clear!).
    if (phaseCase === "disconnected") {
      emitRuntime({ ...common, kind: "disconnected" });
    } else if (phaseCase === "awaitingSnapshot") {
      emitRuntime({ ...common, kind: "disconnected" });
      emitRuntime({ ...common, connectionGeneration: 2, subscriptionId: "conv-sub-2", kind: "connecting" });
    } else if (phaseCase === "unavailable") {
      emitRuntime({
        ...common,
        kind: "frame",
        frame: { t: "runtime.unavailable", subscriptionId: "conv-sub", agentId: ids.agentId, sequence: 2, reason: "unavailable" },
      });
    } else if (phaseCase === "stopped") {
      emitRuntime({
        ...common,
        kind: "frame",
        frame: {
          t: "runtime.snapshot",
          subscriptionId: "conv-sub",
          agentId: ids.agentId,
          sequence: 2,
          runtimes: [{ ...liveRow, active: false, presence: "offline", stoppedAt: 2 }],
        },
      });
    } else {
      emitRuntime({
        ...common,
        kind: "frame",
        frame: { t: "runtime.snapshot", subscriptionId: "conv-sub", agentId: ids.agentId, sequence: 2, runtimes: [] },
      });
    }
    expect(screen.queryByTestId("nexus-compacting-strip")).toBeNull();
    expect(screen.queryByText("Context compacted")).toBeNull();
    expect(screen.queryByTestId("nexus-compacting-composer-cue")).toBeNull();
    expect(screen.queryByTestId("nexus-compacting-held-cue")).toBeNull();
    expect(ui.sessionStream.getSnapshot(key).rows.get("cmp-hist-marker")?.channel).toBe("compaction");

    // Recovery to ready + same live runtime WITHOUT manual clear or new compaction start:
    // old-op MUST remain suppressed!
    if (phaseCase === "disconnected" || phaseCase === "awaitingSnapshot") {
      if (phaseCase === "disconnected") {
        emitRuntime({ ...common, connectionGeneration: 2, subscriptionId: "conv-sub-2", kind: "connecting" });
      }
      emitRuntime({
        ...common,
        connectionGeneration: 2,
        subscriptionId: "conv-sub-2",
        kind: "frame",
        frame: { t: "runtime.snapshot", subscriptionId: "conv-sub-2", agentId: ids.agentId, sequence: 1, runtimes: [liveRow] },
      });
    } else {
      emitRuntime({
        ...common,
        kind: "frame",
        frame: { t: "runtime.snapshot", subscriptionId: "conv-sub", agentId: ids.agentId, sequence: 3, runtimes: [liveRow] },
      });
    }
    expect(screen.queryByTestId("nexus-compacting-strip")).toBeNull();
    expect(screen.queryByText("Context compacted")).toBeNull();
    expect(screen.queryByTestId("nexus-compacting-composer-cue")).toBeNull();

    // Fresh compaction start event on the recovered live runtime displays normally.
    apply({
      op: "compaction_state",
      state: "active",
      compaction: { operationId: "cmp-phase-recover", phase: "started", source: "claude", trigger: "manual" },
    });
    expect(screen.getByTestId("nexus-compacting-strip").getAttribute("data-state")).toBe("active");
    expect(screen.getByTestId("nexus-compacting-composer-cue")).toBeTruthy();
  },
);

it("suppresses spinning transcript pills while active, shows one completed marker on end, and settles quietly on timeout", async () => {
  const unregister = registerChatRowRenderer(NEXUS_COMPACTION_KIND, CompactionTranscriptMarker);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const { apply } = await mountLane();
    apply({
      op: "compaction_state",
      state: "active",
      compaction: { operationId: "cmp-helper-live", phase: "started", source: "claude", trigger: "manual" },
    });
    apply({
      op: "upsert",
      row: {
        id: "compaction:claude:cmp-helper-live",
        role: "system",
        channel: "compaction",
        when: 100,
        text: "",
        compaction: { operationId: "cmp-helper-live", phase: "started", source: "claude", trigger: "manual" },
      },
    });

    // While active, no spinning "Compacting…" pill renders inside the transcript above the composer cue.
    expect(screen.queryByTestId("nexus-compaction-marker")).toBeNull();
    expect(document.querySelector('[data-chat-row-id="compaction:claude:cmp-helper-live"]')).toBeNull();
    expect(screen.getByTestId("nexus-compacting-composer-cue")).toBeTruthy();
    expect(screen.getByTestId("nexus-compacting-strip").getAttribute("data-state")).toBe("active");

    // If the harness never emits completion, the timeout settles all compacting cues quietly.
    act(() => {
      vi.advanceTimersByTime(COMPACTION_STALE_TIMEOUT_MS);
    });
    expect(screen.queryByTestId("nexus-compacting-composer-cue")).toBeNull();
    expect(screen.queryByTestId("nexus-compacting-strip")).toBeNull();
    expect(screen.queryByTestId("nexus-compaction-marker")).toBeNull();
    expect(screen.queryByText("Context compacted")).toBeNull();
    expect(screen.queryByText("Could not compact")).toBeNull();

    // A completed compaction clears the composer cue and leaves one calm completed marker in the transcript.
    apply({
      op: "compaction_state",
      state: "active",
      compaction: { operationId: "cmp-helper-done", phase: "started", source: "claude", trigger: "manual" },
    });
    apply({
      op: "compaction_state",
      state: "completed",
      compaction: { operationId: "cmp-helper-done", phase: "ended", source: "claude", trigger: "manual" },
    });
    apply({
      op: "upsert",
      row: {
        id: "compaction:claude:cmp-helper-done",
        role: "system",
        channel: "compaction",
        when: 200,
        text: "",
        compaction: { operationId: "cmp-helper-done", phase: "ended", source: "claude", trigger: "manual" },
      },
    });
    expect(screen.queryByTestId("nexus-compacting-composer-cue")).toBeNull();
    expect(screen.getAllByTestId("nexus-compaction-marker")).toHaveLength(1);
    expect(screen.getByTestId("nexus-compaction-marker").getAttribute("data-state")).toBe("done");
  } finally {
    vi.useRealTimers();
    unregister();
  }
});

it("recovers lost initial compact IPC reply with original clientCommandId, keeps uncertain on poll error, and resists unrelated manual episode until correlated terminal", async () => {
  let allocatedCid = "";
  let phase: "lost-submit" | "poll-error" = "lost-submit";
  const { apply, calls, send } = await mountLane({
    compactPoll: async (verb, args) => {
      const cid = String(args?.clientCommandId ?? "");
      if (verb === "compact") {
        allocatedCid = cid;
        if (phase === "lost-submit") {
          throw new Error("BACKEND_TIMEOUT: initial reply lost");
        }
        return { ok: true, status: "pending", clientCommandId: cid, timeoutMs: 125000 };
      }
      if (phase === "lost-submit") {
        // Unrelated manual episode starts & ends before compact_status settles uncertain.
        apply({
          op: "compaction_state",
          state: "active",
          compaction: { operationId: "unrelated-op", phase: "started", source: "claude", trigger: "manual" },
        });
        apply({
          op: "compaction_state",
          state: "completed",
          compaction: { operationId: "unrelated-op", phase: "ended", source: "claude", trigger: "manual" },
        });
        return {
          ok: false,
          status: "uncertain",
          clientCommandId: cid,
          error: "command intent timed out after 120000ms",
        };
      }
      throw new Error("poll transport dropped");
    },
  });

  send("/compact");
  const stripLabel = await screen.findByText("Compact status unconfirmed");
  const strip = stripLabel.closest("[data-aux-notice-strip]");
  expect(allocatedCid).toMatch(/^compact_/);
  expect(strip?.getAttribute("data-client-command-id")).toBe(allocatedCid);
  expect(calls("compact_status")[0]?.clientCommandId).toBe(allocatedCid);
  expect(screen.queryByRole("button", { name: "Send it again" })).toBeNull();

  // Another unrelated manual episode start/clear without original clientCommandId MUST NOT clear uncertainty.
  apply({
    op: "compaction_state",
    state: "active",
    compaction: { operationId: "unrelated-op-2", phase: "started", source: "claude", trigger: "manual" },
  });
  apply({
    op: "compaction_state",
    state: "cleared",
    reason: "cleared",
    detail: "Not enough messages to compact.",
    compaction: { operationId: "unrelated-op-2", phase: "cleared", source: "claude" },
  });
  expect(screen.getByText("Compact status unconfirmed")).toBeTruthy();

  // Correlated terminal command_receipt for original clientCommandId releases uncertainty.
  apply({
    op: "command_receipt",
    runtimeSessionId: ids.sessionId,
    sessionId: ids.sessionId,
    commandId: "cmd_compact_done",
    clientId: allocatedCid,
    commandKind: "harness.compact",
    callerId: "s_human",
    callerKind: "human",
    callerName: "Operator",
    callerSessionId: "s_human",
    state: "completed",
    revision: 2,
    seq: 2,
  });
  await waitFor(() => expect(screen.queryByText("Compact status unconfirmed")).toBeNull());

  // Now verify poll error after pending also lands in unconfirmed state with NO Retry.
  phase = "poll-error";
  send("/compact");
  const strip2 = (await screen.findByText("Compact status unconfirmed")).closest("[data-aux-notice-strip]");
  expect(strip2?.getAttribute("data-client-command-id")).toBe(allocatedCid);
  expect(screen.queryByRole("button", { name: "Send it again" })).toBeNull();
});

it("late compaction completion clears a stale 'Could not compact' failure cue", async () => {
  const { apply, calls, send } = await mountLane({ compactError: "temporary gateway error" });
  send("/compact");
  await waitFor(() => expect(calls("compact")).toHaveLength(1));
  expect(await screen.findByText("Could not compact")).toBeTruthy();

  // Compaction actually completes late on the session (e.g. 68s+ slow Claude compact).
  apply({
    op: "compaction_state",
    state: "active",
    compaction: { operationId: "cmp_late_68s", phase: "started", source: "claude", trigger: "manual" },
  });
  apply({
    op: "compaction_state",
    state: "completed",
    compaction: { operationId: "cmp_late_68s", phase: "ended", source: "claude", trigger: "manual" },
  });

  await waitFor(() => expect(screen.queryByText("Could not compact")).toBeNull());
});

it("shows elapsed time for a matched running bridge compact without a native start", async () => {
  const { ui, send } = await mountLane();
  vi.spyOn(ui, "canUseBridgeSend").mockReturnValue(true);
  vi.spyOn(ui, "compactViaBridge").mockImplementation(async ({ callId }) =>
    ({ ok: false, status: "uncertain", clientCommandId: callId, error: "timeout" }));
  vi.spyOn(ui, "bridgeCommandStatus").mockImplementation(async callId =>
    ({ ok: true, callId, found: true, outcome: { callId, status: "checking" } }));
  send("/compact");
  expect(await screen.findByText(/^Compacting, [0-9]+ s$/)).toBeTruthy();
  expect(ui.compactViaBridge).toHaveBeenCalledTimes(1);
});

it("shows waiting controls while a turn runs, cancels cleanly, stops to compact now, and displays before/after context size", async () => {
  const unregister = registerChatRowRenderer(NEXUS_COMPACTION_KIND, CompactionTranscriptMarker);
  try {
    const { ui, apply, calls, send } = await mountLane();
    const interruptSpy = vi.spyOn(ui, "interruptSession").mockResolvedValue({ interrupted: true });

    apply({ op: "turn_active", turnActive: true });
    send("/compact");
    expect(await screen.findByText("Compact waits until one has finished")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Stop and compact now" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByText("Compact waits until one has finished")).toBeNull());
    apply({ op: "turn_active", turnActive: false });
    await act(async () => {});
    expect(calls("compact")).toEqual([]);

    apply({ op: "turn_active", turnActive: true });
    send("/compact");
    expect(await screen.findByText("Compact waits until one has finished")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Stop and compact now" }));
    await waitFor(() => expect(interruptSpy).toHaveBeenCalledTimes(1));

    apply({ op: "turn_active", turnActive: false, turnEndObserved: true });
    await waitFor(() => expect(calls("compact")).toHaveLength(1));

    apply({
      op: "compaction_state",
      state: "active",
      compaction: {
        operationId: "cmp-sized",
        phase: "started",
        source: "antigravity-acp",
        trigger: "manual",
        preTokens: 120_000,
      },
    });
    apply({
      op: "compaction_state",
      state: "completed",
      compaction: {
        operationId: "cmp-sized",
        phase: "ended",
        source: "antigravity-acp",
        trigger: "manual",
        preTokens: 120_000,
        postTokens: 18_000,
      },
    });
    apply({
      op: "upsert",
      row: {
        id: "compaction:antigravity-acp:cmp-sized",
        role: "system",
        channel: "compaction",
        when: 200,
        text: "",
        compaction: {
          operationId: "cmp-sized",
          phase: "ended",
          source: "antigravity-acp",
          trigger: "manual",
          preTokens: 120_000,
          postTokens: 18_000,
        },
      },
    });
    expect(screen.getByTestId("nexus-compacting-size-delta").textContent).toBe("120k → 18k");
    expect(screen.getByTestId("nexus-compaction-size-delta").textContent).toBe("120k → 18k");
  } finally {
    unregister();
  }
});
