// @vitest-environment jsdom
// The profile's tabs against a small stateful backend: project roles, skill
// assignments, Hub grants, limits, approvals and questions on one exact agent.
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerRoleAgentDriver, resetProjectRolesStoreForTest } from "@/stores/roles";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import type { NexusUi } from "../../runtime";
import type { NexusSnapshot } from "../../store";
import { notifyMcpHubChanged } from "../../mcpGrantsApi";
import { createNexusRoleDriver } from "../../roleDriver";
import { AgentMemoryView } from "../AgentMemoryPage";
import { AgentProfile } from "../AgentProfile";

const GW = "http://127.0.0.1:4197";
const AGENT = "a_designer";
const member = { agentId: AGENT, name: "designer", sessionId: "s_designer", agent: "codex", kind: "agent", presence: "online", project: null };

function world() {
  const calls: [string, Record<string, unknown>][] = [];
  const of = (verb: string) => calls.filter(([v]) => v === verb).map(([, args]) => args);
  const members: Record<string, Record<string, { roleId: string | null }>> = {
    p1: { [AGENT]: { roleId: "designer" } },
    p2: { [AGENT]: { roleId: "reviewer" } },
  };
  const agentSkills: Record<string, boolean> = {};
  const projectSkills: Record<string, Record<string, boolean>> = { p1: {}, p2: { review: true } };
  const hub = { revision: 5, override: null as "allow" | "deny" | null, refuse: null as string | null };
  let memory = { global: { memoryHigh: "6G", memoryMax: "8G" }, defaults: { memoryHigh: "2G", memoryMax: "3G", harnesses: {} }, harnesses: {}, agents: {}, applyPolicy: "next_restart" };
  let auto = { enabled: false, revision: 1 };
  const skillScope = (skills: Record<string, boolean>, source: string, sourceKind: string) =>
    Object.fromEntries(Object.entries(skills).map(([k, enabled]) => [k, {
      source, sourceKind, enabled, overridden: false, ...(sourceKind === "project_agent" ? { state: enabled ? "added_here" : "removed_here" } : {}),
    }]));
  const stored = (skills: Record<string, boolean>) => Object.fromEntries(Object.entries(skills).map(([k, enabled]) => [k, { enabled }]));
  const tool = (toolId: string, over: object = {}) => ({
    toolId, wireName: toolId, effect: "allow", reason: "", isOverride: false, allowed: true, globalEnabled: true, blockedBy: null, canGrantForAgent: true, ...over,
  });
  const change = (effect: "allow" | "deny" | null, args: Record<string, unknown>) => {
    if (hub.refuse) throw new Error(hub.refuse);
    if (args.expectedRevision !== hub.revision) throw new Error("409 revision conflict");
    hub.revision += 1;
    hub.override = effect;
    return { revision: hub.revision };
  };
  const invoke = vi.fn(async (verb: string, args: Record<string, unknown> = {}): Promise<unknown> => {
    calls.push([verb, args]);
    if (verb === "agent_config_read") {
      // The backend's own rule: no project named means the agent's default project.
      const project = (args.project as string | undefined) ?? "p1";
      return {
        version: 2, multiGroupMode: false, groups: {}, agentGroups: {},
        scopes: {
          [`agent:${AGENT}`]: { skills: stored(agentSkills) },
          ...Object.fromEntries(Object.entries(projectSkills).map(([id, skills]) => [`project:${id}/agent:${AGENT}`, { skills: stored(skills) }])),
        },
        projectMembers: structuredClone(members), agentDefaultProject: { [AGENT]: "p1" },
        effective: { harness: "codex", projectId: project, cascade: [], launchConfig: null, provenance: { mcpServers: {}, skills: {
          ...skillScope(agentSkills, `agent:${AGENT}`, "agent"),
          ...skillScope(projectSkills[project], `project:${project}/agent:${AGENT}`, "project_agent"),
        } } },
      };
    }
    if (verb === "agent_config_library")
      return {
        harness: "codex",
        skills: [["review", ["graph"], []], ["notes", [], []], ["cleanup", [], ["mcp__files__delete_file"]]].map(([name, requiredMcpServers, allowedTools]) => ({
          name, description: "", source: "user", locked: false, allowedTools, requiredMcpServers,
        })),
        hubProviders: [], customMcpServers: [],
      };
    if (verb === "agent_config_set_scope") {
      const project = /^project:([^/]+)\//.exec(String(args.scope))?.[1];
      const target = project ? projectSkills[project] : agentSkills;
      for (const [name, entry] of Object.entries(args.skills as Record<string, { enabled: boolean } | null>))
        if (entry) target[name] = entry.enabled;
        else delete target[name];
      return {};
    }
    if (verb === "agent_config_set_project_member") {
      members[String(args.projectId)] = { ...members[String(args.projectId)], [AGENT]: { roleId: (args.roleId as string | null) ?? null } };
      return {};
    }
    if (verb === "mcp_grants_effective") {
      const allowed = hub.override === "allow";
      return {
        revision: hub.revision, agentId: AGENT, origin: "local", defaultPolicy: "deny_all",
        overrides: hub.override ? [{ agentId: AGENT, target: "graph/query", effect: hub.override, updatedAt: 1, updatedBy: "operator" }] : [],
        providers: [
          { providerId: "graph", displayName: "Graph queries", online: true, ...tool("graph", { allowed: false }), tools: [
            tool("query", { allowed, isOverride: hub.override !== null }),
            tool("drop", { allowed: false, globalEnabled: false, blockedBy: "global_tool", canGrantForAgent: false }),
            tool("merge", { allowed: false, blockedBy: "agent_provider", canGrantForAgent: false }),
          ] },
          { providerId: "files", displayName: "Files", online: true, ...tool("files"), tools: [tool("read_file"), tool("delete_file", { allowed: false })] },
        ],
      };
    }
    if (verb === "mcp_grants_grant") return change("allow", args);
    if (verb === "mcp_grants_revoke") return change("deny", args);
    if (verb === "mcp_grants_reset") return change(null, args);
    if (verb === "agent_tool_requirements") return { agentId: AGENT, requirements: [] };
    if (verb === "agent_memory_settings_get") return structuredClone(memory);
    if (verb === "agent_memory_settings_set") {
      memory = { ...memory, agents: args.agents as object };
      return structuredClone(memory);
    }
    if (verb === "agent_auto_approve_get") return auto;
    if (verb === "agent_auto_approve_set") return (auto = { enabled: args.enabled === true, revision: auto.revision + 1 });
    if (verb === "accounts_list") return { providerAvailable: true, accounts: [] };
    return null;
  });
  const snapshot = {
    status: { configured: true, connected: true, writeAuthenticated: true, gatewayUrl: GW },
    threads: [], members: [member], avatars: new Map(), conversationRevisions: {}, errors: {}, loading: false, sourceEpoch: 1, rosterEpoch: 1,
    runtimes: [{ agentId: AGENT, runtimeId: "s_designer", active: true, presence: "online", harness: "codex" }],
  } as unknown as NexusSnapshot;
  const request = {
    method: "session/request_permission", toolCall: { toolCallId: "t", title: "Run the export test" }, requestId: "r1", runtimeId: "s_designer",
    options: [{ optionId: "yes", name: "Allow once", kind: "allow_once" }], harness: "codex", createdAtMs: 1, state: "pending", submitting: false,
  };
  const requests = [request];
  const ui = {
    store: { getSnapshot: () => snapshot, subscribe: () => () => {}, refresh: vi.fn(async () => {}) },
    ctx: { backend: { invoke }, nav: { openSurface: vi.fn() }, fail: vi.fn() },
    hookRequests: { subscribe: () => () => {}, forLane: () => requests, watchLane: () => () => {}, reply: vi.fn(async () => null) },
    openConversation: vi.fn(), openAgentSession: vi.fn(), openAgentBrief: vi.fn(),
    setAgentJobRole: vi.fn(), sendAgentDm: vi.fn(async () => ({ status: "accepted" })),
  } as unknown as NexusUi;
  return { ui, snapshot, invoke, of, hub, members, agentSkills, projectSkills, request };
}

let unregister: (() => void) | null = null;
beforeEach(() => {
  resetProjectRolesStoreForTest();
  window.localStorage.clear();
  installLensRuntime({ projects: { list: async () => ({ projects: [{ id: "p1", name: "Lens" }, { id: "p2", name: "Nexus" }] }) } } as never);
});
afterEach(() => {
  cleanup();
  unregister?.();
  unregister = null;
});

function open(props: { initialTab?: string; initialItem?: string } = {}, seed: (w: ReturnType<typeof world>) => void = () => {}) {
  const w = world();
  seed(w);
  unregister = registerRoleAgentDriver(createNexusRoleDriver(w.ui as never));
  const view = render(<AgentProfile ui={w.ui} snapshot={w.snapshot} member={member as never} {...props} />);
  return { ...w, view };
}
const row = (id: string) => screen.findByTestId(id);

describe("project roles", () => {
  it("changes one project's role, fenced on what was shown, and leaves the other and the fleet role alone", async () => {
    const { of, members, ui } = open({ initialTab: "projects" });
    fireEvent.click(await screen.findByRole("button", { name: "Edit role in Lens" }));
    const dialog = await screen.findByTestId("nexus-profile-role");
    fireEvent.click(within(dialog).getByRole("radio", { name: /Builder UI/ }));
    fireEvent.click(screen.getByRole("button", { name: "Save role" }));
    await waitFor(() => expect(of("agent_config_set_project_member")).toEqual([
      { projectId: "p1", agentId: AGENT, roleId: "builder-ui", expectedMemberPresent: true, expectedRoleId: "designer" },
    ]));
    await waitFor(() => expect(screen.getByRole("button", { name: "Edit role in Lens" }).textContent).toContain("Builder UI"));
    expect(members.p2[AGENT].roleId).toBe("reviewer");
    expect(ui.setAgentJobRole).not.toHaveBeenCalled();
    expect(of("mcp_grants_grant")).toEqual([]);
  });

  it("assigns a skill in one project only, and shows both sources", async () => {
    const { of, projectSkills } = open({ initialItem: "skill:review" });
    expect(within(await row("nexus-profile-assignment-p2")).getByRole("switch").getAttribute("aria-checked")).toBe("true");
    fireEvent.click(within(await row("nexus-profile-assignment-p1")).getByRole("switch"));
    await waitFor(() => expect(of("agent_config_set_scope")).toEqual([
      { scope: `project:p1/agent:${AGENT}`, skills: { review: { enabled: true } } },
    ]));
    await waitFor(() => expect(within(screen.getByTestId("nexus-profile-assignment-p1")).getByRole("switch").getAttribute("aria-checked")).toBe("true"));
    expect(projectSkills.p2).toEqual({ review: true });
    // Assigning it granted nothing.
    expect(screen.getByRole("button", { name: /Graph queries/ }).textContent).toContain("Not granted");
    expect(of("mcp_grants_grant")).toEqual([]);
  });
});

describe("agent-wide and project assignments", () => {
  const checked = async (scope: string) => within(await row(`nexus-profile-assignment-${scope}`)).getByRole("switch").getAttribute("aria-checked");

  it("shows a skill only the default project assigns as that project's, and removes it there", async () => {
    const { of, projectSkills } = open({ initialItem: "skill:notes" }, (w) => { w.projectSkills.p1.notes = true; });
    await waitFor(async () => expect(await checked("p1")).toBe("true"));
    expect(await checked("agent")).toBe("false");
    fireEvent.click(within(await row("nexus-profile-assignment-p1")).getByRole("switch"));
    await waitFor(() => expect(of("agent_config_set_scope")).toEqual([{ scope: `project:p1/agent:${AGENT}`, skills: { notes: null } }]));
    expect(projectSkills.p1).toEqual({});
  });

  it("says when a project turned an agent-wide skill off, and clearing the agent-wide one leaves projects alone", async () => {
    const { of, projectSkills } = open({ initialItem: "skill:notes" }, (w) => {
      w.agentSkills.notes = true;
      w.projectSkills.p1.notes = false;
      w.projectSkills.p2.notes = true;
    });
    await waitFor(() => expect(screen.getByTestId("nexus-profile-assignment-p1").textContent).toContain("Turned off in this project"));
    expect([await checked("agent"), await checked("p1"), await checked("p2")]).toEqual(["true", "false", "true"]);
    fireEvent.click(within(await row("nexus-profile-assignment-agent")).getByRole("switch"));
    await waitFor(() => expect(of("agent_config_set_scope")).toEqual([{ scope: `agent:${AGENT}`, skills: { notes: null } }]));
    await waitFor(async () => expect(await checked("agent")).toBe("false"));
    expect(await checked("p2")).toBe("true");
    expect(projectSkills.p2.notes).toBe(true);
  });

  it("names the exact denied tool of a skill whose server is allowed", async () => {
    open({ initialTab: "skills" }, (w) => { w.agentSkills.cleanup = true; });
    const card = await screen.findByRole("button", { name: /^Cleanup/ });
    await waitFor(() => expect(card.textContent).toContain("Needs access"));
    fireEvent.click(card);
    expect((await screen.findByRole("button", { name: /^Delete file/ })).textContent).toContain("Not granted");
    fireEvent.click(screen.getByRole("button", { name: /^Delete file/ }));
    expect(await screen.findByRole("button", { name: "Grant in Hub" })).toBeTruthy();
    expect(screen.getByRole("button", { name: /^Cleanup/ })).toBeTruthy();
  });
});

describe("skills and tools", () => {
  it("keeps separate filters, and Back returns to the card with its filter and focus", async () => {
    open({ initialTab: "skills" });
    fireEvent.change(await screen.findByLabelText("Search skills"), { target: { value: "rev" } });
    fireEvent.click(screen.getByRole("button", { name: "Tools" }));
    expect(((await screen.findByLabelText("Search tools")) as HTMLInputElement).value).toBe("");
    fireEvent.click(screen.getByRole("button", { name: "Skills" }));
    fireEvent.click(await screen.findByRole("button", { name: /^Review/ }));
    fireEvent.click(await screen.findByRole("button", { name: /^Graph queries/ }));
    expect(screen.getByRole("button", { name: "Tools" }).getAttribute("aria-current")).toBe("page");
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    fireEvent.click(await screen.findByRole("button", { name: "Back to skills" }));
    expect((screen.getByLabelText("Search skills") as HTMLInputElement).value).toBe("rev");
    expect(document.activeElement?.getAttribute("data-card")).toBe("skill:review");
  });

  it("grants, revokes and resets one tool in the Hub, always with the revision it last read", async () => {
    const { of } = open({ initialItem: "tool:graph/query" });
    fireEvent.click(await screen.findByRole("button", { name: "Grant in Hub" }));
    fireEvent.click(await screen.findByRole("button", { name: "Revoke in Hub" }));
    fireEvent.click(await screen.findByRole("button", { name: "Reset override" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Reset override" })).toBeNull());
    const target = { expectedGatewayUrl: GW, agent: AGENT, target: "graph/query" };
    expect(of("mcp_grants_grant")).toEqual([{ ...target, expectedRevision: 5 }]);
    expect(of("mcp_grants_revoke")).toEqual([{ ...target, expectedRevision: 6 }]);
    expect(of("mcp_grants_reset")).toEqual([{ ...target, expectedRevision: 7 }]);
    expect(of("agent_config_set_scope")).toEqual([]);
  });

  it("asks for a review after a stale change, and says when the Hub refuses", async () => {
    const { hub } = open({ initialItem: "tool:graph/query" });
    const grant = await screen.findByRole("button", { name: "Grant in Hub" });
    hub.revision = 9;
    fireEvent.click(grant);
    expect((await screen.findByRole("alert")).textContent).toMatch(/changed in the Hub since you opened this/);
    expect((await row("nexus-profile-access-row")).textContent).toContain("Not granted");
    hub.refuse = "permission denied";
    await waitFor(() => expect((screen.getByRole("button", { name: "Grant in Hub" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Grant in Hub" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toMatch(/did not make this change/));
  });

  it("offers no grant for a disabled or blocked tool, and links to the rule instead", async () => {
    const { view, ui, snapshot } = open({ initialItem: "tool:graph/drop" });
    expect(await screen.findByText("Disabled at Hub")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Grant in Hub/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Open Hub setting" }));
    expect(ui.ctx.nav.openSurface).toHaveBeenCalledWith("nexus", { view: "mcp-access", agentId: AGENT, tab: "global", gatewayUrl: GW }, { title: "Nexus" });
    view.rerender(<AgentProfile ui={ui} snapshot={snapshot} member={member as never} initialItem="tool:graph/merge" />);
    expect(await screen.findByText(/Blocked by server-level deny/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Grant in Hub/ })).toBeNull();
  });

  it("follows a pushed Hub change without a restart notice", async () => {
    const { hub } = open({ initialItem: "tool:graph/query" });
    expect((await row("nexus-profile-access-row")).textContent).toContain("Not granted");
    hub.override = "allow";
    hub.revision += 1;
    notifyMcpHubChanged({ agentId: AGENT });
    await waitFor(() => expect(screen.getByTestId("nexus-profile-access-row").textContent).toContain("Allowed"));
    expect(screen.queryByTestId("nexus-profile-next-boot")).toBeNull();
  });
});

describe("limits, approvals and questions", () => {
  it("rejects inverted limits, saves valid ones, and the memory page reads the same values", async () => {
    const { of, ui, view } = open({ initialTab: "activity" });
    const limits = () => screen.getByRole("button", { name: "Limits" }) as HTMLButtonElement;
    await waitFor(() => expect(limits().disabled).toBe(false));
    fireEvent.click(limits());
    const dialog = await screen.findByTestId("nexus-profile-limits");
    fireEvent.change(within(dialog).getByLabelText("Limit mode"), { target: { value: "custom" } });
    fireEvent.change(within(dialog).getByLabelText("Slow down at · GB"), { target: { value: "9" } });
    fireEvent.change(within(dialog).getByLabelText("Stop at · GB"), { target: { value: "4" } });
    fireEvent.click(screen.getByRole("button", { name: "Save limits" }));
    expect(await within(dialog).findByRole("alert")).toBeTruthy();
    expect(of("agent_memory_settings_set")).toEqual([]);
    fireEvent.change(within(dialog).getByLabelText("Slow down at · GB"), { target: { value: "3" } });
    fireEvent.click(screen.getByRole("button", { name: "Save limits" }));
    await waitFor(() => expect(screen.getByTestId("nexus-profile-memory").textContent).toContain("Custom · Slow down at 3 GB · Stop at 4 GB"));
    view.unmount();
    render(<AgentMemoryView ui={ui} params={{ gatewayUrl: GW, agentId: AGENT, sessionId: "s_designer" }} />);
    await waitFor(() => expect((screen.getByLabelText("Slow down at · GB") as HTMLInputElement).value).toBe("3"));
  });

  it("asks before turning auto-approve on, and not before turning it off", async () => {
    const { of } = open({ initialTab: "access" });
    fireEvent.click(await screen.findByRole("switch", { name: "Auto-approve requests" }));
    expect(of("agent_auto_approve_set")).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Turn on" }));
    await waitFor(() => expect(screen.getByRole("switch", { name: "Auto-approve requests" }).getAttribute("aria-checked")).toBe("true"));
    fireEvent.click(screen.getByRole("switch", { name: "Auto-approve requests" }));
    await waitFor(() => expect(of("agent_auto_approve_set").map((a) => a.enabled)).toEqual([true, false]));
  });

  it("answers a permission request with the option that was chosen", async () => {
    const { ui, request } = open({ initialTab: "activity" });
    fireEvent.click(await screen.findByRole("button", { name: "Allow once" }));
    expect(ui.hookRequests.reply).toHaveBeenCalledWith(request, { outcome: { outcome: "selected", optionId: "yes" } });
  });
});

describe("against a running Nexus", () => {
  it("observes the session itself, so its files show without the conversation open", async () => {
    const rows = new Map<string, unknown>();
    const listeners = new Set<() => void>();
    let lane = { rows: new Map<string, unknown>() };
    const release = vi.fn();
    const retainSessionObserver = vi.fn(() => {
      // Nothing streams until the session is observed.
      rows.set("ask", { role: "operator", when: 1 });
      rows.set("write", { role: "tool", when: 2, tool: { id: "t1", name: "Write", status: "completed", args: JSON.stringify({ file_path: "/work/notes.md" }) } });
      lane = { rows };
      queueMicrotask(() => listeners.forEach((l) => l()));
      return release;
    });
    const { view } = open({ initialTab: "activity" }, ({ ui }) =>
      Object.assign(ui, {
        sessionLaneKey: () => "lane",
        sessionStream: { getSnapshot: () => lane, subscribe: (l: () => void) => { listeners.add(l); return () => listeners.delete(l); } },
        retainSessionObserver,
        bootstrapSession: vi.fn(async () => {}),
      }));
    expect(await screen.findByText("notes.md")).toBeTruthy();
    expect(retainSessionObserver).toHaveBeenCalledTimes(1);
    expect(retainSessionObserver).toHaveBeenCalledWith(member.name, member.sessionId, { agentId: AGENT, sessionId: member.sessionId });
    view.unmount();
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("reads accounts again when Switch account opens, and explains a refusal without an exit code", async () => {
    const accounts: object[] = [];
    open({}, ({ invoke }) => {
      const base = invoke.getMockImplementation()!;
      invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
        if (command.endsWith("accounts_list")) return { providerAvailable: true, accounts: [...accounts] };
        if (command.endsWith("identity_attach_account")) throw new Error('nexus gateway 502 on /api/v1/x: {"error":{"message":"plugin error: exit status 1"}}');
        return base(command, args);
      });
    });
    const slot = await screen.findByRole("button", { name: /Configured account/ });
    // Added from a terminal while the profile is open.
    accounts.push({ id: "acc", label: "Second", harness: "codex", status: "active", expectedHandle: "second@example.test", attachedIdentities: [] });
    fireEvent.click(slot);
    fireEvent.click(await screen.findByRole("button", { name: /Second/ }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("Nexus did not change the account. Try again.");
  });
});
