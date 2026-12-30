// @vitest-environment jsdom
// A chat shows its agent as working from Send until the answer is complete,
// and offers Stop only while Nexus itself reports the turn. The frames are
// what lens_nexus_plugin's ObserveReader emits for the Gateway's snapshots:
// an ACP session is read once as "unknown" after submit, Claude's native
// observer as "nativeOpen".
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { resolveBriefLiveFacts } from "./briefLiveFacts";
import { makeConversation } from "./components/Conversation";
import type { PluginContext } from "./plugin-api";
import { describeDesigns } from "@/testing/composerDesigns";
import { NexusUi } from "./runtime";

vi.mock("@/stores/ai/providers", () => ({
  useProviderPort: () => ({ listProviders: async () => ({ groups: [] }) }),
}));

const GATEWAY = "http://127.0.0.1:7777";
const IDS = { agentId: "a_one", sessionId: "s_one" };
const PARAMS = { mode: "session", target: "one", ...IDS, gatewayUrl: GATEWAY };
let dispose = () => {};

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
});
afterEach(() => {
  cleanup();
  dispose();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

async function openChat(harness: "opencode" | "claude") {
  const state = { connected: true, reply: {} as Record<string, unknown> };
  let sent = "";
  const invoke = vi.fn(async (verb: string, args?: Record<string, unknown>) => {
    if (verb === "status") return { configured: true, connected: state.connected, writeAuthenticated: true, gatewayUrl: GATEWAY, recordingMode: "gateway", sourceGeneration: "gen-1" };
    if (verb === "members") return { members: [{ name: "one", ...IDS, agent: harness, presence: "online", turnActive: false }] };
    if (verb === "threads") return { threads: [] };
    if (verb === "observe_tail") return { events: [], turnActive: false };
    if (verb === "queue_snapshot") return { target: "one", sessionId: IDS.sessionId, commands: [], seq: 0, revision: 0 };
    if (verb === "session_transcript") return { events: [{ id: "earlier", role: "agent", when: 1, text: "Earlier answer" }] };
    if (verb === "prompt") {
      sent = String(args?.clientMessageId);
      return { ok: true, status: "accepted", sessionId: IDS.sessionId, commandId: `c_${sent}`, clientMessageId: sent, ...state.reply };
    }
    return verb === "hook_requests_global" ? { items: [] } : {};
  });
  const listeners = new Map<string, (payload: unknown) => void>();
  const ui = new NexusUi({
    backend: { invoke }, nav: { openSurface: vi.fn() },
    events: { on: (stream: string, listener: (payload: unknown) => void) => { listeners.set(stream, listener); return () => listeners.delete(stream); } },
    storage: { get: (_key: string, fallback: unknown) => fallback, set: async () => {} },
    fail: vi.fn(), chatPlane: createChatPlaneContract(),
  } as unknown as PluginContext);
  dispose = () => ui.dispose();
  await act(async () => { await ui.store.refresh(); });
  const Conversation = makeConversation(ui);
  render(<Conversation params={PARAMS} active updateParams={() => {}} />);
  await wait(500);
  const emit = async (mutation: Record<string, unknown>) => {
    act(() => listeners.get("session-stream")?.({ session: "one", gateway: GATEWAY, ...IDS, runtimeSessionId: IDS.sessionId, sourceGeneration: "gen-1", ...mutation }));
    await wait(20);
  };
  let revision = 1;
  const observe = (turn: "verifiedIdle" | "unknown" | "nativeOpen") => {
    revision += 1;
    return emit({ op: "queue_snapshot", commands: [], queueRevision: revision, queueSequence: revision, redirectMode: "interrupt_and_send",
      observation: { sessionId: IDS.sessionId, owner: "boot", revision, state: turn, steerCapability: "interrupt_and_send" } });
  };
  await observe("verifiedIdle");
  return {
    ui, state, emit, observe, sentId: () => sent,
    presence: async (presence: string, turnActive: boolean, more = {}) => {
      act(() => ui.store.applyBusEvent({ kind: "agent_lifecycle", lifecycle: "status", sessionId: IDS.sessionId, data: { presence, turnActive, ...more } }));
      await wait(400);
    },
    send: async (text: string) => {
      fireEvent.change(screen.getByRole("textbox"), { target: { value: text } });
      fireEvent.click(screen.getByRole("button", { name: /^(Send|Queue)/ }));
      await wait(20);
    },
    command: (commandState: string) => emit({ op: "queue_transition", command: { commandId: `c_${sent}`, clientMessageId: sent,
      sessionId: IDS.sessionId, text: "text", state: commandState, createdAt: Date.now(), sequence: (revision += 1), revision, correlationOwned: true } }),
    opened: () => observe(harness === "claude" ? "nativeOpen" : "unknown"),
    brief: () => resolveBriefLiveFacts({ member: ui.memberForAgent("one", { ...IDS, gatewayUrl: GATEWAY }), connected: true,
      streamSnapshot: ui.sessionStream.getSnapshot(ui.sessionLaneKey("one", { ...IDS, gatewayUrl: GATEWAY })) }).turnActive,
  };
}

const line = () => document.querySelector(".lens-composer-auxbar-working, .lens-composer-status")?.textContent ?? null;
const stop = () => screen.queryByRole("button", { name: "Stop" }) !== null;

describeDesigns("the working line", () => {
describe.each(["opencode", "claude"] as const)("a %s agent answering in an open chat", (harness) => {
  it.each([2_000, 20_000, 65_000])("works from Send until its answer after %i ms is complete", async (answerMs) => {
    const chat = await openChat(harness);
    expect(line()).toBeNull();
    await chat.send("Second question");
    expect(line()).toBe("Working");
    expect(stop()).toBe(false);
    await wait(900);
    expect(line()).toBe("Working");
    await chat.command("completed");
    await chat.opened();
    await chat.presence("busy", true);
    for (let at = 1_100; at < answerMs; at += 1_000) {
      expect(line()).toMatch(/^Working(?: for|, )/);
      expect(stop()).toBe(true);
      expect(chat.brief()).toBe(true);
      await wait(Math.min(1_000, answerMs - at));
    }
    await chat.emit({ op: "upsert", row: { id: "answer", messageId: "answer", role: "agent", when: Date.now(), text: "The answer" } });
    await chat.observe("verifiedIdle");
    // The roster still says busy for about a second; verified idle wins.
    expect(line()).toBeNull();
    expect(stop()).toBe(false);
    expect(chat.brief()).toBe(false);
    await chat.presence("online", false);
    await wait(60_000);
    expect(line()).toBeNull();
  });

  it("keeps working for a queued second message between the two turns", async () => {
    const chat = await openChat(harness);
    await chat.send("First");
    await chat.command("completed");
    await chat.opened();
    await chat.presence("busy", true);
    await chat.send("Second");
    await chat.command("queued");
    await chat.observe("verifiedIdle");
    expect(line()).toBe("Working");
    expect(stop()).toBe(false);
    await chat.command("completed");
    await chat.opened();
    expect(line()).toMatch(/^Working/);
    await chat.observe("verifiedIdle");
    expect(line()).toBeNull();
  });

  it("ends with the running turn when that turn took the second message in", async () => {
    const chat = await openChat(harness);
    await chat.send("First");
    await chat.command("completed");
    await chat.opened();
    await chat.presence("busy", true);
    const answers: string[] = [];
    const unsubscribe = chat.ui.awaitedAnswers.onEnd((_lane, outcome, id) => {
      if (outcome === "answered") answers.push(id);
    });
    await chat.send("Second");
    await chat.command("completed");
    expect(answers).toEqual([]);
    await chat.observe("verifiedIdle");
    expect(answers).toEqual([chat.sentId()]);
    unsubscribe();
    expect(line()).toBeNull();
  });

  it("stops showing work when the send fails", async () => {
    const chat = await openChat(harness);
    chat.state.reply = { disposition: "rejected_before_submission", error: "Refused" };
    await chat.send("Not accepted");
    await wait(50);
    expect(line()).toBeNull();
    expect(stop()).toBe(false);
  });

  it("shows a turn started by someone else's message", async () => {
    const chat = await openChat(harness);
    await chat.opened();
    await chat.presence("busy", true);
    expect(line()).toMatch(/^Working(?: for|, )/);
    expect(stop()).toBe(true);
    await chat.observe("verifiedIdle");
    expect(line()).toBeNull();
  });

  it("stays idle for a replayed or delayed start and a late busy after verified idle", async () => {
    const chat = await openChat(harness);
    await chat.emit({ op: "turn_active", turnActive: true });
    expect(line()).toBeNull();
    await chat.presence("busy", true);
    expect(line()).toBeNull();
    expect(stop()).toBe(false);
    expect(chat.brief()).toBe(false);
  });

  it("keeps background-only work labelled as background work", async () => {
    const chat = await openChat(harness);
    await chat.opened();
    await chat.presence("busy", false, { backgroundTasks: 1 });
    if (harness === "claude") await chat.observe("verifiedIdle");
    expect(line()).toBe("Working in background");
    expect(stop()).toBe(false);
  });

  it("drops the cue when the Gateway goes offline", async () => {
    const chat = await openChat(harness);
    await chat.send("Question");
    expect(line()).toBe("Working");
    chat.state.connected = false;
    await act(async () => { await chat.ui.store.refresh(); });
    await wait(50);
    expect(line()).toBeNull();
  });

  it("drops the cue when the agent needs a sign-in", async () => {
    const chat = await openChat(harness);
    await chat.send("Question");
    expect(line()).toBe("Working");
    await chat.presence("needs_setup", false);
    expect(line()).toBeNull();
  });

  it("does not return to work after Stop, with or without a queued message", async () => {
    const chat = await openChat(harness);
    await chat.send("First");
    await chat.command("completed");
    await chat.opened();
    await chat.presence("busy", true);
    await chat.send("Second");
    await chat.command("queued");
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Stop" })); });
    await chat.command("cancelled");
    await chat.observe("verifiedIdle");
    await chat.presence("online", false);
    expect(line() ?? "Stopped").toBe("Stopped");
    await wait(5_000);
    expect(line()).toBeNull();
  });

  it("gives up the cue when Nexus stays quiet after the send", async () => {
    const chat = await openChat(harness);
    await chat.send("Question");
    await wait(29_000);
    expect(line()).toBe("Still working on it");
    await wait(2_000);
    expect(line()).toBeNull();
  });
});
});
