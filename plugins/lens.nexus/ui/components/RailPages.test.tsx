// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NexusSnapshot } from "../store";
import type { NexusMember } from "../model";
import type { NexusUi } from "../runtime";
import { ChannelActionsSheet, FilterAgentsView, MachineActionsSheet } from "./RailPages";
import { makeRailSection } from "./RailSection";

const GW = "http://127.0.0.1:4197";

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function member(name: string, agent: string, presence: string, extra: Partial<NexusMember> = {}): NexusMember {
  return {
    agentId: `a_${name}`,
    name,
    sessionId: `s_${name}`,
    agent,
    role: null,
    presence,
    currentWork: null,
    ...extra,
  };
}

function makeUi(members: NexusMember[], invoke = vi.fn(async () => ({ ok: true }))) {
  const storage = new Map<string, unknown>();
  const snapshot: NexusSnapshot = {
    status: { configured: true, connected: true, writeAuthenticated: true, gatewayUrl: GW },
    threads: [{ name: "release", threadId: "t_r", members: ["tester"], lastAt: 1 }],
    members,
    runtimes: [
      { agentId: "a_reviewer", runtimeId: "s_reviewer", active: true, presence: "busy", harness: "codex", lastHeartbeat: 300 },
      { agentId: "a_tester", runtimeId: "s_tester", active: true, presence: "busy", harness: "codex", lastHeartbeat: 900 },
      { agentId: "a_kal", runtimeId: "s_kal", active: true, presence: "online", harness: "claude", lastHeartbeat: 100 },
    ],
    avatars: new Map(),
    conversationRevisions: {},
    errors: {},
    loading: false,
    sourceEpoch: 1,
    rosterEpoch: 1,
  };
  const ui = {
    store: {
      getSnapshot: () => snapshot,
      subscribe: () => () => {},
      refresh: vi.fn(async () => undefined),
    },
    ctx: {
      storage: {
        get: <T,>(key: string, fallback?: T) => (storage.has(key) ? (storage.get(key) as T) : fallback),
        set: vi.fn(async (key: string, value: unknown) => void storage.set(key, value)),
      },
      backend: { invoke },
      nav: { openSurface: vi.fn() },
      fail: vi.fn(),
    },
    onArchiveChange: () => () => {},
    archivedThreadNames: () => new Set<string>(),
    onLaneChange: () => () => {},
    activeLane: () => null,
    openConversation: vi.fn(),
    openAgentSession: vi.fn(),
    openAgentSessionInRail: vi.fn(),
    openThreadBrief: vi.fn(),
    renameThread: vi.fn(async () => true),
    archiveThread: vi.fn(async () => undefined),
  } as unknown as NexusUi;
  return { ui, storage };
}

const ROSTER = [
  member("tester", "codex", "busy"),
  member("kal", "claude", "online"),
  member("reviewer", "codex", "busy"),
  member("builder", "claude", "offline"),
];

describe("Filter agents page", () => {
  it("filters and sorts the matching list and the rail from one shared choice", () => {
    const { ui, storage } = makeUi(ROSTER);
    const Rail = makeRailSection(ui);
    render(<Rail />);
    const page = render(<FilterAgentsView ui={ui} />);
    const matching = () =>
      within(page.container.querySelector<HTMLElement>('[data-testid="nexus-filters-matching"]')!)
        .getAllByRole("button", { name: /^(tester|kal|reviewer|builder)/ })
        .map((row) => row.textContent?.match(/^(tester|kal|reviewer|builder)/)?.[0]);
    const railNames = () =>
      [...document.querySelectorAll('[data-testid="nexus-rail"] .nx-sess-title-name')].map((el) => el.textContent);
    expect(matching()).toEqual(["builder", "kal", "reviewer", "tester"]);

    fireEvent.change(within(page.container).getByLabelText("Presence"), { target: { value: "busy" } });
    expect(matching()).toEqual(["reviewer", "tester"]);
    expect(railNames()).toEqual(["reviewer", "tester"]);

    fireEvent.change(within(page.container).getByLabelText("Sort"), { target: { value: "recent" } });
    expect(matching()).toEqual(["tester", "reviewer"]);
    expect(railNames()).toEqual(["tester", "reviewer"]);

    fireEvent.change(within(page.container).getByLabelText("Presence"), { target: { value: "all" } });
    fireEvent.change(within(page.container).getByLabelText("Harness"), { target: { value: "claude" } });
    expect(matching()).toEqual(["kal", "builder"]);
    expect(storage.get("rail.agentFilter")).toEqual({ harness: "claude", presence: "all", sort: "recent" });

    fireEvent.click(within(page.container).getByRole("button", { name: /^kal/ }));
    expect(ui.openAgentSession).toHaveBeenCalledWith("kal", { agentId: "a_kal", sessionId: "s_kal" });
    fireEvent.click(within(page.container).getByRole("button", { name: /Return to rail/ }));
    expect(ui.ctx.nav.openSurface).toHaveBeenCalledWith("nexus", {}, { title: "Nexus" });
  });

  it("the rail's filter button opens the page", () => {
    const { ui } = makeUi(ROSTER);
    const Rail = makeRailSection(ui);
    render(<Rail />);
    fireEvent.click(screen.getByRole("button", { name: "Filter agents" }));
    expect(ui.ctx.nav.openSurface).toHaveBeenCalledWith("nexus", { view: "filters" }, { title: "Nexus" });
    fireEvent.click(screen.getByRole("button", { name: "Agents · 4" }));
    expect(ui.ctx.nav.openSurface).toHaveBeenLastCalledWith("nexus-agents", {}, { title: "Agents" });
  });
});

describe("Channel actions sheet", () => {
  it("hides channel rename without write authority", () => {
    const { ui } = makeUi(ROSTER);
    render(<ChannelActionsSheet ui={ui} name="release" onClose={vi.fn()} />);
    expect(screen.queryByRole("button", { name: "Rename channel" })).toBeNull();
  });
  it("opens, shows members, renames in place and archives only after a confirm", async () => {
    const { ui } = makeUi(ROSTER);
    const onClose = vi.fn();
    const thread = { id: "original", name: "release" } as ReturnType<NexusUi["captureThread"]>;
    render(<ChannelActionsSheet ui={ui} name="release" thread={thread} onClose={onClose} />);
    expect(screen.getByRole("heading", { name: "#release" })).toBeTruthy();
    expect(screen.getByText("Channel actions")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "View members" }));
    expect(ui.openThreadBrief).toHaveBeenCalledWith("release");

    fireEvent.click(screen.getByRole("button", { name: "Rename channel" }));
    fireEvent.change(screen.getByRole("textbox", { name: "New name" }), { target: { value: "#launch" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
    });
    expect(ui.renameThread).toHaveBeenCalledWith(thread, "launch");

    fireEvent.click(screen.getByRole("button", { name: "Archive channel" }));
    expect(ui.archiveThread).not.toHaveBeenCalled();
    expect(screen.getByText(/Archive #release\?/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Archive" }));
    expect(ui.archiveThread).toHaveBeenCalledWith("release");
  });

  it("shows the rename error and keeps the sheet open", async () => {
    const { ui } = makeUi(ROSTER);
    (ui.renameThread as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("name taken"));
    const onClose = vi.fn();
    const thread = { id: "original", name: "release" } as ReturnType<NexusUi["captureThread"]>;
    render(<ChannelActionsSheet ui={ui} name="release" thread={thread} onClose={onClose} />);
    fireEvent.click(screen.getByRole("button", { name: "Rename channel" }));
    fireEvent.change(screen.getByRole("textbox", { name: "New name" }), { target: { value: "design" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
    });
    expect(screen.getByRole("alert")).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe("Linked machine actions sheet", () => {
  const remotes = [
    member("checker@studio", "codex", "busy", { remote: true, node: "studio", remoteName: "checker", agentId: "a_checker" }),
    member("orbit@studio", "claude", "online", { remote: true, node: "studio", remoteName: "orbit", agentId: "a_orbit" }),
  ];

  it("views the machine, messages one of its agents, and disconnects after a confirm", async () => {
    const invoke = vi.fn(async () => ({ ok: true }));
    const { ui } = makeUi(remotes, invoke);
    const onClose = vi.fn();
    render(
      <MachineActionsSheet ui={ui} node="studio" label="studio" members={remotes} onClose={onClose} />,
    );
    expect(screen.getByText("Linked machine actions")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "View machine" }));
    expect(ui.ctx.nav.openSurface).toHaveBeenLastCalledWith("nexus", { view: "links", node: "studio" }, { title: "Nexus" });
    fireEvent.click(screen.getByRole("button", { name: "Manage link" }));
    expect(ui.ctx.nav.openSurface).toHaveBeenLastCalledWith("nexus", { view: "links" }, { title: "Nexus" });

    fireEvent.click(screen.getByRole("button", { name: "Message an agent" }));
    fireEvent.click(screen.getByRole("button", { name: /^orbit/ }));
    expect(ui.openAgentSession).toHaveBeenCalledWith("orbit@studio", {
      agentId: "a_orbit",
      sessionId: "s_orbit@studio",
      node: "studio",
    });

    fireEvent.click(screen.getByRole("button", { name: "Disconnect" }));
    expect(invoke).not.toHaveBeenCalledWith("link_remove", expect.anything());
    await act(async () => {
      fireEvent.click(within(screen.getByText(/Disconnect studio\?/).parentElement!).getByRole("button", { name: "Disconnect" }));
    });
    expect(invoke).toHaveBeenCalledWith("link_remove", { expectedGatewayUrl: GW, node: "studio" });
  });
});
