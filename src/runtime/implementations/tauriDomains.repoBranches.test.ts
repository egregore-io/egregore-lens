// The runtime bindings of projects.repo_branches and
// projects.set_workspace_owner (C44): each sends only its own fields and
// checks what comes back; the host runs git and validates the assignment.
import { beforeEach, describe, expect, it, vi } from "vitest";

const reply = vi.hoisted(() => ({ value: undefined as unknown }));

vi.mock("../transports/nativeBackend", () => ({
  hasBackendBridge: vi.fn(() => true),
  hasElectronBridge: vi.fn(() => false),
  isTauriRuntime: vi.fn(() => false),
  invokeBackend: vi.fn(async () => reply.value),
  invokeBackendWithDevFallback: vi.fn(async () => reply.value),
  withTimeout: vi.fn((promise: Promise<unknown>) => promise),
}));

import { invokeBackend } from "../transports/nativeBackend";
import { projectRepoBranches, setProjectWorkspaceOwner } from "./tauriDomains";
import { createTauriPythonRuntime } from "./tauriPythonRuntime";

const branches = {
  project_id: "p1",
  resource_id: "r1",
  path: "/home/u/lens",
  default_branch: "main",
  head_branch: "main",
  head_commit: "abc1234",
  branches: [
    { name: "main", commit: "abc1234", committed_at: 1, author_name: "Alpha", is_head: true, ahead: 0, behind: 0 },
  ],
  truncated: false,
  branch_limit: 500,
  ahead_behind_partial: false,
  worktrees: [{ path: "/home/u/lens", name: "lens", branch: "main", is_main: true, is_self: true }],
  clones: [],
  worktree_of: null,
  assigned: null,
  read_at: 2,
};

const resource = { id: "r1", project_id: "p1", kind: "repo", label: "lens", metadata: {} };
const owner = {
  link_kind: "nexus-agent",
  source: "http://127.0.0.1:7777",
  target_id: "a_alpha",
  name: "alpha",
  assigned_at: 3,
  link_id: "l1",
};

beforeEach(() => {
  vi.mocked(invokeBackend).mockClear();
});

describe("projectRepoBranches", () => {
  it("sends exactly the project and the resource", async () => {
    reply.value = branches;
    await expect(projectRepoBranches("p1", "r1")).resolves.toEqual(branches);
    expect(vi.mocked(invokeBackend).mock.calls).toEqual([
      ["projects.repo_branches", { project_id: "p1", resource_id: "r1" }],
    ]);
  });

  it.each([
    ["not an object", null],
    ["another resource", { ...branches, resource_id: "r2" }],
    ["no branch list", { ...branches, branches: undefined }],
    ["a nameless branch", { ...branches, branches: [{ commit: "x" }] }],
    ["a pathless worktree", { ...branches, worktrees: [{ name: "x" }] }],
    ["a clone without its resource", { ...branches, clones: [{ path: "/x" }] }],
  ])("refuses a result with %s", async (_label, value) => {
    reply.value = value;
    await expect(projectRepoBranches("p1", "r1")).rejects.toThrow("invalid repo branches result");
  });
});

describe("setProjectWorkspaceOwner", () => {
  it("assigns by link id with the display name", async () => {
    reply.value = { status: "assigned", resource, assigned: owner };
    await expect(setProjectWorkspaceOwner("p1", "r1", { linkId: "l1", name: "alpha" })).resolves.toEqual({
      status: "assigned",
      resource,
      assigned: owner,
    });
    expect(vi.mocked(invokeBackend).mock.calls).toEqual([
      ["projects.set_workspace_owner", { project_id: "p1", resource_id: "r1", link_id: "l1", name: "alpha" }],
    ]);
  });

  it("clears with a null link id and nothing else", async () => {
    reply.value = { status: "cleared", resource, assigned: null };
    await expect(setProjectWorkspaceOwner("p1", "r1", null)).resolves.toMatchObject({ status: "cleared", assigned: null });
    expect(vi.mocked(invokeBackend).mock.calls).toEqual([
      ["projects.set_workspace_owner", { project_id: "p1", resource_id: "r1", link_id: null }],
    ]);
  });

  it.each([
    ["an unknown status", { status: "done", resource, assigned: null }],
    ["another resource", { status: "cleared", resource: { ...resource, id: "r2" }, assigned: null }],
    ["an assignment without the owner", { status: "assigned", resource, assigned: null }],
    ["a clear that still has an owner", { status: "cleared", resource, assigned: owner }],
  ])("refuses %s", async (_label, value) => {
    reply.value = value;
    await expect(setProjectWorkspaceOwner("p1", "r1", null)).rejects.toThrow("invalid workspace owner result");
  });

  it("are the runtime's projects.repoBranches and projects.setWorkspaceOwner", () => {
    const runtime = createTauriPythonRuntime();
    expect(runtime.projects.repoBranches).toBe(projectRepoBranches);
    expect(runtime.projects.setWorkspaceOwner).toBe(setProjectWorkspaceOwner);
  });
});
