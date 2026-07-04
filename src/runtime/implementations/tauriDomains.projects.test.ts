import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../transports/nativeBackend", () => {
  const invokeBackend = vi.fn(async (command: string, args: Record<string, unknown>) => ({
    command,
    args,
    items: [],
  }));
  return {
    invokeBackend,
    invokeBackendWithDevFallback: vi.fn(
      async (options: { command: string; args?: Record<string, unknown> }) =>
        invokeBackend(options.command, options.args ?? {}),
    ),
    withTimeout: vi.fn((promise: Promise<unknown>) => promise),
  };
});

import { invokeBackend } from "../transports/nativeBackend";
import {
  addProjectPlanComment,
  addProjectResource,
  createProject,
  createActionItem,
  deleteActionItem,
  ensureProjectConciergeSession,
  getProject,
  getProjectPlanComments,
  indexProjectDocs,
  listActionItems,
  listProjectDocs,
  listProjects,
  openProjectWorkspaceFolder,
  projectGitChanges,
  projectStatusDigest,
  promoteProjectDoc,
  readProjectDashboardLayout,
  readProjectDoc,
  removeProjectResource,
  replyProjectPlanComment,
  resolveProjectPlanComment,
  setSessionProject,
  type PersistedActionItem,
  updateProject,
  updateActionItem,
  updateProjectResource,
  writeProjectDashboardLayout,
  writeProjectDoc,
} from "./tauriDomains";

describe("projects runtime domain", () => {
  beforeEach(() => {
    vi.mocked(invokeBackend).mockClear();
  });

  it("uses the canonical projects wire for project detail", async () => {
    await getProject("project-1");

    expect(vi.mocked(invokeBackend).mock.calls.map((call) => call[0])).toEqual([
      "projects.get_project",
    ]);
  });

  it("uses canonical projects wire names for action item commands", async () => {
    const item = { id: "item-1", title: "Review UI" } as PersistedActionItem;

    await listActionItems();
    await createActionItem(item);
    await updateActionItem("item-1", { status: "done" });
    await deleteActionItem("item-1");

    expect(vi.mocked(invokeBackend).mock.calls.map((call) => call[0])).toEqual([
      "projects.action_items_list",
      "projects.action_item_create",
      "projects.action_item_update",
      "projects.action_item_delete",
    ]);
  });

  it("uses canonical projects wire names for project commands", async () => {
    await listProjects();
    await createProject("Project");
    await listProjectDocs("project-1", "plans");
    await readProjectDoc("project-1", "plans", "plan");
    await writeProjectDoc("project-1", "plans", "plan", "body");
    await promoteProjectDoc("project-1", "plan");
    await indexProjectDocs("project-1");
    await readProjectDashboardLayout("project-1");
    await writeProjectDashboardLayout("project-1", {});
    await openProjectWorkspaceFolder("project-1");
    await projectGitChanges({ project_id: "project-1", repo_path: "/repo" });
    await projectStatusDigest("project-1");
    await ensureProjectConciergeSession("project-1");
    await getProjectPlanComments("project-1", "plans", "plan");
    await addProjectPlanComment("project-1", "plans", "plan", { body: "note" });
    await replyProjectPlanComment("project-1", "plans", "plan", "comment-1", {
      body: "reply",
    });
    await resolveProjectPlanComment("project-1", "plans", "plan", "comment-1");
    await updateProject("project-1", { name: "Renamed" });
    await addProjectResource("project-1", {
      external_id: null,
      external_source: null,
      kind: "folder",
      label: "Repo",
      metadata: {},
      path: "/repo",
      role: "primary",
      trust_level: "trusted",
      uri: "file:///repo",
    });
    await updateProjectResource("resource-1", { label: "Renamed repo" });
    await removeProjectResource("resource-1");
    await setSessionProject("session-1", { project_id: "project-1" });

    expect(vi.mocked(invokeBackend).mock.calls.map((call) => call[0])).toEqual([
      "projects.list_projects",
      "projects.create_project",
      "projects.project_docs_list",
      "projects.project_doc_read",
      "projects.project_doc_write",
      "projects.project_doc_promote",
      "projects.project_doc_index",
      "projects.project_dashboard_layout_read",
      "projects.project_dashboard_layout_write",
      "projects.open_project_workspace",
      "projects.project_git_changes",
      "projects.project_status_digest",
      "projects.ensure_project_concierge_session",
      "projects.plan_comments_get",
      "projects.plan_comments_add",
      "projects.plan_comments_reply",
      "projects.plan_comments_resolve",
      "projects.update_project",
      "projects.add_project_resource",
      "projects.update_project_resource",
      "projects.remove_project_resource",
      "projects.set_session_project",
    ]);
  });
});
