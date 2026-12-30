// @vitest-environment jsdom
import { Profiler } from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PluginContext } from "../plugin-api";
import { NexusStore, type NexusSnapshot } from "../store";
import type { NexusUi } from "../runtime";
import {
  bindSettingsLinkOpener,
} from "@/ui/features/app-pages/settings/settingsLinks";
import {
  consumePendingMachinesSettingsIntent,
  NEXUS_MACHINES_SETTINGS_PAGE_ID,
} from "../nexusSettingsCommands";
import { makeRailSection } from "./RailSection";
import * as laneAttention from "../laneAttention";
import { NexusSessionStreamStore } from "../sessionStreamStore";

const { agentAttentionEndpoint, reportLaneAttention } = laneAttention;

afterEach(cleanup);

const snapshot: NexusSnapshot = {
  status: { configured: true, connected: true },
  threads: [{ name: "egregore-lens", members: ["watcher"], lastAt: 100 }],
  members: [
    {
      agentId: "agent-drafter",
      name: "drafter",
      sessionId: "s_drafter0001",
      agent: "codex",
      role: "review",
      presence: "online",
      currentWork: null,
    },
  ],
  runtimes: [],
  avatars: new Map(),
  conversationRevisions: {},
  errors: {},
  loading: false,
};

function makeUi(overrides: Partial<NexusUi> = {}) {
  const openAgentSession = vi.fn();
  const refresh = vi.fn();
  const ui = {
    store: {
      getSnapshot: () => snapshot,
      subscribe: () => () => {},
      refresh,
    },
    ctx: {
      storage: {
        get: (_key: string, fallback: unknown) => fallback,
        set: vi.fn(),
      },
      fail: vi.fn(),
    },
    onArchiveChange: () => () => {},
    archivedThreadNames: () => new Set<string>(),
    openConversation: vi.fn(),
    captureThread: vi.fn(() => ({ isCurrent: () => true })),
    openAgentSession,
    ...overrides,
  } as unknown as NexusUi & {
    openAgentSession: ReturnType<typeof vi.fn>;
    store: { refresh: ReturnType<typeof vi.fn> };
  };
  return { ui, openAgentSession, refresh };
}

describe("Nexus workspace contributions", () => {
  it("stops waiting for an unproved roster on a disconnected Gateway after startup", () => {
    const disconnected = { ...snapshot, members: [], status: { configured: true, connected: false } };
    const renderRail = (state: NexusSnapshot) => {
      const { ui } = makeUi();
      ui.store.getSnapshot = () => state;
      const Rail = makeRailSection(ui);
      return render(<Rail params={{ workspaceSection: "agents" }} />);
    };
    const starting = renderRail({ ...disconnected, localStarting: true });
    expect(screen.getByLabelText("Loading agents")).toBeTruthy();
    starting.unmount();
    const view = renderRail(disconnected);
    expect(screen.queryByLabelText("Loading agents")).toBeNull();
    expect(view.container.querySelector("[data-lens-opening-pending]")).toBeNull();
    expect(screen.getByText("Agents unavailable.")).toBeTruthy();
  });

  it.each([
    ["people", "delayed"],
    ["agents", "delayed"],
    ["agents", "empty"],
    ["people", "never"],
    ["agents", "never"],
  ])("waits for the %s roster when Gateway is %s", async (workspaceSection, response) => {
    vi.useFakeTimers();
    const ctx = {
      ...makeUi().ui.ctx,
      manifest: { id: "lens.nexus" },
      backend: {
        invoke: async (verb: string) => {
          if (verb === "status") return { ...snapshot.status, gatewayUrl: `http://${workspaceSection}-${response}.test` };
          if (verb === "members") {
            await new Promise<void>((resolve) => {
              if (response !== "never") setTimeout(resolve, 15_000);
            });
            return { members: response === "empty" ? [] : snapshot.members };
          }
          return { threads: [], runtimes: [] };
        },
      },
      events: { on: () => Object.assign(() => {}, { ready: Promise.resolve() }) },
    } as unknown as PluginContext;
    const store = new NexusStore(ctx);
    try {
      const Rail = makeRailSection(makeUi({ store }).ui);
      const { container } = render(<Rail params={{ workspaceSection }} />);
      await act(async () => { await vi.advanceTimersByTimeAsync(response === "never" ? 60_000 : 14_999); });
      expect(screen.getByLabelText("Loading agents")).toBeTruthy();
      expect(container.querySelector("[data-lens-opening-pending]")).toBeTruthy();
      expect(screen.queryByText(/Your agents will be here/)).toBeNull();
      if (response === "never") return;
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      expect(screen.queryByLabelText("Loading agents")).toBeNull();
      expect(container.querySelector("[data-lens-opening-pending]")).toBeNull();
      if (response === "empty") expect(screen.getByText(/Your agents will be here/)).toBeTruthy();
      else expect(screen.getByRole("button", { name: /drafter/ })).toBeTruthy();
    } finally {
      cleanup();
      store.dispose();
      vi.useRealTimers();
    }
  });

  it("keeps agent and channel views independent with the same exact open targets", () => {
    const subscribeAgentLifecycle = vi.fn(() => () => {});
    const onArchiveChange = vi.fn(() => () => {});
    const { ui, openAgentSession } = makeUi({ subscribeAgentLifecycle, onArchiveChange });
    const gatewayUrl = "http://nexus.test";
    vi.spyOn(ui.store, "getSnapshot").mockReturnValue({
      ...snapshot,
      status: { ...snapshot.status!, gatewayUrl },
      members: [{ ...snapshot.members[0], jobRole: "Design" }],
    });
    const Rail = makeRailSection(ui);
    render(<>
      <section aria-label="Workspace agents"><Rail params={{ workspaceSection: "agents" }} /></section>
      <section aria-label="Workspace channels"><Rail params={{ workspaceSection: "channels" }} /></section>
    </>);
    const agents = within(screen.getByLabelText("Workspace agents"));
    const channels = within(screen.getByLabelText("Workspace channels"));
    expect(agents.queryByText("egregore-lens")).toBeNull();
    expect(channels.queryByText("drafter")).toBeNull();
    expect(agents.getByText("Design")).toBeTruthy();
    expect(agents.getByLabelText("More agent actions")).toBeTruthy();
    expect(channels.getByLabelText("More channel actions")).toBeTruthy();
    expect(screen.queryByText("global")).toBeNull();
    expect(screen.queryByLabelText("New agent")).toBeNull();
    expect(screen.queryByLabelText("New channel")).toBeNull();
    expect(subscribeAgentLifecycle).toHaveBeenCalledTimes(1);
    expect(onArchiveChange).toHaveBeenCalledTimes(1);
    fireEvent.click(agents.getByRole("button", { name: /drafter/ }));
    expect(openAgentSession).toHaveBeenCalledWith("drafter", {
      agentId: "agent-drafter", sessionId: "s_drafter0001", gatewayUrl,
    });
    fireEvent.click(channels.getByRole("button", { name: /egregore-lens/ }));
    expect(ui.openConversation).toHaveBeenCalledWith("thread", "egregore-lens");
  });

  it.each(["agents", "people"])("seats agents by window height in the %s list: the open one, the waiting one, then those last talked to", (workspaceSection) => {
    const { ui, openAgentSession } = makeUi();
    const saved = new Map<string, unknown>([["rail-talked-to", ["a-hana", "a-gone", "a-gus"]]]);
    Object.assign(ui.ctx.storage, {
      get: (key: string, fallback: unknown) => saved.get(key) ?? fallback,
      set: (key: string, value: unknown) => saved.set(key, value),
    });
    const gatewayUrl = "http://nexus.test";
    const names = ["anna", "ben", "cleo", "dora", "emil", "fay", "gus", "hana", "ivo"];
    const members = names.map(name => ({ ...snapshot.members[0], agentId: `a-${name}`, sessionId: `s-${name}`, name,
      presence: name === "anna" ? "offline" : "online" }));
    vi.spyOn(ui.store, "getSnapshot").mockReturnValue({
      ...snapshot, status: { ...snapshot.status!, gatewayUrl }, members,
    });
    const height = window.innerHeight;
    const waiting = reportLaneAttention(agentAttentionEndpoint(gatewayUrl, members[8])!, "waiting", 1);
    try {
      const Rail = makeRailSection(ui);
      const view = render(<Rail params={{ workspaceSection, activeMode: "session", activeTarget: "emil",
        activeAgentId: "a-emil", activeSessionId: "s-emil" }} />);
      const seatsAt = (px: number) => {
        act(() => {
          window.innerHeight = px;
          window.dispatchEvent(new Event("resize"));
        });
        return [...view.container.querySelectorAll(".nx-sess-title-name")].map(name => name.textContent);
      };
      const more = () => screen.queryByRole("button", { name: /^All agents, / })?.textContent;
      expect(seatsAt(768)).toEqual(["ben", "emil", "gus", "hana", "ivo"]);
      expect(more()).toContain("+4");
      expect(seatsAt(400)).toEqual(["emil", "hana", "ivo"]);
      // Room for everyone online; the one offline waits in All agents.
      expect(seatsAt(1080)).toEqual(["ben", "cleo", "dora", "emil", "fay", "gus", "hana", "ivo"]);
      expect(more()).toContain("+1");
      expect(view.container.querySelector('[aria-current="page"]')?.textContent).toContain("emil");
      expect(view.container.querySelectorAll(".nx-agent-waiting-dot")).toHaveLength(1);
      expect(screen.getByText("Question")).toBeTruthy();
      expect(saved.get("rail-talked-to")).toEqual(["a-emil", "a-hana", "a-gone", "a-gus"]);
      fireEvent.click(view.container.querySelector(".nx-sess-open")!);
      expect(openAgentSession).toHaveBeenCalledWith("ben", { agentId: "a-ben", sessionId: "s-ben", gatewayUrl });
    } finally {
      act(() => waiting());
      window.innerHeight = height;
    }
  });

  it("keeps pinned agents first in the chosen order, offline too, and remembers them", () => {
    const { ui } = makeUi();
    const saved = new Map<string, unknown>([["rail-pinned-agents", ["a-hana", "a-gone", "a-ben"]]]);
    Object.assign(ui.ctx.storage, {
      get: (key: string, fallback: unknown) => saved.get(key) ?? fallback,
      set: (key: string, value: unknown) => saved.set(key, value),
    });
    const members = ["anna", "ben", "cleo", "dora", "emil", "fay", "gus", "hana"].map(name => ({
      ...snapshot.members[0], agentId: `a-${name}`, sessionId: `s-${name}`, name,
      presence: name === "hana" ? "offline" : "online",
    }));
    vi.spyOn(ui.store, "getSnapshot").mockReturnValue({ ...snapshot, members });
    const Rail = makeRailSection(ui);
    const { container } = render(<Rail params={{ workspaceSection: "agents" }} />);
    const names = () => [...container.querySelectorAll(".nx-sess-title-name")].map(name => name.textContent);
    const row = (name: string) => screen.getByText(name).closest<HTMLElement>(".nx-sess-row")!;
    expect(names()).toEqual(["hana", "ben", "anna", "cleo", "dora"]);
    fireEvent.click(within(row("dora")).getByRole("button", { name: "Pin to the top" }));
    expect(names()).toEqual(["hana", "ben", "dora", "anna", "cleo"]);
    expect(saved.get("rail-pinned-agents")).toEqual(["a-hana", "a-gone", "a-ben", "a-dora"]);

    const carried = new Map<string, string>();
    const dataTransfer = {
      setData: (type: string, value: string) => carried.set(type, value),
      getData: (type: string) => carried.get(type) ?? "",
      get types() { return [...carried.keys()]; },
    };
    fireEvent.dragStart(row("dora"), { dataTransfer });
    fireEvent.drop(row("hana"), { dataTransfer });
    expect(names()).toEqual(["dora", "hana", "ben", "anna", "cleo"]);
    fireEvent.click(within(row("hana")).getByRole("button", { name: "Unpin" }));
    expect(names()).toEqual(["dora", "ben", "anna", "cleo", "emil"]);
    expect(saved.get("rail-pinned-agents")).toEqual(["a-dora", "a-gone", "a-ben"]);
  });

  it("shows an agent's state as the colour of its face and logo", () => {
    const { ui } = makeUi();
    const agent = (name: string, presence: string) => ({
      ...snapshot.members[0], agentId: `a-${name}`, sessionId: `s-${name}`, name, presence,
    });
    vi.spyOn(ui.store, "getSnapshot").mockReturnValue({
      ...snapshot, members: [agent("rests", "online"), agent("works", "busy"), agent("away", "offline")],
    });
    const Rail = makeRailSection(ui);
    const { container } = render(<Rail params={{ workspaceSection: "agents" }} />);
    fireEvent.click(screen.getByRole("button", { name: "All agents, 1 more" }));
    expect([...container.querySelectorAll("[data-vigor]")].map(face => face.getAttribute("data-vigor")))
      .toEqual(["rest", "vivid", "off"]);
    expect(container.querySelectorAll(".nx-rail-harness [data-harness]")).toHaveLength(3);
  });

  it.each(["full", "compact"])("keeps a single harness badge on the %s avatar online and offline", (layout) => {
    const { ui } = makeUi();
    vi.spyOn(ui.store, "getSnapshot").mockReturnValue({
      ...snapshot,
      members: [
        snapshot.members[0],
        { ...snapshot.members[0], agentId: "a2", sessionId: "s2", name: "scribe", agent: "antigravity", presence: "busy" },
        { ...snapshot.members[0], agentId: "a3", sessionId: "s3", name: "sue", agent: "claude", presence: "offline" },
        { ...snapshot.members[0], agentId: "a5", sessionId: "", name: "legacy", agent: "other", kind: "local.agent", tier: "admin", presence: "offline" },
        { ...snapshot.members[0], agentId: "a6", sessionId: "s6", name: "daemon", agent: "other" },
        { ...snapshot.members[0], agentId: "a7", sessionId: "s7", name: "visitor", kind: "remote.human" },
        { ...snapshot.members[0], agentId: "a8", sessionId: "s8", name: "helper", kind: "local.app" },
        { ...snapshot.members[0], agentId: "a4", sessionId: "s4", name: "assessor", agent: "human" },
      ],
    });
    const Rail = makeRailSection(ui);
    const { container } = render(layout === "compact" ? <Rail params={{ workspaceSection: "agents" }} /> : <Rail />);
    if (layout === "compact") fireEvent.click(screen.getByRole("button", { name: /^All agents, / }));
    expect(container.querySelector(".nx-sess-title :is(.nx-av-mark, [data-harness])")).toBeNull();
    const drafter = screen.getByRole("button", { name: /drafter/ });
    expect(drafter.querySelectorAll('[data-harness]')).toHaveLength(1);
    expect(drafter.querySelector('.nx-agent-ident-wrap .nx-av-mark[data-presence="on"] [data-harness="codex"]')).toBeTruthy();
    expect(drafter.getAttribute("aria-description")).toBe("Codex · Online");
    const antigravityRow = screen.getByRole("button", { name: /scribe/ });
    expect(antigravityRow.querySelector('.nx-av-mark[data-presence="busy"] [data-harness="agy"]')).toBeTruthy();
    expect(antigravityRow.getAttribute("aria-description")).toBe("Antigravity · Working");
    const sue = screen.getByRole("button", { name: /sue/ });
    expect(sue.querySelectorAll("[data-harness]")).toHaveLength(1);
    expect(sue.querySelector('.nx-agent-ident-wrap .nx-rail-harness[data-presence="off"] [data-harness="claude"]')).toBeTruthy();
    expect(sue.getAttribute("aria-description")).toBe("Claude Code · Offline");
    expect(screen.queryByRole("button", { name: /^(legacy|daemon|visitor|helper|assessor)/ })).toBeNull();
  });

  it("bounds the local roster and allows expansion without changing the full Nexus rail", () => {
    const { ui } = makeUi();
    vi.spyOn(ui.store, "getSnapshot").mockReturnValue({
      ...snapshot,
      members: Array.from({ length: 9 }, (_, i) => ({
        ...snapshot.members[0], name: "agent" + i, agentId: "id" + i, sessionId: "session" + i,
      })),
    });
    const Rail = makeRailSection(ui);
    const { rerender } = render(<Rail params={{ workspaceSection: "agents" }} />);
    // Seats for a 768 px window, then everyone on request.
    expect(screen.getAllByText(/^agent[0-9]/)).toHaveLength(5);
    expect(screen.queryByRole("searchbox", { name: "Search agents" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "All agents, 4 more" }));
    expect(screen.getAllByText(/^agent[0-9]/)).toHaveLength(9);
    expect(screen.getByRole("button", { name: "Manage agents" })).toBeTruthy();
    // Search filters the whole roster.
    fireEvent.change(screen.getByRole("searchbox", { name: "Search agents" }), { target: { value: "agent8" } });
    expect(screen.getAllByText(/^agent[0-9]/).map((el) => el.textContent)).toEqual(["agent8"]);
    fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
    expect(screen.getAllByText(/^agent[0-9]/)).toHaveLength(9);
    // Escape leaves the list from any row, not only from the field.
    fireEvent.keyDown(screen.getByRole("button", { name: /^agent8/ }), { key: "Escape" });
    expect(screen.getAllByText(/^agent[0-9]/)).toHaveLength(5);
    fireEvent.click(screen.getByRole("button", { name: "All agents, 4 more" }));
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(screen.getAllByText(/^agent[0-9]/)).toHaveLength(5);
    rerender(<Rail />);
    expect(screen.getAllByText(/^agent[0-9]/)).toHaveLength(9);
    // The full roster has its search in plain sight.
    fireEvent.change(screen.getByRole("searchbox", { name: "Search agents" }), { target: { value: "AGENT3" } });
    expect(screen.getAllByText(/^agent[0-9]/).map((el) => el.textContent)).toEqual(["agent3"]);
    expect(screen.getByText("egregore-lens")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
    expect(screen.getAllByText(/^agent[0-9]/)).toHaveLength(9);
    expect(screen.getByLabelText("New agent")).toBeTruthy();
    expect(screen.getByText("egregore-lens")).toBeTruthy();
  });

  it("marks the agent and channel open in main, by exact session first", () => {
    const { ui } = makeUi();
    vi.spyOn(ui.store, "getSnapshot").mockReturnValue({
      ...snapshot,
      members: [
        snapshot.members[0],
        { ...snapshot.members[0], name: "drafter", agentId: "agent-drafter", sessionId: "s_other" },
      ],
    });
    const Rail = makeRailSection(ui);
    const { rerender } = render(<>
      <section aria-label="agents"><Rail params={{ workspaceSection: "agents", activeMode: "session", activeTarget: "drafter", activeAgentId: "agent-drafter", activeSessionId: "s_drafter0001" }} /></section>
      <section aria-label="channels"><Rail params={{ workspaceSection: "channels", activeMode: "session", activeTarget: "drafter" }} /></section>
    </>);
    const current = () => screen.queryAllByRole("button", { current: "page" });
    expect(current()).toHaveLength(1);
    expect(current()[0].closest(".nx-sess-row")).toBeTruthy();
    rerender(<>
      <section aria-label="agents"><Rail params={{ workspaceSection: "agents", activeMode: "thread", activeTarget: "egregore-lens" }} /></section>
      <section aria-label="channels"><Rail params={{ workspaceSection: "channels", activeMode: "thread", activeTarget: "egregore-lens" }} /></section>
    </>);
    expect(current()).toHaveLength(1);
    expect(current()[0].textContent).toContain("egregore-lens");
    expect(within(screen.getByLabelText("agents")).queryAllByRole("button", { current: "page" })).toHaveLength(0);
  });
});

describe("NexusRailSection launch affordance", () => {
  it("opens an existing agent through its exact stable-agent and session lane", () => {
    const { ui, openAgentSession } = makeUi();
    const gatewayUrl = "http://nexus.test";
    vi.spyOn(ui.store, "getSnapshot").mockReturnValue({
      ...snapshot,
      status: { ...snapshot.status!, gatewayUrl },
    });
    const Rail = makeRailSection(ui);
    render(<Rail />);

    fireEvent.click(screen.getByRole("button", { name: /drafter/i }));

    expect(openAgentSession).toHaveBeenCalledWith("drafter", {
      agentId: "agent-drafter",
      sessionId: "s_drafter0001",
      gatewayUrl,
    });
  });

  it("marks an unopened agent lane and clears the mark when waiting settles", () => {
    const { ui, openAgentSession } = makeUi();
    const gatewayUrl = "http://nexus.test";
    vi.spyOn(ui.store, "getSnapshot").mockReturnValue({
      ...snapshot,
      status: { ...snapshot.status!, gatewayUrl },
    });
    const Rail = makeRailSection(ui);
    render(<Rail />);

    const member = snapshot.members[0];
    const stale = reportLaneAttention(agentAttentionEndpoint(gatewayUrl, { ...member, sessionId: "old" })!, "waiting");
    const row = screen.getByRole("button", { name: /drafter/i });
    let settle: ReturnType<typeof reportLaneAttention> | undefined;
    try {
      expect(screen.queryByRole("img", { name: "waiting on you" })).toBeNull();
      act(() => { settle = reportLaneAttention(agentAttentionEndpoint(gatewayUrl, member)!, "waiting", 2); });
      const mark = screen.getByRole("img", { name: "waiting on you (2)" });
      expect(row.querySelector(".nx-agent-ident-wrap > .nx-agent-waiting-dot")).toBeTruthy();
      expect(row.lastElementChild).toBe(mark);
      expect(mark.textContent).toBe("2");
      expect(screen.getByLabelText("2 waiting requests").textContent).toBe("2");
      act(() => settle?.updateCount(1));
      expect(mark.textContent).toBe("");
      expect(screen.getByLabelText("1 waiting request").textContent).toBe("1");
      expect(openAgentSession).not.toHaveBeenCalled();
      act(() => settle?.());
      expect(screen.queryByRole("img", { name: "waiting on you" })).toBeNull();
      expect(row.querySelector(".nx-agent-waiting-dot")).toBeNull();
      expect(screen.queryByLabelText(/waiting requests?/)).toBeNull();
    } finally {
      act(() => { stale(); settle?.(); });
    }
  });

  it("keeps saved destinations available and disables creation during a Gateway outage", () => {
    const { ui, openAgentSession } = makeUi();
    const offline = { ...snapshot, gatewayOffline: true, status: { configured: true, connected: false } };
    vi.spyOn(ui.store, "getSnapshot").mockReturnValue(offline);
    const Rail = makeRailSection(ui);
    render(<Rail />);
    expect((screen.getByTestId("nexus-rail-new-agent") as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "New channel" }) as HTMLButtonElement).disabled).toBe(true);

    const channel = screen.getByRole("button", { name: /egregore-lens/ });
    fireEvent.contextMenu(channel);
    expect(screen.queryByText("Delete channel")).toBeNull();
    fireEvent.click(channel);
    expect(ui.openConversation).toHaveBeenCalledWith("thread", "egregore-lens");
    fireEvent.click(screen.getByRole("button", { name: /drafter/i }));
    expect(openAgentSession).toHaveBeenCalledWith("drafter", { agentId: "agent-drafter", sessionId: "s_drafter0001" });
  });

  it("groups threads truthfully as global without canonical project links", () => {
    const { ui } = makeUi();
    const Rail = makeRailSection(ui);
    render(<Rail />);

    expect(screen.getByText("global")).toBeTruthy();
    expect(screen.queryByText("egregore")).toBeNull();
  });

  it("opens the first chat draft from Agents without launching", () => {
    const { ui } = makeUi();
    const openSurface = vi.fn();
    const invoke = vi.fn();
    Object.assign(ui.ctx, { nav: { openSurface }, backend: { invoke } });
    const Rail = makeRailSection(ui);
    render(<Rail />);
    fireEvent.click(screen.getByTestId("nexus-rail-new-agent"));
    expect(openSurface).toHaveBeenCalledWith("nexus", { view: "new-agent" }, { title: "New chat" });
    expect(invoke).not.toHaveBeenCalled();
  });

  it("shows clean name_taken errors inline in Rail New channel, inline Rename channel, and Edit channel modal without leaking IPC/502/JSON text", async () => {
    const createThread = vi
      .fn()
      .mockRejectedValueOnce(
        new Error(
          `Error invoking remote method 'plugin:invoke': Error: nexus gateway 409 on /api/v1/threads: ${JSON.stringify({
            error: {
              code: "name_taken",
              message: "A channel named #test already exists",
              name: "test",
              thread_id: "th_rail_active",
            },
          })}`,
        ),
      );
    const renameThread = vi
      .fn()
      .mockRejectedValueOnce(
        new Error(
          `Error invoking remote method 'plugin:invoke': Error: nexus gateway 409 on /api/v1/threads/egregore-lens: ${JSON.stringify({
            error: {
              code: "name_taken",
              message: "A channel named #test already exists",
              name: "test",
            },
          })}`,
        ),
      )
      .mockRejectedValueOnce(
        new Error(
          `Error invoking remote method 'plugin:invoke': Error: nexus gateway 409 on /api/v1/threads/egregore-lens: ${JSON.stringify({
            error: {
              code: "conflict",
              message: "expectedThreadId mismatch",
            },
          })}`,
        ),
      )
      .mockRejectedValueOnce(
        new Error(
          `Error invoking remote method 'plugin:invoke': Error: nexus gateway 409 on /api/v1/threads/egregore-lens: ${JSON.stringify({
            error: {
              code: "name_taken",
              message: "A channel named #test already exists",
              name: "test",
              thread_id: "th_edit_active",
            },
          })}`,
        ),
      )
      .mockRejectedValueOnce(
        new Error(
          `Error invoking remote method 'plugin:invoke': Error: nexus gateway 409 on /api/v1/threads/egregore-lens: ${JSON.stringify({
            error: {
              code: "conflict",
              message: "expectedThreadId mismatch",
            },
          })}`,
        ),
      );

    const { ui } = makeUi({
      createThread,
      renameThread,
      threadDescription: vi.fn().mockResolvedValue(""),
      setThreadDescription: vi.fn().mockResolvedValue(undefined),
    });
    const Rail = makeRailSection(ui);
    render(<Rail />);

    // 1. Rail New channel modal
    fireEvent.click(screen.getByRole("button", { name: "New channel" }));
    const createDialog = await screen.findByRole("dialog", { name: "New channel" });
    const createInput = within(createDialog).getByLabelText("Channel name");
    fireEvent.change(createInput, { target: { value: "test" } });
    fireEvent.click(within(createDialog).getByRole("button", { name: "Create channel" }));

    expect(
      await within(createDialog).findByText("A channel named #test already exists"),
    ).toBeTruthy();
    expect(createInput.getAttribute("aria-invalid")).toBe("true");
    expect(createDialog.textContent).not.toContain("Error invoking remote method");
    expect(createDialog.textContent).not.toContain("th_rail_active");
    fireEvent.click(within(createDialog).getByRole("button", { name: "Cancel" }));

    // 2. Inline channel rename in rail (name_taken -> field error with aria-invalid/aria-describedby; conflict -> operation alert without invalidating input)
    const channelRow = screen.getByRole("button", { name: /egregore-lens/ });
    fireEvent.contextMenu(channelRow, { clientX: 40, clientY: 40 });
    fireEvent.click(screen.getByRole("menuitem", { name: "Rename channel" }));
    const renameInput = screen.getByLabelText("Rename egregore-lens");
    fireEvent.change(renameInput, { target: { value: "test" } });
    fireEvent.keyDown(renameInput, { key: "Enter" });

    const inlineAlert = await screen.findByText("A channel named #test already exists");
    expect(inlineAlert.getAttribute("role")).toBe("alert");
    expect(inlineAlert.id).toBeTruthy();
    expect(renameInput.getAttribute("aria-invalid")).toBe("true");
    expect(renameInput.getAttribute("aria-describedby")).toBe(inlineAlert.id);
    expect(inlineAlert.textContent).not.toContain("Error invoking remote method");

    fireEvent.change(renameInput, { target: { value: "egregore-lens-2" } });
    expect(screen.queryByText("A channel named #test already exists")).toBeNull();
    expect(renameInput.getAttribute("aria-invalid")).toBeNull();
    expect(renameInput.getAttribute("aria-describedby")).toBeNull();

    fireEvent.keyDown(renameInput, { key: "Enter" });
    const inlineConflictAlert = await screen.findByText("expectedThreadId mismatch");
    expect(inlineConflictAlert.getAttribute("role")).toBe("alert");
    expect(renameInput.getAttribute("aria-invalid")).toBeNull();
    expect(renameInput.getAttribute("aria-describedby")).toBeNull();

    fireEvent.change(renameInput, { target: { value: "egregore-lens-3" } });
    expect(screen.queryByText("expectedThreadId mismatch")).toBeNull();
    fireEvent.keyDown(renameInput, { key: "Escape" });

    // 3. Edit channel modal rename (name_taken -> inline field error; conflict -> form error)
    fireEvent.contextMenu(screen.getByRole("button", { name: /egregore-lens/ }), {
      clientX: 40,
      clientY: 40,
    });
    fireEvent.click(screen.getByRole("menuitem", { name: "Edit channel…" }));
    const editDialog = await screen.findByRole("dialog", { name: "Edit channel" });
    const editInput = within(editDialog).getByLabelText("Name");
    fireEvent.change(editInput, { target: { value: "test" } });
    fireEvent.click(within(editDialog).getByRole("button", { name: "Save changes" }));

    const editFieldError = await within(editDialog).findByText(
      "A channel named #test already exists",
    );
    expect(editFieldError.getAttribute("role")).toBe("alert");
    expect(editInput.getAttribute("aria-invalid")).toBe("true");
    expect(editDialog.textContent).not.toContain("Error invoking remote method");
    expect(editDialog.textContent).not.toContain("th_edit_active");

    fireEvent.change(editInput, { target: { value: "test-renamed" } });
    expect(within(editDialog).queryByText("A channel named #test already exists")).toBeNull();
    expect(editInput.getAttribute("aria-invalid")).toBeNull();

    fireEvent.click(within(editDialog).getByRole("button", { name: "Save changes" }));
    expect(await within(editDialog).findByText("expectedThreadId mismatch")).toBeTruthy();
    expect(within(editDialog).queryByText(/already exists/i)).toBeNull();
    expect(editInput.getAttribute("aria-invalid")).toBeNull();
  });

  it("never lets a colliding local runtime supply the peer rail label or local attention leak onto the peer row", () => {
    const gatewayUrl = "http://nexus.test";
    const localMember = {
      agentId: "a_shared",
      name: "sender",
      sessionId: "s_shared",
      agent: "claude",
      role: null,
      presence: "online",
      currentWork: null,
    };
    const remoteMember = {
      agentId: "a_shared",
      name: "sender@box2",
      sessionId: "s_shared",
      agent: "custom-harness",
      role: null,
      presence: "online",
      currentWork: null,
      remote: true,
      node: "box2",
    };
    const { ui } = makeUi();
    vi.spyOn(ui.store, "getSnapshot").mockReturnValue({
      ...snapshot,
      status: { configured: true, connected: true, gatewayUrl },
      members: [localMember, remoteMember],
      runtimes: [
        {
          agentId: "a_shared",
          runtimeId: "s_shared",
          active: true,
          presence: "online",
          harness: "codex",
          transport: "pty",
        },
      ],
    });
    const releaseLocal = reportLaneAttention(agentAttentionEndpoint(gatewayUrl, localMember)!, "waiting", 1);
    try {
      const Rail = makeRailSection(ui);
      render(<Rail />);
      // remote agents sit in a node group that starts collapsed.
      fireEvent.click(screen.getByRole("button", { name: "Remote · box2" }));

      const agentRows = Array.from(document.querySelectorAll("button.nx-agent-card-row"));
      const localRow = agentRows.find((el) => !el.textContent?.includes("@box2"))!;
      const peerRow = agentRows.find((el) => el.textContent?.includes("@box2"))!;
      // B-024: rows show activity, not a harness/session dump; the colliding
      // local runtime (codex) must never label the peer row in any form.
      expect(peerRow.textContent).not.toMatch(/codex/i);
      expect(peerRow.textContent).not.toContain("s_shared");
      expect(localRow.textContent).not.toContain("s_shared");
      expect(localRow.querySelector(".nx-agent-waiting-dot")).toBeTruthy();
      expect(peerRow.querySelector(".nx-agent-waiting-dot")).toBeNull();
      expect(localRow.querySelector('.nx-av-mark [data-harness="claude"]')).toBeTruthy();
      expect(peerRow.querySelector('.nx-av-mark [data-harness="custom-harness"]')).toBeTruthy();
      expect(peerRow.querySelector(".nx-remote-avatar-mark")).toBeTruthy();
      expect(peerRow.querySelector(".nx-on")).toBeNull();
    } finally {
      releaseLocal();
    }
  });

  it("renders Agents before Channels, wires unread pills/dots, avatar presence dot, and channel kebab actions", () => {
    const openSideChat = vi.fn();
    const openAgentBrief = vi.fn();
    const gatewayUrl = "http://nexus.test";
    const unread = {
      subscribe: () => () => {},
      getVersion: () => 1,
      track: vi.fn(() => () => {}),
      mark: vi.fn((gw: string, conv: { kind: string; name?: string; agentId?: string }) => {
        if (gw !== gatewayUrl) return null;
        if (conv.kind === "agent" && conv.agentId === "agent-drafter") {
          return { kind: "count" as const, count: 4 };
        }
        if (conv.kind === "thread" && conv.name === "egregore-lens") {
          return { kind: "dot" as const, atLeast: null };
        }
        return null;
      }),
    };
    const { ui } = makeUi({
      openSideChat,
      openAgentBrief,
      unread: unread as unknown as NexusUi["unread"],
    });
    vi.spyOn(ui.store, "getSnapshot").mockReturnValue({
      ...snapshot,
      status: { ...snapshot.status!, gatewayUrl },
    });
    const Rail = makeRailSection(ui);
    const { container } = render(<Rail />);

    // B-020 / B-038: Agents renders before Channels.
    // the heads read "Agents · n" / "Channels · n".
    const labels = [...container.querySelectorAll(".nx-fold-label")].map((el) => el.textContent ?? "");
    const agentsAt = labels.findIndex((label) => /^Agents · \d+$/.test(label));
    expect(agentsAt).toBeGreaterThanOrEqual(0);
    expect(labels.findIndex((label) => /^Channels · \d+$/.test(label))).toBeGreaterThan(agentsAt);

    // B-020 / B-024..B-027: Activity/idle subline (no vendor/session dump), avatar presence dot, unread pill.
    const agentRow = screen.getByRole("button", { name: /drafter/i });
    expect(agentRow.querySelector('.nx-av-mark[data-presence="on"]')).toBeTruthy();
    expect(agentRow.querySelector(".nx-rail-unread-pill")?.textContent).toBe("4");
    expect(agentRow.querySelector(".nx-sess-sub")?.textContent).toBe("Idle");
    expect(agentRow.textContent).not.toContain("s_drafter");

    // B-039: Unread dot replaces member count in the trailing slot on channel row.
    const channelRow = screen.getByRole("button", { name: /egregore-lens/ });
    expect(channelRow.querySelector(".nx-chan-unread")).toBeTruthy();
    expect(channelRow.querySelector(".nx-rail-count")).toBeNull();

    // B-041..B-043: right-click opens the full keyboard-focused channel
    // menu, Escape restores focus, and Open in right rail moves an existing
    // main channel to the right rail (moveToRegion: true).
    fireEvent.contextMenu(channelRow, { clientX: 20, clientY: 20 });
    const channelMenu = screen.getByRole("menu");
    expect(channelMenu.contains(document.activeElement)).toBe(true);
    // "Open as tab in main" follows "Open channel".
    fireEvent.keyDown(channelMenu, { key: "ArrowDown" });
    expect(document.activeElement).toBe(
      screen.getByRole("menuitem", { name: "Open as tab in main" }),
    );
    fireEvent.keyDown(channelMenu, { key: "ArrowDown" });
    expect(document.activeElement).toBe(
      screen.getByRole("menuitem", { name: "Open in right rail" }),
    );
    fireEvent.keyDown(channelMenu, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();

    fireEvent.contextMenu(channelRow, { clientX: 20, clientY: 20 });
    fireEvent.click(screen.getByRole("menuitem", { name: "Open in right rail" }));
    expect(openSideChat).toHaveBeenCalledWith(
      "thread",
      "egregore-lens",
      undefined,
      undefined,
      { moveToRegion: true },
    );

    // the row's ⋯ opens the Channel actions sheet.
    fireEvent.click(screen.getByRole("button", { name: "More channel actions" }));
    const sheet = screen.getByTestId("nexus-channel-actions");
    expect(screen.getByRole("dialog", { name: "#egregore-lens · Channel actions" })).toBeTruthy();
    expect(
      within(sheet).getAllByRole("button").map((button) => button.textContent),
    ).toEqual(["Open channel", "View members", "Rename channel", "Archive channel"]);
    fireEvent.click(within(sheet).getByRole("button", { name: "Open channel" }));
    expect(ui.openConversation).toHaveBeenCalledWith("thread", "egregore-lens");
    expect(screen.queryByTestId("nexus-channel-actions")).toBeNull();
  });

  it("requires exact live lane evidence for Working, gives native verifiedIdle precedence over stale busy, and enforces stopped/offline/unreachable veto on both label and dot", async () => {
    const gatewayUrl = "http://nexus.test";
    const listeners = new Set<() => void>();
    type LaneStateMock = {
      revision: number;
      runtimeSessionId: string | null;
      turnActive: boolean;
      observation?: {
        sessionId: string;
        state: "verifiedIdle" | "nativeOpen" | "unknown" | "unavailable";
        owner?: string;
        revision?: number;
        steerCapability: "native_steer" | "interrupt_and_send" | "none";
      };
    };
    const laneStates = new Map<string, LaneStateMock>([
      [
        "lane:drafter",
        {
          revision: 1,
          runtimeSessionId: "s_drafter0001",
          turnActive: true,
          observation: {
            sessionId: "s_drafter0001",
            state: "nativeOpen",
            owner: "boot-1",
            revision: 1,
            steerCapability: "none",
          },
        },
      ],
      [
        "lane:von",
        {
          revision: 1,
          runtimeSessionId: "s_von0001",
          turnActive: false,
        },
      ],
      [
        "lane:sender",
        {
          revision: 2,
          runtimeSessionId: "s_sender0001",
          turnActive: true,
          observation: {
            sessionId: "s_sender0001",
            state: "nativeOpen",
            owner: "boot-1",
            revision: 2,
            steerCapability: "none",
          },
        },
      ],
      [
        "lane:cashier",
        {
          revision: 2,
          runtimeSessionId: "s_cashier0001",
          turnActive: true,
        },
      ],
    ]);
    const sessionStream = {
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      getSnapshot: (laneKey: string) => {
        const entry = laneStates.get(laneKey);
        return {
          revision: entry?.revision ?? 0,
          runtimeSessionId: entry?.runtimeSessionId ?? null,
          turnActive: entry?.turnActive ?? false,
          ...(entry?.observation ? { observation: entry.observation } : {}),
          compaction: { active: null, lastCompleted: null },
          rows: new Map(),
        };
      },
      isQueueCommandDismissed: () => false,
    };
    let currentSnapshot: NexusSnapshot = {
      ...snapshot,
      status: { ...snapshot.status!, gatewayUrl },
      members: [
        {
          agentId: "agent-drafter",
          name: "drafter",
          sessionId: "s_drafter0001",
          agent: "codex",
          role: "review",
          presence: "online",
          currentWork: null,
        },
        {
          agentId: "agent-von",
          name: "von",
          sessionId: "s_von0001",
          agent: "codex",
          role: "review",
          presence: "busy",
          currentWork: null,
        },
        {
          agentId: "agent-stopped",
          name: "sender",
          sessionId: "s_sender0001",
          agent: "codex",
          role: "review",
          presence: "busy",
          currentWork: "stale work",
        },
        {
          agentId: "agent-offline",
          name: "cashier",
          sessionId: "s_cashier0001",
          agent: "codex",
          role: "review",
          presence: "offline",
          currentWork: "stale offline work",
        },
        {
          agentId: "agent-local-unreachable",
          name: "rex",
          sessionId: "s_rex0001",
          agent: "codex",
          role: "review",
          presence: "unreachable",
          currentWork: null,
        },
        {
          agentId: "agent-remote",
          name: "implementer@box2",
          sessionId: "s_implementer0001",
          agent: "codex",
          role: "review",
          presence: "unreachable",
          currentWork: null,
          remote: true,
          node: "box2",
        },
      ],
      runtimes: [
        {
          agentId: "agent-stopped",
          runtimeId: "s_sender0001",
          active: false,
          presence: "offline",
          harness: "codex",
          transport: "pty",
          supervisionReport: { reason: "operator_stop" },
        },
      ],
    };
    const storeListeners = new Set<() => void>();
    const observedLanes = new Set<string>([
      "lane:drafter",
      "lane:von",
      "lane:sender",
      "lane:cashier",
    ]);
    const observedLanesListeners = new Set<() => void>();
    let observedLanesRev = 0;
    const { ui } = makeUi({
      sessionLaneKey: (name: string) => `lane:${name}`,
      isSessionLaneObserved: (laneKey: string) => observedLanes.has(laneKey),
      subscribeObservedLanes: (listener: () => void) => {
        observedLanesListeners.add(listener);
        return () => observedLanesListeners.delete(listener);
      },
      getObservedLanesRevision: () => observedLanesRev,
      sessionStream: sessionStream as unknown as NexusUi["sessionStream"],
      store: {
        getSnapshot: () => currentSnapshot,
        subscribe: (listener: () => void) => {
          storeListeners.add(listener);
          return () => storeListeners.delete(listener);
        },
        refresh: vi.fn(),
      } as unknown as NexusUi["store"],
    });
    const Rail = makeRailSection(ui);
    render(<Rail />);

    const notifyStream = () => {
      act(() => {
        for (const listener of listeners) listener();
      });
    };
    const setLaneObserved = (laneKey: string, observed: boolean) => {
      if (observed) observedLanes.add(laneKey);
      else observedLanes.delete(laneKey);
      observedLanesRev += 1;
      act(() => {
        for (const listener of observedLanesListeners) listener();
      });
    };

    const setMemberPresence = (agentId: string, presence: "online" | "busy" | "offline") => {
      act(() => {
        currentSnapshot = {
          ...currentSnapshot,
          members: currentSnapshot.members.map((m) =>
            m.agentId === agentId ? { ...m, presence } : m,
          ),
        };
        for (const listener of storeListeners) listener();
      });
    };

    // 1. Live online member stays Idle + on dot even with mounted-observer turnActive=true (Nexus presence is source of truth).
    const drafterRow = screen.getByRole("button", { name: /drafter/i });
    expect(drafterRow.querySelector(".nx-sess-sub")?.textContent).toBe("Idle");
    expect(drafterRow.querySelector('.nx-av-mark[data-presence="on"]')).toBeTruthy();

    // Busy roster presence -> Working + busy dot.
    const vonRow = screen.getByRole("button", { name: /von/i });
    expect(vonRow.querySelector(".nx-sess-sub")?.textContent).toBe("Working");
    expect(vonRow.querySelector('.nx-av-mark[data-presence="busy"]')).toBeTruthy();

    // 4. Stopped Developer (even with stale member.presence="busy" and turnActive=true) -> Stopped + off dot (NEVER busy).
    const stoppedRow = screen.getByRole("button", { name: /sender/i });
    expect(screen.getByTestId("nexus-rail-lifecycle-agent-stopped").textContent).toBe("Stopped");
    expect(stoppedRow.querySelector('.nx-av-mark[data-presence="off"] [data-harness="codex"]')).toBeTruthy();
    expect(stoppedRow.querySelector('.nx-av-mark[data-presence="busy"]')).toBeNull();

    // 5. Offline member (even with stale currentWork and turnActive=true) -> Offline + off dot.
    const cashierRow = screen.getByRole("button", { name: /cashier/i });
    expect(cashierRow.querySelector(".nx-sess-sub")?.textContent).toBe("Offline");
    expect(cashierRow.querySelector('.nx-av-mark[data-presence="off"]')).toBeTruthy();
    expect(cashierRow.querySelector('.nx-av-mark[data-presence="busy"]')).toBeNull();

    // 6. Unreachable member (local -> Unreachable + off dot; remote -> Unreachable + unreachable dot).
    const rexRow = screen.getByRole("button", { name: /rex/i });
    expect(screen.getByTestId("nexus-rail-unreachable-rex").textContent).toBe("Unreachable");
    expect(rexRow.querySelector('.nx-av-mark[data-presence="off"]')).toBeTruthy();
    expect(rexRow.querySelector("[data-harness]")).toBeNull();
    expect(rexRow.querySelector('.nx-av-mark[data-presence="busy"]')).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Remote · box2" }));
    const remoteUnreachableRow = screen.getByRole("button", { name: /implementer/i });
    const remoteMachineLink = screen.getByTestId("nexus-rail-unreachable-implementer@box2");
    expect(remoteMachineLink.textContent).toBe("box2 can't be reached");
    expect(remoteUnreachableRow.querySelector('[data-presence="unreachable"]')).toBeTruthy();

    const openedSettings: unknown[] = [];
    const unbind = bindSettingsLinkOpener((target) => {
      openedSettings.push(target);
      return true;
    });
    try {
      fireEvent.click(remoteMachineLink);
      expect(openedSettings).toEqual([{ pageId: NEXUS_MACHINES_SETTINGS_PAGE_ID }]);
      expect(consumePendingMachinesSettingsIntent()).toEqual({ node: "box2" });

      fireEvent.contextMenu(remoteUnreachableRow, { clientX: 20, clientY: 20 });
      const openMachineItem = await screen.findByRole("menuitem", {
        name: "Open box2 in Settings",
      });
      fireEvent.click(openMachineItem);
      expect(openedSettings).toEqual([
        { pageId: NEXUS_MACHINES_SETTINGS_PAGE_ID },
        { pageId: NEXUS_MACHINES_SETTINGS_PAGE_ID },
      ]);
      expect(consumePendingMachinesSettingsIntent()).toEqual({ node: "box2" });
    } finally {
      unbind();
    }

    // 2. Mounted-observer mutations (unknown/unavailable/stale session/turnActive) never flip an online member to Working/busy.
    laneStates.set("lane:drafter", {
      revision: 5,
      runtimeSessionId: "s_drafter0001",
      turnActive: true,
    });
    notifyStream();
    expect(drafterRow.querySelector(".nx-sess-sub")?.textContent).toBe("Idle");
    expect(drafterRow.querySelector('.nx-av-mark[data-presence="on"]')).toBeTruthy();

    // 3. Nexus presence="busy" drives Working + busy dot even when the conversation lane is NOT observed.
    setLaneObserved("lane:drafter", false);
    setMemberPresence("agent-drafter", "busy");
    expect(drafterRow.querySelector(".nx-sess-sub")?.textContent).toBe("Working");
    expect(drafterRow.querySelector('.nx-av-mark[data-presence="busy"]')).toBeTruthy();

    // 4. Nexus presence="online" clears Working -> Idle + on dot cleanly.
    setMemberPresence("agent-drafter", "online");
    expect(drafterRow.querySelector(".nx-sess-sub")?.textContent).toBe("Idle");
    expect(drafterRow.querySelector('.nx-av-mark[data-presence="on"]')).toBeTruthy();
    expect(drafterRow.querySelector('.nx-av-mark[data-presence="busy"]')).toBeNull();

    setMemberPresence("agent-von", "online");
    expect(vonRow.querySelector(".nx-sess-sub")?.textContent).toBe("Idle");
    expect(vonRow.querySelector('.nx-av-mark[data-presence="on"]')).toBeTruthy();

    // The same harness remains identifiable while the agent goes offline and reconnects.
    setMemberPresence("agent-von", "offline");
    expect(vonRow.querySelector('.nx-rail-harness[data-presence="off"] [data-harness="codex"]')).toBeTruthy();
    expect(vonRow.getAttribute("aria-description")).toBe("Codex · Offline");
    setMemberPresence("agent-von", "online");
    expect(vonRow.querySelector('.nx-rail-harness[data-presence="on"] [data-harness="codex"]')).toBeTruthy();
    expect(vonRow.getAttribute("aria-description")).toBe("Codex · Online");

    // Gateway offline precedence shows readOnly fallback (Idle, no presence dot).
    act(() => {
      currentSnapshot = {
        ...currentSnapshot,
        gatewayOffline: true,
        status: { configured: true, connected: false },
      };
      for (const listener of storeListeners) listener();
    });
    expect(drafterRow.querySelector(".nx-sess-sub")?.textContent).toBe("Idle");
    expect(drafterRow.querySelector(".nx-av-mark")).toBeNull();
    expect(drafterRow.querySelector("[data-harness]")).toBeNull();
  });

  it("Control (4): does not re-arm Working/busy on remount with retained nativeOpen/turnActive until fresh observation arrives", () => {
    const stream = new NexusSessionStreamStore();
    const laneKey = "lane:drafter";
    stream.bindRuntimeSession(laneKey, "s_drafter0001");

    const baselines = new Map<string, number>();
    const observedListeners = new Set<() => void>();
    let observedRev = 0;
    const setObserved = (observed: boolean) => {
      if (observed) {
        if (!baselines.has(laneKey)) {
          baselines.set(laneKey, stream.getSnapshot(laneKey).activityRevision);
        }
      } else {
        baselines.delete(laneKey);
      }
      observedRev += 1;
      act(() => {
        for (const listener of observedListeners) listener();
      });
    };

    const storeListeners = new Set<() => void>();
    let currentSnapshot: NexusSnapshot = {
      ...snapshot,
      status: { configured: true, connected: true, gatewayUrl: "http://127.0.0.1:4551" },
      members: [
        {
          agentId: "agent-drafter",
          name: "drafter",
          sessionId: "s_drafter0001",
          agent: "codex",
          role: "review",
          presence: "online",
          currentWork: null,
        },
      ],
    };

    const { ui } = makeUi({
      sessionLaneKey: (name: string) => `lane:${name}`,
      isSessionLaneObserved: (key: string) => baselines.has(key),
      sessionLaneObservationBaseline: (key: string) => baselines.get(key) ?? null,
      subscribeObservedLanes: (listener: () => void) => {
        observedListeners.add(listener);
        return () => observedListeners.delete(listener);
      },
      getObservedLanesRevision: () => observedRev,
      sessionStream: stream,
      store: {
        getSnapshot: () => currentSnapshot,
        subscribe: (listener: () => void) => {
          storeListeners.add(listener);
          return () => storeListeners.delete(listener);
        },
        refresh: vi.fn(),
      } as unknown as NexusUi["store"],
    });

    const Rail = makeRailSection(ui);
    render(<Rail />);
    const drafterRow = screen.getByRole("button", { name: /drafter/i });

    // 1. Mounted nativeOpen + turnActive alone does NOT flip online member to Working/busy (Nexus presence is source of truth).
    setObserved(true);
    act(() => {
      stream.apply({
        session: "drafter",
        laneKey,
        op: "queue_snapshot",
        observationReadCurrent: true,
        observation: {
          sessionId: "s_drafter0001",
          state: "nativeOpen",
          owner: "boot-1",
          revision: 5,
          steerCapability: "interrupt_and_send",
        },
        commands: [],
      });
    });
    expect(drafterRow.querySelector(".nx-sess-sub")?.textContent).toBe("Idle");
    expect(drafterRow.querySelector('.nx-av-mark[data-presence="on"]')).toBeTruthy();

    // 2. Unmount / retire + evict transcript cache -> still Idle + on.
    setObserved(false);
    act(() => {
      stream.evictTranscriptCache(laneKey);
    });
    expect(stream.getSnapshot(laneKey).observation?.state).toBe("nativeOpen");
    expect(stream.getSnapshot(laneKey).turnActive).toBe(true);
    expect(drafterRow.querySelector(".nx-sess-sub")?.textContent).toBe("Idle");
    expect(drafterRow.querySelector('.nx-av-mark[data-presence="on"]')).toBeTruthy();

    // 3. Remount with retained nativeOpen/turnActive and PACT seed -> still Idle + on.
    setObserved(true);
    const baselineAtReopen = baselines.get(laneKey)!;
    act(() => {
      stream.seed(
        laneKey,
        [{ id: "pact-1", role: "agent", when: 100, text: "cached" }],
        true,
        0,
        { headRootId: "r1", headRevision: 1, hasBefore: false, beforeCursor: null },
      );
    });
    expect(stream.getSnapshot(laneKey).activityRevision).toBe(baselineAtReopen);
    expect(drafterRow.querySelector(".nx-sess-sub")?.textContent).toBe("Idle");
    expect(drafterRow.querySelector('.nx-av-mark[data-presence="on"]')).toBeTruthy();
    expect(drafterRow.querySelector('.nx-av-mark[data-presence="busy"]')).toBeNull();

    // 4. Nexus pushes presence="busy" -> Working + busy even when unobserved!
    setObserved(false);
    act(() => {
      currentSnapshot = {
        ...currentSnapshot,
        members: currentSnapshot.members.map((m) =>
          m.agentId === "agent-drafter" ? { ...m, presence: "busy" } : m,
        ),
      };
      for (const listener of storeListeners) listener();
    });
    expect(drafterRow.querySelector(".nx-sess-sub")?.textContent).toBe("Working");
    expect(drafterRow.querySelector('.nx-av-mark[data-presence="busy"]')).toBeTruthy();

    // 5. Nexus pushes presence="online" -> back to Idle + on.
    act(() => {
      currentSnapshot = {
        ...currentSnapshot,
        members: currentSnapshot.members.map((m) =>
          m.agentId === "agent-drafter" ? { ...m, presence: "online" } : m,
        ),
      };
      for (const listener of storeListeners) listener();
    });
    expect(drafterRow.querySelector(".nx-sess-sub")?.textContent).toBe("Idle");
    expect(drafterRow.querySelector('.nx-av-mark[data-presence="on"]')).toBeTruthy();
    expect(drafterRow.querySelector('.nx-av-mark[data-presence="busy"]')).toBeNull();
  });


  it("does not re-render NexusRailSection on routine sessionStream commits and isolates sibling AgentRows", () => {
    const gatewayUrl = "http://nexus.test";
    const sessionStream = new NexusSessionStreamStore();
    sessionStream.bindRuntimeSession("drafter", "s_drafter0001");
    let currentSnapshot: NexusSnapshot = {
      ...snapshot,
      status: { ...snapshot.status!, gatewayUrl },
      members: [
        snapshot.members[0]!,
        {
          agentId: "agent-sender",
          name: "sender",
          sessionId: "s_sender0001",
          agent: "claude",
          role: "dev",
          presence: "online",
          currentWork: null,
        },
      ],
      runtimes: [
        {
          agent: "drafter",
          agentId: "agent-drafter",
          runtimeId: "s_drafter0001",
          harness: "codex",
          presence: "online",
          compacting: false,
        } as unknown as NexusSnapshot["runtimes"][number],
      ],
    };
    const storeListeners = new Set<() => void>();
    const { ui } = makeUi({
      sessionStream,
      sessionLaneKey: (target) => target,
      store: {
        getSnapshot: () => currentSnapshot,
        subscribe: (listener: () => void) => {
          storeListeners.add(listener);
          return () => storeListeners.delete(listener);
        },
        refresh: vi.fn(),
      } as unknown as NexusUi["store"],
    });
    const attentionSpy = vi.spyOn(laneAttention, "agentAttentionEndpoint");
    const onRender = vi.fn();
    const Rail = makeRailSection(ui);
    render(
      <Profiler id="rail" onRender={onRender}>
        <Rail />
      </Profiler>,
    );
    expect(onRender).toHaveBeenCalled();
    onRender.mockClear();
    attentionSpy.mockClear();

    // Routine text delta and unchanged queue_snapshot must cause 0 rail re-renders.
    act(() => {
      sessionStream.apply({
        session: "drafter",
        op: "upsert",
        row: { id: "m1", messageId: "m1", role: "agent", when: 1, text: "hello" },
      });
      sessionStream.apply({
        session: "drafter",
        runtimeSessionId: "s_drafter0001",
        op: "queue_snapshot",
        queueSequence: 1,
        queueRevision: 1,
        commands: [],
      });
    });
    expect(onRender).not.toHaveBeenCalled();

    // flipping drafter's turn_active updates only drafter's row (not analyst's),
    // and repeated identical turn_active causes 0 rail re-renders.
    act(() => {
      sessionStream.apply({ session: "drafter", op: "turn_active", turnActive: true });
    });
    expect(
      attentionSpy.mock.calls.filter(([, member]) => member?.agentId === "agent-sender").length,
    ).toBe(0);
    onRender.mockClear();
    attentionSpy.mockClear();
    act(() => {
      sessionStream.apply({ session: "drafter", op: "turn_active", turnActive: true });
    });
    expect(onRender).not.toHaveBeenCalled();

    // Updating only analyst's currentWork re-renders analyst's row, while drafter's memoized AgentRow skips re-render
    // (NexusRailSection calls agentAttentionEndpoint equally for drafter & analyst; AgentRow adds +1 only for analyst).
    act(() => {
      currentSnapshot = {
        ...currentSnapshot,
        members: [
          currentSnapshot.members[0]!,
          { ...currentSnapshot.members[1]!, currentWork: "working" },
        ],
      };
      for (const listener of storeListeners) listener();
    });
    expect(onRender).toHaveBeenCalled();
    const drafterAttentionCalls = attentionSpy.mock.calls.filter(
      ([, member]) => member?.agentId === "agent-drafter",
    ).length;
    const otherAgentAttentionCalls = attentionSpy.mock.calls.filter(
      ([, member]) => member?.agentId === "agent-sender",
    ).length;
    expect(otherAgentAttentionCalls - drafterAttentionCalls).toBe(1);
    onRender.mockClear();

    // Compaction transition on drafter DOES re-render the rail.
    act(() => {
      sessionStream.apply({
        session: "drafter",
        op: "compaction_state",
        state: "active",
        compaction: { operationId: "cmp-1", phase: "started", trigger: "auto" },
      });
    });
    expect(onRender).toHaveBeenCalled();
    attentionSpy.mockRestore();
  });
});
