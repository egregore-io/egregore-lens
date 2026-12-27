// @vitest-environment jsdom
// A project's documents give their references the project's scope: its id
// and its runtime links as stored (owner, kind, source, target), re-read when
// the project changes, never another project's.
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import { followedProjectDetail } from "@/stores/projects/projectReadCache";
import * as module from "./useProjectReferenceScope";

type Scope = { projectId?: string; links?: readonly unknown[] };
const useScope = (module as unknown as { useProjectReferenceScope?: (projectId: string | null) => Scope | null })
  .useProjectReferenceScope ?? (() => null);

afterEach(cleanup);

const link = (id: string, project: string, target: string) => ({
  id, project_id: project, kind: "nexus-agent", source: "http://g", target_id: target, role: "member",
  created_at: 1, updated_at: 1, metadata: {}, provider_id: "lens.nexus", integration_id: "nexus",
});

it("is the project and its stored links, re-read when the project changes", async () => {
  let links = [link("l1", "p1", "a_triage")];
  const get = vi.fn(async (projectId: string) => ({ project: { id: projectId }, runtime_links: links }));
  installLensRuntime(createTestRuntime({ projects: { get } } as never));
  const { result } = renderHook(() => useScope("p1"));
  await waitFor(() => expect(result.current).toEqual({
    projectId: "p1",
    links: [{ kind: "nexus-agent", source: "http://g", targetId: "a_triage", provider: "lens.nexus" }],
  }));
  links = [];
  act(() => { window.dispatchEvent(new CustomEvent("lens:projects-refresh", { detail: { id: "p1" } })); });
  await waitFor(() => expect(result.current).toEqual({ projectId: "p1", links: [] }));
});

it("never shows another project's links, and is nothing without a project", async () => {
  const get = vi.fn(async () => ({ project: { id: "p2" }, runtime_links: [link("l2", "p2", "a_ray")] }));
  installLensRuntime(createTestRuntime({ projects: { get } } as never));
  const { result } = renderHook(() => useScope("p1"));
  await act(async () => undefined);
  expect(result.current).toEqual({ projectId: "p1", links: [] });
  const none = renderHook(() => useScope(null));
  expect(none.result.current).toBeNull();
});

it("shares one project link read between simultaneously visible agent chips", async () => {
  const get = vi.fn(async () => ({ project: { id: "p1" }, runtime_links: [] }));
  installLensRuntime(createTestRuntime({ projects: { get } } as never));
  renderHook(() => useScope("p1"));
  renderHook(() => useScope("p1"));
  await act(async () => undefined);
  expect(get).toHaveBeenCalledTimes(1);
});

it("reads the decision peek's project name from the same scoped observation as its actor links", async () => {
  const get = vi.fn(async () => ({ project: { id: "p1", name: "Lens" }, runtime_links: [] }));
  installLensRuntime(createTestRuntime({ projects: { get } } as never));
  renderHook(() => useScope("p1"));
  const { result } = renderHook(() => module.useReferenceProjectName("p1"));
  await waitFor(() => expect(result.current).toBe("Lens"));
  expect(get).toHaveBeenCalledTimes(1);
});

it("shares its read with everything else that follows the same project, until the project changes", async () => {
  const get = vi.fn(async () => ({ project: { id: "p1", name: "Lens" }, runtime_links: [] }));
  const runtime = createTestRuntime({ projects: { get } } as never);
  installLensRuntime(runtime);
  const first = renderHook(() => useScope("p1"));
  await act(async () => undefined);
  await followedProjectDetail(runtime.projects, "p1");
  expect(get).toHaveBeenCalledTimes(1);
  act(() => { window.dispatchEvent(new CustomEvent("lens:projects-refresh", { detail: { id: "p1" } })); });
  await followedProjectDetail(runtime.projects, "p1");
  expect(get).toHaveBeenCalledTimes(2);
  // Nobody hears of its changes any more: read again.
  first.unmount();
  await followedProjectDetail(runtime.projects, "p1");
  expect(get).toHaveBeenCalledTimes(3);
});
