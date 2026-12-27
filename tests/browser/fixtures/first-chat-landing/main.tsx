// The Nexus plugin from its first page to the live chat, against a stand-in for its backend.
// Like today's Nexus, the start is answered only once the whole first answer is there.
import "@/app/layer-order.css";
import "@/app/styles.css";
import "../../../../plugins/lens.nexus/ui/nexus.css";
import { useState } from "react";
import { createRoot } from "react-dom/client";
import plugin from "../../../../plugins/lens.nexus/ui/index";
import type { PluginContext, SurfaceRender } from "../../../../plugins/lens.nexus/ui/plugin-api";
import { fleetLanesFrom } from "../../../../plugins/lens.nexus/ui/nexusLanes.testShim";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { createTestRuntime, LensRuntimeProvider } from "@/runtime";
import { WorkbenchEngineProvider } from "@/stores/workbench/engine";

const query = new URLSearchParams(location.search);
const kind = query.get("kind") ?? "opencode";
const gatewayUrl = "http://localhost:19999";
const models = ["First", "Second"].map(name => ({ id: `made-up/${name}`, name, provider: "made-up", free: true, requiresSignIn: false, efforts: [] }));
const answer = "Hello! What would you like to do first?" + "\n\nOne of many paragraphs.".repeat(query.has("long") ? 60 : 0);
let agent: { agentId: string; name: string; sessionId: string; agent: string; presence: string } | null = null;
let events: unknown[] = [];
let model = models[0]!.id;
let revision = 1;
const sent: unknown[] = [];
Object.assign(window, { sent });

function catalog() {
  const option = { id: "model", name: "Model", category: "model", type: "select", currentValue: model, options: models.map(row => ({ value: row.id, name: row.name })) };
  return {
    version: 1, binding: { agentId: agent!.agentId, runtimeId: agent!.sessionId, sessionId: agent!.sessionId }, backend: "acp", revision,
    availability: "available", reason: null, configOptions: [option], selectors: [option], configured: [{ configId: "model", value: model }],
    reportedActive: null, methods: ["session/set_config_option"],
  };
}
const replies: Record<string, (args: Record<string, string>) => unknown> = {
  status: () => ({ configured: true, connected: true, gatewayUrl, sourceGeneration: "one", writeAuthenticated: true, recordingMode: "gateway", launchModelAvailable: true }),
  threads: () => ({ threads: [] }),
  members: () => ({ members: agent ? [agent] : [] }),
  runtimes: () => ({ runtimes: agent ? [{ name: agent.name, runtimeId: agent.sessionId, agentId: agent.agentId, transport: "acp", presence: "online", active: true, harness: kind }] : [] }),
  harness_availability: () => ({ checkedAtMs: Date.now(), harnesses: [{ kind, installed: true, launchable: { headed: true, headless: true }, signedInState: "signed_in" }] }),
  harness_models: () => ({ kind, status: "ok", refreshing: false, suggestedModel: models[0]!.id, models }),
  async agent_launch(args) {
    const when = Date.now();
    await new Promise(done => setTimeout(done, 2000));
    agent = { agentId: "a_new", name: args.name!, sessionId: "s_new", agent: kind, presence: "online" };
    events = [
      { id: "1", role: "operator", text: args.initialPrompt, when },
      { id: "2", role: "agent", channel: "reasoning", text: "A greeting.", when: when + 1 },
      { id: "3", role: "tool", text: "", tool: { name: "Bash", args: '{"command":"ls"}', result: "a.txt", status: "done" }, when: when + 2 },
      { id: "4", role: "agent", text: answer, when: when + 3 },
    ];
    return { name: agent.name, sessionId: agent.sessionId };
  },
  observe_tail: () => ({ events, live: true }),
  session_transcript: () => ({ events, hasMore: false }),
  models: catalog,
  configure_model(args) {
    sent.push(["model", args.modelId]);
    model = args.modelId!;
    revision++;
    return { method: "session/set_config_option", status: "acknowledged", catalog: catalog(), configured: { configId: "model", value: model } };
  },
  prompt(args) {
    sent.push(["message", args.message]);
    return { ok: true };
  },
};

const surfaces = new Map<string, SurfaceRender>();
let show: (at: { id: string; params: Record<string, unknown> }) => void = () => {};
const kept = new Map<string, unknown>([["identity", { name: "Sam" }]]);
const on = () => Object.assign(() => {}, { ready: Promise.resolve() });
const nothing = { bind() {} };
const ctx = {
  manifest: { id: "lens.nexus", name: "Nexus", version: "0.0.1" },
  surfaces: { bind: (id: string, render: SurfaceRender) => surfaces.set(id, render) },
  rail: nothing, commands: nothing, projectIntegrations: nothing, plugins: { bind: async () => {} },
  nav: { openSurface: (id: string, params: Record<string, unknown>) => show({ id, params }) },
  backend: { invoke: async (verb: string, args?: Record<string, string>) => replies[verb]?.(args ?? {}) ?? { ok: true } },
  storage: {
    has: (key: string) => kept.has(key), get: (key: string, other: unknown) => kept.has(key) ? kept.get(key) : other,
    set: async (key: string, value: unknown) => void kept.set(key, value), delete: async (key: string) => void kept.delete(key),
    keys: () => [...kept.keys()], clear: async () => kept.clear(),
  },
  events: { on }, lanes: fleetLanesFrom({ on }),
  terminal: { open() {}, registerProvider: () => () => {} }, fail() {}, chatPlane: createChatPlaneContract(),
} as unknown as PluginContext;

function Stage() {
  const [at, set] = useState<Parameters<typeof show>[0]>({ id: "nexus", params: { view: "new-agent" } });
  show = set;
  const Surface = surfaces.get(at.id)!;
  return <Surface key={at.id} params={at.params} updateParams={() => {}} active />;
}
await plugin.activate(ctx);
createRoot(document.getElementById("root")!).render(<LensRuntimeProvider runtime={createTestRuntime()}>
  <WorkbenchEngineProvider>
    <div className="nx-main" style={{ flex: 1, minWidth: 0, position: "relative", display: "flex", flexDirection: "column" }}><Stage /></div>
  </WorkbenchEngineProvider>
</LensRuntimeProvider>);
