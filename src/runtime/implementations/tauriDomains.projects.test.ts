import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../transports/nativeBackend", () => {
  const invokeBackend = vi.fn(async (command: string, args: Record<string, unknown>) => ({
    command,
    args,
    items: [],
  }));
  return {
    hasBackendBridge: vi.fn(() => true),
    hasElectronBridge: vi.fn(() => false),
    isTauriRuntime: vi.fn(() => false),
    invokeBackend,
    invokeBackendWithDevFallback: vi.fn(
      async (options: { command: string; args?: Record<string, unknown> }) =>
        invokeBackend(options.command, options.args ?? {}),
    ),
    withTimeout: vi.fn((promise: Promise<unknown>) => promise),
  };
});

import { invokeBackend } from "../transports/nativeBackend";
import { createTauriPythonRuntime } from "./tauriPythonRuntime";
import {
  addActionItemUpdate,
  addProjectPlanComment,
  addProjectResource,
  addProjectRuntimeLink,
  addScopedProjectRuntimeLink,
  createProject,
  discoverProjectSetup,
  createActionItem,
  deleteActionItem,
  ensureProjectConciergeSession,
  getProject,
  getProjectPlanComments,
  indexProjectDocs,
  listActionItems,
  listActionItemUpdates,
  listProjectDocs,
  listProjects,
  openProjectWorkspaceFolder,
  projectGitChanges,
  projectStatusDigest,
  promoteProjectDoc,
  readProjectDashboardLayout,
  readProjectDoc,
  removeProjectResource,
  removeProjectRuntimeLink,
  removeScopedProjectRuntimeLink,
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

  it("keeps discovery read-only and passes initial fields through the one create command", async () => {
    await discoverProjectSetup();
    await createProject("North", { purpose: "Direction", color: "blue", icon: "star", cover: "Peaks" });
    expect(vi.mocked(invokeBackend).mock.calls).toEqual([
      ["projects.discover_project_setup", {}],
      ["projects.create_project", { name: "North", purpose: "Direction", color: "blue", icon: "star", cover: "Peaks" }],
    ]);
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
    await updateActionItem("item-1", { title: "Reviewed" });
    vi.mocked(invokeBackend).mockResolvedValueOnce({ok:true, deleted:true, id:"item-1"});
    await deleteActionItem("item-1");
    await listActionItemUpdates("item-1");
    await addActionItemUpdate({ item_id: "item-1", body: "Ready", kind: "sent_to_review" });

    expect(vi.mocked(invokeBackend).mock.calls.map((call) => call[0])).toEqual([
      "board.items_list",
      "board.item_create",
      "board.item_update",
      "board.item_delete",
      "projects.action_item_updates_list",
      "projects.action_item_update_add",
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

  it("sends runtime link commands with exact snake_case arguments", async () => {
    const source = "http://LOCALHOST:8765/";
    const owner = { provider_id: "lens.example", integration_id: "threads" };

    await addProjectRuntimeLink("project-1", {
      kind: "example.thread",
      source,
      target_id: "#Ops ",
    });
    await addProjectRuntimeLink("project-1", {
      kind: "example.thread",
      source,
      target_id: "ops",
      role: "primary",
      metadata: { pinned: true, rank: 2, note: null },
    });
    await removeProjectRuntimeLink("project-1", "link-1");
    await addScopedProjectRuntimeLink("project-1", owner, {
      kind: "example.thread",
      source,
      target_id: "ops",
      metadata: {},
    });
    await removeScopedProjectRuntimeLink("project-1", owner, "link-2");

    expect(vi.mocked(invokeBackend).mock.calls).toStrictEqual([
      [
        "projects.add_project_runtime_link",
        { project_id: "project-1", kind: "example.thread", source, target_id: "#Ops " },
      ],
      [
        "projects.add_project_runtime_link",
        {
          project_id: "project-1",
          kind: "example.thread",
          source,
          target_id: "ops",
          role: "primary",
          metadata: { pinned: true, rank: 2, note: null },
        },
      ],
      [
        "projects.remove_project_runtime_link",
        { project_id: "project-1", link_id: "link-1" },
      ],
      [
        "projects.add_scoped_project_runtime_link",
        {
          project_id: "project-1",
          owner,
          kind: "example.thread",
          source,
          target_id: "ops",
          metadata: {},
        },
      ],
      [
        "projects.remove_scoped_project_runtime_link",
        { project_id: "project-1", owner, link_id: "link-2" },
      ],
    ]);
  });

  it("routes the runtime contract's link methods to the runtime link wires", async () => {
    const runtime = createTauriPythonRuntime();
    const owner = { provider_id: "lens.example", integration_id: "threads" };
    const input = { kind: "example.thread", source: "http://127.0.0.1:8765", target_id: "ops" };

    await runtime.projects.addRuntimeLink("project-1", input);
    await runtime.projects.removeRuntimeLink("project-1", "link-1");
    await runtime.projects.addScopedRuntimeLink("project-1", owner, input);
    await runtime.projects.removeScopedRuntimeLink("project-1", owner, "link-1");

    expect(vi.mocked(invokeBackend).mock.calls.map((call) => call[0])).toEqual([
      "projects.add_project_runtime_link",
      "projects.remove_project_runtime_link",
      "projects.add_scoped_project_runtime_link",
      "projects.remove_scoped_project_runtime_link",
    ]);
  });
});
