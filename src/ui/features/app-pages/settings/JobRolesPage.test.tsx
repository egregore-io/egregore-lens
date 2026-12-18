// @vitest-environment jsdom
// T-1768 (Unified Settings v9): Settings > Job roles is project-scoped. The
// editor reads and writes only the project the host Project picker chose.
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProjectJobRolesPage } from "./JobRolesPage";
import {
  clearSettingsContributionsForTest,
  getSettingsContributionById,
  getSettingsContributionByPageId,
} from "./settingsContribution";
import {
  nativeSettingsRenderers,
  registerNativeSettingsContributions,
} from "./nativeSettingsContributions";
import {
  DEFAULT_JOB_ROLES,
  readJobRoles,
  readProjectJobRoles,
  resetJobRolesStoreForTest,
  resolveProjectJobRole,
} from "@/stores/workbench/appChrome/jobRolesSettings";
import {
  flushProjectRolesSavesForTest,
  readProjectRoles,
  registerProjectRolesPersistence,
  resetProjectRolesStoreForTest,
  resolveEffectiveProjectMemberRole,
  setProjectMemberRole,
  type ProjectRolesPersistenceDoc,
  type ProjectRolesState,
} from "@/stores/roles/projectRoles";

/** In-memory roles.json per project; `read` records which projects loaded. */
function memoryDisk(seed: Record<string, Partial<ProjectRolesPersistenceDoc>> = {}) {
  const docs = new Map<string, ProjectRolesPersistenceDoc>();
  const blank = (): ProjectRolesPersistenceDoc => ({
    exists: false,
    revision: 0,
    baseSkills: ["nexus-bus", "lens-commands"],
    roles: {},
    jobs: [],
    changes: [],
  });
  for (const [id, doc] of Object.entries(seed)) {
    docs.set(id, { ...blank(), exists: true, revision: 1, definitionsMigrated: true, ...doc });
  }
  const write = async (projectId: string, state: ProjectRolesState) => {
    const prev = docs.get(projectId);
    const doc: ProjectRolesPersistenceDoc = {
      exists: true,
      revision: (prev?.revision ?? 0) + 1,
      definitionsMigrated: true,
      baseSkills: [...state.baseSkills],
      definitions: state.definitions ? [...state.definitions] : prev?.definitions ?? [...DEFAULT_JOB_ROLES],
      retiredRoleIds: [...(state.retiredRoleIds ?? prev?.retiredRoleIds ?? [])],
      retiredDefinitions: [...(state.retiredDefinitions ?? prev?.retiredDefinitions ?? [])],
      ...(state.memberRoles ? { memberRoles: { ...state.memberRoles } } : {}),
      roles: { ...state.roles },
      jobs: [...state.jobs],
      changes: [...state.changes],
    };
    docs.set(projectId, doc);
    return doc;
  };
  const read = vi.fn(async (projectId: string) => docs.get(projectId) ?? blank());
  const unregister = registerProjectRolesPersistence({ read, save: write, importLegacy: write });
  return { docs, read, unregister };
}

const labels = (projectId: string) => readProjectJobRoles(projectId).map((role) => role.label);

async function renderProject(projectId: string) {
  const view = render(<ProjectJobRolesPage projectId={projectId} />);
  await screen.findByLabelText("New job role name");
  return view;
}

describe("ProjectJobRolesPage", () => {
  let disk: ReturnType<typeof memoryDisk>;

  beforeEach(() => {
    window.localStorage.clear();
    resetJobRolesStoreForTest();
    resetProjectRolesStoreForTest();
    clearSettingsContributionsForTest();
    disk = memoryDisk({
      a: { definitions: [...DEFAULT_JOB_ROLES] },
      b: { definitions: [...DEFAULT_JOB_ROLES] },
    });
  });

  afterEach(() => {
    cleanup();
    disk.unregister();
    window.localStorage.clear();
    resetJobRolesStoreForTest();
    resetProjectRolesStoreForTest();
    clearSettingsContributionsForTest();
  });

  it("registers a project-scoped Job roles page and no global one", () => {
    registerNativeSettingsContributions();
    expect(getSettingsContributionById("core.job-roles")).toBeNull();
    expect(getSettingsContributionByPageId("job-roles")).toBeNull();
    expect(getSettingsContributionById("core.project-job-roles")).toMatchObject({
      owner: "core",
      title: "Job roles",
      scope: "project",
      route: { pageId: "project-job-roles" },
      rail: { label: "Job roles", icon: "job-roles" },
      render: { componentId: "project-job-roles" },
      sections: [{ key: "roles", title: "Role library" }],
    });
    expect(nativeSettingsRenderers).not.toHaveProperty("job-roles");
    expect(nativeSettingsRenderers).toHaveProperty("project-job-roles", ProjectJobRolesPage);
  });

  it("asks for a project when none is picked, and loads nothing", () => {
    render(<ProjectJobRolesPage />);
    expect(screen.getByText(/Choose a project to see and edit its job roles/)).toBeTruthy();
    expect(disk.read).not.toHaveBeenCalled();
  });

  it("hydrates only the picked project before editing", async () => {
    render(<ProjectJobRolesPage projectId="a" />);
    expect(screen.getByRole("status").textContent).toMatch(/Loading this project/);
    await screen.findByLabelText("New job role name");
    expect(disk.read.mock.calls.map(([id]) => id)).toEqual(["a"]);
    for (const role of DEFAULT_JOB_ROLES) {
      expect(screen.getByTestId(`job-role-row-${role.id}`).getAttribute("data-settings-row")).toBe(
        `role-${role.id}`,
      );
    }
    expect(screen.getByText("9 roles")).toBeTruthy();
    expect(document.querySelector('[data-settings-row="roles"]')).toBeTruthy();
    expect(document.querySelector('[data-settings-row="add-role"]')).toBeTruthy();
    expect(document.querySelector('[data-settings-row="reset-defaults"]')).toBeTruthy();
  });

  it("add, rename, restyle, delete, undo and reset write to this project only", async () => {
    await renderProject("a");

    // Add with validation.
    const input = screen.getByLabelText("New job role name");
    const addButton = screen.getByRole("button", { name: /add role/i });
    fireEvent.click(addButton);
    expect(screen.getByRole("alert").textContent).toMatch(/empty/i);
    fireEvent.change(input, { target: { value: "pm" } });
    fireEvent.click(addButton);
    expect(screen.getByRole("alert").textContent).toMatch(/already exists/i);
    fireEvent.click(screen.getByRole("button", { name: "Pick icon and color for new role" }));
    fireEvent.click(screen.getByRole("button", { name: "Green color" }));
    fireEvent.click(screen.getByRole("button", { name: "Wrench icon" }));
    fireEvent.change(input, { target: { value: "Security Lead" } });
    fireEvent.click(addButton);
    expect(screen.getByTestId("job-role-row-security-lead")).toBeTruthy();
    expect(screen.getByText("10 roles")).toBeTruthy();

    // Rename and restyle.
    fireEvent.click(within(screen.getByTestId("job-role-row-designer")).getByRole("button", { name: "Rename Designer" }));
    const rename = screen.getByLabelText("Edit Designer name");
    fireEvent.change(rename, { target: { value: "Product Designer" } });
    fireEvent.keyDown(rename, { key: "Enter" });
    fireEvent.click(screen.getByRole("button", { name: "Change icon and color for Product Designer" }));
    fireEvent.click(screen.getByRole("button", { name: "Purple color" }));

    // Delete, then undo restores the same id at the same place.
    fireEvent.click(screen.getByRole("button", { name: "Delete Reviewer" }));
    expect(screen.queryByTestId("job-role-row-reviewer")).toBeNull();
    const undo = screen.getByRole("status");
    expect(undo.textContent).toContain("from this project");
    fireEvent.click(within(undo).getByRole("button", { name: /undo/i }));
    expect(readProjectJobRoles("a")[4]).toEqual(DEFAULT_JOB_ROLES[4]);

    // A delete that stays.
    fireEvent.click(screen.getByRole("button", { name: "Delete Builder UI" }));

    await flushProjectRolesSavesForTest("a");
    const savedA = disk.docs.get("a")?.definitions?.map((role) => role.label) ?? [];
    expect(savedA).toContain("Security Lead");
    expect(savedA).toContain("Product Designer");
    expect(savedA).not.toContain("Builder UI");
    expect(disk.docs.get("a")?.definitions?.find((role) => role.id === "designer")?.color).toBe("purple");

    // Project B and the legacy global list are untouched.
    expect(labels("b")).toEqual(DEFAULT_JOB_ROLES.map((role) => role.label));
    expect(disk.docs.get("b")?.revision).toBe(1);
    expect(readJobRoles()).toEqual(DEFAULT_JOB_ROLES);

    // Reset to defaults affects A only.
    fireEvent.click(screen.getByRole("button", { name: /reset to defaults/i }));
    expect(labels("a")).toEqual(DEFAULT_JOB_ROLES.map((role) => role.label));
    expect(disk.read.mock.calls.map(([id]) => id)).toEqual(["a"]);
  });

  it("switching project shows that project's roles and drops the other project's Undo", async () => {
    disk.docs.set("b", {
      ...disk.docs.get("b")!,
      definitions: [{ id: "producer", label: "Producer", icon: "tag", color: "orange" }],
    });
    const view = await renderProject("a");
    fireEvent.click(screen.getByRole("button", { name: "Delete Reviewer" }));
    expect(screen.getByRole("status").textContent).toContain("Reviewer");

    view.rerender(<ProjectJobRolesPage projectId="b" />);
    await screen.findByTestId("job-role-row-producer");
    expect(screen.queryByTestId("job-role-row-builder-ui")).toBeNull();
    expect(screen.queryByText(/Deleted/)).toBeNull();
    expect(screen.getByText("1 role")).toBeTruthy();
    expect(disk.read.mock.calls.map(([id]) => id)).toEqual(["a", "b"]);
  });

  it("deleting a role assigned in this project leaves that member Unassigned here only", async () => {
    await renderProject("a");
    setProjectMemberRole("a", "agent-1", "builder-ui");
    setProjectMemberRole("a", "agent-2", "reviewer");
    setProjectMemberRole("b", "agent-1", "builder-ui");

    // Rename keeps the assignment: it is stored by role id.
    fireEvent.click(within(screen.getByTestId("job-role-row-reviewer")).getByRole("button", { name: "Rename Reviewer" }));
    const rename = screen.getByLabelText("Edit Reviewer name");
    fireEvent.change(rename, { target: { value: "QA" } });
    fireEvent.keyDown(rename, { key: "Enter" });
    const reviewer = resolveEffectiveProjectMemberRole(readProjectRoles("a"), "agent-2", null);
    expect(resolveProjectJobRole("a", reviewer.effectiveRoleId)).toMatchObject({ id: "reviewer", label: "QA" });

    fireEvent.click(screen.getByRole("button", { name: "Delete Builder UI" }));
    expect(screen.getByRole("status").textContent).toContain("Unassigned");

    // The stored assignment is untouched; the retired id resolves to no active role.
    const member = resolveEffectiveProjectMemberRole(readProjectRoles("a"), "agent-1", null);
    expect(member).toMatchObject({ memberPresent: true, effectiveRoleId: "builder-ui" });
    expect(resolveProjectJobRole("a", member.effectiveRoleId)).toBeNull();
    expect(resolveProjectJobRole("a", member.effectiveRoleId, { includeRetired: true })).toMatchObject({
      id: "builder-ui",
      retired: true,
    });
    // A legacy fleet role that this project retired does not come back either.
    expect(resolveEffectiveProjectMemberRole(readProjectRoles("a"), "agent-9", "builder-ui").effectiveRoleId).toBeNull();

    // Project B keeps its Builder UI.
    const other = resolveEffectiveProjectMemberRole(readProjectRoles("b"), "agent-1", null);
    expect(resolveProjectJobRole("b", other.effectiveRoleId)).toMatchObject({ id: "builder-ui", label: "Builder UI" });

    // Undo brings the assignment back.
    fireEvent.click(within(screen.getByRole("status")).getByRole("button", { name: /undo/i }));
    expect(resolveProjectJobRole("a", member.effectiveRoleId)).toMatchObject({ id: "builder-ui", label: "Builder UI" });
  });
});
