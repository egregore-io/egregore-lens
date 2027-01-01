// @vitest-environment jsdom
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { createRequire } from "node:module";
import { EventEmitter } from "node:events";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { registerWaitingAgentSource, useWaitingAgentRequests } from "@/stores/attention";
import { WaitingAgentGroup } from "@/ui/features/attention/WaitingAgentRequests";
import { NeedsYouBadge } from "@/ui/extensions/projects-dashboard/NeedsYouBadge";
import { PhonePlace } from "@/ui/workbench/frame/phonePlaces";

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

// Same no-chat scenario runs in ordinary Vitest (in-memory command fixture) and,
// with LENS_HOOK_E2E=1, through Electron invoke → Python plugin → isolated HTTP Gateway.
function memoryHost() {
  let open = false;
  const posts: unknown[] = [];
  const row = {
    agentId: "a_fixture", sessionId: "s_fixture", runtimeId: "rt_fixture", harness: "codex",
    requestId: "background", method: "session/request_permission", createdAtMs: Date.now(),
    watchId: "isolated", streamIncarnation: "isolated", offerSeq: 0,
    params: {
      sessionId: "s_fixture", toolCall: { toolCallId: "background", title: "Review changes" },
      options: [{optionId: "once", name: "Permit fixture once", kind: "allow_once"}],
    },
  };
  return {
    async call(command: string, args?: unknown) {
      switch (command) {
        case "fixture.globalGateway": return "http://gateway.invalid";
        case "fixture.open": open = true; return {kind: "roster_changed", keys: ["permissions"]};
        case "fixture.posts": return posts;
        case "nexus.hook_requests_global": return {items: open ? [row] : []};
        case "nexus.hook_request_reply": {
          const {sessionId, runtimeId, requestId, method, outcome} = args as typeof row & {outcome:unknown};
          posts.push({path: `/api/v1/sessions/${sessionId}/acp-requests/${requestId}/respond`, body:{runtimeId, method, outcome}});
          open = false;
          return {requestId, state: "settled", resolvedBy: "lens", settledAtMs: Date.now()};
        }
        default: throw Error("Unexpected command " + command);
      }
    },
    on: () => () => {},
    async close() {},
  };
}

function mobileBridge(call: (command: string, args?: unknown) => Promise<unknown>) {
  const {createMobilePeer} = createRequire(import.meta.url)("../../../electron/mobilePeer.cjs");
  let sequence = 0;
  const callbacks = new Map<string, (result: {value: unknown; message?: string}) => void>();
  const ws = Object.assign(new EventEmitter(), {
    OPEN: 1, readyState: 1, bufferedAmount: 0,
    send(data: string) {
      const frame = JSON.parse(data);
      callbacks.get(frame.id)?.(frame.envelope);
      callbacks.delete(frame.id);
    },
  });
  const peer = createMobilePeer(ws, {invoke:call}, {count:0, bytes:0});
  return {
    close: () => peer.close(),
    call(command: string, args = {}) {
      return new Promise((resolve, reject) => {
        const id = String(++sequence);
        callbacks.set(id, result => result.message ? reject(Error(result.message)) : resolve(result.value));
        ws.emit("message", Buffer.from(JSON.stringify({type:"invoke", id, command, args})), false);
      });
    },
  };
}

function AttentionSurfaces() {
  const requests = useWaitingAgentRequests();
  return <>
    <PhonePlace name="needs" className="" />
    <WaitingAgentGroup requests={requests} />
    <NeedsYouBadge requests={requests} />
  </>;
}

it.each(["desktop", "phone"])("global permission reaches Needs you and inline Allow without any chat on %s", async target => {
  const host = process.env.LENS_HOOK_E2E === "1" ? pythonHost() : memoryHost();
  const mobile = target === "phone" ? mobileBridge(host.call) : undefined;
  const previous = window.lensElectron;
  let unbind: (() => void) | undefined;
  let agents: ((event: unknown) => void) | undefined;
  try {
    if (mobile) {
      document.documentElement.setAttribute("data-lens-phone", "");
      document.documentElement.setAttribute("data-lens-mobile", "");
    }
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
    const gatewayUrl = await host.call("fixture.globalGateway");
    window.lensElectron = { invoke: host.call, on: host.on } as unknown as typeof window.lensElectron;
    const invoke = vi.fn(async (verb: string, args = {}) => {
      if (verb.startsWith("hook_request")) return (mobile ?? host).call("nexus." + verb, args);
      switch (verb) {
        case "status": return { configured:true, connected:true, writeAuthenticated:true, gatewayUrl };
        case "members": return {members:[{name:"Unopened", agentId:"a_fixture", sessionId:"s_fixture", agent:"codex", presence:"busy"}]};
        case "threads": return {threads:[]};
        case "runtimes": return {runtimes:[]};
        case "session_transcript": return {events:[]};
        default: return {ok:true};
      }
    });
    const openSurface = vi.fn();
    await plugin.activate({
      manifest, backend:{invoke}, events:createPluginEvents(manifest.capabilities,
        async (name, handler) => host.on(name, handler as (payload: unknown) => void)),
      lanes:{ subscribe: async (lane:string, handler:(event:unknown) => void) => {
        if (lane === "lens.nexus/agents") agents = handler;
        return {ack:{ok:true}, close:vi.fn()};
      }},
      waitingAgentRequests:{bind:(source:Parameters<typeof registerWaitingAgentSource>[0]) => {
        unbind = registerWaitingAgentSource(source);
      }},
      surfaces:{bind:vi.fn()}, commands:{bind:vi.fn()}, rail:{bind:vi.fn()}, projectIntegrations:{bind:vi.fn()},
      plugins:{bind:vi.fn()}, nav:{openSurface}, fail:vi.fn(),
      storage:{get:(_:string, fallback:unknown) => fallback, set:vi.fn()}, chatPlane:createChatPlaneContract(),
    } as unknown as PluginContext);
    render(<AttentionSurfaces />);
    await waitFor(() => expect(invoke.mock.calls.some(([verb]) => verb === "hook_requests_global")).toBe(true));
    expect(screen.queryByLabelText("Agents waiting")).toBeNull();
    await act(async () => { agents!({payload:await host.call("fixture.open")}); });
    const group = await screen.findByRole("region", {name:"Agents waiting"}, {timeout:5000});
    expect(within(group).getByLabelText("Unopened")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", {name: /^Needs you/}));
    const approve = screen.getByRole("button", {name:"Permit fixture once"});
    expect(approve.closest(".lens-needs-you-panel, .lens-needs-you-sheet")).toBeTruthy();
    expect(await host.call("fixture.posts")).toEqual([]);
    fireEvent.click(approve);
    await waitFor(() => expect(screen.queryByLabelText("Agents waiting")).toBeNull());
    expect(await host.call("fixture.posts")).toEqual([{
      path:"/api/v1/sessions/s_fixture/acp-requests/background/respond",
      body:{runtimeId:"rt_fixture", method:"session/request_permission", outcome:{outcome:"selected", optionId:"once"}},
    }]);
    expect(invoke.mock.calls.some(([verb]) => verb === "hook_requests_watch")).toBe(false);
    expect(openSurface).not.toHaveBeenCalled();
  } finally {
    cleanup();
    unbind?.();
    plugin.deactivate?.();
    mobile?.close();
    window.lensElectron = previous;
    document.documentElement.removeAttribute("data-lens-phone");
    document.documentElement.removeAttribute("data-lens-mobile");
    vi.unstubAllGlobals();
    localStorage.clear();
    await host.close();
  }
}, 20_000);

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
      manifest, backend: { invoke }, events: createPluginEvents(manifest.capabilities,
        async (name, handler) => host.on(name, handler as (payload: unknown) => void)),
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
        case "members": return { members: [{ name: "Maintainer", ...authority, agent: "claude", presence: "online" }] };
        case "threads": return { threads: [] };
        case "session_transcript": return { events: [] };
        case "observe_tail": return { turnActive: false, events: [] };
        case "queue_snapshot": return { ...authority, target: "Maintainer", commands: [], seq: 0, revision: 0 };
        default: return { ok: true };
      }
    });
    await plugin.activate({
      manifest, backend: { invoke }, events: createPluginEvents(manifest.capabilities,
        async (name, handler) => host.on(name, handler as (payload: unknown) => void)),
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
    render(<Conversation active params={{ mode: "session", target: "Maintainer", ...authority, gatewayUrl }} updateParams={() => {}} />);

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
