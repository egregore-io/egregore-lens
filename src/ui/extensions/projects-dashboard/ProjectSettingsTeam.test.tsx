// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TeamRolesDocument } from "@/ui/extensions/host";
import { ProjectSettingsTeam } from "./ProjectSettingsTeam";

const env = vi.hoisted(() => ({
  readTeamRoles: vi.fn(),
  saveTeamRoles: vi.fn(),
  resetTeamRoleToLibrary: vi.fn(),
  takeOutTeamRole: vi.fn(),
  putBackTeamRole: vi.fn(),
  readProjectRolePolicy: vi.fn(),
  saveProjectRolePolicy: vi.fn(),
  readTeamRulesFile: vi.fn(),
  readProjectSkillFile: vi.fn(),
  saveProjectSkillFile: vi.fn(),
  openFileInApp: vi.fn(),
  addBaseSkill: vi.fn(),
  addRoleSkill: vi.fn(),
  setRoleJobRun: vi.fn(),
  updateProjectJobRole: vi.fn(),
  driver: null as null | Record<string, unknown>,
}));

vi.mock("./useProjectLinkedFleet", () => ({
  useProjectLinkedFleetAndLinks: () => ({
    members: [
      { linkId: "l1", agentId: "a-reviewer", label: "Verifier", state: "online", jobRole: "reviewer", activity: "idle", detail: "Claude" },
      { linkId: "l2", agentId: "a-builder", label: "Maker", state: "online", jobRole: "builder-ui", activity: "idle", detail: "Claude" },
    ],
    links: [
      { id: "l1", project_id: "p1", kind: "nexus-agent", source: "http://gw", target_id: "a-reviewer", role: "agent", created_at: 1, updated_at: 1, metadata: {}, provider_id: null, integration_id: null },
      { id: "l2", project_id: "p1", kind: "nexus-agent", source: "http://gw", target_id: "a-builder", role: "agent", created_at: 1, updated_at: 1, metadata: {}, provider_id: null, integration_id: null },
    ],
  }),
}));

vi.mock("./ProjectPolicies", () => ({
  ClosePolicy: () => <div data-testid="close-policy" />,
}));

vi.mock("./roles/TeamRulesPanel", () => ({
  TeamRulesPanel: () => <div data-testid="team-rules-panel" />,
}));

vi.mock("@/ui/extensions/host", async (actual) => {
  const real = await actual<typeof import("@/ui/extensions/host")>();
  return {
    ...real,
    hydrateProjectRoles: vi.fn(() => Promise.resolve()),
    useProjectJobRoles: () => [],
    useProjectRoles: () => ({ baseSkills: ["lens-commands"], roles: {}, jobs: [], changes: [] }),
    useRoleAgentDriver: () => env.driver,
    readTeamRoles: env.readTeamRoles,
    saveTeamRoles: env.saveTeamRoles,
    resetTeamRoleToLibrary: env.resetTeamRoleToLibrary,
    takeOutTeamRole: env.takeOutTeamRole,
    putBackTeamRole: env.putBackTeamRole,
    readProjectRolePolicy: env.readProjectRolePolicy,
    saveProjectRolePolicy: env.saveProjectRolePolicy,
    readTeamRulesFile: env.readTeamRulesFile,
    readProjectSkillFile: env.readProjectSkillFile,
    saveProjectSkillFile: env.saveProjectSkillFile,
    openFileInApp: env.openFileInApp,
    addBaseSkill: env.addBaseSkill,
    addRoleSkill: env.addRoleSkill,
    setRoleJobRun: env.setRoleJobRun,
    updateProjectJobRole: env.updateProjectJobRole,
  };
});

function sampleTeamDoc(): TeamRolesDocument {
  return {
    version: 1,
    projectId: "p1",
    path: "/projects/p1/team-roles.json",
    exists: true,
    migrated: false,
    revision: 4,
    updatedAt: 1_700_000_000_000,
    uses: ["reviewer", "video.plugin:editor"],
    takenOut: [
      {
        id: "researcher",
        source: "lens",
        at: 1_700_000_000_000,
        knownAs: { label: "Researcher", icon: "search", color: "red" },
        previousDelta: null,
      },
    ],
    base: { skillsAdd: [], skillsRemove: [] },
    effectiveBaseSkills: ["lens-commands"],
    memberRoles: { "a-reviewer": "reviewer", "a-builder": "video.plugin:editor" },
    roleDeltas: {
      reviewer: {
        source: "lens",
        skillsAdd: ["explain-a-change"],
        skillsRemove: [],
        jobsRun: { "verdict-missing": "one" },
      },
    },
    localRoles: {},
    resolvedRoles: [
      {
        id: "reviewer",
        source: "lens",
        label: "Reviewer",
        summary: "Reads a change and passes or stops it.",
        icon: "shield-check",
        color: "purple",
        pluginUnavailable: false,
        hasProjectGuide: true,
        differences: ["skills", "guide"],
        disabledJobs: [],
        bundle: {
          skills: ["explain-a-change"],
          disabledSkills: [],
          mcpServers: {},
          hubGrants: {},
          jobs: [{ name: "verdict-missing", run: "one" }],
        },
      },
      {
        id: "video.plugin:editor",
        source: "plugin:video.plugin",
        label: "Video editor",
        summary: "Cuts and renders project clips.",
        icon: "sparkles",
        color: "amber",
        pluginUnavailable: true,
        hasProjectGuide: false,
        differences: [],
        disabledJobs: [],
        bundle: {
          skills: [],
          disabledSkills: [],
          mcpServers: {},
          hubGrants: {},
          jobs: [],
        },
      },
    ],
    jobs: [{ name: "verdict-missing", kind: "notice", when: "When a ticket passes without a verdict", summary: "" }],
    changes: [],
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  env.driver = null;
  env.readTeamRoles.mockResolvedValue(sampleTeamDoc());
  env.resetTeamRoleToLibrary.mockResolvedValue({ ...sampleTeamDoc(), revision: 5 });
  env.takeOutTeamRole.mockResolvedValue({ ...sampleTeamDoc(), uses: ["video.plugin:editor"], revision: 5 });
  env.putBackTeamRole.mockResolvedValue({ ...sampleTeamDoc(), takenOut: [], revision: 5 });
  env.readProjectRolePolicy.mockResolvedValue({ pm: null, reviewer: "a-reviewer", merger: null });
  env.saveProjectRolePolicy.mockResolvedValue({ pm: null, reviewer: "a-builder", merger: null });
  env.readTeamRulesFile.mockResolvedValue({ path: "/data/team-rules.md", exists: true, body: "# Rules", sha256: "abc" });
  env.readProjectSkillFile.mockResolvedValue({
    project_id: "p1",
    name: "lens-projects",
    path: "/projects/p1/skills/lens-projects/SKILL.md",
    exists: true,
    body: "Work goes one way.",
    sha256: "def",
    versions: [],
  });
});

afterEach(() => {
  cleanup();
});

describe("ProjectSettingsTeam", () => {
  it("shows project differences and resets a role back to the library", async () => {
    render(
      <ProjectSettingsTeam
        projectId="p1"
        projectName="Workspace"
        board
        onOpenMember={vi.fn()}
        onOpenTeamRoster={vi.fn()}
      />,
    );
    const reviewerTab = await screen.findByRole("tab", { name: /Reviewer/ });
    fireEvent.click(reviewerTab);
    expect(await screen.findByText(/Changed here: skills, project guide/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "As in the library" }));
    await waitFor(() => expect(env.resetTeamRoleToLibrary).toHaveBeenCalledWith("p1", "reviewer", 4));
  });

  it("shows unavailable plugin notice while keeping the known role label", async () => {
    const openMember = vi.fn();
    render(
      <ProjectSettingsTeam
        projectId="p1"
        projectName="Workspace"
        board={false}
        onOpenMember={openMember}
        onOpenTeamRoster={vi.fn()}
      />,
    );
    expect(await screen.findByText(/Tools are given to each agent\. Press an agent to change them\./)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Verifier" }));
    expect(openMember).toHaveBeenCalledWith("a-reviewer", "access");

    const pluginTab = await screen.findByRole("tab", { name: /Video editor/ });
    fireEvent.click(pluginTab);
    expect(
      await screen.findByText(
        /The plugin that introduced this role is unavailable\. Nothing was removed\. Its agents keep the role; give them another one or take the role out\./,
      ),
    ).toBeTruthy();
    expect(screen.queryByText("video.plugin:editor")).toBeNull();
  });

  it("takes out a role and puts back a taken out role from the bin", async () => {
    render(
      <ProjectSettingsTeam
        projectId="p1"
        projectName="Workspace"
        board={false}
        onOpenMember={vi.fn()}
        onOpenTeamRoster={vi.fn()}
      />,
    );
    const binBtn = await screen.findByRole("button", { name: /Taken out/ });
    fireEvent.click(binBtn);
    expect(screen.getByText("Researcher")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Put back" }));
    await waitFor(() => expect(env.putBackTeamRole).toHaveBeenCalledWith("p1", "researcher", 4));

    fireEvent.click(screen.getByRole("tab", { name: /Reviewer/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Take out of Workspace" }));
    await waitFor(() => expect(env.takeOutTeamRole).toHaveBeenCalledWith("p1", "reviewer", 5));
  });

  it("updates default reviewer holder through project role policies", async () => {
    render(
      <ProjectSettingsTeam
        projectId="p1"
        projectName="Workspace"
        board={false}
        onOpenMember={vi.fn()}
        onOpenTeamRoster={vi.fn()}
      />,
    );
    fireEvent.click(await screen.findByRole("tab", { name: /Reviewer/ }));
    const picker = await screen.findByRole("button", { name: /Named on every new ticket/ });
    fireEvent.pointerDown(picker);
    fireEvent.click(picker);
    const maker = await screen.findByRole("menuitemradio", { name: "Maker" });
    fireEvent.click(maker);
    await waitFor(() =>
      expect(env.saveProjectRolePolicy).toHaveBeenCalledWith(
        "p1",
        { reviewer: "a-builder" },
        { patch: true },
      ),
    );
  });

  it("patches only the changed default holder even when reading policy failed", async () => {
    env.readProjectRolePolicy.mockRejectedValueOnce(new Error("Policy store temporarily busy"));
    render(
      <ProjectSettingsTeam
        projectId="p1"
        projectName="Workspace"
        board={false}
        onOpenMember={vi.fn()}
        onOpenTeamRoster={vi.fn()}
      />,
    );
    fireEvent.click(await screen.findByRole("tab", { name: /Reviewer/ }));
    const picker = await screen.findByRole("button", { name: /Named on every new ticket/ });
    fireEvent.pointerDown(picker);
    fireEvent.click(picker);
    fireEvent.click(await screen.findByRole("menuitemradio", { name: "Maker" }));
    await waitFor(() =>
      expect(env.saveProjectRolePolicy).toHaveBeenCalledWith(
        "p1",
        { reviewer: "a-builder" },
        { patch: true },
      ),
    );
  });

  it("writes only through fenced team-roles saves and never mutates legacy project roles", async () => {
    env.saveTeamRoles.mockRejectedValueOnce(new Error("Revision conflict"));
    const onStatus = vi.fn();
    render(
      <ProjectSettingsTeam
        projectId="p1"
        projectName="Workspace"
        board={false}
        onOpenMember={vi.fn()}
        onOpenTeamRoster={vi.fn()}
        onStatus={onStatus}
      />,
    );
    fireEvent.click(await screen.findByRole("tab", { name: /Reviewer/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Each agent" }));
    await waitFor(() =>
      expect(env.saveTeamRoles).toHaveBeenCalledWith(
        expect.objectContaining({ projectId: "p1", expectedRevision: 4 }),
      ),
    );
    expect(env.setRoleJobRun).not.toHaveBeenCalled();
    expect(env.addRoleSkill).not.toHaveBeenCalled();
    expect(env.addBaseSkill).not.toHaveBeenCalled();
    expect(env.updateProjectJobRole).not.toHaveBeenCalled();
    expect(onStatus).toHaveBeenCalledWith(expect.any(String), true);
  });

  it("prefers live Nexus gateway member roles over stale team-roles memberRoles", async () => {
    env.driver = {
      readAgentConfig: vi.fn().mockResolvedValue({
        projectMembers: {
          p1: {
            "a-reviewer": { roleId: "video.plugin:editor" },
            "a-builder": { roleId: null },
          },
        },
      }),
      setJobRole: vi.fn(),
      sendNote: vi.fn(),
    };
    render(
      <ProjectSettingsTeam
        projectId="p1"
        projectName="Workspace"
        board={false}
        onOpenMember={vi.fn()}
        onOpenTeamRoster={vi.fn()}
      />,
    );
    const reviewerTab = await screen.findByRole("tab", { name: /Reviewer/ });
    await waitFor(() => expect(reviewerTab.textContent).toContain("Nobody yet"));
    const editorTab = screen.getByRole("tab", { name: /Video editor/ });
    expect(editorTab.textContent).toContain("Verifier");
    expect(editorTab.textContent).not.toContain("Maker");
  });

  it("reconciles revision conflicts after a Gateway role switch and reports unrecoverable save failures", async () => {
    const freshDoc = { ...sampleTeamDoc(), revision: 9 };
    env.readTeamRoles
      .mockResolvedValueOnce(sampleTeamDoc())
      .mockResolvedValue(freshDoc);
    env.saveTeamRoles.mockRejectedValue(new Error("Team roles changed elsewhere"));
    env.driver = {
      readAgentConfig: vi.fn().mockResolvedValue({
        projectMembers: { p1: { "a-reviewer": { roleId: "reviewer" }, "a-builder": { roleId: "video.plugin:editor" } } },
      }),
      setJobRole: vi.fn().mockResolvedValue(undefined),
      sendNote: vi.fn().mockResolvedValue({ status: "accepted" }),
    };
    const onStatus = vi.fn();
    render(
      <ProjectSettingsTeam
        projectId="p1"
        projectName="Workspace"
        board={false}
        onOpenMember={vi.fn()}
        onOpenTeamRoster={vi.fn()}
        onStatus={onStatus}
      />,
    );
    fireEvent.click(await screen.findByRole("tab", { name: /Reviewer/ }));
    const addButtons = await screen.findAllByRole("button", { name: "Add" });
    fireEvent.click(addButtons[0]!);
    fireEvent.click(await screen.findByRole("menuitem", { name: /Maker/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Switch role" }));

    await waitFor(() => expect(env.saveTeamRoles).toHaveBeenCalledWith(expect.objectContaining({ expectedRevision: 9 })));
    await waitFor(() =>
      expect(onStatus).toHaveBeenLastCalledWith(expect.stringMatching(/team record could not be saved/i), true),
    );
  });

  it("reports failure instead of clean success when Gateway rejects clearing a role on take out", async () => {
    env.driver = {
      readAgentConfig: vi.fn().mockResolvedValue({
        projectMembers: { p1: { "a-reviewer": { roleId: "reviewer" } } },
      }),
      setJobRole: vi.fn().mockRejectedValue(new Error("Gateway refused clear")),
      sendNote: vi.fn(),
    };
    const onStatus = vi.fn();
    render(
      <ProjectSettingsTeam
        projectId="p1"
        projectName="Workspace"
        board={false}
        onOpenMember={vi.fn()}
        onOpenTeamRoster={vi.fn()}
        onStatus={onStatus}
      />,
    );
    fireEvent.click(await screen.findByRole("tab", { name: /Reviewer/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Take out of Workspace" }));
    await waitFor(() => expect(env.takeOutTeamRole).toHaveBeenCalledWith("p1", "reviewer", 4));
    await waitFor(() =>
      expect(onStatus).toHaveBeenLastCalledWith(expect.stringMatching(/Could not clear the role on Gateway for Verifier/), true),
    );
  });

  it("supports ArrowDown, Home, and End keyboard navigation inside the Add role popover menu", async () => {
    render(
      <ProjectSettingsTeam
        projectId="p1"
        projectName="Workspace"
        board={false}
        onOpenMember={vi.fn()}
        onOpenTeamRoster={vi.fn()}
        onStatus={vi.fn()}
      />,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Add a role" }));
    const menu = await screen.findByRole("menu");
    const items = Array.from(menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'));
    expect(items.length).toBeGreaterThanOrEqual(2);
    fireEvent.keyDown(menu, { key: "Home" });
    expect(document.activeElement).toBe(items[0]);
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(document.activeElement).toBe(items[1]);
    fireEvent.keyDown(menu, { key: "End" });
    expect(document.activeElement).toBe(items[items.length - 1]);
  });
});
