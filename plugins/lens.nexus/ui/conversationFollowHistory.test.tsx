// @vitest-environment jsdom
// A lane whose live stream is stuck draws its saved history (stopgap,
// context) and simply shows the conversation: no "saved history" or
// "not live" mark on screen (the user does not need to
// know where the rows came from). Fixture: the redacted stuck-lane capture
// also used by runtimeFollowHistory.test.ts.
import "@/testing/composerItems";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { makeConversation } from "./components/Conversation";
import { NexusUi } from "./runtime";
import type { PluginContext } from "./plugin-api";
import fixture from "../tests/fixtures/stuck-lane.json";

vi.mock("@/stores/ai/providers", () => ({
  useProviderPort: () => ({ listProviders: async () => ({ groups: [] }) }),
}));

type Hook = { kind: string; data: Record<string, unknown> };
const authority = { agentId: fixture.binding.agentId, sessionId: fixture.binding.sessionId };
const disposers: Array<() => void> = [];

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
});
afterEach(() => {
  cleanup();
  for (const dispose of disposers.splice(0)) dispose();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** The saved history's agent text, in record order. */
function savedTexts(): string[] {
  return fixture.transcript.events
    .map((event) => (event.evidence.entry.record as { payload: { event: { document: Hook } } }).payload.event.document)
    .filter((doc) => doc.kind === "text")
    .map((doc) => doc.data.text as string);
}

async function mount() {
  const listeners = new Map<string, (payload: unknown) => void>();
  const ctx = {
    backend: { invoke: vi.fn(async (verb: string) => {
      if (verb === "status") return { configured: true, connected: true, writeAuthenticated: true,
        gatewayUrl: fixture.binding.gateway, recordingMode: "gateway" };
      if (verb === "members") return { members: [{ name: "coordinator", ...authority, agent: "claude", presence: "online" }] };
      if (verb === "threads") return { threads: [] };
      if (verb === "runtimes") return { runtimes: [] };
      if (verb === "queue_snapshot") return { sessionId: authority.sessionId, commands: [] };
      if (verb === "observe_tail") return fixture.stuckTail;
      // The whole saved history is this one page: nothing earlier to read.
      if (verb === "session_transcript") return { ...fixture.transcript, has_before: false };
      if (verb === "submission_recovery") return { sessionId: authority.sessionId, sourceGeneration: "g", entries: [], dismissed: [] };
      if (verb === "history") return { messages: [] };
      return {};
    }) },
    events: {
      on: (stream: string, listener: (payload: unknown) => void) => {
        listeners.set(stream, listener);
        return () => { listeners.delete(stream); };
      },
    },
    storage: { get: (_key: string, fallback: unknown) => fallback, set: async () => {} },
    fail: vi.fn(), chatPlane: createChatPlaneContract(),
  } as unknown as PluginContext;
  const ui = new NexusUi(ctx);
  disposers.push(() => ui.dispose());
  await ui.store.refresh();
  const Conversation = makeConversation(ui);
  render(<Conversation params={{ mode: "session", target: "coordinator", ...authority }} active updateParams={() => {}} />);
  await act(async () => {});
  let pushSeq = 0;
  const pushTranscript = async () => {
    listeners.get("session-stream")?.({
      session: "coordinator",
      gateway: fixture.binding.gateway,
      agentId: authority.agentId,
      runtimeSessionId: authority.sessionId,
      op: "transcript_updated",
      latestSeq: ++pushSeq,
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(16);
      for (let i = 0; i < 8; i += 1) await Promise.resolve();
    });
  };
  return { ui, key: ui.sessionLaneKey("coordinator", authority), pushTranscript };
}

it("shows the saved history's rows when the live stream is stuck, with no saved-history mark", async () => {
  vi.useFakeTimers();
  const { ui, key, pushTranscript } = await mount();
  await act(async () => { await vi.advanceTimersByTimeAsync(14_000); });
  await pushTranscript();
  expect(ui.sessionFollowingHistory(key)).toBe(true);
  const lane = screen.getByTestId("nexus-conversation");
  const kept = ui.sessionConversationRows("coordinator", "me", authority).map((row) => row.body);
  for (const text of savedTexts()) expect(kept).toContain(text);
  // The page begins with the newest turns; what is older comes in while somebody scrolls up.
  expect(lane.textContent).toContain(savedTexts().at(-1));
  expect(screen.queryByTestId("history-follow-banner")).toBeNull();
  expect(lane.textContent).not.toMatch(/saved history/i);
  expect(lane.textContent).not.toMatch(/not live/i);
});
