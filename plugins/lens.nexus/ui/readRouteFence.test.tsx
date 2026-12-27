// @vitest-environment jsdom
// C35 read routes, frontend half: `models`, `observe_tail` and the `commands`
// catalog carry a lane's captured Gateway as `expectedGatewayUrl` (the alias
// on the backend's NexusSessionModelsArgs / NexusObserveArgs selector) beside
// the args they already send; unbound lanes send exactly what they did; and
// the command catalog belongs to one exact {gateway, agentId, sessionId}.
// Harness shape as in conversationSource.test.tsx: fake backend invoke, real
// NexusUi, real makeConversation.
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { registerChatRowRenderer } from "@/ui/features/chat/rendering/chatRenderRegistry";
import { makeConversation } from "./components/Conversation";
import { NexusUi } from "./runtime";
import type { PluginContext } from "./plugin-api";
import { NEXUS_RECORDING_EVIDENCE_KIND, RecordingEvidenceTurn } from "./recordingEvidence";

vi.mock("@/stores/ai/providers", () => ({
  useProviderPort: () => ({ listProviders: async () => ({ groups: [] }) }),
}));

const A = "http://127.0.0.1:7777";
const B = "http://127.0.0.1:8888";
type Ids = { agentId: string; sessionId: string };
const S1: Ids = { agentId: "a_one", sessionId: "s_one" };
// The successor runtime session of the same agent, same display name.
const S2: Ids = { agentId: "a_one", sessionId: "s_two" };
// A different agent that shares the display name "one".
const OTHER: Ids = { agentId: "a_two", sessionId: "s_other" };
const disposers: Array<() => void> = [];

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  disposers.push(registerChatRowRenderer(NEXUS_RECORDING_EVIDENCE_KIND, RecordingEvidenceTurn));
});
afterEach(() => {
  cleanup();
  for (const dispose of disposers.splice(0)) dispose();
  vi.unstubAllGlobals();
});

type Args = Record<string, unknown>;
type HeldCatalog = {
  args: Args;
  resolve(): void;
  resolveWith(value: unknown): void;
  reject(error: Error): void;
};

/** The catalog a Gateway answers for the identity it was asked about. */
function catalogOf(gateway: string, args: Args) {
  return {
    harness: "claude",
    catalogVersion: `${gateway}|${String(args.agentId)}|${String(args.sessionId)}`,
    commands: ["compact", "clear"].map((name) => ({
      name, class: "harness", invocation: "structured", args: [],
    })),
  };
}

async function harness(initial: { gateway?: string; members?: Ids[] } = {}) {
  const member = (ids: Ids) => ({ name: "one", ...ids, agent: "claude", presence: "online" });
  const backend = {
    gateway: initial.gateway ?? A,
    members: (initial.members ?? [S1]).map(member),
    holdCommands: false,
  };
  const heldCatalogs: HeldCatalog[] = [];
  const lanesAtCatalogRequest: unknown[] = [];
  let ui: NexusUi | null = null;
  const invoke = vi.fn(async (verb: string, args: Args = {}) => {
    switch (verb) {
      case "status":
        return { configured: true, connected: true, writeAuthenticated: true, gatewayUrl: backend.gateway, recordingMode: "gateway" };
      case "members":
        return { members: backend.members };
      case "threads":
        return { threads: [] };
      case "observe_tail":
        return { events: [], turnActive: false };
      case "queue_snapshot":
        return { target: args.name, sessionId: args.sessionId, commands: [], seq: 0, revision: 0 };
      case "session_transcript":
        return { events: [] };
      case "models":
        return {
          agentId: args.agentId,
          sessionId: args.sessionId,
          runtimeId: `rt:${String(args.sessionId)}`,
          adapterGeneration: "gen-1",
          catalogRevision: "rev-1",
          availability: "selectable",
          models: [{ id: "m1", displayName: "Model 1" }],
        };
      case "commands": {
        lanesAtCatalogRequest.push(ui?.activeLane() ?? null);
        const catalog = catalogOf(backend.gateway, args);
        if (!backend.holdCommands) return catalog;
        return new Promise((resolve, reject) =>
          heldCatalogs.push({ args, resolve: () => resolve(catalog), resolveWith: resolve, reject }),
        );
      }
      case "command":
        return { ok: true };
      case "prompt":
        return { ok: true, status: "accepted", sessionId: args.sessionId, commandId: "c1", clientMessageId: args.clientMessageId };
      default:
        return {};
    }
  });
  const ctx = {
    backend: { invoke },
    nav: { openSurface: vi.fn() },
    events: { on: () => () => {} },
    storage: { get: (_key: string, fallback: unknown) => fallback, set: async () => {} },
    fail: vi.fn(),
    chatPlane: createChatPlaneContract(),
  } as unknown as PluginContext;
  const runtime = new NexusUi(ctx);
  ui = runtime;
  disposers.push(() => runtime.dispose());
  await runtime.store.refresh();
  const switchTo = async (gateway: string) => {
    backend.gateway = gateway;
    await act(async () => {
      await runtime.store.refresh();
    });
  };
  const setRoster = async (members: Ids[]) => {
    backend.members = members.map(member);
    await act(async () => {
      await runtime.store.refresh();
    });
  };
  return { ui: runtime, invoke, backend, heldCatalogs, lanesAtCatalogRequest, switchTo, setRoster };
}

function calls(invoke: ReturnType<typeof vi.fn>, verb: string) {
  return invoke.mock.calls
    .filter(([name]) => name === verb)
    .map(([, args]) => (args ?? {}) as Args);
}

async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function mount(ui: NexusUi, params: Record<string, unknown>) {
  const Conversation = makeConversation(ui);
  const view = render(<Conversation params={params} active updateParams={() => {}} />);
  await act(async () => {});
  return view;
}

describe("read routes send the captured Gateway", () => {
  it("a linked lane adds expectedGatewayUrl beside the existing args on models, observe_tail and commands", async () => {
    const { ui, invoke } = await harness();
    const linked = { ...S1, gatewayUrl: A };
    await ui.refreshSessionModelCatalog("one", linked);
    await ui.refreshSessionDelta("one", linked).catch(() => undefined);
    ui.ensureCommandCatalog("one", linked);
    await waitFor(() => expect(calls(invoke, "commands")).toHaveLength(1));

    const expected = { name: "one", ...S1, gateway: A, expectedGatewayUrl: A };
    expect(calls(invoke, "models")).toEqual([expected]);
    expect(calls(invoke, "observe_tail")).toEqual([expected]);
    expect(calls(invoke, "commands")).toEqual([expected]);
  });

  it("an unbound lane with exact ids but no captured Gateway sends exactly today's args", async () => {
    const { ui, invoke } = await harness();
    const exact = { ...S1 };
    await ui.refreshSessionModelCatalog("one", exact);
    await ui.refreshSessionDelta("one", exact).catch(() => undefined);
    ui.ensureCommandCatalog("one", exact);
    await waitFor(() => expect(calls(invoke, "commands")).toHaveLength(1));

    const legacy = { name: "one", ...S1 };
    expect(calls(invoke, "models")).toEqual([legacy]);
    expect(calls(invoke, "observe_tail")).toEqual([legacy]);
    expect(calls(invoke, "commands")).toEqual([legacy]);
  });

  it("a name-only legacy caller sends exactly today's args", async () => {
    const { ui, invoke } = await harness();
    await ui.refreshSessionModelCatalog("one");
    await ui.refreshSessionDelta("one").catch(() => undefined);
    ui.ensureCommandCatalog("one");
    await waitFor(() => expect(calls(invoke, "commands")).toHaveLength(1));

    const legacy = { name: "one", ...S1 };
    expect(calls(invoke, "models")).toEqual([legacy]);
    expect(calls(invoke, "observe_tail")).toEqual([legacy]);
    expect(calls(invoke, "commands")).toEqual([legacy]);
  });

  it("a mounted linked pane sends it on every catalog and live read", async () => {
    const { ui, invoke } = await harness();
    await mount(ui, { mode: "session", target: "one", ...S1, gatewayUrl: A });
    await waitFor(() => {
      expect(calls(invoke, "commands").length).toBeGreaterThan(0);
      expect(calls(invoke, "observe_tail").length).toBeGreaterThan(0);
    });
    const linked = { name: "one", ...S1, gateway: A, expectedGatewayUrl: A };
    for (const args of calls(invoke, "commands")) expect(args).toEqual(linked);
    for (const args of calls(invoke, "observe_tail")) {
      expect(args).toEqual({ ...linked, observerEpoch: expect.any(Number), withSubmissions: true });
    }
  });

  it("a mounted unbound pane sends neither gateway nor expectedGatewayUrl on these reads", async () => {
    const { ui, invoke } = await harness();
    await mount(ui, { mode: "session", target: "one", ...S1 });
    await waitFor(() => {
      expect(calls(invoke, "commands").length).toBeGreaterThan(0);
      expect(calls(invoke, "observe_tail").length).toBeGreaterThan(0);
    });
    const unbound = { name: "one", ...S1 };
    for (const args of calls(invoke, "commands")) expect(args).toEqual(unbound);
    for (const args of calls(invoke, "observe_tail")) {
      expect(args).toEqual({ ...unbound, observerEpoch: expect.any(Number), withSubmissions: true });
    }
  });
});

describe("command catalog is owned by the exact gateway + agent + session", () => {
  it("drops a linked catalog that returns after the Gateway moved A to B; B fetches its own", async () => {
    const { ui, invoke, backend, heldCatalogs, switchTo } = await harness();
    const onA = { ...S1, gatewayUrl: A };
    const onB = { ...S1, gatewayUrl: B };
    backend.holdCommands = true;
    ui.ensureCommandCatalog("one", onA);
    expect(heldCatalogs).toHaveLength(1);

    await switchTo(B);
    heldCatalogs[0]!.resolve();
    await settle();

    expect(ui.commandCatalogFor("one", onB)).toBeNull();
    expect(ui.sessionTextUsesPrompt("one", "/compact", onB)).toBe(true);

    backend.holdCommands = false;
    ui.ensureCommandCatalog("one", onB);
    await waitFor(() =>
      expect(ui.commandCatalogFor("one", onB)?.catalogVersion).toBe(`${B}|a_one|s_one`),
    );
    expect(ui.sessionTextUsesPrompt("one", "/compact", onB)).toBe(false);
    expect(calls(invoke, "commands").map((args) => args.expectedGatewayUrl)).toEqual([A, B]);

    // The late A result was discarded, not parked: back on A it is fetched again.
    await switchTo(A);
    expect(ui.commandCatalogFor("one", onA)).toBeNull();
    ui.ensureCommandCatalog("one", onA);
    await waitFor(() =>
      expect(ui.commandCatalogFor("one", onA)?.catalogVersion).toBe(`${A}|a_one|s_one`),
    );
    expect(calls(invoke, "commands")).toHaveLength(3);
  });

  it("never shows an unbound lane's late A catalog after the connection moved to B", async () => {
    const { ui, invoke, backend, heldCatalogs, switchTo } = await harness();
    backend.holdCommands = true;
    ui.ensureCommandCatalog("one");
    expect(heldCatalogs).toHaveLength(1);

    await switchTo(B);
    heldCatalogs[0]!.resolve();
    await settle();
    expect(ui.commandCatalogFor("one")).toBeNull();

    backend.holdCommands = false;
    ui.ensureCommandCatalog("one");
    await waitFor(() =>
      expect(ui.commandCatalogFor("one")?.catalogVersion).toBe(`${B}|a_one|s_one`),
    );
    expect(calls(invoke, "commands")).toEqual([
      { name: "one", ...S1 },
      { name: "one", ...S1 },
    ]);
  });

  it("never gives a successor session S1 to S2 of the same name the S1 catalog", async () => {
    const { ui, invoke, backend, heldCatalogs, setRoster } = await harness();
    const first = { ...S1, gatewayUrl: A };
    const successor = { ...S2, gatewayUrl: A };
    backend.holdCommands = true;
    ui.ensureCommandCatalog("one", first);
    expect(heldCatalogs).toHaveLength(1);

    await setRoster([S2]);
    heldCatalogs[0]!.resolve();
    await settle();
    expect(ui.commandCatalogFor("one", successor)).toBeNull();

    backend.holdCommands = false;
    ui.ensureCommandCatalog("one", successor);
    await waitFor(() =>
      expect(ui.commandCatalogFor("one", successor)?.catalogVersion).toBe(`${A}|a_one|s_two`),
    );
    expect(calls(invoke, "commands").map((args) => args.sessionId)).toEqual(["s_one", "s_two"]);
  });

  it("drops a name-only catalog that returns after the name moved to a successor session", async () => {
    const { ui, invoke, backend, heldCatalogs, setRoster } = await harness();
    backend.holdCommands = true;
    ui.ensureCommandCatalog("one");
    expect(heldCatalogs).toHaveLength(1);

    await setRoster([S2]);
    heldCatalogs[0]!.resolve();
    await settle();
    expect(ui.commandCatalogFor("one")).toBeNull();

    backend.holdCommands = false;
    ui.ensureCommandCatalog("one");
    await waitFor(() =>
      expect(ui.commandCatalogFor("one")?.catalogVersion).toBe(`${A}|a_one|s_two`),
    );
    expect(calls(invoke, "commands")).toEqual([
      { name: "one", ...S1 },
      { name: "one", ...S2 },
    ]);
  });

  it("dedupes in-flight requests only within one identical identity", async () => {
    const { ui, invoke, backend, heldCatalogs } = await harness({ members: [S1, OTHER] });
    const mine = { ...S1, gatewayUrl: A };
    const sameName = { ...OTHER, gatewayUrl: A };
    backend.holdCommands = true;
    ui.ensureCommandCatalog("one", mine);
    ui.ensureCommandCatalog("one", mine);
    ui.ensureCommandCatalog("one", sameName);
    expect(calls(invoke, "commands")).toEqual([
      { name: "one", ...S1, gateway: A, expectedGatewayUrl: A },
      { name: "one", ...OTHER, gateway: A, expectedGatewayUrl: A },
    ]);

    heldCatalogs.forEach((held) => held.resolve());
    await settle();
    expect(ui.commandCatalogFor("one", mine)?.catalogVersion).toBe(`${A}|a_one|s_one`);
    expect(ui.commandCatalogFor("one", sameName)?.catalogVersion).toBe(`${A}|a_two|s_other`);
    ui.ensureCommandCatalog("one", mine);
    ui.ensureCommandCatalog("one", sameName);
    expect(calls(invoke, "commands")).toHaveLength(2);
  });
});

describe("a lane captured on another Gateway", () => {
  it("dispatches no models, observe_tail or commands read", async () => {
    const { ui, invoke } = await harness({ gateway: B });
    const onA = { ...S1, gatewayUrl: A };

    ui.claimLane("session", "one", onA);
    ui.ensureCommandCatalog("one", onA);
    await expect(ui.refreshSessionModelCatalog("one", onA)).rejects.toThrow(/another Gateway/);
    // The live read is refused before dispatch and its outcome dropped.
    await ui.refreshSessionDelta("one", onA).catch(() => undefined);
    await expect(
      ui.send("session", "one", "/compact", { sessionAuthority: onA }),
    ).rejects.toThrow(/another Gateway/);
    await settle();

    expect(ui.commandCatalogFor("one", onA)).toBeNull();
    expect(ui.sessionTextUsesPrompt("one", "/compact", onA)).toBe(true);
    for (const verb of ["models", "observe_tail", "commands", "session_transcript", "command", "prompt"]) {
      expect(calls(invoke, verb)).toEqual([]);
    }
  });
});

describe("claimLane", () => {
  it("warms the catalog with the exact lane authority, after that lane is set", async () => {
    const { ui, invoke, lanesAtCatalogRequest } = await harness({ members: [S1, OTHER] });
    const lane = { ...OTHER, gatewayUrl: A };
    ui.claimLane("session", "one", lane);
    await waitFor(() => expect(calls(invoke, "commands")).toHaveLength(1));

    expect(calls(invoke, "commands")[0]).toEqual({ name: "one", ...OTHER, gateway: A, expectedGatewayUrl: A });
    expect(lanesAtCatalogRequest).toEqual([{ mode: "session", target: "one", ...OTHER, gatewayUrl: A }]);
    await waitFor(() =>
      expect(ui.commandCatalogFor("one", lane)?.catalogVersion).toBe(`${A}|a_two|s_other`),
    );
    expect(ui.commandCatalogFor("one", { ...S1, gatewayUrl: A })).toBeNull();
  });

  it("routes /clear from a linked pane through its own catalog with its own authority", async () => {
    const { ui, invoke } = await harness({ members: [S1, OTHER] });
    const lane = { ...OTHER, gatewayUrl: A };
    await mount(ui, { mode: "session", target: "one", ...lane });
    await waitFor(() => expect(ui.commandCatalogFor("one", lane)).not.toBeNull());

    const input = await screen.findByRole("textbox");
    fireEvent.change(input, { target: { value: "/clear" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(calls(invoke, "command")).toHaveLength(1));

    expect(calls(invoke, "command")[0]).toMatchObject({
      name: "one",
      ...OTHER,
      expectedGatewayUrl: A,
      command: "clear",
    });
    expect(calls(invoke, "prompt")).toEqual([]);
    // Routed as a command up front: no prompt-queue placeholder was made.
    expect(ui.queueProjection("one", lane).messages).toEqual([]);
  });
});

type Harness = Awaited<ReturnType<typeof harness>>;
type Replacement = "gateway" | "session" | "auth";

/** Replace the lane's source, session or authority and come back (ABA). */
async function replaceAndReturn(h: Harness, change: Replacement) {
  if (change === "gateway") {
    await h.switchTo(B);
    await h.switchTo(A);
  }
  if (change === "session") {
    await h.setRoster([S2]);
    await h.setRoster([S1]);
  }
  if (change === "auth") await h.ui.completeFirstBoot("operator", "test-only");
}

// Ported unchanged in substance from the owner's review witness
// (catalog.test.tsx, "independent catalog lifetime regressions").
describe("independent catalog lifetime regressions", () => {
  it.each(["gateway", "session", "auth"] as const)("drops late successful catalog across %s ABA/epoch", async (change) => {
    const h = await harness();
    const lane = { ...S1, gatewayUrl: A };
    h.backend.holdCommands = true;
    h.ui.ensureCommandCatalog("one", lane);
    await replaceAndReturn(h, change);
    h.heldCatalogs[0]!.resolve();
    await settle();
    expect({
      catalog: h.ui.commandCatalogFor("one", lane),
      passthrough: h.ui.sessionTextUsesPrompt("one", "/compact", lane),
    }).toEqual({ catalog: null, passthrough: true });
  });

  it.each(["gateway", "session", "auth"] as const)("late failure cannot poison retry after %s ABA/epoch", async (change) => {
    const h = await harness();
    const lane = { ...S1, gatewayUrl: A };
    h.backend.holdCommands = true;
    h.ui.ensureCommandCatalog("one", lane);
    await replaceAndReturn(h, change);
    h.heldCatalogs[0]!.reject(new Error("old source failed"));
    await settle();
    h.backend.holdCommands = false;
    h.ui.ensureCommandCatalog("one", lane);
    await settle();
    expect(calls(h.invoke, "commands")).toHaveLength(2);
    expect(h.ui.commandCatalogFor("one", lane)).not.toBeNull();
  });

  it("does not reuse cached catalog after authentication epoch changes", async () => {
    const { ui, invoke } = await harness();
    const lane = { ...S1, gatewayUrl: A };
    ui.ensureCommandCatalog("one", lane);
    await settle();
    expect(ui.commandCatalogFor("one", lane)).not.toBeNull();
    await ui.completeFirstBoot("operator", "test-only");
    expect(ui.commandCatalogFor("one", lane)).toBeNull();
    ui.ensureCommandCatalog("one", lane);
    await settle();
    expect(calls(invoke, "commands")).toHaveLength(2);
  });

  it("retired in-flight discovery does not suppress a new visit's discovery", async () => {
    const { ui, invoke, backend, switchTo } = await harness();
    const lane = { ...S1, gatewayUrl: A };
    backend.holdCommands = true;
    ui.ensureCommandCatalog("one", lane);
    await switchTo(B);
    await switchTo(A);
    ui.ensureCommandCatalog("one", lane);
    expect(calls(invoke, "commands")).toHaveLength(2);
  });
});

describe("a retired request's settlement leaves its replacement alone", () => {
  it.each([
    ["gateway", "success"],
    ["gateway", "failure"],
    ["session", "success"],
    ["session", "failure"],
    ["auth", "success"],
    ["auth", "failure"],
  ] as const)("old request settles after its replacement started (%s, %s): replacement stays pending, deduped and kept", async (change, outcome) => {
    const h = await harness();
    const lane = { ...S1, gatewayUrl: A };
    h.backend.holdCommands = true;
    h.ui.ensureCommandCatalog("one", lane);
    await replaceAndReturn(h, change);
    h.ui.ensureCommandCatalog("one", lane);
    expect(h.heldCatalogs).toHaveLength(2);

    if (outcome === "success") {
      h.heldCatalogs[0]!.resolveWith({ ...catalogOf(A, S1), catalogVersion: "old" });
    } else {
      h.heldCatalogs[0]!.reject(new Error("old source failed"));
    }
    await settle();
    // The old completion cached nothing and its cleanup did not clear the
    // replacement's in-flight entry: a further visit is still deduped.
    expect(h.ui.commandCatalogFor("one", lane)).toBeNull();
    h.ui.ensureCommandCatalog("one", lane);
    expect(calls(h.invoke, "commands")).toHaveLength(2);

    h.heldCatalogs[1]!.resolveWith({ ...catalogOf(A, S1), catalogVersion: "new" });
    await settle();
    expect(h.ui.commandCatalogFor("one", lane)?.catalogVersion).toBe("new");
    h.ui.ensureCommandCatalog("one", lane);
    expect(calls(h.invoke, "commands")).toHaveLength(2);
  });
});

// Ported from the owner's probe (probe.test.ts): an explicit authority never
// degrades to a name read, even when the roster removes or replaces it.
describe("explicit authority never degrades to name reads", () => {
  const MALFORMED = [
    { agentId: "a_one", sessionId: "", gatewayUrl: A },
    { agentId: "", sessionId: "s_one", gatewayUrl: A },
  ];

  it("a retained captured observer after roster removal sends no name read and keeps exact history", async () => {
    vi.useFakeTimers();
    try {
      const { ui, invoke, setRoster } = await harness();
      const release = ui.retainSessionObserver("one", S1.sessionId, { ...S1, gatewayUrl: A });
      try {
        await setRoster([]);
        invoke.mockClear();
        await vi.advanceTimersByTimeAsync(2000);
        await ui.refreshSessionDelta("one", { ...S1, gatewayUrl: A });
        // Live read: exact selectors or nothing, never the name.
        expect(calls(invoke, "observe_tail")).toEqual([]);
        // Recorded history for the exact session stays readable.
        expect(calls(invoke, "session_transcript").length).toBeGreaterThan(0);
        for (const args of calls(invoke, "session_transcript")) {
          expect(args).toMatchObject({ name: "one", ...S1, expectedGatewayUrl: A });
        }
      } finally {
        release();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(MALFORMED)("malformed explicit authority %j reads nothing on any read route", async (authority) => {
    const { ui, invoke } = await harness();
    await ui.refreshSessionDelta("one", authority).catch(() => undefined);
    await ui.refreshSessionModelCatalog("one", authority).catch(() => undefined);
    ui.ensureCommandCatalog("one", authority);
    await settle();
    for (const verb of ["observe_tail", "models", "commands", "session_transcript"]) {
      expect(calls(invoke, verb)).toEqual([]);
    }
  });

  it.each(MALFORMED)("a retained observer with malformed authority %j polls nothing by name", async (authority) => {
    vi.useFakeTimers();
    try {
      const { ui, invoke } = await harness();
      const release = ui.retainSessionObserver("one", null, authority);
      try {
        invoke.mockClear();
        await vi.advanceTimersByTimeAsync(2000);
        expect(calls(invoke, "observe_tail")).toEqual([]);
        expect(calls(invoke, "session_transcript")).toEqual([]);
      } finally {
        release();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("a valid captured selection absent from the roster sends no name read; its exact history stays readable", async () => {
    const { ui, invoke } = await harness();
    const gone = { agentId: "a_gone", sessionId: "s_gone", gatewayUrl: A };
    await ui.refreshSessionDelta("one", gone).catch(() => undefined);
    await ui.refreshSessionModelCatalog("one", gone).catch(() => undefined);
    ui.ensureCommandCatalog("one", gone);
    await settle();
    for (const verb of ["observe_tail", "models", "commands"]) {
      // Zero reads, and in particular never a name-only selector.
      expect(calls(invoke, verb)).toEqual([]);
    }
    expect(calls(invoke, "session_transcript")).toEqual([
      expect.objectContaining({ name: "one", agentId: "a_gone", sessionId: "s_gone", expectedGatewayUrl: A }),
    ]);
  });

  it("a malformed explicit command authority does not dispatch", async () => {
    const { ui, invoke } = await harness();
    invoke.mockClear();
    await expect(
      ui.send("session", "one", "/compact", { sessionAuthority: MALFORMED[0]! }),
    ).rejects.toThrow();
    expect(invoke.mock.calls).toEqual([]);
  });
});
