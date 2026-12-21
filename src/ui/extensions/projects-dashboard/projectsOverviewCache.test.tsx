// @vitest-environment jsdom
import { act, cleanup, render, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  LENS_ACTION_ITEMS_REFRESH_EVENT,
  LENS_PROJECTS_REFRESH_EVENT,
} from "@/lib/protocol";
import { createTestRuntime, LensRuntimeProvider } from "@/runtime";
import type {
  ProjectActivityListInput,
  ProjectActivityListResult,
  ProjectDetail,
  ProjectManagerState,
  ProjectMeta,
  ProjectRuntimeLink,
  ProjectStatusDigestResult,
} from "@/runtime/types/projects";
import {
  evictProjectActivityCache,
  evictProjectDetailCache,
  evictProjectManagerCache,
  evictProjectStatusDigestCache,
  getCachedProjectActivity,
  getCachedProjectDetail,
  getCachedProjectManager,
  getCachedProjectStatusDigest,
  readProjectActivityCached,
  readProjectDetailCached,
  readProjectManagerCached,
  readProjectStatusDigestCached,
  resetProjectReadCacheForTests,
} from "@/ui/extensions/host";
import { useProjectRuntimeLinkState } from "./useProjectLinkedFleet";
import { useProjectActivity } from "./useProjectActivity";
import { portfolioMetrics } from "./ProjectsHomeCardsModel";
import { ProjectsHomeCards, type ProjectsHomeCardRow } from "./ProjectsHomeCards";

function makeProject(id: string, name: string): ProjectMeta {
  return {
    id,
    name,
    description: `${name} desc`,
    status: "active",
    created_at: 1000,
    updated_at: 2000,
    session_count: 0,
    open_action_count: 1,
    metadata: {},
  } as ProjectMeta;
}

function makeDetail(id: string, linkId = "l1"): ProjectDetail {
  const link: ProjectRuntimeLink = {
    id: linkId,
    project_id: id,
    kind: "provider-agent",
    source: "gateway",
    target_id: "a1",
    role: "related",
    created_at: 1,
    updated_at: 1,
    metadata: { label: "Ace" },
    provider_id: null,
    integration_id: null,
  };
  return {
    project: {
      ...makeProject(id, `Project ${id}`),
      purpose: "",
      instructions: "",
      trust_policy: {},
      metadata: {},
    },
    resources: [],
    resource_relations: [],
    sessions: [],
    runtime_links: [link],
    work_links: [],
  } as unknown as ProjectDetail;
}

function makeManager(id: string, revision = 1): ProjectManagerState {
  return {
    project_id: id,
    status: "set",
    revision,
    link: {
      link_row_id: "l1",
      kind: "provider-agent",
      source: "gateway",
      target_id: "a1",
    },
    link_set: ["l1"],
  } as ProjectManagerState;
}

function makeDigest(id: string, openActions = 3): ProjectStatusDigestResult {
  return {
    project_id: id,
    project_name: `Project ${id}`,
    summary: `0 running · ${openActions} open actions · 0 draft plans`,
    running_sessions: 0,
    idle_sessions: 0,
    open_actions: openActions,
    in_progress_actions: 1,
    waiting_on_user: 0,
    draft_plans: 0,
    open_plan_comments: 0,
    updated_at: 1000,
    sessions: [],
    actions: [],
    docs: [],
  } as ProjectStatusDigestResult;
}

function makeActivity(id: string, ts: number): ProjectActivityListResult {
  return {
    items: [
      {
        id: `upd:${id}:${ts}`,
        source_kind: "action_item_update",
        kind: "status_change",
        auto: false,
        actor: "verifier",
        summary: `Updated ${id}`,
        created_at: ts,
        target_kind: "ticket",
        target_id: `t-${id}`,
        target_ref: "T-1",
        ticket_id: `t-${id}`,
        ticket_ref: "T-1",
      },
    ],
    has_more: false,
    next_cursor: null,
    actors: [],
    kinds: [],
  };
}

beforeEach(() => {
  resetProjectReadCacheForTests();
});
afterEach(cleanup);

describe("projects overview read cache and single compute", () => {
  it("coalesces concurrent detail, manager, digest, and activity reads per runtime source and fences eviction", async () => {
    let resolveDetail!: (d: ProjectDetail) => void;
    let resolveManager!: (m: ProjectManagerState) => void;
    let resolveDigest!: (d: ProjectStatusDigestResult) => void;
    let resolveActivity!: (a: ProjectActivityListResult) => void;

    const get = vi.fn(() => new Promise<ProjectDetail>((r) => { resolveDetail = r; }));
    const getManager = vi.fn(() => new Promise<ProjectManagerState>((r) => { resolveManager = r; }));
    const statusDigest = vi.fn(() => new Promise<ProjectStatusDigestResult>((r) => { resolveDigest = r; }));
    const activityReader = vi.fn((_input: ProjectActivityListInput) =>
      new Promise<ProjectActivityListResult>((r) => { resolveActivity = r; }),
    );

    const sourceA = createTestRuntime({
      projects: { ...createTestRuntime().projects, get, getManager, statusDigest },
    }).projects;
    const sourceB = createTestRuntime({
      projects: {
        ...createTestRuntime().projects,
        get: vi.fn(async (id: string) => makeDetail(id, "other-link")),
        getManager: vi.fn(async (id: string) => makeManager(id, 9)),
      },
    }).projects;

    const actInput: ProjectActivityListInput = { project_id: "p1", limit: 1, include_facets: false };
    const pD1 = readProjectDetailCached(sourceA, "p1");
    const pD2 = readProjectDetailCached(sourceA, "p1");
    const pM1 = readProjectManagerCached(sourceA, "p1");
    const pM2 = readProjectManagerCached(sourceA, "p1");
    const pS1 = readProjectStatusDigestCached(sourceA, "p1");
    const pS2 = readProjectStatusDigestCached(sourceA, "p1");
    const pA1 = readProjectActivityCached(sourceA, actInput, activityReader);
    const pA2 = readProjectActivityCached(sourceA, actInput, activityReader);

    expect(get).toHaveBeenCalledTimes(1);
    expect(getManager).toHaveBeenCalledTimes(1);
    expect(statusDigest).toHaveBeenCalledTimes(1);
    expect(activityReader).toHaveBeenCalledTimes(1);

    resolveDetail(makeDetail("p1"));
    resolveManager(makeManager("p1", 2));
    resolveDigest(makeDigest("p1", 4));
    resolveActivity(makeActivity("p1", 5000));

    const [d1, d2, m1, m2, s1, s2, a1, a2] = await Promise.all([pD1, pD2, pM1, pM2, pS1, pS2, pA1, pA2]);
    expect(d1).toBe(d2);
    expect(m1).toBe(m2);
    expect(s1).toBe(s2);
    expect(a1).toBe(a2);

    expect(getCachedProjectDetail(sourceA, "p1")?.project.id).toBe("p1");
    expect(getCachedProjectManager(sourceA, "p1")?.revision).toBe(2);
    expect(getCachedProjectStatusDigest(sourceA, "p1")?.open_actions).toBe(4);
    expect(getCachedProjectActivity(sourceA, actInput)?.items[0]?.created_at).toBe(5000);

    // Distinct runtime source never sees sourceA's cached entries.
    expect(getCachedProjectDetail(sourceB, "p1")).toBeNull();
    expect(getCachedProjectManager(sourceB, "p1")).toBeNull();
    expect(getCachedProjectStatusDigest(sourceB, "p1")).toBeNull();
    expect(getCachedProjectActivity(sourceB, actInput)).toBeNull();

    // Evicting while an in-flight read is pending prevents the stale pre-eviction
    // read from re-seeding the cache when it resolves.
    let resolveStale!: (d: ProjectDetail) => void;
    get.mockImplementationOnce(() => new Promise<ProjectDetail>((r) => { resolveStale = r; }));
    const staleReq = readProjectDetailCached(sourceA, "p1");
    evictProjectDetailCache(sourceA, "p1");
    evictProjectManagerCache(sourceA, "p1");
    evictProjectStatusDigestCache(sourceA, "p1");
    evictProjectActivityCache(sourceA, "p1");
    resolveStale(makeDetail("p1", "stale-link"));
    await staleReq;
    expect(getCachedProjectDetail(sourceA, "p1")).toBeNull();
    expect(getCachedProjectManager(sourceA, "p1")).toBeNull();
    expect(getCachedProjectStatusDigest(sourceA, "p1")).toBeNull();
    expect(getCachedProjectActivity(sourceA, actInput)).toBeNull();
  });

  it("paints useProjectRuntimeLinkState synchronously on frame 0 from cache and refreshes on event", async () => {
    const first = makeDetail("p1", "l1");
    const updated = makeDetail("p1", "l2");
    let releaseBg!: (d: ProjectDetail) => void;
    const get = vi.fn()
      .mockResolvedValueOnce(first)
      .mockImplementationOnce(() => new Promise<ProjectDetail>((r) => { releaseBg = r; }))
      .mockResolvedValueOnce(updated);
    const runtime = createTestRuntime({
      projects: { ...createTestRuntime().projects, get },
    });

    // Warm the cache via first mount.
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <LensRuntimeProvider runtime={runtime}>{children}</LensRuntimeProvider>
    );
    const firstMount = renderHook(() => useProjectRuntimeLinkState("p1"), { wrapper });
    await waitFor(() => expect(firstMount.result.current.loaded).toBe(true));
    firstMount.unmount();

    // Second mount paints immediately on frame 0 while background revalidation is still pending.
    const secondMount = renderHook(() => useProjectRuntimeLinkState("p1"), { wrapper });
    expect(secondMount.result.current.loaded).toBe(true);
    expect(secondMount.result.current.links.map((l) => l.id)).toEqual(["l1"]);
    expect(get).toHaveBeenCalledTimes(2);

    await act(async () => releaseBg(first));
    expect(secondMount.result.current.loaded).toBe(true);

    // Refresh event evicts cache and fetches updated link.
    act(() => {
      window.dispatchEvent(new CustomEvent(LENS_PROJECTS_REFRESH_EVENT, { detail: { id: "p1" } }));
    });
    await waitFor(() => expect(secondMount.result.current.links.map((l) => l.id)).toEqual(["l2"]));
  });

  it("passes include_facets=false from useProjectActivity when includeFacets is false and skips duplicate refresh churn", async () => {
    const fetcher = vi.fn(async (_input: ProjectActivityListInput) => makeActivity("p1", 9000));
    const { result } = renderHook(() =>
      useProjectActivity("p1", { limit: 1, includeFacets: false, fetcher }),
    );
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(fetcher).toHaveBeenCalledWith({
      project_id: "p1",
      limit: 1,
      include_facets: false,
    });
    const prevItemsRef = result.current.items;
    await act(async () => {
      window.dispatchEvent(new CustomEvent(LENS_ACTION_ITEMS_REFRESH_EVENT, { detail: { projectId: "p1" } }));
    });
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
    // Identical revalidation preserves existing items array reference (zero downstream churn).
    expect(result.current.items).toBe(prevItemsRef);
  });

  it("portfolioMetrics reuses cached aggregates in O(1) for unchanged ticket buckets and ProjectsHomeCards preserves untouched rows", () => {
    const now = Date.UTC(2026, 11, 18, 12, 0, 0);
    const tickets = Array.from({ length: 200 }, (_, i) => ({
      id: `t-${i}`,
      title: `Ticket ${i}`,
      status: i % 4 === 0 ? "done" : "in_progress",
      priority: "medium",
      egregoreProjectId: "p1",
      completedAt: i % 4 === 0 ? now - 86_400_000 : undefined,
      createdAt: now - 2 * 86_400_000,
      updatedAt: now - 86_400_000,
    })) as never[];
    const m1 = portfolioMetrics("p1", tickets, now, "[]");
    const m2 = portfolioMetrics("p1", tickets, now + 1000, "[]");
    expect(m2).toBe(m1);

    // Expanding one project card in ProjectsHomeCards keeps sibling cards cleanly rendered.
    const rowA: ProjectsHomeCardRow = {
      project: makeProject("p1", "Alpha"),
      working: 1,
      needs: 0,
      blocked: 0,
      review: 0,
      manager: null,
    };
    const rowB: ProjectsHomeCardRow = {
      project: makeProject("p2", "Beta"),
      working: 0,
      needs: 0,
      blocked: 0,
      review: 0,
      manager: null,
    };
    const onExpand = vi.fn();
    const onGo = vi.fn();
    const { rerender, getByRole } = render(
      <ProjectsHomeCards
        rows={[rowA, rowB]}
        archived={[]}
        expandedId={null}
        onExpand={onExpand}
        onGo={onGo}
        onRestore={vi.fn()}
        renderNeeds={() => <div>needs</div>}
      />,
    );
    expect(getByRole("button", { name: "Preview Alpha" }).getAttribute("aria-expanded")).toBe("false");
    rerender(
      <ProjectsHomeCards
        rows={[rowA, rowB]}
        archived={[]}
        expandedId="p1"
        onExpand={onExpand}
        onGo={onGo}
        onRestore={vi.fn()}
        renderNeeds={() => <div>needs</div>}
      />,
    );
    expect(getByRole("button", { name: "Preview Alpha" }).getAttribute("aria-expanded")).toBe("true");
    expect(getByRole("button", { name: "Preview Beta" }).getAttribute("aria-expanded")).toBe("false");
  });

  it("evicts stale pre-event in-flight reads once per event while coalescing fresh post-event listeners N->1", async () => {
    let resolveStale!: (d: ProjectDetail) => void;
    let resolveFresh!: (d: ProjectDetail) => void;
    const get = vi.fn()
      .mockImplementationOnce(() => new Promise<ProjectDetail>((r) => { resolveStale = r; }))
      .mockImplementationOnce(() => new Promise<ProjectDetail>((r) => { resolveFresh = r; }));
    const source = createTestRuntime({
      projects: { ...createTestRuntime().projects, get },
    }).projects;

    // A stale read is already in flight before a mutation event arrives.
    const stalePromise = readProjectDetailCached(source, "p1");
    expect(get).toHaveBeenCalledTimes(1);

    // Three listeners react to the SAME LENS_PROJECTS_REFRESH_EVENT instance:
    // the first evicts the stale pre-event in-flight promise, and the other two
    // coalesce onto the single fresh post-event fetch instead of evicting it.
    const event = new CustomEvent(LENS_PROJECTS_REFRESH_EVENT, { detail: { id: "p1" } });
    evictProjectDetailCache(source, "p1", event);
    const listener1 = readProjectDetailCached(source, "p1");
    evictProjectDetailCache(source, "p1", event);
    const listener2 = readProjectDetailCached(source, "p1");
    evictProjectDetailCache(source, "p1", event);
    const listener3 = readProjectDetailCached(source, "p1");

    expect(get).toHaveBeenCalledTimes(2);
    expect(listener1).toBe(listener2);
    expect(listener2).toBe(listener3);

    // Late resolution of the stale pre-event promise must not overwrite the fresh cache.
    resolveFresh(makeDetail("p1", "fresh-link"));
    resolveStale(makeDetail("p1", "stale-link"));
    const [freshRes] = await Promise.all([listener1, listener2, listener3, stalePromise]);
    expect(freshRes.runtime_links?.map((l) => l.id)).toEqual(["fresh-link"]);
    expect(getCachedProjectDetail(source, "p1")?.runtime_links?.map((l) => l.id)).toEqual(["fresh-link"]);
  });
});
