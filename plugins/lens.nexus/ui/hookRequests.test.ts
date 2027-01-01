// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { HookRequestStore } from "./hookRequests";
import type { PluginContext } from "./plugin-api";
import { useLaneAttention } from "./laneAttention";
import { agentTerminalEndpoint } from "./terminalEndpoint";
import type { NexusSnapshot } from "./store";
import * as mobile from "@/runtime/mobile";
import { NexusUi } from "./runtime";
import { createWaitingRequestSource } from "./waitingRequests";
import type { ProjectRuntimeLink } from "@/runtime/types/projects";
import { presentWaitingRequests, requestWaitsInProject } from "@/ui/extensions/projects-dashboard/projectWaitingRequests";

const lane = { gatewayUrl: "http://test", agentId: "a_one", sessionId: "s_one" };
const other = { ...lane, agentId: "a_two", sessionId: "s_two" };
const binding = { agentId: lane.agentId, sessionId: lane.sessionId, runtimeId: "rt_one" };
const projectLink: ProjectRuntimeLink = {
  id: "rt_linked",
  project_id: "pj_linked",
  kind: "nexus-agent",
  source: lane.gatewayUrl,
  target_id: lane.agentId,
  role: "member",
  created_at: 1,
  updated_at: 1,
  metadata: {},
  provider_id: "lens.nexus",
  integration_id: "nexus",
};
const option = { optionId: "once", name: "Allow once", kind: "allow_once" };
const item = (requestId: string) => ({
  ...binding,
  requestId,
  harness: "agy",
  method: "session/request_permission",
  createdAtMs: Date.now(),
  deadlineAtMs: Date.now() + 25_000,
  deadlineMs: 25_000,
  params: {
    sessionId: lane.sessionId,
    toolCall: { toolCallId: "tool", title: "Run Bash", rawInput: { command: "echo private" } },
    options: [option],
  },
});
const snap = (items: unknown[], inc = "inc") => ({
  t: "acp.requests.snapshot",
  ...binding,
  streamIncarnation: inc,
  seq: 0,
  items,
});
const opening = (id: string, seq: number) => ({
  t: "acp.request",
  ...item(id),
  streamIncarnation: "inc",
  seq,
});
const settlement = (id: string, seq: number) => ({
  t: "acp.request.settled",
  ...binding,
  streamIncarnation: "inc",
  seq,
  requestId: id,
  state: "settled",
  resolvedBy: "tui",
  settledAtMs: Date.now(),
});
const selected = { outcome: { outcome: "selected", optionId: "once" } } as const;
function source(epoch = 1, gatewayUrl = lane.gatewayUrl): NexusSnapshot {
  return {
    sourceEpoch: epoch,
    rosterEpoch: epoch,
    status: { configured: true, connected: true, gatewayUrl, writeAuthenticated: true },
    members: [
      {
        agentId: lane.agentId,
        sessionId: lane.sessionId,
        agent: "agy",
        name: "one",
        role: null,
        currentWork: null,
        presence: "busy",
      },
    ],
    threads: [],
    runtimes: [],
    avatars: new Map(),
    conversationRevisions: {},
    errors: {},
    loading: false,
  };
}
it("reports permission denial once without opening legacy watches, then recovers", async () => {
  const f = fixture();
  f.invoke.mockRejectedValue(new Error("permissions_forbidden: Gateway denied permissions (403)"));
  f.store.reconcile(source());
  await f.store.refreshPermissions();
  expect(f.ctx.fail).toHaveBeenCalledTimes(1);
  expect(f.watches()).toHaveLength(0);
  f.invoke.mockResolvedValue({ items: [] });
  await f.store.refreshPermissions();
  f.invoke.mockRejectedValue(new Error("permissions_forbidden: Gateway denied permissions (403)"));
  await f.store.refreshPermissions();
  expect(f.ctx.fail).toHaveBeenCalledTimes(2);
  f.store.dispose();
});

it("loads all permissions without a mounted chat, preserves offer identity and clears on settlement", async () => {
  const f = fixture();
  const offer = {...item("global"), watchId:"gw1", streamIncarnation:"gw1", offerSeq:0};
  const second = {...item("other"), watchId:"gw2", streamIncarnation:"gw2", offerSeq:0};
  let items = [offer,second];
  f.invoke.mockImplementation(async (verb) => verb === "hook_requests_global" ? {items} : {});
  f.store.reconcile({...source(), members:[]});
  await vi.waitFor(() => expect(f.store.getPendingSnapshot()).toHaveLength(2));
  const initial = f.store.forLane(lane)[1];
  items = [second];
  await f.store.refreshPermissions();
  expect(f.store.getPendingSnapshot()).toHaveLength(1);
  expect(f.store.getPendingSnapshot()[0]).toBe(initial);
  items = [];
  await f.store.refreshPermissions();
  expect(f.store.getPendingSnapshot()).toHaveLength(0);
  expect(f.watches()).toHaveLength(0);
  f.store.dispose();
});

it("invalidates a global read across logout and never revives a cached permission", async () => {
  const f = fixture();
  let finish!: (value: unknown) => void;
  f.invoke.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  f.store.reconcile(source());
  await vi.waitFor(() => expect(finish).toBeDefined());
  f.store.reconcile({...source(), hydratedFromCache:true});
  finish({items:[{...item("late"), watchId:"gw", streamIncarnation:"gw", offerSeq:0}]});
  await Promise.resolve();
  expect(f.store.getPendingSnapshot()).toHaveLength(0);
  f.store.dispose();
});

it("coalesces concurrent permission changes and refuses the replaced offer", async () => {
  const f = fixture();
  const offer = {...item("reused"), watchId:"first", streamIncarnation:"first", offerSeq:0};
  let finish!: (value: unknown) => void;
  f.invoke.mockImplementation(async (verb) => verb === "hook_requests_global" ? {items:[offer]} : {});
  f.store.reconcile(source());
  await vi.waitFor(() => expect(f.store.getPendingSnapshot()).toHaveLength(1));
  const old = f.store.getPendingSnapshot()[0]!;
  f.invoke.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const pending = f.store.refreshPermissions();
  await vi.waitFor(() => expect(finish).toBeDefined());
  void f.store.refreshPermissions();
  void f.store.refreshPermissions();
  const updated = {...offer, watchId:"second", streamIncarnation:"second"};
  f.invoke.mockResolvedValueOnce({items:[updated]});
  finish({items:[offer]});
  await pending;
  expect(f.store.getPendingSnapshot()[0]?.streamIncarnation).toBe("second");
  await expect(f.store.reply(old, selected)).rejects.toThrow(/no longer/);
  expect(f.invoke.mock.calls.filter(([command]) => command === "hook_requests_global")).toHaveLength(3);
  f.store.dispose();
});

it.each([
  ["an error", () => Promise.reject(new Error("Gateway refused permissions (503)"))],
  ["no list", () => Promise.resolve({ available: false })],
])("keeps what was asked while the Gateway answers with %s, says so from the second time on, and reads again by itself", async (_what, answer) => {
  vi.useFakeTimers();
  try {
    const f = fixture();
    const offer = {...item("kept"), watchId:"gw", streamIncarnation:"gw", offerSeq:0};
    f.invoke.mockImplementation(async (verb) => verb === "hook_requests_global" ? {items:[offer]} : {});
    f.store.reconcile(source());
    await vi.advanceTimersByTimeAsync(0);
    const shown = f.store.getPendingSnapshot();
    expect([shown.length, f.store.unreadable(lane)]).toEqual([1, false]);
    const told = vi.fn();
    f.store.subscribe(told);
    f.invoke.mockImplementation(answer);
    await f.store.refreshPermissions();
    // One short failure shows nothing.
    expect([f.store.unreadable(lane), told.mock.calls.length]).toEqual([false, 0]);
    await vi.advanceTimersByTimeAsync(2_000);
    expect([f.store.unreadable(lane), told.mock.calls.length]).toEqual([true, 1]);
    expect([f.store.unreadable(other), f.store.unreadable({ ...lane, gatewayUrl: "http://elsewhere" })]).toEqual([true, false]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(f.store.getPendingSnapshot()).toBe(shown);
    f.invoke.mockImplementation(async (verb) => verb === "hook_requests_global" ? {items:[]} : {});
    await vi.advanceTimersByTimeAsync(10_000);
    expect([f.store.unreadable(lane), f.store.getPendingSnapshot().length]).toEqual([false, 0]);
    f.store.dispose();
  } finally { vi.useRealTimers(); }
});

it("says that a lane cannot be read after three lost connections, unless its own connection reads it", async () => {
  const f = fixture();
  await f.start();
  const [watch] = f.watches();
  f.emit(watch, snap([item("r")]));
  await f.store.refreshPermissions();
  await f.store.refreshPermissions();
  // An older Gateway without the common list: the lane itself is read.
  expect(f.store.unreadable(lane)).toBe(false);
  f.signal(watch, "disconnected");
  f.signal(watch, "disconnected");
  expect(f.store.unreadable(lane)).toBe(false);
  f.signal(watch, "disconnected");
  expect([f.store.unreadable(lane), f.store.getPendingSnapshot().length]).toEqual([true, 1]);
  f.emit(watch, snap([item("r")], "back"));
  expect([f.store.unreadable(lane), f.store.getPendingSnapshot().length]).toEqual([false, 1]);
  f.store.dispose();
});

function fixture() {
  const invoke = vi.fn().mockResolvedValue({ ok: true });
  const openSurface = vi.fn();
  let event: (e: unknown) => void = () => {
    throw Error("listener missing");
  };
  let ready!: () => void;
  const off = Object.assign(vi.fn(), {
    ready: new Promise<void>((yes) => {
      ready = yes;
    }),
  });
  const ctx = {
    events: {
      on: vi.fn((_stream, h) => {
        event = h;
        return off;
      }),
    },
    backend: { invoke },
    nav: { openSurface },
    fail: vi.fn(),
  } as unknown as PluginContext;
  const store = new HookRequestStore(ctx);
  const watches = () =>
    invoke.mock.calls.filter(([verb]) => verb === "hook_requests_watch").map(([, args]) => args);
  return {
    store,
    invoke,
    ctx,
    openSurface,
    off,
    watches,
    async start() {
      store.reconcile(source());
      ready();
      await vi.waitFor(() => expect(watches()).toHaveLength(1));
    },
    emit(watch: ReturnType<typeof watches>[number], frame: unknown) {
      event({ ...watch, kind: "frame", frame });
    },
    signal(watch: ReturnType<typeof watches>[number], kind: string) {
      event({ ...watch, kind });
    },
  };
}
import { usePermissionControls } from "./permissionControls";

const codexForm = (secret = false) => ({
  ...item("r"), harness: "codex", method: "elicitation/create",
  params: { mode: "form", message: "Deploy target", requestedSchema: { type: "object", properties: {
    target: { type: "string", title: "Target", ...(secret ? { _meta: { isSecret: true } } : {}) },
  } } },
});

async function expiredCodexForm(secret = false) {
  const f = fixture();
  await f.start();
  const [watch] = f.watches();
  f.emit(watch, snap([codexForm(secret)]));
  expect(f.store.forLane(lane)[0]?.state).toBe("pending");
  f.emit(watch, { ...settlement("r", 1), state: "expired", resolvedBy: "timeout" });
  expect(f.store.forLane(lane)[0]?.state).toBe("expired");
  return f;
}
it.each([false, true])("review: real expired form (secret=%s)", async (secret) => {
  const f = await expiredCodexForm(secret);
  const h = renderHook(() => usePermissionControls(f.store, lane, "Agent", true, vi.fn()));
  try {
    const card = h.result.current!.requests[0];
    if (secret) expect(card.allowedActions).not.toContain("accept");
    else expect(card.presentation?.formPrompt?.fields.map(x => x.id)).toEqual(["target"]);
  } finally { h.unmount(); f.store.dispose(); }
});
it("review: retained expired action cannot send after its lane is replaced", async () => {
  const f = await expiredCodexForm();
  const send = vi.fn().mockResolvedValue(undefined);
  const h = renderHook(({ identity }) => usePermissionControls(f.store, identity, "Agent", true, send),
    { initialProps: { identity: lane } });
  try {
    const old = h.result.current!.requests[0];
    h.rerender({ identity: other });
    await act(async () => { try { await old.respond("accept", { target: "canary" }); } catch {} });
    expect(send).not.toHaveBeenCalled();
  } finally { h.unmount(); f.store.dispose(); }
});
it("review: two panes with one timed out offer dispatch one ordinary message", async () => {
  const f = await expiredCodexForm();
  const send = vi.fn().mockResolvedValue(undefined);
  const get = () => usePermissionControls(f.store, lane, "Agent", true, send);
  const a = renderHook(get), b = renderHook(get);
  try {
    const [ca, cb] = [a.result.current!.requests[0], b.result.current!.requests[0]];
    await act(async () => { await Promise.allSettled([ca.respond("accept", { target: "canary" }),
      cb.respond("accept", { target: "canary" })]); });
    expect(send).toHaveBeenCalledTimes(1);
  } finally { a.unmount(); b.unmount(); f.store.dispose(); }
});

const nativeEvidence = { trackerContinuous: false, keyInputAfterAsk: null, emptyAnswers: true, elapsedMs: 32.5 };
it.each([
  { resolvedBy: "native", evidence: { ...nativeEvidence, extra: "ignored" }, expected: nativeEvidence },
  { resolvedBy: "future-resolver", evidence: undefined, expected: undefined },
  { resolvedBy: "native", evidence: { ...nativeEvidence, keyInputAfterAsk: "false" }, expected: undefined },
])("settles Codex forms from $resolvedBy with optional diagnostic evidence", async ({ resolvedBy, evidence, expected }) => {
  const f = fixture();
  await f.start();
  const [watch] = f.watches();
  try {
    f.emit(watch, snap([codexForm(), item("other")]));
    f.emit(watch, { ...settlement("r", 1), state: "dismissed", resolvedBy, nativeEvidence: evidence });
    expect(f.store.forLane(lane)).toMatchObject([
      {
        state: "dismissed", resolvedBy, message: "Deploy target", requestedSchema: undefined,
        lateAnswer: { fields: [{ id: "target", label: "Target" }] },
      },
      { requestId: "other", state: "pending" },
    ]);
    expect(f.store.forLane(lane)[0].nativeEvidence).toEqual(expected);
  } finally {
    f.store.dispose();
  }
});

describe("hook request ownership", () => {
  it("projects a background Claude question into the exact linked Lens project, not a same-named Nexus namespace", async () => {
    const f = fixture();
    const base = source();
    const member = { ...base.members[0], project: "default" };
    const roster = { ...base, members: [member] };
    const waiting = createWaitingRequestSource({
      ctx: f.ctx,
      store: { getSnapshot: () => roster, subscribe: () => () => {} },
      hookRequests: f.store,
      memberForAgent: () => member,
      waitingRequestContext: async () => ({}),
    } as unknown as NexusUi);
    try {
      await f.start();
      const [watch] = f.watches();
      f.emit(watch, snap([{
        ...item("background-question"), harness: "claude", method: "elicitation/create",
        params: { mode: "form", message: "Which approach?", requestedSchema: { properties: {
          question_0: { type: "string" },
        } } },
      }]));
      const [request] = waiting.getSnapshot();
      expect(request.kind).toBe("question");
      const projectMeta = { created_at: 1, updated_at: 1, session_count: 0 };
      const linked = {
        // lens-style-allow: test ProjectMeta color fixture
        ...projectMeta, id: projectLink.project_id, name: "Linked", icon: "folder", color: "#338855",
      };
      const namespace = { ...projectMeta, id: "default", name: "Unlinked" };
      const otherGateway = { ...projectMeta, id: "pj_other", name: "Other Gateway" };
      const wrongGatewayLink = {
        ...projectLink, id: "rt_other", project_id: otherGateway.id, source: "http://other",
      };
      expect([
        requestWaitsInProject(request, { project: linked, links: [projectLink] }),
        requestWaitsInProject(request, { project: namespace, links: [] }),
      ]).toEqual([true, false]);
      expect(request.projectId).toBeNull();
      expect(requestWaitsInProject(request, { project: otherGateway, links: [wrongGatewayLink] })).toBe(false);

      const projects = [linked, namespace, otherGateway];
      const fleets = new Map([
        [linked.id, { links: [projectLink] }],
        [namespace.id, { links: [] }],
        [otherGateway.id, { links: [wrongGatewayLink] }],
      ]);
      const { requests, byProject } = presentWaitingRequests([request], projects, fleets);
      expect(projects.map(({ id }) => byProject.get(id)?.length ?? 0)).toEqual([1, 0, 0]);
      expect(requests[0].project).toMatchObject({
        name: linked.name, color: linked.color, glyph: expect.anything(),
      });
      expect(byProject.get(linked.id)?.[0].project).toEqual(requests[0].project);
      requests[0].openLane!();
      expect(f.openSurface.mock.lastCall?.[1]).toMatchObject({ ...lane, projectId: linked.id });
      // Opening the chat leaves it where it is; "Open in the side panel" moves it.
      expect(f.openSurface.mock.lastCall?.[2]).not.toHaveProperty("moveToRegion");
      requests[0].openLane!(undefined, true);
      expect(f.openSurface.mock.lastCall?.[2]).toMatchObject({ regionAffinity: "right", moveToRegion: true });

      fleets.delete(linked.id);
      const unlinked = presentWaitingRequests([request], projects, fleets);
      expect(unlinked.byProject.size).toBe(0);
      expect(unlinked.requests).toEqual([request]);
      expect(unlinked.requests[0].project).toBeUndefined();
      unlinked.requests[0].openLane!();
      expect(f.openSurface.mock.lastCall?.[1]).toMatchObject(lane);
      expect(f.openSurface.mock.lastCall?.[1]).not.toHaveProperty("projectId");

      // Retired capture: cached links remain on the fleet object while loaded=false / isCurrent()=false.
      let linkCurrent = true;
      const retiringFleets = new Map([
        [linked.id, { links: [projectLink], loaded: true, isCurrent: () => linkCurrent }],
        [namespace.id, { links: [], loaded: true, isCurrent: () => true }],
        [otherGateway.id, { links: [], loaded: true, isCurrent: () => true }],
      ]);
      const retained = presentWaitingRequests([request], projects, retiringFleets);
      expect(retained.byProject.get(linked.id)).toHaveLength(1);
      expect(retained.requests[0].project?.name).toBe(linked.name);

      // Retire before projection re-runs: mark and count clear, exact lane stays globally available.
      linkCurrent = false;
      const whileRetiring = presentWaitingRequests([request], projects, new Map([[linked.id, { links: [projectLink], loaded: false, isCurrent: () => false }]]));
      expect(whileRetiring.byProject.size).toBe(0);
      expect(whileRetiring.requests[0].project).toBeUndefined();
      whileRetiring.requests[0].openLane!();
      expect(f.openSurface.mock.lastCall?.[1]).toMatchObject(lane);
      expect(f.openSurface.mock.lastCall?.[1]).not.toHaveProperty("projectId");

      // Retained callback clicked after retirement: opens exact lane WITHOUT removed projectId.
      retained.requests[0].openLane!();
      expect(f.openSurface.mock.lastCall?.[1]).toMatchObject(lane);
      expect(f.openSurface.mock.lastCall?.[1]).not.toHaveProperty("projectId");
    } finally {
      waiting.dispose();
      f.store.dispose();
    }
  });

  it("projects each open request kind before a lane mounts and retires settled and replaced responders", async () => {
    const f = fixture();
    const roster = source();
    const context = vi.fn().mockResolvedValue({
      lastMessage: "I found a clean fix.",
      steps: [{ kind: "agent", text: "I found a clean fix." }],
    });
    const waiting = createWaitingRequestSource({
      ctx: f.ctx,
      store: { getSnapshot: () => roster, subscribe: () => () => {} },
      hookRequests: f.store,
      memberForAgent: () => roster.members[0],
      waitingRequestContext: context,
    } as unknown as NexusUi);
    const before = Date.now();
    const command = { ...item("command"), createdAtMs: before };
    const edit = {
      ...item("edit"), createdAtMs: before + 1,
      params: {
        sessionId: lane.sessionId,
        toolCall: {
          toolCallId: "change", title: "Edit a.txt", kind: "edit",
          content: [{ type: "diff", path: "a.txt", oldText: "old", newText: "new" }],
        },
        options: [option, { kind: "reject_once", optionId: "no", name: "Deny" }],
      },
    };
    const question = {
      ...item("question"), createdAtMs: before + 2,
      method: "elicitation/create",
      params: { mode: "form", message: "Which approach?", requestedSchema: { properties: { question_0: { type: "string" } } } },
    };
    const form = {
      ...question, requestId: "form", createdAtMs: before + 3,
      params: { mode: "form", message: "Choose a service", requestedSchema: { properties: { service: { type: "string" } } } },
    };
    const signIn = {
      ...question, requestId: "sign-in", createdAtMs: before + 4,
      params: { mode: "url", message: "Authorize access", url: "https://example.test/sign-in" },
    };
    try {
      await f.start();
      const [watch] = f.watches();
      expect(waiting.getSnapshot()).toEqual([]);
      f.emit(watch, snap([signIn, form, question, edit, command]));
      const initial = waiting.getSnapshot();
      expect(initial.map((row) => row.kind)).toEqual(["command", "edit", "question", "form", "sign-in"]);
      expect(initial[0].runtimeLink).toEqual({ kind: "nexus-agent", source: lane.gatewayUrl, targetId: lane.agentId });
      expect(initial[0].control.presentation?.deadlineAtMs).toBeUndefined();
      expect(initial[1].quickActions).toEqual({ allow: "once", deny: "no" });
      expect(initial[1].control.presentation?.details).toMatchObject({
        path: "a.txt",
        diffLines: [{ kind: "del", text: "- old" }, { kind: "add", text: "+ new" }],
      });
      expect(initial[4].control.presentation?.signInUrl).toBe(signIn.params.url);
      await vi.waitFor(() => expect(waiting.getSnapshot()[0]?.lastMessage).toBe("I found a clean fix."));
      expect(context).toHaveBeenCalledWith("one", expect.objectContaining(lane), before);

      f.emit(watch, settlement("command", 1));
      expect(waiting.getSnapshot()).toHaveLength(4);
      await expect(initial[0].control.respond("once")).rejects.toThrow("no longer answerable");
      f.signal(watch, "disconnected");
      // Still shown, and not answerable until the next connection says what is open.
      expect(waiting.getSnapshot()).toHaveLength(4);
      await expect(initial[1].control.respond("no")).rejects.toThrow("no longer answerable");
      const ambiguousEdit = {
        ...edit,
        params: {
          ...edit.params,
          options: [...edit.params.options, { ...option, optionId: "another-allow" },
            { kind: "allow_always", optionId: "cancel", name: "Always allow" }],
        },
      };
      f.emit(watch, snap([ambiguousEdit, signIn], "reconnect"));
      f.emit(watch, snap([ambiguousEdit, signIn], "reconnect"));
      expect(waiting.getSnapshot().map((row) => row.kind)).toEqual(["edit", "sign-in"]);
      expect(waiting.getSnapshot()[0].quickActions).toBeUndefined();
      expect(waiting.getSnapshot()[0].toastActions).toEqual(["once", "no", "another-allow"]);
      await expect(initial[1].control.respond("no")).rejects.toThrow("no longer answerable");
      expect(f.invoke.mock.calls.filter(([verb]) => verb === "hook_request_reply")).toHaveLength(0);
      f.invoke.mockResolvedValue({
        requestId: "sign-in", state: "settled", settledAtMs: Date.now(), resolvedBy: "lens",
      });
      await waiting.getSnapshot()[1].control.respond("accept");
      expect(f.invoke).toHaveBeenLastCalledWith("hook_request_reply", {
        ...watch,
        runtimeId: binding.runtimeId,
        streamIncarnation: "reconnect",
        offerSeq: 0,
        requestId: "sign-in",
        method: "elicitation/create",
        action: "accept",
      });
      expect(waiting.getSnapshot().map((row) => row.kind)).toEqual(["edit"]);
      expect(f.watches()).toHaveLength(1);
    } finally {
      waiting.dispose();
      f.store.dispose();
    }
  });

  it("watches current agy lanes before selection, after event registration, and shares attention across mounts", async () => {
    const f = fixture();
    const empty = f.store.forLane(other);
    await f.start();
    const [watch] = f.watches();
    const unmount = f.store.watchLane(lane);
    const attention = renderHook(() => useLaneAttention(agentTerminalEndpoint("one", lane).endpointId));
    try {
      act(() => f.emit(watch, snap([item("r1"), item("r2")])));
      expect(attention.result.current).toBe("waiting");
      expect(f.store.forLane(other)).toBe(empty);
      unmount();
      expect(f.watches()).toHaveLength(1);
      act(() => f.emit(watch, settlement("r1", 1)));
      expect(attention.result.current).toBe("waiting");
      expect(JSON.stringify(f.store.forLane(lane)[0])).not.toContain("echo private");
      act(() => f.emit(watch, settlement("r2", 2)));
      expect(attention.result.current).toBeNull();
    } finally {
      attention.unmount();
      f.store.dispose();
    }
  });
  it("rejects unoffered options, fences duplicate replies, and keeps the terminal winner after a delayed HTTP response", async () => {
    const f = fixture();
    await f.start();
    const [w] = f.watches();
    f.emit(w, snap([item("r")]));
    const row = f.store.forLane(lane)[0];
    await expect(
      f.store.reply(row, { outcome: { outcome: "selected", optionId: "invented" } }),
    ).rejects.toThrow();
    let resolve!: (v: unknown) => void;
    f.invoke.mockImplementation((verb) =>
      verb === "hook_request_reply"
        ? new Promise((r) => {
            resolve = r;
          })
        : Promise.resolve({ ok: true }),
    );
    const pending = f.store.reply(row, selected);
    await expect(f.store.reply(row, selected)).rejects.toThrow();
    expect(f.invoke.mock.calls.filter(([v]) => v === "hook_request_reply")).toEqual([
      [
        "hook_request_reply",
        {
          ...w,
          runtimeId: binding.runtimeId,
          requestId: "r",
          streamIncarnation: "inc",
          offerSeq: 0,
          method: "session/request_permission",
          ...selected,
        },
      ],
    ]);
    f.emit(w, settlement("r", 1));
    resolve({ requestId: "r", state: "settled", resolvedBy: "lens", settledAtMs: Date.now() });
    await pending;
    expect(f.store.forLane(lane)[0]).toMatchObject({ state: "settled", resolvedBy: "tui" });
    f.store.dispose();
  });
  it("keeps manual approval to one request, even when the harness also offers a persistent allow", async () => {
    const f = fixture();
    try {
      await f.start();
      const open = item("persistent");
      const persistent = { optionId: "forever", name: "Always allow", kind: "allow_always" };
      f.emit(f.watches()[0], snap([{ ...open, params: { ...open.params, options: [option, persistent] } }]));
      const [row] = f.store.forLane(lane);
      await expect(f.store.reply(row, {outcome: {outcome:"selected", optionId:"forever"}})).rejects.toThrow();
      expect(f.invoke.mock.calls.filter(([verb]) => verb === "hook_request_reply")).toHaveLength(0);
      f.invoke.mockResolvedValue({ requestId: open.requestId, state:"settled", resolvedBy:"lens", settledAtMs: Date.now() });
      await f.store.reply(row, selected);
      expect(f.store.forLane(lane)[0].state).toBe("settled");
    } finally {
      f.store.dispose();
    }
  });
  it("defers expiry to the Gateway when the Lens wall clock runs ahead", async () => {
    const f = fixture();
    try {
      await f.start();
      const [watch] = f.watches();
      const gatewayNow = Date.now() - 60_000;
      const open = { ...item("skew"), createdAtMs: gatewayNow, deadlineAtMs: gatewayNow + 25_000 };
      f.emit(watch, snap([open]));
      const [pending] = f.store.forLane(lane);
      f.invoke.mockResolvedValue({
        requestId: "skew", state: "expired", resolvedBy: "timeout", settledAtMs: open.deadlineAtMs,
      });
      await f.store.reply(pending, selected);
      expect(f.invoke).toHaveBeenCalledWith("hook_request_reply", expect.objectContaining({ requestId: "skew" }));
      expect(f.store.forLane(lane)[0]).toMatchObject({ state: "expired", resolvedBy: "timeout" });
      await expect(f.store.reply(pending, selected)).rejects.toThrow();
    } finally {
      f.store.dispose();
    }
  });
  it("hydrates on reconnect, rejects wrong scope, old sockets and out-of-order deltas", async () => {
    const f = fixture();
    await f.start();
    const [old] = f.watches();
    f.emit(old, snap([]));
    f.emit(old, opening("r", 1));
    f.emit(old, snap([]));
    expect(f.store.forLane(lane)).toHaveLength(1);
    f.emit({ ...old, agentId: other.agentId }, settlement("r", 2));
    expect(f.store.forLane(lane)[0].state).toBe("pending");
    f.emit(old, opening("gap", 3));
    expect(f.store.forLane(lane)).toHaveLength(0);
    await vi.waitFor(() => expect(f.watches().length).toBe(2));
    const fresh = f.watches()[1];
    f.emit(old, opening("late", 2));
    f.emit(fresh, snap([item("new")], "reconnected"));
    expect(f.store.forLane(lane).map((x) => x.requestId)).toEqual(["new"]);
    f.signal(fresh, "disconnected");
    expect(f.store.forLane(lane).map((x) => x.requestId)).toEqual(["new"]);
    f.emit(fresh, snap([], "again"));
    expect(f.store.forLane(lane)).toHaveLength(0);
    f.store.dispose();
  });
  it("isolates simultaneous agy lanes even when their request IDs match", async () => {
    const f = fixture();
    await f.start();
    const roster = source();
    f.store.reconcile({
      ...roster,
      members: [...roster.members, { ...roster.members[0], ...other, name: "two" }],
    });
    await vi.waitFor(() => expect(f.watches()).toHaveLength(2));
    const [first, second] = f.watches();
    const firstItem = item("shared");
    const otherBinding = { agentId: other.agentId, sessionId: other.sessionId, runtimeId: "rt_two" };
    f.emit(first, snap([firstItem]));
    f.emit(second, {
      ...snap([]),
      ...otherBinding,
      items: [{ ...firstItem, ...otherBinding, params: { ...firstItem.params, sessionId: other.sessionId } }],
    });
    f.emit(first, settlement("shared", 1));
    expect(f.store.forLane(lane)[0].state).toBe("settled");
    expect(f.store.forLane(other)[0].state).toBe("pending");
    f.store.dispose();
  });
  it("sends form content only on accept and scrubs the schema on an authoritative 409 receipt", async () => {
    const f = fixture();
    await f.start();
    const [w] = f.watches();
    f.emit(
      w,
      snap([
        {
          ...item("form"),
          method: "elicitation/create",
          params: {
            mode: "form",
            message: "Private question",
            requestedSchema: { type: "object", properties: { branch: { type: "string" } } },
          },
        },
      ]),
    );
    const row = f.store.forLane(lane)[0];
    await expect(
      f.store.reply(row, { action: "decline", content: { branch: "sensitive" } }),
    ).rejects.toThrow();
    expect(f.invoke.mock.calls.filter(([v]) => v === "hook_request_reply")).toHaveLength(0);
    f.invoke.mockResolvedValue({
      requestId: "form",
      state: "settled",
      resolvedBy: "tui",
      settledAtMs: Date.now(),
    });
    await f.store.reply(row, { action: "accept", content: { branch: "main" } });
    expect(f.store.forLane(lane)[0]).toMatchObject({ state: "settled", resolvedBy: "tui" });
    expect(JSON.stringify(f.store.forLane(lane))).not.toMatch(/Private question|branch|main/);
    f.store.dispose();
  });
  it("scrubs open bodies on sign-out and waits for the authenticated roster before starting a new watch", async () => {
    const f = fixture();
    await f.start();
    const [original] = f.watches();
    f.emit(original, snap([item("r")]));
    const beforeSignOut = f.store.forLane(lane)[0];
    const signedOut = source(2);
    f.store.reconcile({ ...signedOut, status: { ...signedOut.status!, writeAuthenticated: false } });
    expect(f.store.forLane(lane)).toHaveLength(0);
    await expect(f.store.reply(beforeSignOut, selected)).rejects.toThrow();
    expect(f.watches()).toHaveLength(1);
    f.store.reconcile({ ...source(3), rosterEpoch: 2 });
    await Promise.resolve();
    expect(f.watches()).toHaveLength(1);
    f.store.reconcile(source(3));
    await vi.waitFor(() => expect(f.watches()).toHaveLength(2));
    f.store.dispose();
  });
  it("retiring an authority, including an A-B-A switch, invalidates captured entries and late snapshots", async () => {
    const f = fixture();
    await f.start();
    const [w] = f.watches();
    f.emit(w, snap([item("r")]));
    const row = f.store.forLane(lane)[0];
    f.store.reconcile(source(2, "http://other"));
    f.store.reconcile(source(3));
    f.emit(w, snap([item("r")]));
    expect(f.store.forLane(lane)).toHaveLength(0);
    await expect(f.store.reply(row, selected)).rejects.toThrow();
    f.store.dispose();
  });

  it("auto-watches live claude lanes alongside agy, raises waiting attention for form questions, and scrubs on settlement", async () => {
    const f = fixture();
    const claudeLane = { gatewayUrl: lane.gatewayUrl, agentId: "a_claude", sessionId: "s_claude" };
    const claudeBinding = { agentId: claudeLane.agentId, sessionId: claudeLane.sessionId, runtimeId: "rt_claude" };
    const roster: NexusSnapshot = {
      ...source(),
      members: [
        ...source().members,
        {
          agentId: claudeLane.agentId,
          sessionId: claudeLane.sessionId,
          agent: "claude",
          name: "maintainer",
          role: null,
          currentWork: null,
          presence: "online",
        },
        {
          agentId: "a_opencode",
          sessionId: "s_opencode",
          agent: "opencode",
          name: "opencode-peer",
          role: null,
          currentWork: null,
          presence: "online",
        },
      ],
    };
    const attention = renderHook(() => useLaneAttention(agentTerminalEndpoint("maintainer", claudeLane).endpointId));
    try {
      await f.start();
      f.store.reconcile(roster);
      await vi.waitFor(() => expect(f.watches()).toHaveLength(2));
      const claudeWatch = f.watches().find((w) => w.agentId === claudeLane.agentId);
      expect(claudeWatch).toMatchObject(claudeLane);

      const questionItem = {
        ...claudeBinding,
        requestId: "claude_q1",
        harness: "claude",
        method: "elicitation/create",
        createdAtMs: Date.now(),
        deadlineMs: 60_000,
        deadlineAtMs: Date.now() + 60_000,
        params: {
          mode: "form",
          message: "Pick architecture options",
          requestedSchema: {
            type: "object",
            properties: {
              question_0: {
                type: "string",
                title: "Database",
                description: "Which database should store session state?",
                oneOf: [
                  { const: "PostgreSQL", title: "PostgreSQL", _meta: { description: "ACID relational store" } },
                  { const: "SQLite", title: "SQLite", description: "Embedded single-file store" },
                ],
              },
              question_0_other: {
                type: "string",
                title: "Database (Other)",
                description: "Custom answer for: Which database should store session state?",
              },
              question_1: {
                type: "array",
                title: "Features",
                description: "Which middleware features should be enabled?",
                items: {
                  anyOf: [
                    { const: "Auth", title: "Auth", _meta: { description: "Token verification" } },
                    { const: "Logging", title: "Logging", description: "Structured JSON logs" },
                  ],
                },
              },
              question_1_other: {
                type: "string",
                title: "Features (Other)",
                description: "Custom answer for: Which middleware features should be enabled?",
              },
              question_2: {
                type: "string",
                title: "Notes",
                description: "Any rollout constraints?",
              },
            },
          },
        },
      };

      act(() =>
        f.emit(claudeWatch!, {
          t: "acp.requests.snapshot",
          ...claudeBinding,
          streamIncarnation: "claude-inc",
          seq: 0,
          items: [questionItem],
        }),
      );
      expect(attention.result.current).toBe("waiting");
      const [row] = f.store.forLane(claudeLane);
      expect(row).toMatchObject({ method: "elicitation/create", mode: "form", harness: "claude", state: "pending" });

      f.invoke.mockResolvedValue({
        requestId: "claude_q1",
        state: "settled",
        resolvedBy: "lens",
        settledAtMs: Date.now(),
      });
      await act(async () => {
        await f.store.reply(row, {
          action: "accept",
          content: {
            question_0: "PostgreSQL",
            question_1: ["Auth", "Logging"],
            question_1_other: "Rate limiting",
            question_2: "Ship today",
          },
        });
      });
      expect(attention.result.current).toBeNull();
      const [settled] = f.store.forLane(claudeLane);
      expect(settled).toMatchObject({ state: "settled", resolvedBy: "lens" });
      expect(JSON.stringify(settled)).not.toMatch(/Pick architecture|PostgreSQL|Rate limiting|Ship today|question_0/);
    } finally {
      attention.unmount();
      f.store.dispose();
    }
  });

  describe("headed codex background eligibility", () => {
    const codexMember = (i: number | string, presence = "online") => ({
      agentId: `a_codex_${i}`,
      sessionId: `s_codex_${i}`,
      agent: "codex",
      name: `codex-${i}`,
      role: null,
      currentWork: null,
      presence,
    });
    const runtimeRow = (
      member: { agentId: string; sessionId: string },
      transport: string,
      extra: Record<string, unknown> = {},
    ) => ({
      agentId: member.agentId,
      runtimeId: member.sessionId,
      active: true,
      harness: "codex",
      presence: "online",
      transport,
      ...extra,
    });

    it.each(["codex-appserver", "pty"])("watches the headed Codex %s lane behind 64 headless peers", async (transport) => {
      const f = fixture();
      const members = Array.from({ length: 65 }, (_, i) => codexMember(i));
      const runtimes = members.map((m, i) => runtimeRow(m, i === 64 ? transport : "acp"));
      try {
        await f.start();
        f.store.reconcile({ ...source(), members, runtimes });
        await vi.waitFor(() => expect(f.watches().map((w) => w.sessionId)).toContain("s_codex_64"));
        const live = new Set(f.watches().map((w) => w.sessionId));
        for (let i = 0; i < 64; i++) expect(live.has(`s_codex_${i}`)).toBe(false);
      } finally {
        f.store.dispose();
      }
    });

    it("watches only codex lanes whose exact active runtime row is headed app-server", async () => {
      const f = fixture();
      const headed = codexMember("headed");
      const headless = codexMember("headless");
      const noRow = codexMember("norow");
      const foreignPty = codexMember("foreignpty");
      const otherAgent = codexMember("otheragent");
      const otherRuntime = codexMember("otherruntime");
      const inactive = codexMember("inactive");
      const staleRow = codexMember("stalerow");
      const offline = codexMember("offline", "offline");
      const roster: NexusSnapshot = {
        ...source(),
        members: [
          ...source().members,
          headed,
          headless,
          noRow,
          foreignPty,
          otherAgent,
          otherRuntime,
          inactive,
          staleRow,
          offline,
          {
            agentId: "a_opencode",
            sessionId: "s_opencode",
            agent: "opencode",
            name: "opencode-peer",
            role: null,
            currentWork: null,
            presence: "online",
          },
        ],
        runtimes: [
          runtimeRow(headed, "codex-appserver"),
          runtimeRow(headless, "acp"),
          runtimeRow(foreignPty, "pty", { harness: "claude" }),
          runtimeRow(otherAgent, "codex-appserver", { agentId: "a_someone_else" }),
          runtimeRow(otherRuntime, "codex-appserver", { runtimeId: "s_previous_runtime" }),
          runtimeRow(inactive, "codex-appserver", { active: false }),
          runtimeRow(staleRow, "codex-appserver", { presence: "offline" }),
          runtimeRow(offline, "codex-appserver"),
          { agentId: "a_opencode", runtimeId: "s_opencode", active: true, harness: "opencode", presence: "online", transport: "codex-appserver" },
        ],
      };
      try {
        await f.start();
        f.store.reconcile(roster);
        await vi.waitFor(() => expect(f.watches()).toHaveLength(2));
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(f.watches().map((w) => w.agentId).sort()).toEqual([headed.agentId, lane.agentId].sort());
        expect(f.watches().find((w) => w.agentId === headed.agentId)).toMatchObject({
          gatewayUrl: lane.gatewayUrl,
          agentId: headed.agentId,
          sessionId: headed.sessionId,
        });
      } finally {
        f.store.dispose();
      }
    });

    it("gives a headless-only codex lane no background watch", async () => {
      const f = fixture();
      const headless = codexMember("solo");
      try {
        await f.start();
        f.store.reconcile({ ...source(), members: [...source().members, headless], runtimes: [runtimeRow(headless, "acp")] });
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(f.watches().map((w) => w.agentId)).toEqual([lane.agentId]);
      } finally {
        f.store.dispose();
      }
    });
  });

  describe("headed codex evidence from the real NexusStore", () => {
    const appMember = { ...source().members[0]!, agent: "codex", agentId: "a_app", sessionId: "s_app" };
    const headedRow = {
      agentId: "a_app", runtimeId: "s_app", active: true, presence: "online", harness: "codex", transport: "codex-appserver",
    };
    const fleetFixture = (runtimes: () => unknown) => {
      const f = fixture();
      f.invoke.mockImplementation(async (verb: string) => {
        if (verb === "status") return source().status;
        if (verb === "members") return { members: [appMember] };
        if (verb === "threads") return { threads: [] };
        if (verb === "runtimes") return runtimes();
        return { ok: true };
      });
      return f;
    };

    it.each(["codex-appserver", "pty"])("background-watches headed Codex with transport %s after a fleet refresh", async (transport) => {
      const { NexusStore } = await import("./store");
      const f = fleetFixture(() => ({ runtimes: [{ ...headedRow, transport }] }));
      const fleet = new NexusStore(f.ctx);
      const off = fleet.subscribe(() => f.store.reconcile(fleet.getSnapshot()));
      try {
        await f.start();
        await fleet.refresh();
        expect(fleet.getSnapshot().members).toEqual([appMember]);
        await vi.waitFor(() => expect(f.watches().map((w) => w.sessionId)).toContain("s_app"));
      } finally {
        off();
        f.store.dispose();
      }
    });

    it("fails closed to no background codex watch when the runtime read fails, while a mounted codex lane still watches", async () => {
      const { NexusStore } = await import("./store");
      const f = fleetFixture(() => {
        throw new Error("runtimes boom");
      });
      const fleet = new NexusStore(f.ctx);
      const off = fleet.subscribe(() => f.store.reconcile(fleet.getSnapshot()));
      try {
        await f.start();
        await fleet.refresh();
        expect(fleet.getSnapshot().members).toEqual([appMember]);
        expect(fleet.getSnapshot().runtimes).toEqual([]);
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(f.watches().map((w) => w.sessionId)).not.toContain("s_app");
        const release = f.store.watchLane({ gatewayUrl: lane.gatewayUrl, agentId: "a_app", sessionId: "s_app" });
        await vi.waitFor(() => expect(f.watches().map((w) => w.sessionId)).toContain("s_app"));
        release();
      } finally {
        off();
        f.store.dispose();
      }
    });
  });

  it("prioritizes mounted lanes over background auto-watches at the 64-watch cap and evicts an unmounted background watch when a 65th lane mounts", async () => {
    const f = fixture();
    const activeWatchIds = new Set<string>();
    const activeSessions = new Map<string, string>();
    let maxConcurrent = 0;
    f.invoke.mockImplementation(async (verb: string, args: Record<string, unknown>) => {
      if (verb === "hook_requests_watch") {
        if (activeWatchIds.size >= 64) {
          throw new Error("duplicate hook watch or capacity reached");
        }
        activeWatchIds.add(String(args.watchId));
        activeSessions.set(String(args.watchId), String(args.sessionId));
        maxConcurrent = Math.max(maxConcurrent, activeWatchIds.size);
      } else if (verb === "hook_requests_unwatch") {
        activeWatchIds.delete(String(args.watchId));
        activeSessions.delete(String(args.watchId));
      }
      return { ok: true };
    });

    const makeMember = (index: number, agent: "claude" | "agy" | "codex") => ({
      agentId: `a_bg_${index}`,
      sessionId: `s_bg_${index}`,
      agent,
      name: `agent-${index}`,
      role: null,
      currentWork: null,
      presence: "online",
    });
    const bgMembers = Array.from({ length: 65 }, (_, i) => makeMember(i, i % 2 === 0 ? "claude" : "agy"));
    const roster65: NexusSnapshot = { ...source(), members: bgMembers };

    try {
      await f.start();
      f.store.reconcile(roster65);
      await vi.waitFor(() => expect(activeWatchIds.size).toBe(64));
      expect(maxConcurrent).toBeLessThanOrEqual(64);

      // Mount a 65th lane (a codex lane or the 65th claude lane not in the initial 64).
      const mounted65 = { gatewayUrl: lane.gatewayUrl, agentId: "a_mounted_65", sessionId: "s_mounted_65" };
      const unwatchMounted = f.store.watchLane(mounted65);
      await vi.waitFor(() =>
        expect([...activeSessions.values()]).toContain(mounted65.sessionId),
      );
      expect(activeWatchIds.size).toBe(64);
      expect(maxConcurrent).toBeLessThanOrEqual(64);

      // Deliver a live question to the mounted 65th lane to prove it is actively watched.
      const mountedWatch = f.watches().find((w) => w.sessionId === mounted65.sessionId);
      expect(mountedWatch).toBeTruthy();
      f.emit(mountedWatch!, {
        t: "acp.requests.snapshot",
        agentId: mounted65.agentId,
        sessionId: mounted65.sessionId,
        runtimeId: "rt_m65",
        streamIncarnation: "inc-m65",
        seq: 0,
        items: [
          {
            agentId: mounted65.agentId,
            sessionId: mounted65.sessionId,
            runtimeId: "rt_m65",
            requestId: "q_m65",
            harness: "claude",
            method: "elicitation/create",
            createdAtMs: Date.now(),
            deadlineMs: 60_000,
            deadlineAtMs: Date.now() + 60_000,
            params: {
              mode: "form",
              message: "Mounted lane question",
              requestedSchema: { type: "object", properties: { q: { type: "string" } } },
            },
          },
        ],
      });
      expect(f.store.forLane(mounted65)).toHaveLength(1);

      unwatchMounted();
      await vi.waitFor(() =>
        expect([...activeSessions.values()]).not.toContain(mounted65.sessionId),
      );
      expect(activeWatchIds.size).toBeLessThanOrEqual(64);
    } finally {
      f.store.dispose();
    }
  });

  it("rejects elicitation/create with an explicit conflicting inner params.sessionId while accepting omitted or matching sessionId", async () => {
    const f = fixture();
    try {
      await f.start();
      const [w1] = f.watches();
      const makeFormItem = (requestId: string, extraParams: Record<string, unknown> = {}) => ({
        ...binding,
        requestId,
        harness: "claude",
        method: "elicitation/create",
        createdAtMs: Date.now(),
        deadlineMs: 60_000,
        deadlineAtMs: Date.now() + 60_000,
        params: {
          mode: "form",
          message: "Question",
          requestedSchema: { type: "object", properties: { q: { type: "string" } } },
          ...extraParams,
        },
      });

      // Explicit matching sessionId AND omitted sessionId are both accepted.
      f.emit(w1, snap([makeFormItem("q_match", { sessionId: lane.sessionId }), makeFormItem("q_omit")]));
      expect(f.store.forLane(lane).map((r) => r.requestId)).toEqual(["q_match", "q_omit"]);

      // Explicit conflicting inner params.sessionId on live acp.request fails closed and resets the watch.
      f.emit(w1, {
        t: "acp.request",
        ...makeFormItem("q_conflict_live", { sessionId: "s_foreign" }),
        streamIncarnation: "inc",
        seq: 1,
      });
      expect(f.store.forLane(lane)).toHaveLength(0);
      await vi.waitFor(() => expect(f.watches()).toHaveLength(2));

      // Explicit conflicting inner params.sessionId inside snapshot also fails closed.
      const w2 = f.watches()[1]!;
      f.emit(w2, snap([makeFormItem("q_conflict_snap", { sessionId: "s_foreign" })], "inc-2"));
      expect(f.store.forLane(lane)).toHaveLength(0);
      await vi.waitFor(() => expect(f.watches()).toHaveLength(3));

      // Explicit empty/null params.sessionId also fails closed.
      const w3 = f.watches()[2]!;
      f.emit(w3, snap([makeFormItem("q_null_snap", { sessionId: null })], "inc-3"));
      expect(f.store.forLane(lane)).toHaveLength(0);
    } finally {
      f.store.dispose();
    }
  });

  it("fences hook_request_reply IPC with streamIncarnation and offerSeq and ignores stale post-await settlement after same-ID resnapshot", async () => {
    const f = fixture();
    try {
      await f.start();
      const [w] = f.watches();
      const makeForm = (msg: string) => ({
        ...binding,
        requestId: "same",
        harness: "claude",
        method: "elicitation/create",
        createdAtMs: Date.now(),
        deadlineMs: 60_000,
        deadlineAtMs: Date.now() + 60_000,
        params: {
          mode: "form",
          message: msg,
          requestedSchema: { type: "object", properties: { q: { type: "string" } } },
        },
      });

      // 1. Stale-before-dispatch rejection while resnapshot B is already open leaves B intact and answerable.
      f.emit(w, snap([makeForm("Question A")], "inc-1"));
      const rowA = f.store.forLane(lane)[0]!;
      let rejectA!: (err: Error) => void;
      f.invoke.mockImplementationOnce(
        () =>
          new Promise((_, rej) => {
            rejectA = rej;
          }),
      );
      const replyA = f.store.reply(rowA, { action: "accept", content: { q: "answer-A" } });
      expect(f.invoke).toHaveBeenLastCalledWith(
        "hook_request_reply",
        expect.objectContaining({
          requestId: "same",
          streamIncarnation: "inc-1",
          offerSeq: 0,
          runtimeId: binding.runtimeId,
        }),
      );
      f.signal(w, "disconnected");
      f.emit(w, snap([makeForm("Question B")], "inc-2"));
      rejectA(new Error("hook watch binding is no longer current"));
      await replyA;
      // Must NOT reset watch or disturb B.
      expect(f.watches()).toHaveLength(1);
      const rowB = f.store.forLane(lane)[0]!;
      expect(rowB).toMatchObject({ state: "pending", streamIncarnation: "inc-2", message: "Question B" });

      // 2. Stale-after-dispatch delivery_unknown from B after resnapshot C arrives leaves C pending and answerable.
      let resolveB!: (value: unknown) => void;
      f.invoke.mockImplementationOnce(
        () =>
          new Promise((res) => {
            resolveB = res;
          }),
      );
      const replyB = f.store.reply(rowB, { action: "accept", content: { q: "answer-B" } });
      expect(f.invoke).toHaveBeenLastCalledWith(
        "hook_request_reply",
        expect.objectContaining({
          requestId: "same",
          streamIncarnation: "inc-2",
          offerSeq: 0,
        }),
      );
      f.signal(w, "disconnected");
      f.emit(w, snap([makeForm("Question C")], "inc-3"));
      resolveB({
        requestId: "same",
        state: "delivery_unknown",
        resolvedBy: "lens",
        settledAtMs: Date.now(),
        error: "request_detached",
      });
      await replyB;

      const rowC = f.store.forLane(lane)[0]!;
      expect(rowC).toMatchObject({ state: "pending", streamIncarnation: "inc-3", message: "Question C" });

      // Answering fresh C succeeds with C's exact offer identity.
      f.invoke.mockResolvedValueOnce({
        requestId: "same",
        state: "settled",
        resolvedBy: "lens",
        settledAtMs: Date.now(),
      });
      await f.store.reply(rowC, { action: "accept", content: { q: "answer-C" } });
      expect(f.invoke).toHaveBeenLastCalledWith(
        "hook_request_reply",
        expect.objectContaining({
          requestId: "same",
          streamIncarnation: "inc-3",
          offerSeq: 0,
          content: { q: "answer-C" },
        }),
      );
      expect(f.store.forLane(lane)[0]).toMatchObject({ state: "settled", resolvedBy: "lens" });
    } finally {
      f.store.dispose();
    }
  });
});

const digest = "ab".repeat(32);
const policy = { projectId: "test-project", toolId: "tools/bash", actionDigest: digest };
const eligible = (id: string) => ({ ...item(id), lensRuleContext: policy });
const receipt = (id: string, winner = "lens") => ({
  requestId: id,
  state: "settled",
  resolvedBy: winner,
  settledAtMs: 801,
  selectedOptionId: "once",
});

describe("Lens approval rules", () => {
  it("projects the approval-rule project independently of runtime links and roster namespace", async () => {
    const f = fixture();
    const base = source();
    const member = { ...base.members[0], project: "default" };
    const roster = { ...base, members: [member] };
    const waiting = createWaitingRequestSource({
      ctx: f.ctx,
      store: { getSnapshot: () => roster, subscribe: () => () => {} },
      hookRequests: f.store,
      memberForAgent: () => member,
      waitingRequestContext: async () => ({}),
    } as unknown as NexusUi);
    try {
      await f.start();
      const [watch] = f.watches();
      f.invoke.mockResolvedValue({ status: "no_match" });
      f.emit(watch, snap([eligible("scoped-approval")]));
      const [request] = waiting.getSnapshot();
      expect(request.projectId).toBe(policy.projectId);
      expect(requestWaitsInProject(request, {
        project: { id: policy.projectId, name: "Approvals" }, links: [],
      })).toBe(true);
      expect(requestWaitsInProject(request, {
        project: { id: projectLink.project_id, name: "Linked" }, links: [projectLink],
      })).toBe(false);
      request.openLane!(projectLink.project_id);
      expect(f.openSurface.mock.lastCall?.[1]).toMatchObject({ ...lane, projectId: policy.projectId });
    } finally {
      waiting.dispose();
      f.store.dispose();
    }
  });

  it("checks an eligible snapshot and each new offer from the background; unmatched and ambiguous requests remain manual", async () => {
    const f = fixture();
    try {
      await f.start();
      const [watch] = f.watches();
      f.invoke.mockResolvedValue({ status: "no_match" });
      const ambiguous = eligible("ambiguous");
      f.emit(
        watch,
        snap([
          eligible("first"),
          item("ordinary"),
          {
            ...ambiguous,
            params: { ...ambiguous.params, options: [option, { ...option, optionId: "another" }] },
          },
        ]),
      );
      f.emit(watch, { ...opening("second", 1), lensRuleContext: policy });
      f.emit(watch, { ...opening("second", 1), lensRuleContext: policy });
      f.emit(watch, snap([eligible("first")]));
      await Promise.resolve();
      const expected = (requestId: string, offerSeq: number) => ({
        ...watch,
        runtimeId: binding.runtimeId,
        requestId,
        streamIncarnation: "inc",
        offerSeq,
        actionDigest: digest,
      });
      expect(f.invoke.mock.calls.filter(([verb]) => verb === "hook_request_try_rule")).toEqual([
        ["hook_request_try_rule", expected("first", 0)],
        ["hook_request_try_rule", expected("second", 1)],
      ]);
      expect(f.store.forLane(lane).every((r) => r.state === "pending" && !r.submitting)).toBe(true);
      const first = f.store.forLane(lane)[0];
      f.invoke.mockResolvedValue(receipt("first"));
      await f.store.reply(first, selected);
      expect(f.store.forLane(lane)[0].approvalRuleId).toBeUndefined();
    } finally {
      f.store.dispose();
    }
  });

  it.each(["lens", "tui"])(
    "attaches automatic provenance only to the same winning receipt when %s settles on WS before HTTP",
    async (winner) => {
      const f = fixture();
      try {
        await f.start();
        const [watch] = f.watches();
        let finish!: (result: unknown) => void;
        f.invoke.mockImplementation((verb) =>
          verb === "hook_request_try_rule"
            ? new Promise((resolve) => {
                finish = resolve;
              })
            : Promise.resolve(),
        );
        f.emit(watch, snap([eligible("race")]));
        f.emit(watch, { ...settlement("race", 1), ...receipt("race", winner) });
        finish(
          winner === "lens"
            ? { status: "answered", ruleId: "rule-one", receipt: receipt("race") }
            : { status: "already_settled", ruleId: "rule-one", receipt: receipt("race", "tui") },
        );
        await vi.waitFor(() =>
          expect(f.store.forLane(lane)[0]).toMatchObject({ state: "settled", resolvedBy: winner }),
        );
        const settled = f.store.forLane(lane)[0];
        expect(settled.approvalRuleId).toBe(winner === "lens" ? "rule-one" : undefined);
        expect(JSON.stringify(settled)).not.toMatch(/test-project|tools\/bash|echo private/);
      } finally {
        f.store.dispose();
      }
    },
  );

  it("drops a delayed automatic success across a reconnect with a reused request id", async () => {
    const f = fixture();
    try {
      await f.start();
      const [watch] = f.watches();
      let finish!: (result: unknown) => void;
      f.invoke.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
      f.emit(watch, snap([eligible("same")]));
      f.signal(watch, "disconnected");
      f.invoke.mockResolvedValue({ status: "busy" });
      f.emit(watch, snap([eligible("same")], "new-inc"));
      finish({ status: "answered", ruleId: "old", receipt: receipt("same") });
      await Promise.resolve();
      expect(f.store.forLane(lane)[0]).toMatchObject({ state: "pending", submitting: false });
      expect(f.store.forLane(lane)[0].approvalRuleId).toBeUndefined();
    } finally {
      f.store.dispose();
    }
  });

  it("creates a rule through explicit confirmation only, distinguishes an unsaved response and never infers an automatic settlement", async () => {
    const f = fixture();
    try {
      await f.start();
      const [watch] = f.watches();
      f.invoke.mockResolvedValue({ status: "no_match" });
      f.emit(watch, snap([eligible("create"), item("plain")]));
      await Promise.resolve();
      const [row, plain] = f.store.forLane(lane);
      await expect(f.store.alwaysAllow(plain)).rejects.toThrow();
      f.invoke.mockResolvedValue({ status: "answered", ruleSaved: false, receipt: receipt("create") });
      const result = await f.store.alwaysAllow(row);
      expect(result.ruleSaved).toBe(false);
      expect(f.invoke).toHaveBeenCalledWith("hook_request_always_allow", {
        ...watch,
        requestId: "create",
        runtimeId: binding.runtimeId,
        streamIncarnation: "inc",
        offerSeq: 0,
        actionDigest: digest,
      });
      expect(f.store.forLane(lane)[0].state).toBe("settled");
      expect(f.store.forLane(lane)[0].approvalRuleId).toBeUndefined();
      await expect(f.store.alwaysAllow(row)).rejects.toThrow();
    } finally {
      f.store.dispose();
    }
  });
});

it("keeps uncertain automatic delivery manual and never retries on store publication or duplicate frames", async () => {
  const f = fixture();
  try {
    await f.start();
    f.invoke.mockRejectedValue(new Error("lost response"));
    const [watch] = f.watches();
    f.emit(watch, snap([eligible("unknown")]));
    await Promise.resolve();
    f.store.reconcile(source());
    f.emit(watch, snap([eligible("unknown")]));
    f.emit(watch, { ...opening("unknown", 1), lensRuleContext: policy });
    expect(f.invoke.mock.calls.filter(([verb]) => verb === "hook_request_try_rule")).toHaveLength(1);
    expect(f.store.forLane(lane)[0]).toMatchObject({ state: "pending", submitting: false });
    expect(f.store.forLane(lane)[0].approvalRuleId).toBeUndefined();
  } finally {
    f.store.dispose();
  }
});

it("ignores a contradictory rule-save acknowledgement after the terminal already settled", async () => {
  const f = fixture();
  try {
    await f.start();
    const [watch] = f.watches();
    f.invoke.mockResolvedValue({ status: "no_match" });
    f.emit(watch, snap([eligible("race")]));
    await Promise.resolve();
    let finish!: (v: unknown) => void;
    f.invoke.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const result = f.store.alwaysAllow(f.store.forLane(lane)[0]);
    f.emit(watch, { ...settlement("race", 1), ...receipt("race", "tui") });
    finish({ status: "answered", ruleSaved: true, ruleId: "wrong", receipt: receipt("race") });
    expect((await result).ruleSaved).toBe(false);
    expect(f.store.forLane(lane)[0]).toMatchObject({ resolvedBy: "tui", state: "settled" });
  } finally {
    f.store.dispose();
  }
});

it("fences late proof to the original offer sequence after a request id is reused on the same stream", async () => {
  const f = fixture();
  try {
    await f.start();
    const [watch] = f.watches();
    let finish!: (v: unknown) => void;
    f.invoke.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    f.emit(watch, snap([eligible("reused")]));
    f.emit(watch, { ...settlement("reused", 1), ...receipt("reused", "tui") });
    let seq = 2;
    for (let i = 0; i < 8; i++) {
      f.emit(watch, opening(String(i), seq++));
      f.emit(watch, settlement(String(i), seq++));
    }
    f.invoke.mockResolvedValue({ status: "no_match" });
    f.emit(watch, { ...opening("reused", seq), lensRuleContext: policy });
    finish({ status: "answered", ruleId: "first-rule", receipt: receipt("reused") });
    await Promise.resolve();
    const current = f.store.forLane(lane).find((row) => row.requestId === "reused");
    expect(current?.state).toBe("pending");
    expect(current?.approvalRuleId).toBeUndefined();
  } finally {
    f.store.dispose();
  }
});

it("keeps a streamed denial free of rule attribution if a late 200 leaves out the selected option", async () => {
  const f = fixture();
  try {
    await f.start();
    const [watch] = f.watches();
    let finish!: (v: unknown) => void;
    f.invoke.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    f.emit(watch, snap([eligible("denied")]));
    f.emit(watch, {...settlement("denied", 1), ...receipt("denied"), selectedOptionId:"deny"});
    finish({status:"answered", ruleId:"false", receipt:{...receipt("denied"),selectedOptionId:undefined}});
    await Promise.resolve();
    expect(f.store.forLane(lane)[0].approvalRuleId).toBeUndefined();
  } finally { f.store.dispose(); }
});

it.each(["request_detached", "persistence_failed"] as const)(
  "settles a 503 %s delivery_unknown receipt cleanly without corrupting other queued requests",
  async (errorCode) => {
    const f = fixture();
    try {
      await f.start();
      const [watch] = f.watches();
      f.emit(watch, snap([item("r1"), item("r2")]));
      const [first] = f.store.forLane(lane);
      f.invoke.mockResolvedValue({
        requestId: "r1",
        state: "delivery_unknown",
        resolvedBy: "lens",
        settledAtMs: 900,
        error: errorCode,
      });
      await f.store.reply(first, selected);
      const rows = f.store.forLane(lane);
      expect(rows).toHaveLength(2);
      expect(rows[0]).toMatchObject({
        requestId: "r1",
        state: "delivery_unknown",
        resolvedBy: "lens",
        error: errorCode,
      });
      expect(rows[1]).toMatchObject({ requestId: "r2", state: "pending" });
      // Must NOT reset or re-watch the lane.
      expect(f.watches()).toHaveLength(1);
    } finally {
      f.store.dispose();
    }
  },
);

it("preserves toolCall.content on pending rows through snapshot and live opens, and scrubs it on settlement", async () => {
  const f = fixture();
  try {
    await f.start();
    const [watch] = f.watches();
    const combinedContent = [{ type: "diff", path: "second.md", oldText: "secret_old", newText: "secret_new" }];
    const contentOnly = [{ type: "diff", path: "only.md", oldText: "only_old", newText: "only_new" }];
    const snapCombined = {
      ...item("snap-combined"),
      params: {
        sessionId: lane.sessionId,
        toolCall: {
          toolCallId: "tool-1",
          title: "Run and edit",
          rawInput: { command: "npm test", arguments: [false, 0, 7] },
          content: combinedContent,
        },
        options: [option],
      },
    };
    const snapContentOnly = {
      ...item("snap-content-only"),
      params: {
        sessionId: lane.sessionId,
        toolCall: {
          toolCallId: "tool-2",
          title: "Edit only.md",
          content: contentOnly,
        },
        options: [option],
      },
    };
    f.emit(watch, snap([snapCombined, snapContentOnly]));
    const afterSnap = f.store.forLane(lane);
    expect(afterSnap).toHaveLength(2);
    expect(afterSnap[0].method === "session/request_permission" && (afterSnap[0].toolCall as { content?: unknown }).content).toEqual(combinedContent);
    expect(afterSnap[1].method === "session/request_permission" && (afterSnap[1].toolCall as { content?: unknown }).content).toEqual(contentOnly);

    const liveCombined = {
      t: "acp.request",
      ...snapCombined,
      requestId: "live-combined",
      streamIncarnation: "inc",
      seq: 1,
    };
    const liveContentOnly = {
      t: "acp.request",
      ...snapContentOnly,
      requestId: "live-content-only",
      streamIncarnation: "inc",
      seq: 2,
    };
    f.emit(watch, liveCombined);
    f.emit(watch, liveContentOnly);
    const afterLive = f.store.forLane(lane);
    expect(afterLive).toHaveLength(4);
    expect(afterLive[2].method === "session/request_permission" && (afterLive[2].toolCall as { content?: unknown }).content).toEqual(combinedContent);
    expect(afterLive[3].method === "session/request_permission" && (afterLive[3].toolCall as { content?: unknown }).content).toEqual(contentOnly);

    // Settling scrubs both rawInput and content from the retired row.
    f.emit(watch, settlement("snap-combined", 3));
    f.emit(watch, settlement("live-content-only", 4));
    const settledSnap = f.store.forLane(lane).find((row) => row.requestId === "snap-combined");
    const settledLive = f.store.forLane(lane).find((row) => row.requestId === "live-content-only");
    expect(settledSnap?.state).toBe("settled");
    expect(settledLive?.state).toBe("settled");
    expect(JSON.stringify(settledSnap)).not.toMatch(/second\.md|secret_old|secret_new|npm test/);
    expect(JSON.stringify(settledLive)).not.toMatch(/only\.md|only_old|only_new/);
  } finally {
    f.store.dispose();
  }
});

it("preserves explicitly supplied null and empty rawInput/content without inventing absent keys", async () => {
  const f = fixture();
  try {
    await f.start();
    const [watch] = f.watches();
    const contentBlocks = [{ type: "diff", path: "second.md", oldText: "a", newText: "b" }];
    const cases = [
      { id: "cmd-empty-content", toolCall: { toolCallId: "t1", title: "Run ls", rawInput: { command: "ls" }, content: [] } },
      { id: "null-raw-with-content", toolCall: { toolCallId: "t2", title: "Edit", rawInput: null, content: contentBlocks } },
      { id: "empty-obj-null-content", toolCall: { toolCallId: "t3", title: "Empty", rawInput: {}, content: null } },
      { id: "raw-only", toolCall: { toolCallId: "t4", title: "Raw only", rawInput: { command: "ls" } } },
      { id: "content-only", toolCall: { toolCallId: "t5", title: "Content only", content: contentBlocks } },
    ];
    f.emit(
      watch,
      snap(
        cases.map((c) => ({
          ...item(c.id),
          params: { sessionId: lane.sessionId, toolCall: c.toolCall, options: [option] },
        })),
      ),
    );
    const snapRows = f.store.forLane(lane);
    expect(snapRows).toHaveLength(cases.length);
    for (let i = 0; i < cases.length; i += 1) {
      const row = snapRows[i];
      expect(row.method).toBe("session/request_permission");
      if (row.method === "session/request_permission") {
        expect("rawInput" in row.toolCall).toBe("rawInput" in cases[i].toolCall);
        expect("content" in row.toolCall).toBe("content" in cases[i].toolCall);
        expect(row.toolCall.rawInput).toEqual((cases[i].toolCall as { rawInput?: unknown }).rawInput);
        expect(row.toolCall.content).toEqual((cases[i].toolCall as { content?: unknown }).content);
      }
    }
  } finally {
    f.store.dispose();
  }
});

it("shares dismissal with other panes and remounts", async () => {
  const f = await expiredCodexForm();
  const get = () => usePermissionControls(f.store, lane, "Agent", true, vi.fn());
  const a = renderHook(get);
  const b = renderHook(get);
  try {
    await act(async () => { await a.result.current!.requests[0].respond("decline"); });
    expect(a.result.current!.requests).toHaveLength(0);
    expect(b.result.current!.requests).toHaveLength(0);
    const remounted = renderHook(get);
    try {
      expect(remounted.result.current!.requests).toHaveLength(0);
    } finally { remounted.unmount(); }
  } finally { a.unmount(); b.unmount(); f.store.dispose(); }
});

it("retires a retained Send action when the composer loses capability or changes runtime", async () => {
  const f = await expiredCodexForm();
  const send = vi.fn().mockResolvedValue(undefined);
  const h = renderHook(({ runtimeId, writable }) =>
    usePermissionControls(f.store, lane, "Agent", true, writable ? send : undefined, runtimeId),
    { initialProps: { runtimeId: binding.runtimeId, writable: true } });
  try {
    const old = h.result.current!.requests[0];
    h.rerender({ runtimeId: binding.runtimeId, writable: false });
    await act(async () => { await expect(old.respond("accept", { target: "canary" })).rejects.toThrow(); });
    h.rerender({ runtimeId: "replacement", writable: true });
    expect(h.result.current!.requests[0].allowedActions).toEqual(["decline"]);
    await act(async () => { await expect(old.respond("accept", { target: "canary" })).rejects.toThrow(); });
    expect(send).not.toHaveBeenCalled();
  } finally { h.unmount(); f.store.dispose(); }
});

it("reads and answers an agent's question on the phone through the computer", async () => {
  vi.spyOn(mobile, "hasMobileBridge").mockReturnValue(true);
  const lane = { gatewayUrl: "bridge://local", agentId: "writer", sessionId: "chat" };
  const question = { requestId: "ask", method: "session/request_permission", agentId: "writer", sessionId: "chat", runtimeId: "run",
    harness: "claude", createdAtMs: 1, params: { sessionId: "chat", toolCall: { toolCallId: "call", title: "Run the tests" },
      options: [{ optionId: "once", name: "Allow once", kind: "allow_once" }] } };
  const desktop = vi.fn(async (command: string, args?: unknown) => command === "phoneChat.questions" ? [question]
    : { state: "done", value: { requestId: "ask", state: "settled", resolvedBy: "lens", selectedOptionId: "once", settledAtMs: 2 }, args });
  vi.stubGlobal("lensElectron", { invoke: desktop });
  const backend = vi.fn(async () => ({}));
  const ui = new NexusUi({ backend: { invoke: backend }, storage: { get: (_: string, fallback: unknown) => fallback, set: async () => {} },
    fail: vi.fn(), events: { on: () => Object.assign(() => {}, { ready: Promise.resolve() }) } } as unknown as PluginContext);
  // The list of agents is not asked for here: an empty one would take the lane away.
  ui.store.refresh = async () => {};
  try {
    // The connection to the computer is proven elsewhere; here it stands.
    Object.assign(ui, { isLocalBridgeSendReady: () => true, canUseBridgeSend: () => true,
      captureLocalSourceFence: () => ({ valid: true, isStillCurrent: () => true }) });
    ui.hookRequests.reconcile({ status: { connected: true, writeAuthenticated: true, gatewayUrl: lane.gatewayUrl },
      sourceEpoch: 1, rosterEpoch: 1, members: [], runtimes: [] } as never);
    await ui.hookRequests.refreshPermissions();
    const [row] = ui.hookRequests.forLane(lane);
    expect(await ui.hookRequests.reply(row!, { outcome: { outcome: "selected", optionId: "once" } })).toMatchObject({ state: "settled" });
    expect(desktop).toHaveBeenLastCalledWith("phoneChat.answer", expect.objectContaining({ requestId: "ask", agentId: "writer", sessionId: "chat",
      payload: { method: "session/request_permission", runtimeId: "run", outcome: { outcome: "selected", optionId: "once" } } }));
    expect(backend).not.toHaveBeenCalledWith("hook_requests_watch", expect.anything(), expect.anything());
  } finally {
    ui.dispose();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  }
});
