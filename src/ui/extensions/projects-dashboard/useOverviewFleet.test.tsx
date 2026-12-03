// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { ProjectDetail, ProjectManagerState, ProjectRuntimeLink } from "@/runtime/types/projects";
import type { ProjectFleetLinkMember } from "./projectFleet";
const getManager = vi.hoisted(() => vi.fn());
const runtime = { projects: { getManager } };
vi.mock("@/runtime", () => ({ useLensRuntimeOptional: () => runtime }));
const open = vi.fn();
let members: ProjectFleetLinkMember[] = [];
let hasFleetProvider = true;
vi.mock("./useProjectLinkedFleet", () => ({ useProjectLinkedFleet: () => ({ members, open, hasFleetProvider }) }));
import { useOverviewFleet } from "./OverviewRightColumn";
afterEach(cleanup);

it("resolves the PM by the full link identity, rejects stale reads and counts confirmed activity only", async () => {
  const link = { id: "row", project_id: "p1", kind: "agent", target_id: "a1", source: "gateway", metadata: {} } as ProjectRuntimeLink;
  const state = { project_id: "p1", status: "set", link: { link_row_id: "row", kind: "agent", target_id: "a1", source: "gateway" } } as ProjectManagerState;
  let release!: (state: ProjectManagerState) => void;
  getManager.mockResolvedValueOnce(state).mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  members = [{ kind: "link", id: "one", linkId: "row", label: "Alpha", live: true, openable: true, state: "online", activity: "working", currentWork: "Fix T-7" },
    { kind: "link", id: "two", linkId: "idle", label: "Max", live: true, openable: true, state: "online" },
    { kind: "link", id: "off", linkId: "down", label: "Bo", live: false, state: "unavailable" }] as ProjectFleetLinkMember[];
  const detail = { project: { id: "p1" }, runtime_links: [link] } as ProjectDetail;
  const { result, rerender } = renderHook(({ detail }) => useOverviewFleet({ projectId: "p1", detail, sessions: [], onOpenSession: vi.fn() }), { initialProps: { detail } });
  await waitFor(() => expect(result.current.manager?.name).toBe("Alpha"));
  expect(result.current.working).toBe(1);
  expect(result.current.rows.find(r => r.name === "Alpha")?.text).toBe("Fix T-7");
  result.current.manager!.open?.();
  expect(open).toHaveBeenCalledWith(members[0]);
  rerender({ detail: { ...detail, runtime_links: [{ ...link, target_id: "reassigned" }] } });
  expect(result.current.manager).toBeNull();
  await waitFor(() => expect(getManager).toHaveBeenCalledTimes(2));
  await act(async () => release(state));
  expect(result.current.manager).toBeNull();
});

it("keeps work unknown for online-only presence or an unregistered Fleet provider", async () => {
  const detail = { project: { id: "p1" }, runtime_links: [{ id: "l1", project_id: "p1" }] } as ProjectDetail;
  getManager.mockResolvedValue(null);
  hasFleetProvider = true;
  members = [{ id: "l1", linkId: "l1", state: "online", label: "Ali", live: true, openable: true }] as ProjectFleetLinkMember[];
  const { result, rerender } = renderHook(() => useOverviewFleet({ projectId: "p1", detail, sessions: [], onOpenSession: vi.fn() }));
  expect(result.current.working).toBeNull();
  expect(result.current.partial).toBe(true);
  hasFleetProvider = false;
  members = [];
  rerender();
  expect(result.current.working).toBeNull();
  expect(result.current.partial).toBe(true);
  await act(async () => {});
});

it("counts every agent the Projects bar draws a live dot for, and is unknown only when its sources are (Scribe gate 2, fix 2)", async () => {
  const detail = { project: { id: "p1" }, runtime_links: [{ id: "l1", project_id: "p1" }] } as ProjectDetail;
  getManager.mockResolvedValue(null);
  hasFleetProvider = true;
  // Live presence without a work report, a stopped and an unreachable agent: the bar
  // draws a live dot for the first two (online) only.
  members = [
    { id: "a", linkId: "a", state: "online", label: "Ali", live: true, openable: true },
    { id: "b", linkId: "b", state: "online", label: "Beacon", live: true, openable: true, activity: "working" },
    { id: "c", linkId: "c", state: "offline", label: "Cy", live: true, openable: true },
    { id: "d", linkId: "d", state: "unavailable", label: "Di", live: false, openable: true },
  ] as ProjectFleetLinkMember[];
  const running = { id: "s1", project_id: "p1", agent_name: "Eve", is_running: true } as never;
  let sessions: unknown[] | null = [running];
  const { result, rerender } = renderHook(() => useOverviewFleet({ projectId: "p1", detail, sessions: sessions as never, onOpenSession: vi.fn() }));
  expect(result.current.active).toBe(3);
  expect(result.current.rows.map(row => row.name)).toEqual(["Ali", "Beacon", "Eve"]);
  expect(result.current.sourceUnknown).toBe(false);
  // The session list not read yet: what is known still counts, flagged as a floor.
  sessions = null;
  rerender();
  expect(result.current.active).toBe(2);
  expect(result.current.sourceUnknown).toBe(true);
  // No Fleet provider for the links and no sessions: unknown, and the bar has no live dots either.
  hasFleetProvider = false;
  members = [];
  rerender();
  expect(result.current.active).toBeNull();
  await act(async () => {});
});
