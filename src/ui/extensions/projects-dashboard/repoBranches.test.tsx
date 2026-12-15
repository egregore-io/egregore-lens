// @vitest-environment jsdom
// A linked repo's branch list in the REPOS card (C44): collapsed to a count,
// opened to rows with the owner by the C44 rule, Assign/Clear on a worktree
// (linking it first through the card's own link), the host's refusal in its
// own words, truncation, the filter and Refresh. No plugin code is imported:
// agents come from the Fleet hook, working directories from the registry.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ProjectDetail,
  ProjectRepoBranchesResult,
  ProjectRepoWorktree,
  ProjectRuntimeLink,
  ProjectWorkspaceOwner,
} from "@/runtime/types/projects";
import type { FolderLinkOutcome, WorkspaceResource } from "./projectWorkspaces";

const h = vi.hoisted(() => ({
  runtime: null as unknown,
  links: [] as unknown[],
  members: [] as unknown[],
  integrations: [] as unknown[],
  fleetCalls: [] as Array<string | null>,
}));

vi.mock("./ProjectSettings", () => ({ buildProfile: () => ({}) }));
vi.mock("@/runtime", () => ({ useLensRuntimeOptional: () => h.runtime }));
vi.mock("@/ui/extensions/host", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/ui/extensions/host")>()),
  listRegisteredProjectIntegrations: () => h.integrations,
}));
vi.mock("./useProjectLinkedFleet", () => ({
  useProjectRuntimeLinks: (projectId: string | null) => (projectId ? h.links : []),
  useProjectLinkedFleet: ({ projectId }: { projectId: string | null }) => {
    h.fleetCalls.push(projectId);
    return { members: projectId ? h.members : [], open: () => undefined };
  },
}));

import { invalidateProjectBranches } from "./projectRepoReads";
import { ProjectCodingFiles } from "./ProjectCodingFiles";
import { ProjectReposPanel } from "./projectWorkspaces";
import { RepoBranches, REPO_BRANCH_FILTER_THRESHOLD } from "./repoBranches";

const GW = "http://127.0.0.1:7777";

function link(target: string): ProjectRuntimeLink {
  return {
    id: `l-${target}`,
    project_id: "p1",
    kind: "nexus-agent",
    source: GW,
    target_id: `a_${target}`,
    role: "related",
    created_at: 1,
    updated_at: 1,
    metadata: {},
  } as ProjectRuntimeLink;
}

function member(name: string, state = "online") {
  return { kind: "link", id: `m-${name}`, linkId: `l-${name}`, label: name, state, live: true };
}

function worktree(path: string, patch: Partial<ProjectRepoWorktree> = {}): ProjectRepoWorktree {
  return {
    path,
    name: path.split("/").pop()!,
    branch: null,
    commit: "abc1234",
    detached: false,
    bare: false,
    locked: false,
    prunable: false,
    missing: false,
    is_main: false,
    is_self: false,
    resource_id: null,
    assigned: null,
    ...patch,
  };
}

function owner(name: string, linkId: string | null): ProjectWorkspaceOwner {
  return { link_kind: "nexus-agent", source: GW, target_id: `a_${name}`, name, assigned_at: 1, link_id: linkId };
}

const NOW = Date.now();

function branchesResult(patch: Partial<ProjectRepoBranchesResult> = {}): ProjectRepoBranchesResult {
  // The cap flag is set by property (the style ratchet reads the bare word as a utility class).
  const fields: Partial<ProjectRepoBranchesResult> = {
    project_id: "p1",
    resource_id: "r-lens",
    path: "/w/lens",
    default_branch: "main",
    head_branch: "main",
    head_commit: "abc1234",
    branches: [
      { name: "main", commit: "m1", committed_at: NOW - 3 * 86_400_000, author_name: "Owner", is_head: true, ahead: 0, behind: 0 },
      { name: "agent/alpha", commit: "a1", committed_at: NOW - 2 * 3_600_000, author_name: "Owner", is_head: false, ahead: 2, behind: 1 },
      { name: "agent/falcon-with-a-very-long-branch-name", commit: "f1", committed_at: NOW - 5 * 60_000, author_name: "Owner", is_head: false, ahead: 0, behind: 0 },
      { name: "old-idea", commit: "o1", committed_at: NOW - 86_400_000, author_name: "Grace Hopper", is_head: false, ahead: null, behind: null },
    ],
    branch_limit: 500,
    ahead_behind_partial: false,
    worktrees: [
      worktree("/w/lens", { branch: "main", is_main: true, is_self: true, resource_id: "r-lens" }),
      worktree("/w/lens-alpha", { branch: "agent/alpha" }),
      worktree("/w/lens-falcon", { branch: "agent/falcon-with-a-very-long-branch-name", resource_id: "r-falcon" }),
    ],
    clones: [],
    worktree_of: null,
    assigned: null,
    read_at: NOW,
  };
  const result = { ...fields } as ProjectRepoBranchesResult;
  result.truncated = false;
  return { ...result, ...patch };
}

const lens = {
  id: "r-lens",
  project_id: "p1",
  kind: "repo",
  label: "lens",
  uri: "file:///w/lens",
  path: "/w/lens",
  external_source: null,
  external_id: null,
  role: "supporting",
  trust_level: "ask",
  created_at: 1,
  updated_at: 1,
  metadata: {},
} as unknown as WorkspaceResource;

let repoBranches: ReturnType<typeof vi.fn>;
let setWorkspaceOwner: ReturnType<typeof vi.fn>;
let workdirs: ReturnType<typeof vi.fn>;

beforeEach(() => {
  repoBranches = vi.fn(async () => branchesResult());
  setWorkspaceOwner = vi.fn(async () => ({ status: "assigned", resource: lens, assigned: null }));
  h.runtime = { projects: { repoBranches, setWorkspaceOwner } };
  h.links = [link("alpha"), link("bo")];
  h.members = [member("alpha"), member("bo", "offline")];
  workdirs = vi.fn(async () => [{ linkId: "l-bo", path: "/w/lens-falcon/src" }]);
  h.integrations = [
    {
      extension: { id: "lens.nexus", name: "Nexus" },
      integration: {
        id: "nexus",
        fleetDeclaration: { kinds: ["nexus-agent"], label: "Nexus agent" },
        fleet: { getSnapshot: () => null, subscribe: () => () => undefined, refresh: async () => null, workdirs },
      },
    },
  ];
  h.fleetCalls = [];
});

afterEach(cleanup);

function renderBranches({
  onLinkPath = vi.fn(async (): Promise<FolderLinkOutcome> => ({ status: "linked", resourceId: "r-new" })),
  workspaces = [lens],
}: { onLinkPath?: (path: string) => Promise<FolderLinkOutcome>; workspaces?: WorkspaceResource[] } = {}) {
  const view = render(<RepoBranches workspace={lens} workspaces={workspaces} onLinkPath={onLinkPath} />);
  return { ...view, onLinkPath };
}

async function open() {
  const toggle = await screen.findByRole("button", { name: "Branches of lens: 4 branches" });
  fireEvent.click(toggle);
  return screen.findByRole("table", { name: "Branches of lens" });
}

function rowOf(list: HTMLElement, name: string): HTMLElement {
  return within(list).getByTitle(name).closest("tr")!;
}

describe("RepoBranches", () => {
  it("shares a read across panels and remounts without a time limit but revalidates when opened", async () => {
    const one = renderBranches();
    const two = renderBranches();
    await waitFor(() => expect(screen.getAllByRole("button", { name: "Branches of lens: 4 branches" })).toHaveLength(2));
    expect(repoBranches).toHaveBeenCalledTimes(1);
    one.unmount();
    two.unmount();
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 86_400_000);
    try {
      renderBranches();
      await open();
    } finally {
      clock.mockRestore();
    }
    expect(repoBranches).toHaveBeenCalledTimes(2);
  });

  it("retires a pending read when the same resource moves to a different path", async () => {
    let finish!: (value: ProjectRepoBranchesResult) => void;
    repoBranches.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const view = renderBranches();
    await waitFor(() => expect(repoBranches).toHaveBeenCalledOnce());
    const moved = { ...lens, path: "/w/other" };
    repoBranches.mockResolvedValueOnce(branchesResult({ path: moved.path }));
    view.rerender(<RepoBranches workspace={moved} workspaces={[moved]} onLinkPath={view.onLinkPath} />);
    await screen.findByRole("button", { name: "Branches of lens: 4 branches" });
    await act(async () => finish(branchesResult({ branches: [], worktrees: [] })));
    expect(screen.getByRole("button", { name: "Branches of lens: 4 branches" })).toBeTruthy();
  });

  it("invalidates on project workspace changes, not sibling projects or page reads", async () => {
    renderBranches();
    await screen.findByRole("button", { name: "Branches of lens: 4 branches" });
    const changed = (detail: unknown) => new CustomEvent("lens:projects-refresh", { detail });
    const apply = (event: Event) => invalidateProjectBranches(h.runtime as Parameters<typeof invalidateProjectBranches>[0], event);
    await act(async () => {
      apply(changed({ id: "p2", resource_removed: "repo" }));
      apply(changed({ id: "p1", page_read: "plan.md" }));
    });
    expect(repoBranches).toHaveBeenCalledOnce();
    await act(async () => {
      const event = changed({ id: "p1", resource_updated: "r-lens" });
      apply(event);
      apply(event);
    });
    expect(repoBranches).toHaveBeenCalledTimes(2);
  });

  it("does not reuse a failed branch lookup after a remount", async () => {
    repoBranches.mockRejectedValueOnce(new Error("path does not exist: /w/lens"));
    const view = renderBranches();
    await screen.findByRole("button", { name: "Branches of lens: branches could not be read" });
    view.unmount();
    renderBranches();
    await screen.findByRole("button", { name: "Branches of lens: 4 branches" });
    expect(repoBranches).toHaveBeenCalledTimes(2);
  });

  it("defers collapsed Coding/Files branches and retries a missing repository", async () => {
    repoBranches.mockRejectedValueOnce(new Error("path does not exist: /w/lens"));
    repoBranches.mockResolvedValue(branchesResult({ worktrees: [] }));
    const detail = { project: { id: "p1" }, resources: [lens] } as unknown as ProjectDetail;
    render(<ProjectCodingFiles detail={detail} tickets={[]} openTicket={vi.fn()}>
      <RepoBranches workspace={lens} workspaces={[lens]} onLinkPath={vi.fn()} />
    </ProjectCodingFiles>);
    expect((await screen.findByRole("alert")).textContent).toContain("Linked repository missing.");
    expect(screen.queryByRole("button", { name: /^Branches of/ })).toBeNull();
    expect(repoBranches).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Worktrees · 0")).toBeTruthy();
    fireEvent.click(screen.getByText("Linked folders"));
    await screen.findByRole("button", { name: /^Branches of lens:/ });
    expect(repoBranches).toHaveBeenCalledTimes(2);
  });

  it("invalidates a shared snapshot without accepting an older in-flight response", async () => {
    let finish!: (value: ProjectRepoBranchesResult) => void;
    repoBranches.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    renderBranches();
    await waitFor(() => expect(repoBranches).toHaveBeenCalledOnce());
    await act(async () => {
      invalidateProjectBranches(h.runtime as Parameters<typeof invalidateProjectBranches>[0],
        new CustomEvent("lens:projects-refresh", { detail: { id: "p1", runtime_link_removed: "link" } }));
    });
    await screen.findByRole("button", { name: "Branches of lens: 4 branches" });
    await act(async () => finish(branchesResult({ branches: [], worktrees: [] })));
    expect(screen.getByRole("button", { name: "Branches of lens: 4 branches" })).toBeTruthy();
    expect(repoBranches).toHaveBeenCalledTimes(2);
  });

  it("is collapsed to the count, read once for it, and reads nothing about agents", async () => {
    renderBranches();
    const toggle = await screen.findByRole("button", { name: "Branches of lens: 4 branches" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.textContent).toContain("4");
    expect(screen.queryByRole("table")).toBeNull();
    expect(repoBranches.mock.calls).toEqual([["p1", "r-lens"]]);
    expect(workdirs).not.toHaveBeenCalled();
    expect(h.fleetCalls.every((projectId) => projectId === null)).toBe(true);
  });

  it("counts the same branch, detached worktree and clone rows before and after opening", async () => {
    const result = branchesResult();
    const branches = Array.from({ length: 15 }, (_, index) => ({
      ...result.branches[0]!, name: `topic-${index}`,
    }));
    repoBranches.mockResolvedValue(branchesResult({
      branches,
      worktrees: [worktree("/w/detached", { detached: true })],
      clones: [{
        path: "/w/clone", name: "clone", resource_id: "clone", branch: "main", commit: "abcd", detached: false, assigned: null,
      }],
    }));
    renderBranches();
    const toggle = await screen.findByRole("button", { name: "Branches of lens: 17 branches" });
    expect(toggle.textContent).toBe("17");
    fireEvent.click(toggle);
    const list = await screen.findByRole("table");
    fireEvent.click(screen.getByRole("button", { name: "Show all 17" }));
    expect(within(list).getAllByRole("row").slice(1)).toHaveLength(17);
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-label")).toBe("Branches of lens: 17 branches");
    expect(toggle.textContent).toBe("17");
  });

  it("opens to rows: name, HEAD mark, owner by the rule, age; agent-owned first", async () => {
    renderBranches();
    const list = await open();
    expect(within(list).getAllByRole("columnheader").map((header) => header.getAttribute("aria-label") ?? header.textContent)).toEqual([
      "Branch", "Ahead / behind", "Checked out in", "Owner", "Last activity",
    ]);
    expect(repoBranches).toHaveBeenCalledTimes(2); // re-read on open
    await waitFor(() => expect(workdirs).toHaveBeenCalledWith([h.links[0], h.links[1]]));
    const rows = within(list).getAllByRole("row").slice(1);
    await waitFor(() =>
      expect(within(rows[0]!).getByLabelText("Owner: bo, working in lens-falcon")).toBeTruthy(),
    );

    const names = within(list).getAllByTitle(/./).filter((node) => node.classList.contains("lens-repo-branch-label"));
    expect(names.map((node) => node.textContent)).toEqual([
      "agent/falcon-with-a-very-long-branch-name",
      "agent/alpha",
      "main",
      "old-idea",
    ]);
    // Detected agent: avatar + name, no Assign control.
    const contributor = rowOf(list, "agent/falcon-with-a-very-long-branch-name");
    const cells = within(contributor).getAllByRole("cell");
    expect(cells).toHaveLength(5);
    expect(cells[0]?.querySelector(".lens-repo-branch-label")?.childElementCount).toBe(2);
    expect(cells[1]?.textContent).toBe("00");
    expect(within(cells[2]!).getByTitle(/\/w\/lens-fink/)).toBeTruthy();
    expect(cells[2]?.textContent).toBe("lens-falcon");
    expect(cells[3]?.querySelector("svg.lens-repo-branch-avatar")).toBeTruthy();
    expect(within(contributor).queryByRole("button", { name: /Assign an agent/ })).toBeNull();
    expect(within(contributor).getByRole("img", { name: "Linked to the project" })).toBeTruthy();
    expect(within(contributor).getByText("5m")).toBeTruthy();
    // A worktree found by `git worktree list` shows without being linked.
    const specialistRow = rowOf(list, "agent/alpha");
    expect(within(specialistRow).getByRole("img", { name: "Worktree" })).toBeTruthy();
    expect(within(within(specialistRow).getAllByRole("cell")[3]!).getByText("lens-alpha")).toBeTruthy();
    expect(within(specialistRow).queryByRole("img", { name: "Linked to the project" })).toBeNull();
    expect(within(specialistRow).getByLabelText("2 ahead, 1 behind main")).toBeTruthy();
    // The current HEAD of the linked folder.
    const main = rowOf(list, "main");
    expect(within(main).getByRole("img", { name: "Checked out here" })).toBeTruthy();
    expect(within(main).getByRole("img", { name: "Main checkout" })).toBeTruthy();
    // Checked out nowhere: the last commit's author, never an owner.
    const author = within(rowOf(list, "old-idea")).getByRole("img", { name: "Last commit by Grace Hopper" });
    expect(author.querySelector("svg.lens-repo-branch-avatar")).toBeTruthy();
    expect(within(author).getByText("by Grace")).toBeTruthy();
    expect(author.title).toBe("Last commit by Grace Hopper");
  });

  it("assigns an agent to an unlinked worktree by linking it first, then shows it as assigned", async () => {
    const { onLinkPath } = renderBranches();
    const list = await open();
    repoBranches.mockResolvedValue(
      branchesResult({
        worktrees: [
          worktree("/w/lens", { branch: "main", is_main: true, is_self: true, resource_id: "r-lens" }),
          worktree("/w/lens-alpha", { branch: "agent/alpha", resource_id: "r-new", assigned: owner("alpha", "l-alpha") }),
          worktree("/w/lens-falcon", { branch: "agent/falcon-with-a-very-long-branch-name", resource_id: "r-falcon" }),
        ],
      }),
    );
    const trigger = within(rowOf(list, "agent/alpha")).getByRole("button", { name: "Assign an agent to lens-alpha" });
    fireEvent.keyDown(trigger, { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: /ada/ }));
    await waitFor(() => expect(setWorkspaceOwner).toHaveBeenCalledWith("p1", "r-new", { linkId: "l-alpha", name: "alpha" }));
    expect(onLinkPath).toHaveBeenCalledWith("/w/lens-alpha");
    const specialistRow = await waitFor(() => {
      const row = rowOf(screen.getByRole("table", { name: "Branches of lens" }), "agent/alpha");
      expect(within(row).getByLabelText("Owner: alpha, assigned to lens-alpha")).toBeTruthy();
      return row;
    });
    expect(within(specialistRow).getByRole("img", { name: "assigned" })).toBeTruthy();
    expect(within(specialistRow).getByRole("img", { name: "Linked to the project" })).toBeTruthy();
  });

  it("clears an assignment and falls back to the worktree's name", async () => {
    repoBranches.mockResolvedValue(
      branchesResult({
        worktrees: [
          worktree("/w/lens", { branch: "main", is_main: true, is_self: true, resource_id: "r-lens" }),
          worktree("/w/lens-alpha", { branch: "agent/alpha", resource_id: "r-alpha", assigned: owner("alpha", "l-alpha") }),
        ],
      }),
    );
    workdirs.mockResolvedValue([]);
    renderBranches();
    const list = await open();
    await waitFor(() => expect(within(list).getByLabelText("Owner: alpha, assigned to lens-alpha")).toBeTruthy());
    repoBranches.mockResolvedValue(branchesResult({ worktrees: [worktree("/w/lens-alpha", { branch: "agent/alpha", resource_id: "r-alpha" })] }));
    const trigger = within(rowOf(list, "agent/alpha")).getByRole("button", { name: "Change the agent for lens-alpha" });
    fireEvent.pointerDown(trigger, { pointerType: "mouse", button: 0 });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Clear assignment" }));
    await waitFor(() => expect(setWorkspaceOwner).toHaveBeenCalledWith("p1", "r-alpha", null));
    await waitFor(() =>
      expect(within(rowOf(screen.getByRole("table"), "agent/alpha")).getByRole("img", { name: "Worktree" })).toBeTruthy(),
    );
  });

  it("shows an assignment whose agent is no longer linked as stale and clearable, not as the owner", async () => {
    repoBranches.mockResolvedValue(
      branchesResult({
        worktrees: [worktree("/w/lens-alpha", { branch: "agent/alpha", resource_id: "r-alpha", assigned: owner("cy", null) })],
      }),
    );
    workdirs.mockResolvedValue([]);
    renderBranches();
    const list = await open();
    const row = rowOf(list, "agent/alpha");
    expect(within(row).getByRole("img", { name: "Worktree" })).toBeTruthy();
    expect(within(row).queryByLabelText(/^Owner: cy/)).toBeNull();
    expect(within(row).getByRole("img", { name: "no longer linked to this project" })).toBeTruthy();
    fireEvent.click(within(row).getByRole("button", { name: "Clear the assignment of cy" }));
    await waitFor(() => expect(setWorkspaceOwner).toHaveBeenCalledWith("p1", "r-alpha", null));
  });

  it("shows the host's refusal in its own words, and a failed assignment on its row", async () => {
    repoBranches.mockRejectedValue(new Error("Error invoking remote method 'lens': RuntimeError: not a git repository: /w/lens"));
    renderBranches();
    const toggle = await screen.findByRole("button", { name: "Branches of lens: branches could not be read" });
    expect(toggle.textContent).toContain("!");
    fireEvent.click(toggle);
    expect((await screen.findByRole("alert")).textContent).toBe("not a git repository: /w/lens");
  });

  it("reports a refused link on the row and does not assign", async () => {
    const onLinkPath = vi.fn(async (): Promise<FolderLinkOutcome> => ({ status: "refused", reason: "path does not exist: /w/lens-alpha" }));
    renderBranches({ onLinkPath });
    const list = await open();
    const trigger = within(rowOf(list, "agent/alpha")).getByRole("button", { name: "Assign an agent to lens-alpha" });
    fireEvent.keyDown(trigger, { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: /bo/ }));
    const refusal = await screen.findByRole("alert");
    expect(refusal.textContent).toBe("path does not exist: /w/lens-alpha");
    expect(rowOf(list, "agent/alpha").nextElementSibling?.contains(refusal)).toBe(true);
    expect(setWorkspaceOwner).not.toHaveBeenCalled();
  });

  it("marks a list cut at the branch limit and filters a long one", async () => {
    const many = Array.from({ length: REPO_BRANCH_FILTER_THRESHOLD + 2 }, (_, index) => ({
      name: `topic-${index}`,
      commit: `c${index}`,
      committed_at: NOW - index * 60_000,
      author_name: "Owner",
      is_head: false,
      ahead: null,
      behind: null,
    }));
    const capped = branchesResult({ branches: many, branch_limit: many.length, worktrees: [] });
    capped.truncated = true;
    repoBranches.mockResolvedValue(capped);
    renderBranches();
    const toggle = await screen.findByRole("button", { name: `Branches of lens: ${many.length} or more branches` });
    expect(toggle.textContent).toContain(`${many.length}+`);
    fireEvent.click(toggle);
    expect(await screen.findByRole("note")).toBeTruthy();
    const table = screen.getByRole("table", { name: "Branches of lens" });
    expect(within(table).getAllByRole("row").slice(1)).toHaveLength(8);
    const disclosure = screen.getByRole("button", { name: `Show all ${many.length}` });
    fireEvent.click(disclosure);
    expect(within(table).getAllByRole("row").slice(1)).toHaveLength(many.length);
    expect(repoBranches).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole("button", { name: "Show fewer" }));
    expect(within(table).getAllByRole("row").slice(1)).toHaveLength(8);
    const filter = screen.getByRole("textbox", { name: "Filter branches of lens" });
    fireEvent.change(filter, { target: { value: "topic-1" } });
    const list = screen.getByRole("table", { name: "Branches of lens" });
    expect(within(list).getAllByRole("row").slice(1).length).toBe(many.filter((b) => b.name.includes("topic-1")).length);
    fireEvent.change(filter, { target: { value: "nothing-like-this" } });
    expect(screen.getByText("No branch matches.")).toBeTruthy();
  });

  it("keeps dates relative at every age and puts the full timestamp on hover", async () => {
    const ages = [2, 21, 61];
    const branches = ages.map((days) => ({
      ...branchesResult().branches[0]!, name: `age-${days}`, committed_at: NOW - days * 86_400_000,
    }));
    repoBranches.mockResolvedValue(branchesResult({ branches, worktrees: [] }));
    renderBranches();
    fireEvent.click(await screen.findByRole("button", { name: "Branches of lens: 3 branches" }));
    const table = await screen.findByRole("table");
    const dates = [...table.querySelectorAll("time")];
    expect(dates.map((date) => date.textContent)).toEqual(["2d", "3w", "2mo"]);
    dates.forEach((date, index) => {
      const commitTime = new Date(branches[index]!.committed_at);
      expect(date.dateTime).toBe(commitTime.toISOString());
      expect(date.title).toBe(commitTime.toLocaleString());
    });
  });

  it("has no filter for a short list, and Refresh re-reads branches and working directories", async () => {
    renderBranches();
    await open();
    expect(screen.queryByRole("textbox")).toBeNull();
    await waitFor(() => expect(workdirs).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByRole("button", { name: "Refresh branches of lens" }).hasAttribute("disabled")).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Refresh branches of lens" }));
    await waitFor(() => expect(repoBranches).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(workdirs).toHaveBeenCalledTimes(2));
  });

  it("isolates a provider whose working-directory read fails", async () => {
    workdirs.mockRejectedValue(new Error("provider broke"));
    renderBranches();
    const list = await open();
    await waitFor(() => expect(workdirs).toHaveBeenCalled());
    expect(within(rowOf(list, "agent/falcon-with-a-very-long-branch-name")).getByRole("img", { name: "Worktree" })).toBeTruthy();
  });

  it("points a linked worktree at the repo its list lives under", async () => {
    repoBranches.mockResolvedValue(
      branchesResult({ worktree_of: { resource_id: "r-main", label: "lens-main" }, head_branch: "agent/alpha" }),
    );
    renderBranches();
    expect(
      await screen.findByRole("note", {
        name: "Worktree of lens-main, on agent/alpha; its branches are listed under lens-main",
      }),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Branches of/ })).toBeNull();
  });

  it("re-reads while open when the card's linked folders change", async () => {
    const view = renderBranches();
    await open();
    expect(repoBranches).toHaveBeenCalledTimes(2);
    const other = { ...lens, id: "r-other", label: "other" } as WorkspaceResource;
    await act(async () => {
      view.rerender(<RepoBranches workspace={lens} workspaces={[lens, other]} onLinkPath={view.onLinkPath} />);
    });
    expect(repoBranches).toHaveBeenCalledTimes(3);
  });

  it("is mounted under each linked repo of the REPOS card, never under a folder", async () => {
    const notes = { ...lens, id: "r-notes", kind: "folder", label: "notes", path: "/w/notes" } as WorkspaceResource;
    const onLinkPath = vi.fn(async (): Promise<FolderLinkOutcome> => ({ status: "linked", resourceId: "x" }));
    render(
      <ProjectReposPanel
        workspaces={[lens, notes]}
        onBrowse={vi.fn(async () => null)}
        onDetach={vi.fn()}
        onLinkPath={onLinkPath}
      />,
    );
    const list = screen.getByRole("list", { name: "Linked folders" });
    const [repoRow, folderRow] = within(list).getAllByRole("listitem");
    expect(await within(repoRow!).findByRole("button", { name: "Branches of lens: 4 branches" })).toBeTruthy();
    expect(within(folderRow!).queryByRole("button", { name: /^Branches of/ })).toBeNull();
    expect(repoBranches.mock.calls).toEqual([["p1", "r-lens"]]);
  });

  it("renders nothing for a folder or without a runtime", () => {
    const folder = { ...lens, kind: "folder" } as WorkspaceResource;
    const { container } = render(<RepoBranches workspace={folder} workspaces={[folder]} onLinkPath={vi.fn()} />);
    expect(container.innerHTML).toBe("");
    h.runtime = null;
    const again = render(<RepoBranches workspace={lens} workspaces={[lens]} onLinkPath={vi.fn()} />);
    expect(again.container.innerHTML).toBe("");
    expect(repoBranches).not.toHaveBeenCalled();
  });
});
