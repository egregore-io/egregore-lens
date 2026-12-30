// @vitest-environment jsdom
/**
 * The agent lane's header items (surface header revision 2, screens 6 and 7):
 * avatar, name with a details card (no attach), harness mark, state, and for
 * a HEADED agent a Chat | Terminal switch that flips the lane in place on the
 * existing openAgentTerminal endpoint. Disabled with a reason when offline.
 */
import "@/testing/composerItems";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { offersAgentTerminal, type NexusMember, type NexusRuntime } from "./model";
import { AgentAutoContinueToggle, buildLaneHeader, laneState, LaneDetailsCard, useLaneTerminalDoor } from "./laneHeader";
import { agentTerminalEndpoint } from "./terminalEndpoint";

afterEach(() => {
  cleanup();
  window.localStorage.removeItem("lens.terminalDoor.skipConfirm");
});

const member = (over: Partial<NexusMember> = {}): NexusMember => ({
  agentId: "a_coordinator",
  name: "coordinator",
  sessionId: "s_coordinator",
  agent: "claude",
  role: null,
  presence: "online",
  currentWork: null,
  ...over,
});

const runtime = (over: Partial<NexusRuntime> = {}): NexusRuntime => ({
  agentId: "a_coordinator",
  runtimeId: "s_coordinator",
  presence: "online",
  harness: "claude",
  transport: "pty",
  cwd: "/home/localuser/.nexus/agents/a_coordinator/sessions/s_coordinator",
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
    avatarSeed: "coordinator",
    model: "claude-fable-5-2",
    ...over,
  });
}

const item = (decl: ReturnType<typeof header>, id: string) => decl.items?.find((candidate) => candidate.id === id);

describe("the lane's terminal door (v23 A-056..A-063, B-117..B-121)", () => {
  it("retires the header Chat | Terminal toggle in favor of the composer monitor door", () => {
    expect(item(header(), "face")).toBeUndefined();
    expect(item(header({ runtime: runtime({ transport: "acp", capabilities: ["prompt", "observe"] }) }), "face")).toBeUndefined();
    expect(item(header({ runtime: null }), "face")).toBeUndefined();
  });

  it("shows a leading ← Chat button and '{agent} · Terminal' title when on the terminal face", () => {
    const setFace = vi.fn();
    const decl = header({ face: "terminal", setFace });
    expect(decl.identity?.title).toBe("coordinator · Terminal");
    expect(decl.identity?.leading).toBeTruthy();
  });

  it("uses the same endpoint as the existing Open terminal path", () => {
    expect(agentTerminalEndpoint("coordinator")).toEqual({
      providerId: "lens.plugins.nexus.terminal",
      endpointId: "coordinator",
      title: "coordinator",
      writable: true,
      resizePty: true,
    });
  });

  it("keeps the same exact endpoint on phones without input or resize authority", () => {
    const lane = { gatewayUrl: "http://gw", agentId: "a_coordinator", sessionId: "s_coordinator" };
    const desktop = agentTerminalEndpoint("coordinator", lane);
    document.documentElement.setAttribute("data-lens-phone", "");
    try {
      expect(agentTerminalEndpoint("coordinator", lane)).toEqual({ ...desktop, writable: false, resizePty: false });
    } finally {
      document.documentElement.removeAttribute("data-lens-phone");
    }
  });
});

describe("the lane's identity and state", () => {
  it("names the agent, draws its avatar, and links as @name", () => {
    const decl = header();
    expect(decl.identity?.title).toBe("coordinator");
    expect(decl.identity?.mark).toBeTruthy();
    expect(decl.link).toBe("@coordinator");
  });

  it("states: working, idle, waiting on you, offline", () => {
    expect(laneState(member({ presence: "busy" }), false).label).toBe("working");
    expect(laneState(member(), true).label).toBe("idle");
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

  it("rests on avatar and name: harness one step away in ⋯, state a quiet dot, centered [ >_ | inbox ] seat (v23 A-020, B-114)", () => {
    const decl = header();
    expect(item(decl, "harness")).toMatchObject({ fold: "always" });
    expect(item(decl, "state")).toMatchObject({ display: "icon" });
    expect(item(decl, "chat-tools")).toMatchObject({ kind: "center" });
  });

  // story 2 (main design "Sender ●"): the same state dot is the chat tab's
  // presence; only it is marked for the tab.
  it("marks its state dot, and only it, for the chat's tab", () => {
    const decl = header();
    expect(item(decl, "state")).toMatchObject({ tab: true });
    expect(decl.items.filter((entry) => entry.tab).map((entry) => entry.id)).toEqual(["state"]);
  });

  it("keys the header's inbox seat by the tile, so two tiles of one agent each get their own (gate 1 C1)", () => {
    const first = item(header({ inboxSlotKey: "surface-a" }), "chat-tools");
    const second = item(header({ inboxSlotKey: "surface-b" }), "chat-tools");
    const owner = (entry: typeof first) => {
      const rendered = render(<>{entry?.content}</>);
      const slot = rendered.container.querySelector(".nx-inbox-header-slot");
      const key = slot?.getAttribute("data-owner") ?? "";
      rendered.unmount();
      return key;
    };
    expect(owner(first)).toBe("surface-a");
    expect(owner(second)).toBe("surface-b");
  });

  it("omits working elapsed from header and offers interrupt only while working (v23 A-167)", () => {
    expect(item(header(), "interrupt")).toBeUndefined();
    const working = header({ member: member({ presence: "busy" }), workingSince: 0, now: 125_000 });
    expect(item(working, "state")).toMatchObject({ label: "working" });
    expect(item(working, "state")?.state).toBeUndefined();
    expect(item(working, "interrupt")).toMatchObject({ kind: "tool" });
  });
});

describe("the details card", () => {
  it("is details only: name, harness, state, session; no duplicate model/folder or attach (v23 A-163, A-166)", () => {
    render(<LaneDetailsCard name="coordinator" avatarSeed="coordinator" harness="Claude Code" headed state="working 2m"
      session="s_coordinator" />);
    const card = screen.getByTestId("nexus-lane-details");
    const text = card.textContent ?? "";
    expect(text).toContain("coordinator");
    expect(text).toContain("Claude Code");
    expect(text).toContain("headed");
    expect(text).toContain("s_coordinator");
    expect(text.toLowerCase()).not.toContain("attach");
    expect(within(card).getAllByRole("button", { name: /^Copy / })).toHaveLength(1);
    fireEvent.click(within(card).getByRole("button", { name: "Copy session" }));
  });

  it("auto-continue is one row, its label beside a styled switch (no 44px column, no native checkbox)", async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const setAutoContinueEnabled = vi.fn();
    const ui = { isAutoContinueEnabled: () => false, setAutoContinueEnabled } as unknown as NexusUi;
    render(<LaneDetailsCard name="coordinator" avatarSeed="coordinator" harness="Claude Code" headed state="idle"
      session="s_coordinator" autoApprove={<AgentAutoContinueToggle ui={ui} agentKey="coordinator" laneKey="lane" />} />);
    const toggle = screen.getByRole<HTMLInputElement>("switch", { name: "Auto-continue on API error" });
    const row = toggle.closest(".nx-auto-approve-label");
    expect(row).not.toBeNull();
    expect(row?.querySelector(".nx-agent-setting-text")?.textContent).toBe("Auto-continue on API error");
    expect(row?.querySelectorAll(".nx-auto-approve-label")).toHaveLength(0);
    fireEvent.click(toggle);
    expect(setAutoContinueEnabled).toHaveBeenCalledWith("coordinator", true, "lane");

    const css = fs.readFileSync(path.resolve(__dirname, "./nexus.css"), "utf8");
    const rule = /\.nx-auto-approve-label \{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(rule).toContain("display: flex");
    expect(rule).toContain("justify-content: space-between");
    expect(rule).not.toMatch(/\bwidth: 44px/);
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
    threads: [{ name: "Nexus", members: ["coordinator"], lastAt: null }],
    avatars: new Map(),
    errors: {},
  };
  return {
    store: { getSnapshot: () => snapshot, subscribe: () => () => {}, refresh: async () => {} },
    laneSourceCurrent: () => true,
    memberForAgent: (name: string) => (name === "coordinator" ? snapshot.members[0] : null),
    sessionLaneKey: (target: string) => target,
    sessionStream: { subscribe: () => () => {}, getSnapshot: () => ({ turnActive: false, rows: new Map() }) },
    interruptSession: vi.fn(async () => {}),
    ctx: {
      backend: { invoke: vi.fn(async () => ({ runtimes: [runtime({ presence, transport })] })) },
      fail: vi.fn(),
    },
  } as unknown as NexusUi;
}

function Chat() {
  const door = useLaneTerminalDoor();
  return (
    <div data-testid="chat-face">
      chat
      {door?.headed ? (
        <button
          type="button"
          data-testid="composer-monitor-door"
          disabled={Boolean(door.disabledReason)}
          title={door.disabledReason ?? door.label}
          onClick={door.openTerminal}
        >
          {door.label}
        </button>
      ) : null}
    </div>
  );
}

async function openTerminalThroughDoor() {
  const door = await screen.findByTestId("composer-monitor-door");
  fireEvent.click(door);
  const dialog = screen.queryByRole("dialog", { name: /Open .* terminal\?/i });
  if (dialog) {
    fireEvent.click(within(dialog).getByRole("button", { name: "Open terminal" }));
  }
}

function renderLane(ui: NexusUi, params: Record<string, unknown>, chatBinding?: SurfaceRenderProps["chatBinding"]) {
  const Framed = makeFramedConversation(ui, Chat as never);
  return render(
    <SurfaceFrame frameKey="lane-1" placement="rail" title="coordinator" policy={() => ({ placement: "rail", title: "coordinator", handlers: {} })}>
      <Framed {...({ params, chatBinding, active: true, updateParams: () => {} } as unknown as SurfaceRenderProps)} />
    </SurfaceFrame>,
  );
}

describe("the lane in its frame", () => {
  afterEach(() => resetSurfaceHeadersForTest());

  it("opens terminal through confirmation dialog, keeps chat mounted, and returns via ← Chat, Esc, or Detach", async () => {
    renderLane(fakeUi(), { mode: "session", target: "coordinator" });
    const door = await screen.findByTestId("composer-monitor-door");
    door.focus();
    fireEvent.click(door);
    const dialog = screen.getByRole("dialog", { name: "Open coordinator's terminal?" });
    // Cancel closes the dialog and restores focus without opening the terminal.
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByTestId("terminal-pane-stub")).toBeNull();

    // Opening with "Don't ask again" persists preference and mounts the terminal while keeping chat mounted.
    fireEvent.click(door);
    const secondDialog = screen.getByRole("dialog", { name: "Open coordinator's terminal?" });
    fireEvent.click(within(secondDialog).getByRole("checkbox", { name: /Don't ask again/i }));
    fireEvent.click(within(secondDialog).getByRole("button", { name: "Open terminal" }));
    expect((await screen.findByTestId("terminal-pane-stub")).textContent).toBe('session:["http://gw","a_coordinator","s_coordinator"]');
    expect(screen.getByTestId("chat-face").closest("[hidden]")).not.toBeNull();
    expect(screen.getAllByRole("button", { name: "Back to chat" }).length).toBeGreaterThanOrEqual(2);
    expect(screen.getByTestId("nexus-lane-terminal-clear")).toBeTruthy();

    // Scoped Esc inside the Monitor terminal frame returns to chat.
    const terminalFrame = screen.getByTestId("nexus-lane-terminal");
    fireEvent.keyDown(terminalFrame, { key: "Escape" });
    expect(screen.queryByTestId("terminal-pane-stub")).toBeNull();
    expect(screen.getByTestId("chat-face").closest("[hidden]")).toBeNull();

    // Next click skips confirmation because "Don't ask again" was saved.
    fireEvent.click(door);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(await screen.findByTestId("terminal-pane-stub")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /detach/i }));
    expect(screen.queryByTestId("terminal-pane-stub")).toBeNull();
    expect(screen.getByTestId("chat-face").closest("[hidden]")).toBeNull();
  });

  it("offers no terminal of an agent on this computer where Lens cannot open one, but that of a linked computer", async () => {
    const running = { transport: "pty", capabilities: ["prompt", "observe", "attach"], harness: "claude" };
    expect(offersAgentTerminal(running, false, { localAgentTerminals: false })).toBe(false);
    expect(offersAgentTerminal(running, true, { localAgentTerminals: false })).toBe(true);
    expect(offersAgentTerminal(running, false, {})).toBe(true);
    const ui = fakeUi();
    Object.assign(ui.store.getSnapshot().status!, { localAgentTerminals: false });
    renderLane(ui, { mode: "session", target: "coordinator" });
    await waitFor(() => expect(ui.ctx.backend.invoke).toHaveBeenCalled());
    await act(async () => undefined);
    expect(screen.queryByTestId("composer-monitor-door")).toBeNull();
  });

  it("does not return the Monitor to chat when Escape is pressed in a different pane", async () => {
    renderLane(fakeUi(), { mode: "session", target: "coordinator" });
    render(<button type="button">Another pane control</button>);
    await openTerminalThroughDoor();
    expect(await screen.findByTestId("terminal-pane-stub")).toBeTruthy();
    const other = screen.getByRole("button", { name: "Another pane control" });
    other.focus();
    fireEvent.keyDown(other, { key: "Escape" });
    expect(screen.queryByTestId("terminal-pane-stub")).not.toBeNull();
  });

  it("pins an unlinked pane's Interrupt to the displayed Gateway, agent and session", async () => {
    const ui = fakeUi("busy");
    renderLane(ui, { mode: "session", target: "coordinator" });
    const more = await screen.findByRole("button", { name: "More for coordinator" });
    expect(screen.queryByRole("button", { name: "Interrupt coordinator" })).toBeNull();
    fireEvent.keyDown(more, { key: "ArrowDown" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Interrupt coordinator" }));
    expect(ui.interruptSession).toHaveBeenCalledWith("coordinator", undefined, {
      gatewayUrl: "http://gw", agentId: "a_coordinator", sessionId: "s_coordinator",
    });
  });

  it.each([
    [{ gatewayUrl: "http://gw" }, undefined],
    [{ agentId: "a_coordinator" }, undefined],
    [{ me: "other" }, undefined],
    [{ gatewayUrl: "http://gw", agentId: "a_coordinator", sessionId: "s_coordinator" },
      { resolverId: "lens.nexus.conversation", target: { mode: "session", target: "coordinator", gatewayUrl: "http://other", agentId: "a_coordinator", sessionId: "s_coordinator" } }],
    [{}, { resolverId: "lens.nexus.conversation", target: { mode: "session", target: "coordinator", agentId: "a_other" } }],
    [{ gatewayUrl: "http://other", agentId: "a_coordinator", sessionId: "s_coordinator" }, undefined],
    [{}, { resolverId: "lens.nexus.conversation", target: { mode: "session", gatewayUrl: "http://gw", agentId: "a_other", sessionId: "s_other" } }],
  ] as const)("refuses pane controls on incomplete or conflicting bindings %j", async (params, binding) => {
    const ui = fakeUi("busy");
    renderLane(ui, { mode: "session", target: "coordinator", ...params }, binding);
    expect(ui.ctx.backend.invoke).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Interrupt coordinator" })).toBeNull();
    expect(screen.queryByTestId("composer-monitor-door")).toBeNull();
  });

  it("withholds controls when a failed roster read retains the previous Gateway's members", () => {
    const ui = fakeUi("busy");
    Object.assign(ui.store.getSnapshot().errors, { members: "read failed" });
    renderLane(ui, { mode: "session", target: "coordinator" });
    expect(ui.ctx.backend.invoke).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Interrupt coordinator" })).toBeNull();
  });

  it("shows waiting only for the exact lane's live, answerable question", async () => {
    renderLane(fakeUi("busy"), { mode: "session", target: "coordinator" });
    const endpoint = agentTerminalEndpoint("coordinator", { gatewayUrl: "http://gw", agentId: "a_coordinator", sessionId: "s_coordinator" });
    const props: ComponentProps<typeof LaneQuestionStatus> = {
      endpointId: endpoint.endpointId,
      question: {
        id: "ask_1", type: "lens.ask_user", ownerKey: "lane-test", rowId: "question", mode: "interactive",
        host: { ownerLabel: "coordinator" }, payload: {
          agentName: "coordinator", resolution: null,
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
    const endpoint = agentTerminalEndpoint("coordinator", { gatewayUrl: "http://gw", agentId: "a_coordinator", sessionId: "s_coordinator" });
    const notice = "\x1b]0;Nexus: bus message waiting: pausing while you type\x07\x1b]9;Nexus: bus message waiting: pausing while you type\x07";
    let emit!: (event: unknown) => void;
    const provider = createNexusTerminalProvider({
      backend: { invoke: vi.fn(async (verb: string) => {
        if (verb === "terminal_attach") emit?.({ attachId: "bound", kind: "output", chunk: btoa(notice) });
        return { attachId: "bound" };
      }) },
      events: { on: (_stream, handler) => { emit = handler; return () => {}; } },
    } as Parameters<typeof createNexusTerminalProvider>[0]);
    renderLane(fakeUi("busy"), { mode: "session", target: "coordinator" });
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
    renderLane(fakeUi("online", "acp"), { mode: "session", target: "coordinator" });
    await screen.findByRole("img", { name: /^idle/ });
    expect(screen.queryByTestId("composer-monitor-door")).toBeNull();
  });

  it("a channel declares its name and folds Members into ⋯ (v23 B-130)", () => {
    const Framed = makeFramedConversation(fakeUi(), Chat);
    render(
      <SurfaceFrame frameKey="ch-1" placement="split" title="# Nexus" policy={() => ({ placement: "split", title: "# Nexus", handlers: {} })}>
        <Framed {...({ params: { mode: "thread", target: "Nexus" }, active: true, updateParams: () => {} } as unknown as SurfaceRenderProps)} />
      </SurfaceFrame>,
    );
    const row = document.querySelector<HTMLElement>("[data-surface-frame-row]")!;
    expect(within(row).getByText("Nexus")).toBeTruthy();
    expect(within(row).queryByRole("button", { name: "Members (1)" })).toBeNull();
    const more = within(row).getByRole("button", { name: /More for Nexus/i });
    fireEvent.keyDown(more, { key: "ArrowDown" });
    expect(screen.getByRole("menuitem", { name: "Members" })).toBeTruthy();
  });
});


it("keeps the selected terminal and can flip back to it during a proved Gateway outage", async () => {
  const ui = fakeUi();
  const online = ui.store.getSnapshot();
  let snapshot = online;
  const listeners = new Set<() => void>();
  ui.store.getSnapshot = () => snapshot;
  ui.store.subscribe = listener => { listeners.add(listener); return () => listeners.delete(listener); };
  renderLane(ui, {mode:"session", target:"coordinator", gatewayUrl:"http://gw", agentId:"a_coordinator", sessionId:"s_coordinator"});
  await openTerminalThroughDoor();
  const terminal = await screen.findByTestId("terminal-pane-stub");
  act(() => {
    snapshot = {...online, gatewayOffline:true, status:{...online.status!, connected:false, writeAuthenticated:false}};
    for (const listener of listeners) listener();
  });
  expect(screen.queryByTestId("terminal-pane-stub")).toBe(terminal);
  expect(screen.queryByRole("button", {name:"Interrupt coordinator"})).toBeNull();
  fireEvent.click(screen.getAllByRole("button", { name: "Back to chat" })[0]!);
  expect(screen.queryByTestId("terminal-pane-stub")).toBeNull();
  await openTerminalThroughDoor();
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
  const params = {mode:"session", target:"coordinator", gatewayUrl:"http://gw", agentId:"a_coordinator", sessionId:"s_coordinator"};
  const Framed = makeFramedConversation(ui, Chat as never);
  const pane = (values: typeof params) => <SurfaceFrame frameKey="held-lane" placement="rail" title="coordinator" policy={() => ({placement:"rail",title:"coordinator",handlers:{}})}>
    <Framed {...({params:values,active:true,updateParams:()=>{}} as unknown as SurfaceRenderProps)} />
  </SurfaceFrame>;
  const view = render(pane(params));
  await openTerminalThroughDoor();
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


it("revokes an open terminal confirmation when its lane is retargeted, and never opens the new lane's terminal", async () => {
  const ui = fakeUi();
  const params = {mode:"session", target:"coordinator", gatewayUrl:"http://gw", agentId:"a_coordinator", sessionId:"s_coordinator"};
  const Framed = makeFramedConversation(ui, Chat as never);
  const pane = (values: typeof params) => <SurfaceFrame frameKey="confirm-lane" placement="rail" title="coordinator" policy={() => ({placement:"rail",title:"coordinator",handlers:{}})}>
    <Framed {...({params:values,active:true,updateParams:()=>{}} as unknown as SurfaceRenderProps)} />
  </SurfaceFrame>;
  const view = render(pane(params));
  fireEvent.click(await screen.findByTestId("composer-monitor-door"));
  expect(screen.getByRole("dialog", { name: "Open coordinator's terminal?" })).toBeTruthy();
  // The lane moves to another session while the confirmation is open.
  view.rerender(pane({...params, sessionId:"s_replaced"}));
  expect(screen.queryByRole("dialog", { name: "Open coordinator's terminal?" })).toBeNull();
  expect(screen.queryByTestId("terminal-pane-stub")).toBeNull();
  // Back on the original labels, the old confirmation does not come back or attach.
  view.rerender(pane(params));
  expect(screen.queryByRole("dialog", { name: "Open coordinator's terminal?" })).toBeNull();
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
  renderLane(ui, {mode:"session",target:"coordinator",gatewayUrl:"http://gw",agentId:"a_coordinator",sessionId:"s_coordinator"});
  await openTerminalThroughDoor();
  const terminal = await screen.findByTestId("terminal-pane-stub");
  act(() => {
    viewer = null;
    snapshot = {...online,gatewayOffline:false,status:{connected:false,configured:false},members:[]};
    for (const listener of listeners) listener();
  });
  expect(screen.queryByTestId("terminal-pane-stub")).toBe(terminal);
  expect(screen.queryByRole("button", {name:"Interrupt coordinator"})).toBeNull();
  await act(async () => { viewer = "proved viewer"; snapshot = online; for (const listener of listeners) listener(); });
  expect(screen.queryByTestId("terminal-pane-stub")).toBe(terminal);
});


it.each(["legacy pair, same source", "different offline source"])("review %s", async scenario => {
  const ui=fakeUi(); const initial=ui.store.getSnapshot(); let snap=initial; const listeners=new Set<()=>void>();
  ui.store.getSnapshot=()=>snap; ui.store.subscribe=f=>{listeners.add(f);return ()=>listeners.delete(f)};
  let viewer:string|null="viewer A"; Object.defineProperty(ui.store,"cacheAuthority",{get:()=>viewer});
  renderLane(ui,{mode:"session",target:"coordinator",agentId:"a_coordinator",sessionId:"s_coordinator",...(scenario==="different offline source"?{gatewayUrl:"http://gw"}:{})});
  await openTerminalThroughDoor();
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
  renderLane(ui, {mode:"session",target:"coordinator"});
  await openTerminalThroughDoor();
  expect(await screen.findByTestId("terminal-pane-stub")).toBeTruthy();
  const publish = (s: typeof initial) => { snap=s; for (const fn of listeners) fn(); };
  await act(async () => publish({...initial,members:[member({sessionId:"s_new"})]}));
  expect(screen.queryByTestId("terminal-pane-stub")).toBeNull();
  if (scenario === "fresh capability") {
    const offered = screen.queryByTestId("composer-monitor-door");
    if (offered) fireEvent.click(offered);
    const premature = screen.queryByTestId("terminal-pane-stub")?.textContent ?? null;
    await act(async () => release());
    expect(premature).toBeNull();
  } else {
    await act(async () => release());
    await screen.findByTestId("composer-monitor-door");
    await act(async () => publish(initial));
    await screen.findByTestId("composer-monitor-door");
    expect(screen.queryByTestId("terminal-pane-stub")).toBeNull();
  }
});

it("keeps approval settings out of the header", () => {
  const base = {
    member: member(),
    runtime: runtime(),
    turnActive: false,
    face: "chat" as const,
    setFace: () => {},
    onInterrupt: () => {},
    avatarSeed: "coordinator",
  };
  expect(buildLaneHeader(base).items.some(item => item.id === "auto-approve")).toBe(false);
});

it("exposes Restart/Stop/Resume/Kill in chat header overflow only for authorized operators", () => {
  const onRestart = vi.fn();
  const onStop = vi.fn();
  const onResume = vi.fn();
  const onKill = vi.fn();
  const base = {
    member: member({ name: "Implementer", agent: "codex" }),
    runtime: runtime(),
    turnActive: false,
    face: "chat" as const,
    setFace: () => {},
    onInterrupt: () => {},
    avatarSeed: "implementer",
  };

  // Unauthorized / non-operator (no lifecycleActions): never offered.
  const unauthorized = buildLaneHeader(base);
  for (const id of ["restart-agent", "stop-agent", "resume-agent", "kill-agent"]) {
    expect(unauthorized.items.find((item) => item.id === id)).toBeUndefined();
  }

  // Authorized operator on live Codex agent: Restart, Stop, Kill in overflow (`fold: "always"`).
  const liveHeader = buildLaneHeader({
    ...base,
    lifecycleActions: {
      canRestart: true,
      canStop: true,
      canResume: false,
      canKill: true,
      onRestart,
      onStop,
      onResume,
      onKill,
    },
  } as Parameters<typeof buildLaneHeader>[0]);
  const restartItem = liveHeader.items.find((item) => item.id === "restart-agent");
  const stopItem = liveHeader.items.find((item) => item.id === "stop-agent");
  const killItem = liveHeader.items.find((item) => item.id === "kill-agent");
  expect(restartItem).toMatchObject({ label: "Restart agent", fold: "always" });
  expect(stopItem).toMatchObject({ label: "Stop agent", fold: "always" });
  expect(killItem).toMatchObject({ label: "Kill runtime", fold: "always" });
  expect(liveHeader.items.find((item) => item.id === "resume-agent")).toBeUndefined();

  restartItem?.onSelect?.();
  stopItem?.onSelect?.();
  killItem?.onSelect?.();
  expect(onRestart).toHaveBeenCalledTimes(1);
  expect(onStop).toHaveBeenCalledTimes(1);
  expect(onKill).toHaveBeenCalledTimes(1);

  // Authorized operator on stopped agent: Resume in overflow, Restart/Stop omitted.
  const stoppedHeader = buildLaneHeader({
    ...base,
    lifecycleActions: {
      canRestart: false,
      canStop: false,
      canResume: true,
      canKill: false,
      onRestart,
      onStop,
      onResume,
      onKill,
    },
  } as Parameters<typeof buildLaneHeader>[0]);
  const resumeItem = stoppedHeader.items.find((item) => item.id === "resume-agent");
  expect(resumeItem).toMatchObject({ label: "Resume agent", fold: "always" });
  expect(stoppedHeader.items.find((item) => item.id === "restart-agent")).toBeUndefined();
  expect(stoppedHeader.items.find((item) => item.id === "stop-agent")).toBeUndefined();
  resumeItem?.onSelect?.();
  expect(onResume).toHaveBeenCalledTimes(1);
});

it("keeps an open LaneTerminal mounted while stopped with a Resume button, shows Resuming…, and re-attaches when live", async () => {
  const listeners = new Set<() => void>();
  const runAgentLifecycleAction = vi.fn(async () => {});
  let snapshot = {
    status: { connected: true, configured: true, gatewayUrl: "http://gw", agentLifecycleAuthorized: true },
    members: [member({ presence: "online" })],
    runtimes: [runtime({ presence: "online", transport: "pty" })],
    threads: [{ name: "Nexus", members: ["coordinator"], lastAt: null }],
    avatars: new Map(),
    errors: {},
  };
  const emit = (next: typeof snapshot) => {
    snapshot = next;
    for (const listener of listeners) listener();
  };
  const ui = {
    store: {
      getSnapshot: () => snapshot,
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      refresh: async () => {},
    },
    laneSourceCurrent: () => true,
    memberForAgent: (name: string) => (name === "coordinator" ? snapshot.members[0] : null),
    sessionLaneKey: (target: string) => target,
    sessionStream: { subscribe: () => () => {}, getSnapshot: () => ({ turnActive: false, rows: new Map() }) },
    interruptSession: vi.fn(async () => {}),
    runAgentLifecycleAction,
    ctx: {
      backend: { invoke: vi.fn(async () => ({ runtimes: snapshot.runtimes })) },
      fail: vi.fn(),
    },
  } as unknown as NexusUi;

  renderLane(ui, { mode: "session", target: "coordinator" });
  await openTerminalThroughDoor();
  expect(await screen.findByTestId("terminal-pane-stub")).toBeTruthy();

  // Stopping keeps the open terminal frame, shows Stopped + Resume (never "Shell ended.").
  act(() => {
    emit({
      ...snapshot,
      members: [member({ presence: "offline" })],
      runtimes: [{
        ...runtime({ presence: "offline", transport: "pty" }),
        active: false,
        stoppedAt: 1000,
        supervisionReport: { state: "disabled", reason: "operator_stop" },
      }],
    });
  });
  const stoppedBanner = await screen.findByTestId("nexus-lane-terminal-stopped");
  expect(stoppedBanner.textContent).toContain("Stopped");
  expect(screen.queryByTestId("terminal-pane-stub")).toBeNull();
  const resumeBtn = within(stoppedBanner).getByTestId("nexus-lane-terminal-resume");
  fireEvent.click(resumeBtn);
  expect(runAgentLifecycleAction).toHaveBeenCalledTimes(1);
  expect(runAgentLifecycleAction).toHaveBeenCalledWith(expect.objectContaining({ name: "coordinator" }), "resume");

  // Starting state displays Resuming… instead of Stopped or Shell ended.
  act(() => {
    emit({
      ...snapshot,
      members: [member({ presence: "starting" })],
      runtimes: [{
        ...runtime({ presence: "starting", transport: "pty" }),
        active: true,
        stoppedAt: null,
      }],
    });
  });
  expect((await screen.findByTestId("nexus-lane-terminal-starting")).textContent).toContain("Resuming…");

  // Returning live automatically re-mounts the terminal pane.
  act(() => {
    emit({
      ...snapshot,
      members: [member({ presence: "online" })],
      runtimes: [{
        ...runtime({ presence: "online", transport: "pty" }),
        active: true,
        stoppedAt: null,
      }],
    });
  });
  expect(await screen.findByTestId("terminal-pane-stub")).toBeTruthy();
});
