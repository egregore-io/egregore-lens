// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  addRoleJob,
  addRoleSkill,
  createRoleJob,
  readProjectJobRoles,
  readProjectRoles,
  resetJobRolesStoreForTest,
  resetProjectRolesStoreForTest,
  readJobRoles,
  type RoleAgentDriver,
} from "@/ui/extensions/host";
import type { ProjectSkillFile, RoleAgentConfigReadResult, TeamRulesFile } from "@/ui/extensions/host";
import { RolesView } from "./RolesView";
import type { RolesAgent } from "./RolesAgents";

const files = new Map<string, ProjectSkillFile>();
const bodies = new Map<string, string>();
let teamRulesFile: TeamRulesFile = {
  path: "/lens-home/team-rules.md",
  exists: false,
  body: "",
  sha256: "",
  mtime_ms: null,
  size: 0,
  default_body: "# Team Rules\nRead `/lens-home/team-brief.md`.\n",
};
let teamBriefFile: TeamRulesFile = {
  path: "/lens-home/team-brief.md",
  exists: true,
  body: "# Team Brief\nDefault brief text.\n",
  sha256: "sha-brief-default",
  mtime_ms: 1700000000000,
  size: 33,
  default_body: "# Team Brief\nDefault brief text.\n",
};

// Skill files & team rules reach the tab through the extension host (the Projects runtime
// port); only those reads and writes are replaced here.
vi.mock("@/ui/extensions/host", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/ui/extensions/host")>()),
  readTeamRulesFile: vi.fn(async () => teamRulesFile),
  saveTeamRulesFile: vi.fn(async (body: string, baseSha?: string | null) => {
    if (baseSha !== undefined && baseSha !== null && baseSha !== teamRulesFile.sha256) {
      throw new Error("team-rules.md changed on disk");
    }
    teamRulesFile = {
      ...teamRulesFile,
      path: "/lens-home/team-rules.md",
      exists: true,
      body,
      sha256: `sha-${body.length}`,
      mtime_ms: Date.now(),
      size: body.length,
    };
    return teamRulesFile;
  }),
  readTeamBriefFile: vi.fn(async () => teamBriefFile),
  saveTeamBriefFile: vi.fn(async (body: string, baseSha?: string | null) => {
    if (baseSha !== undefined && baseSha !== null && baseSha !== teamBriefFile.sha256) {
      throw new Error("team-brief.md changed on disk");
    }
    teamBriefFile = {
      ...teamBriefFile,
      path: "/lens-home/team-brief.md",
      exists: true,
      body,
      sha256: `sha-brief-${body.length}`,
      mtime_ms: Date.now(),
      size: body.length,
    };
    return teamBriefFile;
  }),
  readProjectSkillFile: vi.fn(async (project_id: string, name: string) =>
    files.get(name) ?? { project_id, name, path: `/p/${name}/SKILL.md`, exists: false, body: "", versions: [] }),
  readProjectSkillFileVersion: vi.fn(async (project_id: string, name: string, version_id: string) =>
    ({ project_id, name, version_id, body: bodies.get(version_id) ?? "" })),
  saveProjectSkillFile: vi.fn(async (project_id: string, name: string, body: string, base: string | null) => {
    const current = files.get(name);
    const seq = (current?.versions[0]?.seq ?? 0) + 1;
    if ((current?.versions[0]?.id ?? null) !== base) throw new Error("stale");
    const id = `v${seq}`;
    bodies.set(id, body);
    const next: ProjectSkillFile = {
      project_id, name, path: `/p/${name}/SKILL.md`, exists: true, body,
      versions: [{ id, seq, at: Date.now(), by: "host", size: body.length }, ...(current?.versions ?? [])],
    };
    files.set(name, next);
    return next;
  }),
}));

const P = "lens";
const GW = "http://127.0.0.1:7777";

const AGENTS: RolesAgent[] = [
  { agentId: "a-triage", name: "triage", gatewayUrl: GW, jobRole: "pm", activity: "idle", online: true },
  { agentId: "a-scribe", name: "scribe", gatewayUrl: GW, jobRole: "builder-ui", activity: "working", online: true },
  { agentId: "a-planner", name: "Planner", gatewayUrl: null, jobRole: null, activity: null, online: true },
];

function makeDriver(): RoleAgentDriver & { setJobRole: ReturnType<typeof vi.fn>; sendNote: ReturnType<typeof vi.fn> } {
  return {
    setJobRole: vi.fn(async () => undefined),
    sendNote: vi.fn(async () => ({ status: "accepted" as const })),
    listSkills: vi.fn(async () => [
      { name: "code-review", description: "Review a diff" },
      { name: "board-pm", description: "Keep the board current" },
      { name: "nexus-bus", description: "Read and send on the bus" },
    ]),
    listProjectJobs: vi.fn(async () => [
      { name: "recorder-disk-check", kind: "routine" as const, when: "weekly", summary: "Check recordings", target: "triage" },
      { name: "nightly-build", kind: "routine" as const, when: "daily 02:00", summary: "Build", target: null },
    ]),
  };
}

function renderView(driver: RoleAgentDriver | null = makeDriver(), agents = AGENTS) {
  return render(<RolesView projectId={P} projectName="Lens" agents={agents} driver={driver} by="Host" />);
}

function nav() {
  return screen.getByRole("navigation", { name: "Roles" });
}

describe("Roles tab", () => {
  beforeEach(() => {
    window.localStorage.clear();
    resetJobRolesStoreForTest();
    resetProjectRolesStoreForTest();
    files.clear();
    bodies.clear();
    teamRulesFile = {
      path: "/lens-home/team-rules.md",
      exists: false,
      body: "",
      sha256: "",
      mtime_ms: null,
      size: 0,
      default_body: "# Team Rules\nRead `/lens-home/team-brief.md`.\n",
    };
    teamBriefFile = {
      path: "/lens-home/team-brief.md",
      exists: true,
      body: "# Team Brief\nDefault brief text.\n",
      sha256: "sha-brief-default",
      mtime_ms: 1700000000000,
      size: 33,
      default_body: "# Team Brief\nDefault brief text.\n",
    };
  });
  afterEach(() => {
    cleanup();
    window.localStorage.clear();
  });

  it("lists Base skill, Agents and the nine roles, with holder counts (R-001)", async () => {
    renderView();
    const list = nav();
    expect(within(list).getByRole("button", { name: /Base skill\s*3/ })).toBeTruthy();
    expect(within(list).getByRole("button", { name: /Agents\s*1 no role/ })).toBeTruthy();
    for (const role of readJobRoles()) expect(within(list).getByRole("button", { name: new RegExp(`^${role.label}`) })).toBeTruthy();
    expect(within(list).getByRole("button", { name: /^PM\s*1$/ })).toBeTruthy();
    await screen.findByText(/lens-projects\/SKILL.md/, { selector: "span" });
  });

  it("an agent with no role is sent the base skill only, as one Load skills line (R-012, R-014)", async () => {
    renderView();
    const line = screen.getByTestId("roles-boot-line");
    expect(line.textContent).toBe("Load skills: lens-projects, nexus-bus, lens-commands");
    await screen.findByText(/not saved yet/);
  });

  it("the base skill file is read, edited and saved as a version with a red/green diff (R-007, R-011)", async () => {
    renderView();
    await screen.findByText(/not saved yet/);
    fireEvent.click(screen.getByRole("tab", { name: "Edit" }));
    const editor = screen.getByLabelText("Edit lens-projects/SKILL.md") as HTMLTextAreaElement;
    expect(editor.value).toMatch(/^---\nname: lens-projects/);
    fireEvent.change(editor, { target: { value: "first\nkeep\n" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    const updated = await screen.findByRole("button", { name: /updated .* by host/ });
    fireEvent.click(screen.getByRole("tab", { name: "Edit" }));
    fireEvent.change(screen.getByLabelText("Edit lens-projects/SKILL.md"), { target: { value: "second\nkeep\n" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(files.get("lens-projects")?.versions).toHaveLength(2));
    fireEvent.click(updated);
    const strip = await screen.findByRole("tablist", { name: "Versions" });
    expect(within(strip).getAllByRole("tab").map((t) => t.textContent)).toEqual([
      expect.stringMatching(/^v2/),
      expect.stringMatching(/^v1/),
    ]);
    const diff = await screen.findByLabelText("Changes in this version");
    const lines = [...diff.querySelectorAll("[data-kind]")].map((el) => `${el.getAttribute("data-kind")}:${el.textContent}`);
    expect(lines).toEqual(["del:- first", "add:+ second", "same:  keep", "same:  "]);
  });

  it("adds and removes skills every agent preloads, from the skill library (R-008)", async () => {
    renderView();
    fireEvent.click(await screen.findByRole("button", { name: "Add skill" }));
    const pop = await screen.findByLabelText("Preload a skill");
    await within(pop).findByText("code-review");
    expect(within(pop).queryByText("nexus-bus")).toBeNull();
    fireEvent.click(within(pop).getByText("code-review"));
    expect(readProjectRoles(P).baseSkills).toEqual(["nexus-bus", "lens-commands", "code-review"]);
    fireEvent.click(screen.getByRole("button", { name: "Stop preloading nexus-bus" }));
    expect(readProjectRoles(P).baseSkills).toEqual(["lens-commands", "code-review"]);
    expect(screen.getByTestId("roles-boot-line").textContent).toBe("Load skills: lens-projects, lens-commands, code-review");
  });

  it("a role page: role file locked, per-project skills, boot line, holders (R-009, R-010)", async () => {
    renderView();
    fireEvent.click(within(nav()).getByRole("button", { name: /^PM/ }));
    expect(screen.getByRole("heading", { level: 1 }).textContent).toContain("PM");
    expect(screen.getByText("A role never limits what an agent can do. It only preloads these skills.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Add skill" }));
    fireEvent.click(await within(await screen.findByLabelText("Preload a skill")).findByText("board-pm"));
    expect(readProjectRoles(P).roles.pm.skills).toEqual(["board-pm"]);
    expect(screen.getByTestId("roles-boot-line").textContent).toBe(
      "Load skills: lens-projects, nexus-bus, lens-commands, role-pm, board-pm",
    );
    expect(screen.getByLabelText("Skills this role preloads in Lens").textContent).toContain("role-pm");
    expect(await screen.findByText("role-pm/SKILL.md")).toBeTruthy();
    expect(screen.getByText("triage", { selector: ".lens-roles-who-agent" })).toBeTruthy();
  });

  it("adds a role, renames it in place, changes icon and colour, deletes it and resets (R-002 to R-006)", async () => {
    const driver = makeDriver();
    renderView(driver);
    fireEvent.click(screen.getByRole("button", { name: "Add a role" }));
    const input = (await screen.findByLabelText("Role name")) as HTMLInputElement;
    expect(input.value).toBe("New role");
    fireEvent.change(input, { target: { value: "Scribe" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(readProjectJobRoles(P).map((r) => r.label)).toContain("Scribe");
    // creating a role in project P must not leak into project B or global defaults.
    expect(readProjectJobRoles("other-project").map((r) => r.label)).not.toContain("Scribe");
    expect(readJobRoles().map((r) => r.label)).not.toContain("Scribe");
    const scribe = readProjectJobRoles(P).find((r) => r.label === "Scribe")!;
    fireEvent.click(screen.getByRole("button", { name: "Change Scribe's icon and colour" }));
    fireEvent.click(await screen.findByRole("button", { name: "Blue colour" }));
    fireEvent.click(screen.getByRole("button", { name: "Wrench icon" }));
    expect(readProjectJobRoles(P).find((r) => r.id === scribe.id)).toMatchObject({ color: "blue", icon: "wrench" });

    // Renaming keeps the id and preserves project setup without affecting other projects.
    addRoleSkill(P, "pm", "board-pm");
    fireEvent.click(within(nav()).getByRole("button", { name: /^PM/ }));
    fireEvent.click(screen.getByRole("button", { name: "Rename PM" }));
    const rename = screen.getByLabelText("Role name");
    fireEvent.change(rename, { target: { value: "Lead" } });
    fireEvent.keyDown(rename, { key: "Enter" });
    expect(readProjectJobRoles(P).find((r) => r.id === "pm")?.label).toBe("Lead");
    expect(readProjectJobRoles("other-project").find((r) => r.id === "pm")?.label).toBe("PM");
    expect(readProjectRoles(P).roles.pm?.skills).toEqual(["board-pm"]);

    // Deleting a held role leaves its agents with no role in project P while leaving project B intact.
    fireEvent.click(screen.getByRole("button", { name: /Delete/ }));
    await screen.findByText("Deleted Lead. triage now has no role.");
    expect(driver.setJobRole).toHaveBeenCalledWith(
      { agentId: "a-triage", name: "triage", gatewayUrl: GW },
      null,
      { expected: "pm", projectId: P, expectedMemberPresent: false },
    );
    expect(driver.sendNote).not.toHaveBeenCalled();
    expect(readProjectJobRoles(P).some((r) => r.id === "pm")).toBe(false);
    expect(readProjectJobRoles("other-project").some((r) => r.id === "pm")).toBe(true);
    expect(readProjectRoles(P).roles.pm?.skills).toEqual(["board-pm"]);

    fireEvent.click(screen.getByRole("button", { name: "Reset to the nine defaults" }));
    expect(readProjectJobRoles(P).map((r) => r.id)).toEqual([
      "pm", "designer", "builder-backend", "builder-ui", "reviewer", "evaluator", "integrator", "researcher", "assistant",
    ]);
  });

  it("role jobs: add from Jobs, create one, each/one agent, remove keeps it in Jobs (R-020 to R-022, R-027)", async () => {
    renderView();
    fireEvent.click(within(nav()).getByRole("button", { name: /^Reviewer/ }));
    expect(screen.getByText("This role brings no jobs.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Add job" }));
    const pop = await screen.findByLabelText("Add from Jobs");
    fireEvent.click(await within(pop).findByText("nightly-build"));
    expect(readProjectRoles(P).roles.reviewer.jobs).toEqual([{ name: "nightly-build", run: "each" }]);

    fireEvent.click(screen.getByRole("button", { name: "Add job" }));
    fireEvent.click(await screen.findByText("Create a job…"));
    fireEvent.change(screen.getByLabelText("Job name"), { target: { value: "Review requested" } });
    fireEvent.click(screen.getByRole("radio", { name: "Notice" }));
    fireEvent.change(screen.getByLabelText("Trigger"), { target: { value: "when a card enters In Review" } });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    expect(readProjectRoles(P).roles.reviewer.jobs.map((j) => j.name)).toEqual(["nightly-build", "review-requested"]);

    const rows = screen.getByLabelText("Jobs this role brings in Lens");
    expect(within(rows).getByText("when a card enters In Review")).toBeTruthy();
    const who = within(rows).getByRole("group", { name: "Who runs review-requested" });
    expect(within(who).getByRole("button", { name: "Each agent" }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(within(who).getByRole("button", { name: "One agent" }));
    expect(readProjectRoles(P).roles.reviewer.jobs[1].run).toBe("one");

    fireEvent.click(within(rows).getByRole("button", { name: "Stop bringing review-requested" }));
    expect(readProjectRoles(P).roles.reviewer.jobs.map((j) => j.name)).toEqual(["nightly-build"]);
    expect(readProjectRoles(P).jobs.map((j) => j.name)).toContain("review-requested");
  });

  it("agents list: each agent's role, exactly what it loads, role jobs and own jobs (R-013, R-024, R-026)", async () => {
    addRoleSkill(P, "pm", "board-pm");
    createRoleJob(P, "pm", { name: "check-reviews", kind: "routine", when: "every hour" });
    addRoleJob(P, "pm", "nightly-build");
    act(() => undefined);
    renderView();
    fireEvent.click(within(nav()).getByRole("button", { name: /^Agents/ }));
    const coordinator = screen.getByTestId("roles-agent-a-triage");
    expect(within(coordinator).getByLabelText("triage loads").textContent).toBe(
      "lens-projects · nexus-bus · lens-commands · role-pm · board-pm",
    );
    await waitFor(() => expect(within(coordinator).getByLabelText("triage jobs").textContent).toContain("recorder-disk-check · own"));
    expect(within(coordinator).getByLabelText("triage jobs").textContent).toContain("check-reviews");
    const scribeAgent = screen.getByTestId("roles-agent-a-planner");
    expect(within(scribeAgent).getByLabelText("Planner loads").textContent).toBe("lens-projects · nexus-bus · lens-commands");
    expect(within(scribeAgent).getByRole("button", { name: "Role for Planner: No role" })).toBeTruthy();
  });

  it("switching a role confirms skills and jobs, sends one note, records the change (R-015 to R-017, R-023, R-025)", async () => {
    addRoleSkill(P, "pm", "board-pm");
    addRoleSkill(P, "reviewer", "code-review");
    createRoleJob(P, "pm", { name: "check-reviews", kind: "routine", when: "every hour" });
    createRoleJob(P, "reviewer", { name: "review-requested", kind: "notice", when: "when a card enters In Review" });
    const driver = makeDriver();
    renderView(driver);
    fireEvent.click(within(nav()).getByRole("button", { name: /^Agents/ }));
    await waitFor(() => expect(driver.listProjectJobs).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: "Role for triage: PM" }));
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /Reviewer/ }));
    const dialog = await screen.findByRole("dialog", { name: "triage: PM → Reviewer" });
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(within(dialog).getByRole("heading", { name: "triage: PM → Reviewer" })).toBeTruthy();
    expect(within(dialog).getByText("Nothing triage can do changes. Only what is loaded for it.")).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: "Cancel" })).toBeTruthy();
    const skills = within(dialog).getByRole("list", { name: "Skills" });
    const marks = [...skills.querySelectorAll("li")].map((li) => li.textContent);
    expect(marks).toEqual(["−role-pm", "−board-pm", "+role-reviewer", "+code-review", "=lens-projects", "=nexus-bus", "=lens-commands"]);
    const jobs = [...within(dialog).getByRole("list", { name: "Jobs" }).querySelectorAll("li")].map((li) => li.textContent);
    expect(jobs).toEqual([
      "−check-reviewsevery hour",
      "+review-requestedwhen a card enters In Review",
      "=recorder-disk-checkown job, stays",
    ]);
    expect(within(dialog).getByTestId("roles-switch-note").textContent).toBe(
      "You're now Reviewer. Load skills: lens-projects, nexus-bus, lens-commands, role-reviewer, code-review",
    );
    expect(within(dialog).getByText("triage is idle. The note arrives now.")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Switch role" }));
    await screen.findByText("triage is now Reviewer.");
    expect(driver.setJobRole).toHaveBeenCalledTimes(1);
    expect(driver.setJobRole).toHaveBeenCalledWith(
      { agentId: "a-triage", name: "triage", gatewayUrl: GW },
      "reviewer",
      { expected: "pm", projectId: "lens", expectedMemberPresent: false },
    );
    expect(driver.sendNote.mock.calls[0][0]).toEqual({ agentId: "a-triage", name: "triage", gatewayUrl: GW });
    expect(driver.sendNote).toHaveBeenCalledTimes(1);
    const recent = screen.getByLabelText("Recent role changes");
    expect(within(recent).getByText("triage: PM → Reviewer")).toBeTruthy();
    expect(recent.textContent).toContain("by Host");
  });

  it("a working agent gets the note after its turn; without the Nexus plugin nothing can be switched", async () => {
    renderView(null);
    fireEvent.click(within(nav()).getByRole("button", { name: /^Agents/ }));
    fireEvent.click(screen.getByRole("button", { name: "Role for scribe: Builder UI" }));
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /No role/ }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("scribe is working. The note arrives after its current turn.")).toBeTruthy();
    expect(within(dialog).getByTestId("roles-switch-note").textContent).toBe(
      "You no longer have a role. Load skills: lens-projects, nexus-bus, lens-commands",
    );
    expect((within(dialog).getByRole("button", { name: "Switch role" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("an unconfirmed note is not undone; the operator is told and the change says so", async () => {
    const driver = makeDriver();
    driver.sendNote.mockResolvedValue({ status: "unknown", reason: "no receipt" });
    renderView(driver);
    fireEvent.click(within(nav()).getByRole("button", { name: /^Agents/ }));
    fireEvent.click(screen.getByRole("button", { name: "Role for triage: PM" }));
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /Reviewer/ }));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Switch role" }));
    const status = await screen.findByRole("status");
    expect(status.textContent).toMatch(/triage is now Reviewer\. .*could not confirm the note .*It may have arrived/);
    expect(driver.setJobRole).toHaveBeenCalledTimes(1);
    expect(screen.getByLabelText("Recent role changes").textContent).toContain("note not confirmed");
  });

  it("the switch is a centred modal over the Agents page; Cancel and Escape close it without a change", async () => {
    const driver = makeDriver();
    const { container } = renderView(driver);
    fireEvent.click(within(nav()).getByRole("button", { name: /^Agents/ }));
    fireEvent.click(screen.getByRole("button", { name: "Role for triage: PM" }));
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /Reviewer/ }));
    const dialog = await screen.findByRole("dialog", { name: "triage: PM → Reviewer" });
    // Portalled out of the Agents page onto a dimmed backdrop.
    expect(container.contains(dialog)).toBe(false);
    expect(dialog.parentElement?.classList.contains("lens-roles-dialog-backdrop")).toBe(true);
    expect(dialog.classList.contains("lens-roles-dialog")).toBe(true);
    // The Agents page stays rendered behind it.
    expect(screen.getByRole("list", { name: "Agents" })).toBeTruthy();
    // Skills, Jobs and the note scroll in the body; Cancel and Switch sit in the footer that never scrolls.
    const body = dialog.querySelector(".lens-dialog-frame-body") as HTMLElement;
    const foot = dialog.querySelector(".lens-dialog-frame-foot") as HTMLElement;
    expect(within(body).getByRole("list", { name: "Skills" })).toBeTruthy();
    expect(within(foot).getByRole("button", { name: "Cancel" })).toBeTruthy();
    expect(within(foot).getByRole("button", { name: "Switch role" })).toBeTruthy();
    // Switch role is the primary action; Cancel stays quiet, so the two never look alike.
    expect(within(foot).getByRole("button", { name: "Switch role" }).getAttribute("data-lens-variant")).toBe("primary");
    expect(within(foot).getByRole("button", { name: "Cancel" }).getAttribute("data-lens-variant")).toBe("quiet");

    fireEvent.click(within(foot).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    fireEvent.click(screen.getByRole("button", { name: "Role for triage: PM" }));
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /Reviewer/ }));
    const again = await screen.findByRole("dialog", { name: "triage: PM → Reviewer" });
    fireEvent.keyDown(within(again).getByRole("button", { name: "Cancel" }), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(driver.setJobRole).not.toHaveBeenCalled();
    expect(driver.sendNote).not.toHaveBeenCalled();
  });

  it("an agent whose project link names no Gateway cannot be switched", async () => {
    renderView();
    fireEvent.click(within(nav()).getByRole("button", { name: /^Agents/ }));
    fireEvent.click(screen.getByRole("button", { name: "Role for Planner: No role" }));
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /Reviewer/ }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/Planner's project link names no Gateway/)).toBeTruthy();
    expect((within(dialog).getByRole("button", { name: "Switch role" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("edits global single-copy team-rules.md with explicit next-boot notice (D-115)", async () => {
    renderView();
    fireEvent.click(within(nav()).getByRole("button", { name: /Team rules/ }));
    expect(screen.getByRole("heading", { level: 1 }).textContent).toContain("Team rules");
    expect((await screen.findByTestId("team-rules-disk-path")).textContent).toContain("/lens-home/team-rules.md");
    expect(screen.getByText(/Changes load on the agent's next boot/i)).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: "Edit" }));
    const editor = screen.getByLabelText("Edit team-rules.md") as HTMLTextAreaElement;
    fireEvent.change(editor, { target: { value: "# Team Rules\nAlways run RCA first.\n" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(teamRulesFile.exists).toBe(true));
    expect(teamRulesFile.body).toBe("# Team Rules\nAlways run RCA first.\n");

    // Switch to team-brief.md, edit it, and restore the bundled Lens default.
    fireEvent.click(screen.getByRole("button", { name: "team-brief.md" }));
    expect((await screen.findByTestId("team-brief-disk-path")).textContent).toContain("/lens-home/team-brief.md");
    fireEvent.click(screen.getByRole("tab", { name: "Edit" }));
    const briefEditor = screen.getByLabelText("Edit team-brief.md") as HTMLTextAreaElement;
    fireEvent.change(briefEditor, { target: { value: "# Team Brief\nEdited brief.\n" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(teamBriefFile.body).toBe("# Team Brief\nEdited brief.\n"));

    fireEvent.click(await screen.findByRole("button", { name: "Restore default" }));
    expect((screen.getByLabelText("Edit team-brief.md") as HTMLTextAreaElement).value).toBe(
      "# Team Brief\nDefault brief text.\n",
    );
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(teamBriefFile.body).toBe("# Team Brief\nDefault brief text.\n"));
  });

  it("preserves dirty drafts across rules-to-brief-to-rules switches and guards late saves by edit revision", async () => {
    const host = await import("@/ui/extensions/host");
    let resolveRulesSave: ((file: TeamRulesFile) => void) | null = null;
    vi.mocked(host.saveTeamRulesFile).mockImplementationOnce(
      () =>
        new Promise<TeamRulesFile>((resolve) => {
          resolveRulesSave = resolve;
        }),
    );

    renderView();
    fireEvent.click(within(nav()).getByRole("button", { name: /Team rules/ }));
    await screen.findByTestId("team-rules-disk-path");

    // 1. Edit team-rules.md, switch to team-brief.md, switch back -> unsaved draft stays intact.
    fireEvent.click(screen.getByRole("tab", { name: "Edit" }));
    const rulesEditor = screen.getByLabelText("Edit team-rules.md") as HTMLTextAreaElement;
    fireEvent.change(rulesEditor, { target: { value: "# Team Rules\nFirst draft\n" } });

    fireEvent.click(screen.getByRole("button", { name: "team-brief.md" }));
    await screen.findByTestId("team-brief-disk-path");
    fireEvent.click(screen.getByRole("button", { name: "team-rules.md" }));
    expect((screen.getByLabelText("Edit team-rules.md") as HTMLTextAreaElement).value).toBe(
      "# Team Rules\nFirst draft\n",
    );

    // 2. Start saving First draft, type Second draft while save is in flight, resolve First -> Second draft stays!
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(resolveRulesSave).not.toBeNull());
    fireEvent.change(screen.getByLabelText("Edit team-rules.md"), {
      target: { value: "# Team Rules\nSecond draft\n" },
    });
    const savedFirst: TeamRulesFile = {
      ...teamRulesFile,
      exists: true,
      body: "# Team Rules\nFirst draft\n",
      sha256: "sha-first",
      mtime_ms: Date.now(),
      size: 25,
    };
    teamRulesFile = savedFirst;
    resolveRulesSave!(savedFirst);

    await waitFor(() => expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(false));
    expect((screen.getByLabelText("Edit team-rules.md") as HTMLTextAreaElement).value).toBe(
      "# Team Rules\nSecond draft\n",
    );
  });

  it("shows read-only role tool requirements and routes per-agent grants to live MCP Hub while saving standing instructions addendum (D-116)", async () => {
    const scopes: Record<string, { hubGrants?: Record<string, "allow" | "deny">; instructions?: string }> = {
      "role:pm": { hubGrants: { memory: "allow" } },
    };
    const liveOverrides: Array<{ agentId: string; target: string; effect: "allow" | "deny"; updatedAt: number; updatedBy: string }> = [
      { agentId: "a-triage", target: "memory", effect: "allow", updatedAt: 1, updatedBy: "host" },
    ];
    const grantMcpAccess = vi.fn(async ({ agent, target }: { agent: string; target: string }) => {
      liveOverrides.push({ agentId: agent, target, effect: "allow", updatedAt: 2, updatedBy: "host" });
      return { revision: 2, changed: true };
    });
    const revokeMcpAccess = vi.fn(async () => ({ revision: 2, changed: true }));
    const resetMcpAccess = vi.fn(async () => ({ revision: 2, removedCount: 1 }));
    const driver: RoleAgentDriver = {
      ...makeDriver(),
      readMcpGrantsEffective: vi.fn(async (agentId: string) => ({
        revision: 1,
        agentId,
        origin: "local",
        defaultPolicy: "deny_all",
        overrides: liveOverrides.filter((o) => o.agentId === agentId),
        providers: [
          {
            providerId: "memory",
            displayName: "Memory",
            online: true,
            allowed: true,
            effect: "allow" as const,
            reason: "Explicit allow",
            matchedTarget: "memory",
            isOverride: true,
            globalEnabled: true,
            blockedBy: null,
            canGrantForAgent: true,
            tools: [],
          },
        ],
      })),
      grantMcpAccess,
      revokeMcpAccess,
      resetMcpAccess,
      readAgentConfig: vi.fn(async ({ role, agentId }): Promise<RoleAgentConfigReadResult> => {
        const merged: Record<string, { source: string; effect: "allow" | "deny"; overridden: boolean }> = {};
        if (role && scopes[`role:${role}`]?.hubGrants) {
          for (const [k, v] of Object.entries(scopes[`role:${role}`].hubGrants ?? {})) {
            merged[k] = { source: `role:${role}`, effect: v, overridden: false };
          }
        }
        return {
          version: 2,
          multiGroupMode: false,
          groups: {},
          agentGroups: {},
          scopes,
          effective: {
            harness: "claude",
            cascade: ["defaults", `project:${P}`, ...(role ? [`role:${role}`] : []), ...(agentId ? [`agent:${agentId}`] : [])],
            roleId: role ?? null,
            projectId: P,
            launchConfig: null,
            provenance: {
              hubGrants: merged,
              instructions: {
                sources: [
                  { tier: "team_rules", bytes: 42, sha256: "aaa" },
                  ...(role ? [{ tier: "role", bytes: 20, sha256: "bbb" }] : []),
                ],
              },
            },
          },
        };
      }),
      setAgentConfigScope: vi.fn(async ({ scope, instructions, clearInstructions }) => {
        const cur = scopes[scope] ?? {};
        scopes[scope] = {
          ...cur,
          ...(clearInstructions ? { instructions: undefined } : instructions !== undefined ? { instructions: instructions ?? undefined } : {}),
        };
        return { ok: true };
      }),
    };

    renderView(driver);
    fireEvent.click(within(nav()).getByRole("button", { name: /^PM/ }));
    expect(await screen.findByText(/Bundled loosely for convenience, not shackles/i)).toBeTruthy();
    // Role layer displays read-only requirements only (no hubGrants write controls).
    const roleReqs = await screen.findByRole("list", { name: "Default MCP & Hub tools requirements" });
    expect(within(roleReqs).getByText("memory")).toBeTruthy();
    expect(screen.queryByLabelText("MCP tool or provider for role:pm")).toBeNull();

    // Per-agent overrides write grants directly to live MCP Hub and addendum to agentConfig.
    fireEvent.click(within(nav()).getByRole("button", { name: /^Agents/ }));
    fireEvent.click(screen.getByRole("button", { name: "Overrides for triage" }));
    const panel = await screen.findByTestId("roles-agent-overrides-a-triage");
    expect(await within(panel).findByText("memory")).toBeTruthy();
    fireEvent.change(within(panel).getByLabelText("MCP tool or provider for agent:a-triage"), {
      target: { value: "playwright" },
    });
    fireEvent.click(within(panel).getByRole("button", { name: /Add grant/i }));
    await waitFor(() =>
      expect(grantMcpAccess).toHaveBeenCalledWith({
        agent: "a-triage",
        target: "playwright",
        expectedRevision: 1,
      }),
    );

    fireEvent.change(within(panel).getByLabelText("Standing instructions addendum for agent:a-triage"), {
      target: { value: "Extra PM checklist for triage." },
    });
    fireEvent.click(within(panel).getByRole("button", { name: "Save addendum" }));
    await waitFor(() => expect(scopes["agent:a-triage"]?.instructions).toBe("Extra PM checklist for triage."));
    for (const [call] of (driver.setAgentConfigScope as ReturnType<typeof vi.fn>).mock.calls) {
      expect(call.hubGrants).toBeUndefined();
    }
  });

  it("hydrates authoritative agent_config.projectMembers on Roles mount so switching uses accurate expectedMemberPresent", async () => {
    const baseDriver = makeDriver();
    const driver = {
      ...baseDriver,
      readAgentConfig: vi.fn(async () => ({
        harness: "claude",
        scopes: {},
        projectMembers: {
          lens: {
            "a-triage": { roleId: "reviewer" },
          },
        },
        effective: {
          skills: {},
          mcpServers: {},
          hubGrants: {},
          settings: {},
          provenance: { skills: {}, mcpServers: {}, hubGrants: {}, settings: {} },
        },
      })) as unknown as RoleAgentDriver["readAgentConfig"],
    };

    renderView(driver);
    // Open Agents tab: manager's fleet jobRole is "pm", but authoritative projectMembers says "reviewer" (present=true)
    fireEvent.click(within(nav()).getByRole("button", { name: /^Agents/ }));
    const roleBtn = await screen.findByRole("button", { name: "Role for triage: Reviewer" });
    fireEvent.click(roleBtn);
    const menu = await screen.findByRole("menu");
    const items = within(menu).getAllByRole("menuitemradio");
    expect(items.length).toBeGreaterThanOrEqual(2);
    fireEvent.keyDown(menu, { key: "Home" });
    expect(document.activeElement).toBe(items[0]);
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(document.activeElement).toBe(items[1]);
    fireEvent.keyDown(menu, { key: "End" });
    expect(document.activeElement).toBe(items[items.length - 1]);
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /Builder backend/ }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Switch role" }));
    await screen.findByText("triage is now Builder backend.");
    expect(driver.setJobRole).toHaveBeenCalledWith(
      { agentId: "a-triage", name: "triage", gatewayUrl: GW },
      "builder-backend",
      { expected: "reviewer", projectId: "lens", expectedMemberPresent: true },
    );
  });
});
