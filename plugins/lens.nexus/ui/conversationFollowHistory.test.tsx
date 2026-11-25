// @vitest-environment jsdom
// A lane following its saved history says so (stopgap, 2026-11-25): a small
// visible mark that it is not live, gone once the lane is live again.
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { makeConversation } from "./components/Conversation";
import { NexusUi } from "./runtime";
import type { PluginContext } from "./plugin-api";

vi.mock("@/stores/ai/providers", () => ({
  useProviderPort: () => ({ listProviders: async () => ({ groups: [] }) }),
}));

const authority = { agentId: "agent", sessionId: "session" };
const disposers: Array<() => void> = [];

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
});
afterEach(() => {
  cleanup();
  for (const dispose of disposers.splice(0)) dispose();
  vi.unstubAllGlobals();
});

async function mount() {
  const ctx = {
    backend: { invoke: vi.fn(async (verb: string) => {
      if (verb === "status") return { configured: true, connected: true, writeAuthenticated: true,
        gatewayUrl: "http://gateway", recordingMode: "gateway" };
      if (verb === "members") return { members: [{ name: "one", ...authority, agent: "claude", presence: "online" }] };
      if (verb === "threads") return { threads: [] };
      if (verb === "runtimes") return { runtimes: [] };
      if (verb === "observe_tail") return { events: [{ id: "live", role: "agent", when: 2, text: "live reply" }], turnActive: false };
      if (verb === "session_transcript") return { events: [], recording_warning: null };
      if (verb === "history") return { messages: [] };
      return {};
    }) },
    events: { on: () => () => {} },
    storage: { get: (_key: string, fallback: unknown) => fallback, set: async () => {} },
    fail: vi.fn(), chatPlane: createChatPlaneContract(),
  } as unknown as PluginContext;
  const ui = new NexusUi(ctx);
  disposers.push(() => ui.dispose());
  await ui.store.refresh();
  const Conversation = makeConversation(ui);
  render(<Conversation params={{ mode: "session", target: "one", ...authority }} active updateParams={() => {}} />);
  await act(async () => {});
  return { ui, key: ui.sessionLaneKey("one", authority) };
}

it("marks a lane that follows its saved history as not live, and clears the mark once it is live", async () => {
  const { ui, key } = await mount();
  expect(screen.queryByTestId("history-follow-banner")).toBeNull();
  act(() => ui.sessionStream.setFollowingHistory(key, true));
  const banner = screen.getByTestId("history-follow-banner");
  expect(banner.getAttribute("role")).toBe("status");
  expect(banner.textContent).toMatch(/saved history/i);
  expect(banner.textContent).toMatch(/not live/i);
  act(() => ui.sessionStream.setFollowingHistory(key, false));
  expect(screen.queryByTestId("history-follow-banner")).toBeNull();
});
