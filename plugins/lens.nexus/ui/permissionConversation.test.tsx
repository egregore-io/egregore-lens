// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useSyncExternalStore } from "react";
import type { WaitingAgentSource } from "@/ports/attention";
import { WaitingAgentGroup } from "@/ui/features/attention/WaitingAgentRequests";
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

it("shows an agy edit in Agents waiting and routes exact-lane approvals through the composer", async () => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  const gatewayUrl = "http://gateway";
  const authority = { agentId: "a_one", sessionId: "s_one" };
  const binding = { ...authority, runtimeId: "rt_one" };
  const listeners = new Map<string, Set<(event: unknown) => void>>();
  const surfaces = new Map<string, SurfaceRender>();
  const bindWaiting = vi.fn<(source: WaitingAgentSource) => void>();
  const invoke = vi.fn(async (verb: string, args?: Record<string, unknown>) => {
    switch (verb) {
      case "status": return { configured: true, connected: true, writeAuthenticated: true, gatewayUrl, recordingMode: "gateway" };
      case "members": return { members: [{ name: "coordinator", ...authority, agent: "agy", presence: "busy" }] };
      case "threads": return { threads: [] };
      case "session_transcript": return { events: [] };
      case "observe_tail": return { turnActive: false, events: [] };
      case "queue_snapshot": return { ...authority, target: "coordinator", commands: [], seq: 0, revision: 0 };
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
      const subscribers = listeners.get(name) ?? new Set<(event: unknown) => void>();
      subscribers.add(handler);
      listeners.set(name, subscribers);
      return Object.assign(() => { subscribers.delete(handler); }, { ready: Promise.resolve() });
    } },
    storage: { get: (_key: string, fallback: unknown) => fallback, set: vi.fn() },
    chatPlane: createChatPlaneContract(), fail: vi.fn(),
    waitingAgentRequests: { bind: bindWaiting },
  } as unknown as PluginContext;
  await plugin.activate(ctx);
  const Conversation = surfaces.get("nexus-conversation")!;
  const waitingSource = bindWaiting.mock.calls[0][0];
  function AgentsWaiting() {
    const requests = useSyncExternalStore(waitingSource.subscribe, waitingSource.getSnapshot);
    return <WaitingAgentGroup requests={requests} />;
  }
  const lane = (agent: typeof authority) =>
    <Conversation params={{ mode: "session", target: "coordinator", ...agent, gatewayUrl }} active updateParams={() => {}} />;
  const view = render(lane(authority));
  const waitingView = render(<AgentsWaiting />);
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
  const emit = (frame: unknown) => act(() => listeners.get("hook-requests")!.forEach(
    handler => handler({ ...watch, kind: "frame", frame })));
  const agyEdit = {
    ...permission("edit"),
    params: {
      sessionId: binding.sessionId,
      toolCall: {
        toolCallId: "edit",
        title: "Edit: /tmp/agy-approval.txt",
        kind: "edit",
        status: "pending",
        rawInput: {
          tool: "Edit",
          command: "/tmp/agy-approval.txt",
          path: "/tmp/agy-approval.txt",
          file_path: "/tmp/agy-approval.txt",
          cwd: "/tmp",
        },
      },
      options: [
        { optionId: "allow_once", kind: "allow_once", name: "Approve" },
        { optionId: "reject_once", kind: "reject_once", name: "Reject" },
      ],
    },
  };
  emit({ ...binding, t: "acp.requests.snapshot", streamIncarnation: "inc", seq: 0,
    items: [permission("r1"), permission("r2"), permission("r3"), agyEdit] });
  const waiting = within(await screen.findByRole("region", { name: "Agents waiting" }));
  fireEvent.click(waiting.getByRole("button", { name: /Wants to edit a file.*agy-approval\.txt/ }));
  expect(waitingSource.getSnapshot().find((request) => request.kind === "edit")?.quickActions)
    .toEqual({ allow: "allow_once", deny: "reject_once" });
  expect(waiting.getByRole("button", { name: /^(Approve|Allow once)$/ })).toBeTruthy();
  expect(waiting.getByRole("button", { name: /^(Reject|Deny)$/ })).toBeTruthy();
  expect(waiting.queryByText(/private context/)).toBeNull();
  emit({ ...binding, t: "acp.request.settled", requestId: "edit", state: "settled", resolvedBy: "tui",
    streamIncarnation: "inc", seq: 1, settledAtMs: Date.now() });
  expect(waiting.queryByRole("button", { name: /Wants to edit a file.*agy-approval\.txt/ })).toBeNull();
  waitingView.unmount();

  const approval = await screen.findByRole("button", { name: "Allow just once" });
  const approvalBar = within(approval.closest(".lens-composer-auxbar")! as HTMLElement);
  expect(approvalBar.getByText("coordinator · agy")).toBeTruthy();
  expect(approvalBar.getByText("Run Bash")).toBeTruthy();
  expect(approvalBar.getAllByText(/echo preview/).length).toBeGreaterThan(0);
  // Raw arguments stay in the collapsed disclosure, outside the inline preview.
  expect(approvalBar.getByText(/private context/).closest(".lens-composer-auxbar-details"))
    .toHaveProperty("dataset", expect.objectContaining({ open: "false" }));
  const replies = () => invoke.mock.calls.filter(([verb]) => verb === "hook_request_reply");
  expect(replies()).toHaveLength(0);
  view.rerender(lane({ agentId: "a_other", sessionId: "s_other" }));
  expect(screen.queryByRole("button", { name: "Allow just once" })).toBeNull();
  view.rerender(lane(authority));
  await screen.findByRole("button", { name: "Allow just once" });
  emit({ ...binding, t: "acp.request.settled", requestId: "r1", state: "settled", resolvedBy: "tui",
    streamIncarnation: "inc", seq: 2, settledAtMs: Date.now() });
  fireEvent.click(screen.getByRole("button", { name: "Allow just once" }));
  await waitFor(() => expect(replies()).toHaveLength(1));
  expect(replies()[0][1]).toMatchObject({ ...authority, requestId: "r2", outcome: { outcome: "selected", optionId: "cancel" } });
  await waitFor(() => expect((screen.getByRole("button", { name: "Cancel request" }) as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(screen.getByRole("button", { name: "Cancel request" }));
  await waitFor(() => expect(screen.queryByRole("button", { name: "Cancel request" })).toBeNull());
  expect(replies()[1][1]).toMatchObject({ ...authority, requestId: "r3", outcome: { outcome: "cancelled" } });
  expect(invoke.mock.calls.filter(([verb]) => verb === "post" || verb === "prompt")).toHaveLength(0);
});

it("says in the chat of an agent at work that its requests cannot be read, and stops saying it", async () => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  const gatewayUrl = "http://gateway";
  const authority = { agentId: "a_one", sessionId: "s_one" };
  const stopped = { agentId: "a_two", sessionId: "s_two" };
  const listeners = new Map<string, Set<(event: unknown) => void>>();
  const surfaces = new Map<string, SurfaceRender>();
  let readable = false;
  const invoke = vi.fn(async (verb: string) => {
    switch (verb) {
      case "status": return { configured: true, connected: true, writeAuthenticated: true, gatewayUrl, recordingMode: "gateway" };
      case "members": return { members: [{ name: "coordinator", ...authority, agent: "agy", presence: "waiting" },
        { name: "resting", ...stopped, agent: "agy", presence: "offline" }] };
      case "threads": return { threads: [] };
      case "session_transcript": return { events: [] };
      case "observe_tail": return { turnActive: false, events: [] };
      case "queue_snapshot": return { ...authority, target: "coordinator", commands: [], seq: 0, revision: 0 };
      case "hook_requests_global": if (readable) return { items: [] }; throw new Error("Gateway refused permissions (503)");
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
      const subscribers = listeners.get(name) ?? new Set<(event: unknown) => void>();
      listeners.set(name, subscribers.add(handler));
      return Object.assign(() => { subscribers.delete(handler); }, { ready: Promise.resolve() });
    } },
    storage: { get: (_key: string, fallback: unknown) => fallback, set: vi.fn() },
    chatPlane: createChatPlaneContract(), fail: vi.fn(), waitingAgentRequests: { bind: vi.fn() },
  } as unknown as PluginContext;
  await plugin.activate(ctx);
  const Conversation = surfaces.get("nexus-conversation")!;
  const chat = (target: string, agent: typeof authority) =>
    <Conversation params={{ mode: "session", target, ...agent, gatewayUrl }} active updateParams={() => {}} />;
  const words = /Permission requests cannot be read right now\. If the agent waits, it may be waiting for you\./;
  const view = render(chat("coordinator", authority));
  await waitFor(() => expect(invoke.mock.calls.some(([verb]) => verb === "hook_requests_watch")).toBe(true));
  const [, watch] = invoke.mock.calls.find(([verb]) => verb === "hook_requests_watch") as unknown as [string, object];
  const lose = () => act(() => listeners.get("hook-requests")!.forEach(handler => handler({ ...watch, kind: "disconnected" })));
  lose();
  await screen.findByText(words, undefined, { timeout: 4_000 });
  view.rerender(chat("resting", stopped));
  expect(screen.queryByText(words)).toBeNull();
  view.rerender(chat("coordinator", authority));
  await screen.findByText(words, undefined, { timeout: 4_000 });
  readable = true;
  await waitFor(() => expect(screen.queryByText(words)).toBeNull(), { timeout: 12_000 });
}, 25_000);
