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
    ])).toEqual({ review: 2, blocked: 2 });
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

  it("leaves an intervening lifecycle change intact when Undo is attempted", async () => {
    const undo = await projectsHomeArchivePrompt(project, [], 0, now)!.archive();
    readProject.mockResolvedValue({ project: { ...project, status: "paused" } });
    await expect(undo()).rejects.toThrow(/changed/);
    expect(updateProject).toHaveBeenCalledTimes(1);
  });

  it("archives through the project store, restores, and undoes the exact prior status", async () => {
    const undo = await projectsHomeArchivePrompt({ ...project, status: "paused" }, [], 0, now)!.archive();
    expect(updateProject).toHaveBeenLastCalledWith("a", { status: "archived" });
    await undo();
    expect(updateProject).toHaveBeenLastCalledWith("a", { status: "paused" });
    await restoreProjectsHomeProject({ ...project, status: "archived" });
    expect(updateProject).toHaveBeenLastCalledWith("a", { status: "active" });
  });
});
