// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { updateProject, type ProjectMeta } from "@/ui/extensions/host";
import { projectsHomeArchivePrompt, projectsHomeTicketCounts, restoreProjectsHomeProject, useProjectsHomeArchiveDeferral } from "./ProjectsHomeCardsModel";

const readProject = vi.hoisted(() => vi.fn());
vi.mock("@/ui/extensions/host", async importOriginal => ({
  ...await importOriginal<typeof import("@/ui/extensions/host")>(), updateProject: vi.fn(), getProject: readProject,
}));

const day = 86_400_000;
const now = new Date(2026, 10, 26, 12).getTime();
const project: ProjectMeta = { id: "a", name: "One", updated_at: now - 6 * day, created_at: now - 20 * day, session_count: 0 };

function persisted(status: string, status_revision: number): Awaited<ReturnType<typeof updateProject>> {
  return { ...project, status, status_revision, description: "", purpose: "", instructions: "", metadata: {},
    trust_policy: { default_resource_trust: "ask", allow_cross_resource_file_ops: false,
      allow_shell_in_trusted_repos: false, allow_network_connectors: false, require_review_for_external_write: true } };
}

beforeEach(() => {
  window.localStorage.clear();
  vi.clearAllMocks();
  readProject.mockResolvedValue({ project: { ...project, status: "archived" } });
});

describe("Projects Center card metrics and archive prompts", () => {
  it("counts this project's waiting tickets, dependency blocks and review column exactly once", () => {
    expect(projectsHomeTicketCounts("a", [
      { egregoreProjectId: "a", status: "blocked", blocked: true },
      { egregoreProjectId: "a", status: "in_review", blocked: true },
      { egregoreProjectId: "a", status: "in_review" },
      { egregoreProjectId: "b", status: "in_review" },
      { egregoreProjectId: "a", status: "done", blocked: true },
      { egregoreProjectId: "a", status: "cancelled", blocked: true },
    ].map((row, id) => ({ ...row, id: String(id) })))).toEqual({ review: 2, blocked: 2, progress: 0, ready: 0, todo: 0, backlog: 0 });
  });

  it("separates active work and Ready from review without double-counting child tasks and ideas", () => {
    const ticket = (id: string, status: string) => ({ id, status, egregoreProjectId: "a" });
    expect(projectsHomeTicketCounts("a", [
      ticket("1", "in_progress"), ticket("2", "ready"), ticket("3", "ready_for_pm"),
      ticket("4", "oversight_ready"), ticket("5", "in_review"),
      { ...ticket("6", "in_progress"), parent_id: "1" }, { ...ticket("7", "in_review"), idea: true },
    ])).toEqual({ progress: 1, review: 1, blocked: 0, ready: 2, todo: 0, backlog: 0 });
  });

  it("waits for five whole quiet days, observes recent activity and requires known idle presence", () => {
    const check = (at: number, working: number | null = 0) => projectsHomeArchivePrompt(project, [at], working, now);
    expect(check(now - 5 * day + 1)).toBeNull();
    expect(check(now - 5 * day)).toMatchObject({ project, quietDays: 5, lastActivityAt: now - 5 * day });
    expect(check(now - 6 * day, null)).toBeNull();
    expect(check(now - 6 * day, 1)).toBeNull();
    expect(projectsHomeArchivePrompt({ ...project, status: "archived" }, [], 0, now)).toBeNull();
  });

  it("keeps a quiet project for exactly five more days and can undo the deferral", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(now);
      const prompt = () => projectsHomeArchivePrompt(project, [], 0, Date.now());
      const undo = await prompt()!.keep();
      expect(prompt()).toBeNull();
      vi.setSystemTime(now + 5 * day - 1);
      expect(prompt()).toBeNull();
      vi.setSystemTime(now + 5 * day);
      expect(prompt()).toBeTruthy();
      vi.setSystemTime(now);
      await undo();
      expect(prompt()).toBeTruthy();
      expect(updateProject).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it("observes Keep and Undo through the saved preference for this project", async () => {
    const { result } = renderHook(() => useProjectsHomeArchiveDeferral(project.id));
    expect(result.current).toBeNull();
    let undo!: () => Promise<void>;
    await act(async () => { undo = await projectsHomeArchivePrompt(project, [], 0, now)!.keep(); });
    expect(result.current).toBeGreaterThan(Date.now());
    await act(async () => { await undo(); });
    expect(result.current).toBeNull();
  });

  it.each([["paused"], ["active", "archived"]])("refuses an old Undo after a newer lifecycle decision (%s)", async (...statuses) => {
    let status = "active";
    let revision = 0;
    vi.mocked(updateProject).mockImplementation(async (_id, patch) => {
      if (patch.expected_status_revision !== undefined && patch.expected_status_revision !== revision)
        throw new Error("The project status changed.");
      status = patch.status!;
      return persisted(status, ++revision);
    });
    readProject.mockImplementation(async () => ({ project: { ...project, status } }));
    const undo = await projectsHomeArchivePrompt(project, [], 0, now)!.archive();
    for (const change of statuses) await updateProject(project.id, { status: change });
    await expect(undo()).rejects.toThrow(/changed/);
    expect(status).toBe(statuses[statuses.length - 1]);
    expect(readProject).not.toHaveBeenCalled();
  });

  it("sends the displayed revision on archive/restore and the returned revision on Undo", async () => {
    vi.mocked(updateProject).mockResolvedValue(persisted("archived", 6));
    const undo = await projectsHomeArchivePrompt({ ...project, status: "paused", status_revision: 5 }, [], 0, now)!.archive();
    expect(updateProject).toHaveBeenLastCalledWith("a", { status: "archived", expected_status_revision: 5 });
    await undo();
    expect(updateProject).toHaveBeenLastCalledWith("a", { status: "paused", expected_status_revision: 6 });
    await restoreProjectsHomeProject({ ...project, status: "archived", status_revision: 6 });
    expect(updateProject).toHaveBeenLastCalledWith("a", { status: "active", expected_status_revision: 6 });
  });
});
