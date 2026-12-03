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
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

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
  remote("bravo", "laptop"),
  local("alpha"),
  remote("cy", "laptop"),
];

function snapshotFor(gatewayUrl: string, members: NexusMember[]): NexusSnapshot {
  return {
    status: { configured: true, connected: true, gatewayUrl, writeAuthenticated: true },
    threads: [],
    members,
    runtimes: [],
    avatars: new Map(),
    conversationRevisions: {},
    errors: {},
    loading: false,
    sourceEpoch: 1,
    rosterEpoch: 1,
  };
}

function makeUi(storage = new Map<string, unknown>(), initial = snapshotFor(GATEWAY, MEMBERS)) {
  let snapshot = initial;
  const listeners = new Set<() => void>();
  const set = vi.fn(async (key: string, value: unknown) => {
    storage.set(key, value);
  });
  const ui = {
    store: {
      getSnapshot: () => snapshot,
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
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
  const switchTo = (next: NexusSnapshot) => {
    snapshot = next;
    for (const listener of [...listeners]) listener();
  };
  /** The store moves on without (yet) notifying its subscribers. */
  const setSilently = (next: NexusSnapshot) => {
    snapshot = next;
  };
  return { ui, storage, set, switchTo, setSilently };
}

/** The stored choices for one Gateway's bucket. */
function bucket(storage: Map<string, unknown>, gateway = GATEWAY) {
  return (storage.get(REMOTE_RAIL_KEY) as { byGateway?: Record<string, unknown> } | undefined)
    ?.byGateway?.[gateway];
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

describe("Nexus rail remote agent groups", () => {
  it("lists local agents first, then one collapsed 'Remote · <node>' group per node", () => {
    const { ui } = makeUi();
    renderRail(ui);

    expect(railOrder()).toEqual(["alpha", "zed", "Remote · laptop", "Remote · s7test"]);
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
    expect(railOrder()).toEqual(["alpha", "zed", "Remote · laptop", "bravo@laptop", "cy@laptop", "Remote · s7test"]);
    const group = screen.getByRole("group", { name: "Remote · laptop" });
    const remoteAgent = within(group).getByRole("button", { name: /bob@laptop/ });
    expect(remoteAgent.querySelector('[data-testid="nexus-node-badge"]')?.textContent).toBe("@laptop");
    expect(within(group).getByRole("button", { name: /cy@laptop/ })).toBeTruthy();
    // The other node stays folded.
    expect(screen.queryByRole("button", { name: /dee@s7test/ })).toBeNull();
    expect(bucket(storage)).toMatchObject({ openNodes: ["laptop"] });

    fireEvent.click(header("laptop"));
    expect(screen.queryByRole("button", { name: /bob@laptop/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /cy@laptop/ })).toBeNull();
    expect(screen.getByRole("button", { name: /^ada/ })).toBeTruthy();
    expect(bucket(storage)).toMatchObject({ openNodes: [] });
  });

  it("hides all remote agents from the Agents filter menu and shows them again", () => {
    const { ui, storage } = makeUi();
    renderRail(ui);

    fireEvent.click(within(openFilterMenu()).getByRole("menuitem", { name: "Hide remote agents" }));
    expect(screen.queryByTestId("nexus-rail-remote-head-laptop")).toBeNull();
    expect(screen.queryByTestId("nexus-rail-remote-head-s7test")).toBeNull();
    expect(railOrder()).toEqual(["alpha", "zed"]);
    expect(storage.get(REMOTE_RAIL_KEY)).toMatchObject({ hideAll: true });
    expect(screen.getByRole("button", { name: "Filter agents" }).getAttribute("data-on")).toBe("true");

    fireEvent.click(within(openFilterMenu()).getByRole("menuitem", { name: "Show remote agents" }));
    expect(railOrder()).toEqual(["alpha", "zed", "Remote · laptop", "Remote · s7test"]);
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
    expect(railOrder()).toEqual(["alpha", "zed", "Remote · s7test"]);
    expect(bucket(storage)).toMatchObject({ hiddenNodes: ["laptop"] });

    fireEvent.click(within(openFilterMenu()).getByRole("menuitem", { name: "Show laptop" }));
    expect(railOrder()).toEqual(["alpha", "zed", "Remote · laptop", "Remote · s7test"]);
    expect(bucket(storage)).toMatchObject({ hiddenNodes: [] });
  });

  it("hides one remote agent from its row menu, and 'Show <name@node>' brings it back", async () => {
    const { ui, storage } = makeUi();
    renderRail(ui);
    fireEvent.click(header("laptop"));

    const remoteAgent = screen.getByRole("button", { name: /bob@laptop/ });
    fireEvent.contextMenu(remoteAgent, { clientX: 20, clientY: 20 });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Hide from rail" }));
    expect(screen.queryByRole("button", { name: /bob@laptop/ })).toBeNull();
    expect(screen.getByRole("button", { name: /cy@laptop/ })).toBeTruthy();
    expect(within(screen.getByTestId("nexus-rail-remote-head-laptop")).getByText("1")).toBeTruthy();
    expect(bucket(storage)).toMatchObject({
      hiddenAgents: [{ key: "laptop/a_bravo", label: "bravo@laptop" }],
    });

    fireEvent.click(within(openFilterMenu()).getByRole("menuitem", { name: "Show bravo@laptop" }));
    expect(screen.getByRole("button", { name: /bob@laptop/ })).toBeTruthy();
    expect(bucket(storage)).toMatchObject({ hiddenAgents: [] });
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
    expect(railOrder()).toEqual(["alpha", "zed", "Remote · laptop", "cy@laptop"]);
    expect(header("laptop").getAttribute("aria-expanded")).toBe("true");
    expect(screen.queryByRole("button", { name: /bob@laptop/ })).toBeNull();
    expect(screen.queryByTestId("nexus-rail-remote-head-s7test")).toBeNull();
    const menu = openFilterMenu();
    expect(within(menu).getByRole("menuitem", { name: "Show s7test" })).toBeTruthy();
    expect(within(menu).getByRole("menuitem", { name: "Show bravo@laptop" })).toBeTruthy();
    expect(second.set).not.toHaveBeenCalled();
  });

  it("keeps hidden agents in search (the palette) and on the Agents page", async () => {
    const storage = new Map<string, unknown>([
      [
        REMOTE_RAIL_KEY,
        {
          hideAll: true,
          byGateway: {
            [GATEWAY]: {
              hiddenNodes: ["laptop"],
              hiddenAgents: [{ key: "laptop/a_bravo", label: "bravo@laptop" }],
              openNodes: [],
            },
          },
        },
      ],
    ]);
    const { ui } = makeUi(storage);
    renderRail(ui);
    expect(screen.queryByRole("button", { name: /bob@laptop/ })).toBeNull();
    cleanup();

    const palette = createPaletteItemSource(ui);
    const labels = palette.getSnapshot().map((item) => item.label);
    expect(labels).toEqual(expect.arrayContaining(["bravo@laptop", "cy@laptop", "dee@s7test", "alpha"]));
    palette.dispose();

    let grid!: ReturnType<typeof render>;
    await act(async () => {
      grid = render(<AgentsGrid ui={ui} />);
    });
    const text = grid.container.textContent ?? "";
    for (const name of ["bravo", "cy", "dee", "@laptop", "@s7test", "alpha", "zed"]) {
      expect(text).toContain(name);
    }
  });

  it("keeps a long restore list inside a short window: the last 'Show …' is reached by keyboard and restores its agent", () => {
    const originalHeight = window.innerHeight;
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 320 });
    const scrolled: Element[] = [];
    const scrollIntoView = vi.fn(function (this: Element) {
      scrolled.push(this);
    });
    Element.prototype.scrollIntoView = scrollIntoView as unknown as Element["scrollIntoView"];
    try {
      // 30 stored hides on this Gateway; the real bravo@laptop is the last one.
      const hiddenAgents = [
        ...Array.from({ length: 29 }, (_, i) => ({ key: `farm/a_${i}`, label: `worker${i}@farm` })),
        { key: "laptop/a_bravo", label: "bravo@laptop" },
      ];
      const storage = new Map<string, unknown>([
        [
          REMOTE_RAIL_KEY,
          {
            hideAll: false,
            byGateway: { [GATEWAY]: { hiddenNodes: [], hiddenAgents, openNodes: ["laptop"] } },
          },
        ],
      ]);
      const { ui } = makeUi(storage);
      renderRail(ui);
      expect(screen.queryByRole("button", { name: /bob@laptop/ })).toBeNull();

      const menu = openFilterMenu();
      // Bounded to the window, with its own scroll (the stylesheet scrolls it).
      const top = parseFloat(menu.style.top);
      const maxHeight = parseFloat(menu.style.maxHeight);
      expect(top).toBeGreaterThanOrEqual(8);
      expect(maxHeight).toBeGreaterThan(0);
      expect(top + maxHeight).toBeLessThanOrEqual(320);
      const css = readFileSync(resolve(process.cwd(), "plugins/lens.nexus/ui/nexus.css"), "utf8");
      const rule = css.match(/\.nx-filtermenu \{[^}]*\}/)?.[0] ?? "";
      expect(rule).toContain("overflow-y: auto");
      // 30 restore rows cannot fit in the bounded height (rows are ~30px).
      const shows = within(menu).getAllByRole("menuitem", { name: /^Show / });
      expect(shows).toHaveLength(30);
      expect(shows.length * 30).toBeGreaterThan(maxHeight);

      // Keyboard: into the menu, then End reaches the last restore item and
      // scrolls it into view.
      within(menu).getAllByRole("menuitemradio")[0]!.focus();
      fireEvent.keyDown(document.activeElement!, { key: "End" });
      const last = shows[shows.length - 1]!;
      expect(last.textContent).toBe("Show bravo@laptop");
      expect(document.activeElement).toBe(last);
      expect(scrolled).toContain(last);
      // ArrowUp / ArrowDown walk the list too.
      fireEvent.keyDown(document.activeElement!, { key: "ArrowUp" });
      expect(document.activeElement).toBe(shows[shows.length - 2]);
      fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
      expect(document.activeElement).toBe(last);

      fireEvent.click(document.activeElement as HTMLElement);
      expect(screen.getByRole("button", { name: /bob@laptop/ })).toBeTruthy();
      expect(within(screen.getByRole("menu", { name: "Filter agents" })).queryByRole("menuitem", { name: "Show bravo@laptop" })).toBeNull();
      expect((bucket(storage) as { hiddenAgents: unknown[] }).hiddenAgents).toHaveLength(29);
    } finally {
      Object.defineProperty(window, "innerHeight", { configurable: true, value: originalHeight });
      delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
    }
  });

  it("scopes node and agent hides to their Gateway: A hides laptop, C's own laptop stays visible, back on A it is still hidden", async () => {
    const GATEWAY_A = "http://gateway-a:4100";
    const GATEWAY_C = "http://gateway-c:4100";
    const onA = snapshotFor(GATEWAY_A, [local("alpha"), remote("a1", "laptop")]);
    const onC = snapshotFor(GATEWAY_C, [local("alpha"), remote("c1", "laptop")]);
    const { ui, storage, switchTo } = makeUi(new Map(), onA);
    renderRail(ui);

    fireEvent.click(screen.getByRole("button", { name: "Actions for Remote · laptop" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Hide laptop" }));
    expect(screen.queryByTestId("nexus-rail-remote-head-laptop")).toBeNull();
    expect(bucket(storage, GATEWAY_A)).toMatchObject({ hiddenNodes: ["laptop"] });

    act(() => switchTo(onC));
    expect(railOrder()).toEqual(["alpha", "Remote · laptop"]);
    fireEvent.click(header("laptop"));
    expect(screen.getByRole("button", { name: /c1@laptop/ })).toBeTruthy();
    expect(bucket(storage, GATEWAY_C)).toMatchObject({ hiddenNodes: [] });
    // Hiding one agent on C stays C's.
    fireEvent.contextMenu(screen.getByRole("button", { name: /c1@laptop/ }), { clientX: 20, clientY: 20 });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Hide from rail" }));
    expect(bucket(storage, GATEWAY_C)).toMatchObject({
      hiddenAgents: [{ key: "laptop/a_c1", label: "c1@laptop" }],
    });

    act(() => switchTo(onA));
    expect(screen.queryByTestId("nexus-rail-remote-head-laptop")).toBeNull();
    expect(railOrder()).toEqual(["alpha"]);
    expect(bucket(storage, GATEWAY_A)).toMatchObject({ hiddenNodes: ["laptop"], hiddenAgents: [] });
    const menu = openFilterMenu();
    expect(within(menu).getByRole("menuitem", { name: "Show laptop" })).toBeTruthy();
    expect(within(menu).queryByRole("menuitem", { name: "Show c1@laptop" })).toBeNull();
  });

  it("an agent with no known node groups under 'Remote · unknown' but is never stored as a node or agent hide", async () => {
    const unknown: NexusMember = { ...remote("ghost", "x"), node: null, name: "ghost" };
    const { ui, storage } = makeUi(new Map(), snapshotFor(GATEWAY, [local("alpha"), unknown]));
    renderRail(ui);
    expect(railOrder()).toEqual(["alpha", "Remote · unknown"]);

    fireEvent.click(screen.getByRole("button", { name: "Actions for Remote · unknown" }));
    const groupMenu = screen.getByRole("menu", { name: "Actions for Remote · unknown" });
    expect(within(groupMenu).getAllByRole("menuitem").map((item) => item.textContent)).toEqual([
      "Hide remote agents",
    ]);
    fireEvent.keyDown(groupMenu, { key: "Escape" });

    fireEvent.click(header("unknown"));
    fireEvent.contextMenu(screen.getByRole("button", { name: /ghost/ }), { clientX: 20, clientY: 20 });
    expect(await screen.findByRole("menuitem", { name: "Open DM in main" })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: "Hide from rail" })).toBeNull();
    expect(bucket(storage)).toMatchObject({ hiddenNodes: [], hiddenAgents: [] });
  });

  it("a real node named 'remote' keeps its own group and its node hide", () => {
    const { ui, storage } = makeUi(new Map(), snapshotFor(GATEWAY, [local("alpha"), remote("rx", "remote")]));
    renderRail(ui);
    expect(railOrder()).toEqual(["alpha", "Remote · remote"]);
    fireEvent.click(screen.getByRole("button", { name: "Actions for Remote · remote" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Hide remote" }));
    expect(railOrder()).toEqual(["alpha"]);
    expect(bucket(storage)).toMatchObject({ hiddenNodes: ["remote"] });
  });

  describe("hides bind only to the live, proved roster source", () => {
    const GATEWAY_A = "http://gateway-a:4100";
    const GATEWAY_C = "http://gateway-c:4100";
    const ON_A = () => snapshotFor(GATEWAY_A, [local("alpha"), remote("a1", "laptop")]);
    const ON_C = () => snapshotFor(GATEWAY_C, [local("alpha"), remote("c1", "laptop")]);

    function cHidesNothing(storage: Map<string, unknown>) {
      const c = bucket(storage, GATEWAY_C) as
        | { hiddenNodes?: string[]; hiddenAgents?: unknown[] }
        | undefined;
      expect(c?.hiddenNodes ?? []).toEqual([]);
      expect(c?.hiddenAgents ?? []).toEqual([]);
    }

    it("a group menu opened on A is retired by a direct switch to connected C and writes nothing into C", () => {
      const { ui, storage, switchTo } = makeUi(new Map(), ON_A());
      renderRail(ui);
      fireEvent.click(screen.getByRole("button", { name: "Actions for Remote · laptop" }));
      const staleHide = screen.getByRole("menuitem", { name: "Hide laptop" });

      act(() => switchTo(ON_C()));
      // Retired with the switch, before any click.
      expect(screen.queryByRole("menu", { name: "Actions for Remote · laptop" })).toBeNull();
      fireEvent.click(staleHide);
      cHidesNothing(storage);
      expect(screen.getByTestId("nexus-rail-remote-head-laptop")).toBeTruthy();
    });

    it("a Hide clicked after the source changed but before the rail re-rendered is refused at dispatch", async () => {
      const { ui, storage, switchTo, setSilently } = makeUi(new Map(), ON_A());
      renderRail(ui);

      // Group menu: the store moves to C before the rail has re-rendered.
      fireEvent.click(screen.getByRole("button", { name: "Actions for Remote · laptop" }));
      const hideNode = screen.getByRole("menuitem", { name: "Hide laptop" });
      setSilently(ON_C());
      fireEvent.click(hideNode);
      cHidesNothing(storage);
      expect((bucket(storage, GATEWAY_A) as { hiddenNodes?: string[] } | undefined)?.hiddenNodes ?? []).toEqual([]);

      // The row's own Hide is refused the same way.
      act(() => switchTo(ON_A()));
      fireEvent.click(header("laptop"));
      fireEvent.contextMenu(screen.getByRole("button", { name: /a1@laptop/ }), { clientX: 20, clientY: 20 });
      const hideRow = await screen.findByRole("menuitem", { name: "Hide from rail" });
      setSilently(ON_C());
      fireEvent.click(hideRow);
      cHidesNothing(storage);
      expect(bucket(storage, GATEWAY_A)).toMatchObject({ hiddenAgents: [] });
    });

    it("a failed C roster read that keeps A's rows offers no node or agent hide and applies no bucket to them", async () => {
      const storage = new Map<string, unknown>([
        [
          REMOTE_RAIL_KEY,
          { hideAll: false, byGateway: { [GATEWAY_C]: { hiddenNodes: ["laptop"], hiddenAgents: [], openNodes: [] } } },
        ],
      ]);
      const { ui, switchTo } = makeUi(storage, ON_A());
      renderRail(ui);
      // C's status is published, but its members read failed: A's rows remain.
      act(() =>
        switchTo({
          ...ON_A(),
          status: { configured: true, connected: true, gatewayUrl: GATEWAY_C, writeAuthenticated: true },
          sourceEpoch: 2,
          rosterEpoch: 1,
          errors: { members: "members read failed" },
        }),
      );
      // C's own "laptop" hide is not applied to A's retained laptop rows.
      expect(screen.getByTestId("nexus-rail-remote-head-laptop")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Actions for Remote · laptop" }));
      const menu = screen.getByRole("menu", { name: "Actions for Remote · laptop" });
      expect(within(menu).getAllByRole("menuitem").map((item) => item.textContent)).toEqual([
        "Hide remote agents",
      ]);
      fireEvent.keyDown(menu, { key: "Escape" });
      // Groups still open and close for this view, without writing a bucket.
      fireEvent.click(header("laptop"));
      fireEvent.contextMenu(screen.getByRole("button", { name: /a1@laptop/ }), { clientX: 20, clientY: 20 });
      await act(async () => undefined);
      // Retained rows are read-only: no row menu, so no "Hide from rail".
      expect(screen.queryByRole("menuitem", { name: "Hide from rail" })).toBeNull();
      expect(bucket(storage, GATEWAY_C)).toMatchObject({ hiddenNodes: ["laptop"], hiddenAgents: [], openNodes: [] });
    });

    function seededBoth() {
      const hidden = {
        hiddenNodes: ["laptop"],
        hiddenAgents: [{ key: "laptop/a_shared", label: "shared@laptop" }],
        openNodes: [],
      };
      return new Map<string, unknown>([
        [REMOTE_RAIL_KEY, { hideAll: false, byGateway: { [GATEWAY_A]: hidden, [GATEWAY_C]: hidden } }],
      ]);
    }

    for (const [label, next] of [
      ["a connected switch to C", () => ON_C()],
      [
        "a same-URL generation replacement",
        () => ({
          ...ON_A(),
          status: { configured: true, connected: true, gatewayUrl: GATEWAY_A, writeAuthenticated: true, sourceGeneration: "g2" },
        }),
      ],
    ] as const) {
      it(`the Filter menu closes on ${label}; a focused Show item does nothing on Enter or click`, () => {
        const storage = seededBoth();
        const { ui, set, switchTo } = makeUi(storage, ON_A());
        renderRail(ui);
        const menu = openFilterMenu();
        const showNode = within(menu).getByRole("menuitem", { name: "Show laptop" });
        const showAgent = within(menu).getByRole("menuitem", { name: "Show shared@laptop" });
        showNode.focus();
        expect(document.activeElement).toBe(showNode);
        const before = JSON.stringify(storage.get(REMOTE_RAIL_KEY));

        act(() => switchTo(next()));
        expect(screen.queryByRole("menu", { name: "Filter agents" })).toBeNull();
        const filter = screen.getByRole("button", { name: "Filter agents" });
        expect(filter.getAttribute("aria-expanded")).toBe("false");
        expect(document.activeElement).toBe(filter);
        // The retired items can no longer act, by keyboard or pointer.
        fireEvent.keyDown(showNode, { key: "Enter" });
        fireEvent.click(showNode);
        fireEvent.keyDown(showAgent, { key: "Enter" });
        fireEvent.click(showAgent);
        expect(JSON.stringify(storage.get(REMOTE_RAIL_KEY))).toBe(before);
        expect(set).not.toHaveBeenCalled();

        // Only an explicit reopen on the new source shows (and acts on) its own list.
        const reopened = openFilterMenu();
        fireEvent.click(within(reopened).getByRole("menuitem", { name: "Show laptop" }));
        const nextGateway = next().status!.gatewayUrl!;
        expect(bucket(storage, nextGateway)).toMatchObject({ hiddenNodes: [] });
        if (nextGateway !== GATEWAY_A) {
          expect(bucket(storage, GATEWAY_A)).toMatchObject({ hiddenNodes: ["laptop"] });
        }
      });
    }

    it("a Show clicked after the store moved on but before the Filter menu re-rendered is refused", () => {
      const storage = seededBoth();
      const { ui, setSilently } = makeUi(storage, ON_A());
      renderRail(ui);
      const showNode = within(openFilterMenu()).getByRole("menuitem", { name: "Show laptop" });
      const before = JSON.stringify(storage.get(REMOTE_RAIL_KEY));
      setSilently(ON_C());
      fireEvent.click(showNode);
      expect(JSON.stringify(storage.get(REMOTE_RAIL_KEY))).toBe(before);
    });

    it("a same-URL source generation change retires an open group menu", () => {
      const generation = (sourceGeneration: string) => ({
        ...ON_A(),
        status: {
          configured: true,
          connected: true,
          gatewayUrl: GATEWAY_A,
          writeAuthenticated: true,
          sourceGeneration,
        },
      });
      const { ui, storage, switchTo } = makeUi(new Map(), generation("g1"));
      renderRail(ui);
      fireEvent.click(screen.getByRole("button", { name: "Actions for Remote · laptop" }));
      const staleHide = screen.getByRole("menuitem", { name: "Hide laptop" });
      act(() => switchTo(generation("g2")));
      expect(screen.queryByRole("menu", { name: "Actions for Remote · laptop" })).toBeNull();
      fireEvent.click(staleHide);
      expect(bucket(storage, GATEWAY_A)).toBeUndefined();
    });
  });
});
