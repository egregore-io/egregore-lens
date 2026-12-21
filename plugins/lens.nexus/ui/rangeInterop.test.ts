import { expect, it, vi } from "vitest";
import { bindNexusChat } from "./interop";
import type { PluginContext } from "./plugin-api";

it("lists local editors, restricts dispatch to an unchanged session, reports live activity, and returns only matching proposals", async () => {
  const handlers = new Map<string, Parameters<PluginContext["plugins"]["bind"]>[3]>();
  const antigravityAgent = { agentId: "a_v", sessionId: "s_v", name: "prober", harness: "antigravity", state: "online" };
  const codexAgent = { agentId: "a_t", sessionId: "s_t", name: "Drafter", harness: "codex", state: "online" };
  let sent = 0;
  let reply = "";
  let sentId = "";
  let replyReady = false;
  const invoke = vi.fn(async (verb, args) => {
    if (verb === "status") return { connected: true, writeAuthenticated: true, gatewayUrl: "local" };
    if (verb === "members") return { members: [antigravityAgent, codexAgent, { ...antigravityAgent, remote: true }, { agentId: "h_1", sessionId: "s_h", name: "Supervisor", kind: "human" }] };
    if (verb === "prompt") {
      sent++;
      expect(args.expectedGatewayUrl).toBe("local");
      expect(args.agentId).toBe("a_v");
      expect(args.message).toContain("Active video skill: lens-video");
      sentId = args.message.split("Include returnId: ").pop() ?? "";
      reply = JSON.stringify({ returnId: sentId, cue: 4, summary: "Moved fork cue to frame 4" });
      return { ...args, disposition: "acknowledged", receipt: { ...args, commandId: "q", state: "queued" } };
    }
    const chunk = (kind: string, data: Record<string, unknown>) => ({
      role: "evidence",
      evidence: { entry: { record: { schema: "nexus.recording.hook.v1", payload: { event: { document: { kind, data } } } } } },
    });
    const baseEvents = [
      { role: "user", text: `Include returnId: ${sentId}` },
      chunk("tool_call", { title: "Inspect clip timing", status: "in_progress" }),
    ];
    if (!replyReady) return { events: baseEvents };
    return {
      events: [
        ...baseEvents,
        { role: "assistant", text: '{"other":true}' },
        chunk("text", { itemId: "r", text: reply.slice(0, 12) }),
        chunk("text", { itemId: "r", text: reply.slice(12) }),
      ],
    };
  });
  const saved = new Map();
  const restart = () => bindNexusChat({
    storage: saved,
    plugins: { bind: async (_: string, _v: number, id: string, h: never) => { handlers.set(id, h); } },
    backend: { invoke },
  } as unknown as PluginContext);
  await restart();
  const context = { signal: new AbortController().signal, callerPluginId: "lens.video", deadlineMs: Date.now() + 5000 };

  const listed = await handlers.get("editors")!({}, context) as { editors: Array<{ agentId: string; name: string }> };
  expect(listed.editors.map((e) => e.name)).toEqual(["prober", "Drafter"]);
  await expect(handlers.get("editors")!({}, { ...context, callerPluginId: "other" })).rejects.toThrow();

  const prepare = async (args: Record<string, string> = {}) =>
    await handlers.get("prepare")!(args, context) as { target: string; agentId: string; name: string; sessionId: string };
  const send = (target: string) =>
    handlers.get("dispatch")!({ target, requestId: "one", brief: "Title", skill: "lens-video" }, context);

  const old = await prepare({ agentId: "a_v" });
  expect(old.name).toBe("prober");
  antigravityAgent.sessionId = "s_new";
  await expect(send(old.target)).rejects.toThrow();
  expect(sent).toBe(0);

  const fresh = await prepare({ preferredName: "prober" });
  expect(fresh.sessionId).toBe("s_new");
  const receipt = await send(fresh.target);
  await expect(send(fresh.target)).rejects.toThrow();
  expect(sent).toBe(1);

  // While working (no reply yet), returns bounded live activity from hook events.
  await expect(handlers.get("proposal")!(receipt, context)).resolves.toEqual({
    proposal: "",
    state: "working",
    activity: "Running Inspect clip timing",
  });

  // Survives restart and returns correlated reply once assistant writes it.
  replyReady = true;
  handlers.clear();
  await restart();
  await expect(handlers.get("proposal")!(receipt, context)).resolves.toEqual({
    proposal: '{"cue":4,"summary":"Moved fork cue to frame 4"}',
    state: "ready",
  });
  await expect(handlers.get("proposal")!(receipt, { ...context, callerPluginId: "other" })).rejects.toThrow();
});
