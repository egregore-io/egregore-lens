// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerRoleAgentDriver, type RoleAgentConfigReadResult, type RoleAgentDriver } from "@/stores/roles";
import type { NexusSnapshot } from "../store";
import type { NexusUi } from "../runtime";
import { AgentProfile } from "./AgentProfile";
import { NexusDirectory } from "./NexusDirectory";
import { notifyMcpHubChanged } from "../mcpGrantsApi";

const GW = "http://127.0.0.1:4197";
let unregister: (() => void) | null = null;
afterEach(() => {
  cleanup();
  unregister?.();
  unregister = null;
});

const member = {
  agentId: "a_tri",
  name: "coordinator",
  sessionId: "s_tri",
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
      agentId: "a_tri",
      runtimeId: "s_tri",
      active: true,
      presence: "online",
      harness: "claude",
      cwd: "~/.nexus/agents/a_tri/sessions/s_tri",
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
      "agent:a_tri": {
        hubGrants: { playwright: "allow", "playwright/browser_click": "deny" },
        mcpServers: { pixellab: { spec: { type: "http", url: "https://pixellab.example/mcp" } } },
      },
    },
    effective: {
      harness: "claude",
      cascade: ["defaults", "agent:a_tri"],
      launchConfig: null,
      provenance: {
        skills: Object.fromEntries(
          skillsOn.map((n) => [n, { source: "agent:a_tri", enabled: true, overridden: false }]),
        ),
        hubGrants: {
          ...(playwright ? { playwright: { source: "agent:a_tri", effect: playwright, overridden: false } } : {}),
          "playwright/browser_click": { source: "agent:a_tri", effect: "deny", overridden: false },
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
                { id: "acc_w", harness: "claude", label: "Work account · Max", status: "active", attachedIdentities: [{ agentId: "a_tri" }] },
                { id: "acc_p", harness: "claude", label: "Personal account · Pro", status: "active", attachedIdentities: [] },
                { id: "acc_c", harness: "codex", label: "Codex work", status: "active", attachedIdentities: [] },
              ],
            }
          : { agentId: "a_tri", byHarness: {}, version: 2 }),
  );
  const ui = {
    store: { getSnapshot: () => snap, subscribe: () => () => {}, refresh: vi.fn() },
    ctx: { backend: { invoke }, nav: { openSurface: vi.fn() }, fail: vi.fn() },
    openConversation: vi.fn(),
    openAgentSession: vi.fn(),
    openAgentBrief: vi.fn(),
  } as unknown as NexusUi;
  const view = render(<AgentProfile ui={ui} snapshot={snap} member={member as never} />);
  return { driver, invoke, ui, view, setConfig: (c: RoleAgentConfigReadResult) => (current = c) };
}

describe("Agent profile v7", () => {
  it("switches the one account for this harness with replace", async () => {
    const { invoke } = setup(config([], null));
    const select = (await screen.findByRole("combobox", { name: "Switch account" })) as HTMLSelectElement;
    // The core native chevron, not a plugin copy.
    expect(select.getAttribute("data-chevron")).toBe("native");
    expect([...select.options].map((o) => o.textContent)).toEqual([
      "Work account · Max · Current",
      "Personal account · Pro",
      "Add account…",
    ]);
    fireEvent.change(select, { target: { value: "acc_p" } });
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("identity_attach_account", { agentId: "a_tri", accountId: "acc_p", replace: true }),
    );
    expect(await screen.findByTestId("nexus-profile-next-boot")).toBeTruthy();
  });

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
            action: { scope: "agent:a_tri", field: "mcpServers", target: "chrome-devtools", value: { enabled: true } },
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
    fireEvent.click(screen.getByRole("button", { name: /Skills and tools/ }));
    const warning = await screen.findByTestId("nexus-skill-warning-impeccable-chrome-devtools");
    expect(readAgentConfigLibrary).toHaveBeenCalledWith({ harness: "claude", cwd: "~/.nexus/agents/a_tri/sessions/s_tri", agentId: "a_tri" });
    expect(driver.listSkills).not.toHaveBeenCalled();
    expect(within(screen.getByTestId("nexus-skill-team-notes")).getByText("Config")).toBeTruthy();
    expect(within(screen.getByTestId("nexus-mcp-chrome-devtools")).getByText(/^npx chrome-devtools-mcp/)).toBeTruthy();
    fireEvent.click(within(screen.getByTestId("nexus-mcp-nexus-bus")).getByRole("button", { name: "Tools of nexus-bus" }));
    expect(within(screen.getByTestId("nexus-mcp-nexus-bus")).getByText("post").closest("[title]")?.getAttribute("title")).toBe(
      "Post to a thread · Allowed",
    );
    fireEvent.click(within(warning).getByRole("button", { name: "Turn on" }));
    await waitFor(() =>
      expect(driver.setAgentConfigScope).toHaveBeenCalledWith({ scope: "agent:a_tri", mcpServers: { "chrome-devtools": { enabled: true } } }),
    );
  });

  it("lists the library with switches, keeps nexus-bus locked, writes skills/custom MCP to agent scope and Hub grants to live Hub", async () => {
    const { driver, invoke, setConfig } = setup(config([], "allow"), {}, snapshot, async (verb: string) => {
      if (verb === "mcp_grants_effective") {
        return {
          revision: 5,
          agentId: "a_tri",
          agentName: "coordinator",
          origin: "local",
          defaultPolicy: "allow_local",
          overrides: [
            {
              agentId: "a_tri",
              agentName: "coordinator",
              target: "playwright/browser_click",
              effect: "deny",
              updatedAt: 1797600000,
              updatedBy: "operator:Lens:principal",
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
          agentId: "a_tri",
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
        return { revision: 6, changed: true, entry: { agentId: "a_tri", target: "playwright/browser_click", effect: "allow", updatedAt: 1, updatedBy: "principal" } };
      }
      return { providerAvailable: true, accounts: [] };
    });

    fireEvent.click(screen.getByRole("button", { name: /Skills and tools/ }));
    const bus = await screen.findByTestId("nexus-skill-nexus-bus");
    expect((within(bus).getByRole("switch") as HTMLButtonElement).disabled).toBe(true);
    expect(within(screen.getByTestId("nexus-mcp-nexus-bus")).getByRole("switch").getAttribute("aria-checked")).toBe("true");
    const crit = screen.getByTestId("nexus-skill-crit");
    expect(within(crit).getByText("Yours")).toBeTruthy();
    setConfig(config(["crit"], "allow"));
    fireEvent.click(within(crit).getByRole("switch", { name: "Grant crit" }));
    await waitFor(() =>
      expect(driver.setAgentConfigScope).toHaveBeenCalledWith({ scope: "agent:a_tri", skills: { crit: { enabled: true } } }),
    );
    expect(await screen.findByText("Changes apply when coordinator next starts.")).toBeTruthy();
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
        agent: "a_tri",
        target: "playwright/browser_click",
        expectedRevision: 5,
      }),
    );
    // Agent-local server switches the whole server via agentConfig.
    const px = screen.getByTestId("nexus-mcp-pixellab");
    fireEvent.click(within(px).getByRole("switch", { name: "Grant pixellab" }));
    await waitFor(() =>
      expect(driver.setAgentConfigScope).toHaveBeenCalledWith({ scope: "agent:a_tri", mcpServers: { pixellab: { enabled: true } } }),
    );
    // Zero hubGrants writes ever hit agent_config_set_scope.
    for (const [call] of (driver.setAgentConfigScope as ReturnType<typeof vi.fn>).mock.calls) {
      expect(call.hubGrants).toBeUndefined();
    }
  });

  it("shows the access summary read-only, with what is unreported as not available yet", async () => {
    const readAgentAccessSummary = vi.fn(async () => ({
      agentId: "a_tri",
      harness: "claude",
      readOnly: true,
      enforcedNotice: "Set by the harness at launch.",
      folders: [
        { path: "~/w", label: "Session folder", mode: "rw" as const, kind: "session_workdir" as const, source: "nexus" as const, locked: true },
        { path: "~/docs", label: "Extra folder", mode: "r" as const, kind: "additional_dir" as const, source: "agent_config" as const, locked: false },
      ],
      permissions: {
        mode: "bypassPermissions",
        modeLabel: "Bypass permissions",
        network: "unreported" as const,
        autoApprove: true,
        source: "nexus_harness" as const,
      },
      bridgeHooks: [{ name: "Stop", source: "nexus" as const, locked: true }],
      capabilities: { readOnlyFolders: true, customFolders: false, networkRules: false, permissionModeEdit: false, autoApproveToggle: false },
    }));
    setup(config([], null), { readAgentAccessSummary });
    fireEvent.click(screen.getByRole("button", { name: /Access/ }));
    const access = await screen.findByTestId("nexus-profile-access");
    expect(await within(access).findByText("Set by the harness at launch.")).toBeTruthy();
    expect(readAgentAccessSummary).toHaveBeenCalledWith({ agentId: "a_tri", harness: "claude", cwd: "~/.nexus/agents/a_tri/sessions/s_tri" });
    expect(within(access).getByText("~/docs")).toBeTruthy();
    expect(within(access).getByText("Extra folder")).toBeTruthy();
    expect(within(access).getByText("Bypass permissions").getAttribute("title")).toBe("bypassPermissions");
    expect(within(access).getByText("Nexus · 1")).toBeTruthy();
    expect(within(access).queryByRole("combobox")).toBeNull();
    // Network, plugins and rules are unreported.
    expect(within(access).getAllByText("Not available yet")).toHaveLength(3);
    expect(within(access).queryByRole("button", { name: /Add folder|Remove/ })).toBeNull();
    within(access).queryAllByRole("button").forEach((b) => expect((b as HTMLButtonElement).disabled).toBe(true));
  });

  it("shows only the real working folder on Access on an older backend and marks the rest not available yet", async () => {
    setup(config([], null));
    fireEvent.click(screen.getByRole("button", { name: /Access/ }));
    const access = await screen.findByTestId("nexus-profile-access");
    expect(await within(access).findByText("~/.nexus/agents/a_tri/sessions/s_tri")).toBeTruthy();
    expect(within(access).getAllByText("Not available yet")).toHaveLength(5);
    expect(within(access).queryByText(/bypassPermissions|Nexus · /)).toBeNull();
    expect(within(access).queryByRole("combobox")).toBeNull();
    expect(within(access).queryByRole("button", { name: /Add folder|Remove/ })).toBeNull();
  });

  it("does not leak one agent's notice, grants, tab or filter into the next, even with a late read", async () => {
    const nextMember = { ...member, agentId: "a_implementer", name: "implementer", sessionId: "s_implementer" };
    const twoSnapshot = {
      ...snapshot,
      members: [member, nextMember],
      runtimes: [...(snapshot.runtimes ?? []), { agentId: "a_implementer", runtimeId: "s_implementer", active: true, presence: "online", harness: "claude" }],
    } as unknown as NexusSnapshot;
    const lateA: { release: (() => void) | null } = { release: null };
    let aReads = 0;
    const driver = {
      setJobRole: vi.fn(),
      sendNote: vi.fn(),
      listSkills: vi.fn(async () => [{ name: "crit", description: "", source: "user" }, { name: "speak", description: "", source: "user" }]),
      readAgentConfig: vi.fn(async ({ agentId }: { agentId?: string | null }) => {
        if (agentId === "a_implementer") return config(["speak"], null);
        aReads += 1;
        if (aReads === 1) return config([], null);
        // A's re-read after its write: held until B has loaded.
        await new Promise<void>((resolve) => (lateA.release = resolve));
        return config(["crit"], null);
      }),
      setAgentConfigScope: vi.fn(async () => ({})),
    } satisfies RoleAgentDriver;
    unregister = registerRoleAgentDriver(driver);
    const ui = {
      store: { getSnapshot: () => twoSnapshot, subscribe: () => () => {}, refresh: vi.fn() },
      ctx: { backend: { invoke: vi.fn(async () => ({ providerAvailable: true, accounts: [] })) }, nav: { openSurface: vi.fn() }, fail: vi.fn() },
      archivedThreadNames: () => new Set<string>(),
      openConversation: vi.fn(),
      openAgentSession: vi.fn(),
      openAgentBrief: vi.fn(),
    } as unknown as NexusUi;
    const params = (agentId: string, sessionId: string) => ({ view: "profile", gatewayUrl: GW, agentId, sessionId });
    const view = render(<NexusDirectory ui={ui} snapshot={twoSnapshot} params={params("a_tri", "s_tri")} />);
    fireEvent.click(screen.getByRole("button", { name: /Skills and tools/ }));
    fireEvent.change(await screen.findByLabelText("Filter"), { target: { value: "cr" } });
    fireEvent.click(await screen.findByRole("switch", { name: "Grant crit" }));
    expect(await screen.findByTestId("nexus-profile-next-boot")).toBeTruthy();
    await waitFor(() => expect(lateA.release).not.toBeNull());

    view.rerender(<NexusDirectory ui={ui} snapshot={twoSnapshot} params={params("a_implementer", "s_implementer")} />);
    expect(screen.getByRole("heading", { name: "implementer" })).toBeTruthy();
    expect(screen.queryByTestId("nexus-profile-next-boot")).toBeNull();
    expect(screen.getByRole("button", { name: /Overview/ }).getAttribute("aria-current")).toBe("page");
    fireEvent.click(screen.getByRole("button", { name: /Skills and tools/ }));
    expect(((await screen.findByLabelText("Filter")) as HTMLInputElement).value).toBe("");
    await waitFor(() =>
      expect(within(screen.getByTestId("nexus-skill-speak")).getByRole("switch").getAttribute("aria-checked")).toBe("true"),
    );
    lateA.release!();
    await new Promise((r) => setTimeout(r, 0));
    expect(within(screen.getByTestId("nexus-skill-speak")).getByRole("switch").getAttribute("aria-checked")).toBe("true");
    expect(within(screen.getByTestId("nexus-skill-crit")).getByRole("switch").getAttribute("aria-checked")).toBe("false");
    expect(screen.queryByTestId("nexus-profile-next-boot")).toBeNull();
  });

  it("sets an avatar variant through set_agent_avatar on this agent's Gateway", async () => {
    const setAgentAvatar = vi.fn(async () => ({}));
    const { ui } = setup(config([], null), { setAgentAvatar });
    fireEvent.click(screen.getByRole("button", { name: "Change avatar" }));
    const dialog = screen.getByRole("dialog", { name: "Avatar for coordinator" });
    expect(within(dialog).getAllByRole("button", { name: /^Avatar \d$/ })).toHaveLength(8);
    expect(within(dialog).getByRole("button", { name: "Avatar 1" }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(within(dialog).getByRole("button", { name: "Avatar 3" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Use avatar" }));
    await waitFor(() =>
      expect(setAgentAvatar).toHaveBeenCalledWith(
        { agentId: "a_tri", name: "coordinator", gatewayUrl: GW },
        { kind: "identicon", seed: "coordinator#2" },
      ),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(ui.ctx.fail).not.toHaveBeenCalled();
  });

  it("resets a custom avatar to the default mark with null", async () => {
    const setAgentAvatar = vi.fn(async () => ({}));
    const custom = {
      ...snapshot,
      avatars: new Map([["coordinator", { kind: "identicon", identity: "coordinator", seed: "coordinator#5" }]]),
    } as unknown as NexusSnapshot;
    setup(config([], null), { setAgentAvatar }, custom);
    fireEvent.click(screen.getByRole("button", { name: "Change avatar" }));
    const dialog = screen.getByRole("dialog", { name: "Avatar for coordinator" });
    expect(within(dialog).getByRole("button", { name: "Avatar 6" }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(within(dialog).getByRole("button", { name: "Avatar 1" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Use avatar" }));
    await waitFor(() =>
      expect(setAgentAvatar).toHaveBeenCalledWith({ agentId: "a_tri", name: "coordinator", gatewayUrl: GW }, null),
    );
  });

  it("shows Needs a newer Nexus, not an error, when the Gateway cannot store avatars", async () => {
    const setAgentAvatar = vi.fn(async () => {
      throw new Error("nexus gateway 404 on /api/v1/agents/a_tri/metadata: Not Found");
    });
    const { ui } = setup(config([], null), { setAgentAvatar });
    fireEvent.click(screen.getByRole("button", { name: "Change avatar" }));
    fireEvent.click(screen.getByRole("button", { name: "Avatar 2" }));
    fireEvent.click(screen.getByRole("button", { name: "Use avatar" }));
    expect(await screen.findByTestId("nexus-avatar-unsupported")).toBeTruthy();
    expect(screen.getByText(/Needs a newer Nexus/)).toBeTruthy();
    expect((screen.getByRole("button", { name: "Use avatar" }) as HTMLButtonElement).disabled).toBe(true);
    expect(ui.ctx.fail).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog")).toBeTruthy();
  });

  it("reports any other avatar failure and keeps the picker open", async () => {
    const setAgentAvatar = vi.fn(async () => {
      throw new Error("avatar.seed must be a non-empty string");
    });
    const { ui } = setup(config([], null), { setAgentAvatar });
    fireEvent.click(screen.getByRole("button", { name: "Change avatar" }));
    fireEvent.click(screen.getByRole("button", { name: "Avatar 4" }));
    fireEvent.click(screen.getByRole("button", { name: "Use avatar" }));
    await waitFor(() => expect(ui.ctx.fail).toHaveBeenCalledWith("nexus.set_agent_avatar", expect.any(Error)));
    expect(screen.queryByTestId("nexus-avatar-unsupported")).toBeNull();
    expect(screen.getByRole("dialog")).toBeTruthy();
  });

  it("shows Needs a newer Nexus up front when the Gateway does not advertise avatars, before any write", () => {
    const setAgentAvatar = vi.fn(async () => ({}));
    const supportsAgentAvatar = vi.fn(() => false);
    setup(config([], null), { setAgentAvatar, supportsAgentAvatar });
    const face = screen.getByRole("button", { name: "Change avatar" }) as HTMLButtonElement;
    expect(supportsAgentAvatar).toHaveBeenCalledWith(GW);
    expect(face.disabled).toBe(true);
    expect(face.title).toBe("Needs a newer Nexus");
    fireEvent.click(face);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(setAgentAvatar).not.toHaveBeenCalled();
  });

  it("enables the avatar when the Gateway advertises avatars", async () => {
    const setAgentAvatar = vi.fn(async () => ({}));
    setup(config([], null), { setAgentAvatar, supportsAgentAvatar: () => true });
    const face = screen.getByRole("button", { name: "Change avatar" }) as HTMLButtonElement;
    expect(face.disabled).toBe(false);
    expect(face.title).toBe("Change avatar");
    fireEvent.click(face);
    fireEvent.click(screen.getByRole("button", { name: "Avatar 2" }));
    fireEvent.click(screen.getByRole("button", { name: "Use avatar" }));
    await waitFor(() => expect(setAgentAvatar).toHaveBeenCalledTimes(1));
  });

  it("lists a custom server's probed tools read-only, since only Hub servers enforce per-tool grants", async () => {
    const granted: RoleAgentConfigReadResult = {
      ...config([], null),
      effective: {
        ...config([], null).effective,
        provenance: {
          ...config([], null).effective.provenance,
          mcpServers: { pixellab: { source: "agent:a_tri", enabled: true, overridden: false } },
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
          definedInScopes: ["agent:a_tri"],
          locked: false,
          tools: [{ name: "create_character", description: "Make a character" }, { name: "create_map" }],
        },
        { name: "chrome-devtools", type: "stdio" as const, summary: "npx chrome-devtools-mcp", definedInScopes: ["defaults"], locked: false, tools: [] },
      ],
    }));
    setup(granted, { readAgentConfigLibrary });
    fireEvent.click(screen.getByRole("button", { name: /Skills and tools/ }));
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

  it("keeps the avatar read-only when the driver has no avatar write", () => {
    setup(config([], null));
    expect((screen.getByRole("button", { name: "Change avatar" }) as HTMLButtonElement).disabled).toBe(true);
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
    fireEvent.click(screen.getByRole("button", { name: /Skills and tools/ }));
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
          agentId: "a_tri",
          agentName: "coordinator",
          origin: "local",
          defaultPolicy: "allow_local",
          overrides: [
            {
              agentId: "a_tri",
              agentName: "coordinator",
              target: "playwright",
              effect: "allow",
              updatedAt: 1797600000,
              updatedBy: "operator:Lens:principal",
            },
            {
              agentId: "a_tri",
              agentName: "coordinator",
              target: "playwright/browser_click",
              effect: "deny",
              updatedAt: 1797600000,
              updatedBy: "operator:Lens:principal",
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
        return { revision: 4, agentId: "a_tri", removedCount: 1 };
      }
      if (verb === "agent_tool_requirements") {
        return { agentId: "a_tri", requirements: [] };
      }
      return { providerAvailable: true, accounts: [] };
    });

    fireEvent.click(screen.getByRole("button", { name: /Skills and tools/ }));
    const pw = await screen.findByTestId("nexus-mcp-playwright");

    // Reset explicit server override via live Hub (never agentConfig).
    fireEvent.click(await within(pw).findByRole("button", { name: "Reset playwright to default" }));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("mcp_grants_reset", {
        expectedGatewayUrl: GW,
        agent: "a_tri",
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
        agent: "a_tri",
        target: "playwright/browser_click",
        expectedRevision: 3,
      }),
    );

    // Inline live "Can manager call an MCP tool?" check from Nexus mcp_grants_effective
    const check = await screen.findByTestId("nexus-profile-mcp-check");
    fireEvent.change(within(check).getByLabelText("MCP tool to check"), {
      target: { value: "browser_click" },
    });
    expect(within(check).getByTestId("nexus-profile-mcp-verdict").textContent).toContain(
      "No — coordinator cannot call playwright/browser_click",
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
      { view: "mcp-access", agentId: "a_tri", tab: "by-tool", gatewayUrl: GW },
      { title: "Nexus" },
    );
  });
});
