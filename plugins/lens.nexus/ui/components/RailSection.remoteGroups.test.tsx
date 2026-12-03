// @vitest-environment jsdom
// T-960: the Nexus rail's Agents list puts local agents first, then remote
// agents grouped by node under a collapsible "Remote · <node>" header (groups
// start collapsed). Remote agents can be hidden from the rail (all, one node,
// one agent), each with a matching "Show …"; the choice persists in plugin
// storage, and hidden agents stay in search (palette) and the Agents page.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NexusSnapshot } from "../store";
import type { NexusMember } from "../model";
import type { NexusUi } from "../runtime";
import { makeRailSection } from "./RailSection";
import { AgentsGrid } from "./AgentsGrid";
import { createPaletteItemSource } from "../paletteItems";
import { REMOTE_RAIL_KEY } from "../railRemoteGroups";

const GATEWAY = "http://127.0.0.1:4100";

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function local(name: string): NexusMember {
  return {
    agentId: `a_${name}`,
    name,
    sessionId: `s_${name}`,
    agent: "claude",
    role: null,
    presence: "online",
    currentWork: null,
  };
}

function remote(short: string, node: string): NexusMember {
  return {
    agentId: `a_${short}`,
    name: `${short}@${node}`,
    remoteName: short,
    sessionId: `s_${short}`,
    agent: "claude",
    role: null,
    presence: "online",
    currentWork: null,
    remote: true,
    node,
  };
}

const MEMBERS: NexusMember[] = [
  remote("dee", "s7test"),
  local("zed"),
  remote("bob", "laptop"),
  local("ada"),
  remote("cy", "laptop"),
];

function makeUi(storage = new Map<string, unknown>()) {
  const snapshot: NexusSnapshot = {
    status: { configured: true, connected: true, gatewayUrl: GATEWAY, writeAuthenticated: true },
    threads: [],
    members: MEMBERS,
    runtimes: [],
    avatars: new Map(),
    conversationRevisions: {},
    errors: {},
    loading: false,
    sourceEpoch: 1,
    rosterEpoch: 1,
  };
  const set = vi.fn(async (key: string, value: unknown) => {
    storage.set(key, value);
  });
  const ui = {
    store: {
      getSnapshot: () => snapshot,
      subscribe: () => () => {},
      refresh: vi.fn(async () => undefined),
    },
    ctx: {
      storage: {
        get: <T,>(key: string, fallback?: T) =>
          storage.has(key) ? (storage.get(key) as T) : fallback,
        set,
      },
      fail: vi.fn(),
    },
    onArchiveChange: () => () => {},
    archivedThreadNames: () => new Set<string>(),
    onLaneChange: () => () => {},
    activeLane: () => null,
    openConversation: vi.fn(),
    openAgentSession: vi.fn(),
    openAgentSessionInRail: vi.fn(),
    renameAgent: vi.fn(),
    killAgent: vi.fn(),
    deleteAgent: vi.fn(),
  } as unknown as NexusUi;
  return { ui, storage, set };
}

function renderRail(ui: NexusUi) {
  const Rail = makeRailSection(ui);
  return render(<Rail />);
}

/** Agent row labels and group headers, in document order. */
function railOrder(): string[] {
  const rail = screen.getByTestId("nexus-rail");
  return Array.from(
    rail.querySelectorAll<HTMLElement>(".nx-sess-title-name, .nx-rail-remote-head .nx-fold-label"),
  ).map((el) => el.textContent ?? "");
}

function header(node: string) {
  return screen.getByRole("button", { name: `Remote · ${node}` });
}

/** The Agents filter menu (it stays open while its options are used). */
function openFilterMenu() {
  const button = screen.getByRole("button", { name: "Filter agents" });
  if (button.getAttribute("aria-expanded") !== "true") fireEvent.click(button);
  return screen.getByRole("menu");
}

describe("T-960 Nexus rail remote agent groups", () => {
  it("lists local agents first, then one collapsed 'Remote · <node>' group per node", () => {
    const { ui } = makeUi();
    renderRail(ui);

    expect(railOrder()).toEqual(["ada", "zed", "Remote · laptop", "Remote · s7test"]);
    for (const node of ["laptop", "s7test"]) {
      expect(header(node).getAttribute("aria-expanded")).toBe("false");
      expect(
        within(screen.getByTestId(`nexus-rail-remote-head-${node}`)).getByText(node === "laptop" ? "2" : "1"),
      ).toBeTruthy();
    }
    expect(screen.queryByRole("button", { name: /bob@laptop/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /dee@s7test/ })).toBeNull();
  });

  it("opens and folds one node's rows, keeps name@node on each row, and stores the open state", () => {
    const { ui, storage } = makeUi();
    renderRail(ui);

    fireEvent.click(header("laptop"));
    expect(header("laptop").getAttribute("aria-expanded")).toBe("true");
    expect(railOrder()).toEqual(["ada", "zed", "Remote · laptop", "bob@laptop", "cy@laptop", "Remote · s7test"]);
    const group = screen.getByRole("group", { name: "Remote · laptop" });
    const bob = within(group).getByRole("button", { name: /bob@laptop/ });
    expect(bob.querySelector('[data-testid="nexus-node-badge"]')?.textContent).toBe("@laptop");
    expect(within(group).getByRole("button", { name: /cy@laptop/ })).toBeTruthy();
    // The other node stays folded.
    expect(screen.queryByRole("button", { name: /dee@s7test/ })).toBeNull();
    expect(storage.get(REMOTE_RAIL_KEY)).toMatchObject({ openNodes: ["laptop"] });

    fireEvent.click(header("laptop"));
    expect(screen.queryByRole("button", { name: /bob@laptop/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /cy@laptop/ })).toBeNull();
    expect(screen.getByRole("button", { name: /^ada/ })).toBeTruthy();
    expect(storage.get(REMOTE_RAIL_KEY)).toMatchObject({ openNodes: [] });
  });

  it("hides all remote agents from the Agents filter menu and shows them again", () => {
    const { ui, storage } = makeUi();
    renderRail(ui);

    fireEvent.click(within(openFilterMenu()).getByRole("menuitem", { name: "Hide remote agents" }));
    expect(screen.queryByTestId("nexus-rail-remote-head-laptop")).toBeNull();
    expect(screen.queryByTestId("nexus-rail-remote-head-s7test")).toBeNull();
    expect(railOrder()).toEqual(["ada", "zed"]);
    expect(storage.get(REMOTE_RAIL_KEY)).toMatchObject({ hideAll: true });
    expect(screen.getByRole("button", { name: "Filter agents" }).getAttribute("data-on")).toBe("true");

    fireEvent.click(within(openFilterMenu()).getByRole("menuitem", { name: "Show remote agents" }));
    expect(railOrder()).toEqual(["ada", "zed", "Remote · laptop", "Remote · s7test"]);
    expect(storage.get(REMOTE_RAIL_KEY)).toMatchObject({ hideAll: false });
  });

  it("hides one node from its header menu, and 'Show <node>' in the filter menu brings it back", () => {
    const { ui, storage } = makeUi();
    renderRail(ui);

    fireEvent.click(screen.getByRole("button", { name: "Actions for Remote · laptop" }));
    fireEvent.click(
      within(screen.getByRole("menu", { name: "Actions for Remote · laptop" })).getByRole("menuitem", {
        name: "Hide laptop",
      }),
    );
    expect(railOrder()).toEqual(["ada", "zed", "Remote · s7test"]);
    expect(storage.get(REMOTE_RAIL_KEY)).toMatchObject({ hiddenNodes: ["laptop"] });

    fireEvent.click(within(openFilterMenu()).getByRole("menuitem", { name: "Show laptop" }));
    expect(railOrder()).toEqual(["ada", "zed", "Remote · laptop", "Remote · s7test"]);
    expect(storage.get(REMOTE_RAIL_KEY)).toMatchObject({ hiddenNodes: [] });
  });

  it("hides one remote agent from its row menu, and 'Show <name@node>' brings it back", async () => {
    const { ui, storage } = makeUi();
    renderRail(ui);
    fireEvent.click(header("laptop"));

    const bob = screen.getByRole("button", { name: /bob@laptop/ });
    fireEvent.contextMenu(bob, { clientX: 20, clientY: 20 });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Hide from rail" }));
    expect(screen.queryByRole("button", { name: /bob@laptop/ })).toBeNull();
    expect(screen.getByRole("button", { name: /cy@laptop/ })).toBeTruthy();
    expect(within(screen.getByTestId("nexus-rail-remote-head-laptop")).getByText("1")).toBeTruthy();
    expect(storage.get(REMOTE_RAIL_KEY)).toMatchObject({
      hiddenAgents: [{ key: "laptop/a_bob", label: "bob@laptop" }],
    });

    fireEvent.click(within(openFilterMenu()).getByRole("menuitem", { name: "Show bob@laptop" }));
    expect(screen.getByRole("button", { name: /bob@laptop/ })).toBeTruthy();
    expect(storage.get(REMOTE_RAIL_KEY)).toMatchObject({ hiddenAgents: [] });
  });

  it("local agents' row menus offer no 'Hide from rail'", async () => {
    const { ui } = makeUi();
    renderRail(ui);
    fireEvent.contextMenu(screen.getByRole("button", { name: /^ada/ }), { clientX: 20, clientY: 20 });
    expect(await screen.findByRole("menuitem", { name: "Open agent session in main" })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: "Hide from rail" })).toBeNull();
  });

  it("reads the stored choice on re-mount (open groups and hidden node/agent survive a restart)", async () => {
    const first = makeUi();
    const view = renderRail(first.ui);
    fireEvent.click(header("laptop"));
    fireEvent.contextMenu(screen.getByRole("button", { name: /bob@laptop/ }), { clientX: 20, clientY: 20 });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Hide from rail" }));
    fireEvent.click(screen.getByRole("button", { name: "Actions for Remote · s7test" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Hide s7test" }));
    view.unmount();

    // A fresh rail (as after a restart) over the same plugin storage.
    const second = makeUi(first.storage);
    renderRail(second.ui);
    expect(railOrder()).toEqual(["ada", "zed", "Remote · laptop", "cy@laptop"]);
    expect(header("laptop").getAttribute("aria-expanded")).toBe("true");
    expect(screen.queryByRole("button", { name: /bob@laptop/ })).toBeNull();
    expect(screen.queryByTestId("nexus-rail-remote-head-s7test")).toBeNull();
    const menu = openFilterMenu();
    expect(within(menu).getByRole("menuitem", { name: "Show s7test" })).toBeTruthy();
    expect(within(menu).getByRole("menuitem", { name: "Show bob@laptop" })).toBeTruthy();
    expect(second.set).not.toHaveBeenCalled();
  });

  it("keeps hidden agents in search (the palette) and on the Agents page", async () => {
    const storage = new Map<string, unknown>([
      [
        REMOTE_RAIL_KEY,
        {
          hideAll: true,
          hiddenNodes: ["laptop"],
          hiddenAgents: [{ key: "laptop/a_bob", label: "bob@laptop" }],
          openNodes: [],
        },
      ],
    ]);
    const { ui } = makeUi(storage);
    renderRail(ui);
    expect(screen.queryByRole("button", { name: /bob@laptop/ })).toBeNull();
    cleanup();

    const palette = createPaletteItemSource(ui);
    const labels = palette.getSnapshot().map((item) => item.label);
    expect(labels).toEqual(expect.arrayContaining(["bob@laptop", "cy@laptop", "dee@s7test", "ada"]));
    palette.dispose();

    let grid!: ReturnType<typeof render>;
    await act(async () => {
      grid = render(<AgentsGrid ui={ui} />);
    });
    const text = grid.container.textContent ?? "";
    for (const name of ["bob", "cy", "dee", "@laptop", "@s7test", "ada", "zed"]) {
      expect(text).toContain(name);
    }
  });
});
