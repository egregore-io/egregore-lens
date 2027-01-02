import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nativeListen } from "./nativeEvents";
import { invokeBackend } from "./nativeBackend";
import { pickFilePath, writeFileAttachment, writeImageAttachment } from "./nativeDesktop";
import { createElectronTerminalProvider } from "@/ui/terminal/provider/electronTerminalProvider";

class Socket {
  static instances: Socket[] = [];
  static OPEN = 1;
  readyState = 0;
  bufferedAmount = 0;
  sent: Array<Record<string, unknown>> = [];
  onopen?: () => void;
  onclose?: (event: { code: number; wasClean?: boolean }) => void;
  onmessage?: (event: { data: string }) => void;
  constructor(readonly url: string) { Socket.instances.push(this); }
  open(ack = true) {
    this.readyState = 1;
    this.onopen?.();
    if (ack && this.sent[0]?.type === "ping") {
      this.sent.shift();
      this.frame({ type: "pong" });
    }
  }
  send(data: string) { this.sent.push(JSON.parse(data)); }
  frame(frame: unknown) { this.onmessage?.({ data: JSON.stringify(frame) }); }
  result(id: unknown, value: unknown) {
    this.frame({ type: "result", id, envelope: { __lensInvokeResult: true, value } });
  }
  close(code = 1006) { this.readyState = 3; this.onclose?.({ code }); }
}

let mobile: typeof import("./mobile");
beforeEach(async () => {
  vi.resetModules();
  vi.useFakeTimers();
  Socket.instances = [];
  vi.stubGlobal("WebSocket", Socket);
  vi.stubGlobal("window", { location: new URL("https://owner.example:1234/lens/?q=ignored#ignored"), open: vi.fn() });
  // Mid-range jitter: retry delays land exactly on 1s, 2s, 4s….
  vi.spyOn(Math, "random").mockReturnValue(0.5);
  mobile = await import("./mobile");
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function connect() {
  const first = mobile.installMobileTransport();
  const socket = Socket.instances[0]!;
  socket.open();
  await first;
  return socket;
}

describe("mobile transport", () => {
  it("waits for the desktop launch deadline without extending ordinary requests", async () => {
    const socket = await connect();
    const invoke = window.lensElectron!.invoke;
    const ordinary = expect(invoke("nexus.members", {})).rejects.toMatchObject({
      code: "BACKEND_TIMEOUT", timeoutMs: 60_000,
    });
    const launch = invoke("nexus.agent_launch", {});
    await vi.advanceTimersByTimeAsync(110_000);
    await ordinary;
    socket.result(socket.sent.find(frame => frame.command === "nexus.agent_launch")!.id, "started");
    await expect(launch).resolves.toEqual("started");
  });


  it.each(["bootstrap", "bind_frontend", "activate"])(
    "bounds interop %s without replaying calls or accepting late replies", async stage => {
      const socket = await connect();
      const command = "plugins.interop_" + stage;
      const invoke = window.lensElectron!.invoke;
      const expired = expect(invoke(command, {})).rejects.toMatchObject({
        code: "BACKEND_TIMEOUT", timeoutMs: 4000,
      });
      const ordinary = invoke("plugins.interop_invoke", {});
      await vi.advanceTimersByTimeAsync(4000);
      await expired;
      expect(socket.sent.map(frame => frame.command)).toEqual([command, "plugins.interop_invoke"]);
      const current = invoke(command, {});
      await vi.advanceTimersByTimeAsync(0);
      socket.result(socket.sent[0]!.id, "old");
      socket.result(socket.sent[1]!.id, "original");
      socket.result(socket.sent[2]!.id, "new");
      await expect(current).resolves.toEqual("new");
      await expect(ordinary).resolves.toEqual("original");
    },
  );

  it("sends only the two chat stage names once per socket and never replays them", async () => {
    const first = await connect();
    const trace = () => {
      mobile.tracePhoneBoot("chat_surface_mounted");
      mobile.tracePhoneBoot("first_transcript_rows");
    };
    trace();
    trace();
    expect(first.sent).toEqual([
      { type: "ping", bootStage: "chat_surface_mounted" },
      { type: "ping", bootStage: "first_transcript_rows" },
    ]);
    first.close();
    trace();
    await vi.advanceTimersByTimeAsync(1000);
    const next = Socket.instances[1]!;
    next.open();
    expect(next.sent).toEqual([]);
    trace();
    expect(next.sent).toEqual(first.sent);
  });

  it("carries the original tap time across deferred prompt preparation and logs rejection without the reason", async () => {
    const socket = await connect();
    const { traceComposerSend, bindSendTrace } = await import("@/lib/lensSendTrace");
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    vi.stubGlobal("document", { documentElement: { hasAttribute: (name: string) => name === "data-lens-mobile" } });
    try {
      const tapAt = Date.now();
      traceComposerSend(() => bindSendTrace("private key"));
      await vi.advanceTimersByTimeAsync(213);
      const prompt = invokeBackend("nexus.prompt", { clientMessageId: "private key" });
      const frame = socket.sent[0];
      const tap = JSON.parse(info.mock.calls[0][1]);
      expect(frame).toMatchObject({ traceId: tap.traceId, tapAt, socketAt: tapAt + 213 });
      socket.frame({ type: "result", id: frame.id,
        envelope: { __lensInvokeResult: false, message: "private refusal" } });
      await expect(prompt).rejects.toThrow("private refusal");
      expect(JSON.parse(info.mock.calls[2][1])).toMatchObject({
        stage: "socket.rejected", traceId: tap.traceId, waitMs: 213,
      });
      expect(JSON.stringify(info.mock.calls)).not.toContain("private");
    } finally {
      info.mockRestore();
    }
  });

  it("traces only send frames, in envelope order, without logging args or replies", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      const socket = await connect();
      const list = invokeBackend("nexus.members", {});
      const stop = invokeBackend("sessions.stop_send", {});
      socket.result(socket.sent[0].id, {});
      socket.result(socket.sent[1].id, {});
      await Promise.all([list, stop]);
      expect(info).not.toHaveBeenCalled();
      const commands = [
        "sessions.send_message", "nexus.prompt", "nexus.dm", "nexus.dm_agent",
        "nexus.post", "nexus.steer", "nexus.send_now", "nexus.command",
      ] as const;
      for (const command of commands) {
        const args = { message: "private body", clientMessageId: "private id" };
        const send = invokeBackend(command, args);
        const frame = socket.sent[socket.sent.length - 1];
        expect(Object.keys(frame)).toEqual(["type", "id", "command", "traceId", "tapAt", "socketAt", "args"]);
        expect(frame).toMatchObject({ traceId: expect.stringMatching(/^[0-9a-f]{32}$/), tapAt: expect.any(Number),
          socketAt: Date.now(), args });
        await vi.advanceTimersByTimeAsync(7);
        socket.result(frame.id, { message: "private reply" });
        await send;
      }
      const pending = invokeBackend("nexus.dm", { message: "private" });
      socket.close();
      await expect(pending).rejects.toThrow(/unknown/);
      await expect(invokeBackend("nexus.dm", {})).rejects.toThrow(/disconnect/i);
      const logs = info.mock.calls.filter(call => call[0] === "lens-send").map(call => JSON.parse(call[1]));
      expect(logs.map(e => e.stage)).toEqual([
        ...commands.flatMap(() => ["socket.send", "socket.reply"]),
        "socket.send", "socket.disconnect", "socket.rejected",
      ]);
      expect(logs[1]).toMatchObject({ traceId: socket.sent[2].traceId, elapsedMs: 7 });
      expect(JSON.stringify(info.mock.calls)).not.toContain("private");
    } finally {
      info.mockRestore();
    }
  });

  it("recovers both profile boot reads when a restart interrupts a saturated connection", async () => {
    const socket = await connect();
    const burst = Promise.allSettled(Array.from({ length: 4 }, () => invokeBackend("nexus.members", {})));
    const reads = Promise.allSettled((["profile.get_active_profile", "profile.list"] as const).map(command =>
      invokeBackend(command, {})));
    socket.close(1011);
    await burst;
    await vi.advanceTimersByTimeAsync(1000);
    const next = Socket.instances[1];
    next.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(next.sent.map(f => f.command)).toEqual(["profile.get_active_profile", "profile.list"]);
    for (const frame of next.sent) next.result(frame.id, "loaded");
    expect((await reads).map(result => result.status)).toEqual(["fulfilled", "fulfilled"]);
  });

  it("admits one ticket detail view and sends during a burst, without crossing a reconnect", async () => {
    const socket = await connect();
    const burst = Promise.allSettled(Array.from({ length: 48 }, () => invokeBackend("nexus.members", {})));
    const reads = Promise.allSettled((["projects.action_item_associations_list", "projects.action_item_updates_list",
      "comments.threads_list"] as const).map(command => invokeBackend(command, {})));
    const send = invokeBackend("nexus.prompt", {});
    expect(socket.sent.slice(48).map(f => f.command)).toEqual(["projects.action_item_associations_list",
      "projects.action_item_updates_list", "comments.threads_list", "nexus.prompt"]);
    const waiting = invokeBackend("comments.threads_list", {}).catch(error => error);
    await expect(invokeBackend("projects.action_item_update", {})).rejects.toThrow(/busy/);
    socket.result(socket.sent[51].id, "ok");
    await expect(send).resolves.toBe("ok");
    socket.result(socket.sent[48].id, "links");
    socket.close();
    await burst;
    expect(await waiting).toMatchObject({ code: "LENS_DISCONNECTED" });
    expect(await reads).toMatchObject([{ status: "fulfilled", value: "links" },
      { status: "rejected", reason: { code: "LENS_DISCONNECTED" } },
      { status: "rejected", reason: { code: "LENS_DISCONNECTED" } }]);
    await vi.advanceTimersByTimeAsync(1000);
    Socket.instances[1].open();
    expect(Socket.instances[1].sent).toEqual([]);
  });

  it("has independent send admission even while all ordinary calls are outstanding", async () => {
    const socket = await connect();
    const reads = Array.from({ length: 48 }, (_, i) => invokeBackend("nexus.members", { i }));
    expect(socket.sent).toHaveLength(48);
    const extra = invokeBackend("nexus.members", {});
    const commands = ["nexus.prompt", "nexus.dm", "nexus.post", "sessions.send_message"] as const;
    const sends = commands.map(command => invokeBackend(command, { body: "now" }));
    expect(socket.sent.slice(48).map(frame => frame.command)).toEqual(commands);
    for (const frame of socket.sent.slice(48)) socket.result(frame.id, "accepted");
    expect(await Promise.all(sends)).toEqual(commands.map(() => "accepted"));
    expect(socket.sent).toHaveLength(52);
    for (const frame of socket.sent.slice(0, 48)) socket.result(frame.id, (frame.args as { i: number }).i);
    expect(await Promise.all(reads)).toEqual(reads.map((_, i) => i));
    expect(socket.sent).toHaveLength(53);
    socket.result(socket.sent[52].id, "extra");
    await expect(extra).resolves.toBe("extra");
  });

  it("admits DLQ Retry and X from the phone as untraced sends, never replayed after a reconnect", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      const socket = await connect();
      const reads = Promise.allSettled(Array.from({ length: 48 }, () => invokeBackend("nexus.members", {})));
      const args = { name: "helper", commandId: "cmd_1", inFlightId: "dlq_cmd_1" };
      const retry = invokeBackend("nexus.dlq_retry", args);
      const discard = invokeBackend("nexus.dlq_discard", args);
      const frames = socket.sent.slice(48);
      expect(frames.map(frame => frame.command)).toEqual(["nexus.dlq_retry", "nexus.dlq_discard"]);
      expect(frames.every(frame => !("traceId" in frame))).toBe(true);
      socket.result(frames[0].id, { count: 1 });
      await expect(retry).resolves.toEqual({ count: 1 });
      socket.close();
      await expect(discard).rejects.toMatchObject({ sent: true });
      await reads;
      expect(info.mock.calls.some(call => call[0] === "lens-send")).toBe(false);
      await vi.advanceTimersByTimeAsync(1000);
      Socket.instances[1].open();
      await vi.advanceTimersByTimeAsync(0);
      expect(Socket.instances[1].sent).toEqual([]);
    } finally {
      info.mockRestore();
    }
  });

  it("refuses over-capacity sends explicitly and never replays uncertain non-prompt sends after reconnect", async () => {
    const socket = await connect();
    const sends = Array.from({ length: 16 }, () => invokeBackend("nexus.dm", { name: "triage" }));
    const results = Promise.allSettled(sends);
    const extra = invokeBackend("nexus.dm", { name: "triage" });
    expect(socket.sent).toHaveLength(16);
    await expect(extra).rejects.toMatchObject({ code: "NOT_ADMITTED" });
    const history = invokeBackend("nexus.session_transcript", { name: "triage" });
    socket.result(socket.sent[16].id, "history");
    await expect(history).resolves.toBe("history");
    socket.close();
    expect(mobile.hasInterruptedSend()).toBe(true);
    expect((await results).every(r => r.status === "rejected" && /unknown/.test(r.reason.message))).toBe(true);
    mobile.retryMobileConnection();
    const next = Socket.instances[1];
    next.open();
    expect(next.sent).toEqual([]);
  });

  it("keeps the first Projects Center read through a desktop restart longer than three seconds", async () => {
    const { listProjects } = await import("../implementations/tauriDomains");
    const socket = await connect();
    const error = vi.fn();
    const projects = listProjects().catch(error);
    socket.close(1011);
    await vi.advanceTimersByTimeAsync(3500);
    expect(error).not.toHaveBeenCalled();
    const next = Socket.instances[1];
    next.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(next.sent.map(f => f.command)).toEqual(["projects.list_projects"]);
    next.result(next.sent[0].id, { projects: [] });
    await expect(projects).resolves.toEqual({ projects: [] });
  });

  it("does not resurrect a lane closed while its first registration was interrupted", async () => {
    const first = await connect();
    const off = await nativeListen("lanes:gone", vi.fn());
    const ack = invokeBackend("lanes.subscribe", { channel_id: "gone", lane: "lens.core/settings", plugin_id: "lens.core" });
    first.close();
    off();
    await expect(ack).rejects.toThrow(/disconnect/i);
    await vi.advanceTimersByTimeAsync(1000);
    const next = Socket.instances[1];
    next.open();
    expect(next.sent).toEqual([]);
  });

  it("reports transport loss once via connection status, without masking ordinary plugin errors", async () => {
    const toast = vi.fn();
    vi.doMock("@/stores/toasts", () => ({ toast }));
    vi.doMock("@/lib/interactionLog", () => ({ logInteraction: vi.fn() }));
    try {
      const { surfaceUserActionError } = await import("@/stores/userActions/userActionErrors");
      const report = (error: unknown) => surfaceUserActionError(error, {
        area: "plugins", action: "lens.nexus:status", message: "Nexus request failed",
      });
      const socket = await connect();
      const calls = [invokeBackend("sessions.list", {}), invokeBackend("nexus.members", {})];
      socket.close(1011);
      await Promise.all(calls.map(call => call.catch(report)));
      await invokeBackend("sessions.send_message", {}).catch(report);
      expect(mobile.getMobileConnectionStatus()).toBe("reconnecting");
      expect(mobile.hasInterruptedSend()).toBe(false);
      expect(toast).not.toHaveBeenCalled();
      report(new Error("Lens disconnected."));
      expect(toast).toHaveBeenCalledOnce();
    } finally {
      vi.doUnmock("@/stores/toasts");
      vi.doUnmock("@/lib/interactionLog");
    }
  });

  it("waits for the authenticated desktop peer, not just the browser upgrade", async () => {
    const ready = mobile.installMobileTransport();
    const first = Socket.instances[0];
    first.open(false);
    await nativeListen("token", vi.fn());
    expect(first.sent).toEqual([{ type: "ping", connectionId: expect.stringMatching(/^[a-f0-9]{32}$/) }]);
    expect(mobile.getMobileConnectionStatus()).toBe("connecting");
    await expect(invokeBackend("sessions.send_message", {})).rejects.toThrow(/disconnect/i);
    first.close();
    await vi.advanceTimersByTimeAsync(1000);
    const next = Socket.instances[1];
    next.open(false);
    first.frame({ type: "pong" });
    expect(next.sent).toEqual([{ type: "ping", connectionId: expect.stringMatching(/^[a-f0-9]{32}$/),
      previousClose: expect.objectContaining({ code: 1006, connectionId: first.sent[0].connectionId }) }]);
    next.frame({ type: "pong" });
    await ready;
    expect(next.sent.slice(1)).toEqual([{ type: "subscribe", event: "token" }]);
  });

  it("survives a desktop restart during login: resubscribes, refreshes status, never replays non-prompt sends", async () => {
    const gaps: string[] = [];
    const { subscribeLane } = await import("../lanes/laneChannel");
    const first = await connect();
    const event = vi.fn();
    const failed = vi.fn();
    const registration = subscribeLane("lens.nexus/agents", event, {
      onGap: reason => gaps.push(reason),
      pluginId: "lens.nexus", createChannelId: () => "agents",
    }).catch(failed);
    const status = invokeBackend("nexus.status", {}).catch(failed);
    await vi.advanceTimersByTimeAsync(0);
    expect(first.sent.some(f => f.command === "lanes.subscribe")).toBe(true);
    const send = invokeBackend("sessions.send_message", {});
    first.close(1011);
    await expect(send).rejects.toThrow(/unknown/i);
    await vi.advanceTimersByTimeAsync(1000);
    expect(failed).not.toHaveBeenCalled();
    const second = Socket.instances[1];
    second.open();
    await vi.advanceTimersByTimeAsync(0);
    for (const request of second.sent.filter(f => f.command === "lanes.subscribe")) {
      second.result(request.id, { ok: true, kind: "now", headSeq: 0 });
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(second.sent.map(f => f.command ?? f.event)).toEqual(["lanes:agents", "lanes.subscribe", "nexus.status"]);
    second.result(second.sent[2].id, { configured: true });
    await expect(status).resolves.toEqual({ configured: true });
    await registration;
    expect(gaps).toEqual(["reset"]);
    second.frame({ type: "event", event: "lanes:agents", payload: {
      type: "CUSTOM", name: "lane", value: { t: "event", event: { seq: 1 } },
    } });
    expect(event).toHaveBeenCalledOnce();
    expect(failed).not.toHaveBeenCalled();
  });

  it("starts four restores, releases chat on its ACK, and fences old background work", async () => {
    const first = await connect();
    const { subscribeLane } = await import("../lanes/laneChannel");
    const gaps: string[] = [];
    for (const lane of ["one", "two", "three", "four", "five", "chat"]) {
      const ack = subscribeLane(lane, vi.fn(), {
        pluginId: "test", createChannelId: () => lane, foreground: lane === "chat",
        onGap: () => gaps.push(lane),
      });
      await vi.advanceTimersByTimeAsync(0);
      first.result(first.sent.at(-1)!.id, { ok: true });
      await ack;
    }
    first.close();
    await vi.advanceTimersByTimeAsync(1000);
    const second = Socket.instances[1];
    second.open();
    const requests = () => second.sent.filter(f => f.command === "lanes.subscribe");
    expect(requests()).toHaveLength(4);
    expect(requests()[0].args).toMatchObject({ lane: "chat" });
    expect(mobile.getMobileConnectionStatus()).not.toBe("connected");
    second.result(requests()[0].id, { ok: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(mobile.getMobileConnectionStatus()).toBe("connected");
    expect(requests()).toHaveLength(5);
    expect(gaps).toEqual(["chat"]);
    second.close();
    second.result(requests()[1].id, { ok: true });
    await vi.advanceTimersByTimeAsync(100);
    expect(requests()).toHaveLength(5);
    expect(gaps).toEqual(["chat"]);
  });

  it("waits for capacity after foreground refresh and flushes each background reset once", async () => {
    const first = await connect();
    const { subscribeLane } = await import("../lanes/laneChannel");
    const gaps: string[] = [];
    for (const lane of ["chat", "one", "two", "three", "four"]) {
      const ack = subscribeLane(lane, vi.fn(), {
        pluginId: "test", createChannelId: () => lane, foreground: lane === "chat",
        onGap: () => {
          gaps.push(lane);
          if (lane === "chat") void Promise.allSettled(
            Array.from({ length: 45 }, () => invokeBackend("nexus.members", {})));
        },
      });
      await vi.advanceTimersByTimeAsync(0);
      first.result(first.sent.at(-1)!.id, { ok: true });
      await ack;
    }
    first.close();
    await vi.advanceTimersByTimeAsync(1000);
    const second = Socket.instances[1];
    second.open();
    const requests = () => second.sent.filter(f => f.command === "lanes.subscribe");
    second.result(requests()[0].id, { ok: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(requests()).toHaveLength(4);
    expect(second.sent.filter(f => f.command === "nexus.members")).toHaveLength(45);
    second.result(requests()[1].id, { ok: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(requests()).toHaveLength(5);
    for (const r of requests().slice(2)) second.result(r.id, { ok: true });
    await vi.advanceTimersByTimeAsync(300);
    expect(gaps).toEqual(["chat", "one", "two", "three", "four"]);
    expect(second.readyState).toBe(Socket.OPEN);
    second.close();
  });

  it("never reports a refused foreground restore ready or retries it automatically", async () => {
    const first = await connect();
    const { subscribeLane } = await import("../lanes/laneChannel");
    const ack = subscribeLane("chat", vi.fn(), { pluginId: "test", foreground: true });
    await vi.advanceTimersByTimeAsync(0);
    first.result(first.sent.at(-1)!.id, { ok: true });
    await ack;
    first.close();
    await vi.advanceTimersByTimeAsync(1000);
    const second = Socket.instances[1];
    second.open();
    second.result(second.sent.at(-1)!.id, { ok: false });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mobile.getMobileConnectionStatus()).toBe("disconnected");
    expect(Socket.instances).toHaveLength(2);
    mobile.retryMobileConnection();
    const third = Socket.instances[2];
    third.open();
    third.result(third.sent.at(-1)!.id, { ok: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(mobile.getMobileConnectionStatus()).toBe("connected");
  });

  for (const code of ["NOT_ADMITTED", "BACKEND_TIMEOUT"]) it(`asks for a background lane again at the next connection after ${code}`, async () => {
    const first = await connect();
    const { subscribeLane } = await import("../lanes/laneChannel");
    const gaps: string[] = [], events = vi.fn();
    for (const lane of ["chat", "side"]) {
      const ack = subscribeLane(lane, lane === "side" ? events : vi.fn(), {
        pluginId: "test", createChannelId: () => lane, foreground: lane === "chat", onGap: () => gaps.push(lane),
      });
      await vi.advanceTimersByTimeAsync(0);
      first.result(first.sent.at(-1)!.id, { ok: true });
      await ack;
    }
    const lanes = (socket: Socket) => socket.sent.filter(f => f.command === "lanes.subscribe");
    first.close();
    await vi.advanceTimersByTimeAsync(1000);
    const second = Socket.instances[1];
    second.open();
    second.result(lanes(second)[0].id, { ok: true });
    second.frame({ type: "result", id: lanes(second)[1].id,
      envelope: { __lensInvokeResult: false, code, label: "lanes.subscribe", message: "Mobile bridge is busy." } });
    await vi.advanceTimersByTimeAsync(500);
    expect(mobile.getMobileConnectionStatus()).toBe("connected");
    expect(lanes(second)).toHaveLength(2);
    expect(gaps).toEqual(["chat"]);
    second.close();
    await vi.advanceTimersByTimeAsync(1000);
    const third = Socket.instances[2];
    third.open();
    expect(lanes(third).map(f => (f.args as { lane: string }).lane)).toEqual(["chat", "side"]);
    for (const f of lanes(third)) third.result(f.id, { ok: true });
    await vi.advanceTimersByTimeAsync(500);
    expect(gaps).toEqual(["chat", "chat", "side"]);
  });

  it("restores every lane before a fleet reset can flood the socket and disconnect history", async () => {
    const first = await connect();
    const history = vi.fn();
    const reload = () => void Promise.allSettled(
      Array.from({ length: 48 }, () => invokeBackend("nexus.members", {})),
    );
    for (const lane of ["fleet", "history"]) {
      await nativeListen("lanes:" + lane, lane === "fleet" ? reload : history);
      const ack = invokeBackend("lanes.subscribe", { channel_id: lane, lane });
      first.result(first.sent[first.sent.length - 1].id, { ok: true });
      await ack;
    }
    first.close();
    await vi.advanceTimersByTimeAsync(1000);
    const second = Socket.instances[1];
    second.open();
    for (const lane of ["fleet", "history"]) {
      const register = second.sent.find(f => f.command === "lanes.subscribe" &&
        (f.args as { lane: string }).lane === lane);
      expect(second.readyState).toBe(Socket.OPEN);
      expect(register).toBeDefined();
      second.result(register!.id, { ok: true });
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(mobile.getMobileConnectionStatus()).toBe("connected");
    expect(history).toHaveBeenCalledOnce();
    second.close();
  });

  it("links the prior close across failed handshakes with only per-socket timing and lifecycle hints", async () => {
    const tab = Object.assign(new EventTarget(), { visibilityState: "visible" });
    const connection = Object.assign(new EventTarget(), { type: "private network" });
    vi.stubGlobal("document", tab);
    vi.stubGlobal("navigator", { connection });
    const ready = mobile.installMobileTransport();
    const first = Socket.instances[0];
    first.open(false);
    const firstId = first.sent[0].connectionId;
    first.frame({ type: "pong" });
    await ready;
    tab.visibilityState = "hidden";
    tab.dispatchEvent(new Event("visibilitychange"));
    connection.dispatchEvent(new Event("change"));
    tab.visibilityState = "visible";
    tab.dispatchEvent(new Event("visibilitychange"));
    expect(first.sent[1]).toEqual({ type: "ping" });
    first.frame({ type: "pong" });
    await vi.advanceTimersByTimeAsync(61_321);
    first.onclose?.({ code: 1011, wasClean: true, ...{ reason: "private content" } });
    const previousClose = { code: 1011, cause: "socket", connectionId: firstId, closedAt: Date.now(),
      ageMs: 61_321, hidden: false, backgrounded: true, networkChanged: true, wasClean: true };
    await vi.advanceTimersByTimeAsync(1000);
    const next = Socket.instances[1];
    next.open(false);
    const ping = { type: "ping", connectionId: expect.stringMatching(/^[a-f0-9]{32}$/), previousClose: { ...previousClose, retryMs: 1000, handshakeMs: 0 } };
    expect(next.sent).toEqual([ping]);
    next.close(1006);
    await vi.advanceTimersByTimeAsync(2000);
    const last = Socket.instances[2];
    last.open(false);
    expect(last.sent).toEqual([{ ...ping, previousClose: { ...ping.previousClose, retryMs: 3000 } }]);
    const lastId = last.sent[0].connectionId;
    expect(new Set([firstId, next.sent[0].connectionId, lastId]).size).toBe(3);
    last.frame({ type: "pong" });
    last.close(1006);
    mobile.retryMobileConnection();
    const final = Socket.instances[3];
    final.open(false);
    expect(final.sent[0].previousClose).toEqual({ code: 1006, cause: "socket", connectionId: lastId, retryMs: 0, handshakeMs: 0,
      closedAt: Date.now(), ageMs: 0, hidden: false, backgrounded: false, networkChanged: false, wasClean: false });
  });

  it("immediately replaces stale foreground peers and handshakes without waiting for a probe", async () => {
    const tab = Object.assign(new EventTarget(), { visibilityState: "visible" });
    vi.stubGlobal("document", tab);
    const old = await connect();
    tab.visibilityState = "hidden";
    tab.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(8000);
    tab.visibilityState = "visible";
    tab.dispatchEvent(new Event("visibilitychange"));
    expect(old.sent).toEqual([]);
    expect(Socket.instances).toHaveLength(2);
    tab.dispatchEvent(new Event("visibilitychange"));
    expect(Socket.instances).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1500);
    tab.dispatchEvent(new Event("visibilitychange"));
    expect(Socket.instances).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(120);
    const next = Socket.instances[2];
    next.open(false);
    expect(next.sent[0].previousClose).toMatchObject({ cause: "foreground", retryMs: 1500, handshakeMs: 120 });
    next.frame({ type: "pong" });
    await vi.advanceTimersByTimeAsync(6000);
    expect(Socket.instances).toHaveLength(3);
    expect(mobile.getMobileConnectionStatus()).toBe("connected");
  });

  it("probes a foregrounded socket, keeping a responsive tab but retiring a silent one", async () => {
    const tab = Object.assign(new EventTarget(), { visibilityState: "visible" });
    vi.stubGlobal("document", tab);
    const current = await connect();
    tab.dispatchEvent(new Event("visibilitychange"));
    expect(current.sent).toEqual([{ type: "ping" }]);
    current.frame({ type: "pong" });
    await vi.advanceTimersByTimeAsync(6000);
    expect(Socket.instances).toHaveLength(1);
    tab.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(3000);
    expect(Socket.instances).toHaveLength(2);
  });

  it("recovers on network return without waiting for stale close or retrying policy refusal", async () => {
    const events = new EventTarget();
    window.addEventListener = events.addEventListener.bind(events);
    vi.stubGlobal("document", { visibilityState: "hidden" });
    const old = await connect();
    events.dispatchEvent(new Event("offline"));
    events.dispatchEvent(new Event("online"));
    expect(Socket.instances).toHaveLength(2);
    const current = Socket.instances[1];
    current.open(false);
    expect(current.sent[0].previousClose).toMatchObject({
      code: 1006, cause: "offline", hidden: true, backgrounded: true, networkChanged: true, wasClean: false,
    });
    current.frame({ type: "pong" });
    old.close();
    await vi.advanceTimersByTimeAsync(5000);
    expect(Socket.instances).toHaveLength(2);
    expect(mobile.getMobileConnectionStatus()).toBe("connected");
    current.close(4403);
    events.dispatchEvent(new Event("online"));
    expect(Socket.instances).toHaveLength(2);
  });

  it("uses a failed replacement's own refusal code even with an unacknowledged close report", async () => {
    const old = await connect();
    old.close(1006);
    await vi.advanceTimersByTimeAsync(1000);
    const next = Socket.instances[1];
    next.open(false);
    next.close(4403);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(Socket.instances).toHaveLength(2);
    expect(mobile.getMobileConnectionStatus()).toBe("disconnected");
    mobile.retryMobileConnection();
    const manual = Socket.instances[2];
    manual.open(false);
    expect(manual.sent[0].previousClose).toEqual({ ...(next.sent[0].previousClose as object), retryMs: 61000 });
  });

  it("uses capped backoff across prolonged restarts without giving up and retries immediately on visibility/online", async () => {
    const events = new EventTarget();
    window.addEventListener = events.addEventListener.bind(events);
    await connect();
    for (let i = 0; i < 6; i++) {
      Socket.instances[i].close(1011);
      await vi.advanceTimersByTimeAsync(15_000);
      Socket.instances[i + 1]?.open(false);
    }
    expect(mobile.getMobileConnectionStatus()).toBe("reconnecting");
    expect(mobile.isMobileAuthRequired()).toBe(false);
    // Simulate a prolonged outage (Lens/Gateway restart or relay drop > 60s): still reconnecting at capped backoff.
    Socket.instances[Socket.instances.length - 1].close(1006);
    const beforeOnline = Socket.instances.length;
    events.dispatchEvent(new Event("online"));
    expect(Socket.instances.length).toBe(beforeOnline + 1);
    Socket.instances[Socket.instances.length - 1].open();
    expect(mobile.getMobileConnectionStatus()).toBe("connected");
  });

  it("waits for reconnect before the first lazy plugin bootstrap without queuing writes", async () => {
    const first = await connect();
    first.close(4403);
    const bootstrap = window.lensElectron!.invoke("plugins.interop_bootstrap", {});
    await expect(invokeBackend("sessions.send_message", {})).rejects.toThrow(/disconnect/i);
    mobile.retryMobileConnection();
    const next = Socket.instances[1];
    next.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(next.sent.map(f => f.command)).toEqual(["plugins.interop_bootstrap"]);
    next.result(next.sent[0].id, { ok: true });
    await expect(bootstrap).resolves.toEqual({ ok: true });
  });

  it("installs once on the serving origin without touching native hosts", async () => {
    const socket = await connect();
    await mobile.installMobileTransport();
    expect(Socket.instances).toHaveLength(1);
    expect(String(socket.url)).toBe("wss://owner.example:1234/lens/socket");
    const { createTauriPythonRuntime } = await import("../implementations/tauriPythonRuntime");
    expect(createTauriPythonRuntime()).toMatchObject({
      info: { kind: "remote" },
      capabilities: { supportsBackendBridge: true, supportsFolderPicker: false, supportsNativeWindowControls: false },
    });
  });

  it("keeps a native bridge intact", async () => {
    const bridge = {} as NonNullable<Window["lensElectron"]>;
    window.lensElectron = bridge;
    await mobile.installMobileTransport();
    expect(window.lensElectron).toBe(bridge);
    expect(Socket.instances).toHaveLength(0);
  });

  it("keeps reconnecting across failed handshakes with capped backoff and enters auth-required without reload on 4403", async () => {
    const reload = vi.fn();
    Object.defineProperty(window, "location", {
      value: { origin: "https://owner.example:1234", pathname: "/lens/", protocol: "https:", reload },
      configurable: true,
    });
    const ready = mobile.installMobileTransport();
    await vi.advanceTimersByTimeAsync(90_000);
    expect(Socket.instances.length).toBeGreaterThanOrEqual(6);
    expect(mobile.getMobileConnectionStatus()).toBe("reconnecting");
    expect(mobile.isMobileAuthRequired()).toBe(false);
    Socket.instances[Socket.instances.length - 1].open();
    await ready;
    expect(mobile.getMobileConnectionStatus()).toBe("connected");
    // Revoked / expired device -> 4403 stops auto-retry, flags auth required, and does NOT reload.
    Socket.instances[Socket.instances.length - 1].close(4403);
    expect(mobile.getMobileConnectionStatus()).toBe("disconnected");
    expect(mobile.isMobileAuthRequired()).toBe(true);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(reload).not.toHaveBeenCalled();
    // After in-place passkey unlock, retryMobileConnection clears authRequired and resumes.
    mobile.retryMobileConnection();
    expect(mobile.isMobileAuthRequired()).toBe(false);
    Socket.instances[Socket.instances.length - 1].open();
    expect(mobile.getMobileConnectionStatus()).toBe("connected");
  });

  it("hears a refusal whose close event comes after the handshake deadline", async () => {
    const cache = await import("@/lib/phoneCache");
    const cleared = vi.spyOn(cache, "wipePhoneCache");
    void mobile.installMobileTransport();
    const first = Socket.instances[0]!;
    await vi.advanceTimersByTimeAsync(3500);
    first.readyState = 2;
    await vi.advanceTimersByTimeAsync(1000);
    first.close(4403);
    expect(mobile.isMobileAuthRequired()).toBe(true);
    expect(mobile.getMobileConnectionStatus()).toBe("disconnected");
    expect(cleared).toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(Socket.instances).toHaveLength(1);
  });

  it("matches replies by id, preserves typed errors and rejects plain errors", async () => {
    const socket = await connect();
    const args = { session_id: "s", task_id: "t" };
    const read = invokeBackend("sessions.list", args);
    const send = invokeBackend("sessions.send_message", args);
    expect(socket.sent[0]).toEqual({ type: "invoke", command: "sessions.list", args, id: expect.any(String) });
    socket.frame({ type: "result", id: socket.sent[1].id, envelope: {
      __lensInvokeResult: false, code: "NOT_ADMITTED", message: "busy",
    } });
    await expect(send).rejects.toMatchObject({ code: "NOT_ADMITTED" });
    socket.result(socket.sent[0].id, args);
    await expect(read).resolves.toEqual(args);
    const plain = invokeBackend("sessions.list", {});
    socket.frame({ type: "result", id: socket.sent[2].id, envelope: {
      __lensInvokeResult: false, message: "ordinary failure",
    } });
    await expect(plain).rejects.toThrow("ordinary failure");
    await expect(window.lensElectron!.invoke("bare")).rejects.toThrow(/wire-naming/);
    await expect(nativeListen("", vi.fn())).rejects.toThrow();
    await expect(window.lensElectron!.invoke("invalid.nested.verb")).rejects.toThrow();
    expect(socket.sent).toHaveLength(3);
  });

  it("shares subscriptions, rejects interrupted mutations, restores only live listeners and ignores stale frames", async () => {
    const changes: string[] = [];
    // listeners also hear countdown updates; record status changes only.
    const stop = mobile.subscribeMobileConnection(() => {
      const next = mobile.getMobileConnectionStatus();
      if (changes[changes.length - 1] !== next) changes.push(next);
    });
    const socket = await connect();
    const one = vi.fn();
    const two = vi.fn();
    const off1 = await nativeListen("token", one);
    const off2 = await nativeListen("token", two);
    const subscribe = { type: "subscribe", event: "token" };
    expect(socket.sent).toEqual([subscribe]);
    const send = invokeBackend("sessions.send_message", {});
    socket.close();
    await expect(send).rejects.toThrow(/disconnect/i);
    await expect(invokeBackend("sessions.send_message", {})).rejects.toThrow(/disconnect/i);
    off1();
    await vi.advanceTimersByTimeAsync(1000);
    const next = Socket.instances[1];
    next.open();
    expect(next.sent).toEqual([subscribe]);
    const frame = { type: "event", event: "token", payload: { session_id: "x", delta: "text" } };
    socket.frame(frame);
    next.frame(frame);
    expect(one).not.toHaveBeenCalled();
    expect(two).toHaveBeenCalledExactlyOnceWith({ payload: frame.payload });
    off2();
    off2();
    expect(next.sent).toEqual([subscribe, { type: "unsubscribe", event: "token" }]);
    next.close(1008);
    await vi.advanceTimersByTimeAsync(60000);
    expect(Socket.instances).toHaveLength(2);
    expect(changes).toEqual(["connecting", "connected", "reconnecting", "connected", "disconnected"]);
    stop();
    mobile.retryMobileConnection();
    expect(Socket.instances).toHaveLength(3);
  });

  it("keeps a connected socket passively refreshed for 2h with no user input and no passkey prompt", async () => {
    const socket = await connect();
    await vi.advanceTimersByTimeAsync(2 * 60 * 60_000);
    const pings = socket.sent.filter((frame) => frame.type === "ping");
    expect(pings.length).toBeGreaterThanOrEqual(24);
    expect(mobile.getMobileConnectionStatus()).toBe("connected");
    expect(mobile.isMobileAuthRequired()).toBe(false);
    // Once disconnected, passive keepalive stops sending pings.
    const countBeforeDisconnect = socket.sent.length;
    socket.close(4403);
    await vi.advanceTimersByTimeAsync(15 * 60_000);
    expect(socket.sent.length).toBe(countBeforeDisconnect);
  });

  it("limits buffered bytes and times out abandoned requests", async () => {
    const socket = await connect();
    socket.bufferedAmount = 32 * 1024 * 1024;
    await expect(invokeBackend("sessions.list", {})).rejects.toThrow();
    expect(socket.sent).toHaveLength(0);
    socket.bufferedAmount = 0;
    const timed = expect(invokeBackend("sessions.list", {})).rejects.toMatchObject({ code: "BACKEND_TIMEOUT" });
    await vi.advanceTimersByTimeAsync(120000);
    await timed;
  });

  it.each(["bus", "lanes"] as const)("re-registers a live %s channel and forgets it on unsubscribe", async domain => {
    const socket = await connect();
    const args = domain === "lanes"
      ? { channel_id: "test", lane: "lens.core/settings", plugin_id: "lens.core", after_seq: null, epoch: null }
      : { channel_id: "test" };
    const event = domain + ":test";
    const listener = vi.fn();
    const off = await nativeListen(event, listener);
    const opening = invokeBackend(`${domain}.subscribe`, args);
    socket.result(socket.sent[1].id, { ok: true });
    await opening;
    socket.close();
    mobile.retryMobileConnection();
    const next = Socket.instances[1];
    next.open();
    expect(next.sent).toEqual([
      { type: "subscribe", event },
      { type: "invoke", id: expect.any(String), command: domain + ".subscribe", args },
    ]);
    next.result(next.sent[1].id, { ok: true });
    await vi.advanceTimersByTimeAsync(0);
    if (domain === "lanes") expect(listener).toHaveBeenCalledWith({
      payload: { type: "CUSTOM", name: "lane", value: { t: "gap", reason: "reset" } },
    });
    next.close();
    off();
    mobile.retryMobileConnection();
    const last = Socket.instances[2];
    last.open();
    expect(last.sent).toHaveLength(0);
  });

  it("opens web links as independent tabs and uploads selected files and composer images", async () => {
    const socket = await connect();
    await window.lensElectron!.openExternal("https://example.org/");
    expect(window.open).toHaveBeenCalledWith("https://example.org/", "_blank", "noopener,noreferrer");
    await expect(window.lensElectron!.openExternal("javascript:alert(1)")).rejects.toThrow();
    const image = writeImageAttachment({ name: "a.png", mimeType: "image/png", bytes: new Uint8Array([0, 255]).buffer });
    await vi.advanceTimersByTimeAsync(0);
    expect(socket.sent[0]).toMatchObject({
      type: "desktop", command: "writeImageAttachment", args: { name: "a.png", mimeType: "image/png", base64: "AP8=" },
    });
    socket.result(socket.sent[0].id, "/uploads/a.png");
    await expect(image).resolves.toBe("/uploads/a.png");
    const input = {
      files: [new File(["notes"], "note.txt", { type: "text/plain" })],
      onchange: () => {}, oncancel: () => {}, click() { this.onchange(); },
    };
    vi.stubGlobal("document", { createElement: () => input });
    const path = pickFilePath();
    await vi.advanceTimersByTimeAsync(0);
    expect(socket.sent[1]).toMatchObject({
      type: "desktop", command: "writeFileAttachment", args: { name: "note.txt", mimeType: "text/plain", base64: "bm90ZXM=" },
    });
    socket.result(socket.sent[1].id, "/uploads/note.txt");
    await expect(path).resolves.toBe("/uploads/note.txt");
    input.click = () => input.oncancel();
    await expect(pickFilePath()).resolves.toBeNull();
    expect(socket.sent).toHaveLength(2);
  });

  it("saves a chosen image after the reconnect when choosing it had put Lens in the background", async () => {
    const first = await connect();
    first.close();
    const image = writeImageAttachment({ name: "a.png", mimeType: "image/png", bytes: new Uint8Array([0, 255]).buffer });
    const saves = (socket: Socket) => socket.sent.filter(frame => frame.command === "writeImageAttachment");
    await vi.advanceTimersByTimeAsync(1_000);
    const second = Socket.instances[1]!;
    second.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(saves(second)).toHaveLength(1);
    // The line drops again before the answer: the picture is saved once more, not lost.
    second.close();
    await vi.advanceTimersByTimeAsync(2_000);
    const third = Socket.instances[2]!;
    third.open();
    await vi.advanceTimersByTimeAsync(0);
    third.result(saves(third)[0]!.id, "/uploads/a.png");
    await expect(image).resolves.toBe("/uploads/a.png");
    // Access taken away: it fails at once instead of waiting.
    const refused = writeFileAttachment({ name: "b.txt", mimeType: "text/plain", bytes: new Uint8Array([1]).buffer });
    const failed = expect(refused).rejects.toThrow("Lens disconnected");
    third.close(1008);
    await vi.advanceTimersByTimeAsync(0);
    await failed;
  });

  it("streams an 18 MiB .m4a in chunks and rejects files over 100 MiB with a clear error", async () => {
    const socket = await connect();
    const m4aBytes = new Uint8Array(18 * 1024 * 1024);
    m4aBytes[0] = 0x00;
    m4aBytes[4] = 0x66; // ftyp
    m4aBytes[m4aBytes.length - 1] = 0x7f;
    const m4aFile = new File([m4aBytes], "interview.m4a", { type: "audio/mp4" });

    // Auto-answer the chunked upload frames as they arrive
    const receivedFrames: Array<Record<string, unknown>> = [];
    const origSend = socket.send.bind(socket);
    socket.send = (data: string) => {
      origSend(data);
      const frame = JSON.parse(data) as Record<string, unknown>;
      receivedFrames.push(frame);
      if (frame.type !== "desktop") return;
      queueMicrotask(() => {
        if (frame.command === "uploadAttachmentStart") {
          socket.result(frame.id, { uploadId: "u-18m", chunkSize: 2 * 1024 * 1024, maxBytes: 100 * 1024 * 1024 });
        } else if (frame.command === "uploadAttachmentChunk") {
          const args = frame.args as { offset: number; base64: string };
          socket.result(frame.id, { received: args.offset + Math.floor((args.base64.length * 3) / 4) });
        } else if (frame.command === "uploadAttachmentFinish") {
          socket.result(frame.id, "/uploads/u-18m-interview.m4a");
        }
      });
    };

    const uploaded = await writeFileAttachment({
      file: m4aFile,
      name: "interview.m4a",
      mimeType: "audio/mp4",
    });

    expect(uploaded).toBe("/uploads/u-18m-interview.m4a");
    expect(receivedFrames[0]).toMatchObject({
      type: "desktop",
      command: "uploadAttachmentStart",
      args: { name: "interview.m4a", mimeType: "audio/mp4", size: 18 * 1024 * 1024, image: false },
    });
    const chunks = receivedFrames.filter((f) => f.command === "uploadAttachmentChunk");
    expect(chunks).toHaveLength(9);
    expect(chunks[0]?.args).toMatchObject({ uploadId: "u-18m", offset: 0 });
    expect(chunks[8]?.args).toMatchObject({ uploadId: "u-18m", offset: 16 * 1024 * 1024 });
    expect(receivedFrames.at(-1)).toMatchObject({
      type: "desktop",
      command: "uploadAttachmentFinish",
      args: { uploadId: "u-18m" },
    });

    const oversized = { size: 105 * 1024 * 1024, slice: () => new Blob([]), arrayBuffer: async () => new ArrayBuffer(0) } as unknown as Blob;
    await expect(
      writeFileAttachment({ file: oversized, name: "raw-video.mov", mimeType: "video/quicktime" }),
    ).rejects.toThrow(/100 MB/);
  });

  it("isolates a retired lane on reconnect and never retries it", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const first = await connect();
      await nativeListen("lanes:gone", vi.fn());
      const ack = invokeBackend("lanes.subscribe", { channel_id: "gone", lane: "lens.core/settings", plugin_id: "lens.core" });
      first.result(first.sent[1].id, { ok: true });
      await ack;
      first.close();
      mobile.retryMobileConnection();
      const next = Socket.instances[1];
      next.open();
      next.result(next.sent[1].id, { ok: false, refused: "unavailable" });
      await vi.advanceTimersByTimeAsync(0);
      expect(mobile.getMobileConnectionStatus()).toBe("connected");
      expect(warn).toHaveBeenCalledOnce();
      next.close();
      mobile.retryMobileConnection();
      const last = Socket.instances[2];
      last.open();
      expect(last.sent.some(frame => frame.command === "lanes.subscribe")).toBe(false);
    } finally {
      warn.mockRestore();
    }
  });

  it("streams terminal replay then live output through the existing provider", async () => {
    const socket = await connect();
    const endpointId = "local-shell";
    const connection = createElectronTerminalProvider().connect({
      providerId: "lens.plugins.local.terminal", endpointId, writable: true, resizePty: true,
      metadata: { operatorDrawer: true },
    });
    expect(socket.sent[0]).toEqual({ type: "subscribe", event: "terminal:frame" });
    expect(socket.sent[1]).toMatchObject({ type: "desktop", command: "terminalAttach", args: { endpointId, profile: "user-shell" } });
    const payload = { attachId: "a", endpointId, kind: "output", data: "past" };
    socket.frame({ type: "event", event: "terminal:frame", payload });
    socket.result(socket.sent[1].id, { attachId: "a" });
    const terminal = await connection;
    const output = vi.fn();
    const exit = vi.fn();
    terminal.onExit?.(exit);
    terminal.onOutput(output);
    await terminal.start?.();
    socket.frame({ type: "event", event: "terminal:frame", payload: { ...payload, data: "live" } });
    expect(output.mock.calls).toEqual([["past", { history: true }], ["live", undefined]]);
    const input = terminal.write("x");
    expect(socket.sent[2]).toMatchObject({ type: "desktop", command: "terminalInput", args: { attachId: "a", data: "x" } });
    socket.result(socket.sent[2].id, null);
    await input;
    socket.close();
    expect(exit).toHaveBeenCalledExactlyOnceWith({ exitCode: null, signal: null });
    mobile.retryMobileConnection();
    const next = Socket.instances[1];
    next.open();
    await expect(window.lensElectron!.terminalInput!("a", "stale")).rejects.toThrow();
    expect(next.sent).toEqual([{ type: "subscribe", event: "terminal:frame" }]);
    await terminal.close();
  });

  it("admits decision reads during a full read burst and queues project/nerve-center reads instead of throwing busy", async () => {
    const socket = await connect();
    const burst = Promise.all(Array.from({ length: 48 }, (_, i) => invokeBackend("projects.get_project", { project_id: `p-${i}` })));
    expect(socket.sent).toHaveLength(48);
    // First decision read uses its reserved ticket slot immediately.
    const decisionRead = invokeBackend("projects.action_decisions_list", { project_id: "p-main", state: "open" });
    expect(socket.sent).toHaveLength(49);
    expect(socket.sent[48].command).toBe("projects.action_decisions_list");
    // Additional decision and Nerve Center reads queue cleanly in deferredReads rather than throwing busy.
    const queuedDecision = invokeBackend("projects.action_decisions_list", { project_id: "p-main", state: "decided" });
    const queuedDoc = invokeBackend("projects.project_doc_read", { project_id: "p-main", kind: "plans", slug: "video" });
    expect(socket.sent).toHaveLength(49);
    // Mutations are never silently deferred as safe reads while all 48 ordinary slots are full.
    await expect(invokeBackend("projects.action_decision_answer", { decision_id: "d-76" })).rejects.toThrow(/busy/);
    socket.result(socket.sent[48].id, { decisions: [{ ref: "D-76" }] });
    await expect(decisionRead).resolves.toEqual({ decisions: [{ ref: "D-76" }] });
    for (const frame of socket.sent.slice(0, 48)) socket.result(frame.id, { id: frame.id });
    await burst;
    expect(socket.sent.slice(49).map(f => f.command)).toEqual(["projects.action_decisions_list", "projects.project_doc_read"]);
    socket.result(socket.sent[49].id, { decisions: [] });
    socket.result(socket.sent[50].id, { slug: "video" });
    await expect(queuedDecision).resolves.toEqual({ decisions: [] });
    await expect(queuedDoc).resolves.toEqual({ slug: "video" });
  });

  it("surfaces calm user-facing transport copy and strips raw wire prefixes from peer errors", async () => {
    const socket = await connect();

    // Buffer limit error uses plain user copy instead of socket buffer jargon.
    socket.bufferedAmount = 32 * 1024 * 1024;
    await expect(invokeBackend("sessions.list", {})).rejects.toThrow(
      "Connection is backed up. Please wait a moment and try again.",
    );
    socket.bufferedAmount = 0;

    // Channel descriptor overflow uses calm live-updates copy.
    await nativeListen("lanes:big", vi.fn());
    await expect(
      invokeBackend("lanes.subscribe", { channel_id: "big", payload: "x".repeat(5000) }),
    ).rejects.toThrow("Live updates couldn't start for this view. Reconnecting may help.");

    // Raw wire/Python error replies from an older desktop peer are cleaned before surfacing.
    const call = invokeBackend("projects.action_item_update", { item_id: "t1" });
    const req = socket.sent.find(frame => frame.command === "projects.action_item_update");
    expect(req).toBeDefined();
    socket.frame({
      type: "result",
      id: req!.id,
      envelope: {
        __lensInvokeResult: false,
        message: "Error invoking remote method 'lens:invoke': Error: projects.action_item_update: ValueError: Title is required",
      },
    });
    await expect(call).rejects.toThrow("Title is required");
  });

  it("backs off 1s -> 2s -> 4s … capped at 30s in the background, recovers when the relay returns, and resets on success", async () => {
    expect(mobile.MOBILE_RETRY_BASE_MS).toBe(1000);
    expect(mobile.MOBILE_RETRY_CAP_MS).toBe(30_000);
    vi.stubGlobal("document", Object.assign(new EventTarget(), { visibilityState: "hidden" }));
    const initial = await connect();

    initial.close(1006);
    expect(mobile.getMobileConnectionStatus()).toBe("reconnecting");
    const droppedAt = Date.now();
    expect(mobile.getMobileConnectionDetail()).toMatchObject({
      status: "reconnecting", disconnectedAt: droppedAt, nextRetryAt: droppedAt + 1000, offline: false, refused: false,
    });

    const expectedDelays = [1000, 2000, 4000, 8000, 16_000, 30_000, 30_000];
    for (let i = 0; i < expectedDelays.length; i++) {
      const delay = expectedDelays[i]!;
      const before = Socket.instances.length;
      expect(mobile.getMobileConnectionDetail().nextRetryAt).toBe(Date.now() + delay);
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(Socket.instances).toHaveLength(before);
      await vi.advanceTimersByTimeAsync(1);
      expect(Socket.instances).toHaveLength(before + 1);
      // A try is in flight: no countdown, still reconnecting, still the first drop time.
      expect(mobile.getMobileConnectionDetail()).toMatchObject({ status: "reconnecting", disconnectedAt: droppedAt });
      expect(mobile.getMobileConnectionDetail().nextRetryAt).toBeUndefined();
      if (i < expectedDelays.length - 1) Socket.instances[Socket.instances.length - 1]!.close(1006);
    }

    const recovered = Socket.instances[Socket.instances.length - 1]!;
    recovered.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(mobile.getMobileConnectionDetail()).toMatchObject({ status: "connected", disconnectedAt: undefined });

    // Reset on success: the very next drop retries after 1s again.
    recovered.close(1006);
    const beforeResetRetry = Socket.instances.length;
    await vi.advanceTimersByTimeAsync(999);
    expect(Socket.instances).toHaveLength(beforeResetRetry);
    await vi.advanceTimersByTimeAsync(1);
    expect(Socket.instances).toHaveLength(beforeResetRetry + 1);
  });

  it("is back soon after a network change that leaves the first tries hanging, while somebody looks", async () => {
    const connection = new EventTarget();
    vi.stubGlobal("document", Object.assign(new EventTarget(), { visibilityState: "visible" }));
    vi.stubGlobal("navigator", { connection });
    const old = await connect();
    // A dead line answers nothing and holds back its close event.
    vi.spyOn(Socket.prototype, "close").mockImplementation(() => {});
    connection.dispatchEvent(new Event("change"));
    expect(old.sent).toEqual([{ type: "ping" }]);
    await vi.advanceTimersByTimeAsync(4500);
    const began = Date.now();
    expect(Socket.instances).toHaveLength(2);
    const startedAfter: number[] = [0];
    while (Date.now() - began < 40_000) {
      const before = Socket.instances.length;
      await vi.advanceTimersByTimeAsync(500);
      if (Socket.instances.length > before) startedAfter.push(Date.now() - began);
    }
    expect(startedAfter).toEqual([0, 5000, 11_000, 21_000, 36_000]);
    Socket.instances.at(-1)!.open();
    expect(mobile.getMobileConnectionStatus()).toBe("connected");
  });

  it("jitters each delay by at most 20% and never past the 30s cap", () => {
    for (const attempt of [0, 1, 2, 3, 4, 5, 6, 12, 40]) {
      const base = Math.min(30_000, 1000 * 2 ** attempt);
      const low = mobile.mobileRetryDelay(attempt, () => 0);
      const high = mobile.mobileRetryDelay(attempt, () => 0.999999);
      expect(low).toBe(Math.round(base * 0.8));
      expect(high).toBeLessThanOrEqual(Math.min(30_000, Math.round(base * 1.2)));
      expect(high).toBeGreaterThan(low);
    }
    expect(mobile.mobileRetryDelay(0, () => 0.5)).toBe(1000);
    expect(mobile.mobileRetryDelay(9, () => 0.999999)).toBe(30_000);
  });

  it("offline shows Disconnected and the online event retries at once, skipping the backoff", async () => {
    const winEvents = new EventTarget();
    window.addEventListener = winEvents.addEventListener.bind(winEvents);
    const first = await connect();
    // Grow the backoff first so an immediate retry is distinguishable.
    first.close(1006);
    await vi.advanceTimersByTimeAsync(1000);
    Socket.instances[1]!.close(1006);
    expect(mobile.getMobileConnectionDetail().nextRetryAt).toBe(Date.now() + 2000);

    const seen: boolean[] = [];
    const stop = mobile.subscribeMobileConnection(() => seen.push(mobile.getMobileConnectionDetail().offline));
    winEvents.dispatchEvent(new Event("offline"));
    expect(mobile.getMobileConnectionDetail()).toMatchObject({ status: "reconnecting", offline: true });
    expect(seen).toContain(true);

    const before = Socket.instances.length;
    winEvents.dispatchEvent(new Event("online"));
    expect(Socket.instances).toHaveLength(before + 1);
    expect(mobile.getMobileConnectionDetail().offline).toBe(false);
    Socket.instances[before]!.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(mobile.getMobileConnectionStatus()).toBe("connected");
    stop();
  });

  it("a refused connection is Disconnected with no automatic retry", async () => {
    const first = await connect();
    first.close(4401);
    expect(mobile.getMobileConnectionDetail()).toMatchObject({
      status: "disconnected", refused: true, nextRetryAt: undefined, disconnectedAt: Date.now(),
    });
    const before = Socket.instances.length;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(Socket.instances).toHaveLength(before);
  });

  // Phone link taps change 's rule: an in-flight
  // session prompt is resent ONCE after a proved reconnect with its original
  // frame (same clientMessageId); everything else is still never replayed.
  const promptFrames = (socket: Socket) => socket.sent.filter(f => f.command === "nexus.prompt");

  it("resends an in-flight prompt exactly once after a proved reconnect, with the same clientMessageId", async () => {
    const first = await connect();
    const prompt = invokeBackend("nexus.prompt", { clientMessageId: "input_drop1", message: "hello" });
    const original = promptFrames(first)[0]!;
    first.close(1006);
    // Held for the reconnect, not Check delivery.
    expect(mobile.hasInterruptedSend()).toBe(false);
    await vi.advanceTimersByTimeAsync(1000);
    const second = Socket.instances[1]!;
    second.open();
    await vi.advanceTimersByTimeAsync(0);
    const resent = promptFrames(second);
    expect(resent).toHaveLength(1);
    expect(resent[0]).toEqual(original);
    expect((resent[0]!.args as { clientMessageId: string }).clientMessageId).toBe("input_drop1");
    second.result(resent[0]!.id, { disposition: "acknowledged", clientMessageId: "input_drop1" });
    await expect(prompt).resolves.toEqual({ disposition: "acknowledged", clientMessageId: "input_drop1" });
    expect(mobile.hasInterruptedSend()).toBe(false);
    // A later drop and reconnect never sends it again.
    second.close(1006);
    await vi.advanceTimersByTimeAsync(1000);
    Socket.instances[2]!.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(promptFrames(Socket.instances[2]!)).toEqual([]);
  });

  it("asks for nothing large after a break until its own messages have an answer", async () => {
    const first = await connect();
    const prompt = invokeBackend("nexus.prompt", { clientMessageId: "input_first", message: "hello" });
    first.close(1006);
    await vi.advanceTimersByTimeAsync(1000);
    const second = Socket.instances[1]!;
    second.open();
    await vi.advanceTimersByTimeAsync(0);
    const asked = () => second.sent.map(frame => frame.command).filter(Boolean);
    const tail = invokeBackend("nexus.observe_tail", { sessionId: "s" });
    const rows = invokeBackend("nexus.session_transcript", { sessionId: "s" });
    const recovery = invokeBackend("nexus.submission_recovery", { sessionId: "s" });
    await vi.advanceTimersByTimeAsync(0);
    expect(asked()).toEqual(["nexus.prompt", "nexus.submission_recovery"]);
    second.result(promptFrames(second)[0]!.id, { disposition: "acknowledged" });
    await vi.advanceTimersByTimeAsync(0);
    expect(asked()).toEqual(["nexus.prompt", "nexus.submission_recovery", "nexus.observe_tail", "nexus.session_transcript"]);
    for (const frame of second.sent.slice(1)) if (frame.id) second.result(frame.id, "answer");
    await Promise.all([prompt, tail, rows, recovery]);
  });

  it("does not wait for ever for the answer to its own message", async () => {
    const first = await connect();
    void invokeBackend("nexus.prompt", { clientMessageId: "input_silent", message: "hello" }).catch(() => {});
    first.close(1006);
    await vi.advanceTimersByTimeAsync(1000);
    const second = Socket.instances[1]!;
    second.open();
    await vi.advanceTimersByTimeAsync(0);
    void invokeBackend("nexus.observe_tail", { sessionId: "s" }).catch(() => {});
    await vi.advanceTimersByTimeAsync(mobile.OWN_MESSAGES_FIRST_MS);
    expect(second.sent.some(frame => frame.command === "nexus.observe_tail")).toBe(true);
  });

  it("lets what is not on the screen wait for the chat's rows, then asks for it one after the other", async () => {
    const socket = await connect();
    const asked = () => socket.sent.map(frame => frame.command).filter(Boolean);
    const answer = (command: string) => socket.result(socket.sent.find(frame => frame.command === command)!.id, command);
    const reads = (["nexus.session_transcript", "projects.needs_you_list", "nexus.model_registry", "projects.action_decisions_list"] as const)
      .map(command => invokeBackend(command, { of: command }));
    await vi.advanceTimersByTimeAsync(0);
    // A ticket that somebody opens is on the screen, and goes at once.
    expect(asked()).toEqual(["nexus.session_transcript", "projects.action_decisions_list"]);
    answer("nexus.session_transcript");
    await vi.advanceTimersByTimeAsync(0);
    expect(asked().slice(2)).toEqual(["projects.needs_you_list"]);
    answer("projects.needs_you_list");
    await vi.advanceTimersByTimeAsync(0);
    expect(asked().slice(3)).toEqual(["nexus.model_registry"]);
    answer("nexus.model_registry");
    answer("projects.action_decisions_list");
    await expect(Promise.all(reads)).resolves.toHaveLength(4);
  });

  it("rejects what waited for the chat when the line breaks, and starts anew", async () => {
    const socket = await connect();
    const rows = invokeBackend("nexus.session_transcript", { sessionId: "s" });
    const list = invokeBackend("projects.needs_you_list", { limit: 1 });
    const failed = Promise.allSettled([rows, list]);
    socket.close(1006);
    expect((await failed).map(result => result.status)).toEqual(["rejected", "rejected"]);
    await vi.advanceTimersByTimeAsync(1000);
    const next = Socket.instances[1]!;
    next.open();
    await vi.advanceTimersByTimeAsync(0);
    void invokeBackend("projects.needs_you_list", { limit: 1 }).catch(() => {});
    await vi.advanceTimersByTimeAsync(0);
    expect(next.sent.some(frame => frame.command === "projects.needs_you_list")).toBe(true);
  });

  it("gives a registration step that a slow line could not answer in time more time", async () => {
    const socket = await connect();
    const step = () => invokeBackend("plugins.interop_activate", { ownerLease: "o" }).then(() => "answered", () => "too late");
    const first = step();
    await vi.advanceTimersByTimeAsync(4000);
    expect(await first).toBe("too late");
    const second = step();
    await vi.advanceTimersByTimeAsync(7000);
    socket.result(socket.sent.at(-1)!.id, { ok: true });
    expect(await second).toBe("answered");
    const third = step();
    await vi.advanceTimersByTimeAsync(4000);
    expect(await third).toBe("too late");
  });

  it("a resent prompt lost again lands in Check delivery and is never sent a third time", async () => {
    const first = await connect();
    const prompt = invokeBackend("nexus.prompt", { clientMessageId: "input_drop2", message: "hello" });
    first.close(1006);
    await vi.advanceTimersByTimeAsync(1000);
    const second = Socket.instances[1]!;
    second.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(promptFrames(second)).toHaveLength(1);
    second.close(1006);
    await expect(prompt).rejects.toMatchObject({ code: "LENS_DISCONNECTED", sent: true });
    expect(mobile.hasInterruptedSend()).toBe(true);
    await vi.advanceTimersByTimeAsync(2000);
    const third = Socket.instances[2]!;
    third.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(promptFrames(third)).toEqual([]);
  });

  it("a held prompt with no reconnect, or a refusal, lands in Check delivery without a resend", async () => {
    const first = await connect();
    const slow = invokeBackend("nexus.prompt", { clientMessageId: "input_slow", message: "a" });
    first.close(1006);
    const settled = vi.fn();
    void slow.catch(settled);
    await vi.advanceTimersByTimeAsync(59_000);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(settled).toHaveBeenCalledWith(expect.objectContaining({ code: "LENS_DISCONNECTED", sent: true }));
    expect(mobile.hasInterruptedSend()).toBe(true);
    expect(Socket.instances.slice(1).every(socket => promptFrames(socket).length === 0)).toBe(true);
  });

  it("a refusal fails a held prompt at once", async () => {
    const first = await connect();
    const prompt = invokeBackend("nexus.prompt", { clientMessageId: "input_refused", message: "a" });
    first.close(1006);
    await vi.advanceTimersByTimeAsync(1000);
    Socket.instances[1]!.close(4403);
    await expect(prompt).rejects.toMatchObject({ code: "LENS_DISCONNECTED", sent: true });
    expect(mobile.hasInterruptedSend()).toBe(true);
  });

  // the rule: Lens never holds a send. A prompt made while the link is down
  // waits on the phone, in order, behind any held prompt, and goes out once.
  const promptIds = (socket: Socket) =>
    promptFrames(socket).map(frame => (frame.args as { clientMessageId: string }).clientMessageId);

  it("queues two quick prompts made offline and delivers them in order, exactly once, after reconnect", async () => {
    const first = await connect();
    first.close(1006);
    const b = invokeBackend("nexus.prompt", { clientMessageId: "input_b", message: "B" });
    const c = invokeBackend("nexus.prompt", { clientMessageId: "input_c", message: "C" });
    const settled = vi.fn();
    void Promise.allSettled([b, c]).then(settled);
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    const second = Socket.instances[1]!;
    second.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(promptIds(second)).toEqual(["input_b", "input_c"]);
    for (const frame of promptFrames(second)) second.result(frame.id, { disposition: "acknowledged" });
    await expect(b).resolves.toEqual({ disposition: "acknowledged" });
    await expect(c).resolves.toEqual({ disposition: "acknowledged" });
    second.close(1006);
    await vi.advanceTimersByTimeAsync(1000);
    Socket.instances[2]!.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(promptFrames(Socket.instances[2]!)).toEqual([]);
  });

  it("keeps later prompts behind one in its resend hold, even before the link is proved", async () => {
    const first = await connect();
    const a = invokeBackend("nexus.prompt", { clientMessageId: "input_a", message: "A" });
    const original = promptFrames(first)[0]!;
    first.close(1006);
    const b = invokeBackend("nexus.prompt", { clientMessageId: "input_b", message: "B" });
    await vi.advanceTimersByTimeAsync(1000);
    const second = Socket.instances[1]!;
    second.open(false);
    // Upgraded but not proved yet: nothing goes out, a new prompt still queues.
    const c = invokeBackend("nexus.prompt", { clientMessageId: "input_c", message: "C" });
    expect(promptFrames(second)).toEqual([]);
    second.sent.shift();
    second.frame({ type: "pong" });
    await vi.advanceTimersByTimeAsync(0);
    expect(promptIds(second)).toEqual(["input_a", "input_b", "input_c"]);
    expect(promptFrames(second)[0]).toEqual(original);
    for (const frame of promptFrames(second)) second.result(frame.id, "ok");
    await expect(Promise.all([a, b, c])).resolves.toEqual(["ok", "ok", "ok"]);
    expect(mobile.hasInterruptedSend()).toBe(false);
  });

  it("sends held resends and queued prompts before telling listeners it is connected", async () => {
    const first = await connect();
    const a = invokeBackend("nexus.prompt", { clientMessageId: "input_a", message: "A" });
    first.close(1006);
    const b = invokeBackend("nexus.prompt", { clientMessageId: "input_b", message: "B" });
    const stop = mobile.subscribeMobileConnection(() => {
      if (mobile.getMobileConnectionStatus() === "connected") void invokeBackend("nexus.dm", { name: "triage" }).catch(() => {});
    });
    await vi.advanceTimersByTimeAsync(1000);
    const second = Socket.instances[1]!;
    second.open();
    await vi.advanceTimersByTimeAsync(0);
    stop();
    expect(second.sent.map(f => f.command === "nexus.prompt" ? (f.args as { clientMessageId: string }).clientMessageId : f.command))
      .toEqual(["input_a", "input_b", "nexus.dm"]);
    for (const frame of promptFrames(second)) second.result(frame.id, "ok");
    await expect(Promise.all([a, b])).resolves.toEqual(["ok", "ok"]);
  });

  it("flushes the outbox one at a time: one that cannot leave keeps everything behind it queued", async () => {
    const first = await connect();
    first.close(1006);
    const sends = ["input_b", "input_c", "input_d"].map(id => invokeBackend("nexus.prompt", { clientMessageId: id, message: id }));
    await vi.advanceTimersByTimeAsync(1000);
    const second = Socket.instances[1]!;
    let jammed = true;
    const deliver = second.send.bind(second);
    second.send = (data: string) => {
      if (jammed && (JSON.parse(data).args?.clientMessageId === "input_c")) throw new Error("socket backed up");
      deliver(data);
    };
    second.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(promptIds(second)).toEqual(["input_b"]);
    jammed = false;
    // The next reply resumes the flush, still in order.
    second.result(promptFrames(second)[0]!.id, "ok");
    await vi.advanceTimersByTimeAsync(0);
    expect(promptIds(second)).toEqual(["input_b", "input_c", "input_d"]);
    for (const frame of promptFrames(second).slice(1)) second.result(frame.id, "ok");
    await expect(Promise.all(sends)).resolves.toEqual(["ok", "ok", "ok"]);
  });

  it("fails a queued prompt as unsent on a refusal, never sending it", async () => {
    const first = await connect();
    first.close(1006);
    const b = invokeBackend("nexus.prompt", { clientMessageId: "input_refused_b", message: "B" });
    await vi.advanceTimersByTimeAsync(1000);
    Socket.instances[1]!.close(4403);
    await expect(b).rejects.toMatchObject({ code: "LENS_DISCONNECTED", sent: false });
    expect(Socket.instances.flatMap(promptIds)).toEqual([]);
  });

  it("never resends non-prompt sends, nor a prompt without a clientMessageId", async () => {
    const first = await connect();
    const sends = [
      invokeBackend("nexus.dm", { name: "triage", idempotencyKey: "k1" }),
      invokeBackend("nexus.post", { thread: "general", clientMessageId: "post_1" }),
      invokeBackend("nexus.steer", { clientMessageId: "redirect_1" }),
      invokeBackend("nexus.send_now", { clientMessageId: "now_1" }),
      invokeBackend("nexus.command", { clientMessageId: "cmd_1" }),
      invokeBackend("sessions.send_message", { clientMessageId: "native_1" }),
      invokeBackend("sessions.stop_send", {}),
      invokeBackend("nexus.prompt", { message: "no id" }),
    ];
    expect(first.sent).toHaveLength(sends.length);
    first.close(1006);
    const results = await Promise.allSettled(sends);
    expect(results.every(r => r.status === "rejected" && r.reason.sent === true)).toBe(true);
    expect(mobile.hasInterruptedSend()).toBe(true);
    await vi.advanceTimersByTimeAsync(1000);
    const second = Socket.instances[1]!;
    second.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(second.sent).toEqual([]);
  });

  it("reconnects immediately on foreground, focus, or visible network change and retires a stalled handshake on network change", async () => {
    const winEvents = new EventTarget();
    window.addEventListener = winEvents.addEventListener.bind(winEvents);
    const tab = Object.assign(new EventTarget(), { visibilityState: "visible" });
    const connection = Object.assign(new EventTarget(), {});
    vi.stubGlobal("document", tab);
    vi.stubGlobal("navigator", { connection });

    const first = await connect();

    // 1. Backoff pending -> visible network change triggers immediate reconnect without waiting out backoff.
    first.close(1006);
    const afterFirstClose = Socket.instances.length;
    connection.dispatchEvent(new Event("change"));
    expect(Socket.instances).toHaveLength(afterFirstClose + 1);
    expect(mobile.getMobileConnectionStatus()).toBe("reconnecting");

    // 2. Stalled mid-handshake socket -> network change retires it and opens a fresh socket immediately.
    const stalled = Socket.instances[Socket.instances.length - 1]!;
    expect(stalled.readyState).toBe(0);
    connection.dispatchEvent(new Event("change"));
    expect(stalled.readyState).toBe(3);
    expect(Socket.instances).toHaveLength(afterFirstClose + 2);
    const active = Socket.instances[Socket.instances.length - 1]!;
    active.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(mobile.getMobileConnectionStatus()).toBe("connected");

    // 3. Window focus while in backoff triggers immediate reconnect.
    active.close(1006);
    const afterSecondClose = Socket.instances.length;
    winEvents.dispatchEvent(new Event("focus"));
    expect(Socket.instances).toHaveLength(afterSecondClose + 1);
    Socket.instances[Socket.instances.length - 1]!.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(mobile.getMobileConnectionStatus()).toBe("connected");

    // 4. Visible network change on an already-open zombie socket probes and retires if unanswered.
    const zombie = Socket.instances[Socket.instances.length - 1]!;
    const beforeProbe = Socket.instances.length;
    connection.dispatchEvent(new Event("change"));
    expect(zombie.sent.some(f => f.type === "ping")).toBe(true);
    await vi.advanceTimersByTimeAsync(5600);
    expect(Socket.instances.length).toBeGreaterThan(beforeProbe);
  });
});

it("opens RPC after stalled cache startup and fences a late IndexedDB open", async () => {
  const close = vi.fn();
  const req = { result: { close }, onsuccess: () => {} };
  const open = vi.fn(() => req);
  vi.stubGlobal("indexedDB", { open });
  vi.stubGlobal("crypto", { subtle: {
    digest: async () => new Uint8Array(32).buffer,
    importKey: async () => ({}),
  } });
  const first = mobile.installMobileTransport();
  const socket = Socket.instances[0]!;
  socket.open(false);
  socket.frame({ type: "pong", cacheKey: "f".repeat(64) });
  await vi.advanceTimersByTimeAsync(1499);
  expect(open).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1);
  await first;
  const result = invokeBackend("nexus.status", {});
  await vi.advanceTimersByTimeAsync(0);
  const call = socket.sent.find(m => m.command === "nexus.status");
  expect(call).toBeDefined();
  socket.result(call!.id, "online");
  await expect(result).resolves.toBe("online");
  req.onsuccess();
  await vi.advanceTimersByTimeAsync(0);
  expect(close).toHaveBeenCalledOnce();
  expect((await import("@/lib/phoneCache")).phoneCacheActive()).toBe(false);
});

it("reports the computer Gateway outage on phone controls without replaying a command", async () => {
  const socket = await connect();
  const commands = ["nexus.interrupt", "nexus.configure_model", "nexus.prompt"];
  for (const command of commands) {
    const pending = window.lensElectron!.invoke(command, { clientMessageId: command });
    await vi.advanceTimersByTimeAsync(0);
    const id = socket.sent.at(-1)!.id;
    if (command === "nexus.prompt") {
      socket.result(id, { disposition: "rejected", error: "Nexus gateway is not configured for this session" });
      await expect(pending).resolves.toMatchObject({ disposition: "rejected", error: mobile.PHONE_GATEWAY_OFF });
    } else {
      socket.frame({ type: "result", id, envelope: { __lensInvokeResult: false, message: "no healthy nexus gateway" } });
      await expect(pending).rejects.toThrow(mobile.PHONE_GATEWAY_OFF);
    }
  }
  expect(socket.sent.map(frame => frame.command)).toEqual(commands);
});

it.each(["https://192.0.2.10:4443", "https://relay.example"])(
  "keeps the saved Nexus recipient when delivering a comment through %s", async origin => {
    Object.defineProperty(window, "location", { value: new URL("/lens/", origin), configurable: true });
    const ready = mobile.installMobileTransport({ discussions: true });
    const socket = Socket.instances[0]!;
    expect(socket.url).toBe(origin.replace("https:", "wss:") + "/lens/socket");
    socket.open();
    await vi.advanceTimersByTimeAsync(0);
    socket.result(socket.sent[0]!.id, { operations: ["deliver"], owner: "h_" + "a".repeat(32), localAgentRepliesOnly: false });
    await ready;
    const recipient = {
      project_id: "p", kind: "nexus-agent", source: "http://127.0.0.1:4100", target_id: "a_worker",
    };
    const args = ["entry", { recipients: [{ agent_id: "a_worker", label: "Worker", recipient }] }];
    const sending = window.lensElectron!.discussions!.call("deliver", structuredClone(args));
    await vi.advanceTimersByTimeAsync(0);
    const deliveries = socket.sent.filter(frame => frame.command === "comments.discussion");
    expect(deliveries.map(frame => frame.args)).toEqual([{ operation: "deliver", args }]);
    const receipt = { ok: true, value: { recipients: [{ recipient, state: "sent" }] } };
    socket.result(deliveries[0]!.id, receipt);
    await expect(sending).resolves.toEqual(receipt);
  },
);

it("binds the shared comments before main, pushes changes and resyncs without replaying writes", async () => {
  const ready = mobile.installMobileTransport({ discussions: true });
  const first = Socket.instances[0];
  first.open();
  await vi.advanceTimersByTimeAsync(0);
  expect(first.sent[0].command).toBe("comments.capabilities");
  const caps = { operations: ["append"], owner: "h_" + "a".repeat(32), localAgentRepliesOnly: false };
  first.result(first.sent[0].id, caps);
  await ready;
  const bridge = window.lensElectron!.discussions!;
  const changed = vi.fn();
  const stop = bridge.watch(null, changed);
  const event = "lens:phone-discussions";
  expect(first.sent.at(-1)).toMatchObject({ type: "subscribe", event });
  first.frame({ type: "event", event, payload: null });
  expect(changed).toHaveBeenCalledTimes(1);
  const sending = bridge.call("append", ["t", { body: "Once" }]).catch(error => error);
  await vi.advanceTimersByTimeAsync(0);
  expect(first.sent.at(-1)).toMatchObject({ command: "comments.discussion", args: { operation: "append" } });
  first.close();
  expect(await sending).toMatchObject({ code: "LENS_DISCONNECTED" });
  await vi.advanceTimersByTimeAsync(1000);
  const next = Socket.instances[1];
  next.open();
  await vi.advanceTimersByTimeAsync(0);
  next.result(next.sent[0].id, caps);
  await vi.advanceTimersByTimeAsync(0);
  expect(changed).toHaveBeenCalledTimes(2);
  expect(next.sent.map(m => m.command ?? m.type)).toEqual(["comments.capabilities", "subscribe"]);
  stop();
  expect(next.sent.at(-1)).toMatchObject({ type: "unsubscribe", event });
});

it("keeps the former runtime on a phone with the marker off", async () => {
  const ready = mobile.installMobileTransport({ discussions: true });
  const first = Socket.instances[0];
  first.open();
  await vi.advanceTimersByTimeAsync(0);
  first.result(first.sent[0].id, null);
  await ready;
  expect(window.lensElectron!.discussions).toBeUndefined();
});
