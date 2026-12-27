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
      case "members": return { members: [{ name: "coordinator", ...authority, agent: "claude", presence: "online" }] };
      case "threads": return { threads: [] };
      case "queue_snapshot": return { ...authority, target: "coordinator", commands: [], seq: 0, revision: 0 };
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
  render(<Conversation params={{ mode: "session", target: "coordinator", ...authority, gatewayUrl }} active updateParams={() => {}} />);
  await screen.findByText("We can keep talking.");
  const dock = within(await screen.findByRole("region", { name: "Pinned interactive elements" }));
  const composer = screen.getByPlaceholderText(/Message coordinator…/);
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
  const envelope = JSON.stringify({ type: "ask-user", source: "coordinator", payload: { id: "ask_channel", questions: [{
    id: "ship", header: "Ship", question: "Ship tonight?", options: [{ label: "Yes" }, { label: "Wait" }],
  }] } });
  const invoke = vi.fn(async (verb: string) => {
    switch (verb) {
      case "status": return { configured: true, connected: true, writeAuthenticated: true, gatewayUrl: "http://gateway" };
      case "members": return { members: [{ name: "coordinator", agentId: "a_one", sessionId: "s_one", agent: "claude", presence: "online" }] };
      case "threads": return { threads: [{ name: "general", members: ["Principal One", "coordinator"], lastAt: 1 }] };
      case "thread_history": return { entries: [{ from: "coordinator", when: 1, summary: null, body: envelope }] };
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
    storage: { get: (key: string, fallback: unknown) => key === "identity" ? { name: "Principal One" } : fallback, set: vi.fn() },
    chatPlane: createChatPlaneContract(), fail: vi.fn(),
  } as unknown as PluginContext;
  await plugin.activate(ctx);
  const Conversation = surfaces.get("nexus-conversation")!;
  render(<Conversation params={{ mode: "thread", target: "general" }} active updateParams={() => {}} />);
  const dock = within(await screen.findByRole("region", { name: "Pinned interactive elements" }));
  expect(dock.getByText("1 question from coordinator")).toBeTruthy();
  fireEvent.click(dock.getByRole("radio", { name: /Wait/ }));
  fireEvent.click(dock.getByRole("button", { name: "Send answers" }));
  await waitFor(() => expect(invoke.mock.calls.filter(([verb]) => verb === "post")).toHaveLength(1));
  const [, posted] = invoke.mock.calls.find(([verb]) => verb === "post")! as unknown as [string, { thread: string; message: string }];
  expect(posted.thread).toBe("general");
  expect(parseAskUserMarker(posted.message)).toMatchObject({ kind: "answers", setId: "ask_channel", answers: { ship: "Wait" } });
});

it("pages a multi-question ask-user command card one question per page in a chat pane", async () => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  const gatewayUrl = "http://gateway";
  const authority = { agentId: "a_coordinator", sessionId: "s_coordinator" };
  const envelope = JSON.stringify({
    type: "ask-user",
    source: "coordinator",
    payload: {
      id: "ask_226eba21fbab",
      questions: [
        {
          id: "lodger",
          header: "Lodger",
          question: "Relaunch Lodger fresh?",
          options: [
            { label: "Relaunch now (Recommended)", description: "You run the remove; I launch the new one" },
            { label: "Later" },
          ],
        },
        {
          id: "arch",
          header: "Arch plan",
          question: "Turn the #Nexus architecture into phased tickets?",
          options: [
            { label: "Yes, phase 1 (Recommended)", description: "Grants, allow/ask/deny, Lens card, revoke list" },
            { label: "Keep discussing" },
          ],
        },
        {
          id: "paging",
          header: "Paging",
          question: "Does this card show one question per page, with Back, Next and 3 of 3?",
          options: [{ label: "Yes" }, { label: "No" }],
        },
      ],
    },
  });
  const invoke = vi.fn(async (verb: string, args?: Record<string, unknown>) => {
    switch (verb) {
      case "status": return { configured: true, connected: true, writeAuthenticated: true, gatewayUrl, recordingMode: "gateway" };
      case "members": return { members: [{ name: "coordinator", ...authority, agent: "claude", presence: "online" }] };
      case "threads": return { threads: [] };
      case "queue_snapshot": return { ...authority, target: "coordinator", commands: [], seq: 0, revision: 0 };
      case "session_transcript": return { events: [] };
      case "observe_tail": return { turnActive: false, events: [
        { id: "cmd_ask", role: "agent", when: 1, text: envelope },
      ] };
      case "prompt": return { ok: true, status: "accepted", ...authority, commandId: "cmd_reply", clientMessageId: args?.clientMessageId };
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
  render(<Conversation params={{ mode: "session", target: "coordinator", ...authority, gatewayUrl }} active updateParams={() => {}} />);

  const dock = within(await screen.findByRole("region", { name: "Pinned interactive elements" }));
  expect(dock.getByText("3 questions from coordinator")).toBeTruthy();
  // Only ONE question is visible at a time — never all 3 stacked.
  expect(dock.getAllByTestId("ask-user-question")).toHaveLength(1);
  expect(dock.getByText("Relaunch Lodger fresh?")).toBeTruthy();
  expect(dock.queryByText("Turn the #Nexus architecture into phased tickets?")).toBeNull();
  expect(dock.queryByText(/Does this card show one question per page/)).toBeNull();
  expect(dock.getByText("1 of 3")).toBeTruthy();
  const backBtn = dock.getByRole("button", { name: "Back" }) as HTMLButtonElement;
  const nextBtn = dock.getByRole("button", { name: "Next" }) as HTMLButtonElement;
  expect(backBtn.disabled).toBe(true);
  expect(nextBtn.disabled).toBe(false);

  // Page 1 -> answer and click Next -> Page 2.
  fireEvent.click(dock.getByRole("radio", { name: /Relaunch now/ }));
  fireEvent.click(nextBtn);
  expect(dock.getAllByTestId("ask-user-question")).toHaveLength(1);
  expect(dock.getByText("2 of 3")).toBeTruthy();
  expect(dock.getByText("Turn the #Nexus architecture into phased tickets?")).toBeTruthy();
  expect(backBtn.disabled).toBe(false);

  // Page 2 -> answer and press Enter -> advances to Page 3 without posting early.
  const archChoice = dock.getByRole("radio", { name: /Yes, phase 1/ });
  fireEvent.click(archChoice);
  fireEvent.keyDown(archChoice, { key: "Enter" });
  expect(invoke.mock.calls.filter(([verb]) => verb === "prompt")).toHaveLength(0);
  expect(dock.getAllByTestId("ask-user-question")).toHaveLength(1);
  expect(dock.getByText("3 of 3")).toBeTruthy();
  expect(dock.getByText(/Does this card show one question per page/)).toBeTruthy();
  expect(nextBtn.disabled).toBe(true);

  // Back preserves Q2's selection, then Next returns to 3 of 3 and Send posts all 3 answers.
  fireEvent.click(backBtn);
  expect(dock.getByText("2 of 3")).toBeTruthy();
  expect(dock.getByRole("radio", { name: /Yes, phase 1/ }).getAttribute("aria-checked")).toBe("true");
  fireEvent.click(nextBtn);
  expect(dock.getByText("3 of 3")).toBeTruthy();
  fireEvent.click(dock.getByRole("radio", { name: /^Yes$/ }));
  fireEvent.click(dock.getByRole("button", { name: "Send answers" }));

  await waitFor(() => expect(invoke.mock.calls.filter(([verb]) => verb === "prompt")).toHaveLength(1));
  const [, args] = invoke.mock.calls.find(([verb]) => verb === "prompt")!;
  expect(parseAskUserMarker(String(args?.message))).toMatchObject({
    kind: "answers",
    setId: "ask_226eba21fbab",
    answers: {
      lodger: "Relaunch now",
      arch: "Yes, phase 1",
      paging: "Yes",
    },
  });
});

it("pages a multi-question lens_ask_user tool call one question per page in a chat pane", async () => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  const gatewayUrl = "http://gateway";
  const authority = { agentId: "a_coordinator", sessionId: "s_coordinator" };
  const toolArgs = {
    questions: [
      { id: "db", header: "Database", question: "Which database?", options: [{ label: "PostgreSQL" }, { label: "SQLite" }] },
      { id: "cache", header: "Cache", question: "Use Redis?", options: [{ label: "Yes" }, { label: "No" }] },
    ],
  };
  const toolResult = JSON.stringify({ status: "pending", set_id: "ask_tool_multi", question_ids: ["db", "cache"], expires_at: null });
  const invoke = vi.fn(async (verb: string, args?: Record<string, unknown>) => {
    switch (verb) {
      case "status": return { configured: true, connected: true, writeAuthenticated: true, gatewayUrl, recordingMode: "gateway" };
      case "members": return { members: [{ name: "coordinator", ...authority, agent: "claude", presence: "online" }] };
      case "threads": return { threads: [] };
      case "queue_snapshot": return { ...authority, target: "coordinator", commands: [], seq: 0, revision: 0 };
      case "session_transcript": return { events: [] };
      case "observe_tail": return { turnActive: false, events: [
        { id: "tool_ask", role: "agent", when: 1, text: "", tool: { id: "t1", name: "mcp__lens__lens_ask_user", status: "done", args: JSON.stringify(toolArgs), result: toolResult } },
      ] };
      case "prompt": return { ok: true, status: "accepted", ...authority, commandId: "cmd_tool_reply", clientMessageId: args?.clientMessageId };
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
  render(<Conversation params={{ mode: "session", target: "coordinator", ...authority, gatewayUrl }} active updateParams={() => {}} />);

  const dock = within(await screen.findByRole("region", { name: "Pinned interactive elements" }));
  expect(dock.getAllByTestId("ask-user-question")).toHaveLength(1);
  expect(dock.getByText("1 of 2")).toBeTruthy();
  expect(dock.getByText("Which database?")).toBeTruthy();
  expect(dock.queryByText("Use Redis?")).toBeNull();

  fireEvent.click(dock.getByRole("radio", { name: /PostgreSQL/ }));
  fireEvent.click(dock.getByRole("button", { name: "Next" }));
  expect(dock.getAllByTestId("ask-user-question")).toHaveLength(1);
  expect(dock.getByText("2 of 2")).toBeTruthy();
  expect(dock.getByText("Use Redis?")).toBeTruthy();
  fireEvent.click(dock.getByRole("radio", { name: /^Yes$/ }));
  fireEvent.click(dock.getByRole("button", { name: "Send answers" }));

  await waitFor(() => expect(invoke.mock.calls.filter(([verb]) => verb === "prompt")).toHaveLength(1));
  const [, args] = invoke.mock.calls.find(([verb]) => verb === "prompt")!;
  expect(parseAskUserMarker(String(args?.message))).toMatchObject({
    kind: "answers",
    setId: "ask_tool_multi",
    answers: { db: "PostgreSQL", cache: "Yes" },
  });
});
