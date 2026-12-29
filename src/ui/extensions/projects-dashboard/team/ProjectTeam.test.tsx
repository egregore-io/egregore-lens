// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Network } from "lucide-react";
import type { RoleAgentConfigSetScopeInput } from "@/ui/extensions/host";
import { readJobRoles } from "@/ui/extensions/host";
import { TeamView } from "./ProjectTeam";
import { changedHere, flipWrite, harnessKey, loadTeamLibrary, sinceDate, teamSkills, teamTools, toolWarnings } from "./teamModel";
import {
  FIXTURE_AGENTS, FIXTURE_IDENTITY, FIXTURE_LIBRARY, FIXTURE_PROJECT, FIXTURE_ROLES_STATE, fixtureHubEffective, fixtureRead, fixtureTeamDriver, fixtureTickets,
} from "./teamFixtures";

vi.mock("@/ui/extensions/host", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/ui/extensions/host")>()),
  readProjectSkillFile: vi.fn(async (project_id: string, name: string) =>
    ({ project_id, name, path: `/p/${name}/SKILL.md`, exists: false, body: "", versions: [] })),
  readProjectSkillFileVersion: vi.fn(async () => ({ body: "" })),
  readProjectRolePolicy: vi.fn(async () => null),
}));

const ANALYST = "a_s_8e21c4f0";
const scope = `project:${FIXTURE_PROJECT}/agent:${ANALYST}`;

afterEach(cleanup);

describe("team model", () => {
  const skills = teamSkills(FIXTURE_ROLES_STATE, "builder-backend", fixtureRead(ANALYST), FIXTURE_LIBRARY);
  const tools = teamTools(fixtureRead(ANALYST), FIXTURE_LIBRARY, fixtureHubEffective(ANALYST));
  const by = (items: typeof skills, name: string) => items.find((i) => i.name === name)!;

  it("layers project, role, agent, here skills and live Hub tools with their tags", () => {
    expect(skills.map((s) => [s.name, s.tag, s.state])).toEqual([
      ["lens-projects", "project", "on"], ["nexus-bus", "project", "on"], ["lens-commands", "project", "on"],
      ["role-builder-backend", "role", "on"], ["security-review", "role", "on"],
      ["dataviz", "agent", "on"], ["crit", "here", "added"],
      ["mockup-review", "library", "off"], ["frontend-design", "library", "off"], ["speak", "library", "off"], ["devtools-marketing", "library", "off"],
    ]);
    expect(by(skills, "lens-projects").locked).toBe(true);
    expect(tools.map((t) => [t.name, t.tag, t.state, t.on])).toEqual([
      ["github", "agent", "on", true],
      ["linear", "agent", "on", true],
      ["chrome", "default", "off", false],
      ["pixellab", "default", "off", false],
      ["playwright", "agent", "off", false],
    ]);
  });

  it("writes only skills/custom MCP to the member-in-project scope and returns null for Hub tools", () => {
    expect(flipWrite(FIXTURE_PROJECT, ANALYST, by(skills, "crit"))).toEqual({ scope, skills: { crit: null } });
    expect(flipWrite(FIXTURE_PROJECT, ANALYST, by(skills, "dataviz"))).toEqual({ scope, skills: { dataviz: { enabled: false } } });
    expect(flipWrite(FIXTURE_PROJECT, ANALYST, by(skills, "speak"))).toEqual({ scope, skills: { speak: { enabled: true } } });
    expect(flipWrite(FIXTURE_PROJECT, ANALYST, by(tools, "playwright"))).toBeNull();
    expect(flipWrite(FIXTURE_PROJECT, ANALYST, by(tools, "chrome"))).toBeNull();
    expect(flipWrite(FIXTURE_PROJECT, ANALYST, by(tools, "github"))).toBeNull();
  });

  it("locks Hub tools when globalEnabled or canGrantForAgent is false", () => {
    const eff = fixtureHubEffective("a_s_19d0b4aa");
    const lockedEff = {
      ...eff,
      providers: eff.providers.map((p) =>
        p.providerId === "chrome"
          ? { ...p, allowed: false, globalEnabled: false, blockedBy: "global_provider", canGrantForAgent: false }
          : p,
      ),
    };
    const architect = teamTools(fixtureRead("a_s_19d0b4aa"), FIXTURE_LIBRARY, lockedEff);
    const chrome = architect.find((t) => t.name === "chrome")!;
    expect([chrome.on, chrome.locked, chrome.blockedBy]).toEqual([false, true, "global_provider"]);
    expect(flipWrite(FIXTURE_PROJECT, "a_s_19d0b4aa", chrome)).toBeNull();
  });

  it("produces live Hub grant targets for Hub skill warnings (never agentConfig hubGrants)", () => {
    const coordinator = "a_s_7f3c2e91";
    const read = fixtureRead(coordinator);
    const s = teamSkills(FIXTURE_ROLES_STATE, "pm", read, FIXTURE_LIBRARY);
    const t = teamTools(read, FIXTURE_LIBRARY, fixtureHubEffective(coordinator));
    expect(toolWarnings(read, s, t, FIXTURE_LIBRARY, FIXTURE_PROJECT, coordinator)).toEqual([
      {
        skill: "mockup-review",
        tool: "playwright",
        write: null,
        hubGrantTarget: "playwright",
        canGrantForAgent: true,
        blockedBy: null,
      },
    ]);
    expect(toolWarnings(fixtureRead(ANALYST), skills, tools, FIXTURE_LIBRARY, FIXTURE_PROJECT, ANALYST)).toEqual([]);
  });

  it("works the warnings out itself on an older backend", () => {
    const coordinator = "a_s_7f3c2e91";
    const read = fixtureRead(coordinator, true);
    const s = teamSkills(FIXTURE_ROLES_STATE, "pm", read, FIXTURE_LIBRARY);
    const t = teamTools(read, FIXTURE_LIBRARY, fixtureHubEffective(coordinator));
    expect(toolWarnings(read, s, t, FIXTURE_LIBRARY, FIXTURE_PROJECT, coordinator)).toEqual([
      {
        skill: "mockup-review",
        tool: "playwright",
        write: null,
        hubGrantTarget: "playwright",
        canGrantForAgent: true,
        blockedBy: null,
      },
    ]);
  });

  it("counts no changes here when the backend says the member has no overrides", () => {
    const read = fixtureRead(ANALYST);
    expect(changedHere([...skills, ...tools], read).map((i) => i.name)).toEqual(["crit"]);
    const none = { ...read, effective: { ...read.effective, hasMemberOverrides: false } };
    expect(changedHere([...skills, ...tools], none)).toEqual([]);
    expect(changedHere([...skills, ...tools], fixtureRead(ANALYST, true)).map((i) => i.name)).toEqual(["crit"]);
  });

  it("reads the library from agent_config_library, or session_skills on an older backend", async () => {
    const driver = fixtureTeamDriver();
    const spy = vi.spyOn(driver, "readAgentConfigLibrary");
    expect(await loadTeamLibrary(driver, { harness: "codex", project: FIXTURE_PROJECT })).toEqual(FIXTURE_LIBRARY);
    expect(spy).toHaveBeenCalledWith({ harness: "codex", project: FIXTURE_PROJECT });
    const old = { ...fixtureTeamDriver(), readAgentConfigLibrary: undefined, listSkills: async () => [{ name: "crit", description: "Review" }] };
    expect(await loadTeamLibrary(old, { harness: "codex" })).toEqual({
      skills: [{ name: "crit", description: "Review", source: "user", locked: false, allowedTools: [], requiredMcpServers: [] }],
      hubProviders: [],
      customMcpServers: [],
    });
  });

  it("treats a project-wide skill add as inherited from the project; flipping writes an explicit member override", () => {
    const project = `project:${FIXTURE_PROJECT}`;
    const read = fixtureRead(ANALYST);
    const withProject = {
      ...read,
      effective: {
        ...read.effective,
        provenance: {
          skills: { speak: { source: project, sourceKind: "project" as const, enabled: true, overridden: false, state: "added_here" as const } },
        },
      },
    };
    const speak = teamSkills(FIXTURE_ROLES_STATE, "builder-backend", withProject, FIXTURE_LIBRARY).find((s) => s.name === "speak")!;
    expect([speak.tag, speak.state, speak.on]).toEqual(["project", "on", true]);
    expect(flipWrite(FIXTURE_PROJECT, ANALYST, speak)).toEqual({ scope, skills: { speak: { enabled: false } } });
  });

  it("maps harness labels to config keys", () => {
    expect(["Claude Code", "Codex", "Antigravity", "OpenCode", ""].map(harnessKey)).toEqual(["claude", "codex", "agy", "opencode", "claude"]);
  });
});

function renderTeam(
  writes: RoleAgentConfigSetScopeInput[],
  initialAgentId: string | null = null,
  initialTab?: "role" | "access" | "work",
  over: Partial<Pick<Parameters<typeof TeamView>[0], "agents" | "rolesState" | "driver" | "by">> = {},
) {
  return render(
    <TeamView projectId={FIXTURE_PROJECT} projectName="Lens" projectIcon={Network} coverIndex={1} agents={over.agents ?? FIXTURE_AGENTS}
      roles={readJobRoles()} rolesState={over.rolesState ?? FIXTURE_ROLES_STATE} driver={over.driver ?? fixtureTeamDriver(writes)}
      tickets={fixtureTickets()} onSettings={() => undefined} initialAgentId={initialAgentId} initialTab={initialTab} by={over.by} />,
  );
}

const skillRows = (card: HTMLElement) => within(card).queryAllByTestId(/^team-item-/).map((row) => row.dataset.testid!.slice("team-item-".length));

describe("Team page", () => {
  it("opens a member from the list and flips a Hub tool via live MCP Hub (never agentConfig)", async () => {
    const writes: RoleAgentConfigSetScopeInput[] = [];
    const hubWrites: Array<{ op: "grant" | "revoke" | "reset"; agent: string; target?: string }> = [];
    renderTeam(writes, null, undefined, { driver: fixtureTeamDriver(writes, false, hubWrites) });
    fireEvent.click(await screen.findByTestId(`team-row-${ANALYST}`));
    const tools = await screen.findByRole("region", { name: "MCP tools" });
    const playwright = await within(tools).findByRole("switch", { name: "playwright" });
    await waitFor(() => expect((playwright as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(playwright);
    await waitFor(() => expect(hubWrites).toEqual([{ op: "grant", agent: ANALYST, target: "playwright" }]));
    expect(writes).toEqual([]);
  });

  it("saves and clears extra instructions for this member in this project only", async () => {
    const writes: RoleAgentConfigSetScopeInput[] = [];
    renderTeam(writes, ANALYST);
    expect((await screen.findByTestId("team-extra-instructions")).textContent).toMatch(/^When you change how accounts attach/);
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    const box = await screen.findByRole("textbox", { name: "Extra instructions" });
    fireEvent.change(box, { target: { value: "  Pair with Steward on the rail.  " } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(writes).toEqual([{ scope, instructions: "Pair with Steward on the rail.", expectedInstructionsVersion: `v1-${ANALYST}` }]));
    await waitFor(() => expect(screen.getByTestId("team-extra-instructions").textContent).toBe("Pair with Steward on the rail."));

    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    fireEvent.change(await screen.findByRole("textbox", { name: "Extra instructions" }), { target: { value: " " } });
    fireEvent.click(screen.getByRole("button", { name: "Clear instructions" }));
    await waitFor(() => expect(writes[1]).toEqual({ scope, clearInstructions: true, expectedInstructionsVersion: `v2-${ANALYST}` }));
    expect(await screen.findByText("Using the role instructions as written.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Add" })).toBeTruthy();
  });

  it("keeps extra instructions per member when two members share a role", async () => {
    const writes: RoleAgentConfigSetScopeInput[] = [];
    const REVIEWER = "a_s_0d4e7b19";
    const agents = FIXTURE_AGENTS.map((a) => (a.agentId === REVIEWER ? { ...a, jobRole: "builder-backend" } : a));
    renderTeam(writes, REVIEWER, "role", { agents });
    expect(await screen.findByRole("button", { name: "Change role" })).toBeTruthy();
    expect(await screen.findByText("Using the role instructions as written.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    fireEvent.change(await screen.findByRole("textbox", { name: "Extra instructions" }), { target: { value: "Own the migrations." } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(writes).toEqual([{ scope: `project:${FIXTURE_PROJECT}/agent:${REVIEWER}`, instructions: "Own the migrations.", expectedInstructionsVersion: "" }]));

    fireEvent.click(screen.getAllByRole("button", { name: "Switch member" })[0]);
    fireEvent.click(await screen.findByRole("button", { name: /^Journalist/ }));
    await waitFor(() => expect(screen.getByTestId("team-extra-instructions").textContent).toMatch(/^When you change how accounts attach/));
  });

  it("shows who wrote the latest version, and every version in History", async () => {
    const writes: RoleAgentConfigSetScopeInput[] = [];
    renderTeam(writes, ANALYST, "role", { by: "Director" });
    const meta = await screen.findByTestId("team-extra-meta");
    expect(meta.textContent).toBe("Director · yesterdayHistory · v1");
    expect(screen.queryByText("History not available yet")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    fireEvent.change(await screen.findByRole("textbox", { name: "Extra instructions" }), { target: { value: "Pair with Steward on the rail." } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(writes[0]).toEqual({ scope, instructions: "Pair with Steward on the rail.", expectedInstructionsVersion: `v1-${ANALYST}`, instructionsAuthor: "Director" }));
    await waitFor(() => expect(screen.getByTestId("team-extra-meta").textContent).toBe("Director · just nowHistory · v2"));

    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    fireEvent.change(await screen.findByRole("textbox", { name: "Extra instructions" }), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Clear instructions" }));
    await waitFor(() => expect(screen.getByTestId("team-extra-meta").textContent).toBe("Director · just nowHistory · v3"));
    expect(screen.getByText("Using the role instructions as written.")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Extra instruction history for Journalist" }));
    const dialog = await screen.findByRole("dialog", { name: "Extra instruction history" });
    expect(within(dialog).getByText("Journalist · Lens")).toBeTruthy();
    const versions = within(dialog).getAllByTestId(/^team-history-v/);
    expect(versions.map((v) => v.querySelector("summary")!.textContent)).toEqual([
      "v3 · Director · just now", "v2 · Director · just now", "v1 · Director · yesterday",
    ]);
    expect(versions.map((v) => (v as HTMLDetailsElement).open)).toEqual([true, false, false]);
    expect(versions.map((v) => v.querySelector("p")!.textContent)).toEqual([
      "Extra instructions cleared", "Pair with Steward on the rail.", expect.stringMatching(/^When you change how accounts attach/),
    ]);
    expect(within(dialog).queryByRole("button", { name: /restore/i })).toBeNull();
  });

  it("refuses to overwrite a version saved elsewhere and offers a reload", async () => {
    const writes: RoleAgentConfigSetScopeInput[] = [];
    const driver = fixtureTeamDriver(writes);
    renderTeam(writes, ANALYST, "role", { driver });
    await screen.findByTestId("team-extra-meta");
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    fireEvent.change(await screen.findByRole("textbox", { name: "Extra instructions" }), { target: { value: "Mine." } });
    driver.saveElsewhere(ANALYST, "Theirs.");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Changed elsewhere since you opened this. Reload to see the latest before saving.");
    expect(writes).toEqual([]);
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    await waitFor(() => expect((screen.getByRole("textbox", { name: "Extra instructions" }) as HTMLTextAreaElement).value).toBe("Theirs."));
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.change(screen.getByRole("textbox", { name: "Extra instructions" }), { target: { value: "Mine." } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(writes).toEqual([{ scope, instructions: "Mine.", expectedInstructionsVersion: `v2-${ANALYST}` }]));
    await waitFor(() => expect(screen.getByTestId("team-extra-meta").textContent).toMatch(/History · v3$/));
  });

  it("keeps the not-available history text on an older backend and saves unguarded", async () => {
    const writes: RoleAgentConfigSetScopeInput[] = [];
    renderTeam(writes, ANALYST, "role", { driver: fixtureTeamDriver(writes, true) });
    expect((await screen.findByTestId("team-extra-instructions")).textContent).toMatch(/^When you change how accounts attach/);
    expect(screen.getByText("History not available yet")).toBeTruthy();
    expect(screen.queryByTestId("team-extra-meta")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    fireEvent.change(await screen.findByRole("textbox", { name: "Extra instructions" }), { target: { value: "Old path." } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(writes).toEqual([{ scope, instructions: "Old path." }]));
  });

  it("shows the member's account and join date in the header and identity dialog", async () => {
    renderTeam([], ANALYST, "role");
    await waitFor(() => expect(document.querySelector(".tm-acct")?.textContent).toBe("· \u00a0Work account · Pro"));
    fireEvent.click(screen.getByRole("button", { name: "Identity details" }));
    const dialog = await screen.findByRole("dialog", { name: "Journalist" });
    expect(within(dialog).getByText("Work account · Pro")).toBeTruthy();
    expect(within(dialog).getByText(sinceDate(FIXTURE_IDENTITY[ANALYST].memberSince!))).toBeTruthy();
    expect(within(dialog).queryByText(/not available yet/i)).toBeNull();
  });

  it("says No account for a null account", async () => {
    const REVIEWER = "a_s_0d4e7b19";
    renderTeam([], REVIEWER, "role");
    await waitFor(() => expect(document.querySelector(".tm-acct")?.textContent).toBe("· \u00a0No account"));
    fireEvent.click(screen.getByRole("button", { name: "Identity details" }));
    const dialog = await screen.findByRole("dialog", { name: "Sentry" });
    expect(within(dialog).getByText("No account").className).toBe("tm-muted");
    expect(within(dialog).getByText(sinceDate(FIXTURE_IDENTITY[REVIEWER].memberSince!))).toBeTruthy();
  });

  it("keeps Not available yet for a legacy membership with a null join date", async () => {
    renderTeam([], "a_s_c3a91e02", "role");
    await waitFor(() => expect(document.querySelector(".tm-acct")?.textContent).toBe("· \u00a0Work account"));
    fireEvent.click(screen.getByRole("button", { name: "Identity details" }));
    const dialog = await screen.findByRole("dialog", { name: "Clerk" });
    expect(within(dialog).getByText("Not available yet")).toBeTruthy();
    expect(within(dialog).getByText("Work account")).toBeTruthy();
  });

  it("keeps both placeholders on an older backend without the fields", async () => {
    renderTeam([], ANALYST, "role", { driver: fixtureTeamDriver([], true) });
    expect((await screen.findByTestId("team-extra-instructions")).textContent).toMatch(/^When you change how accounts attach/);
    expect(document.querySelector(".tm-acct")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Identity details" }));
    const dialog = await screen.findByRole("dialog", { name: "Journalist" });
    expect(within(dialog).getByText("Account not available yet")).toBeTruthy();
    expect(within(dialog).getByText("Not available yet")).toBeTruthy();
  });

  it("previews five skills, shows all on demand and searches the whole list", async () => {
    renderTeam([], ANALYST);
    const card = await screen.findByRole("region", { name: "Skills" });
    await waitFor(() => expect(skillRows(card)).toEqual(["lens-projects", "nexus-bus", "lens-commands", "role-builder-backend", "security-review"]));
    fireEvent.click(within(card).getByRole("button", { name: "Show all 11" }));
    expect(skillRows(card)).toHaveLength(11);
    expect(within(card).getAllByRole("button", { name: "Show fewer" })).toHaveLength(2);
    fireEvent.click(within(card).getAllByRole("button", { name: "Show fewer" })[1]);
    expect(skillRows(card)).toHaveLength(5);

    fireEvent.change(screen.getByRole("searchbox", { name: "Filter skills and tools" }), { target: { value: "speak" } });
    expect(skillRows(card)).toEqual(["speak"]);
    fireEvent.change(screen.getByRole("searchbox", { name: "Filter skills and tools" }), { target: { value: "e" } });
    expect(skillRows(card)).toHaveLength(5);
    expect(within(card).getByRole("button", { name: /^Show \d+ more$/ })).toBeTruthy();
  });

  it("turns on the Hub tool a skill needs with one click via live MCP Hub (never agentConfig)", async () => {
    const writes: RoleAgentConfigSetScopeInput[] = [];
    const hubWrites: Array<{ op: "grant" | "revoke" | "reset"; agent: string; target?: string }> = [];
    renderTeam(writes, "a_s_7f3c2e91", undefined, { driver: fixtureTeamDriver(writes, false, hubWrites) });
    const warning = await screen.findByTestId("team-warning-mockup-review-playwright");
    fireEvent.click(within(warning).getByRole("button", { name: "Turn on" }));
    await waitFor(() => expect(hubWrites).toEqual([{ op: "grant", agent: "a_s_7f3c2e91", target: "playwright" }]));
    expect(writes).toEqual([]);
  });

  it("keeps a dependency warning visible when its skill is below the preview", async () => {
    const rolesState = { ...FIXTURE_ROLES_STATE, roles: { ...FIXTURE_ROLES_STATE.roles, pm: { skills: ["crit", "dataviz"], jobs: [] } } };
    renderTeam([], "a_s_7f3c2e91", "role", { rolesState });
    const card = await screen.findByRole("region", { name: "Skills" });
    await waitFor(() => expect(skillRows(card)).toHaveLength(5));
    expect(skillRows(card)).not.toContain("mockup-review");
    expect(within(card).getByTestId("team-warning-mockup-review-playwright")).toBeTruthy();
  });

  it("shows access from agent_access_summary, read-only", async () => {
    renderTeam([], ANALYST, "access");
    const folders = await screen.findByRole("region", { name: "Folders" });
    expect(within(folders).getByText("egregore-nexus")).toBeTruthy();
    expect(within(folders).getAllByText("Read & write")).toHaveLength(2);
    expect(within(folders).queryAllByRole("button")).toHaveLength(0);
    const perms = screen.getByRole("region", { name: "Permissions" });
    expect(within(perms).queryAllByRole("switch")).toHaveLength(0);
    expect(within(screen.getByTestId("team-permission-Network · sandboxed")).getByText("Off")).toBeTruthy();
    expect(screen.getByText(/Read only · Access reported for Journalist in Lens\./)).toBeTruthy();
  });

  it("says access is not available on an older backend", async () => {
    renderTeam([], ANALYST, "access", { driver: { ...fixtureTeamDriver(), readAgentAccessSummary: undefined } });
    expect(await screen.findByText("Access is not available yet.")).toBeTruthy();
  });

  it("scopes Team member role display and config refresh to per-project assignment and role definition changes", async () => {
    const writes: RoleAgentConfigSetScopeInput[] = [];
    const baseDriver = fixtureTeamDriver(writes);
    const readSpy = vi.spyOn(baseDriver, "readAgentConfig");

    // Reviewer has legacy fleet jobRole="builder-backend", but in this project is explicitly cleared (null)
    const clearedRolesState = {
      ...FIXTURE_ROLES_STATE,
      memberRoles: { [ANALYST]: null },
    };
    const { rerender } = render(
      <TeamView
        projectId={FIXTURE_PROJECT}
        projectName="Lens"
        projectIcon={Network}
        coverIndex={1}
        agents={FIXTURE_AGENTS}
        roles={readJobRoles()}
        rolesState={clearedRolesState}
        driver={baseDriver}
        tickets={fixtureTickets()}
        onSettings={() => undefined}
        initialAgentId={ANALYST}
        initialTab="role"
      />,
    );
    await waitFor(() => expect(readSpy.mock.calls.some(([a]) => a.agentId === ANALYST)).toBe(true));
    // Must not fall back to fleet jobRole ("builder-backend") when project assignment is explicitly null
    const analystCalls = () => readSpy.mock.calls.filter(([a]) => a.agentId === ANALYST).map(([a]) => a);
    expect(analystCalls()[0]).toMatchObject({
      project: FIXTURE_PROJECT,
      agentId: ANALYST,
    });
    expect(analystCalls()[0].role).toBeNull();
    expect(screen.getAllByText("No role").length).toBeGreaterThan(0);

    // Updating role definitions triggers a fresh effective config read
    const callsBefore = analystCalls().length;
    const renamedRoles = readJobRoles().map((r) => (r.id === "pm" ? { ...r, label: "Product Lead" } : r));
    rerender(
      <TeamView
        projectId={FIXTURE_PROJECT}
        projectName="Lens"
        projectIcon={Network}
        coverIndex={1}
        agents={FIXTURE_AGENTS}
        roles={renamedRoles}
        rolesState={{ ...FIXTURE_ROLES_STATE, memberRoles: { [ANALYST]: "pm" } }}
        driver={baseDriver}
        tickets={fixtureTickets()}
        onSettings={() => undefined}
        initialAgentId={ANALYST}
        initialTab="role"
      />,
    );
    await waitFor(() => expect(analystCalls().length).toBeGreaterThan(callsBefore));
    const lastCall = analystCalls()[analystCalls().length - 1];
    expect(lastCall).toMatchObject({ project: FIXTURE_PROJECT, agentId: ANALYST, role: "pm" });
    expect(screen.getByText("Product Lead")).toBeTruthy();
  });

  it("prunes stale cached memberRoles when readAgentConfig returns projectMembers without this project key", async () => {
    const { readProjectRoles, setProjectMemberRole, resetProjectRolesStoreForTest } = await import("@/ui/extensions/host");
    resetProjectRolesStoreForTest();
    setProjectMemberRole(FIXTURE_PROJECT, ANALYST, "reviewer");
    expect(readProjectRoles(FIXTURE_PROJECT).memberRoles).toEqual({ [ANALYST]: "reviewer" });

    const baseDriver = fixtureTeamDriver([]);
    const readOrig = baseDriver.readAgentConfig!.bind(baseDriver);
    const driver = {
      ...baseDriver,
      readAgentConfig: vi.fn(async (args) => {
        const res = await readOrig(args);
        return { ...res, projectMembers: {} };
      }),
    };

    renderTeam([], ANALYST, "role", { driver });
    await waitFor(() => expect(readProjectRoles(FIXTURE_PROJECT).memberRoles).toEqual({}));
  });

  it("shows plain role delivery limitations reported by the backend", async () => {
    const baseDriver = fixtureTeamDriver([]);
    const readOrig = baseDriver.readAgentConfig!.bind(baseDriver);
    const driver = {
      ...baseDriver,
      readAgentConfig: vi.fn(async (args) => {
        const res = await readOrig(args);
        return {
          ...res,
          effective: {
            ...res.effective,
            roleDelivery: {
              harness: "codex",
              mode: "headless",
              instructions: { support: "workaround" as const, mechanism: "AGENTS.md", survivesCompaction: true },
              skills: { support: "native" as const, mechanism: "skills", survivesCompaction: true },
              mcpTools: { support: "workaround" as const, mechanism: "hub", survivesCompaction: true },
              builtinTools: { support: "unsupported" as const, mechanism: "none", survivesCompaction: false },
              liveUpdateApplied: true,
              restartRequired: false,
              missingRoleSkills: ["missing-skill"],
              limitations: ["Codex cannot restrict built-in tools per role."],
            },
          },
        };
      }),
    };

    renderTeam([], ANALYST, "role", { driver });
    const notice = await screen.findByTestId("team-role-delivery-limits");
    expect(notice.textContent).toContain("Codex cannot restrict built-in tools per role.");
  });
});
