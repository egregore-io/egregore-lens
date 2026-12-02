// @vitest-environment jsdom
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";

import { createChatPlaneContract } from "@/plugin/chat-plane";
import { createPluginEvents } from "@/plugin/runtime/pluginEvents";
import manifest from "../lens-plugin.json";
import plugin from "./index";
import type { PluginContext, SurfaceRender } from "./plugin-api";

vi.mock("@/stores/ai/providers", () => ({
  useProviderPort: () => ({ listProviders: async () => ({ groups: [] }) }),
}));

// Start the actual plugin host only inside the test launcher's private network
// and data directories. The React process talks to it solely over stdio.
function pythonHost() {
  const child = spawn("scripts/test-python", [
    "-sq", "plugins/lens.nexus/lens_nexus_plugin/tests/hook_composer_gateway.py::test_bridge",
  ], { env: { ...process.env, LENS_TEST_NETWORK: "loopback" }, stdio: "pipe" });
  const pending = new Map<number, { resolve: (value: unknown) => void; reject: (e: Error) => void }>();
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  let next = 0;
  let diagnostics = "";
  child.stderr.on("data", (chunk: Buffer) => { diagnostics += chunk.toString().slice(-2048); });
  createInterface({ input: child.stdout }).on("line", (line) => {
    if (!line.startsWith("{")) { diagnostics += line.slice(-512); return; }
    const msg = JSON.parse(line);
    if (msg.type === "event") {
      for (const cb of listeners.get(msg.event) ?? []) cb(msg.payload);
    } else if (msg.type === "response") {
      const call = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.ok) call?.resolve(msg.result);
      else call?.reject(new Error(msg.error));
    }
  });
  const done = new Promise<number | null>((resolve) => child.once("close", (code) => {
    for (const { reject } of pending.values()) reject(new Error("Python fixture exited " + diagnostics.slice(-2000)));
    resolve(code);
  }));
  return {
    call<T>(command: string, args?: unknown): Promise<T> {
      const id = ++next;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve: (value) => resolve(value as T), reject });
        child.stdin.write(JSON.stringify({ id, command, args }) + "\n");
      });
    },
    on(name: string, handler: (payload: unknown) => void) {
      const handlers = listeners.get(name) ?? new Set();
      handlers.add(handler);
      listeners.set(name, handlers);
      return () => handlers.delete(handler);
    },
    async close() {
      child.stdin.end();
      const stop = setTimeout(() => child.kill("SIGTERM"), 4000);
      try { expect(await done, diagnostics.slice(-2200)).toBe(0); } finally { clearTimeout(stop); }
    },
  };
}

// Opt-in because the guarded backend launcher requires Linux user/network namespaces.
it.skipIf(process.env.LENS_HOOK_E2E !== "1")("carries a composer click to Gateway and retires a terminal-first request", async () => {
  const host = pythonHost();
  const authority = { agentId: "a_fixture", sessionId: "s_fixture" };
  const surfaces = new Map<string, SurfaceRender>();
  const previous = window.lensElectron;
  try {
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
    const gatewayUrl = await host.call<string>("fixture.gateway");
    window.lensElectron = { invoke: host.call, on: host.on } as unknown as typeof window.lensElectron;
    const invoke = vi.fn(async (verb: string, args?: unknown) => {
      if (verb.startsWith("hook_request")) return host.call("nexus." + verb, args);
      switch (verb) {
        case "status": return { configured: true, connected: true, writeAuthenticated: true, gatewayUrl };
        case "members": return { members: [{ name: "Fixture", ...authority, agent: "agy", presence: "busy" }] };
        case "threads": return { threads: [] };
        case "session_transcript": return { events: [] };
        case "observe_tail": return { turnActive: false, events: [] };
        case "queue_snapshot": return { ...authority, target: "Fixture", commands: [], seq: 0, revision: 0 };
        default: return { ok: true };
      }
    });
    await plugin.activate({
      manifest, backend: { invoke }, events: createPluginEvents(manifest.capabilities),
      surfaces: { bind: (key: string, surface: SurfaceRender) => surfaces.set(key, surface) },
      commands: { bind: vi.fn() }, rail: { bind: vi.fn() }, projectIntegrations: { bind: vi.fn() },
      plugins: { bind: vi.fn() }, nav: { openSurface: vi.fn() }, fail: vi.fn(),
      storage: { get: (_key: string, fallback: unknown) => fallback, set: vi.fn() },
      chatPlane: createChatPlaneContract(),
    } as unknown as PluginContext);
    const Conversation = surfaces.get("nexus-conversation")!;
    render(<Conversation active params={{ mode: "session", target: "Fixture", ...authority, gatewayUrl }} updateParams={() => {}} />);
    const approve = await screen.findByRole("button", { name: "Permit fixture once" }, { timeout: 5000 });
    expect(approve.closest(".lens-composer-auxbar")).toBeTruthy();
    expect(screen.getByText("First synthetic command")).toBeTruthy();
    expect(await host.call("fixture.posts")).toEqual([]);
    fireEvent.click(approve);
    await screen.findByText("Second synthetic command");
    const expected = [{ path: "/api/v1/sessions/s_fixture/acp-requests/click/respond",
      body: { runtimeId: "rt_fixture", method: "session/request_permission", outcome: { outcome: "selected", optionId: "once" } } }];
    expect(await host.call("fixture.posts")).toEqual(expected);
    await act(async () => { await host.call("fixture.tui"); });
    await waitFor(() => expect(screen.queryByRole("button", { name: "Permit fixture once" })).toBeNull());
    expect(await host.call("fixture.posts")).toEqual(expected);
    expect(invoke.mock.calls.some(([verb]) => verb === "post" || verb === "prompt")).toBe(false);
  } finally {
    cleanup();
    plugin.deactivate?.();
    window.lensElectron = previous;
    vi.unstubAllGlobals();
    localStorage.clear();
    await host.close();
  }
}, 20_000);

it.skipIf(process.env.LENS_HOOK_E2E !== "1")("auto-watches a claude lane, renders Slice 2C form questions, and delivers structured accept content to Gateway", async () => {
  const host = pythonHost();
  const authority = { agentId: "a_claude", sessionId: "s_claude" };
  const surfaces = new Map<string, SurfaceRender>();
  const previous = window.lensElectron;
  try {
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
    const gatewayUrl = await host.call<string>("fixture.gateway");
    window.lensElectron = { invoke: host.call, on: host.on } as unknown as typeof window.lensElectron;
    const invoke = vi.fn(async (verb: string, args?: unknown) => {
      if (verb.startsWith("hook_request")) return host.call("nexus." + verb, args);
      switch (verb) {
        case "status": return { configured: true, connected: true, writeAuthenticated: true, gatewayUrl };
        case "members": return { members: [{ name: "Nimbus", ...authority, agent: "claude", presence: "online" }] };
        case "threads": return { threads: [] };
        case "session_transcript": return { events: [] };
        case "observe_tail": return { turnActive: false, events: [] };
        case "queue_snapshot": return { ...authority, target: "Nimbus", commands: [], seq: 0, revision: 0 };
        default: return { ok: true };
      }
    });
    await plugin.activate({
      manifest, backend: { invoke }, events: createPluginEvents(manifest.capabilities),
      surfaces: { bind: (key: string, surface: SurfaceRender) => surfaces.set(key, surface) },
      commands: { bind: vi.fn() }, rail: { bind: vi.fn() }, projectIntegrations: { bind: vi.fn() },
      plugins: { bind: vi.fn() }, nav: { openSurface: vi.fn() }, fail: vi.fn(),
      storage: { get: (_key: string, fallback: unknown) => fallback, set: vi.fn() },
      chatPlane: createChatPlaneContract(),
    } as unknown as PluginContext);

    // Wait for background auto-watch on the claude lane BEFORE mounting the conversation surface.
    await waitFor(() =>
      expect(
        invoke.mock.calls.some(
          ([verb, args]) =>
            verb === "hook_requests_watch" &&
            (args as { agentId?: string; sessionId?: string })?.agentId === authority.agentId &&
            (args as { sessionId?: string })?.sessionId === authority.sessionId,
        ),
      ).toBe(true),
      { timeout: 5000 },
    );

    const Conversation = surfaces.get("nexus-conversation")!;
    render(<Conversation active params={{ mode: "session", target: "Nimbus", ...authority, gatewayUrl }} updateParams={() => {}} />);

    const pgRadio = await screen.findByRole("radio", { name: "PostgreSQL" }, { timeout: 5000 });
    expect(pgRadio.closest(".lens-composer-auxbar")).toBeTruthy();
    expect(screen.getByText("Which database should store session state?")).toBeTruthy();
    expect(screen.getByText("ACID relational store")).toBeTruthy();
    expect(screen.getByText("Embedded file store")).toBeTruthy();

    expect(screen.getByText("1/3")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Accept" })).toBeNull();

    fireEvent.click(pgRadio);
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(screen.getByText("2/3")).toBeTruthy();
    fireEvent.click(screen.getByRole("checkbox", { name: "Auth" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Logging" }));
    fireEvent.change(screen.getByLabelText("Features (Other)"), { target: { value: "Rate limiting" } });
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(screen.getByText("3/3")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Next" }) as HTMLButtonElement).disabled).toBe(true);
    const acceptBtn = screen.getByRole("button", { name: "Accept" }) as HTMLButtonElement;
    fireEvent.change(screen.getByLabelText("Rollout notes"), { target: { value: "Ship today" } });
    expect(acceptBtn.disabled).toBe(false);

    fireEvent.click(acceptBtn);

    await waitFor(() => expect(screen.queryByRole("radio", { name: "PostgreSQL" })).toBeNull(), { timeout: 5000 });
    await waitFor(() => expect(screen.getByText("Answered in Lens")).toBeTruthy(), { timeout: 5000 });
    expect(await host.call("fixture.posts")).toEqual([
      {
        path: "/api/v1/sessions/s_claude/acp-requests/claude_q1/respond",
        body: {
          runtimeId: "rt_claude",
          method: "elicitation/create",
          action: "accept",
          content: {
            question_0: "PostgreSQL",
            question_1: ["Auth", "Logging"],
            question_1_other: "Rate limiting",
            question_2: "Ship today",
          },
        },
      },
    ]);
    expect(invoke.mock.calls.some(([verb]) => verb === "post" || verb === "prompt")).toBe(false);
  } finally {
    cleanup();
    plugin.deactivate?.();
    window.lensElectron = previous;
    vi.unstubAllGlobals();
    localStorage.clear();
    await host.close();
  }
}, 20_000);
