// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerScopedReferenceKind, type ReferencePeekData, type ScopedReferenceProvider } from "@/ui/features/references/references";
import { resetReferenceDataForTests } from "@/ui/features/references/chips/referenceData";
import { createNexusReferenceOwners, NexusLoadedMessages } from "./nexusReferences";
import { agentAttentionEndpoint, reportLaneAttention } from "./laneAttention";
import { NexusStore, type NexusSnapshot } from "./store";
import type { NexusMember, NexusStatus, NexusThread } from "./model";
import { ProjectWidgetManagerContext } from "@lens/plugin";
import { ProjectLinkPickerHostContext, type ProjectLinkPickerHost } from "@/ui/features/projects/rail/projectLinkPickerHost";
import type {
  PluginContext,
  ProjectIntegrationRuntimeLink,
  ProjectRuntimeLinkActions,
  RuntimeLinkResult,
} from "./plugin-api";
import {
  ProjectNexusIntegrationView,
  createProjectNexusIntegrationBinding,
  dedupeProjectThreadMessages,
  gatewaySourceProblem,
  projectNexusLinks,
  openProjectNexusLink,
  type ProjectNexusUi,
} from "./ProjectNexusIntegration";
import nexusManifest from "../lens-plugin.json";

afterEach(() => {
  cleanup();
  window.localStorage.clear();
});

const GATEWAY = "http://127.0.0.1:7777";
const OTHER_GATEWAY = "http://localhost:7777";

describe("Fleet row hover", () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    cleanups.splice(0).forEach(dispose => dispose());
    resetReferenceDataForTests();
  });

  function register(channel: ScopedReferenceProvider) {
    cleanups.push(registerScopedReferenceKind({ id: "lens.nexus/channel",
      grammar: { type: "sigil-name", sigil: "#" }, provider: channel, open: () => true }));
  }
  function fleet(gateway: string, onSelect = vi.fn()) {
    const ui = fakeUi({
      sourceEpoch: 1, rosterEpoch: 1,
      status: { configured: true, connected: true, gatewayUrl: gateway } as NexusStatus,
      threads: [{ name: "design", members: ["Sender", "Implementer", "Lin"], lastAt: 100 }],
    });
    return { ui, row: view({ ui, onSelect, runtimeLinks: [runtimeLink("nexus-thread", "design", { source: gateway })] }) };
  }
  function hoverRow() {
    const row = screen.getByRole("button", { name: /^#design,/ });
    fireEvent.pointerEnter(row, { pointerType: "mouse" });
    fireEvent.pointerMove(row, { pointerType: "mouse" });
    return row;
  }
  function readLater<T>() {
    let resolve!: (value: T) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
    return { promise, resolve, reject };
  }
  function provider(peek: NonNullable<ScopedReferenceProvider["peek"]>): ScopedReferenceProvider {
    return {
      index: scope => new Map([["design", { id: `${scope.gateway}\n#design`, label: "#design" }]]),
      confirm: () => ({ mode: "thread", target: "design" }), peek,
    };
  }
  function expectChannelFactsOrNoCard() {
    const tooltip = screen.queryByRole("tooltip");
    if (tooltip) {
      expect.soft(tooltip.textContent).toContain("design");
      expect.soft(tooltip.textContent).toMatch(/3 members/);
    }
  }

  it.each(["warm", "pending"])("reads the replacement operator’s own history after a %s Fleet hover", async prior => {
    async function activate(operator: string) {
      const reply = readLater<{ entries: { from: string; when: number; summary: null; body: string }[] }>();
      const history = vi.fn(() => reply.promise);
      const store = new NexusStore({ backend: { invoke: async (verb: string) => {
        if (verb === "status") return { configured: true, connected: true, gatewayUrl: GATEWAY, localOperatorName: operator };
        if (verb === "members") return { members: [] };
        if (verb === "threads") return { threads: [{ name: "design", members: [operator], lastAt: 100 }] };
        if (verb === "thread_history") return history();
        throw Error(verb);
      } }, fail: vi.fn() } as unknown as PluginContext);
      await store.refresh();
      const channel = createNexusReferenceOwners({ store, messages: new NexusLoadedMessages() }).channel;
      const off = registerScopedReferenceKind({ id: "lens.nexus/channel", grammar: { type: "sigil-name", sigil: "#" },
        provider: channel, open: () => true });
      cleanups.push(off);
      const onSelect = vi.fn();
      const row = view({ ui: { ...fakeUi(), store }, runtimeLinks: [runtimeLink("nexus-thread", "design")], onSelect });
      const finish = (body: string) => reply.resolve({ entries: [{ from: operator, when: 100, summary: null, body }] });
      return { epoch: store.getSnapshot().sourceEpoch, history, off, row, finish, onSelect };
    }
    const approver = await activate("approver");
    const first = render(approver.row);
    hoverRow();
    await waitFor(() => expect(approver.history).toHaveBeenCalledOnce(), { timeout: 2500 });
    if (prior === "warm") {
      await act(async () => approver.finish("Private to Approver"));
      expect((await screen.findByRole("tooltip")).textContent).toContain("Private to Approver");
      first.unmount();
    }
    act(() => approver.off());
    const secondActivation = await activate("helper");
    expect(secondActivation.epoch).toBe(approver.epoch);
    if (prior === "warm") render(secondActivation.row);
    else first.rerender(secondActivation.row);
    const button = hoverRow();
    if (prior === "pending") await act(async () => approver.finish("Private to Approver"));
    await waitFor(() => expect(secondActivation.history.mock.calls.length > 0 || screen.queryByRole("tooltip") !== null).toBe(true), { timeout: 2500 });
    expect.soft(screen.queryByRole("tooltip")?.textContent ?? "").not.toContain("Private to Approver");
    expect(secondActivation.history).toHaveBeenCalledOnce();
    await act(async () => secondActivation.finish("Only Helper can read this"));
    const card = await screen.findByRole("tooltip");
    await waitFor(() => expect(card.textContent).toContain("Only Helper can read this"));
    expect(card.textContent).not.toContain("Private to Approver");
    fireEvent.click(button);
    expect(secondActivation.onSelect).toHaveBeenCalledWith("link-design");
    expect(approver.onSelect).not.toHaveBeenCalled();
  });

  it("shows the linked agent’s roster facts and keeps the Fleet row’s own click", async () => {
    const ui = fakeUi({
      rosterEpoch: 1, sourceEpoch: 1,
      members: [member({ name: "Sender", agentId: "a_sender", sessionId: "s_sender", currentWork: "Review the design notes." })],
    });
    const { agent } = createNexusReferenceOwners({ store: ui.store, messages: new NexusLoadedMessages() });
    cleanups.push(registerScopedReferenceKind({ id: "lens.nexus/agent", grammar: { type: "sigil-name", sigil: "@" },
      provider: agent, open: () => true }));
    const onSelect = vi.fn();
    const link = agentLink("a_sender");
    render(view({ ui, onSelect, runtimeLinks: [link] }));
    const row = within(screen.getByRole("region", { name: "Linked agents" })).getByRole("button", { name: /^Sender,/ });
    fireEvent.pointerEnter(row, { pointerType: "mouse" });
    fireEvent.pointerMove(row, { pointerType: "mouse" });
    // The agent row's hover is its details card, not the reference peek.
    const card = await screen.findByRole("region", { name: "Sender details" }, { timeout: 2000 });
    await waitFor(() => expect(card.textContent).toContain("Review the design notes."));
    // preview: name, status pill, current work, harness.
    expect(card.textContent).toMatch(/Sender.*Quiet.*Codex/);
    fireEvent.click(row);
    expect(onSelect).toHaveBeenCalledWith(link.id);
  });

  it("shows the waiting marks on the row and its open hover card until the exact lane settles", async () => {
    const agentMember = member({ name: "Sender", agentId: "a_sender", sessionId: "s_sender" });
    const ui = fakeUi({ rosterEpoch: 1, sourceEpoch: 1, members: [agentMember] });
    const { agent } = createNexusReferenceOwners({ store: ui.store, messages: new NexusLoadedMessages() });
    cleanups.push(registerScopedReferenceKind({ id: "lens.nexus/agent", grammar: { type: "sigil-name", sigil: "@" },
      provider: agent, open: () => true }));
    render(view({ ui, runtimeLinks: [agentLink("a_sender")] }));
    let settle: ReturnType<typeof reportLaneAttention> | undefined;
    try {
      act(() => { settle = reportLaneAttention(agentAttentionEndpoint(GATEWAY, agentMember)!, "waiting", 2); });
      const row = screen.getByRole("button", { name: "Sender, waiting on you (2)" });
      expect(row.querySelector(".nx-agent-ident-wrap > .nx-agent-waiting-dot")).toBeTruthy();
      expect(row.querySelector(".nx-agent-waiting-mark")?.textContent).toBe("2");
      fireEvent.pointerEnter(row, { pointerType: "mouse" });
      fireEvent.pointerMove(row, { pointerType: "mouse" });
      // The agent row's hover is its details card, not the reference peek.
      const card = await screen.findByRole("region", { name: "Sender details" }, { timeout: 2000 });
      await waitFor(() => expect(card.querySelector('.nx-adp-state[data-state="waiting"]')).toBeTruthy());
      expect(card.querySelector(".nx-adp-state")?.textContent).toBe("Waiting on you (2)");
      act(() => settle?.());
      expect(card.querySelector('.nx-adp-state[data-state="waiting"]')).toBeNull();
      expect(card.textContent).not.toContain("Waiting on you");
      expect(row.querySelector(".nx-agent-waiting-mark")).toBeNull();
    } finally {
      act(() => settle?.());
    }
  });

  it("waits for channel details and displays the real name, membership and latest message", async () => {
    const result = readLater<{ from: string; when: number; summary: string | null; body: string }[]>();
    const threadHistory = vi.fn(() => result.promise);
    const onSelect = vi.fn();
    const { ui, row } = fleet(GATEWAY, onSelect);
    const { channel } = createNexusReferenceOwners({ store: { ...ui.store, threadHistory }, messages: new NexusLoadedMessages() });
    register(channel);
    render(row);
    const button = hoverRow();
    await waitFor(() => expect(threadHistory).toHaveBeenCalledWith("design", 2, GATEWAY), { timeout: 2000 });
    expectChannelFactsOrNoCard();
    await act(async () => result.resolve([
      { from: "Sender", when: 10, summary: null, body: "Earlier update." },
      { from: "Lin", when: 20, summary: null, body: "Latest design decision." },
    ]));
    const card = await screen.findByRole("tooltip");
    await waitFor(() => expect(card.textContent).toContain("Latest design decision."));
    expect(card.textContent).toMatch(/design.*3 members/s);
    expect(card.textContent).toContain("Lin");
    fireEvent.click(button);
    expect(onSelect).toHaveBeenCalledWith("link-design");
  });

  it.each(["empty", "failed"])("distinguishes %s channel history from a loaded message", async status => {
    const { ui, row } = fleet(GATEWAY);
    const result = readLater<[]>();
    const threadHistory = vi.fn(() => result.promise);
    register(createNexusReferenceOwners({ store: { ...ui.store, threadHistory }, messages: new NexusLoadedMessages() }).channel);
    render(row);
    hoverRow();
    await waitFor(() => expect(threadHistory).toHaveBeenCalledWith("design", 2, GATEWAY), { timeout: 2000 });
    await act(async () => {
      if (status === "empty") result.resolve([]);
      else result.reject(new Error("Gateway history unavailable"));
    });
    expectChannelFactsOrNoCard();
    if (status === "failed") {
      expect(screen.queryByRole("tooltip")?.textContent ?? "").not.toMatch(/no messages yet/i);
    }
  });

  it.each(["null", "rejection", "other channel", "agent response"])("never paints an empty or mismatched card on %s", async outcome => {
    const result = readLater<ReferencePeekData | null>();
    const peek = vi.fn(() => result.promise);
    register(provider(peek));
    render(fleet(GATEWAY).row);
    hoverRow();
    await waitFor(() => expect(peek).toHaveBeenCalledTimes(1), { timeout: 2000 });
    await act(async () => {
      if (outcome === "rejection") result.reject(new Error("history unavailable"));
      else if (outcome === "null") result.resolve(null);
      else if (outcome === "other channel") result.resolve({ type: "channel", name: "foreign", members: 99, messages: [] });
      else result.resolve({ type: "agent", name: "foreign", work: "Another agent’s work" });
    });
    expectChannelFactsOrNoCard();
    expect(screen.queryByRole("tooltip")?.textContent ?? "").not.toContain("foreign");
  });

  it("keeps a late response from the previous Gateway out of a same-name Fleet row", async () => {
    const old = readLater<ReferencePeekData>();
    const current = readLater<ReferencePeekData>();
    const peek = vi.fn<NonNullable<ScopedReferenceProvider["peek"]>>((_token, _entry, scope) =>
      scope.gateway === GATEWAY ? old.promise : current.promise);
    register(provider(peek));
    const mounted = render(fleet(GATEWAY).row);
    hoverRow();
    await waitFor(() => expect(peek.mock.calls.some(call => call[2].gateway === GATEWAY)).toBe(true), { timeout: 2000 });
    mounted.rerender(fleet(OTHER_GATEWAY).row);
    hoverRow();
    await waitFor(() => expect(peek.mock.calls.some(call => call[2].gateway === OTHER_GATEWAY)).toBe(true), { timeout: 2000 });
    await act(async () => old.resolve({ type: "channel", name: "design", members: 99,
      messages: [{ from: "Foreign", text: "Old Gateway secret" }] }));
    expect(screen.queryByRole("tooltip")?.textContent ?? "").not.toContain("Old Gateway secret");
    await act(async () => current.resolve({ type: "channel", name: "design", members: 3,
      messages: [{ from: "Lin", text: "Current Gateway update" }] }));
    await waitFor(() => expect(screen.getByRole("tooltip").textContent).toContain("Current Gateway update"));
    expect(screen.getByRole("tooltip").textContent).not.toContain("Old Gateway secret");
  });
});

describe("Nexus project integration: threads", () => {
  // Changed (was "lists stored thread links as refused"): thread routes are
  // now source-fenced, so a thread link resolves by its EXACT name on its OWN
  // Gateway; anything else is unavailable, and a legacy row is unresolved.
  it("resolves a thread link by its exact name on its own Gateway, never by a near name or another source", () => {
    const threads: NexusThread[] = [
      { name: "older", members: [], lastAt: 2 },
      { name: "newer", members: ["a", "b"], lastAt: 8 },
      { name: "legacy", members: [], lastAt: 12 },
    ];
    const listed = projectNexusLinks(
      [
        runtimeLink("nexus-thread", "older"),
        runtimeLink("nexus-thread", "newer"),
        runtimeLink("session", "other"),
        runtimeLink("nexus-thread", "Older", { id: "link-case" }),
        runtimeLink("nexus-thread", "renamed-away"),
        runtimeLink("nexus-thread", "newer", { id: "link-elsewhere", source: OTHER_GATEWAY }),
        runtimeLink("nexus-thread", "legacy", { source: null }),
      ],
      snapshotWith({ threads }),
      "project-7",
    );
    expect(
      listed.threads.map(({ link, resolution }) => [
        link.id,
        resolution.state,
        resolution.state === "unavailable" ? resolution.reason : null,
      ]),
    ).toEqual([
      ["link-older", "resolved", null],
      ["link-newer", "resolved", null],
      ["link-case", "unavailable", "Not on this Gateway"],
      ["link-renamed-away", "unavailable", "Not on this Gateway"],
      ["link-elsewhere", "unavailable", "Linked on another Gateway"],
      ["link-legacy", "unresolved", null],
    ]);
  });

  it("opens the retained project's exact channel during a confirmed outage", () => {
    const ui = fakeUi({ gatewayOffline: true, status: { configured: true, connected: false, gatewayUrl: GATEWAY } });
    const link = runtimeLink("nexus-thread", "thread-one");
    const onSelect = vi.fn();
    render(view({ ui, onSelect, runtimeLinks: [link] }));
    expect(screen.getByRole("status").textContent).toBe("Offline");
    fireEvent.click(screen.getByRole("button", { name: "#thread-one, Gateway offline" }));
    expect(onSelect).toHaveBeenCalledWith(link.id);
    const input = { projectId: link.project_id, runtimeLinks: [link], selectedId: link.id };
    const target = openProjectNexusLink(ui.store.getSnapshot(), input);
    expect(target).toEqual(openProjectNexusLink(snapshotWith({}), input));
    expect(target.surfaceId).not.toBe("nexus");
    expect(ui.conversationRows).not.toHaveBeenCalled();
  });

  it("is unavailable while no Gateway is connected", () => {
    const listed = projectNexusLinks(
      [runtimeLink("nexus-thread", "thread-one")],
      snapshotWith({ status: { configured: true, connected: false, gatewayUrl: GATEWAY } }),
      "project-7",
    );
    expect(listed.threads[0]!.resolution).toEqual({ state: "unavailable", reason: "Nexus is not connected" });
  });

  // project bar (C-019, C-020): the fleet (agents) first, then channels.
  it("lists linked agents first, then channels, with channel terminology throughout", () => {
    render(view({ runtimeLinkActions: fakeActions() }));
    expect(screen.getAllByRole("region").map(region => region.getAttribute("aria-label"))).toEqual([
      "Linked agents", "Linked channels",
    ]);
    expect(document.body.textContent).toContain("No channels linked");
    expect(document.body.textContent).not.toMatch(/thread/i);
    expect(screen.queryByLabelText(/thread/i)).toBeNull();
  });

  it("shows a saved manager without offering a replacement while the roster is offline", () => {
    const ui = { ...fakeUi({ members: [], gatewayOffline: true }), ctx: { backend: { invoke: vi.fn() } } };
    render(<ProjectWidgetManagerContext.Provider value={{ linkId: "link-sender", menuItems: new Map(), status: null }}>
      {view({ ui, mode: "expanded", agentLaunch: { projectName: "Atlas", folders: [] },
        runtimeLinks: [agentLink("sender", { metadata: { label: "Sender" } })] })}
    </ProjectWidgetManagerContext.Provider>);
    const card = within(screen.getByRole("region", { name: "Project manager" }));
    expect(card.getByText("Sender").closest(".nx-project-agent-chip")).toBeTruthy();
    const roster = within(screen.getByRole("region", { name: "Linked agents" }));
    expect(roster.getByText("Sender").closest(".nx-project-agent-chip")).toBeTruthy();
    expect(roster.getByText("Project manager")).toBeTruthy();
    expect(roster.queryByText("PM")).toBeNull();
    expect(card.queryByText(/Choose Make PM/)).toBeNull();
    expect(card.queryByRole("button")).toBeNull();
  });

  it("puts the designated PM first in the rail and keeps the other agents in stored order", () => {
    const names = ["maintainer", "sender", "coordinator", "scribe"];
    const ui = fakeUi({ members: names.map(name => member({ name, sessionId: name, agentId: name })) });
    const runtimeLinks = names.map(name => agentLink(name));
    const summary = (linkId: string | null) => (
      <ProjectWidgetManagerContext.Provider value={{ linkId, menuItems: new Map(), status: null }}>
        {view({ ui, runtimeLinks })}
      </ProjectWidgetManagerContext.Provider>
    );
    const { rerender } = render(summary("link-coordinator"));
    const rows = within(screen.getByRole("region", { name: "Linked agents" }));
    const order = () => rows.getAllByRole("button").map(row => row.getAttribute("aria-label")?.split(",")[0]);
    expect(order()).toEqual(["coordinator", "maintainer", "sender", "scribe"]);
    rerender(summary("link-scribe"));
    expect(order()).toEqual(["scribe", "maintainer", "sender", "coordinator"]);
    rerender(summary(null));
    expect(order()).toEqual(names);
  });

  it("omits real threads without an authoritative nexus-thread runtime link", () => {
    render(view({ runtimeLinks: [runtimeLink("nexus-thread", "thread-one")] }));

    expect(screen.getByRole("button", { name: /thread-one/ })).toBeTruthy();
    expect(screen.queryByText(/unlinked-thread/)).toBeNull();
  });

  it("deduplicates message redelivery by canonical row key", () => {
    expect(
      dedupeProjectThreadMessages([
        message("m1", "first"),
        message("m1", "duplicate"),
        message("m2", "second"),
      ]).map((row) => row.body),
    ).toEqual(["first", "second"]);
  });

  // Changed (was "lists a source-matching linked thread as refused"): the row
  // is a button that selects the link by its id (the host then opens it in
  // the right panel); the panel itself never reads thread history.
  it(
    "selects a source-matching linked thread by link id in the summary, without loading its history",
    async () => {
      const ui = fakeUi();
      const onSelect = vi.fn();
      render(
        view({
          ui,
          mode: "summary",
          runtimeLinks: [runtimeLink("nexus-thread", "thread-one")],
          selectedId: "link-thread-one",
          onSelect,
          runtimeLinkActions: fakeActions(),
        }),
      );
      await act(async () => {});
      const row = screen.getByRole("button", { name: "#thread-one, 1 member" });
      expect(row.getAttribute("aria-pressed")).toBe("true");
      expect(row.textContent).toContain("#thread-one");
      expect(row.title).toContain("#thread-one");
      const count = within(row).getByText("1");
      expect(count.querySelector("svg")).toBeTruthy();
      const menu = screen.getByRole("button", { name: "Actions for #thread-one" });
      expect(row.contains(menu)).toBe(false);
      expect(menu.querySelector("svg")).toBeTruthy();
      expect(menu.textContent).toBe("");
      fireEvent.click(row);
      expect(onSelect).toHaveBeenCalledWith("link-thread-one");
      expect(ui.conversationRows).not.toHaveBeenCalled();
      expect(screen.queryByText("message body")).toBeNull();
    },
  );

  // Kept from "never substitutes the first thread" (Amendment 5): no
  // selection, null or unknown, ever loads a thread.
  it.each([null, "missing-link"])("never substitutes a thread when the selection is %s", async (selectedId) => {
    const ui = fakeUi();
    const onSelect = vi.fn();
    render(
      view({ ui, mode: "summary", runtimeLinks: [runtimeLink("nexus-thread", "thread-one")], selectedId, onSelect }),
    );
    await act(async () => {});
    expect(onSelect).not.toHaveBeenCalled();
    expect(ui.conversationRows).not.toHaveBeenCalled();
  });

  // Kept: a store revision for the thread never triggers a history read here.
  it("never reads linked thread history, even when the thread's store revision changes", async () => {
    const harness = mutableUi();
    render(
      view({
        ui: harness.ui,
        mode: "summary",
        runtimeLinks: [runtimeLink("nexus-thread", "thread-one")],
        selectedId: "link-thread-one",
      }),
    );
    act(() => harness.bumpConversation("thread:thread-one"));
    await act(async () => {});
    expect(harness.ui.conversationRows).not.toHaveBeenCalled();
  });

  it("shows a legacy thread link as unresolved, with no button and no Unlink", async () => {
    const ui = fakeUi();
    const onSelect = vi.fn();
    render(
      view({
        ui,
        mode: "summary",
        runtimeLinks: [runtimeLink("nexus-thread", "thread-one", { source: null })],
        selectedId: "link-thread-one",
        runtimeLinkActions: fakeActions(),
        onSelect,
      }),
    );
    expect(screen.getByText("Unresolved source — relink required")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /thread-one/ })).toBeNull();
    const row = screen.getByTitle(/Unresolved source — relink required/);
    expect(within(row).getByText("#thread-one")).toBeTruthy();
    fireEvent.click(row);
    expect(onSelect).not.toHaveBeenCalled();
    await act(async () => {});
    expect(ui.conversationRows).not.toHaveBeenCalled();
  });

  it("shows a thread linked on another Gateway by its stored name, unavailable, with Unlink but no button", () => {
    render(
      view({
        runtimeLinks: [
          runtimeLink("nexus-thread", "far-thread", { source: OTHER_GATEWAY, metadata: { label: "far-thread" } }),
        ],
        runtimeLinkActions: fakeActions(),
      }),
    );
    expect(screen.getByText("#far-thread")).toBeTruthy();
    expect(screen.getByText("Linked on another Gateway")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^#far-thread/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Actions for #far-thread" })).toBeTruthy();
  });
});

describe("Nexus project integration: where the link chooser opens", () => {
  const atRect = (button: HTMLElement, top: number) =>
    vi.spyOn(button, "getBoundingClientRect").mockReturnValue({
      left: 341, right: 365, top, bottom: top + 24, width: 24, height: 24, x: 341, y: top, toJSON: () => ({}),
    } as DOMRect);
  const withHeight = (height: number) => {
    const before = window.innerHeight;
    Object.defineProperty(window, "innerHeight", { value: height, configurable: true });
    return () => Object.defineProperty(window, "innerHeight", { value: before, configurable: true });
  };
  const chooser = () => screen.getByRole("dialog", { name: "Link an agent or channel" });

  it("opens to the right of the +, its top aligned with the button, shrunk to the room below it", () => {
    const restore = withHeight(900);
    try {
      render(view({ ui: fakeUi({ members: [member({ name: "Sender", agentId: "a1", sessionId: "s1" })] }), runtimeLinkActions: fakeActions() }));
      atRect(linkButton(), 367);
      openPicker();
      const picker = document.querySelector(".nx-project-picker");
      expect(picker).toBe(chooser());
      expect(picker?.getAttribute("data-side")).toBe("right");
      expect(picker?.getAttribute("data-align")).toBe("start");
      expect(chooser().getAttribute("data-side")).toBe("right");
      // Never bottom-aligned with the button (which the collision shift then pinned to the window top).
      expect(chooser().getAttribute("data-align")).toBe("start");
      // The list scrolls inside the room below the button's top, in the window's padding.
      expect(chooser().style.getPropertyValue("--nx-picker-room")).toBe(`${900 - 367 - 8}px`);
    } finally {
      restore();
    }
  });

  it("does not shrink below a usable height near the window's bottom: the chooser moves up instead, inside the window", () => {
    const restore = withHeight(600);
    try {
      render(view({ ui: fakeUi({ members: [member({ name: "Sender", agentId: "a1", sessionId: "s1" })] }), runtimeLinkActions: fakeActions() }));
      atRect(linkButton(), 520);
      openPicker();
      expect(chooser().getAttribute("data-align")).toBe("start");
      expect(chooser().style.getPropertyValue("--nx-picker-room")).toBe("");
    } finally {
      restore();
    }
  });

  it("closes on Escape and opens again beside the +", async () => {
    render(view({ ui: fakeUi({ members: [member({ name: "Sender", agentId: "a1", sessionId: "s1" })] }), runtimeLinkActions: fakeActions() }));
    openPicker();
    fireEvent.keyDown(pickerInput(), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Link an agent or channel" })).toBeNull());
    openPicker();
    expect(chooser().getAttribute("data-align")).toBe("start");
  });
});

// T-33 (C-021 to C-025): in the project bar the same chooser also links an
// agent session, says where each item already is, and Unlink offers Undo.
describe("Nexus project integration: the project bar's chooser (host sessions)", () => {
  function barHost(overrides: Partial<ProjectLinkPickerHost> = {}): ProjectLinkPickerHost {
    return {
      projectId: "project-7",
      projectName: "Lens",
      sessions: [
        { id: "s-gw", title: "Gateway fix", detail: "2h ago", running: false, linked: false, alsoIn: ["Nexus"] },
        { id: "s-own", title: "Rail work", detail: "running", running: true, linked: true, linkedLabel: "In this project", alsoIn: [] },
      ],
      linkSession: vi.fn(async () => ({ ok: true, text: "Linked Gateway fix. It stays in its own project too." })),
      alsoIn: (kind, _source, targetId) => (kind === "nexus-agent" && targetId === "a_sender" ? ["Nexus"] : []),
      ...overrides,
    };
  }
  function renderInBar(host: ProjectLinkPickerHost, runtimeLinks: ProjectIntegrationRuntimeLink[] = []) {
    const ui = fakeUi({
      members: [member({ name: "Sender", agentId: "a_sender", sessionId: "s1" }), member({ name: "Bo", agentId: "a_bo", sessionId: "s2" })],
      threads: [{ name: "release", members: [], lastAt: 1 }],
    });
    render(
      <ProjectLinkPickerHostContext.Provider value={host}>
        {view({ ui, runtimeLinkActions: fakeActions(), runtimeLinks })}
      </ProjectLinkPickerHostContext.Provider>,
    );
  }

  it("lists Agents, Channels and Sessions, marks an item in another project, and disables what is already here", () => {
    renderInBar(barHost());
    fireEvent.click(screen.getByRole("button", { name: "Link an agent, channel or session" }));
    const chooser = screen.getByRole("dialog", { name: "Link an agent, channel or session" });
    expect(within(chooser).getAllByRole("group").map(group => group.getAttribute("aria-label"))).toEqual(["Agents", "Channels", "Sessions"]);
    const agentOption = within(within(chooser).getByRole("group", { name: "Agents" })).getByRole("option", { name: "Sender" });
    expect(agentOption.textContent).toContain("also in Nexus");
    expect(agentOption.getAttribute("aria-description")).toContain("also in Nexus");
    const sessions = within(chooser).getByRole("group", { name: "Sessions" });
    expect(within(sessions).getByRole("option", { name: "Gateway fix" }).textContent).toContain("also in Nexus");
    const ownRow = within(sessions).getByRole("option", { name: "Rail work" });
    expect(ownRow.hasAttribute("disabled")).toBe(true);
    expect(ownRow.textContent).toContain("In this project");
    expect(chooser.textContent).toContain("Linking does not move an agent session. It can belong to more than one project.");
  });

  it("links an agent session through the host and says it stays in its own project", async () => {
    const host = barHost();
    renderInBar(host);
    fireEvent.click(screen.getByRole("button", { name: "Link an agent, channel or session" }));
    fireEvent.click(within(screen.getByRole("group", { name: "Sessions" })).getByRole("option", { name: "Gateway fix" }));
    await waitFor(() => expect(host.linkSession).toHaveBeenCalledWith("s-gw"));
    expect(await screen.findByText("Linked Gateway fix. It stays in its own project too.")).toBeTruthy();
  });

  it("heads the bar's agent list with the host's FLEET label (no Agents title) and puts channels after it with a count", () => {
    renderInBar(barHost(), [agentLink("a_sender"), runtimeLink("nexus-thread", "release")]);
    expect(screen.queryByRole("heading", { name: "Agents" })).toBeNull();
    expect(screen.getByRole("heading", { name: /^Channels/ }).textContent).toMatch(/Channels\s*1/);
  });
});

describe("Nexus project integration: Unlink with Undo (C-025)", () => {
  it("unlinks only the association, says the agent stays, and Undo links it again", async () => {
    const actions = fakeActions();
    render(view({
      ui: fakeUi({ members: [member({ name: "sender", agentId: "a_sender", sessionId: "s_sender" })] }),
      runtimeLinks: [agentLink("a_sender")],
      runtimeLinkActions: actions,
    }));
    openActions("sender");
    fireEvent.click(screen.getByRole("menuitem", { name: "Unlink" }));
    expect(await screen.findByText("Unlinked sender. The agent itself stays.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(actions.add).toHaveBeenCalledWith(expect.objectContaining({
      kind: "nexus-agent", source: GATEWAY, targetId: "a_sender",
    })));
    expect(await screen.findByText("Linked sender again.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
  });
});

describe("Nexus project integration: linking threads", () => {
  it("keeps both section headers above their own rows and remembers each disclosure on reopen", () => {
    const ui = fakeUi({
      members: [member({ name: "Sender", agentId: "a1", sessionId: "s1" })],
      threads: [{ name: "release", members: [], lastAt: 1 }],
    });
    render(view({ ui, runtimeLinkActions: fakeActions() }));
    openPicker();
    const header = (name: string) => screen.getByRole("button", { name: new RegExp(`^${name} 1$`) });
    for (const name of ["Agents", "Channels"]) {
      const button = header(name);
      expect(button.getAttribute("aria-expanded")).toBe("true");
      const rows = document.getElementById(button.getAttribute("aria-controls")!);
      expect(rows?.classList.contains("nx-project-picker-rows")).toBe(true);
      expect(rows?.contains(button)).toBe(false);
    }
    fireEvent.click(header("Agents"));
    expect(header("Agents").getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("option", { name: "Sender" })).toBeNull();
    expect(screen.getByRole("option", { name: "#release" })).toBeTruthy();
    fireEvent.keyDown(header("Agents"), { key: "Escape" });
    openPicker();
    expect(header("Agents").getAttribute("aria-expanded")).toBe("false");

    fireEvent.change(pickerInput(), { target: { value: "send" } });
    expect(header("Agents").getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("option", { name: "Sender" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Channels 0" })).toBeTruthy();
    expect(within(screen.getByRole("group", { name: "Channels" })).getByText("No matches")).toBeTruthy();
    fireEvent.change(pickerInput(), { target: { value: "" } });
    expect(header("Agents").getAttribute("aria-expanded")).toBe("false");
    fireEvent.keyDown(header("Agents"), { key: "ArrowRight" });
    expect(header("Agents").getAttribute("aria-expanded")).toBe("true");
    fireEvent.keyDown(header("Channels"), { key: "ArrowLeft" });
    expect(header("Channels").getAttribute("aria-expanded")).toBe("false");
    fireEvent.keyDown(header("Channels"), { key: "Enter" });
    expect(header("Channels").getAttribute("aria-expanded")).toBe("true");
  });

  it("moves from the last eligible agent to the first eligible channel with the arrow keys", () => {
    render(view({
      ui: fakeUi({
        members: [member({ name: "Sender", agentId: "a1", sessionId: "s1" })],
        threads: [
          { name: "linked", members: [], lastAt: 1 },
          { name: "release", members: [], lastAt: 2 },
        ],
      }),
      runtimeLinks: [runtimeLink("nexus-thread", "linked")],
      runtimeLinkActions: fakeActions(),
    }));
    openPicker();
    const input = pickerInput();
    const activeLabel = () => document.getElementById(input.getAttribute("aria-activedescendant")!)?.getAttribute("aria-label");
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(activeLabel()).toBe("Sender");
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(activeLabel()).toBe("#release");
    fireEvent.keyDown(input, { key: "ArrowUp" });
    expect(activeLabel()).toBe("Sender");
  });

  it("opens one searchable picker with both groups and checked, disabled local links", () => {
    const actions = fakeActions();
    render(view({
      ui: fakeUi({
        members: [member({ name: "sender", agentId: "a_sender", sessionId: "s_sender" })],
        threads: [
          { name: "zeta", members: [], lastAt: 1 },
          { name: "alpha", members: ["sender"], lastAt: 2 },
          { name: "linked", members: [], lastAt: 3 },
        ],
      }),
      runtimeLinks: [
        agentLink("a_sender"), runtimeLink("nexus-thread", "linked"),
        runtimeLink("nexus-thread", "zeta", { id: "link-zeta-b", source: OTHER_GATEWAY }),
      ],
      runtimeLinkActions: actions,
    }));
    expect(document.querySelector("select")).toBeNull();
    expect(screen.queryByRole("listbox")).toBeNull();
    openPicker();
    expect(document.querySelector("select")).toBeNull();
    const list = screen.getByRole("dialog", { name: "Link an agent or channel" });
    expect(within(list).getAllByRole("group")).toEqual([
      within(list).getByRole("group", { name: "Agents" }),
      within(list).getByRole("group", { name: "Channels" }),
    ]);
    expect(pickerInput()).toBe(document.activeElement);
    const channels = within(list).getByRole("group", { name: "Channels" });
    expect(within(channels).getAllByRole("option")).toEqual(
      ["#alpha", "#linked", "#zeta"].map(name => within(channels).getByRole("option", { name })),
    );
    for (const name of [/sender/, /#linked/]) {
      const option = within(list).getByRole("option", { name });
      expect(option.getAttribute("aria-disabled")).toBe("true");
      expect(option.getAttribute("aria-selected") === "true" || option.getAttribute("aria-checked") === "true").toBe(true);
      fireEvent.click(option);
    }
    expect(within(list).getByRole("option", { name: "sender" }).querySelector(".nx-identicon")).toBeTruthy();
    expect(within(list).getByRole("option", { name: "sender" }).querySelector(".nx-project-presence")).toBeTruthy();
    expect(within(channels).getByRole("option", { name: "#alpha" }).textContent).toContain("1");
    expect(actions.add).not.toHaveBeenCalled();
    expect(within(channels).getByRole("option", { name: /#zeta/ }).getAttribute("aria-disabled")).not.toBe("true");
    expect(document.body.textContent).not.toMatch(/thread/i);
    expect(screen.queryByLabelText(/thread/i)).toBeNull();
  });

  it("links the chosen thread by its exact name and the exact Gateway URL, with the name as its label", async () => {
    const actions = fakeActions();
    render(view({ runtimeLinkActions: actions }));
    linkThread("unlinked-thread");
    await waitFor(() => expect(actions.add).toHaveBeenCalledTimes(1));
    expect(actions.add).toHaveBeenCalledWith({
      kind: "nexus-thread",
      source: GATEWAY,
      targetId: "unlinked-thread",
      metadata: { label: "unlinked-thread" },
    });
    expect(await screen.findByText("Linked #unlinked-thread.")).toBeTruthy();
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("re-reads the store at the click: a thread gone since is not linked", async () => {
    const harness = mutableUi();
    const actions = fakeActions();
    render(view({ ui: harness.ui, runtimeLinkActions: actions }));
    openPicker();
    const option = screen.getByRole("option", { name: /#unlinked-thread/ });
    harness.setThreadsQuietly([{ name: "thread-one", members: [], lastAt: 1 }]);
    fireEvent.click(option);
    expect(await screen.findByText("That channel is no longer on this Gateway; nothing was saved.")).toBeTruthy();
    expect(actions.add).not.toHaveBeenCalled();
  });

  it("filters by name, supports arrow keys and Enter, and dismisses with Escape", async () => {
    const actions = fakeActions();
    render(view({
      ui: fakeUi({
        members: [member({ name: "operator", agentId: "a_op", sessionId: "s_op" })],
        threads: [
          { name: "ops-a", members: [], lastAt: 1 },
          { name: "ops-b", members: [], lastAt: 2 },
          { name: "release", members: [], lastAt: 3 },
        ],
      }),
      runtimeLinkActions: actions,
    }));
    openPicker();
    const input = pickerInput();
    fireEvent.change(input, { target: { value: "OPS" } });
    expect(screen.getAllByRole("option")).toHaveLength(2);
    expect(screen.queryByRole("option", { name: /release|operator/ })).toBeNull();
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(actions.add).not.toHaveBeenCalled();
    openPicker();
    const reopened = pickerInput();
    fireEvent.change(reopened, { target: { value: "OPS" } });
    fireEvent.keyDown(reopened, { key: "ArrowDown" });
    const afterDown = reopened.getAttribute("aria-activedescendant");
    fireEvent.keyDown(reopened, { key: "ArrowUp" });
    const afterUp = reopened.getAttribute("aria-activedescendant");
    expect(afterUp).toBeTruthy();
    expect(afterUp).not.toEqual(afterDown);
    const activeName = document.getElementById(afterUp!)?.getAttribute("aria-label");
    fireEvent.keyDown(reopened, { key: "Enter" });
    await waitFor(() => expect(actions.add).toHaveBeenCalledTimes(1));
    expect(actions.add).toHaveBeenCalledWith(expect.objectContaining({ targetId: activeName?.slice(1) }));
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("refuses a decorated source before calling add, with no second copy of the reason", async () => {
    const actions = fakeActions();
    render(
      view({
        ui: fakeUi({ status: { configured: true, connected: true, gatewayUrl: "http://127.0.0.1:7777?token=1" } }),
        runtimeLinkActions: actions,
      }),
    );
    const button = linkButton();
    expect(button.closest("[title]")?.getAttribute("title")).toMatch(/can't be saved as a link source/);
    expect(button.disabled).toBe(true);
    fireEvent.click(button);
    await act(async () => {});
    expect(actions.add).not.toHaveBeenCalled();
  });

  it.each<[RuntimeLinkResult, string]>([
    [refusal("owner_conflict"), "This channel is already linked to this project from somewhere else; nothing was changed."],
    [refusal("kind_not_declared"), "This panel is not allowed to link channels; nothing was saved."],
    [refusal("unknown"), "Outcome unknown, not retried."],
  ])("words the %s refusal for threads and never retries", async (result, text) => {
    const actions = fakeActions({ add: result });
    render(view({ runtimeLinkActions: actions }));
    linkThread("unlinked-thread");
    expect(await screen.findByText(text)).toBeTruthy();
    await act(async () => {});
    expect(actions.add).toHaveBeenCalledTimes(1);
  });

  it("unlinks a thread by its link id", async () => {
    const actions = fakeActions();
    render(view({ runtimeLinks: [runtimeLink("nexus-thread", "thread-one")], runtimeLinkActions: actions }));
    openActions("#thread-one");
    fireEvent.click(screen.getByRole("menuitem", { name: "Unlink" }));
    await waitFor(() => expect(actions.remove).toHaveBeenCalledWith({ id: "link-thread-one" }));
    expect(actions.remove).toHaveBeenCalledTimes(1);
  });
});

describe("Nexus project integration: linking agents", () => {
  it("lists only agents with a Gateway identity on the connected Gateway, once each", () => {
    render(
      view({
        ui: fakeUi({
          members: [
            member({ name: "sender", agentId: "a_sender", sessionId: "s_sender_1" }),
            member({ name: "sender", agentId: "a_sender", sessionId: "s_sender_2", presence: "offline" }),
            member({ name: "human", agentId: null, sessionId: "s_human", agent: "human" }),
            member({ name: "staged", agentId: "", sessionId: "s_staged" }),
            member({ name: "internal", agentId: "a_internal", sessionId: "s_int", agent: "egregore" }),
            member({ name: "bo", agentId: "a_bo", sessionId: "s_bo" }),
          ],
        }),
        runtimeLinkActions: fakeActions(),
      }),
    );
    openPicker();
    const options = within(screen.getByRole("group", { name: "Agents" })).getAllByRole("option");
    expect(options).toHaveLength(2);
    expect(options[0]?.textContent).toContain("bo");
    expect(options[1]?.textContent).toContain("sender");
  });

  it("tells two agents with the same name apart in the picker", () => {
    render(
      view({
        ui: fakeUi({
          members: [
            member({ name: "sender", agentId: "a_sender_one", sessionId: "s1" }),
            member({ name: "sender", agentId: "a_sender_two", sessionId: "s2" }),
          ],
        }),
        runtimeLinkActions: fakeActions(),
      }),
    );
    openPicker();
    const group = within(screen.getByRole("group", { name: "Agents" }));
    expect(group.getByRole("option", { name: /sender \(a_sender_one\)/ })).toBeTruthy();
    expect(group.getByRole("option", { name: /sender \(a_sender_two\)/ })).toBeTruthy();
  });

  it("links the chosen agent by its Gateway identity and the exact Gateway URL", async () => {
    const actions = fakeActions();
    render(
      view({
        ui: fakeUi({ members: [member({ name: "sender", agentId: "a_sender", sessionId: "s_sender" })] }),
        runtimeLinkActions: actions,
      }),
    );
    linkAgent("sender");
    await waitFor(() => expect(actions.add).toHaveBeenCalledTimes(1));
    expect(actions.add).toHaveBeenCalledWith({
      kind: "nexus-agent",
      source: GATEWAY,
      targetId: "a_sender",
      metadata: { label: "sender" },
    });
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("refuses a replaced channel even when its name and Gateway are unchanged", async () => {
    const actions = fakeActions();
    const channel = { name: "surveyor", threadId: "first", members: [], lastAt: 1 };
    const harness = mutableUi({ threads: [channel] });
    render(view({ runtimeLinkActions: actions, ui: harness.ui }));
    openPicker();
    const option = screen.getByRole("option", { name: /surveyor/ });
    harness.setThreadsQuietly([{ ...channel, threadId: "replacement" }]);
    fireEvent.click(option);
    expect(actions.add).not.toHaveBeenCalled();
    await screen.findByRole("alert");
  });

  it("refuses an option captured before the connected Gateway changed", async () => {
    const actions = fakeActions();
    const harness = mutableUi({ members: [member({ name: "sender", agentId: "a_sender", sessionId: "s1" })] });
    render(view({ runtimeLinkActions: actions, ui: harness.ui }));
    openPicker();
    const option = screen.getByRole("option", { name: "sender" });
    harness.setGatewayQuietly(OTHER_GATEWAY);
    fireEvent.click(option);
    await screen.findByRole("alert");
    expect(actions.add).not.toHaveBeenCalled();
  });

  it.each([
    ["empty", ""],
    ["whitespace-only", "   "],
    ["over 512 characters", `http://127.0.0.1:7777/${"x".repeat(512)}`],
    ["a control character", "http://127.0.0.1:7777\u0007"],
    ["userinfo", "http://user:pass@127.0.0.1:7777"],
    ["a query", "http://127.0.0.1:7777?token=1"],
    ["an empty query", "http://127.0.0.1:7777?"],
    ["a fragment", "http://127.0.0.1:7777#x"],
    ["a non-http scheme", "ws://127.0.0.1:7777"],
    ["no host", "http://"],
    ["a non-loopback host", "http://10.0.0.5:7777"],
  ])("refuses a source with %s before calling add", async (_label, gatewayUrl) => {
    const actions = fakeActions();
    render(
      view({
        ui: fakeUi({
          status: { configured: true, connected: true, gatewayUrl },
          members: [member({ name: "sender", agentId: "a_sender", sessionId: "s_sender" })],
        }),
        runtimeLinkActions: actions,
      }),
    );
    const button = linkButton();
    expect(button.closest("[title]")?.getAttribute("title")).toMatch(/can't be saved as a link source/);
    expect(button.disabled).toBe(true);
    fireEvent.click(button);
    await act(async () => {});
    expect(actions.add).not.toHaveBeenCalled();
  });

  it("checks the raw source without normalising it", () => {
    expect(gatewaySourceProblem("http://127.0.0.1:7777")).toBeNull();
    expect(gatewaySourceProblem("http://localhost:7777/")).toBeNull();
    expect(gatewaySourceProblem("https://[::1]:7777")).toBeNull();
    expect(gatewaySourceProblem("http://LOCALHOST:7777")).toBeNull();
    expect(gatewaySourceProblem(" http://127.0.0.1:7777")).not.toBeNull();
    expect(gatewaySourceProblem("http://127.0.0.1:7777/p@th")).toBeNull();
    expect(gatewaySourceProblem("http://a@127.0.0.1:7777")).not.toBeNull();
    expect(gatewaySourceProblem(null)).not.toBeNull();
  });

  it.each<[RuntimeLinkResult, string]>([
    [refusal("owner_conflict"), "This agent is already linked to this project from somewhere else; nothing was changed."],
    [refusal("invalid"), "Projects refused the link as invalid; nothing was saved."],
    [refusal("unavailable"), "Projects is unavailable; nothing was saved."],
    [refusal("kind_not_declared"), "This panel is not allowed to link agents; nothing was saved."],
    [{ status: "refused", code: "retired", committed: false, message: "x" }, "This view closed before the link was sent; nothing was saved."],
    [{ status: "refused", code: "retired", committed: true, message: "x" }, "The link was saved, but this view closed before the result returned."],
    [refusal("unknown"), "Outcome unknown, not retried."],
  ])("renders the %s refusal and never retries", async (result, text) => {
    const actions = fakeActions({ add: result });
    render(
      view({
        ui: fakeUi({ members: [member({ name: "sender", agentId: "a_sender", sessionId: "s_sender" })] }),
        runtimeLinkActions: actions,
      }),
    );
    linkAgent("sender");
    expect(await screen.findByText(text)).toBeTruthy();
    await act(async () => {});
    expect(actions.add).toHaveBeenCalledTimes(1);
  });

  it("has no link control when the host gives no writer", () => {
    render(view({ ui: fakeUi({ members: [member({ name: "sender", agentId: "a_sender", sessionId: "s1" })] }) }));
    expect(screen.queryByRole("button", { name: "Link an agent or channel" })).toBeNull();
  });

  it("disables the link control with a reason when no Gateway is connected", () => {
    render(
      view({
        ui: fakeUi({ status: { configured: true, connected: false, gatewayUrl: GATEWAY } }),
        runtimeLinkActions: fakeActions(),
      }),
    );
    const button = linkButton();
    expect(button.disabled).toBe(true);
    expect(button.closest("[title]")?.getAttribute("title")).toMatch(/connect.*gateway/i);
    fireEvent.click(button);
    expect(screen.queryByRole("listbox")).toBeNull();
  });
});

describe("Nexus project integration: linked agents", () => {
  it("resolves a link by agent id, so a renamed agent shows its current name and presence", () => {
    render(
      view({
        ui: fakeUi({
          members: [member({ name: "sender-renamed", agentId: "a_sender", sessionId: "s_sender", presence: "busy" })],
        }),
        runtimeLinks: [agentLink("a_sender", { metadata: { label: "sender" } })],
      }),
    );
    const row = screen.getByRole("button", { name: /sender-renamed/ });
    expect(row.textContent).toContain("busy");
    expect(screen.queryByText("sender")).toBeNull();
  });

  it("resolves a relaunched local agent by stored name when its old agent id is gone, while refusing ambiguous duplicates", () => {
    const { unmount } = render(
      view({
        ui: fakeUi({ members: [member({ name: "sender", agentId: "a_new_sender", sessionId: "s_new_sender" })] }),
        runtimeLinks: [agentLink("a_sender", { metadata: { label: "sender" } })],
      }),
    );
    expect(screen.getByRole("button", { name: /sender/ })).toBeTruthy();
    expect(screen.queryByText("Not on this Gateway")).toBeNull();
    unmount();

    render(
      view({
        ui: fakeUi({
          members: [
            member({ name: "sender", agentId: "a_sender_1", sessionId: "s_1" }),
            member({ name: "sender", agentId: "a_sender_2", sessionId: "s_2" }),
          ],
        }),
        runtimeLinks: [agentLink("a_sender", { metadata: { label: "sender" } })],
      }),
    );
    expect(screen.queryByRole("button", { name: /sender/ })).toBeNull();
    expect(screen.getByText("More than one agent named sender on this Gateway")).toBeTruthy();
  });

  it("shows the same agent id linked on another Gateway as unavailable", () => {
    render(
      view({
        ui: fakeUi({ members: [member({ name: "sender", agentId: "a_sender", sessionId: "s_sender" })] }),
        runtimeLinks: [agentLink("a_sender", { source: OTHER_GATEWAY, metadata: { label: "sender" } })],
      }),
    );
    expect(screen.queryByRole("button", { name: /sender/ })).toBeNull();
    expect(screen.getByText("Linked on another Gateway")).toBeTruthy();
  });

  it("shows a null-source agent link as unresolved with no remove and no open", () => {
    render(
      view({
        ui: fakeUi({ members: [member({ name: "sender", agentId: "a_sender", sessionId: "s_sender" })] }),
        runtimeLinks: [agentLink("a_sender", { source: null, metadata: { label: "sender" } })],
        runtimeLinkActions: fakeActions(),
      }),
    );
    expect(screen.getByText("Unresolved source — relink required")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Actions for sender" })).toBeNull();
    expect(screen.queryByRole("button", { name: /^sender/ })).toBeNull();
  });

  it("lists a link created outside this panel without an Unlink control", () => {
    render(
      view({
        ui: fakeUi({ members: [member({ name: "sender", agentId: "a_sender", sessionId: "s_sender" })] }),
        runtimeLinks: [agentLink("a_sender", { provider_id: null, integration_id: null })],
        runtimeLinkActions: fakeActions(),
      }),
    );
    expect(screen.getByRole("button", { name: /^sender/ })).toBeTruthy();
    // The row's hover is its details card, so the note is in its accessible name, not a title.
    expect(screen.getByRole("button", { name: /^sender/ }).getAttribute("aria-label")).toContain("Linked outside this panel");
    expect(screen.getByRole("button", { name: /^sender/ }).getAttribute("title")).toBeNull();
    expect(screen.queryByRole("button", { name: "Actions for sender" })).toBeNull();
  });

  it("removes its own link by id and explains a not_found refusal", async () => {
    const actions = fakeActions({ remove: refusal("not_found") });
    render(
      view({
        ui: fakeUi({ members: [member({ name: "sender", agentId: "a_sender", sessionId: "s_sender" })] }),
        runtimeLinks: [agentLink("a_sender")],
        runtimeLinkActions: actions,
      }),
    );
    openActions("sender");
    fireEvent.click(screen.getByRole("menuitem", { name: "Unlink" }));
    expect(
      await screen.findByText("This link was not created here and can't be removed from this panel."),
    ).toBeTruthy();
    expect(actions.remove).toHaveBeenCalledTimes(1);
    expect(actions.remove).toHaveBeenCalledWith({ id: "link-a_sender" });
    expect(screen.getByRole("button", { name: /^sender/ })).toBeTruthy();
  });

  it("selects an agent by its link id", () => {
    const onSelect = vi.fn();
    render(
      view({
        ui: fakeUi({ members: [member({ name: "sender", agentId: "a_sender", sessionId: "s_sender" })] }),
        runtimeLinks: [agentLink("a_sender")],
        onSelect,
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: /sender/ }));
    expect(onSelect).toHaveBeenCalledWith("link-a_sender");
  });
});

describe("Nexus project integration: compact rows", () => {
  /** Visible words only: visually hidden labels removed. */
  const visibleText = (node: Element) => {
    const copy = node.cloneNode(true) as Element;
    copy.querySelectorAll(".nx-project-sr").forEach((hidden) => hidden.remove());
    return copy.textContent ?? "";
  };

  it("draws a linked agent as its avatar, name and presence dot; the presence word is its hidden label and its details card", async () => {
    render(
      view({
        ui: fakeUi({
          members: [
            member({ name: "inspector", agentId: "a_inspector", sessionId: "s_inspector", presence: "online" }),
            member({ name: "relayer", agentId: "a_relayer", sessionId: "s_relayer", presence: "offline" }),
          ],
        }),
        runtimeLinks: [agentLink("a_inspector"), agentLink("a_relayer")],
      }),
    );
    const projectAgentButton = screen.getByRole("button", { name: "inspector, online" });
    expect(projectAgentButton.querySelector("svg.nx-identicon")).toBeTruthy();
    expect(projectAgentButton.querySelector(".nx-project-presence")?.getAttribute("data-state")).toBe("online");
    // No native title: the hover is the details card, which states the presence.
    expect(projectAgentButton.getAttribute("title")).toBeNull();
    expect(visibleText(projectAgentButton)).toBe("inspector");
    fireEvent.pointerEnter(projectAgentButton, { pointerType: "mouse" });
    fireEvent.pointerMove(projectAgentButton, { pointerType: "mouse" });
    const card = await screen.findByRole("region", { name: "inspector details" }, { timeout: 2000 });
    expect(card.querySelector(".nx-adp-state")?.getAttribute("data-state")).toBe("online");
    expect(card.querySelector(".nx-adp-state")?.textContent).toBe("Quiet");
    const relayer = screen.getByRole("button", { name: "relayer, offline" });
    expect(relayer.querySelector(".nx-project-presence")?.getAttribute("data-state")).toBe("offline");
    expect(visibleText(relayer)).toBe("relayer");
  });

  it("puts actions in an icon menu and unavailable link reasons on the row hover", () => {
    render(
      view({
        ui: fakeUi({ members: [member({ name: "sender", agentId: "a_sender", sessionId: "s_sender" })] }),
        runtimeLinks: [
          agentLink("a_sender"),
          agentLink("a_gone", { metadata: { label: "gone" } }),
          agentLink("a_ext", { provider_id: null, integration_id: null, metadata: { label: "ext" } }),
        ],
        runtimeLinkActions: fakeActions(),
      }),
    );
    const menu = screen.getByRole("button", { name: "Actions for sender" });
    expect(visibleText(menu)).toBe("");
    expect(menu.querySelector("svg")).toBeTruthy();
    const gone = screen.getByText("gone").closest(".nx-project-link-main")!;
    expect(gone.getAttribute("title")).toBe("Not on this Gateway");
    expect(visibleText(gone)).toBe("gone");
    const external = screen.getByText("ext").closest(".nx-project-link-main")!;
    expect(external.getAttribute("title")).toContain("Linked outside this panel");
    expect(visibleText(external)).toBe("ext");
  });

  it("says no agent or channel is linked in one quiet line each, and keeps why linking is off behind hover", () => {
    render(
      view({
        ui: fakeUi({ status: { configured: true, connected: false } as NexusStatus }),
        runtimeLinkActions: fakeActions(),
      }),
    );
    expect(screen.getByText("No agents linked")).toBeTruthy();
    expect(screen.getByText("No channels linked")).toBeTruthy();
    const button = linkButton();
    expect(button.closest("[title]")?.getAttribute("title")).toMatch(/connect.*gateway/i);
    expect(visibleText(document.body)).not.toMatch(/connect.*gateway/i);
  });
});

describe("project agent launch", () => {
  const fromThread = {
    projectName: "Atlas",
    folders: [{ id: "repo", label: "Server", path: "/workspace/server" }],
    request: { id: "thread-4", action: "launch" as const, initialPrompt: "Review TH-4." },
  };
  function setup() {
    const store = mutableUi({
      threads: [{ name: "testing", threadId: "th_1", members: [], lastAt: 10 }],
      members: [member({ name: "Implementer", agentId: "a_implementer", sessionId: "s_implementer" })],
    });
    const invoke = vi.fn().mockResolvedValue({ name: "Sender", sessionId: "s_sender" });
    const addThreadMember = vi.fn().mockResolvedValue(undefined);
    const actions = fakeActions();
    const ui = { ...store.ui, readHarnessAvailability: async () => null, ctx: { backend: { invoke } }, addThreadMember };
    const props = { mode: "expanded" as const, ui, agentLaunch: fromThread, runtimeLinkActions: actions };
    const host = render(view(props));
    return { store, invoke, addThreadMember, actions, props, host };
  }
  const review = () => fireEvent.click(screen.getByRole("button", { name: "Review launch" }));
  const confirm = () => fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Launch agent" }));

  it("keeps thread launch dialog-only until dismissed and leaves Jobs on its own route", async () => {
    const store = mutableUi({ members: [member({ name: "Implementer", agentId: "a_implementer", sessionId: "s_implementer" })] });
    const onConsumed = vi.fn();
    const invoke = vi.fn();
    const ui = { ...store.ui, readHarnessAvailability: async () => null, ctx: { backend: { invoke } } };
    const props = { mode: "expanded" as const, ui, runtimeLinkActions: fakeActions() };
    const host = render(view({ ...props, agentLaunch: { ...fromThread, dialogOnly: true, onConsumed } }));
    const dialog = await screen.findByRole("dialog");
    expect(onConsumed).not.toHaveBeenCalled();
    expect(screen.queryByText("Scheduled jobs")).toBeNull();
    expect(screen.queryByRole("heading", { name: "Agents" })).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(onConsumed).toHaveBeenCalledWith("thread-4");
    expect(invoke).not.toHaveBeenCalled();
    host.rerender(view({ ...props, agentLaunch: { projectName: "Atlas", folders: [] } }));
    expect(screen.getByRole("heading", { name: "Agents" })).toBeTruthy();
    expect(screen.queryByText("Scheduled jobs")).toBeNull();
  });

  it("reviews a thread task, links only the returned session and retries only the failed join", async () => {
    const { store, invoke, actions, addThreadMember } = setup();
    addThreadMember.mockRejectedValueOnce(new Error("not available"));
    invoke.mockImplementationOnce(async () => {
      store.setMembers([member({ name: "Sender", sessionId: "s_sender", agentId: "a_sender" })]);
      return { name: "Sender", sessionId: "s_sender" };
    });
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Sender" } });
    expect(screen.getByDisplayValue("Review TH-4.")).toBeTruthy();
    fireEvent.click(screen.getByRole("checkbox", { name: /testing/ }));
    review();
    expect(invoke).not.toHaveBeenCalled();
    expect(within(screen.getByRole("dialog")).getByText("Review TH-4.")).toBeTruthy();
    confirm();
    const retry = await screen.findByRole("button", { name: /Retry.*testing/ });
    expect(invoke).toHaveBeenCalledWith("agent_launch", expect.objectContaining({
      name: "Sender", project: "Atlas", cwd: "/workspace/server", initialPrompt: expect.stringContaining("Review TH-4."),
    }));
    expect(actions.add).toHaveBeenCalledWith(expect.objectContaining({ targetId: "a_sender", source: GATEWAY }));
    fireEvent.click(retry);
    await waitFor(() => expect(addThreadMember).toHaveBeenCalledTimes(2));
    expect(addThreadMember).toHaveBeenCalledWith("testing", "Sender", { gatewayUrl: GATEWAY, sourceEpoch: 0, threadId: "th_1" });
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(actions.add).toHaveBeenCalledTimes(1);
  });

  it("blocks a duplicate name and refuses a gateway change between review and confirm", () => {
    const { store, invoke } = setup();
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "implementer" } });
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Review launch" }).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Sender" } });
    review();
    store.setGatewayQuietly(OTHER_GATEWAY);
    confirm();
    expect(screen.getByRole("alert").textContent).toMatch(/Gateway|changed/i);
    expect(invoke).not.toHaveBeenCalled();
  });

  it("checks an interrupted launch without replaying it or linking a namesake", async () => {
    const { invoke, store, actions } = setup();
    invoke.mockRejectedValueOnce(new Error("lost connection"));
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Sender" } });
    review();
    confirm();
    const check = await screen.findByRole("button", { name: "Check runtime" });
    act(() => store.setMembers([member({ name: "Sender", sessionId: "other", agentId: "a_other" })]));
    fireEvent.click(check);
    await screen.findByText(/Verify its session/);
    expect(invoke).toHaveBeenCalledOnce();
    expect(actions.add).not.toHaveBeenCalled();
  });

  it("waits for the receipt session and only links that session on refresh", async () => {
    const { invoke, store, actions } = setup();
    invoke.mockImplementationOnce(async () => {
      store.setMembers([member({ name: "Sender", sessionId: "other", agentId: "a_other" })]);
      return { name: "Sender", sessionId: "s_sender" };
    });
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Sender" } });
    review();
    confirm();
    const check = await screen.findByRole("button", { name: "Check runtime" });
    expect(actions.add).not.toHaveBeenCalled();
    act(() => store.setMembers([member({ name: "Sender", sessionId: "s_sender", agentId: "a_sender" })]));
    fireEvent.click(check);
    await screen.findByText(/Project link · Linked/);
    expect(actions.add).toHaveBeenCalledWith(expect.objectContaining({ targetId: "a_sender" }));
    expect(invoke).toHaveBeenCalledOnce();
  });

  it("can skip the project link and join nothing", async () => {
    const { invoke, actions, addThreadMember } = setup();
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Sender" } });
    fireEvent.click(screen.getByRole("checkbox", { name: /Link to Atlas/ }));
    review();
    confirm();
    await screen.findByText("Project link skipped");
    expect(actions.add).not.toHaveBeenCalled();
    expect(addThreadMember).not.toHaveBeenCalled();
    expect(invoke).toHaveBeenCalledOnce();
  });

  it("cannot link a late launch to a different project", async () => {
    const { host, props, store, invoke, actions } = setup();
    let finish!: (value: unknown) => void;
    invoke.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Sender" } });
    review();
    confirm();
    host.rerender(view({ ...props, projectId: "another", agentLaunch: { projectName: "New", folders: [] } }));
    await act(async () => {
      store.setMembers([member({ name: "Sender", sessionId: "s_sender", agentId: "a_sender" })]);
      finish({ name: "Sender", sessionId: "s_sender" });
    });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(actions.add).not.toHaveBeenCalled();
  });
});

describe("Nexus project integration: expanded project hub (Nexus tab)", () => {
  it("declares the Agents project tab in the plugin manifest", () => {
    expect(nexusManifest.contributes.projectIntegrations[0]).toMatchObject({
      id: "nexus",
      projectTab: { label: "Agents" },
    });
  });

  it("opens Loops scoped to this project and its resolved Nexus links", async () => {
    const ui = fakeUi({ members: [member({ name: "mel", agentId: "a_mel", sessionId: "s_mel" })] });
    const invoke = vi.fn().mockResolvedValue({ loops: [], candidates: [], scheduler: "systemd", companion_ready: false });
    ui.ctx = { backend: { invoke } };
    const links = [
      agentLink("a_mel"),
      runtimeLink("nexus-thread", "thread-one"),
      runtimeLink("nexus-thread", "elsewhere", { source: OTHER_GATEWAY }),
    ];
    render(view({ mode: "expanded", ui, runtimeLinks: links }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("loops_list", {
      project: "project-7", targets: ["agent:a_mel", "agent:mel", "thread:thread-one"], gatewayUrl: GATEWAY,
    }));
    expect(screen.getByRole("button", { name: "New job" })).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Linked channels" })).toBeNull();
  });
});

describe("Nexus project integration: open", () => {
  const HOME = {
    extensionId: "lens.nexus",
    surfaceId: "nexus",
    params: { projectId: "project-7" },
  };

  // Changed (was the centre `nexus-conversation`): an agent link opens the
  // agent's chat as its own right-panel tab, bound to the exact identity.
  it("opens an agent link as a side chat bound to the captured current session and Gateway", () => {
    const harness = mutableUi({
      members: [member({ name: "sender", agentId: "a_sender", sessionId: "s_sender_1" })],
    });
    const binding = createProjectNexusIntegrationBinding(harness.ui);
    harness.setMembers([member({ name: "sender-renamed", agentId: "a_sender", sessionId: "s_sender_2" })]);

    expect(
      binding.open({
        projectId: "project-7",
        selectedId: "link-a_sender",
        runtimeLinks: [agentLink("a_sender")],
      }),
    ).toEqual({
      extensionId: "lens.nexus",
      surfaceId: "nexus-conversation",
      params: {
        mode: "session",
        target: "sender-renamed",
        agentId: "a_sender",
        sessionId: "s_sender_2",
        gatewayUrl: GATEWAY,
        projectId: "project-7",
      },
      title: "sender-renamed",
      chatBinding: {
        resolverId: "lens.nexus.conversation",
        target: { mode: "session", gatewayUrl: GATEWAY, agentId: "a_sender", sessionId: "s_sender_2" },
        bindingRef: {
          subject: { kind: "lens.plugins.nexus.agent", id: "a_sender", label: "sender-renamed" },
          title: "sender-renamed",
        },
      },
    });
  });

  it("opens a link made outside this panel the same way, by its exact agent", () => {
    const binding = createProjectNexusIntegrationBinding(
      fakeUi({ members: [member({ name: "sender", agentId: "a_sender", sessionId: "s_sender" })] }),
    );
    const external = agentLink("a_sender", { provider_id: null, integration_id: null });
    const own = agentLink("a_sender");
    const open = (link: typeof own) =>
      binding.open({ projectId: "project-7", selectedId: link.id, runtimeLinks: [link] });
    expect(open(external)).toEqual(open(own));
    expect(open(external)).toMatchObject({ surfaceId: "nexus-conversation" });
  });

  it.each<[string, Parameters<ReturnType<typeof createProjectNexusIntegrationBinding>["open"]>[0], Partial<NexusSnapshot>?]>([
    ["no selection", { projectId: "project-7", selectedId: null, runtimeLinks: [agentLink("a_sender")] }],
    ["an unknown link id", { projectId: "project-7", selectedId: "link-missing", runtimeLinks: [agentLink("a_sender")] }],
    ["no runtime links in the input", { projectId: "project-7", selectedId: "link-a_sender" }],
    [
      "a link of another project",
      { projectId: "project-7", selectedId: "link-a_sender", runtimeLinks: [agentLink("a_sender", { project_id: "project-8" })] },
    ],
    [
      "a source mismatch",
      { projectId: "project-7", selectedId: "link-a_sender", runtimeLinks: [agentLink("a_sender", { source: OTHER_GATEWAY })] },
    ],
    ["a null source", { projectId: "project-7", selectedId: "link-a_sender", runtimeLinks: [agentLink("a_sender", { source: null })] }],
    [
      "a missing member",
      { projectId: "project-7", selectedId: "link-a_sender", runtimeLinks: [agentLink("a_sender")] },
      { members: [member({ name: "sender", agentId: "a_other", sessionId: "s_other" })] },
    ],
    [
      "an ambiguous member",
      { projectId: "project-7", selectedId: "link-a_sender", runtimeLinks: [agentLink("a_sender")] },
      {
        members: [
          member({ name: "sender", agentId: "a_sender", sessionId: "s1" }),
          member({ name: "sender", agentId: "a_sender", sessionId: "s2" }),
        ],
      },
    ],
    [
      "a disconnected Gateway",
      { projectId: "project-7", selectedId: "link-a_sender", runtimeLinks: [agentLink("a_sender")] },
      { status: { configured: true, connected: false, gatewayUrl: GATEWAY } },
    ],
    [
      "a link kind this integration does not own",
      { projectId: "project-7", selectedId: "link-a_sender", runtimeLinks: [agentLink("a_sender", { kind: "session" })] },
    ],
  ])("opens no conversation for %s", (_label, input, overrides) => {
    const binding = createProjectNexusIntegrationBinding(
      fakeUi({
        members: [member({ name: "sender", agentId: "a_sender", sessionId: "s_sender" })],
        ...overrides,
      }),
    );
    expect(binding.open(input)).toEqual(HOME);
  });

  // Changed (was "opens no thread conversation for a stored thread link"):
  // a source-matching thread link opens that thread as its own right-panel
  // tab, bound to its Gateway and exact name; a legacy link still opens home.
  it("opens a thread link as a side chat bound to its Gateway and exact name", () => {
    const binding = createProjectNexusIntegrationBinding(fakeUi());
    expect(
      binding.open({
        projectId: "project-7",
        selectedId: "link-thread-one",
        runtimeLinks: [runtimeLink("nexus-thread", "thread-one")],
      }),
    ).toEqual({
      extensionId: "lens.nexus",
      surfaceId: "nexus-conversation",
      params: { mode: "thread", target: "thread-one", gatewayUrl: GATEWAY, projectId: "project-7" },
      title: "# thread-one",
      chatBinding: {
        resolverId: "lens.nexus.conversation",
        target: { mode: "thread", gatewayUrl: GATEWAY, target: "thread-one" },
        bindingRef: {
          subject: { kind: "lens.plugins.nexus.thread", id: "thread-one", label: "#thread-one" },
          title: "# thread-one",
        },
      },
    });
  });

  it.each<[string, ProjectIntegrationRuntimeLink, Partial<NexusSnapshot>?]>([
    ["a legacy thread link", runtimeLink("nexus-thread", "thread-one", { source: null })],
    ["a thread linked on another Gateway", runtimeLink("nexus-thread", "thread-one", { source: OTHER_GATEWAY })],
    ["a thread no longer on this Gateway", runtimeLink("nexus-thread", "renamed-away", { id: "link-thread-one" })],
    [
      "a disconnected Gateway",
      runtimeLink("nexus-thread", "thread-one"),
      { status: { configured: true, connected: false, gatewayUrl: GATEWAY } },
    ],
  ])("opens no thread conversation for %s", (_label, link, overrides) => {
    const binding = createProjectNexusIntegrationBinding(fakeUi(overrides));
    expect(
      binding.open({ projectId: "project-7", selectedId: "link-thread-one", runtimeLinks: [link] }),
    ).toEqual(HOME);
  });

  it("keeps session provenance", () => {
    const binding = createProjectNexusIntegrationBinding(fakeUi());
    expect([...binding.sessionProvenance!(["s1", "s2"])]).toEqual(["s1"]);
  });
});

describe("Nexus project integration: fleet source", () => {
  it("projects linked agents over the existing store: presence, positive offline, unavailable and unresolved", () => {
    const binding = createProjectNexusIntegrationBinding(
      fakeUi({
        members: [
          member({ name: "sender-renamed", agentId: "a_sender", sessionId: "s1", presence: "busy", currentWork: "reviewing" }),
          member({ name: "bo", agentId: "a_bo", sessionId: "s2", presence: "offline" }),
          member({ name: "cy", agentId: "a_cy", sessionId: "s3", presence: "stale" }),
          member({ name: "sender", agentId: "a_imposter", sessionId: "s4" }),
        ],
      }),
    );
    expect(
      binding.fleet!.getSnapshot([
        agentLink("a_sender", { metadata: { label: "sender" } }),
        agentLink("a_bo"),
        agentLink("a_cy"),
        agentLink("a_gone", { metadata: { label: "gone" } }),
        agentLink("a_elsewhere", { source: OTHER_GATEWAY, metadata: { label: "elsewhere" } }),
        agentLink("a_legacy", { source: null, metadata: { label: "legacy" } }),
        runtimeLink("nexus-thread", "thread-one"),
      ]),
    ).toEqual([
      // Amendment 1: the mark carries harness + state; the detail is its fallback.
      { linkId: "link-a_sender", label: "sender-renamed", state: "online", activity: "working", currentWork: "reviewing", detail: "codex", detailMark: { id: "codex", label: "Codex, online", tooltip: "Online", emphasis: "normal" }, agentId: "a_sender", sessionId: "s1" },
      { linkId: "link-a_bo", label: "bo", state: "offline", detail: "codex", detailMark: { id: "codex", label: "Codex, offline", tooltip: "Offline", emphasis: "muted" } },
      { linkId: "link-a_cy", label: "cy", state: "unavailable", detail: "codex", detailMark: { id: "codex", label: "Codex, status unknown", tooltip: "Status unknown", emphasis: "muted" } },
      { linkId: "link-a_gone", label: "gone", state: "unavailable" },
      { linkId: "link-a_elsewhere", label: "elsewhere", state: "unavailable" },
      { linkId: "link-a_legacy", label: "legacy", state: "unresolved" },
    ]);
  });

  it("words the detail like the members list harness chip, and gives none without a harness", () => {
    const binding = createProjectNexusIntegrationBinding(
      fakeUi({
        members: [
          member({ name: "cl", agentId: "a_cl", sessionId: "s1", agent: "claude" }),
          member({ name: "odd", agentId: "a_odd", sessionId: "s2", agent: "something-new" }),
          member({ name: "none", agentId: "a_none", sessionId: "s3", agent: "" }),
        ],
      }),
    );
    expect(
      binding.fleet!.getSnapshot([agentLink("a_cl"), agentLink("a_odd"), agentLink("a_none")]),
    ).toEqual([
      { linkId: "link-a_cl", label: "cl", state: "online", detail: "claude", detailMark: { id: "claude-code", label: "Claude, online", tooltip: "Online", emphasis: "normal" }, agentId: "a_cl", sessionId: "s1" },
      // No mark for an unmapped harness: the plain text stays.
      { linkId: "link-a_odd", label: "odd", state: "online", detail: "other", agentId: "a_odd", sessionId: "s2" },
      { linkId: "link-a_none", label: "none", state: "online", agentId: "a_none", sessionId: "s3" },
    ]);
  });

  it("maps only claude, codex and opencode to marks; other harnesses keep their text", () => {
    const binding = createProjectNexusIntegrationBinding(
      fakeUi({
        members: [
          member({ name: "oc", agentId: "a_oc", sessionId: "s1", agent: "opencode" }),
          member({ name: "he", agentId: "a_he", sessionId: "s2", agent: "hermes" }),
          member({ name: "pi", agentId: "a_pi", sessionId: "s3", agent: "pi" }),
        ],
      }),
    );
    expect(
      binding.fleet!.getSnapshot([agentLink("a_oc"), agentLink("a_he"), agentLink("a_pi")]),
    ).toEqual([
      { linkId: "link-a_oc", label: "oc", state: "online", detail: "opencode", detailMark: { id: "opencode", label: "OpenCode, online", tooltip: "Online", emphasis: "normal" }, agentId: "a_oc", sessionId: "s1" },
      { linkId: "link-a_he", label: "he", state: "online", detail: "hermes", agentId: "a_he", sessionId: "s2" },
      { linkId: "link-a_pi", label: "pi", state: "online", detail: "pi", agentId: "a_pi", sessionId: "s3" },
    ]);
  });

  it("gives no mark from a roster that was not read from the link's source", () => {
    const binding = createProjectNexusIntegrationBinding(
      fakeUi({
        members: [member({ name: "sender", agentId: "a_sender", sessionId: "s1" })],
        errors: { members: "roster unavailable" },
      }),
    );
    const [row] = binding.fleet!.getSnapshot([agentLink("a_sender")])!;
    expect(row).not.toHaveProperty("detailMark");
    expect(row?.detail).toBe("codex");
  });

  it("withholds activity and work text from a roster whose refresh failed", () => {
    const binding = createProjectNexusIntegrationBinding(fakeUi({
      members: [member({ name: "sender", agentId: "a_sender", sessionId: "s1", presence: "busy", currentWork: "old turn" })],
      errors: { members: "roster unavailable" },
    }));
    const [row] = binding.fleet!.getSnapshot([agentLink("a_sender")])!;
    expect(row).not.toHaveProperty("currentWork");
    expect(row).not.toHaveProperty("activity");
  });

  it("is unavailable, never offline, while no Gateway is connected", () => {
    const binding = createProjectNexusIntegrationBinding(
      fakeUi({
        status: { configured: true, connected: false, gatewayUrl: GATEWAY },
        members: [member({ name: "sender", agentId: "a_sender", sessionId: "s1", presence: "offline" })],
      }),
    );
    expect(binding.fleet!.getSnapshot([agentLink("a_sender", { metadata: { label: "sender" } })])).toEqual([
      { linkId: "link-a_sender", label: "sender", state: "unavailable" },
    ]);
  });

  it("reuses the store's own subscription and refresh, with no poller of its own", async () => {
    const refresh = vi.fn(async () => undefined);
    const subscribe = vi.fn(() => () => undefined);
    const ui = fakeUi({ members: [member({ name: "sender", agentId: "a_sender", sessionId: "s1" })] });
    const binding = createProjectNexusIntegrationBinding({
      ...ui,
      store: { ...ui.store, refresh, subscribe },
    });
    const listener = () => undefined;
    binding.fleet!.subscribe(listener);
    expect(subscribe).toHaveBeenCalledWith(listener);
    await expect(binding.fleet!.refresh([agentLink("a_sender")])).resolves.toEqual([
      { linkId: "link-a_sender", label: "sender", state: "online", detail: "codex", detailMark: { id: "codex", label: "Codex, online", tooltip: "Online", emphasis: "normal" }, agentId: "a_sender", sessionId: "s1" },
    ]);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("reports an exactly resolved agent's current-session working directory, on demand (C35)", async () => {
    const invoke = vi.fn(async (_command: string, args?: Record<string, unknown>) => {
      if (args?.agentId === "a_sender") {
        return {
          runtimes: [
            { agentId: "a_sender", runtimeId: "s0", active: false, presence: "offline", harness: "codex", cwd: "/old" },
            { agentId: "a_sender", runtimeId: "s1", active: true, presence: "online", harness: "codex", cwd: "/work/lens-sender" },
            { agentId: "a_other", runtimeId: "s9", presence: "online", harness: "codex", cwd: "/elsewhere" },
          ],
        };
      }
      if (args?.agentId === "a_bo") {
        return { runtimes: [{ agentId: "a_bo", runtimeId: "s2", presence: "online", harness: "codex", cwd: "relative/dir" }] };
      }
      throw new Error("not found");
    });
    const ui = fakeUi({
      members: [
        member({ name: "sender", agentId: "a_sender", sessionId: "s1" }),
        member({ name: "bo", agentId: "a_bo", sessionId: "s2" }),
        member({ name: "cy", agentId: "a_cy", sessionId: "s3" }),
      ],
    });
    const binding = createProjectNexusIntegrationBinding({ ...ui, ctx: { backend: { invoke: invoke as unknown as Invoke } } });
    await expect(
      binding.fleet!.workdirs!([
        agentLink("a_sender"),
        agentLink("a_bo"),
        agentLink("a_cy"),
        agentLink("a_gone"),
        agentLink("a_elsewhere", { source: OTHER_GATEWAY }),
        runtimeLink("nexus-thread", "thread-one"),
      ]),
    ).resolves.toEqual([{ linkId: "link-a_sender", path: "/work/lens-sender" }]);
    // Only exactly resolved agents are read, through the existing command.
    expect(invoke.mock.calls).toEqual([
      ["agent_runtimes", { agentId: "a_sender" }],
      ["agent_runtimes", { agentId: "a_bo" }],
      ["agent_runtimes", { agentId: "a_cy" }],
    ]);
  });

  it("reads no working directories without the backend door, and drops rows read across a Gateway change", async () => {
    const agentMember = member({ name: "sender", agentId: "a_sender", sessionId: "s1" });
    await expect(
      createProjectNexusIntegrationBinding(fakeUi({ members: [agentMember] })).fleet!.workdirs!([agentLink("a_sender")]),
    ).resolves.toBeNull();

    let snapshot = snapshotWith({ members: [agentMember] });
    const invoke = vi.fn(async () => {
      snapshot = { ...snapshot, status: { ...snapshot.status!, gatewayUrl: OTHER_GATEWAY } };
      return { runtimes: [{ agentId: "a_sender", runtimeId: "s1", active: true, presence: "online", harness: "codex", cwd: "/work" }] };
    });
    const binding = createProjectNexusIntegrationBinding({
      ...fakeUi(),
      store: { getSnapshot: () => snapshot, subscribe: () => () => undefined, refresh: async () => undefined },
      ctx: { backend: { invoke: invoke as unknown as Invoke } },
    });
    await expect(binding.fleet!.workdirs!([agentLink("a_sender")])).resolves.toEqual([]);
  });

  it("projects compacting state only for active online lanes and notifies fleet subscribers on stream updates", async () => {
    const { NexusSessionStreamStore } = await import("./sessionStreamStore");
    const stream = new NexusSessionStreamStore();
    const ui = fakeUi({
      members: [
        member({ name: "sender", agentId: "a_sender", sessionId: "s1", presence: "busy" }),
        member({ name: "bo", agentId: "a_bo", sessionId: "s2", presence: "offline" }),
      ],
    });
    const laneKey = (name: string, authority?: { agentId: string; sessionId: string; gatewayUrl?: string }) =>
      authority ? `${authority.gatewayUrl ?? GATEWAY}::${authority.agentId}::${authority.sessionId}` : name;
    const agentLane = laneKey("sender", { gatewayUrl: GATEWAY, agentId: "a_sender", sessionId: "s1" });
    const boLane = laneKey("bo", { gatewayUrl: GATEWAY, agentId: "a_bo", sessionId: "s2" });
    stream.bindRuntimeSession(agentLane, "s1");
    stream.bindRuntimeSession(boLane, "s2");

    const binding = createProjectNexusIntegrationBinding({
      ...ui,
      sessionStream: stream,
      sessionLaneKey: laneKey,
    });
    const listener = vi.fn();
    const unsubscribe = binding.fleet!.subscribe(listener);

    // Idle/non-compacting rows omit compacting property completely.
    const initialRows = binding.fleet!.getSnapshot([agentLink("a_sender"), agentLink("a_bo")])!;
    expect("compacting" in initialRows[0]!).toBe(false);
    expect("compacting" in initialRows[1]!).toBe(false);

    stream.apply({
      session: agentLane,
      runtimeSessionId: "s1",
      op: "compaction_state",
      state: "active",
      compaction: { operationId: "cmp-fleet", phase: "started", source: "claude", trigger: "auto" },
    });
    stream.apply({
      session: agentLane,
      runtimeSessionId: "s1",
      op: "queue_snapshot",
      queueRevision: 1,
      queueSequence: 1,
      commands: [
        { commandId: "q1", text: "wait", state: "queued", createdAt: 1, sequence: 1, revision: 1 },
      ],
    });
    // Offline agent must never report compacting.
    stream.apply({
      session: boLane,
      runtimeSessionId: "s2",
      op: "compaction_state",
      state: "active",
      compaction: { operationId: "cmp-bo", phase: "started", source: "codex", trigger: "manual" },
    });

    expect(listener).toHaveBeenCalled();
    const activeRows = binding.fleet!.getSnapshot([agentLink("a_sender"), agentLink("a_bo")])!;
    expect(activeRows[0]?.compacting).toEqual({ trigger: "auto", waitingCount: 1 });
    expect("compacting" in activeRows[1]!).toBe(false);

    unsubscribe();
  });

  it("vetoes fleet and linked-row compacting when exact runtime is stopped despite online roster, and recovers on fresh live evidence", async () => {
    const { NexusSessionStreamStore } = await import("./sessionStreamStore");
    const stream = new NexusSessionStreamStore();
    const agentMember = member({ name: "sender", agentId: "a_sender", sessionId: "s1", presence: "online" });
    const laneKey = (name: string, authority?: { agentId: string; sessionId: string; gatewayUrl?: string }) =>
      authority ? `${authority.gatewayUrl ?? GATEWAY}::${authority.agentId}::${authority.sessionId}` : name;
    const agentLane = laneKey("sender", { gatewayUrl: GATEWAY, agentId: "a_sender", sessionId: "s1" });
    stream.bindRuntimeSession(agentLane, "s1");
    stream.apply({
      session: agentLane,
      runtimeSessionId: "s1",
      op: "compaction_state",
      state: "active",
      compaction: { operationId: "cmp-fleet-veto", phase: "started", source: "codex", trigger: "auto" },
    });
    stream.apply({
      session: agentLane,
      runtimeSessionId: "s1",
      op: "queue_snapshot",
      queueRevision: 1,
      queueSequence: 1,
      commands: [
        { commandId: "q1", text: "wait", state: "queued", createdAt: 1, sequence: 1, revision: 1 },
      ],
    });

    let currentSnapshot = snapshotWith({
      members: [agentMember],
      runtimes: [
        {
          agentId: "a_sender",
          runtimeId: "s1",
          active: false,
          presence: "offline",
          stoppedAt: 2,
          harness: "codex",
        },
        {
          agentId: "a_other",
          runtimeId: "s_other",
          active: true,
          presence: "online",
          harness: "codex",
        },
      ],
    });
    const listeners = new Set<() => void>();
    const ui: ProjectNexusUi = {
      ...fakeUi(),
      store: {
        getSnapshot: () => currentSnapshot,
        subscribe: (listener: () => void) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        refresh: async () => undefined,
      },
      sessionStream: stream,
      sessionLaneKey: laneKey,
    };
    const commitSnapshot = (next: NexusSnapshot) => {
      currentSnapshot = next;
      for (const fn of listeners) fn();
    };

    const binding = createProjectNexusIntegrationBinding(ui);
    // Exact stopped runtime vetoes fleet compacting even while roster member is still online.
    const vetoedRows = binding.fleet!.getSnapshot([agentLink("a_sender")])!;
    expect("compacting" in vetoedRows[0]!).toBe(false);

    render(view({ ui, runtimeLinks: [agentLink("a_sender")] }));
    expect(screen.queryByTestId("projects-fleet-compacting")).toBeNull();

    // Clearing stale start + restoring live active runtime does not revive old episode;
    // fresh live episode for the live runtime displays again.
    act(() => {
      stream.clearCompaction(agentLane);
      commitSnapshot(
        snapshotWith({
          members: [agentMember],
          runtimes: [
            {
              agentId: "a_sender",
              runtimeId: "s1",
              active: true,
              presence: "online",
              harness: "codex",
            },
          ],
        }),
      );
    });
    expect("compacting" in binding.fleet!.getSnapshot([agentLink("a_sender")])![0]!).toBe(false);
    expect(screen.queryByTestId("projects-fleet-compacting")).toBeNull();

    act(() => {
      stream.apply({
        session: agentLane,
        runtimeSessionId: "s1",
        op: "compaction_state",
        state: "active",
        compaction: { operationId: "cmp-fleet-recover", phase: "started", source: "codex", trigger: "manual" },
      });
    });
    expect(binding.fleet!.getSnapshot([agentLink("a_sender")])![0]?.compacting).toEqual({
      trigger: "manual",
      waitingCount: 1,
    });
    expect(screen.getByTestId("projects-fleet-compacting")).toBeTruthy();
  });

  it("propagates jobRole onto fleet rows, omits role pills on project rail rows, and assigns via kebab menu", async () => {
    const agentMember = member({
      agentId: "a_sender",
      name: "sender",
      sessionId: "s1",
      presence: "online",
      jobRole: "builder-backend",
    });
    const setAgentJobRole = vi.fn().mockResolvedValue(undefined);
    const ui: ProjectNexusUi = {
      ...fakeUi({ members: [agentMember], sourceEpoch: 1, rosterEpoch: 1 }),
      renameAgent: vi.fn(),
      killAgent: vi.fn(),
      deleteAgent: vi.fn(),
      setAgentJobRole,
    };

    const binding = createProjectNexusIntegrationBinding(ui);
    const fleetRows = binding.fleet!.getSnapshot([agentLink("a_sender")]);
    expect(fleetRows?.[0]?.jobRole).toBe("builder-backend");

    render(
      <ProjectNexusIntegrationView
        mode="summary"
        projectId="project-7"
        runtimeLinks={[agentLink("a_sender")]}
        selectedId={null}
        onSelect={vi.fn()}
        ui={ui}
      />,
    );

    const row = screen.getByRole("button", { name: /^sender,/i });
    expect(row.textContent).not.toContain("Builder backend");
    expect(row.getAttribute("aria-label")).toContain("Builder backend");

    // Kebab menu exposes Job role submenu.
    fireEvent.pointerDown(screen.getByRole("button", { name: "Actions for sender" }), {
      button: 0,
      ctrlKey: false,
      pointerType: "mouse",
    });
    const jobRoleTrigger = await screen.findByRole("menuitem", { name: "Job role" });
    fireEvent.pointerMove(jobRoleTrigger);
    fireEvent.click(jobRoleTrigger);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Reviewer" }));

    await vi.waitFor(() => {
      expect(setAgentJobRole).toHaveBeenCalledWith("a_sender", "reviewer", GATEWAY);
    });
  });

  it("reports activity='waiting' on fleet rows from live lane attention and notifies fleet subscribers (C-014)", () => {
    const agentMember = member({
      agentId: "a_sender",
      name: "sender",
      sessionId: "s1",
      presence: "busy",
    });
    const ui = fakeUi({ members: [agentMember], sourceEpoch: 1, rosterEpoch: 1 });
    const binding = createProjectNexusIntegrationBinding(ui);
    const links = [agentLink("a_sender")];
    const listener = vi.fn();
    const unsub = binding.fleet!.subscribe(listener);

    try {
      expect(binding.fleet!.getSnapshot(links)?.[0]?.activity).toBe("working");

      const settle = reportLaneAttention(agentAttentionEndpoint(GATEWAY, agentMember)!, "waiting", 1);
      try {
        expect(listener).toHaveBeenCalledTimes(1);
        expect(binding.fleet!.getSnapshot(links)?.[0]?.activity).toBe("waiting");

        // Failed roster refresh must not report live waiting activity.
        const staleBinding = createProjectNexusIntegrationBinding(
          fakeUi({ members: [agentMember], errors: { members: "roster unavailable" } }),
        );
        expect(staleBinding.fleet!.getSnapshot(links)?.[0]?.activity).toBeUndefined();
      } finally {
        settle();
      }

      expect(listener).toHaveBeenCalledTimes(2);
      expect(binding.fleet!.getSnapshot(links)?.[0]?.activity).toBe("working");
    } finally {
      unsub();
    }
  });

  it("drops operator identity to null during authority switch A->B while B is held, on noteAuthorityChange, and on holdOffline, and never falls back to identityName", async () => {
    let operatorName = "Approver";
    let operatorProject: string | null = "proj-a";
    let gatewayUrl = GATEWAY;
    let writeAuthenticated = true;
    let holdMembers = false;
    const pendingMembers: { release?: () => void } = {};
    const ctx = {
      manifest: { id: "lens.nexus", name: "Nexus", version: "0.0.1" },
      backend: {
        invoke: vi.fn(async (verb: string) => {
          if (verb === "status") {
            return {
              configured: true,
              connected: true,
              gatewayUrl,
              writeAuthenticated,
              localOperatorName: operatorName,
              localOperatorProject: operatorProject,
            };
          }
          if (verb === "threads") return { threads: [] };
          if (verb === "members") {
            if (holdMembers) {
              await new Promise<void>((resolve) => {
                pendingMembers.release = resolve;
              });
            }
            return { members: [] };
          }
          if (verb === "runtimes") return { runtimes: [] };
          return undefined;
        }),
      },
      fail: vi.fn(),
    } as unknown as PluginContext;
    const store = new NexusStore(ctx);
    await store.refresh();
    const binding = createProjectNexusIntegrationBinding({
      ...fakeUi(),
      store,
      identityName: () => "PersistedFallback",
    });
    const listener = vi.fn();
    const unsub = binding.operator!.subscribe(listener);

    try {
      expect(binding.operator!.getSnapshot()).toEqual({ name: "Approver", source: GATEWAY });

      // Switch authority A -> B while B's roster fetch is held:
      // announceAuthority advances sourceEpoch and clears rosterEpoch while A's status remains in snapshot.
      operatorName = "Principal";
      operatorProject = "proj-b";
      gatewayUrl = OTHER_GATEWAY;
      holdMembers = true;
      const switching = store.refresh();
      await vi.waitFor(() => {
        expect(store.replacingPublishedAuthority).toBe(true);
      });
      expect(store.getSnapshot().status?.localOperatorName).toBe("Approver");
      expect(binding.operator!.getSnapshot()).toBeNull();

      pendingMembers.release?.();
      await switching;
      expect(binding.operator!.getSnapshot()).toEqual({ name: "Principal", source: OTHER_GATEWAY });

      // noteAuthorityChange immediately drops operator to null while next read is pending
      holdMembers = true;
      store.noteAuthorityChange();
      expect(binding.operator!.getSnapshot()).toBeNull();
      const reauthing = store.refresh();
      await vi.waitFor(() => {
        expect(pendingMembers.release).toBeDefined();
      });
      expect(binding.operator!.getSnapshot()).toBeNull();
      pendingMembers.release?.();
      await reauthing;
      expect(binding.operator!.getSnapshot()).toEqual({ name: "Principal", source: OTHER_GATEWAY });

      // Missing/empty gatewayUrl cannot prove authority -> returns null
      holdMembers = false;
      gatewayUrl = "   ";
      store.noteAuthorityChange();
      await store.refresh();
      expect(binding.operator!.getSnapshot()).toBeNull();
      gatewayUrl = OTHER_GATEWAY;
      store.noteAuthorityChange();
      await store.refresh();
      expect(binding.operator!.getSnapshot()).toEqual({ name: "Principal", source: OTHER_GATEWAY });

      // holdOffline (gatewayOffline: true) immediately drops operator to null
      const currentEpoch = store.getSnapshot().sourceEpoch;
      const held = store.reportGatewayFailure(
        new Error(`nexus gateway unreachable at ${OTHER_GATEWAY}: connect ECONNREFUSED`),
        OTHER_GATEWAY,
        currentEpoch,
      );
      expect(held).toBe(true);
      expect(store.getSnapshot().gatewayOffline).toBe(true);
      expect(binding.operator!.getSnapshot()).toBeNull();

      // Unauthenticated or missing localOperatorProject never falls back to identityName
      writeAuthenticated = false;
      holdMembers = false;
      store.noteAuthorityChange();
      await store.refresh();
      expect(binding.operator!.getSnapshot()).toBeNull();
    } finally {
      unsub();
    }
  });
});

describe("Nexus project integration: manifest entry", () => {
  it("declares the panel labels, write, Fleet, page component and project manager kinds", () => {
    expect(nexusManifest.contributes.projectIntegrations).toEqual([
      {
        id: "nexus",
        contract: "lens.project-nexus",
        version: 1,
        title: "Agents and channels",
        goToLabel: "Open",
        runtimeLinks: { write: ["nexus-agent", "nexus-thread"] },
        projectManagerKind: "nexus-agent",
        fleet: { kinds: ["nexus-agent"], label: "Nexus agent" },
        pageComponents: [{ id: "agent-activity", version: 1, source: "fleet" }],
        projectTab: { label: "Agents" },
      },
    ]);
  });
});

// --- fakes --------------------------------------------------------------------

type Invoke = NonNullable<ProjectNexusUi["ctx"]>["backend"]["invoke"];

function member(overrides: Partial<NexusMember> & { name: string; sessionId: string }): NexusMember {
  return {
    agent: "codex",
    role: null,
    presence: "online",
    currentWork: null,
    ...overrides,
  };
}

function snapshotWith(overrides: Partial<NexusSnapshot> = {}): NexusSnapshot {
  return {
    status: { configured: true, connected: true, gatewayUrl: GATEWAY } as NexusStatus,
    threads: [
      { name: "thread-one", members: ["agent"], lastAt: 9 },
      { name: "unlinked-thread", members: [], lastAt: 10 },
    ],
    members: [member({ name: "agent", sessionId: "s1" })],
    runtimes: [],
    avatars: new Map(),
    conversationRevisions: {},
    errors: {},
    loading: false,
    ...overrides,
  };
}

function fakeUi(overrides: Partial<NexusSnapshot> = {}): ProjectNexusUi & {
  conversationRows: ReturnType<typeof vi.fn>;
} {
  const snapshot = snapshotWith(overrides);
  return {
    store: {
      getSnapshot: () => snapshot,
      subscribe: () => () => undefined,
      refresh: async () => undefined,
    },
    conversationRows: vi.fn(async () => [message("m1", "message body")]),
  };
}

function mutableUi(overrides: Partial<NexusSnapshot> = {}) {
  const base = fakeUi(overrides);
  let snapshot = base.store.getSnapshot();
  const listeners = new Set<() => void>();
  const ui = {
    ...base,
    store: {
      getSnapshot: () => snapshot,
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      refresh: async () => undefined,
    },
  };
  const commit = (next: NexusSnapshot) => {
    snapshot = next;
    listeners.forEach((listener) => listener());
  };
  return {
    ui,
    setMembers(members: NexusMember[]) {
      commit({ ...snapshot, members });
    },
    /** Changes the store without notifying, like a refresh still in flight. */
    setThreadsQuietly(threads: NexusThread[]) {
      snapshot = { ...snapshot, threads };
    },
    setGatewayQuietly(gatewayUrl: string) {
      snapshot = { ...snapshot, status: { ...snapshot.status!, gatewayUrl } };
    },
    bumpConversation(key: string) {
      commit({
        ...snapshot,
        conversationRevisions: {
          ...snapshot.conversationRevisions,
          [key]: (snapshot.conversationRevisions[key] ?? 0) + 1,
        },
      });
    },
  };
}

function fakeActions(results: { add?: RuntimeLinkResult; remove?: RuntimeLinkResult } = {}) {
  const committed = (id: string): RuntimeLinkResult => ({
    status: "committed",
    receipt: {
      id,
      kind: "nexus-agent",
      source: GATEWAY,
      targetId: "a_sender",
      role: "related",
      createdAt: 1,
      updatedAt: 1,
    },
  });
  return {
    add: vi.fn(async () => results.add ?? committed("link-new")),
    remove: vi.fn(async () => results.remove ?? committed("link-a_sender")),
  } satisfies ProjectRuntimeLinkActions;
}

function refusal(
  code: "owner_conflict" | "invalid" | "unavailable" | "unknown" | "not_found" | "kind_not_declared",
): RuntimeLinkResult {
  return { status: "refused", code, message: `host says ${code}` };
}

function view(
  props: Partial<Parameters<typeof ProjectNexusIntegrationView>[0]> = {},
) {
  return (
    <ProjectNexusIntegrationView
      {...(props.agentLaunch ? { agentLaunch: props.agentLaunch } : {})}
      ui={props.ui ?? fakeUi()}
      mode={props.mode ?? "summary"}
      projectId={props.projectId ?? "project-7"}
      runtimeLinks={props.runtimeLinks ?? []}
      selectedId={props.selectedId ?? null}
      onSelect={props.onSelect ?? (() => undefined)}
      {...(props.runtimeLinkActions ? { runtimeLinkActions: props.runtimeLinkActions } : {})}
    />
  );
}

function linkButton() {
  return screen.getByRole<HTMLButtonElement>("button", { name: "Link an agent or channel" });
}

function openPicker() {
  fireEvent.click(linkButton());
}

function pickerInput() {
  return screen.queryByRole("searchbox") ?? screen.getByRole("combobox");
}

function linkAgent(name: string) {
  openPicker();
  fireEvent.click(within(screen.getByRole("group", { name: "Agents" })).getByRole("option", { name: new RegExp(name) }));
}

function linkThread(name: string) {
  openPicker();
  fireEvent.click(within(screen.getByRole("group", { name: "Channels" })).getByRole("option", { name: new RegExp(name) }));
}

function openActions(label: string) {
  const trigger = screen.getByRole("button", { name: `Actions for ${label}` });
  fireEvent.keyDown(trigger, { key: "ArrowDown" });
}

function runtimeLink(
  kind: string,
  target_id: string,
  overrides: Partial<ProjectIntegrationRuntimeLink> = {},
): ProjectIntegrationRuntimeLink {
  return {
    id: `link-${target_id}`,
    project_id: "project-7",
    kind,
    source: GATEWAY,
    target_id,
    role: "related",
    created_at: 1,
    updated_at: 1,
    metadata: {},
    provider_id: "lens.nexus",
    integration_id: "nexus",
    ...overrides,
  };
}

function agentLink(agentId: string, overrides: Partial<ProjectIntegrationRuntimeLink> = {}) {
  return runtimeLink("nexus-agent", agentId, overrides);
}

function message(key: string, body: string) {
  return {
    key,
    author: "agent",
    authorKind: "codex",
    sessionId: "s1",
    mine: false,
    when: 1,
    summary: null,
    body,
    presence: "online",
    currentWork: null,
    model: "gpt",
    replies: [],
  };
}
