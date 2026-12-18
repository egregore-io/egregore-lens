// @vitest-environment jsdom
// Hand check 2026-11-25: "Go to source" from a chip while an agent's lane
// fills the centre switched only the left sidebar on the first try. The chip's
// menu (or peek) is still closing and handing focus back into the lane's pane
// when the navigation ran. Go to source waits for that to finish (one frame
// and a task) before it moves the centre and opens the ticket's rail tab.
import { afterEach, describe, expect, it, vi } from "vitest";

const openTaskTab = vi.fn();
vi.mock("@/plugin/taskDiscussionSideOpen", () => ({ openTaskTab: (...args: unknown[]) => openTaskTab(...args) }));
vi.mock("./referenceLoaders", () => ({
  aliasKey: (alias: string) => `alias:${alias}`,
  aliasLoader: () => async () => ({ status: "ready", data: { kind: "task", task: { id: "t12", ref: "T-12", egregoreProjectId: "p1" } } }),
}));

import { projectsDashboardViewRef } from "@/ui/extensions/projects-dashboard/projectsDashboardNavigation";
import { goToSource } from "./referenceSource";

afterEach(() => {
  vi.useRealTimers();
  openTaskTab.mockClear();
});

describe("Go to source", () => {
  it("moves the centre only after the menu that asked has closed (a frame and a task later)", async () => {
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "setTimeout"] });
    const to = vi.fn();
    const layout = {} as never;
    const done = goToSource({ kind: "ticket", alias: "T-12" }, { layout, navigation: { to } });
    await Promise.resolve();
    await Promise.resolve();
    expect(to).not.toHaveBeenCalled();
    expect(openTaskTab).not.toHaveBeenCalled();
    // A frame (16 ms with fake timers), then the task after it.
    await vi.advanceTimersByTimeAsync(17);
    await expect(done).resolves.toBe(true);
    expect(to).toHaveBeenCalledTimes(1);
    expect(to.mock.calls[0]![0]).toMatchObject({ extensionSurfaceId: "projects-dashboard", params: { projectId: "p1", tab: "action-board" } });
    expect(openTaskTab).toHaveBeenCalledWith(layout, "T-12");
    expect(to.mock.invocationCallOrder[0]!).toBeLessThan(openTaskTab.mock.invocationCallOrder[0]!);
  });

  it("routes file links through the supplied substitute runtime.projects.readDoc", async () => {
    const projectId = "a1e99d5f62ff425297dff6ae99a220c3";
    const slug = "t1721-runtime-check";
    const path = `/home/user/.local/state/lens-projects-dev/projects/${projectId}/docs/${slug}.md`;
    const to = vi.fn();
    const readDoc = vi.fn(async () => ({
      project_id: projectId,
      kind: "docs",
      slug,
      title: "Runtime check",
      path,
      content: "# Runtime check\n",
      sha256: "abc",
      updated_at: 1,
    }));
    const runtime = { projects: { readDoc } } as never;

    const opened = await goToSource({ kind: "file", path }, { navigation: { to }, runtime });
    expect(opened).toBe(true);
    expect(readDoc).toHaveBeenCalledWith(projectId, "docs", slug);
    expect(to).toHaveBeenCalledTimes(1);
    expect(to).toHaveBeenCalledWith(
      projectsDashboardViewRef(projectId, {
        tab: "nerve-center",
        page: { kind: "docs", slug },
        section: "documents",
      }),
    );
  });
});
