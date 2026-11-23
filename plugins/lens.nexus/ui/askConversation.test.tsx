// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { isSpecialChatRenderKind } from "@/ui/features/chat/rendering/chatRenderRegistry";
import { parseAskUserMarker } from "@/ui/features/chat/askUser/askUserModel";
import { NEXUS_INTERACTIVE_ELEMENT_KIND } from "./interactiveElements";
import type { PluginContext, SurfaceRender } from "./plugin-api";
import plugin from "./index";

vi.mock("@/stores/ai/providers", () => ({
  useProviderPort: () => ({ listProviders: async () => ({ groups: [] }) }),
}));

afterEach(() => {
  cleanup();
  plugin.deactivate?.();
  vi.unstubAllGlobals();
  localStorage.clear();
});

it("takes a live transcript ask through the ordinary prompt of that exact agent", async () => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  const gatewayUrl = "http://gateway";
  const authority = { agentId: "a_one", sessionId: "s_one" };
  const ask = { set_id: "ask_demo", questions: [{
    id: "widgets", header: "Widgets", question: "Which widgets?",
    options: [{ label: "Core four" }, { label: "All widgets" }],
  }] };
  const invoke = vi.fn(async (verb: string, args?: Record<string, unknown>) => {
    switch (verb) {
      case "status": return { configured: true, connected: true, writeAuthenticated: true, gatewayUrl, recordingMode: "gateway" };
      case "members": return { members: [{ name: "trisha", ...authority, agent: "claude", presence: "online" }] };
      case "threads": return { threads: [] };
      case "queue_snapshot": return { ...authority, target: "trisha", commands: [], seq: 0, revision: 0 };
      case "session_transcript": return { events: [] };
      case "observe_tail": return { turnActive: false, events: [
        { id: "ask", role: "agent", when: 1, text: JSON.stringify(ask) },
        { id: "note", role: "agent", when: 2, text: "[lens_ask_user ask_demo · question widgets]\nCore four includes the clock." },
        { id: "next", role: "agent", when: 3, text: "We can keep talking." },
      ] };
      case "prompt": return { ok: true, status: "accepted", ...authority, commandId: "cmd_ask", clientMessageId: args?.clientMessageId };
      default: return {};
    }
  });
  const surfaces = new Map<string, SurfaceRender>();
  const ctx = {
    manifest: { id: "lens.nexus", version: "0.0.1" },
    backend: { invoke },
    surfaces: { bind: (key: string, surface: SurfaceRender) => surfaces.set(key, surface) },
    commands: { bind: vi.fn() }, rail: { bind: vi.fn() }, projectIntegrations: { bind: vi.fn() },
    plugins: { bind: vi.fn() }, nav: { openSurface: vi.fn() }, events: { on: () => () => {} },
    storage: { get: (_key: string, fallback: unknown) => fallback, set: vi.fn() },
    chatPlane: createChatPlaneContract(), fail: vi.fn(),
  } as unknown as PluginContext;
  await plugin.activate(ctx);
  const Conversation = surfaces.get("nexus-conversation")!;
  render(<Conversation params={{ mode: "session", target: "trisha", ...authority, gatewayUrl }} active updateParams={() => {}} />);
  await screen.findByText("We can keep talking.");
  const dock = within(await screen.findByRole("region", { name: "Pinned interactive elements" }));
  const composer = screen.getByPlaceholderText(/Prompt session/);
  fireEvent.change(composer, { target: { value: "Separate conversation draft" } });
  fireEvent.click(dock.getByRole("button", { name: /Discuss Widgets/ }));
  const thread = within(dock.getByRole("region", { name: "Discussion about Widgets" }));
  expect(thread.getByText("Core four includes the clock.")).toBeTruthy();
  fireEvent.change(thread.getByRole("textbox"), { target: { value: "Can I add another later?" } });
  fireEvent.click(dock.getByRole("radio", { name: /Core four/ }));
  expect(invoke.mock.calls.filter(([verb]) => verb === "prompt")).toHaveLength(0);
  fireEvent.click(thread.getByRole("button", { name: "Send reply about Widgets" }));
  await waitFor(() => expect(invoke.mock.calls.filter(([verb]) => verb === "prompt")).toHaveLength(1));
  fireEvent.click(dock.getByRole("button", { name: "Send answers" }));
  await waitFor(() => expect(screen.queryByRole("region", { name: "Pinned interactive elements" })).toBeNull());
  const prompts = invoke.mock.calls.filter(([verb]) => verb === "prompt");
  expect(prompts).toHaveLength(2);
  for (const [, args] of prompts) expect(args).toMatchObject({ ...authority, expectedGatewayUrl: gatewayUrl });
  expect(parseAskUserMarker(String(prompts[0][1]?.message))).toMatchObject({
    kind: "thread", setId: "ask_demo", questionId: "widgets", text: "Can I add another later?",
  });
  expect(parseAskUserMarker(String(prompts[1][1]?.message))).toMatchObject({
    kind: "answers", setId: "ask_demo", answers: { widgets: "Core four" },
  });
  expect(screen.getByText("1 answer sent")).toBeTruthy();
  expect(screen.getByDisplayValue("Separate conversation draft")).toBe(composer);
  plugin.deactivate?.();
  expect(isSpecialChatRenderKind(NEXUS_INTERACTIVE_ELEMENT_KIND)).toBe(false);
});

it("docks an ask-user command sent in a channel and posts the answers to that channel", async () => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  const envelope = JSON.stringify({ type: "ask-user", source: "trisha", payload: { id: "ask_channel", questions: [{
    id: "ship", header: "Ship", question: "Ship tonight?", options: [{ label: "Yes" }, { label: "Wait" }],
  }] } });
  const invoke = vi.fn(async (verb: string) => {
    switch (verb) {
      case "status": return { configured: true, connected: true, writeAuthenticated: true, gatewayUrl: "http://gateway" };
      case "members": return { members: [{ name: "trisha", agentId: "a_one", sessionId: "s_one", agent: "claude", presence: "online" }] };
      case "threads": return { threads: [{ name: "general", members: ["Earl Tan", "trisha"], lastAt: 1 }] };
      case "thread_history": return { entries: [{ from: "trisha", when: 1, summary: null, body: envelope }] };
      case "thread_metadata": return { metadata: {} };
      case "post": return { ok: true };
      default: return {};
    }
  });
  const surfaces = new Map<string, SurfaceRender>();
  const ctx = {
    manifest: { id: "lens.nexus", version: "0.0.1" },
    backend: { invoke },
    surfaces: { bind: (key: string, surface: SurfaceRender) => surfaces.set(key, surface) },
    commands: { bind: vi.fn() }, rail: { bind: vi.fn() }, projectIntegrations: { bind: vi.fn() },
    plugins: { bind: vi.fn() }, nav: { openSurface: vi.fn() }, events: { on: () => () => {} },
    storage: { get: (key: string, fallback: unknown) => key === "identity" ? { name: "Earl Tan" } : fallback, set: vi.fn() },
    chatPlane: createChatPlaneContract(), fail: vi.fn(),
  } as unknown as PluginContext;
  await plugin.activate(ctx);
  const Conversation = surfaces.get("nexus-conversation")!;
  render(<Conversation params={{ mode: "thread", target: "general" }} active updateParams={() => {}} />);
  const dock = within(await screen.findByRole("region", { name: "Pinned interactive elements" }));
  expect(dock.getByText("1 question from trisha")).toBeTruthy();
  fireEvent.click(dock.getByRole("radio", { name: /Wait/ }));
  fireEvent.click(dock.getByRole("button", { name: "Send answers" }));
  await waitFor(() => expect(invoke.mock.calls.filter(([verb]) => verb === "post")).toHaveLength(1));
  const [, posted] = invoke.mock.calls.find(([verb]) => verb === "post")! as unknown as [string, { thread: string; message: string }];
  expect(posted.thread).toBe("general");
  expect(parseAskUserMarker(posted.message)).toMatchObject({ kind: "answers", setId: "ask_channel", answers: { ship: "Wait" } });
});
