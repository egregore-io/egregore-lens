// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WaitingAgentRequest } from "@/ports/attention";
import type { ProjectMeta } from "@/ports";
import type { ProjectRuntimeLink } from "@/runtime/types/projects";
import { LensRuntimeProvider } from "@/runtime";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import { registerWaitingAgentSource } from "@/stores/attention";
import {
  presentWaitingRequests,
  usePresentedWaitingAgentRequests,
  usePublishWaitingRequestProjects,
} from "./projectWaitingRequests";

const projectMeta = { created_at: 1, updated_at: 1, session_count: 0 };
const projectA = { ...projectMeta, id: "pA", name: "Project A", icon: "folder", color: null } as ProjectMeta;
const projectB = { ...projectMeta, id: "pB", name: "Project B", icon: "folder", color: null } as ProjectMeta;

const linkFor = (projectId: string): ProjectRuntimeLink => ({
  id: `link-${projectId}`,
  project_id: projectId,
  kind: "nexus-agent",
  source: "http://gw",
  target_id: "a_pliny",
  role: "member",
  metadata: {},
  created_at: 1,
  updated_at: 1,
  provider_id: "lens.nexus",
  integration_id: "nexus",
});

function offer(over: Partial<WaitingAgentRequest> = {}): WaitingAgentRequest {
  return {
    key: "offer-1",
    kind: "question",
    title: "Which path?",
    agent: { name: "Pliny", harnessLabel: "Claude" },
    projectId: null,
    runtimeLink: { kind: "nexus-agent", source: "http://gw", targetId: "a_pliny" },
    openedAtMs: 1,
    openLane: vi.fn(),
    control: {
      id: "offer-1",
      key: "offer-1",
      purpose: "elicitation_form",
      targetId: "pliny",
      sessionId: "s_pliny",
      audience: "user",
      placement: "dock",
      allowedActions: ["accept"],
      instructions: "Which path?",
      metadata: {},
      resolution: null,
      respond: async () => {},
    },
    ...over,
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("presentWaitingRequests global uniqueness proof (T-480)", () => {
  it("refuses global attribution to A while another project B is pending or retired, keeping byProject and explicit projectId intact", () => {
    const req = offer();
    const explicit = offer({ key: "offer-explicit", projectId: projectA.id, openLane: vi.fn() });
    const fleets = new Map([
      [projectA.id, { links: [linkFor(projectA.id)], loaded: true, isCurrent: () => true }],
      [projectB.id, { links: [linkFor(projectB.id)], loaded: false, isCurrent: () => false }],
    ]);

    const { requests, byProject } = presentWaitingRequests([req, explicit], [projectA, projectB], fleets);

    // Confirmed per-project membership (byProject) for A stays intact.
    expect(byProject.get(projectA.id)?.map((r) => r.key)).toEqual(["offer-1", "offer-explicit"]);
    expect(byProject.get(projectB.id)).toBeUndefined();

    // Unattributed offer in global queue/toast has NO project mark and opens globally without projectId.
    expect(requests[0]!.project).toBeUndefined();
    requests[0]!.openLane!();
    expect(req.openLane).toHaveBeenCalledExactlyOnceWith();

    // Explicit provider attribution (request.projectId) still carries A globally.
    expect(requests[1]!.project?.name).toBe("Project A");
    requests[1]!.openLane!();
    expect(explicit.openLane).toHaveBeenCalledExactlyOnceWith(projectA.id);
  });

  it("drops retained global projectId when a second project gains a current link or becomes non-current before activation", () => {
    const req = offer();
    let fleets = new Map([
      [projectA.id, { links: [linkFor(projectA.id)], loaded: true, isCurrent: () => true }],
      [projectB.id, { links: [], loaded: true, isCurrent: () => true }],
    ]);
    const latest = { projects: [projectA, projectB], fleets };

    const presented = presentWaitingRequests([req], latest.projects, latest.fleets, () => latest);
    expect(presented.requests[0]!.project?.name).toBe("Project A");
    const retainedOpen = presented.requests[0]!.openLane!;

    // Scenario A: B gains a current matching link via replaced snapshot -> retained global Open omits projectId.
    fleets = new Map([
      [projectA.id, { links: [linkFor(projectA.id)], loaded: true, isCurrent: () => true }],
      [projectB.id, { links: [linkFor(projectB.id)], loaded: true, isCurrent: () => true }],
    ]);
    latest.fleets = fleets;
    retainedOpen();
    expect(req.openLane).toHaveBeenLastCalledWith();

    // Scenario B: B reverts to unlinked, then in-place fleet map sets B to pending -> omits projectId.
    fleets.set(projectB.id, { links: [], loaded: true, isCurrent: () => true });
    retainedOpen();
    expect(req.openLane).toHaveBeenLastCalledWith(projectA.id);

    fleets.set(projectB.id, { links: [], loaded: false, isCurrent: () => false });
    retainedOpen();
    expect(req.openLane).toHaveBeenLastCalledWith();
  });

  it("revalidates uniqueness on retained toast callbacks published through usePublishWaitingRequestProjects", () => {
    const req = offer();
    const unbind = registerWaitingAgentSource({
      getSnapshot: () => [req],
      subscribe: () => () => {},
    });
    const runtime = createTestRuntime();
    const projects = [projectA, projectB];
    try {
      const initialFleets = new Map([
        [projectA.id, { links: [linkFor(projectA.id)], loaded: true, isCurrent: () => true }],
        [projectB.id, { links: [], loaded: true, isCurrent: () => true }],
      ]);
      const { result, rerender } = renderHook(
        ({ fleets }: { fleets: typeof initialFleets }) => {
          usePublishWaitingRequestProjects(projects, fleets);
          return usePresentedWaitingAgentRequests();
        },
        {
          initialProps: { fleets: initialFleets },
          wrapper: ({ children }) => <LensRuntimeProvider runtime={runtime}>{children}</LensRuntimeProvider>,
        },
      );
      expect(result.current[0]!.project?.name).toBe("Project A");
      const retainedOpen = result.current[0]!.openLane!;

      // Update fleets so B is now also linked; click the OLD retained callback -> opens without projectId.
      const updatedFleets = new Map([
        [projectA.id, { links: [linkFor(projectA.id)], loaded: true, isCurrent: () => true }],
        [projectB.id, { links: [linkFor(projectB.id)], loaded: true, isCurrent: () => true }],
      ]);
      act(() => rerender({ fleets: updatedFleets }));
      expect(result.current[0]!.project).toBeUndefined();
      retainedOpen();
      expect(req.openLane).toHaveBeenCalledExactlyOnceWith();
    } finally {
      unbind();
    }
  });

  it("uses one atomic publisher for toast requests and never merges stale inventory with another publisher's fleets", () => {
    const req = offer();
    const unbind = registerWaitingAgentSource({
      getSnapshot: () => [req],
      subscribe: () => () => {},
    });
    const runtime = createTestRuntime();
    const staleProjects = [projectA];
    const staleFleets = new Map([
      [projectA.id, { links: [], loaded: true, isCurrent: () => true }],
    ]);
    const currentProjects = [projectA, projectB];
    const currentFleetsOnlyA = new Map([
      [projectA.id, { links: [linkFor(projectA.id)], loaded: true, isCurrent: () => true }],
    ]);
    try {
      // Publisher 1 has stale inventory (missing project B), Publisher 2 has incomplete fleets (missing B):
      // merging Publisher 1's `[projectA]` with Publisher 2's `currentFleetsOnlyA` would falsely prove A unique,
      // and even if Publisher 2 claims current: true, Publisher 1's retired witness blocks global attribution.
      let p1Live = true;
      const checkP1Live = () => p1Live;
      const { result, unmount } = renderHook(
        ({ p1Current }: { p1Current: boolean }) => {
          usePublishWaitingRequestProjects(staleProjects, staleFleets, {
            current: p1Current,
            isCurrent: checkP1Live,
          });
          usePublishWaitingRequestProjects(currentProjects, currentFleetsOnlyA, { current: false });
          return usePresentedWaitingAgentRequests();
        },
        {
          initialProps: { p1Current: false },
          wrapper: ({ children }) => <LensRuntimeProvider runtime={runtime}>{children}</LensRuntimeProvider>,
        },
      );
      expect(result.current[0]!.project).toBeUndefined();
      result.current[0]!.openLane!();
      expect(req.openLane).toHaveBeenCalledExactlyOnceWith();
      unmount();

      // Also when Publisher 2 is current and complete for A-only, synchronous retirement of Publisher 1 blocks retained click.
      const onlyAProjects = [projectA];
      const completeFleetsAOnly = new Map([
        [projectA.id, { links: [linkFor(projectA.id)], loaded: true, isCurrent: () => true }],
      ]);
      p1Live = true;
      vi.mocked(req.openLane!).mockClear();
      const { result: mixed } = renderHook(
        () => {
          usePublishWaitingRequestProjects(staleProjects, staleFleets, {
            current: true,
            isCurrent: checkP1Live,
          });
          usePublishWaitingRequestProjects(onlyAProjects, completeFleetsAOnly, { current: true });
          return usePresentedWaitingAgentRequests();
        },
        {
          wrapper: ({ children }) => <LensRuntimeProvider runtime={runtime}>{children}</LensRuntimeProvider>,
        },
      );
      expect(mixed.current[0]!.project?.name).toBe("Project A");
      p1Live = false;
      mixed.current[0]!.openLane!();
      expect(req.openLane).toHaveBeenCalledExactlyOnceWith();
    } finally {
      unbind();
    }
  });

  it("drops retained click attribution from an older published catalog entry once superseded by a newer current entry", () => {
    const req = offer();
    const unbind = registerWaitingAgentSource({
      getSnapshot: () => [req],
      subscribe: () => () => {},
    });
    const runtime = createTestRuntime();
    const projects = [projectA];
    const fleets = new Map([
      [projectA.id, { links: [linkFor(projectA.id)], loaded: true, isCurrent: () => true }],
    ]);
    const check1 = () => true;
    const check2 = () => true;
    try {
      const { result, rerender } = renderHook(
        ({ witness }: { witness: { current: boolean; isCurrent: () => boolean } }) => {
          usePublishWaitingRequestProjects(projects, fleets, witness);
          return usePresentedWaitingAgentRequests();
        },
        {
          initialProps: { witness: { current: true, isCurrent: check1 } },
          wrapper: ({ children }) => <LensRuntimeProvider runtime={runtime}>{children}</LensRuntimeProvider>,
        },
      );
      expect(result.current[0]!.project?.name).toBe("Project A");
      const retainedOpen1 = result.current[0]!.openLane!;

      // Publish a newer current Catalog entry; retainedOpen1 from the superseded entry must drop projectId.
      act(() => rerender({ witness: { current: true, isCurrent: check2 } }));
      retainedOpen1();
      expect(req.openLane).toHaveBeenCalledExactlyOnceWith();

      vi.mocked(req.openLane!).mockClear();
      result.current[0]!.openLane!();
      expect(req.openLane).toHaveBeenCalledExactlyOnceWith(projectA.id);
    } finally {
      unbind();
    }
  });
});
