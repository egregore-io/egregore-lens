// @vitest-environment jsdom
// The skills and tools library the Agent Brief shows, mounted on its own.
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerRoleAgentDriver, type RoleAgentConfigReadResult, type RoleAgentDriver } from "@/stores/roles";
import type { NexusSnapshot } from "../store";
import type { NexusUi } from "../runtime";
import { NextBootNotice, SkillsAndTools, memberRuntimeCwd, useAgentGrants } from "./agentShared";
import { notifyMcpHubChanged } from "../mcpGrantsApi";

const GW = "http://127.0.0.1:4197";
function Library({ ui, snap }: { ui: NexusUi; snap: NexusSnapshot }) {
  const grants = useAgentGrants(ui, member as never, memberRuntimeCwd(snap, member as never));
  return (
    <>
      {grants.nextBoot ? <NextBootNotice ui={ui} member={member as never} offline={false} /> : null}
      <SkillsAndTools
        {...grants}
        onHubGrant={grants.hubGrant}
        onResetHubTools={grants.resetHubTools}
        agentId={member.agentId}
        agentName={member.name}
        ui={ui}
        gatewayUrl={GW}
      />
    </>
  );
}
let unregister: (() => void) | null = null;
afterEach(() => {
  cleanup();
  unregister?.();
  unregister = null;
});

const member = {
  agentId: "a_designer",
  name: "designer",
  sessionId: "s_designer",
  agent: "claude",
  role: null,
  kind: "agent",
  presence: "online",
  currentWork: "Reviewed the rail plan",
};

const snapshot = {
  status: { configured: true, connected: true, writeAuthenticated: true, gatewayUrl: GW },
  threads: [],
  members: [member],
  runtimes: [
    {
      agentId: "a_designer",
      runtimeId: "s_designer",
      active: true,
      presence: "online",
      harness: "claude",
      cwd: "~/.nexus/agents/a_designer/sessions/s_designer",
      model: "claude-opus",
    },
  ],
  avatars: new Map(),
  conversationRevisions: {},
  errors: {},
  loading: false,
} as unknown as NexusSnapshot;

function config(skillsOn: string[], playwright: "allow" | "deny" | null): RoleAgentConfigReadResult {
  return {
    version: 2,
    multiGroupMode: false,
    groups: {},
    agentGroups: {},
    scopes: {
      "agent:a_designer": {
        hubGrants: { playwright: "allow", "playwright/browser_click": "deny" },
        mcpServers: { pixellab: { spec: { type: "http", url: "https://pixellab.example/mcp" } } },
      },
    },
    effective: {
      harness: "claude",
      cascade: ["defaults", "agent:a_designer"],
      launchConfig: null,
      provenance: {
        skills: Object.fromEntries(
          skillsOn.map((n) => [n, { source: "agent:a_designer", enabled: true, overridden: false }]),
        ),
        hubGrants: {
          ...(playwright ? { playwright: { source: "agent:a_designer", effect: playwright, overridden: false } } : {}),
          "playwright/browser_click": { source: "agent:a_designer", effect: "deny", overridden: false },
        },
        mcpServers: {},
      },
    },
  };
}

function setup(
  initial: RoleAgentConfigReadResult,
  extra: Partial<RoleAgentDriver> = {},
  snap: NexusSnapshot = snapshot,
  invokeImpl?: (verb: string, args?: Record<string, unknown>) => Promise<unknown>,
) {
  let current = initial;
  const driver = {
    ...extra,
    setJobRole: vi.fn(),
    sendNote: vi.fn(),
    listSkills: vi.fn(async () => [
      { name: "crit", description: "Review", source: "user" },
      { name: "impeccable", description: "Design", source: "plugin" },
    ]),
    readAgentConfig: vi.fn(async () => current),
    setAgentConfigScope: vi.fn(async () => ({})),
  } satisfies RoleAgentDriver;
  unregister = registerRoleAgentDriver(driver);
  const invoke = vi.fn(
    invokeImpl ??
      (async (verb: string) =>
        verb === "accounts_list"
          ? {
              providerAvailable: true,
              accounts: [
                { id: "acc_w", harness: "claude", label: "Work account · Max", status: "active", attachedIdentities: [{ agentId: "a_designer" }] },
                { id: "acc_p", harness: "claude", label: "Personal account · Pro", status: "active", attachedIdentities: [] },
                { id: "acc_c", harness: "codex", label: "Codex work", status: "active", attachedIdentities: [] },
              ],
            }
          : { agentId: "a_designer", byHarness: {}, version: 2 }),
  );
  const ui = {
    store: { getSnapshot: () => snap, subscribe: () => () => {}, refresh: vi.fn() },
    ctx: { backend: { invoke }, nav: { openSurface: vi.fn() }, fail: vi.fn() },
    openConversation: vi.fn(),
    openAgentSession: vi.fn(),
    openAgentBrief: vi.fn(),
  } as unknown as NexusUi;
  const view = render(<Library ui={ui} snap={snap} />);
  return { driver, invoke, ui, view, setConfig: (c: RoleAgentConfigReadResult) => (current = c) };
}

describe("Agent skills and tools library", () => {
  it("reads the library from agent_config_library and applies a skill warning's action", async () => {
    const withWarning: RoleAgentConfigReadResult = {
      ...config(["impeccable"], "allow"),
      effective: {
        ...config(["impeccable"], "allow").effective,
        skillWarnings: [
          {
            skill: "impeccable",
            server: "chrome-devtools",
            kind: "custom_mcp",
            reason: "not_enabled",
            action: { scope: "agent:a_designer", field: "mcpServers", target: "chrome-devtools", value: { enabled: true } },
          },
        ],
      },
    };
    const readAgentConfigLibrary = vi.fn(async () => ({
      harness: "claude",
      skills: [
        { name: "impeccable", description: "Design", source: "plugin" as const, locked: false, allowedTools: [], requiredMcpServers: ["chrome-devtools"] },
        { name: "team-notes", description: "Notes", source: "scope" as const, locked: false, allowedTools: [], requiredMcpServers: [] },
      ],
      hubProviders: [
        { id: "nexus-bus", label: "Nexus Bus", connected: true, locked: true, tools: [{ name: "post", description: "Post to a thread" }] },
      ],
      customMcpServers: [
        { name: "chrome-devtools", type: "stdio" as const, summary: "npx chrome-devtools-mcp", definedInScopes: ["defaults"], locked: false },
      ],
    }));
    const { driver } = setup(withWarning, { readAgentConfigLibrary });
    const warning = await screen.findByTestId("nexus-skill-warning-impeccable-chrome-devtools");
    expect(readAgentConfigLibrary).toHaveBeenCalledWith({ harness: "claude", cwd: "~/.nexus/agents/a_designer/sessions/s_designer", agentId: "a_designer" });
    expect(driver.listSkills).not.toHaveBeenCalled();
    expect(within(screen.getByTestId("nexus-skill-team-notes")).getByText("Config")).toBeTruthy();
    expect(within(screen.getByTestId("nexus-mcp-chrome-devtools")).getByText(/^npx chrome-devtools-mcp/)).toBeTruthy();
    fireEvent.click(within(screen.getByTestId("nexus-mcp-nexus-bus")).getByRole("button", { name: "Tools of nexus-bus" }));
    expect(within(screen.getByTestId("nexus-mcp-nexus-bus")).getByText("post").closest("[title]")?.getAttribute("title")).toBe(
      "Post to a thread · Allowed",
    );
    fireEvent.click(within(warning).getByRole("button", { name: "Turn on" }));
    await waitFor(() =>
      expect(driver.setAgentConfigScope).toHaveBeenCalledWith({ scope: "agent:a_designer", mcpServers: { "chrome-devtools": { enabled: true } } }),
    );
  });

  it("lists the library with switches, keeps nexus-bus locked, writes skills/custom MCP to agent scope and Hub grants to live Hub", async () => {
    const { driver, invoke, setConfig } = setup(config([], "allow"), {}, snapshot, async (verb: string) => {
      if (verb === "mcp_grants_effective") {
        return {
          revision: 5,
          agentId: "a_designer",
          agentName: "designer",
          origin: "local",
          defaultPolicy: "allow_local",
          overrides: [
            {
              agentId: "a_designer",
              agentName: "designer",
              target: "playwright/browser_click",
              effect: "deny",
              updatedAt: 1797600000,
              updatedBy: "operator:Lens",
            },
          ],
          providers: [
            {
              providerId: "playwright",
              displayName: "playwright",
              online: true,
              allowed: true,
              effect: "allow",
              reason: "Allowed",
              matchedTarget: null,
              isOverride: false,
              globalEnabled: true,
              blockedBy: null,
              canGrantForAgent: true,
              tools: [
                {
                  toolId: "browser_click",
                  wireName: "playwright__browser_click",
                  allowed: false,
                  effect: "deny",
                  reason: "Explicit deny override",
                  matchedTarget: "playwright/browser_click",
                  isOverride: true,
                  globalEnabled: true,
                  blockedBy: null,
                  canGrantForAgent: true,
                },
              ],
            },
          ],
        };
      }
      if (verb === "agent_tool_requirements") {
        return {
          agentId: "a_designer",
          requirements: [
            {
              target: "playwright",
              providerId: "playwright",
              sources: [{ kind: "role", id: "pm", label: "PM" }],
            },
          ],
        };
      }
      if (verb === "mcp_grants_grant") {
        return { revision: 6, changed: true, entry: { agentId: "a_designer", target: "playwright/browser_click", effect: "allow", updatedAt: 1, updatedBy: "operator" } };
      }
      return { providerAvailable: true, accounts: [] };
    });

    const bus = await screen.findByTestId("nexus-skill-nexus-bus");
    expect((within(bus).getByRole("switch") as HTMLButtonElement).disabled).toBe(true);
    expect(within(screen.getByTestId("nexus-mcp-nexus-bus")).getByRole("switch").getAttribute("aria-checked")).toBe("true");
    const crit = screen.getByTestId("nexus-skill-crit");
    expect(within(crit).getByText("Yours")).toBeTruthy();
    setConfig(config(["crit"], "allow"));
    fireEvent.click(within(crit).getByRole("switch", { name: "Grant crit" }));
    await waitFor(() =>
      expect(driver.setAgentConfigScope).toHaveBeenCalledWith({ scope: "agent:a_designer", skills: { crit: { enabled: true } } }),
    );
    expect(await screen.findByText("Changes apply when designer next starts.")).toBeTruthy();
    await waitFor(() =>
      expect(within(screen.getByTestId("nexus-skill-crit")).getByRole("switch").getAttribute("aria-checked")).toBe("true"),
    );
    // Hub provider reads live Hub state, surfaces read-only role requirement, and toggles tool via live Hub (never agentConfig).
    const pw = screen.getByTestId("nexus-mcp-playwright");
    await waitFor(() => expect(within(pw).getByText(/0 of 1 tools/)).toBeTruthy());
    expect(within(pw).getByText(/Required by role: PM/)).toBeTruthy();
    fireEvent.click(within(pw).getByRole("button", { name: "Tools of playwright" }));
    fireEvent.click(within(pw).getByRole("button", { name: /browser_click/ }));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("mcp_grants_grant", {
        expectedGatewayUrl: GW,
        agent: "a_designer",
        target: "playwright/browser_click",
        expectedRevision: 5,
      }),
    );
    // Agent-local server switches the whole server via agentConfig.
    const px = screen.getByTestId("nexus-mcp-pixellab");
    fireEvent.click(within(px).getByRole("switch", { name: "Grant pixellab" }));
    await waitFor(() =>
      expect(driver.setAgentConfigScope).toHaveBeenCalledWith({ scope: "agent:a_designer", mcpServers: { pixellab: { enabled: true } } }),
    );
    // Zero hubGrants writes ever hit agent_config_set_scope.
    for (const [call] of (driver.setAgentConfigScope as ReturnType<typeof vi.fn>).mock.calls) {
      expect(call.hubGrants).toBeUndefined();
    }
  });

  it("lists a custom server's probed tools read-only, since only Hub servers enforce per-tool grants", async () => {
    const granted: RoleAgentConfigReadResult = {
      ...config([], null),
      effective: {
        ...config([], null).effective,
        provenance: {
          ...config([], null).effective.provenance,
          mcpServers: { pixellab: { source: "agent:a_designer", enabled: true, overridden: false } },
        },
      },
    } as RoleAgentConfigReadResult;
    const readAgentConfigLibrary = vi.fn(async () => ({
      harness: "claude",
      skills: [],
      hubProviders: [],
      customMcpServers: [
        {
          name: "pixellab",
          type: "http" as const,
          summary: "https://pixellab.example/mcp",
          definedInScopes: ["agent:a_designer"],
          locked: false,
          tools: [{ name: "create_character", description: "Make a character" }, { name: "create_map" }],
        },
        { name: "chrome-devtools", type: "stdio" as const, summary: "npx chrome-devtools-mcp", definedInScopes: ["defaults"], locked: false, tools: [] },
      ],
    }));
    setup(granted, { readAgentConfigLibrary });
    const row = await screen.findByTestId("nexus-mcp-pixellab");
    const open = within(row).getByRole("button", { name: "Tools of pixellab" });
    expect(open.textContent).toMatch(/^2 tools/);
    fireEvent.click(open);
    // Tools are listed, but with no per-tool switches: the server toggle is the only control.
    expect(within(row).getByText("create_character")).toBeTruthy();
    expect(within(row).getByText("create_map")).toBeTruthy();
    expect(within(row).queryByRole("button", { name: "create_map" })).toBeNull();
    // Empty tools keep the summary subtitle and no disclosure.
    const empty = screen.getByTestId("nexus-mcp-chrome-devtools");
    expect(within(empty).getByText(/^npx chrome-devtools-mcp/)).toBeTruthy();
    expect(within(empty).queryByRole("button", { name: "Tools of chrome-devtools" })).toBeNull();
  });

  it("lists five rows per library until Show all, and a skill warning filters to its skill", async () => {
    const names = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot"];
    const withWarning: RoleAgentConfigReadResult = {
      ...config(["foxtrot"], null),
      effective: {
        ...config(["foxtrot"], null).effective,
        skillWarnings: [{ skill: "foxtrot", server: "github", kind: "unknown", reason: "not_configured", action: null }],
      },
    };
    const readAgentConfigLibrary = vi.fn(async () => ({
      harness: "claude",
      skills: names.map((name) => ({
        name,
        description: "",
        source: "user" as const,
        locked: false,
        allowedTools: [],
        requiredMcpServers: name === "foxtrot" ? ["github"] : [],
      })),
      hubProviders: [],
      customMcpServers: [],
    }));
    setup(withWarning, { readAgentConfigLibrary });
    const list = await screen.findByTestId("nexus-profile-skills-list");
    // nexus-bus plus the six skills: seven, five shown.
    expect(within(list).getAllByRole("switch")).toHaveLength(5);
    fireEvent.click(within(list).getByRole("button", { name: /Show all 7/ }));
    expect(within(list).getAllByRole("switch")).toHaveLength(7);
    fireEvent.click(within(list).getByRole("button", { name: /Show fewer/ }));
    expect(within(list).getAllByRole("switch")).toHaveLength(5);
    fireEvent.click(screen.getByRole("button", { name: /foxtrot needs github/ }));
    expect((screen.getByLabelText("Filter") as HTMLInputElement).value).toBe("foxtrot");
    expect(within(list).getAllByRole("switch")).toHaveLength(1);
    expect(screen.getByTestId("nexus-skill-warning-foxtrot-github").textContent).toContain("Needs github, not set up");
  });

  it("resets explicit Hub server and tool overrides via live mcp_grants_reset, locks globally disabled servers, and refreshes on mcp_hub.changed", async () => {
    let globalEnabled = true;
    const { driver, invoke, ui } = setup(config([], "allow"), {}, snapshot, async (verb: string) => {
      if (verb === "mcp_grants_effective") {
        return {
          revision: globalEnabled ? 3 : 4,
          agentId: "a_designer",
          agentName: "designer",
          origin: "local",
          defaultPolicy: "allow_local",
          overrides: [
            {
              agentId: "a_designer",
              agentName: "designer",
              target: "playwright",
              effect: "allow",
              updatedAt: 1797600000,
              updatedBy: "operator:Lens",
            },
            {
              agentId: "a_designer",
              agentName: "designer",
              target: "playwright/browser_click",
              effect: "deny",
              updatedAt: 1797600000,
              updatedBy: "operator:Lens",
            },
          ],
          providers: [
            {
              providerId: "playwright",
              displayName: "Playwright",
              online: true,
              allowed: globalEnabled,
              effect: globalEnabled ? "allow" : "deny",
              reason: globalEnabled ? "Explicit allow override" : "Disabled globally",
              matchedTarget: "playwright",
              isOverride: true,
              globalEnabled,
              blockedBy: globalEnabled ? null : "global_provider",
              canGrantForAgent: globalEnabled,
              tools: [
                {
                  toolId: "browser_click",
                  wireName: "playwright__browser_click",
                  allowed: false,
                  effect: "deny",
                  reason: globalEnabled ? "Explicit deny override" : "Disabled globally",
                  matchedTarget: "playwright/browser_click",
                  isOverride: true,
                  globalEnabled,
                  blockedBy: globalEnabled ? null : "global_provider",
                  canGrantForAgent: globalEnabled,
                },
              ],
            },
          ],
        };
      }
      if (verb === "mcp_grants_reset") {
        return { revision: 4, agentId: "a_designer", removedCount: 1 };
      }
      if (verb === "agent_tool_requirements") {
        return { agentId: "a_designer", requirements: [] };
      }
      return { providerAvailable: true, accounts: [] };
    });

    const pw = await screen.findByTestId("nexus-mcp-playwright");

    // Reset explicit server override via live Hub (never agentConfig).
    fireEvent.click(await within(pw).findByRole("button", { name: "Reset playwright to default" }));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("mcp_grants_reset", {
        expectedGatewayUrl: GW,
        agent: "a_designer",
        target: "playwright",
        expectedRevision: 3,
      }),
    );
    expect(driver.setAgentConfigScope).not.toHaveBeenCalled();

    // Expand tools and reset explicit tool override(s) via live Hub.
    fireEvent.click(within(pw).getByRole("button", { name: "Tools of playwright" }));
    fireEvent.click(within(pw).getByRole("button", { name: "Reset tool overrides for playwright" }));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("mcp_grants_reset", {
        expectedGatewayUrl: GW,
        agent: "a_designer",
        target: "playwright/browser_click",
        expectedRevision: 3,
      }),
    );

    // Inline live "Can designer call an MCP tool?" check from Nexus mcp_grants_effective
    const check = await screen.findByTestId("nexus-profile-mcp-check");
    fireEvent.change(within(check).getByLabelText("MCP tool to check"), {
      target: { value: "browser_click" },
    });
    expect(within(check).getByTestId("nexus-profile-mcp-verdict").textContent).toContain(
      "No — designer cannot call playwright/browser_click",
    );

    // Push mcp_hub.changed disabling playwright globally -> toggle locks live with zero polling.
    globalEnabled = false;
    notifyMcpHubChanged({ scope: "global", revision: 4, op: "grants.set_global" });
    await waitFor(() =>
      expect((within(pw).getByRole("switch") as HTMLButtonElement).disabled).toBe(true),
    );
    expect(pw.textContent).toContain("Disabled globally in MCP Hub");

    // Clicking "By tool" opens the dedicated McpAccessView on the By tool tab
    fireEvent.click(within(check).getByRole("button", { name: "By tool" }));
    expect(ui.ctx.nav.openSurface).toHaveBeenCalledWith(
      "nexus",
      { view: "mcp-access", agentId: "a_designer", tab: "by-tool", gatewayUrl: GW },
      { title: "Nexus" },
    );
  });
});
