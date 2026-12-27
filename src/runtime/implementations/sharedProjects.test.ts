// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { LENS_PROJECTS_REFRESH_EVENT } from "@/lib/protocol";
import type { LensProjectsRuntime } from "../LensRuntimeContract";
import { sharedProjects, type ProjectsBridge } from "./sharedProjects";

function makeFormer(): LensProjectsRuntime {
  return {
    list: vi.fn(async () => ({ projects: [] })),
    create: vi.fn(async (name: string) => ({ id: "legacy", name }) as never),
    get: vi.fn(async () => { throw new Error("not in python"); }),
    update: vi.fn(async () => { throw new Error("not in python"); }),
  } as unknown as LensProjectsRuntime;
}

describe("sharedProjects runtime adapter", () => {
  it("falls back to former runtime unchanged when bridge is absent", () => {
    const former = makeFormer();
    expect(sharedProjects(former, undefined)).toBe(former);
  });

  it("reads/writes core projects over the bridge and broadcasts push refresh events", async () => {
    const former = makeFormer();
    let coreProjects: Array<{
      id: string;
      name: string;
      picture: string | null;
      folder: string | null;
      members: unknown[];
      enabledPlugins: string[];
      createdAt: number;
      updatedAt: number;
      version: number;
    }> = [
      {
        id: "p_1",
        name: "Alpha",
        picture: null,
        folder: "/work/alpha",
        members: [],
        enabledPlugins: ["lens.slides"],
        createdAt: 100,
        updatedAt: 100,
        version: 1,
      },
    ];
    let onWatch: ((c?: unknown) => void) | undefined;
    const bridge: ProjectsBridge = {
      operations: ["listProjects", "getProject", "createProject", "updateProject"],
      call: vi.fn(async (op: string, args: unknown[]) => {
        if (op === "listProjects") return { ok: true as const, value: coreProjects };
        if (op === "getProject") return { ok: true as const, value: coreProjects.find(p => p.id === args[0]) ?? null };
        if (op === "createProject") {
          const input = args[0] as { name: string };
          const next = { id: "p_2", name: input.name, picture: null, folder: null, members: [], enabledPlugins: [], createdAt: 200, updatedAt: 200, version: 1 };
          coreProjects = [...coreProjects, next];
          return { ok: true as const, value: next };
        }
        if (op === "updateProject") {
          const id = args[0] as string;
          const patch = args[1] as { name?: string };
          coreProjects = coreProjects.map(p => (p.id === id ? { ...p, name: patch.name ?? p.name, version: p.version + 1 } : p));
          return { ok: true as const, value: coreProjects.find(p => p.id === id)! };
        }
        return { ok: false as const, kind: "unsupported", message: "unsupported" };
      }),
      watch: vi.fn((_projectId, cb) => {
        onWatch = cb;
        return () => {};
      }),
    };

    const refreshes: number[] = [];
    const listener = () => refreshes.push(Date.now());
    window.addEventListener(LENS_PROJECTS_REFRESH_EVENT, listener);

    const rt = sharedProjects(former, bridge);
    const listed = await rt.list();
    expect(listed.projects.map(p => [p.id, p.name])).toEqual([["p_1", "Alpha"]]);

    const created = await rt.create("Beta");
    expect(created.id).toBe("p_2");
    expect(created.name).toBe("Beta");

    const updated = await rt.update("p_1", { name: "Alpha 2" });
    expect(updated.name).toBe("Alpha 2");

    // Push event from another window triggers immediate refresh
    onWatch?.({ kind: "project.updated", projectId: "p_1" });
    expect(refreshes.length).toBeGreaterThanOrEqual(3);

    window.removeEventListener(LENS_PROJECTS_REFRESH_EVENT, listener);
  });
});
