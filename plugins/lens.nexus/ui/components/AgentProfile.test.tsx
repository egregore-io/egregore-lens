// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerRoleAgentDriver, type RoleAgentConfigReadResult, type RoleAgentDriver } from "@/stores/roles";
import type { NexusSnapshot } from "../store";
import type { NexusUi } from "../runtime";
import { AgentProfile } from "./AgentProfile";
import { NexusDirectory } from "./NexusDirectory";

const GW = "http://127.0.0.1:4197";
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
  const view = render(<AgentProfile ui={ui} snapshot={snap} member={member as never} />);
  return { driver, invoke, ui, view, setConfig: (c: RoleAgentConfigReadResult) => (current = c) };
}

describe("Agent profile", () => {
  it("offers only this harness's accounts, and attaches the chosen one in place of the current", async () => {
    const { invoke } = setup(config([], null));
    fireEvent.click(await screen.findByRole("button", { name: /^Configured account: Work account · Max/ }));
    const dialog = await screen.findByTestId("nexus-profile-accounts");
    expect(within(dialog).queryByText(/Codex work/)).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: /Personal account · Pro/ }));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("identity_attach_account", { agentId: "a_designer", accountId: "acc_p", replace: true }),
    );
    expect(await screen.findByTestId("nexus-profile-next-boot")).toBeTruthy();
  });

  it("shows the access summary read-only, with what is unreported as not available yet", async () => {
    const readAgentAccessSummary = vi.fn(async () => ({
      agentId: "a_designer",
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
    expect(readAgentAccessSummary).toHaveBeenCalledWith({ agentId: "a_designer", harness: "claude", cwd: "~/.nexus/agents/a_designer/sessions/s_designer" });
    expect(within(access).getByText("~/docs")).toBeTruthy();
    expect(within(access).getByText("Extra folder · read only")).toBeTruthy();
    expect(within(access).getByText("Bypass permissions").getAttribute("title")).toBe("bypassPermissions");
    expect(within(access).getByText("Nexus · 1")).toBeTruthy();
    expect(within(access).queryByRole("combobox")).toBeNull();
    // Network, plugins and rules are unreported.
    expect(within(access).getAllByText("Not available yet")).toHaveLength(3);
    expect(within(access).queryByRole("button", { name: /Add folder|Remove/ })).toBeNull();
  });

  it("shows only the real working folder on Access on an older backend and marks the rest not available yet", async () => {
    setup(config([], null));
    fireEvent.click(screen.getByRole("button", { name: /Access/ }));
    const access = await screen.findByTestId("nexus-profile-access");
    expect(await within(access).findByText("~/.nexus/agents/a_designer/sessions/s_designer")).toBeTruthy();
    expect(within(access).getAllByText("Not available yet")).toHaveLength(5);
    expect(within(access).queryByText(/bypassPermissions|Nexus · /)).toBeNull();
    expect(within(access).queryByRole("combobox")).toBeNull();
    expect(within(access).queryByRole("button", { name: /Add folder|Remove/ })).toBeNull();
  });

  it("does not leak one agent's notice, grants, tab or filter into the next, even with a late read", async () => {
    const tester = { ...member, agentId: "a_tester", name: "tester", sessionId: "s_tester" };
    const twoSnapshot = {
      ...snapshot,
      members: [member, tester],
      runtimes: [...(snapshot.runtimes ?? []), { agentId: "a_tester", runtimeId: "s_tester", active: true, presence: "online", harness: "claude" }],
    } as unknown as NexusSnapshot;
    const lateA: { release: (() => void) | null } = { release: null };
    let aReads = 0;
    const driver = {
      setJobRole: vi.fn(),
      sendNote: vi.fn(),
      listSkills: vi.fn(async () => [{ name: "crit", description: "", source: "user" }, { name: "speak", description: "", source: "user" }]),
      readAgentConfig: vi.fn(async ({ agentId }: { agentId?: string | null }) => {
        if (agentId === "a_tester") return config(["speak"], null);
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
    const view = render(<NexusDirectory ui={ui} snapshot={twoSnapshot} params={params("a_designer", "s_designer")} />);
    fireEvent.click(screen.getByRole("button", { name: "Skills" }));
    fireEvent.change(await screen.findByLabelText("Search skills"), { target: { value: "cr" } });
    fireEvent.click(await screen.findByRole("button", { name: /^Crit/ }));
    fireEvent.click(await screen.findByRole("switch", { name: "Assign to Agent-wide" }));
    expect(await screen.findByTestId("nexus-profile-next-boot")).toBeTruthy();
    await waitFor(() => expect(lateA.release).not.toBeNull());

    view.rerender(<NexusDirectory ui={ui} snapshot={twoSnapshot} params={params("a_tester", "s_tester")} />);
    expect(screen.getByRole("heading", { name: "tester" })).toBeTruthy();
    expect(screen.queryByTestId("nexus-profile-next-boot")).toBeNull();
    expect(screen.getByRole("button", { name: /Overview/ }).getAttribute("aria-current")).toBe("page");
    fireEvent.click(screen.getByRole("button", { name: "Skills" }));
    expect(((await screen.findByLabelText("Search skills")) as HTMLInputElement).value).toBe("");
    await waitFor(() => expect(screen.getByRole("button", { name: /^Speak/ }).textContent).toContain("Assigned"));
    lateA.release!();
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.getByRole("button", { name: /^Speak/ }).textContent).toContain("Assigned");
    expect(screen.getByRole("button", { name: /^Crit/ }).textContent).toContain("Unassigned");
    expect(screen.queryByTestId("nexus-profile-next-boot")).toBeNull();
  });

  it("sets an avatar variant through set_agent_avatar on this agent's Gateway", async () => {
    const setAgentAvatar = vi.fn(async () => ({}));
    const { ui } = setup(config([], null), { setAgentAvatar });
    fireEvent.click(screen.getByRole("button", { name: "Change avatar" }));
    const dialog = screen.getByRole("dialog", { name: "Avatar for designer" });
    expect(within(dialog).getAllByRole("button", { name: /^Avatar \d$/ })).toHaveLength(8);
    expect(within(dialog).getByRole("button", { name: "Avatar 1" }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(within(dialog).getByRole("button", { name: "Avatar 3" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Use avatar" }));
    await waitFor(() =>
      expect(setAgentAvatar).toHaveBeenCalledWith(
        { agentId: "a_designer", name: "designer", gatewayUrl: GW },
        { kind: "identicon", seed: "designer#2" },
      ),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(ui.ctx.fail).not.toHaveBeenCalled();
  });

  it("resets a custom avatar to the default mark with null", async () => {
    const setAgentAvatar = vi.fn(async () => ({}));
    const custom = {
      ...snapshot,
      avatars: new Map([["designer", { kind: "identicon", identity: "designer", seed: "designer#5" }]]),
    } as unknown as NexusSnapshot;
    setup(config([], null), { setAgentAvatar }, custom);
    fireEvent.click(screen.getByRole("button", { name: "Change avatar" }));
    const dialog = screen.getByRole("dialog", { name: "Avatar for designer" });
    expect(within(dialog).getByRole("button", { name: "Avatar 6" }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(within(dialog).getByRole("button", { name: "Avatar 1" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Use avatar" }));
    await waitFor(() =>
      expect(setAgentAvatar).toHaveBeenCalledWith({ agentId: "a_designer", name: "designer", gatewayUrl: GW }, null),
    );
  });

  it("shows Needs a newer Nexus, not an error, when the Gateway cannot store avatars", async () => {
    const setAgentAvatar = vi.fn(async () => {
      throw new Error("nexus gateway 404 on /api/v1/agents/a_designer/metadata: Not Found");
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

  it("keeps the avatar read-only when the driver has no avatar write", () => {
    setup(config([], null));
    expect((screen.getByRole("button", { name: "Change avatar" }) as HTMLButtonElement).disabled).toBe(true);
  });

});
