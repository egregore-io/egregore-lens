// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ProjectManagerState, ProjectRuntimeLink } from "@/runtime/types/projects";
import type { ProjectFleetLinkMember } from "./projectFleet";

const readManager = vi.hoisted(() => vi.fn());
const runtime = { projects: { getManager: readManager } };
const open = vi.hoisted(() => vi.fn());
const row: ProjectRuntimeLink = { role: "related", created_at: 0, updated_at: 0, provider_id: null, integration_id: null, id: "row", project_id: "p1", kind: "agent-link", source: "gateway", target_id: "agent", metadata: { label: "Ada" } };
const designation = { project_id: "p1", status: "set", link: { link_row_id: "row", kind: row.kind, source: row.source, target_id: row.target_id } } as ProjectManagerState;
const ada = { id: "member", linkId: "row", kind: "link", label: "Ada", state: "online", live: true, openable: true, activity: "working" } as ProjectFleetLinkMember;
let links: readonly ProjectRuntimeLink[] = [];
let members: ProjectFleetLinkMember[] = [];
let loaded = true;
const isCurrent = () => loaded;
vi.mock("@/runtime", () => ({ useLensRuntime: () => runtime }));
vi.mock("./useProjectLinkedFleet", () => ({
  useProjectLinkedFleetAndLinks: () => ({ links, members, open, loaded, isCurrent, hasFleetProvider: true }),
}));
import { ProjectsFleetCompactingBadge, ProjectsHomeManagerAvatar, useProjectsHomeFleet } from "./ProjectsHomeFleet";

beforeEach(() => {
  links = [row];
  members = [ada];
  loaded = true;
  readManager.mockReset().mockResolvedValue(designation);
  open.mockClear();
});
afterEach(cleanup);

it("opens the exact designated Fleet member in its provider chat without expanding its card", async () => {
  const expand = vi.fn();
  function Card() {
    const fleet = useProjectsHomeFleet("p1");
    return <div onClick={expand}><ProjectsHomeManagerAvatar projectName="Lens" fleet={fleet} /></div>;
  }
  render(<Card />);
  fireEvent.click(await screen.findByRole("button", { name: "Chat with Ada, project manager of Lens" }));
  expect(open).toHaveBeenCalledWith(ada);
  expect(expand).not.toHaveBeenCalled();
});

it("rejects replacement identities and a late manager read from the previous project", async () => {
  let finish!: (state: ProjectManagerState) => void;
  readManager.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const { result, rerender } = renderHook(({ id }) => useProjectsHomeFleet(id), { initialProps: { id: "p1" } });
  await waitFor(() => expect(readManager).toHaveBeenCalledWith("p1"));
  links = [{ ...row, project_id: "p2" }];
  readManager.mockResolvedValue({ ...designation, project_id: "p2", link: { ...designation.link, target_id: "reassigned" } });
  rerender({ id: "p2" });
  await waitFor(() => expect(readManager).toHaveBeenCalledWith("p2"));
  await act(async () => finish(designation));
  expect(result.current.manager).toBeNull();
});

it("counts confirmed working agents; online alone, waiting and offline do not count", async () => {
  members = [ada, { ...ada, linkId: "online", activity: undefined }, { ...ada, linkId: "waiting", activity: "waiting" }, { ...ada, linkId: "offline", activity: undefined, state: "offline" }];
  const hook = renderHook(() => useProjectsHomeFleet("p1"));
  expect(hook.result.current.working).toBe(1);
  members = [];
  links = [];
  loaded = false;
  hook.rerender();
  expect(hook.result.current.working).toBeNull();
  loaded = true;
  hook.rerender();
  expect(hook.result.current.working).toBe(0);
});

it("withdraws the previous manager while a new link capture is resolving", async () => {
  const { result, rerender } = renderHook(() => useProjectsHomeFleet("p1"));
  await waitFor(() => expect(result.current.manager).toBe(ada));
  let finish!: (value: ProjectManagerState) => void;
  readManager.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  links = [...links];
  rerender();
  expect(result.current.manager).toBeNull();
  await act(async () => finish({ ...designation, status: "unset", link: null }));
  expect(result.current.manager).toBeNull();
});

it("retains confirmed work when another linked agent has unavailable presence", () => {
  members = [ada, { ...ada, linkId: "unseen", activity: undefined, state: "unavailable" }];
  const hook = renderHook(() => useProjectsHomeFleet("p1"));
  expect(hook.result.current.working).toBe(1);
  members = [members[1]!];
  hook.rerender();
  expect(hook.result.current.working).toBeNull();
});

it("renders the projects fleet compacting badge with trigger and waiting count tooltip", () => {
  render(<ProjectsFleetCompactingBadge compacting={{ trigger: "auto", waitingCount: 2 }} />);
  const badge = screen.getByTestId("projects-fleet-compacting");
  expect(badge.textContent).toContain("Compacting");
  expect(badge.getAttribute("title")).toBe("Compacting context · auto · 2 waiting");
});
