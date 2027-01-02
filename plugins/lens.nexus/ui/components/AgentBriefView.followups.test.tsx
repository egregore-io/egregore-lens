// @vitest-environment jsdom
// agent-brief design: the Identity row, the host usage card and the one native
// select chevron (core <Select data-chevron="native">).
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTestRuntime, LensRuntimeProvider, type LensAnalyticsRuntime } from "@/runtime";
import { createFixtureAnalytics } from "@/ui/features/analytics/analyticsFixtures";
import type { DmPreview } from "../dmPreview";
import type { NexusUi } from "../runtime";
import type { NexusSnapshot } from "../store";
import { AgentBriefView } from "./AgentBriefView";

vi.mock("@/ui/workbench/routing/paneActivation", () => ({ requestPaneActivation: vi.fn() }));

afterEach(cleanup);

const GW = "http://127.0.0.1:4197";
const member = {
  agentId: "a_drafter", name: "Drafter", sessionId: "s_drafter_1", agent: "claude", role: "UI builder", kind: "agent", presence: "online",
};
const snapshot = {
  status: { configured: true, connected: true, writeAuthenticated: true, gatewayUrl: GW },
  gatewayOffline: false, threads: [], members: [member], runtimes: [], avatars: new Map(),
  conversationRevisions: {}, errors: {}, loading: false,
} as unknown as NexusSnapshot;

function facts(over: Record<string, unknown> = {}) {
  return {
    live: {
      model: { modelLabel: "Opus", modelId: "opus", effortLabel: "High" }, telemetry: null, liveAvailable: true,
      turnActive: false, compactionActive: false, compactionLabel: null, queueLabel: null, waitingRequestsLabel: null,
    },
    harness: "claude", harnessName: "Claude Code", runtime: { transport: "acp", startedAt: Date.now() - 60_000 },
    runtimeCount: 1, lastSeen: Date.now() - 5_000, presence: "online", connection: null,
    operatorStopped: false, runtimeStopped: false, isPinned: true, attach: null, lifecycle: [],
    permissionScope: { gatewayUrl: GW, agentId: "a_drafter", sessionId: "s_drafter_1" },
    noCompactionSignal: false, capabilities: [],
    ...over,
  };
}

const contract = {
  hero: { name: "Drafter", status: { state: "online", label: "online" } },
  context: {},
  telemetry: { rows: [] },
  drilldown: { latest: [], history: { initial: [], total: 0 }, search: async () => [] },
  tasks: { subagents: [], background: [] },
  session: [], details: [],
};

function setup({ analytics, withMember = true }: { analytics?: LensAnalyticsRuntime | null; withMember?: boolean } = {}) {
  const openSurface = vi.fn();
  const invoke = vi.fn(async (verb: string) => {
    if (verb === "accounts_list")
      return { providerAvailable: true, accounts: [
        { id: "acc_w", harness: "claude", label: "Work · Max", status: "active", attachedIdentities: [{ agentId: "a_drafter" }], usage: { windows: [] } },
        { id: "acc_p", harness: "claude", label: "Personal · Pro", status: "active", attachedIdentities: [], usage: { windows: [] } },
      ] };
    if (verb === "agent_auto_approve_get") return { enabled: false, revision: 1 };
    return {};
  });
  const ui = {
    store: { getSnapshot: () => snapshot, subscribe: () => () => {}, refresh: vi.fn() },
    ctx: { backend: { invoke }, nav: { openSurface }, fail: vi.fn(), events: { on: () => () => {} } },
    memberForAgent: () => null,
    openConversation: vi.fn(), openAgentSession: vi.fn(), openAgentBrief: vi.fn(),
  } as unknown as NexusUi;
  const runtime = createTestRuntime(analytics === undefined ? {} : ({ analytics } as never));
  const page = (
    tab: string,
    dmPreview: DmPreview = { state: "unavailable" },
    contractOverride?: Partial<typeof contract>,
  ) => (
    <LensRuntimeProvider runtime={runtime}>
      <AgentBriefView
        ui={ui}
        snapshot={snapshot}
        name="Drafter"
        contract={{ ...contract, ...contractOverride } as never}
        facts={facts() as never}
        member={withMember ? (member as never) : null}
        dmPreview={dmPreview}
        initialTab={tab}
      />
    </LensRuntimeProvider>
  );
  return { ui, openSurface, invoke, page };
}

describe("Agent brief v8 · Identity row", () => {
  it("opens the same profile destination as the hero's Profile button", async () => {
    const { openSurface, page } = setup();
    render(page("session"));
    const runtime = screen.getByTestId("nexus-agent-brief-runtime");
    const identity = within(runtime).getByTestId("nexus-agent-brief-identity");
    // First row of Runtime, labelled Identity, with the avatar and the name.
    expect(runtime.querySelector(".nx-ap-kv")).toBe(identity);
    expect(identity.querySelector(":scope > span")?.textContent).toBe("Identity");
    const button = within(identity).getByRole("button", { name: "Open Drafter’s identity" });
    expect(button.textContent).toBe("Drafter");
    expect(button.querySelector(".nx-ab-idmark")).toBeTruthy();

    fireEvent.click(button);
    fireEvent.click(screen.getByRole("button", { name: "Profile" }));
    expect(openSurface).toHaveBeenCalledTimes(2);
    expect(openSurface.mock.calls[0]).toEqual(openSurface.mock.calls[1]);
    expect(openSurface.mock.calls[0]).toEqual([
      "nexus",
      expect.objectContaining({ view: "profile", gatewayUrl: GW, agentId: "a_drafter" }),
      { title: "Nexus" },
    ]);
  });

  it("shows the name without a link when the agent is not on the roster", () => {
    const { page } = setup({ withMember: false });
    render(page("session"));
    const identity = screen.getByTestId("nexus-agent-brief-identity");
    expect(within(identity).queryByRole("button")).toBeNull();
    expect(identity.textContent).toBe("IdentityDrafter");
  });
});

describe("Agent brief v8 · usage card", () => {
  function spied(opts: Parameters<typeof createFixtureAnalytics>[0] = {}) {
    const base = createFixtureAnalytics(opts);
    return { ...base, agentUsage: vi.fn(base.agentUsage) };
  }

  it("renders the host usage card on the Usage tab from the runtime's agentUsage", async () => {
    const analytics = spied();
    const { page } = setup({ analytics });
    render(page("usage"));
    const tab = screen.getByTestId("nexus-agent-brief-usage-tab");
    const card = await within(tab).findByTestId("agent-usage-card");
    await within(card).findByText("Hourly");
    expect(analytics.agentUsage).toHaveBeenCalledWith(expect.objectContaining({ agentId: "a_drafter", window: "24h" }));
    expect(within(card).getByText("1.72M")).toBeTruthy();
    expect(within(card).getByRole("button", { name: /View in analytics/ })).toBeTruthy();
    // No Nexus role in the brief's usage.
    expect(tab.textContent).not.toContain("UI builder");
  });

  it("shows the card's empty and missing-source states", async () => {
    const empty = setup({ analytics: spied({ empty: true }) });
    render(empty.page("usage"));
    expect(await screen.findByText("No proxy requests from Drafter in this range.")).toBeTruthy();
    cleanup();
    const missing = setup({ analytics: spied({ proxyMissing: true }) });
    render(missing.page("usage"));
    expect(await screen.findByText(/Proxy log unavailable/)).toBeTruthy();
  });

  it("draws no card where the runtime has no analytics, or without a roster agent", async () => {
    const none = setup({ analytics: null });
    render(none.page("usage"));
    await waitFor(() => expect(screen.getByTestId("nexus-agent-brief-usage-tab")).toBeTruthy());
    expect(screen.queryByTestId("agent-usage-card")).toBeNull();
    cleanup();
    const analytics = spied();
    const noMember = setup({ analytics, withMember: false });
    render(noMember.page("usage"));
    expect(screen.queryByTestId("agent-usage-card")).toBeNull();
    expect(analytics.agentUsage).not.toHaveBeenCalled();
  });
});

describe("One native select chevron", () => {
  it("the brief's account and permission selects opt into the core chevron", async () => {
    const { page } = setup();
    render(page("session"));
    const account = await screen.findByRole("combobox", { name: "Switch account" });
    const permissions = await screen.findByRole("combobox", { name: "Permission requests" });
    for (const select of [account, permissions]) {
      expect(select.classList.contains("lens-select")).toBe(true);
      expect(select.getAttribute("data-chevron")).toBe("native");
    }
  });

  it("keeps no plugin copy of the chevron rule", () => {
    const plugin = readFileSync(join(__dirname, "agentProfile.css"), "utf8");
    const core = readFileSync(join(__dirname, "../../../../src/ui/design/primitives/primitives.css"), "utf8");
    const selectRules = [...plugin.matchAll(/([^{}]*\.lens-select[^{}]*)\{([^}]*)\}/g)];
    expect(selectRules.length).toBeGreaterThan(0);
    for (const [, , body] of selectRules) expect(body).not.toMatch(/appearance\s*:/);
    expect(core).toMatch(/\.lens-select\[data-chevron="native"\]\s*\{[^}]*appearance:\s*auto/);
  });
});

it("holds the opening only while the visible direct message preview loads", () => {
  const { page } = setup();
  const view = render(page("overview", { state: "loading" }));
  const pending = () => screen.getByTestId("nexus-agent-brief-dm").hasAttribute("data-lens-opening-pending");
  expect(pending()).toBe(true);
  view.rerender(page("overview", { state: "ready", messages: [] }));
  expect(pending()).toBe(false);
  view.rerender(page("overview", { state: "loading" }));
  expect(pending()).toBe(true);
  view.rerender(page("overview", { state: "unavailable" }));
  expect(pending()).toBe(false);
});

it("clears the artifact filter on Escape and shows an alert when loading earlier artifacts fails", async () => {
  const { page } = setup();
  const load = vi.fn().mockRejectedValueOnce(new Error("read failed"));
  render(page("artifacts", { state: "unavailable" }, {
    drilldown: {
      latest: [],
      history: { initial: [], total: 2, load } as never,
      search: async () => [],
    },
  }));

  const search = screen.getByRole("searchbox", { name: "Filter artifacts" }) as HTMLInputElement;
  fireEvent.change(search, { target: { value: "report" } });
  expect(search.value).toBe("report");
  fireEvent.keyDown(search, { key: "Escape" });
  expect(search.value).toBe("");

  fireEvent.click(screen.getByRole("button", { name: "Show earlier artifacts" }));
  expect((await screen.findByRole("alert")).textContent).toContain("Could not load earlier artifacts.");
});
