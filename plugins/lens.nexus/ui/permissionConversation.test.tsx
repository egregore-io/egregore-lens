// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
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

it("routes the exact lane's approval and cancellation through the shared composer control", async () => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  const gatewayUrl = "http://gateway";
  const authority = { agentId: "a_one", sessionId: "s_one" };
  const binding = { ...authority, runtimeId: "rt_one" };
  const listeners = new Map<string, (event: unknown) => void>();
  const surfaces = new Map<string, SurfaceRender>();
  const invoke = vi.fn(async (verb: string, args?: Record<string, unknown>) => {
    switch (verb) {
      case "status": return { configured: true, connected: true, writeAuthenticated: true, gatewayUrl, recordingMode: "gateway" };
      case "members": return { members: [{ name: "trisha", ...authority, agent: "agy", presence: "busy" }] };
      case "threads": return { threads: [] };
      case "session_transcript": return { events: [] };
      case "observe_tail": return { turnActive: false, events: [] };
      case "queue_snapshot": return { ...authority, target: "trisha", commands: [], seq: 0, revision: 0 };
      case "hook_request_reply": return {
        requestId: args?.requestId, state: "settled", resolvedBy: "lens", settledAtMs: Date.now(),
      };
      default: return { ok: true };
    }
  });
  const ctx = {
    manifest: { id: "lens.nexus", version: "0.0.1" },
    backend: { invoke },
    surfaces: { bind: (key: string, surface: SurfaceRender) => surfaces.set(key, surface) },
    commands: { bind: vi.fn() }, rail: { bind: vi.fn() }, projectIntegrations: { bind: vi.fn() },
    plugins: { bind: vi.fn() }, nav: { openSurface: vi.fn() },
    events: { on: (name: string, handler: (event: unknown) => void) => {
      listeners.set(name, handler);
      return Object.assign(() => listeners.delete(name), { ready: Promise.resolve() });
    } },
    storage: { get: (_key: string, fallback: unknown) => fallback, set: vi.fn() },
    chatPlane: createChatPlaneContract(), fail: vi.fn(),
  } as unknown as PluginContext;
  await plugin.activate(ctx);
  const Conversation = surfaces.get("nexus-conversation")!;
  const lane = (agent: typeof authority) =>
    <Conversation params={{ mode: "session", target: "trisha", ...agent, gatewayUrl }} active updateParams={() => {}} />;
  const view = render(lane(authority));
  const watches = () => invoke.mock.calls.filter(([verb]) => verb === "hook_requests_watch");
  await waitFor(() => expect(watches()).toHaveLength(1));
  const watch = watches()[0][1];
  const permission = (requestId: string) => ({
    ...binding, harness: "agy", method: "session/request_permission", requestId,
    createdAtMs: Date.now(), deadlineMs: 30_000, deadlineAtMs: Date.now() + 30_000,
    params: {
      sessionId: binding.sessionId,
      toolCall: { toolCallId: requestId, title: "Run Bash", rawInput: { command: "echo preview", unrelated: "private context" } },
      options: [{ optionId: "cancel", kind: "allow_once", name: "Allow just once" }],
    },
  });
  const emit = (frame: unknown) => act(() => listeners.get("hook-requests")!({ ...watch, kind: "frame", frame }));
  emit({ ...binding, t: "acp.requests.snapshot", streamIncarnation: "inc", seq: 0,
    items: [permission("r1"), permission("r2"), permission("r3")] });
  const approval = await screen.findByRole("button", { name: "Allow just once" });
  expect(approval.closest(".lens-composer-auxbar")).toBeTruthy();
  expect(screen.getByText("trisha · agy")).toBeTruthy();
  expect(screen.getByText("Run Bash")).toBeTruthy();
  expect(screen.getByText(/echo preview/)).toBeTruthy();
  expect(screen.queryByText(/private context/)).toBeNull();
  const replies = () => invoke.mock.calls.filter(([verb]) => verb === "hook_request_reply");
  expect(replies()).toHaveLength(0);
  view.rerender(lane({ agentId: "a_other", sessionId: "s_other" }));
  expect(screen.queryByRole("button", { name: "Allow just once" })).toBeNull();
  view.rerender(lane(authority));
  await screen.findByRole("button", { name: "Allow just once" });
  emit({ ...binding, t: "acp.request.settled", requestId: "r1", state: "settled", resolvedBy: "tui",
    streamIncarnation: "inc", seq: 1, settledAtMs: Date.now() });
  fireEvent.click(screen.getByRole("button", { name: "Allow just once" }));
  await waitFor(() => expect(replies()).toHaveLength(1));
  expect(replies()[0][1]).toMatchObject({ ...authority, requestId: "r2", outcome: { outcome: "selected", optionId: "cancel" } });
  await waitFor(() => expect((screen.getByRole("button", { name: "Cancel request" }) as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(screen.getByRole("button", { name: "Cancel request" }));
  await waitFor(() => expect(screen.queryByRole("button", { name: "Cancel request" })).toBeNull());
  expect(replies()[1][1]).toMatchObject({ ...authority, requestId: "r3", outcome: { outcome: "cancelled" } });
  expect(invoke.mock.calls.filter(([verb]) => verb === "post" || verb === "prompt")).toHaveLength(0);
});
