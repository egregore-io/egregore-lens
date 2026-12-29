// @vitest-environment jsdom
import { fleetLanesFrom } from "./nexusLanes.testShim";
import { act, cleanup, fireEvent, render, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createTestRuntime, LensRuntimeProvider } from "@/runtime";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { makeConversation } from "./components/Conversation";
import { makeRailSection } from "./components/RailSection";
import type { PluginContext } from "./plugin-api";
import { NexusUi } from "./runtime";

vi.mock("@/stores/ai/providers", () => ({
  useProviderPort: () => ({ listProviders: async () => ({ groups: [] }) }),
}));

vi.mock("@/ui/features/chat/attachments/imageCompression", () => ({
  compressImageForAttachment: async (file: File) => ({
    blob: new Blob([new Uint8Array([137, 80, 78, 71])], { type: "image/png" }),
    bytes: 4, width: 1, height: 1, mimeType: "image/png", originalBytes: 4, name: file.name,
  }),
}));

const gateway = "http://127.0.0.1:7101";
const lane = { agentId: "a_one", sessionId: "s_one" };
const sessions: NexusUi[] = [];

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
});
afterEach(() => {
  cleanup();
  sessions.splice(0).forEach(ui => ui.dispose());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function deferred<T = void>() {
  let resolve!: (value?: T | PromiseLike<T>) => void;
  const promise = new Promise<T>(done => { resolve = done as (value?: T | PromiseLike<T>) => void; });
  return { promise, resolve };
}

async function workbench(options: { post?: Promise<unknown>; images?: boolean } = {}) {
  const server = {
    offline: false, queueStalled: false, viewer: "first viewer", extraRow: false,
    resolverFailure: false, movedDuringRoster: false,
    rosterGate: null as ReturnType<typeof deferred> | null,
  };
  const invoke = vi.fn(async (verb: string, args: Record<string, unknown> = {}) => {
    if (verb === "post" && options.post) return options.post;
    if (verb === "status") {
      if (server.offline) {
        // All probes for the one configured source failed. No operator,
        // connected URL or write authority is reported by the backend.
        return { configured: false, connected: false, writeAuthenticated: false,
          offlineGatewayUrl: gateway, error: "no healthy nexus gateway — candidates tried" };
      }
      return { configured: true, connected: true, gatewayUrl: gateway, recordingMode: "gateway",
        writeAuthenticated: true, localOperatorName: server.viewer, localOperatorProject: "default" };
    }
    if (verb === "thread_history_cached") return { entries: [] };
    if (verb === "session_transcript_cached") return null;
    if (server.resolverFailure && verb === "queue_snapshot") throw new Error(
      "no healthy nexus gateway — candidates tried: discovery: " + gateway + " (failed health)");
    if (server.offline || (server.queueStalled && verb === "queue_snapshot")) throw new Error(`nexus gateway unreachable at ${gateway}: timeout`);
    if (verb === "members" || verb === "channel_roster") {
      if (server.movedDuringRoster) {
        if (args.expectedGatewayUrl === gateway) throw new Error("Gateway changed; discard read");
        return { members: [{ ...lane, name: "foreign agent" }] };
      }
      if (server.rosterGate) await server.rosterGate.promise;
      return { members: [{ name: "Sender", ...lane, kind: "local.agent", agent: "codex", presence: "online" }] };
    }
    if (verb === "threads") {
      return {
        threads: [
          { name: "ops", members: ["Sender"] },
          { name: "other", members: ["Sender"] },
        ],
      };
    }
    if (verb === "queue_snapshot") return { target: "Sender", sessionId: lane.sessionId, commands: [] };
    const messages = server.extraRow ? ["original", "joined"] : ["original"];
    if (verb === "thread_history") {
      const entries = messages.map((id, index) => ({ messageId: id, from: "Sender", when: index + 1,
        body: `${server.viewer} channel ${id}` }));
      // The resumed answer overlaps the last held message, as a replay can.
      return { gatewayUrl: gateway, mode: args.anchor ? "append" : "replace", entries };
    }
    if (verb === "observe_tail") {
      return { events: messages.map((id, index) => ({ id, role: "agent", when: index + 1,
        text: `${server.viewer} lane ${id}` })), turnActive: false, live: true };
    }
    if (verb === "session_transcript") {
      return { events: [], head: { root_id: "file", revision: 1 }, cursors: {}, has_before: false, has_after: false };
    }
    if (verb === "submission_recovery") return { sessionId: lane.sessionId, entries: [], dismissed: [] };
    return {};
  });
  const eventHandlers = new Map<string, (event: unknown) => void>();
  const events = { on: (kind: string, handler: (event: unknown) => void) => {
    eventHandlers.set(kind, handler);
    return () => eventHandlers.delete(kind);
  } };
  const ui = new NexusUi({
    backend: { invoke }, events, lanes: fleetLanesFrom(events),
    storage: { get: (_: string, fallback: unknown) => fallback, set: async () => {} },
    fail: vi.fn(), chatPlane: createChatPlaneContract(),
  } as unknown as PluginContext);
  sessions.push(ui);
  await ui.store.refresh();
  const Conversation = makeConversation(ui);
  const Rail = makeRailSection(ui);
  const runtime = options.images ? createTestRuntime() : null;
  if (runtime) {
    runtime.windows.getPathForFile = () => null;
    runtime.windows.writeImageAttachment = async ({ name }) => "/synthetic/" + name;
    runtime.providers.list = async () => ({ groups: [] });
  }
  const panes = (channel = "ops") => {
    const children = <>
      <nav aria-label="Nexus fixture"><Rail /></nav>
      <section aria-label="channel fixture">
        <Conversation active params={{ mode: "thread", target: channel, gatewayUrl: gateway }} updateParams={() => {}} />
      </section>
      <section aria-label="agent fixture">
        <Conversation active params={{ mode: "session", target: "Sender", gatewayUrl: gateway, ...lane }} updateParams={() => {}} />
      </section>
    </>;
    return runtime ? <LensRuntimeProvider runtime={runtime}>{children}</LensRuntimeProvider> : children;
  };
  const view = render(panes());
  const retarget = (channel: string) => view.rerender(panes(channel));
  const surfaces = [
    { dom: within(view.getByRole("region", { name: "channel fixture" })), label: "channel" },
    { dom: within(view.getByRole("region", { name: "agent fixture" })), label: "lane" },
  ];
  await act(async () => { await vi.advanceTimersByTimeAsync(25); });
  for (const { dom, label } of surfaces) {
    expect(dom.getAllByText(`first viewer ${label} original`)).toHaveLength(1);
  }
  async function goOffline() {
    server.offline = true;
    await act(async () => { await ui.store.refresh(); });
  }
  const rail = within(view.getByRole("navigation", { name: "Nexus fixture" }));
  return { ui, server, surfaces, rail, goOffline, invoke, retarget, emitFleet: (event: unknown) => eventHandlers.get("fleet")?.(event) };
}

it.each(["status", "queue_snapshot"])(
  "retains the rail and transcripts after a %s outage and resumes without a user refresh", async verb => {
    const { ui, server, surfaces, rail, goOffline } = await workbench();
    if (verb === "status") {
      await goOffline();
    } else {
      // The queue can time out while /health and both roster reads still answer.
      server.queueStalled = true;
      await act(async () => {
        await expect(ui.refreshQueueProjection("Sender", { ...lane, gatewayUrl: gateway })).rejects.toThrow(/unreachable/);
        await vi.advanceTimersByTimeAsync(5_000);
      });
    }
    expect(rail.getByRole("button", { name: /^#\s*ops/i })).toBeTruthy();
    expect(rail.getByRole("button", { name: /Sender/i })).toBeTruthy();
    for (const { dom, label } of surfaces) {
      expect(dom.getAllByText(`first viewer ${label} original`)).toHaveLength(1);
      expect(dom.queryAllByText(/Nexus is restarting/).length).toBeGreaterThan(0);
      expect(dom.queryByRole("textbox")).toBeNull();
    }
    server.offline = false;
    server.queueStalled = false;
    server.extraRow = true;
    // Advance the background retry schedule. No click, remount or explicit refresh.
    await act(async () => { await vi.advanceTimersByTimeAsync(31_000); });
    for (const { dom, label } of surfaces) {
      expect(dom.getAllByText(`first viewer ${label} original`)).toHaveLength(1);
      expect(dom.getAllByText(`first viewer ${label} joined`)).toHaveLength(1);
      expect(dom.queryAllByText(/Nexus is restarting/)).toHaveLength(0);
    }
  },
);

it("retires the offline viewer's rows before a different viewer's roster arrives at the same URL", async () => {
  const { ui, server, surfaces, goOffline } = await workbench();
  await goOffline();
  server.viewer = "second viewer";
  server.offline = false;
  server.rosterGate = deferred();
  let refresh!: Promise<void>;
  try {
    await act(async () => { refresh = ui.store.refresh(); await Promise.resolve(); });
    for (const { dom, label } of surfaces) {
      expect(dom.queryByText(`first viewer ${label} original`)).toBeNull();
    }
  } finally {
    server.rosterGate.resolve();
    await act(async () => { await refresh; await vi.advanceTimersByTimeAsync(2200); });
  }
  for (const { dom, label } of surfaces) {
    expect(dom.queryByText(`first viewer ${label} original`)).toBeNull();
    expect(dom.getAllByText(`second viewer ${label} original`)).toHaveLength(1);
  }
});

it("keeps the verified panes when the queue retry cannot resolve a healthy Gateway", async () => {
  const { ui, server, surfaces } = await workbench();
  server.queueStalled = true;
  await act(async () => {
    await expect(ui.refreshQueueProjection("Sender", { ...lane, gatewayUrl: gateway })).rejects.toThrow(/unreachable/);
    server.resolverFailure = true;
    await ui.store.refresh();
  });
  expect(ui.store.getSnapshot().gatewayOffline).toBe(true);
  for (const { dom, label } of surfaces) expect(dom.getAllByText(`first viewer ${label} original`)).toHaveLength(1);
  server.resolverFailure = server.queueStalled = false;
  await act(async () => { await vi.advanceTimersByTimeAsync(31_000); });
  expect(ui.store.getSnapshot().status?.connected).toBe(true);
});

it("refuses a foreign roster during recovery", async () => {
  const { ui, server, goOffline } = await workbench();
  await goOffline();
  server.offline = false;
  server.movedDuringRoster = true;
  await act(async () => { await ui.store.refresh(); });
  expect(ui.store.getSnapshot().members.map(m => m.name)).not.toContain("foreign agent");
  expect(ui.store.getSnapshot().status?.connected).toBe(false);
});

async function pasteDraft(surface: Awaited<ReturnType<typeof workbench>>["surfaces"][number]) {
  const { dom, label } = surface;
  const field = dom.getByRole("textbox");
  fireEvent.change(field, { target: { value: label + " unsent draft" } });
  await act(async () => {
    const image = new File([new Uint8Array([137, 80, 78, 71])], label + ".png", { type: "image/png" });
    fireEvent.paste(field, { clipboardData: { files: [image] } });
    await vi.advanceTimersByTimeAsync(25);
  });
  expect(dom.getByRole("button", { name: "Remove " + label + ".png" })).toBeTruthy();
}

it.each([false, true])("restores unsent text and PNGs only with matching viewer (viewer changed = %s)", async changed => {
  const { server, surfaces, goOffline, invoke } = await workbench({ images: true });
  for (const surface of surfaces) await pasteDraft(surface);
  await goOffline();
  server.offline = false;
  if (changed) server.viewer = "second viewer";
  await act(async () => { await vi.advanceTimersByTimeAsync(31_000); });
  for (const { dom, label } of surfaces) {
    expect(dom.getByRole("textbox")).toHaveProperty("value", changed ? "" : label + " unsent draft");
    expect(Boolean(dom.queryByRole("button", { name: "Remove " + label + ".png" }))).toBe(!changed);
  }
  expect(invoke.mock.calls.some(([verb]) => ["post", "session_prompt", "session_steer"].includes(verb))).toBe(false);
});

it("clears the previous channel's text and images when the same pane is retargeted", async () => {
  const { surfaces, retarget } = await workbench({ images: true });
  const channel = surfaces[0];
  await pasteDraft(channel);
  retarget("other");
  expect(channel.dom.getByRole("textbox")).toHaveProperty("value", "");
  expect(channel.dom.queryByRole("button", { name: "Remove channel.png" })).toBeNull();
  retarget("ops");
  expect(channel.dom.getByRole("textbox")).toHaveProperty("value", "");
});

it.each(["unchanged", "text", "add image", "remove image"])("a late refusal preserves subsequent edits (%s)", async edit => {
  let refuse!: (error: Error) => void;
  const post = new Promise<unknown>((_, reject) => { refuse = reject; });
  const { server, surfaces, goOffline, invoke } = await workbench({ post, images: true });
  const channel = surfaces[0];
  const box = () => channel.dom.getByRole("textbox");
  await pasteDraft(channel);
  await act(async () => {
    fireEvent.keyDown(box(), { key: "Enter" });
    await vi.advanceTimersByTimeAsync(25);
  });
  await goOffline();
  server.offline = false;
  await act(async () => { await vi.advanceTimersByTimeAsync(31_000); });
  if (edit === "text") fireEvent.change(box(), { target: { value: "newer draft" } });
  if (edit === "remove image") {
    // Send already took channel.png with the in-flight post; verify a draft image added and removed while pending stays removed.
    expect(channel.dom.queryByRole("button", { name: "Remove channel.png" })).toBeNull();
    await act(async () => {
      fireEvent.paste(box(), { clipboardData: { files: [new File(["temp"], "temp.png", { type: "image/png" })] } });
      await vi.advanceTimersByTimeAsync(25);
    });
    fireEvent.click(channel.dom.getByRole("button", { name: "Remove temp.png" }));
  }
  if (edit === "add image") {
    await act(async () => {
      fireEvent.paste(box(), { clipboardData: { files: [new File(["new"], "new.png", { type: "image/png" })] } });
      await vi.advanceTimersByTimeAsync(25);
    });
  }
  await act(async () => { refuse(new Error("refused")); await vi.advanceTimersByTimeAsync(30); });
  const expected = edit === "text" ? "channel unsent draft\n\nnewer draft" : "channel unsent draft";
  expect(box()).toHaveProperty("value", expected);
  await goOffline();
  server.offline = false;
  await act(async () => { await vi.advanceTimersByTimeAsync(31_000); });
  expect(box()).toHaveProperty("value", expected);
  expect(!!channel.dom.queryByRole("button", { name: "Remove channel.png" })).toBe(true);
  expect(!!channel.dom.queryByRole("button", { name: "Remove temp.png" })).toBe(false);
  expect(!!channel.dom.queryByRole("button", { name: "Remove new.png" })).toBe(edit === "add image");
  expect(invoke.mock.calls.filter(([verb]) => verb === "post")).toHaveLength(1);
});


it("settles only the attachments of the pending send after the composer remounts", async () => {
  const pending = deferred<unknown>();
  const { server, surfaces, goOffline, invoke } = await workbench({ post: pending.promise, images: true });
  const channel = surfaces[0];
  const box = () => channel.dom.getByRole("textbox");
  await pasteDraft(channel);
  await act(async () => {
    fireEvent.keyDown(box(), { key: "Enter" });
    await vi.advanceTimersByTimeAsync(25);
  });
  await goOffline();
  server.offline = false;
  await act(async () => { await vi.advanceTimersByTimeAsync(31_000); });
  fireEvent.change(box(), { target: { value: "next message" } });
  await act(async () => {
    const image = new File([new Uint8Array([137, 80, 78, 71])], "new.png", { type: "image/png" });
    fireEvent.paste(box(), { clipboardData: { files: [image] } });
    await vi.advanceTimersByTimeAsync(25);
    pending.resolve({ messageId: "m_settled" });
    await vi.advanceTimersByTimeAsync(25);
  });
  expect(box()).toHaveProperty("value", "next message");
  expect(channel.dom.queryByRole("button", { name: "Remove channel.png" })).toBeNull();
  expect(channel.dom.getByRole("button", { name: "Remove new.png" })).toBeTruthy();
  expect(invoke.mock.calls.filter(([verb]) => verb === "post")).toHaveLength(1);
});


it("detects an idle Gateway drop from the topic transport without manual refresh", async () => {
  const { ui, server, surfaces, rail, emitFleet } = await workbench();
  const channel = surfaces[0].dom;
  fireEvent.change(channel.getByRole("textbox"), {target:{value:"Unsent idle draft"}});
  server.offline = true;
  await act(async () => {
    emitFleet({kind:"gateway_connection",gatewayUrl:gateway,state:"disconnected"});
    await vi.advanceTimersByTimeAsync(25);
  });
  expect(ui.store.getSnapshot().gatewayOffline).toBe(true);
  expect(rail.getByRole("button", {name:/^#\s*ops/i})).toBeTruthy();
  for (const {dom, label} of surfaces) {
    expect(dom.getAllByText(`first viewer ${label} original`)).toHaveLength(1);
    expect(dom.queryByRole("textbox")).toBeNull();
  }
  server.offline = false;
  await act(async () => { await vi.advanceTimersByTimeAsync(31_000); });
  expect(ui.store.getSnapshot().gatewayOffline).toBe(false);
  expect((channel.getByRole("textbox") as HTMLTextAreaElement).value).toBe("Unsent idle draft");
});

it("recovers within 2.5s after a 15s local Nexus restart while preserving typed draft text", async () => {
  const { ui, server, surfaces, emitFleet } = await workbench();
  const channel = surfaces[0].dom;
  const agent = surfaces[1].dom;
  fireEvent.change(channel.getByRole("textbox"), { target: { value: "Keep channel draft" } });
  fireEvent.change(agent.getByRole("textbox"), { target: { value: "Keep agent draft" } });

  server.offline = true;
  await act(async () => {
    emitFleet({ kind: "gateway_connection", gatewayUrl: gateway, state: "disconnected" });
    await vi.advanceTimersByTimeAsync(25);
  });
  expect(ui.store.getSnapshot().gatewayOffline).toBe(true);
  for (const { dom } of surfaces) {
    expect(dom.queryAllByText(/Nexus is restarting/).length).toBeGreaterThan(0);
  }

  // Stay down for 15s (would previously have backed off to 16s-30s).
  await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
  expect(ui.store.getSnapshot().gatewayOffline).toBe(true);

  // Nexus returns; recovery must complete within 2.5s (well under 5s) with drafts intact.
  server.offline = false;
  await act(async () => { await vi.advanceTimersByTimeAsync(2_500); });
  expect(ui.store.getSnapshot().gatewayOffline).toBe(false);
  for (const { dom } of surfaces) {
    expect(dom.queryAllByText(/Nexus is restarting/)).toHaveLength(0);
  }
  expect((channel.getByRole("textbox") as HTMLTextAreaElement).value).toBe("Keep channel draft");
  expect((agent.getByRole("textbox") as HTMLTextAreaElement).value).toBe("Keep agent draft");
});

it("keeps warm roster and drafts held when health answers before discovery/proof return, then recovers", async () => {
  const { ui, server, surfaces, rail, emitFleet } = await workbench();
  const channel = surfaces[0].dom;
  const agent = surfaces[1].dom;
  fireEvent.change(channel.getByRole("textbox"), { target: { value: "Draft held through health-before-discovery" } });
  fireEvent.change(agent.getByRole("textbox"), { target: { value: "Agent draft held" } });

  // Gateway restarts: backend keeps reporting offlineGatewayUrl while /health is up
  // before gateway.json discovery and operator proof return.
  server.offline = true;
  await act(async () => {
    emitFleet({ kind: "gateway_connection", gatewayUrl: gateway, state: "disconnected" });
    await vi.advanceTimersByTimeAsync(25);
  });
  expect(ui.store.getSnapshot().gatewayOffline).toBe(true);

  // Multiple retries during the health-before-discovery window must never clear the warm roster.
  await act(async () => { await vi.advanceTimersByTimeAsync(4_500); });
  expect(ui.store.getSnapshot().gatewayOffline).toBe(true);
  expect(rail.getByRole("button", { name: /^#\s*ops/i })).toBeTruthy();
  expect(rail.getByRole("button", { name: /Sender/i })).toBeTruthy();
  for (const { dom } of surfaces) {
    expect(dom.queryAllByText(/Nexus is restarting/).length).toBeGreaterThan(0);
  }

  // Discovery and operator proof return: recovers within 2.5s with warm roster and both drafts intact.
  server.offline = false;
  await act(async () => { await vi.advanceTimersByTimeAsync(2_500); });
  expect(ui.store.getSnapshot().gatewayOffline).toBe(false);
  expect(rail.getByRole("button", { name: /^#\s*ops/i })).toBeTruthy();
  expect(rail.getByRole("button", { name: /Sender/i })).toBeTruthy();
  expect((channel.getByRole("textbox") as HTMLTextAreaElement).value).toBe("Draft held through health-before-discovery");
  expect((agent.getByRole("textbox") as HTMLTextAreaElement).value).toBe("Agent draft held");
});
