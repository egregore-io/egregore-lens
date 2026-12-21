// @vitest-environment jsdom
// Answering an agent's list item by item in its own session lane, through the
// whole real stack (the activated plugin, its Conversation surface, ChatPanel,
// the virtualized transcript, the house ChatTurn with the real Markdown
// renderer, the tray and the real composer). Only the backend is fake.
//
// A session row is the lane's agent speaking (never the operator); its words
// are proved only once its exact version is settled (attested final by the
// observe projection); answers go back as one prompt to that exact session.
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import type { PluginContext, SurfaceRender } from "./plugin-api";
import plugin from "./index";

vi.mock("@/stores/ai/providers", () => ({
  useProviderPort: () => ({ listProviders: async () => ({ groups: [] }) }),
}));

const AT = Date.UTC(2026, 10, 25, 3, 14, 0);
const gatewayUrl = "http://gateway";
const authority = { agentId: "a_planner", sessionId: "s_planner" };
const LIST = ["Three options for the build:", "", "1. Ship the fix now", "2. Hold for Checker", "3. Revert the references merge"].join("\n");

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
});

afterEach(() => {
  cleanup();
  plugin.deactivate?.();
  vi.unstubAllGlobals();
  localStorage.clear();
});

async function mount() {
  const invoke = vi.fn(async (verb: string, args?: Record<string, unknown>) => {
    switch (verb) {
      case "status":
        return { configured: true, connected: true, writeAuthenticated: true, gatewayUrl, recordingMode: "gateway",
          localOperatorName: "Human Supervisor" };
      case "members":
        return { members: [{ name: "planner", ...authority, agent: "claude", kind: "local.agent", tier: "agent", presence: "online" }] };
      case "threads":
        return { threads: [] };
      case "queue_snapshot":
        return { ...authority, target: "planner", commands: [], seq: 0, revision: 0 };
      case "session_transcript":
        return { events: [] };
      case "observe_tail":
        return {
          turnActive: false,
          events: [
            { id: "m_mine", messageId: "m_mine", role: "operator", when: AT - 2_000, text: "My own list:\n\n- mine\n- also mine", sourceSeq: 1, settled: true },
            { id: "m_settled", messageId: "m_settled", role: "agent", when: AT, text: LIST, sourceSeq: 2, settled: true },
            { id: "m_open", messageId: "m_open", role: "agent", when: AT + 1_000, text: "Still writing:\n\n- first\n- second", sourceSeq: 3 },
          ],
        };
      case "prompt":
        return { ok: true, status: "accepted", ...authority, commandId: "cmd_items", clientMessageId: args?.clientMessageId };
      default:
        return {};
    }
  });
  const surfaces = new Map<string, SurfaceRender>();
  const ctx = {
    manifest: { id: "lens.nexus", version: "0.0.1" },
    backend: { invoke },
    surfaces: { bind: (key: string, surface: SurfaceRender) => surfaces.set(key, surface) },
    commands: { bind: vi.fn() }, rail: { bind: vi.fn() }, projectIntegrations: { bind: vi.fn() },
    plugins: { bind: vi.fn() }, nav: { openSurface: vi.fn() }, events: { on: () => () => {} },
    storage: { get: (key: string, fallback: unknown) => (key === "identity" ? { name: "Human Supervisor" } : fallback), set: vi.fn() },
    chatPlane: createChatPlaneContract(), fail: vi.fn(),
  } as unknown as PluginContext;
  await plugin.activate(ctx);
  const Conversation = surfaces.get("nexus-conversation")!;
  return { Conversation, invoke };
}

async function rowWith(text: string): Promise<HTMLElement> {
  const words: HTMLElement = await screen.findByText(text);
  const row = words.closest("[data-chat-row-id]") as HTMLElement | null;
  if (!row) throw new Error(`no transcript row holds ${text}`);
  return row;
}

it("offers a reply per item on the agent's settled message in its session lane, and sends the answers as one prompt to that exact session", async () => {
  const { Conversation, invoke } = await mount();
  render(<Conversation params={{ mode: "session", target: "planner", ...authority, gatewayUrl }} active updateParams={() => {}} />);
  const row = await rowWith("Three options for the build:");
  const buttons = await within(row).findAllByRole("button", { name: /^Reply to item / });
  expect(buttons).toHaveLength(3);
  // Never on a message still being written, never on the operator's own words.
  const open = await rowWith("Still writing:");
  await waitFor(() => expect(open.querySelectorAll("li").length).toBe(2));
  expect(within(open).queryAllByRole("button", { name: /^Reply to item / })).toEqual([]);
  const mine = (await screen.findByText(/^My own list:/)).closest("[data-chat-row-id]") as HTMLElement;
  expect(within(mine).queryAllByRole("button", { name: /^Reply to item / })).toEqual([]);
  expect(screen.getAllByRole("button", { name: /^Reply to item / })).toHaveLength(3);
  fireEvent.click(buttons[1]!);
  fireEvent.change(screen.getByRole("textbox", { name: "Your reply to 2. Hold for Checker" }), { target: { value: "hold it" } });
  fireEvent.click(screen.getByRole("button", { name: "Send" }));
  await waitFor(() => expect(invoke.mock.calls.filter(([verb]) => verb === "prompt")).toHaveLength(1));
  const [, prompt] = invoke.mock.calls.find(([verb]) => verb === "prompt")! as unknown as [string, Record<string, unknown>];
  expect(prompt).toMatchObject({ ...authority, expectedGatewayUrl: gatewayUrl });
  expect(prompt.message).toBe(["> Quoting planner, 2026-11-25 03:14 UTC:", "> 2. Hold for Checker", "", "hold it"].join("\n"));
  await waitFor(() => expect(screen.queryAllByRole("textbox", { name: /^Your reply to / })).toEqual([]));
});
