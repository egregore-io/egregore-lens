// @vitest-environment jsdom
import { act, render, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { LensRuntimeProvider, type LensRuntimeContract } from "@/runtime";
import {
  getCachedProjectDetail,
  getCachedProjectsList,
  readProjectDetailCached,
  readProjectsListCached,
} from "./projectReadCache";
import { useBoardLinks } from "@/ui/extensions/action-board/ticketHistory";
import { refreshActionColumns, useActionColumnScopes } from "@/stores/actionColumns/actionColumns";
import type { ActionColumnsResult, BoardLink, ProjectDetail, ProjectMeta } from "@/runtime/types/projects";

function makeProjectMeta(id: string, name: string): ProjectMeta {
  return {
    id,
    name,
    created_at: 1_700_000_000_000,
    updated_at: 1_700_000_000_000,
    session_count: 1,
    description: "",
    status: "active",
    status_revision: 1,
  };
}

function makeProjectDetail(id: string, name: string): ProjectDetail {
  return {
    project: {
      ...makeProjectMeta(id, name),
      description: "",
      status: "active",
      purpose: "Speed test",
      instructions: "",
      trust_policy: {
        default_resource_trust: "trusted",
        allow_cross_resource_file_ops: true,
        allow_shell_in_trusted_repos: true,
        allow_network_connectors: false,
        require_review_for_external_write: false,
      },
      metadata: {},
    },
    resources: [],
    resource_relations: [],
    runtime_links: [],
    work_links: [],
    sessions: [],
  };
}

describe("frontend SWR read cache & IPC deduplication", () => {
  it("dedupes concurrent projects.list & projects.get calls and isolates caches per source object", async () => {
    const listMockA = vi.fn(async () => ({ projects: [makeProjectMeta("p1", "Alpha")] }));
    const getMockA = vi.fn(async (id: string) => makeProjectDetail(id, "Alpha"));
    const sourceA = { list: listMockA, get: getMockA } as unknown as LensRuntimeContract["projects"];
    const sourceB = {
      list: vi.fn(async () => ({ projects: [makeProjectMeta("p2", "Beta")] })),
      get: vi.fn(async (id: string) => makeProjectDetail(id, "Beta")),
    } as unknown as LensRuntimeContract["projects"];

    expect(getCachedProjectsList(sourceA)).toBeNull();
    expect(getCachedProjectDetail(sourceA, "p1")).toBeNull();

    const [l1, l2, l3] = await Promise.all([
      readProjectsListCached(sourceA),
      readProjectsListCached(sourceA),
      readProjectsListCached(sourceA),
    ]);
    expect(listMockA).toHaveBeenCalledTimes(1);
    expect(l1.projects[0]?.id).toBe("p1");
    expect(l2.projects[0]?.id).toBe("p1");
    expect(l3.projects[0]?.id).toBe("p1");
    expect(getCachedProjectsList(sourceA)?.[0]?.name).toBe("Alpha");
    // Separate runtime source stays completely isolated.
    expect(getCachedProjectsList(sourceB)).toBeNull();

    const [d1, d2, d3] = await Promise.all([
      readProjectDetailCached(sourceA, "p1"),
      readProjectDetailCached(sourceA, "p1"),
      readProjectDetailCached(sourceA, "p1"),
    ]);
    expect(getMockA).toHaveBeenCalledTimes(1);
    expect(d1.project.name).toBe("Alpha");
    expect(d2.project.name).toBe("Alpha");
    expect(d3.project.name).toBe("Alpha");
    expect(getCachedProjectDetail(sourceA, "p1")?.project.name).toBe("Alpha");
    expect(getCachedProjectDetail(sourceB, "p1")).toBeNull();
  });

  it("diffs actionColumns scopes incrementally without re-fetching retained scopes, while true remount re-reads", async () => {
    const makeResult = (scope: string): ActionColumnsResult => ({
      project_scope: scope,
      fallback_id: "todo",
      columns: [
        { id: "todo", project_scope: scope, name: "To Do", kind: "not_started", colour: "", position: 0 },
        { id: "done", project_scope: scope, name: "Done", kind: "done", colour: "", position: 1 },
      ],
    });
    const listColumns = vi.fn(async (scope?: string) => makeResult(scope ?? ""));
    const runtime = { actionItems: { listColumns } } as unknown as LensRuntimeContract;

    function Host({ scopes }: { scopes: string[] }) {
      useActionColumnScopes(scopes, true);
      return null;
    }

    function Wrapper({ show, scopes }: { show: boolean; scopes: string[] }) {
      return (
        <LensRuntimeProvider runtime={runtime}>
          {show ? <Host scopes={scopes} /> : null}
        </LensRuntimeProvider>
      );
    }

    const { rerender } = render(<Wrapper show scopes={[""]} />);
    await waitFor(() => expect(listColumns).toHaveBeenCalledTimes(1));

    // Expanding scopes must keep "" retained (no redundant listColumns("") IPC).
    rerender(<Wrapper show scopes={["", "p1"]} />);
    await waitFor(() => expect(listColumns).toHaveBeenCalledTimes(2));
    expect(listColumns).toHaveBeenNthCalledWith(2, "p1");

    // Expanding again adds only "p2" without touching "" or "p1".
    rerender(<Wrapper show scopes={["", "p1", "p2"]} />);
    await waitFor(() => expect(listColumns).toHaveBeenCalledTimes(3));
    expect(listColumns).toHaveBeenNthCalledWith(3, "p2");

    // Unmounting drops refcounts to 0, so a true remount re-reads to pick up external edits.
    rerender(<Wrapper show={false} scopes={["", "p1"]} />);
    rerender(<Wrapper show scopes={["", "p1"]} />);
    await waitFor(() => expect(listColumns).toHaveBeenCalledTimes(5));

    // Explicit refreshActionColumns still re-reads all retained scopes immediately.
    act(() => {
      refreshActionColumns();
    });
    await waitFor(() => expect(listColumns).toHaveBeenCalledTimes(7));
  });

  it("paints ticket board links synchronously on frame 1 on remount via SWR cache", async () => {
    const sampleLink: BoardLink = {
      id: "lnk-1",
      fromId: "item-1",
      kind: "documented_by",
      toType: "doc",
      toRef: "plans/sample-plan.md",
      toVersion: null,
      state: "active",
      origin: "manual",
      metadata: {},
      createdAt: 1_700_000_000,
      updatedAt: 1_700_000_000,
    };
    let resolveSecond: ((value: { links: BoardLink[] }) => void) | null = null;
    const listBoardLinks = vi
      .fn<(id: string) => Promise<{ links: BoardLink[] }>>()
      .mockResolvedValueOnce({ links: [sampleLink] })
      .mockImplementationOnce(
        () => new Promise((resolve) => { resolveSecond = resolve; }),
      );
    const runtime = { actionItems: { listBoardLinks } } as unknown as LensRuntimeContract;

    function Reader({ itemId }: { itemId: string }) {
      const { rows, loading } = useBoardLinks(itemId);
      return <div data-testid="state">{loading ? "loading" : `rows:${rows.length}`}</div>;
    }

    const first = render(
      <LensRuntimeProvider runtime={runtime}>
        <Reader itemId="item-1" />
      </LensRuntimeProvider>,
    );
    await waitFor(() => expect(first.getByTestId("state").textContent).toBe("rows:1"));
    first.unmount();

    // Re-open the same ticket while the background refresh promise is still pending:
    // frame 1 MUST render cached rows immediately without showing "loading".
    const second = render(
      <LensRuntimeProvider runtime={runtime}>
        <Reader itemId="item-1" />
      </LensRuntimeProvider>,
    );
    expect(second.getByTestId("state").textContent).toBe("rows:1");
    await act(async () => {
      resolveSecond?.({ links: [sampleLink, { ...sampleLink, id: "lnk-2" }] });
    });
    await waitFor(() => expect(second.getByTestId("state").textContent).toBe("rows:2"));
  });
});
