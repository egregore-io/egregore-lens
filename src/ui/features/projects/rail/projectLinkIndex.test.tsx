// @vitest-environment jsdom
import { act, render } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { LENS_PROJECTS_REFRESH_EVENT } from "@/lib/protocol";
import type { ProjectMeta } from "@/ports";
import { createTestRuntime, LensRuntimeProvider, type LensRuntimeContract } from "@/runtime";
import { useProjectLinkIndex } from "./projectLinkIndex";

function makeProjects(count: number, updatedAt = 1000): ProjectMeta[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `p-${i + 1}`,
    name: `Project ${i + 1}`,
    status: "active",
    session_count: 0,
    created_at: 1000,
    updated_at: updatedAt,
  }));
}

function Harness({ projects }: { projects: readonly ProjectMeta[] }) {
  const index = useProjectLinkIndex(projects, []);
  return <div data-ready={String(index.ready)} />;
}

describe("useProjectLinkIndex targeted refresh", () => {
  it("makes 0 get_project calls on untargeted reconnect resync when updated_at is unchanged, and fetches only changed or targeted projects", async () => {
    const getProject = vi.fn(async (id: string) => ({
      project: { id, name: id, status: "active", session_count: 0, created_at: 1000, updated_at: 1000 },
      resources: [],
      resource_relations: [],
      runtime_links: [],
      work_links: [],
      sessions: [],
    }));
    const runtime = createTestRuntime({
      projects: { get: getProject } as unknown as LensRuntimeContract["projects"],
    });

    const initial = makeProjects(14, 1000);
    const { rerender, unmount } = render(
      <LensRuntimeProvider runtime={runtime}>
        <Harness projects={initial} />
      </LensRuntimeProvider>,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(getProject).toHaveBeenCalledTimes(14);
    getProject.mockClear();

    // 1. Reconnect emits untargeted resync (even twice) and projects.list_projects returns identical updated_at:
    // MUST make ZERO projects.get calls (down from 28).
    await act(async () => {
      window.dispatchEvent(new CustomEvent(LENS_PROJECTS_REFRESH_EVENT, { detail: { resync: true, reason: "reset" } }));
      window.dispatchEvent(new CustomEvent(LENS_PROJECTS_REFRESH_EVENT));
      rerender(
        <LensRuntimeProvider runtime={runtime}>
          <Harness projects={makeProjects(14, 1000)} />
        </LensRuntimeProvider>,
      );
      await Promise.resolve();
    });
    expect(getProject).not.toHaveBeenCalled();

    // 2. When a single project's updated_at advances after reconnect list_projects, ONLY that project is fetched.
    const oneChanged = makeProjects(14, 1000).map((p) =>
      p.id === "p-5" ? { ...p, updated_at: 2000 } : p,
    );
    getProject.mockResolvedValueOnce({
      project: { id: "p-5", name: "p-5", status: "active", session_count: 0, created_at: 1000, updated_at: 2000 },
      resources: [],
      resource_relations: [],
      runtime_links: [],
      work_links: [],
      sessions: [],
    });
    await act(async () => {
      rerender(
        <LensRuntimeProvider runtime={runtime}>
          <Harness projects={oneChanged} />
        </LensRuntimeProvider>,
      );
      await Promise.resolve();
    });
    expect(getProject).toHaveBeenCalledTimes(1);
    expect(getProject).toHaveBeenCalledWith("p-5");

    // 3. Targeted project.changed refreshes ONLY the named project and coalesces mid-flight bursts.
    getProject.mockClear();
    let resolveFirst!: () => void;
    getProject
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = () =>
              resolve({
                project: { id: "p-3", name: "p-3", status: "active", session_count: 0, created_at: 1000, updated_at: 1000 },
                resources: [],
                resource_relations: [],
                runtime_links: [],
                work_links: [],
                sessions: [],
              });
          }),
      )
      .mockResolvedValue({
        project: { id: "p-3", name: "p-3", status: "active", session_count: 0, created_at: 1000, updated_at: 1000 },
        resources: [],
        resource_relations: [],
        runtime_links: [],
        work_links: [],
        sessions: [],
      });

    await act(async () => {
      window.dispatchEvent(new CustomEvent(LENS_PROJECTS_REFRESH_EVENT, { detail: { id: "p-3" } }));
      window.dispatchEvent(new CustomEvent(LENS_PROJECTS_REFRESH_EVENT, { detail: { id: "p-3" } }));
      window.dispatchEvent(new CustomEvent(LENS_PROJECTS_REFRESH_EVENT, { detail: { id: "p-3" } }));
      resolveFirst();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(getProject).toHaveBeenCalledTimes(2);
    expect(getProject.mock.calls.every(([id]) => id === "p-3")).toBe(true);

    unmount();
  });
});
