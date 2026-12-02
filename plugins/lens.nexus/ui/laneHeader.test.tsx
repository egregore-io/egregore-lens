// @vitest-environment jsdom
/**
 * The agent lane's header items (surface header v2, screens 6 and 7):
 * avatar, name with a details card (no attach), harness mark, state, and for
 * a HEADED agent a Chat | Terminal switch that flips the lane in place on the
 * existing openAgentTerminal endpoint. Disabled with a reason when offline.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { NexusMember, NexusRuntime } from "./model";
import { buildLaneHeader, laneState, LaneDetailsCard } from "./laneHeader";
import { agentTerminalEndpoint } from "./terminalEndpoint";

afterEach(cleanup);

const member = (over: Partial<NexusMember> = {}): NexusMember => ({
  agentId: "a_triage",
  name: "triage",
  sessionId: "s_triage",
  agent: "claude",
  role: null,
  presence: "online",
  currentWork: null,
  ...over,
});

const runtime = (over: Partial<NexusRuntime> = {}): NexusRuntime => ({
  agentId: "a_triage",
  runtimeId: "s_triage",
  presence: "online",
  harness: "claude",
  transport: "pty",
  cwd: "/home/developer/.nexus/agents/a_triage/sessions/s_triage",
  model: "claude-fable-5-2",
  ...over,
});

function header(over: Partial<Parameters<typeof buildLaneHeader>[0]> = {}) {
  return buildLaneHeader({
    member: member(),
    runtime: runtime(),
    turnActive: false,
    workingSince: null,
    now: 0,
    face: "chat",
    setFace: vi.fn(),
    onInterrupt: vi.fn(),
    avatarSeed: "triage",
    model: "claude-fable-5-2",
    ...over,
  });
}

const item = (decl: ReturnType<typeof header>, id: string) => decl.items?.find((candidate) => candidate.id === id);

describe("the lane's terminal item", () => {
  it("is offered only for a headed agent (runtime capabilities say attach)", () => {
    expect(item(header(), "face")).toBeTruthy();
    expect(item(header({ runtime: runtime({ transport: "acp", capabilities: ["prompt", "observe"] }) }), "face")).toBeUndefined();
    expect(item(header({ runtime: null }), "face")).toBeUndefined();
  });

  it("flips the lane between Chat and Terminal", () => {
    const setFace = vi.fn();
    const decl = header({ setFace });
    const face = item(decl, "face")!;
    expect(face.kind).toBe("tool");
    expect(face.options?.map((o) => [o.id, o.selected])).toEqual([["chat", true], ["terminal", false]]);
    face.options!.find((o) => o.id === "terminal")!.onSelect();
    expect(setFace).toHaveBeenCalledWith("terminal");
  });

  it("is disabled with a reason when the agent is offline", () => {
    const decl = header({ member: member({ presence: "offline" }), runtime: runtime({ presence: "offline" }) });
    const terminal = item(decl, "face")!.options!.find((o) => o.id === "terminal")!;
    expect(terminal.disabled).toMatch(/offline/i);
  });

  it("uses the same endpoint as the existing Open terminal path", () => {
    expect(agentTerminalEndpoint("triage")).toEqual({
      providerId: "lens.plugins.nexus.terminal",
      endpointId: "triage",
      title: "triage",
      writable: true,
      resizePty: true,
    });
  });
});

describe("the lane's identity and state", () => {
  it("names the agent, draws its avatar, and links as @name", () => {
    const decl = header();
    expect(decl.identity?.title).toBe("triage");
    expect(decl.identity?.mark).toBeTruthy();
    expect(decl.link).toBe("@triage");
  });

  it("states: working, idle, waiting on you, offline", () => {
    expect(laneState(member(), true).label).toBe("working");
    expect(laneState(member({ presence: "busy" }), false).label).toBe("working");
    expect(laneState(member(), false).label).toBe("idle");
    expect(laneState(member({ presence: "waiting" }), false).label).toBe("waiting on you");
    expect(laneState(member({ presence: "offline" }), false).label).toBe("offline");
  });

  it("distinguishes an explicit hold or open question from generic blocked presence", () => {
    expect(laneState(member({ presence: "held" }), true).id).toBe("held");
    expect(laneState(member({ presence: "blocked" }), false).id).not.toBe("waiting");
    expect(laneState(member(), true, "waiting").id).toBe("waiting");
    expect(laneState(member({ presence: "offline" }), false, "waiting").id).toBe("offline");
  });

  it("rests on avatar and name: harness one step away in ⋯, state a quiet dot, inbox seated in the header (v23 A-001, A-002)", () => {
    const decl = header();
    expect(item(decl, "harness")).toMatchObject({ fold: "always" });
    expect(item(decl, "state")).toMatchObject({ display: "icon" });
    expect(item(decl, "inbox")).toMatchObject({ kind: "tool" });
  });

  it("keys the header's inbox seat by the tile, so two tiles of one agent each get their own (gate 1 C1)", () => {
    const first = item(header({ inboxSlotKey: "surface-a" }), "inbox");
    const second = item(header({ inboxSlotKey: "surface-b" }), "inbox");
    const owner = (entry: typeof first) => (entry?.content as { props: { owner: string } }).props.owner;
    expect(owner(first)).toBe("surface-a");
    expect(owner(second)).toBe("surface-b");
  });

  it("shows the working time and offers interrupt only while working", () => {
    expect(item(header(), "interrupt")).toBeUndefined();
    const working = header({ turnActive: true, workingSince: 0, now: 125_000 });
    expect(item(working, "state")).toMatchObject({ label: "working", state: "2m" });
    expect(item(working, "interrupt")).toMatchObject({ kind: "tool" });
  });
});

describe("the details card", () => {
  it("is details only: name, harness, state, model, folder, session; no attach", () => {
    render(<LaneDetailsCard name="triage" avatarSeed="triage" harness="Claude Code" headed state="working 2m"
      model="claude-fable-5-2" folder="/home/developer/.nexus/agents/a_triage" session="s_triage" />);
    const card = screen.getByTestId("nexus-lane-details");
    const text = card.textContent ?? "";
    expect(text).toContain("triage");
    expect(text).toContain("Claude Code");
    expect(text).toContain("headed");
    expect(text).toContain("claude-fable-5-2");
    expect(text).toContain("/home/developer/.nexus/agents/a_triage");
    expect(text).toContain("s_triage");
    expect(text.toLowerCase()).not.toContain("attach");
    expect(within(card).getAllByRole("button", { name: /^Copy / })).toHaveLength(3);
    fireEvent.click(within(card).getByRole("button", { name: "Copy folder" }));
  });
});

// --- Through the frame: the flip in place, and the channel's members ---------

vi.mock("@/ui/terminal/TerminalPane", () => ({
  TerminalPane: ({ pane }: { pane: { terminalBinding?: { endpoint?: { endpointId?: string } } } }) => (
    <div data-testid="terminal-pane-stub">{pane.terminalBinding?.endpoint?.endpointId}</div>
  ),
}));

import { LaneQuestionStatus } from "./LaneQuestionStatus";
import { askUserDraftKey, setAskUserOutcome } from "@/ui/features/chat/askUser/askUserDrafts";
import type { ComponentProps } from "react";
import { SurfaceFrame } from "@/ui/workbench/frame/SurfaceFrame";
import { resetSurfaceHeadersForTest } from "@/ui/workbench/frame/surfaceHeader";
import { makeFramedConversation } from "./laneHeader";
import type { NexusUi } from "./runtime";
import type { SurfaceRenderProps } from "./plugin-api";

function fakeUi(presence = "online", transport = "pty"): NexusUi {
  const snapshot = {
    status: { connected: true, configured: true, gatewayUrl: "http://gw" },
    members: [member({ presence })],
    threads: [{ name: "Nexus", members: ["triage"], lastAt: null }],
    avatars: new Map(),
    errors: {},
  };
  return {
    store: { getSnapshot: () => snapshot, subscribe: () => () => {}, refresh: async () => {} },
    laneSourceCurrent: () => true,
    memberForAgent: (name: string) => (name === "triage" ? snapshot.members[0] : null),
    sessionLaneKey: (target: string) => target,
    sessionStream: { subscribe: () => () => {}, getSnapshot: () => ({ turnActive: false }) },
    interruptSession: vi.fn(async () => {}),
    ctx: {
      backend: { invoke: vi.fn(async () => ({ runtimes: [runtime({ presence, transport })] })) },
      fail: vi.fn(),
    },
  } as unknown as NexusUi;
}

function Chat() {
  return <div data-testid="chat-face">chat</div>;
}

function renderLane(ui: NexusUi, params: Record<string, unknown>, chatBinding?: SurfaceRenderProps["chatBinding"]) {
  const Framed = makeFramedConversation(ui, Chat as never);
  return render(
    <SurfaceFrame frameKey="lane-1" placement="rail" title="triage" policy={() => ({ placement: "rail", title: "triage", handlers: {} })}>
      <Framed {...({ params, chatBinding, active: true, updateParams: () => {} } as unknown as SurfaceRenderProps)} />
    </SurfaceFrame>,
  );
}

describe("the lane in its frame", () => {
  afterEach(() => resetSurfaceHeadersForTest());

  it("flips between Chat and Terminal in place, keeping the chat mounted", async () => {
    renderLane(fakeUi(), { mode: "session", target: "triage" });
    const switcher = await screen.findByRole("group", { name: "Chat | Terminal" });
    fireEvent.click(within(switcher).getByRole("button", { name: /^Terminal/ }));
    expect((await screen.findByTestId("terminal-pane-stub")).textContent).toBe('session:["http://gw","a_triage","s_triage"]');
    expect(screen.getByTestId("chat-face").closest("[hidden]")).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /detach/i }));
    expect(screen.queryByTestId("terminal-pane-stub")).toBeNull();
    expect(screen.getByTestId("chat-face").closest("[hidden]")).toBeNull();
  });

  it("pins an unlinked pane's Interrupt to the displayed Gateway, agent and session", async () => {
    const ui = fakeUi("busy");
    renderLane(ui, { mode: "session", target: "triage" });
    fireEvent.click(await screen.findByRole("button", { name: "Interrupt triage" }));
    expect(ui.interruptSession).toHaveBeenCalledWith("triage", undefined, {
      gatewayUrl: "http://gw", agentId: "a_triage", sessionId: "s_triage",
    });
  });

  it.each([
    [{ gatewayUrl: "http://gw" }, undefined],
    [{ agentId: "a_triage" }, undefined],
    [{ me: "other" }, undefined],
    [{ gatewayUrl: "http://gw", agentId: "a_triage", sessionId: "s_triage" },
      { resolverId: "lens.nexus.conversation", target: { mode: "session", target: "triage", gatewayUrl: "http://other", agentId: "a_triage", sessionId: "s_triage" } }],
    [{}, { resolverId: "lens.nexus.conversation", target: { mode: "session", target: "triage", agentId: "a_other" } }],
    [{ gatewayUrl: "http://other", agentId: "a_triage", sessionId: "s_triage" }, undefined],
    [{}, { resolverId: "lens.nexus.conversation", target: { mode: "session", gatewayUrl: "http://gw", agentId: "a_other", sessionId: "s_other" } }],
  ] as const)("refuses pane controls on incomplete or conflicting bindings %j", async (params, binding) => {
    const ui = fakeUi("busy");
    renderLane(ui, { mode: "session", target: "triage", ...params }, binding);
    expect(ui.ctx.backend.invoke).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Interrupt triage" })).toBeNull();
    expect(screen.queryByRole("group", { name: "Chat | Terminal" })).toBeNull();
  });

  it("withholds controls when a failed roster read retains the previous Gateway's members", () => {
    const ui = fakeUi("busy");
    Object.assign(ui.store.getSnapshot().errors, { members: "read failed" });
    renderLane(ui, { mode: "session", target: "triage" });
    expect(ui.ctx.backend.invoke).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Interrupt triage" })).toBeNull();
  });

  it("shows waiting only for the exact lane's live, answerable question", async () => {
    renderLane(fakeUi("busy"), { mode: "session", target: "triage" });
    const endpoint = agentTerminalEndpoint("triage", { gatewayUrl: "http://gw", agentId: "a_triage", sessionId: "s_triage" });
    const props: ComponentProps<typeof LaneQuestionStatus> = {
      endpointId: endpoint.endpointId,
      question: {
        id: "ask_1", type: "lens.ask_user", ownerKey: "lane-test", rowId: "question", mode: "interactive",
        host: { ownerLabel: "triage" }, payload: {
          agentName: "triage", resolution: null,
          set: { mode: "interactive", setId: "ask_1", expiresAt: null, questions: [] },
        },
      },
    };
    const question = render(<LaneQuestionStatus {...props} endpointId="another session" />);
    expect(screen.queryByRole("img", { name: /^waiting on you/ })).toBeNull();
    question.rerender(<LaneQuestionStatus {...props} />);
    expect(await screen.findByRole("img", { name: /^waiting on you/ })).toBeTruthy();
    act(() => setAskUserOutcome(askUserDraftKey("lane-test", "ask_1"), { status: "decline", answers: {}, at: Date.now() }));
    expect(screen.queryByRole("img", { name: /^waiting on you/ })).toBeNull();
  });

  it("follows the attached session's explicit delivery hold and clear notices", async () => {
    const { createNexusTerminalProvider } = await import("./terminalProvider");
    const endpoint = agentTerminalEndpoint("triage", { gatewayUrl: "http://gw", agentId: "a_triage", sessionId: "s_triage" });
    const notice = "\x1b]0;Nexus: bus message waiting: pausing while you type\x07\x1b]9;Nexus: bus message waiting: pausing while you type\x07";
    let emit!: (event: unknown) => void;
    const provider = createNexusTerminalProvider({
      backend: { invoke: vi.fn(async (verb: string) => {
        if (verb === "terminal_attach") emit?.({ attachId: "bound", kind: "output", chunk: btoa(notice) });
        return { attachId: "bound" };
      }) },
      events: { on: (_stream, handler) => { emit = handler; return () => {}; } },
    } as Parameters<typeof createNexusTerminalProvider>[0]);
    renderLane(fakeUi("busy"), { mode: "session", target: "triage" });
    const connection = await act(() => provider.connect(endpoint));
    expect(await screen.findByRole("img", { name: /^held/ })).toBeTruthy();
    const title = (text: string, attachId = "bound") => act(() => emit({ attachId, seq: 1, kind: "output", chunk: btoa(text) }));
    title("\x1b]0;Nexus\x07");
    title(notice, "other");
    expect(screen.queryByRole("img", { name: /^held/ })).toBeNull();
    title(notice);
    expect(await screen.findByRole("img", { name: /^held/ })).toBeTruthy();
    title("\x1b]0;Nexus\x07");
    expect(screen.getByRole("img", { name: /^working/ })).toBeTruthy();
    title(notice);
    act(() => { void connection.close(); });
    expect(screen.queryByRole("img", { name: /^held/ })).toBeNull();
  });

  it("offers no terminal for an agent that is not headed", async () => {
    renderLane(fakeUi("online", "acp"), { mode: "session", target: "triage" });
    await screen.findByRole("img", { name: /^idle/ });
    expect(screen.queryByRole("group", { name: "Chat | Terminal" })).toBeNull();
  });

  it("a channel declares its name and members", () => {
    const Framed = makeFramedConversation(fakeUi(), Chat);
    render(
      <SurfaceFrame frameKey="ch-1" placement="split" title="# Nexus" policy={() => ({ placement: "split", title: "# Nexus", handlers: {} })}>
        <Framed {...({ params: { mode: "thread", target: "Nexus" }, active: true, updateParams: () => {} } as unknown as SurfaceRenderProps)} />
      </SurfaceFrame>,
    );
    const row = document.querySelector<HTMLElement>("[data-surface-frame-row]")!;
    expect(within(row).getByText("Nexus")).toBeTruthy();
    expect(within(row).getByRole("button", { name: "Members (1)" })).toBeTruthy();
  });
});


it("keeps the selected terminal and can flip back to it during a proved Gateway outage", async () => {
  const ui = fakeUi();
  const online = ui.store.getSnapshot();
  let snapshot = online;
  const listeners = new Set<() => void>();
  ui.store.getSnapshot = () => snapshot;
  ui.store.subscribe = listener => { listeners.add(listener); return () => listeners.delete(listener); };
  renderLane(ui, {mode:"session", target:"triage", gatewayUrl:"http://gw", agentId:"a_triage", sessionId:"s_triage"});
  const switcher = await screen.findByRole("group", {name:"Chat | Terminal"});
  fireEvent.click(within(switcher).getByRole("button", {name:/^Terminal/}));
  const terminal = await screen.findByTestId("terminal-pane-stub");
  act(() => {
    snapshot = {...online, gatewayOffline:true, status:{...online.status!, connected:false, writeAuthenticated:false}};
    for (const listener of listeners) listener();
  });
  expect(screen.queryByTestId("terminal-pane-stub")).toBe(terminal);
  expect(screen.queryByRole("button", {name:"Interrupt triage"})).toBeNull();
  const offlineSwitcher = screen.getByRole("group", {name:"Chat | Terminal"});
  fireEvent.click(within(offlineSwitcher).getByRole("button", {name:"Chat"}));
  expect(screen.queryByTestId("terminal-pane-stub")).toBeNull();
  fireEvent.click(within(offlineSwitcher).getByRole("button", {name:/^Terminal/}));
  expect(await screen.findByTestId("terminal-pane-stub")).toBeTruthy();
});


it.each(["source", "viewer", "session"])("retires a held terminal on %s replacement", async change => {
  const ui = fakeUi();
  const online = ui.store.getSnapshot();
  let snapshot = online;
  let viewer = "original viewer";
  Object.defineProperty(ui.store, "cacheAuthority", {get:() => viewer});
  const listeners = new Set<() => void>();
  ui.store.getSnapshot = () => snapshot;
  ui.store.subscribe = listener => {listeners.add(listener); return () => listeners.delete(listener);};
  const params = {mode:"session", target:"triage", gatewayUrl:"http://gw", agentId:"a_triage", sessionId:"s_triage"};
  const Framed = makeFramedConversation(ui, Chat as never);
  const pane = (values: typeof params) => <SurfaceFrame frameKey="held-lane" placement="rail" title="triage" policy={() => ({placement:"rail",title:"triage",handlers:{}})}>
    <Framed {...({params:values,active:true,updateParams:()=>{}} as unknown as SurfaceRenderProps)} />
  </SurfaceFrame>;
  const view = render(pane(params));
  fireEvent.click(within(await screen.findByRole("group", {name:"Chat | Terminal"})).getByRole("button", {name:/^Terminal/}));
  await screen.findByTestId("terminal-pane-stub");
  act(() => {
    snapshot = {...online,gatewayOffline:true,status:{...online.status!,connected:false}};
    for (const listener of listeners) listener();
  });
  expect(screen.queryByTestId("terminal-pane-stub")).toBeTruthy();
  if (change === "session") view.rerender(pane({...params,sessionId:"s_replaced"}));
  else act(() => {
    if (change === "viewer") { viewer = "another viewer"; snapshot = {...snapshot}; }
    else snapshot = {...snapshot,status:{...snapshot.status!,gatewayUrl:"http://other"}};
    for (const listener of listeners) listener();
  });
  expect(screen.queryByTestId("terminal-pane-stub")).toBeNull();
  // Returning the original labels/scope must not resurrect the old selection.
  act(() => { viewer = "original viewer"; snapshot = {...online,gatewayOffline:true,status:{...online.status!,connected:false}}; for (const listener of listeners) listener(); });
  view.rerender(pane(params));
  expect(screen.queryByTestId("terminal-pane-stub")).toBeNull();
});


it("keeps an authenticated daemon terminal when stale-PID Gateway status clears the roster", async () => {
  const ui = fakeUi();
  const online = ui.store.getSnapshot();
  let snapshot = online;
  let viewer: string | null = "proved viewer";
  Object.defineProperty(ui.store, "cacheAuthority", {get:() => viewer});
  const listeners = new Set<() => void>();
  ui.store.getSnapshot = () => snapshot;
  ui.store.subscribe = listener => {listeners.add(listener); return () => listeners.delete(listener);};
  renderLane(ui, {mode:"session",target:"triage",gatewayUrl:"http://gw",agentId:"a_triage",sessionId:"s_triage"});
  fireEvent.click(within(await screen.findByRole("group", {name:"Chat | Terminal"})).getByRole("button", {name:/^Terminal/}));
  const terminal = await screen.findByTestId("terminal-pane-stub");
  act(() => {
    viewer = null;
    snapshot = {...online,gatewayOffline:false,status:{connected:false,configured:false},members:[]};
    for (const listener of listeners) listener();
  });
  expect(screen.queryByTestId("terminal-pane-stub")).toBe(terminal);
  expect(screen.queryByRole("button", {name:"Interrupt triage"})).toBeNull();
  await act(async () => { viewer = "proved viewer"; snapshot = online; for (const listener of listeners) listener(); });
  expect(screen.queryByTestId("terminal-pane-stub")).toBe(terminal);
});


it.each(["legacy pair, same source", "different offline source"])("review %s", async scenario => {
  const ui=fakeUi(); const initial=ui.store.getSnapshot(); let snap=initial; const listeners=new Set<()=>void>();
  ui.store.getSnapshot=()=>snap; ui.store.subscribe=f=>{listeners.add(f);return ()=>listeners.delete(f)};
  let viewer:string|null="viewer A"; Object.defineProperty(ui.store,"cacheAuthority",{get:()=>viewer});
  renderLane(ui,{mode:"session",target:"triage",agentId:"a_triage",sessionId:"s_triage",...(scenario==="different offline source"?{gatewayUrl:"http://gw"}:{})});
  fireEvent.click(within(await screen.findByRole("group",{name:"Chat | Terminal"})).getByRole("button",{name:/^Terminal/}));
  const old=await screen.findByTestId("terminal-pane-stub");
  act(()=>{viewer=null;snap={...initial,members:[],status:{configured:false,connected:false,offlineGatewayUrl:scenario==="different offline source"?"http://gw-b":"http://gw"}};for(const fn of listeners) fn()});
  if(scenario==="different offline source") expect(screen.queryByTestId("terminal-pane-stub")).toBeNull();
  else expect(screen.queryByTestId("terminal-pane-stub")).toBe(old);
});

it.each(["fresh capability", "explicit reselect"])("same-name session replacement requires %s", async scenario => {
  const ui = fakeUi();
  const initial = ui.store.getSnapshot();
  let snap = initial;
  const listeners = new Set<() => void>();
  ui.store.getSnapshot = () => snap;
  ui.store.subscribe = fn => {listeners.add(fn); return () => listeners.delete(fn);};
  ui.memberForAgent = () => snap.members[0] ?? null;
  let release!: () => void;
  const pending = new Promise<void>(r => { release = r; });
  vi.spyOn(ui.ctx.backend, "invoke").mockImplementation((async () => {
    const session = snap.members[0].sessionId;
    if (session === "s_new") await pending;
    return {runtimes:[runtime({runtimeId:session, ...(session === "s_new" && scenario === "fresh capability"
      ? {transport:"acp", capabilities:["prompt","observe"]} : {})})]};
  }) as typeof ui.ctx.backend.invoke);
  renderLane(ui, {mode:"session",target:"triage"});
  fireEvent.click(within(await screen.findByRole("group", {name:"Chat | Terminal"})).getByRole("button",{name:/^Terminal/}));
  expect(await screen.findByTestId("terminal-pane-stub")).toBeTruthy();
  const publish = (s: typeof initial) => { snap=s; for (const fn of listeners) fn(); };
  await act(async () => publish({...initial,members:[member({sessionId:"s_new"})]}));
  expect(screen.queryByTestId("terminal-pane-stub")).toBeNull();
  if (scenario === "fresh capability") {
    const offered = screen.queryByRole("button", {name:/^Terminal/});
    if (offered) fireEvent.click(offered);
    const premature = screen.queryByTestId("terminal-pane-stub")?.textContent ?? null;
    await act(async () => release());
    expect(premature).toBeNull();
  } else {
    await act(async () => release());
    await screen.findByRole("group",{name:"Chat | Terminal"});
    await act(async () => publish(initial));
    await screen.findByRole("group",{name:"Chat | Terminal"});
    expect(screen.queryByTestId("terminal-pane-stub")).toBeNull();
  }
});
