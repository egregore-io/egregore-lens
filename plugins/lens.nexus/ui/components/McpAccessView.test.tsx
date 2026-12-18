// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NexusSnapshot } from "../store";
import type { NexusUi } from "../runtime";
import type {
  McpGrantAuditEntry,
  McpGrantEffectiveResponse,
  McpGrantEntry,
} from "../mcpGrantsApi";
import { McpAccessView } from "./McpAccessView";

const GW = "http://127.0.0.1:4197";

afterEach(() => {
  cleanup();
});

const members = [
  {
    agentId: "a_vector",
    name: "vector",
    sessionId: "s_vector",
    agent: "claude",
    role: null,
    kind: "agent",
    presence: "online",
    currentWork: null,
  },
  {
    agentId: "a_runner",
    name: "runner",
    sessionId: "s_runner",
    agent: "codex",
    role: null,
    kind: "agent",
    presence: "online",
    currentWork: null,
  },
  {
    agentId: "h_owner",
    name: "owner",
    sessionId: "s_owner",
    agent: "human",
    role: "admin",
    kind: "human",
    presence: "online",
    currentWork: null,
  },
];

const snapshot = {
  status: {
    configured: true,
    connected: true,
    writeAuthenticated: true,
    gatewayUrl: GW,
    sourceGeneration: "gen-42",
  },
  threads: [],
  members,
  runtimes: [],
  avatars: new Map(),
  conversationRevisions: {},
  errors: {},
  loading: false,
} as unknown as NexusSnapshot;

function createLiveHubMock() {
  let revision = 5;
  let grants: McpGrantEntry[] = [
    {
      agentId: "a_vector",
      agentName: "vector",
      target: "playwright/browser_click",
      effect: "deny",
      updatedAt: 1797600000,
      updatedBy: "operator:Lens:owner",
      note: "Read-only browser inspection",
    },
  ];
  const audit: McpGrantAuditEntry[] = [
    {
      revision: 5,
      at: 1797600000,
      actor: "operator:Lens:owner",
      op: "revoke",
      agentId: "a_vector",
      agentName: "vector",
      target: "playwright/browser_click",
      effect: "deny",
      note: "Read-only browser inspection",
    },
  ];

  const effectiveFor = (agentId: string): McpGrantEffectiveResponse => {
    const agentOverrides = grants.filter((g) => g.agentId === agentId);
    const find = (target: string) => agentOverrides.find((g) => g.target === target);
    const pwOv = find("playwright");
    const clickOv = find("playwright/browser_click");
    const snapOv = find("playwright/browser_snapshot");
    const pwAllowed = pwOv ? pwOv.effect === "allow" : true;
    const clickAllowed = clickOv ? clickOv.effect === "allow" : pwAllowed;
    const snapAllowed = snapOv ? snapOv.effect === "allow" : pwAllowed;
    return {
      revision,
      agentId,
      agentName: agentId === "a_vector" ? "vector" : "runner",
      origin: "local",
      defaultPolicy: "allow_local",
      overrides: agentOverrides,
      providers: [
        {
          providerId: "playwright",
          displayName: "Playwright",
          online: true,
          allowed: pwAllowed,
          effect: pwAllowed ? "allow" : "deny",
          reason: pwOv
            ? `Explicit ${pwOv.effect} override`
            : "Allowed by default policy (allow_local)",
          matchedTarget: pwOv?.target ?? null,
          isOverride: Boolean(pwOv),
          tools: [
            {
              toolId: "browser_click",
              wireName: "playwright__browser_click",
              allowed: clickAllowed,
              effect: clickAllowed ? "allow" : "deny",
              reason: clickOv
                ? `Explicit ${clickOv.effect} override`
                : pwOv
                  ? `Inherited from ${pwOv.target}`
                  : "Allowed by default policy (allow_local)",
              matchedTarget: clickOv?.target ?? pwOv?.target ?? null,
              isOverride: Boolean(clickOv || pwOv),
            },
            {
              toolId: "browser_snapshot",
              wireName: "playwright__browser_snapshot",
              allowed: snapAllowed,
              effect: snapAllowed ? "allow" : "deny",
              reason: snapOv
                ? `Explicit ${snapOv.effect} override`
                : pwOv
                  ? `Inherited from ${pwOv.target}`
                  : "Allowed by default policy (allow_local)",
              matchedTarget: snapOv?.target ?? pwOv?.target ?? null,
              isOverride: Boolean(snapOv || pwOv),
            },
          ],
        },
      ],
    };
  };

  const invoke = vi.fn(async (verb: string, args: Record<string, unknown> = {}) => {
    if (verb === "mcp_grants_list") {
      return { revision, defaultPolicy: "allow_local", updatedAt: 1797600000, grants: [...grants] };
    }
    if (verb === "mcp_grants_effective") {
      return effectiveFor(String(args.agent ?? ""));
    }
    if (verb === "mcp_grants_audit") {
      return { revision, entries: [...audit] };
    }
    if (verb === "mcp_grants_grant" || verb === "mcp_grants_revoke") {
      const effect = verb === "mcp_grants_grant" ? "allow" : "deny";
      const agentId = String(args.agent);
      const target = String(args.target);
      revision += 1;
      grants = grants.filter((g) => !(g.agentId === agentId && g.target === target));
      const entry: McpGrantEntry = {
        agentId,
        agentName: agentId === "a_vector" ? "vector" : "runner",
        target,
        effect,
        updatedAt: 1797600100 + revision,
        updatedBy: "operator:Lens:owner",
      };
      grants.push(entry);
      audit.unshift({
        revision,
        at: entry.updatedAt,
        actor: entry.updatedBy,
        op: verb === "mcp_grants_grant" ? "grant" : "revoke",
        agentId,
        agentName: entry.agentName,
        target,
        effect,
      });
      return { revision, entry, changed: true };
    }
    if (verb === "mcp_grants_reset") {
      const agentId = String(args.agent);
      const target = typeof args.target === "string" ? args.target : null;
      const before = grants.length;
      grants = grants.filter((g) =>
        target ? !(g.agentId === agentId && g.target === target) : g.agentId !== agentId,
      );
      const removedCount = before - grants.length;
      revision += 1;
      audit.unshift({
        revision,
        at: 1797600200 + revision,
        actor: "operator:Lens:owner",
        op: "reset",
        agentId,
        agentName: agentId === "a_vector" ? "vector" : "runner",
        target,
        removedCount,
      });
      return { revision, agentId, agentName: agentId === "a_vector" ? "vector" : "runner", removedCount };
    }
    return {};
  });

  const ui = {
    store: { getSnapshot: () => snapshot, subscribe: () => () => {}, refresh: vi.fn() },
    ctx: { backend: { invoke }, nav: { openSurface: vi.fn() }, fail: vi.fn() },
  } as unknown as NexusUi;

  return { invoke, ui };
}

describe("McpAccessView", () => {
  it("answers 'Can X call Y?' from Nexus effective report and resets overrides back to default", async () => {
    const { invoke, ui } = createLiveHubMock();
    render(
      <McpAccessView ui={ui} snapshot={snapshot} initialAgentId="a_vector" onBack={vi.fn()} />,
    );

    const checkCard = await screen.findByTestId("nexus-mcp-can-call");
    await waitFor(() =>
      expect(within(checkCard).getByTestId("nexus-mcp-can-call-result").textContent).toContain(
        "Yes — vector can access Playwright",
      ),
    );

    // Pick browser_click in "Can X call Y?" -> Nexus reports denied by explicit override
    fireEvent.change(within(checkCard).getByLabelText("MCP tool to check"), {
      target: { value: "browser_click" },
    });
    expect(within(checkCard).getByTestId("nexus-mcp-can-call-result").textContent).toContain(
      "No — vector cannot call playwright/browser_click",
    );
    expect(within(checkCard).getByTestId("nexus-mcp-can-call-result").textContent).toContain(
      "Explicit deny override",
    );

    // Reset the override directly from the "Can X call Y?" bar -> calls mcp_grants_reset with expectedRevision
    fireEvent.click(within(checkCard).getByRole("button", { name: "Default" }));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(
        "mcp_grants_reset",
        expect.objectContaining({
          agent: "a_vector",
          target: "playwright/browser_click",
          expectedRevision: 5,
          expectedGatewayUrl: GW,
          expectedSourceGeneration: "gen-42",
        }),
      ),
    );
    await waitFor(() =>
      expect(within(checkCard).getByTestId("nexus-mcp-can-call-result").textContent).toContain(
        "Yes — vector can call playwright/browser_click",
      ),
    );
  });

  it("supports Reset all to default in By agent view", async () => {
    const { invoke, ui } = createLiveHubMock();
    render(
      <McpAccessView ui={ui} snapshot={snapshot} initialAgentId="a_vector" onBack={vi.fn()} />,
    );

    const resetAll = await screen.findByTestId("nexus-mcp-reset-all");
    expect(resetAll.textContent).toContain("Reset all (1) to default");
    fireEvent.click(resetAll);

    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(
        "mcp_grants_reset",
        expect.objectContaining({
          agent: "a_vector",
          expectedRevision: 5,
        }),
      ),
    );
    await waitFor(() => expect(screen.queryByTestId("nexus-mcp-reset-all")).toBeNull());
  });

  it("switches to By tool view, compares agents on one tool, and updates one agent inline", async () => {
    const { invoke, ui } = createLiveHubMock();
    render(
      <McpAccessView ui={ui} snapshot={snapshot} initialAgentId="a_vector" onBack={vi.fn()} />,
    );

    fireEvent.click(await screen.findByRole("button", { name: "By tool" }));
    const panel = await screen.findByTestId("nexus-mcp-by-tool");

    await waitFor(() => expect(within(panel).getByTestId("nexus-mcp-bytool-agent-a_vector")).toBeTruthy());
    fireEvent.change(within(panel).getByLabelText("MCP tool for By tool view"), {
      target: { value: "browser_click" },
    });

    const deniedAgentRow = within(panel).getByTestId("nexus-mcp-bytool-agent-a_vector");
    const allowedAgentRow = within(panel).getByTestId("nexus-mcp-bytool-agent-a_runner");
    expect(deniedAgentRow.textContent).toContain("Denied");
    expect(allowedAgentRow.textContent).toContain("Allowed");

    // Revoke runner on playwright/browser_click right in By tool view
    fireEvent.click(within(allowedAgentRow).getByRole("button", { name: "Deny" }));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(
        "mcp_grants_revoke",
        expect.objectContaining({
          agent: "a_runner",
          target: "playwright/browser_click",
          expectedRevision: 5,
        }),
      ),
    );
    await waitFor(() => expect(within(panel).getByTestId("nexus-mcp-bytool-agent-a_runner").textContent).toContain("Denied"));
  });

  it("loads and filters Access history from Nexus mcp_grants_audit", async () => {
    const { ui } = createLiveHubMock();
    render(
      <McpAccessView ui={ui} snapshot={snapshot} initialTab="history" onBack={vi.fn()} />,
    );

    const history = await screen.findByTestId("nexus-mcp-history");
    const entry = await within(history).findByTestId("nexus-mcp-audit-5");
    expect(entry.textContent).toContain("Denied");
    expect(entry.textContent).toContain("vector");
    expect(entry.textContent).toContain("playwright/browser_click");
    expect(entry.textContent).toContain("Read-only browser inspection");

    fireEvent.change(within(history).getByRole("searchbox"), { target: { value: "nomatch" } });
    expect(within(history).getByText("No matching history entries")).toBeTruthy();
  });

  it("surfaces local operator authority 403 errors honestly without faking state", async () => {
    const invoke = vi.fn(async () => {
      throw new Error("nexus gateway 403 on /api/v1/mcp/grants: MCP access grants require local operator authority");
    });
    const ui = {
      store: { getSnapshot: () => snapshot, subscribe: () => () => {}, refresh: vi.fn() },
      ctx: { backend: { invoke }, nav: { openSurface: vi.fn() }, fail: vi.fn() },
    } as unknown as NexusUi;

    render(<McpAccessView ui={ui} snapshot={snapshot} onBack={vi.fn()} />);
    const alert = await screen.findByTestId("nexus-mcp-error");
    expect(alert.textContent).toContain("MCP access grants require local operator authority");
  });

  it("preserves a 409 conflict alert after re-syncing grants on mutation failure", async () => {
    const { invoke, ui } = createLiveHubMock();
    const baseImpl = invoke.getMockImplementation()!;
    let failOnce = true;
    invoke.mockImplementation(async (verb: string, args: Record<string, unknown> = {}) => {
      if (verb === "mcp_grants_revoke" && failOnce) {
        failOnce = false;
        throw new Error("nexus gateway 409 on /api/v1/mcp/grants/revoke: revision conflict");
      }
      return baseImpl(verb, args);
    });

    render(<McpAccessView ui={ui} snapshot={snapshot} initialAgentId="a_vector" onBack={vi.fn()} />);
    const providerCard = await screen.findByTestId("nexus-mcp-provider-playwright");
    fireEvent.click(within(providerCard).getByRole("button", { name: "Deny" }));

    const alert = await screen.findByTestId("nexus-mcp-error");
    expect(alert.textContent).toContain("Grants changed elsewhere");
    // Wait a tick for refreshAll() to finish and verify the error banner stays visible.
    await waitFor(() =>
      expect(invoke.mock.calls.filter(([v]) => v === "mcp_grants_list").length).toBeGreaterThanOrEqual(2),
    );
    expect(screen.getByTestId("nexus-mcp-error").textContent).toContain("Grants changed elsewhere");
  });

  it("uses the latest global currentRevision across agents instead of a stale per-agent cached revision", async () => {
    const { invoke, ui } = createLiveHubMock();
    render(<McpAccessView ui={ui} snapshot={snapshot} initialAgentId="a_vector" onBack={vi.fn()} />);

    // Wait for vector's initial effective report at revision 5.
    await screen.findByTestId("nexus-mcp-provider-playwright");

    // Switch to runner and mutate runner (advancing Nexus global revision 5 -> 6).
    fireEvent.change(screen.getByLabelText("Select agent"), { target: { value: "a_runner" } });
    const secondAgentProvider = await screen.findByTestId("nexus-mcp-provider-playwright");
    fireEvent.click(within(secondAgentProvider).getByRole("button", { name: "Deny" }));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(
        "mcp_grants_revoke",
        expect.objectContaining({ agent: "a_runner", target: "playwright", expectedRevision: 5 }),
      ),
    );

    // Switch back to vector (whose cached effective report was revision 5 before reload) and mutate.
    // Expected revision must be 6 (from currentRevision), never stale 5.
    fireEvent.change(screen.getByLabelText("Select agent"), { target: { value: "a_vector" } });
    const firstAgentProvider = await screen.findByTestId("nexus-mcp-provider-playwright");
    fireEvent.click(within(firstAgentProvider).getByRole("button", { name: "Deny" }));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(
        "mcp_grants_revoke",
        expect.objectContaining({ agent: "a_vector", target: "playwright", expectedRevision: 6 }),
      ),
    );
  });
});
