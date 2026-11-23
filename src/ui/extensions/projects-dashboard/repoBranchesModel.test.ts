// Branch ownership of a linked repo (C44): detected agent working
// directory, then a user assignment, then the worktree's name, then "last
// commit by"; never guessed from a branch name or an author.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type {
  ProjectRepoBranchesResult,
  ProjectRepoWorktree,
  ProjectWorkspaceOwner,
} from "@/runtime/types/projects";
import {
  admitWorkdirs,
  buildRepoRows,
  normalisePath,
  refusalText,
  repoAgents,
  rowMatches,
  splitBranchName,
  type RepoAgent,
} from "./repoBranchesModel";

const specialist: RepoAgent = { linkId: "l-alpha", name: "alpha", state: "online", live: true };
const bo: RepoAgent = { linkId: "l-bo", name: "bo", state: "offline", live: true };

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
  return { link_kind: "nexus-agent", source: "http://127.0.0.1:7777", target_id: `a_${name}`, name, assigned_at: 1, link_id: linkId };
}

function result(patch: Partial<ProjectRepoBranchesResult> = {}): ProjectRepoBranchesResult {
  return {
    project_id: "p1",
    resource_id: "r1",
    path: "/w/lens",
    default_branch: "main",
    head_branch: "main",
    head_commit: "abc1234",
    branches: [
      { name: "main", commit: "m1", committed_at: 1_000, author_name: "Owner", is_head: true, ahead: 0, behind: 0 },
      { name: "agent/alpha", commit: "a1", committed_at: 5_000, author_name: "Owner", is_head: false, ahead: 2, behind: 0 },
      { name: "agent/bo", commit: "b1", committed_at: 4_000, author_name: "Owner", is_head: false, ahead: 1, behind: 1 },
      { name: "old", commit: "o1", committed_at: 9_000, author_name: "Grace", is_head: false, ahead: null, behind: null },
      { name: "older", commit: "o2", committed_at: 2_000, author_name: "Linus", is_head: false, ahead: null, behind: null },
    ],
    truncated: false,
    branch_limit: 500,
    ahead_behind_partial: false,
    worktrees: [
      worktree("/w/lens", { branch: "main", is_main: true, is_self: true, resource_id: "r1" }),
      worktree("/w/lens/.worktrees/alpha", { branch: "agent/alpha" }),
      worktree("/w/lens-bo", { branch: "agent/bo", resource_id: "r-bo" }),
    ],
    clones: [],
    worktree_of: null,
    assigned: null,
    read_at: 10,
    ...patch,
  };
}

describe("buildRepoRows: the ownership rule", () => {
  it("detects an agent from its working directory, innermost worktree first, inside or exact", () => {
    const rows = buildRepoRows(result(), [specialist, bo], [
      { linkId: "l-alpha", path: "/w/lens/.worktrees/alpha/src/" },
      { linkId: "l-bo", path: "/w/lens-bo/./" },
    ]);
    const byName = new Map(rows.map((row) => [row.name, row]));
    expect(byName.get("agent/alpha")!.owner).toMatchObject({ kind: "detected", agents: [specialist] });
    expect(byName.get("agent/bo")!.owner).toMatchObject({ kind: "detected", agents: [bo] });
    // alpha's directory is inside the main checkout too, but the innermost wins.
    expect(byName.get("main")!.owner).toMatchObject({ kind: "worktree", place: { name: "lens", kind: "main" } });
  });

  it("never guesses an agent from a branch name or a commit author", () => {
    const rows = buildRepoRows(result(), [specialist, bo], []);
    const byName = new Map(rows.map((row) => [row.name, row]));
    expect(byName.get("agent/alpha")!.owner).toMatchObject({ kind: "worktree", place: { name: "alpha" } });
    expect(byName.get("old")!.owner).toEqual({ kind: "last-commit", author: "Grace" });
  });

  it("a detected agent outranks an assignment, which outranks the worktree name", () => {
    const data = result({
      worktrees: [
        worktree("/w/lens", { branch: "main", is_main: true, is_self: true, resource_id: "r1", assigned: owner("bo", "l-bo") }),
        worktree("/w/lens/.worktrees/alpha", { branch: "agent/alpha", resource_id: "r-alpha", assigned: owner("bo", "l-bo") }),
        worktree("/w/lens-bo", { branch: "agent/bo", resource_id: "r-bo" }),
      ],
    });
    const rows = buildRepoRows(data, [specialist, { ...bo, name: "bo-renamed" }], [{ linkId: "l-alpha", path: "/w/lens/.worktrees/alpha" }]);
    const byName = new Map(rows.map((row) => [row.name, row]));
    expect(byName.get("agent/alpha")!.owner.kind).toBe("detected");
    // Assigned: the agent's CURRENT name from the Fleet, the stored one otherwise.
    expect(byName.get("main")!.owner).toMatchObject({ kind: "assigned", name: "bo-renamed", linkId: "l-bo" });
    expect(byName.get("agent/bo")!.owner.kind).toBe("worktree");
  });

  it("shows a stale assignment beside the worktree owner, never as an owner", () => {
    const data = result({
      worktrees: [
        worktree("/w/lens", { branch: "main", is_main: true, is_self: true, resource_id: "r1" }),
        worktree("/w/lens-bo", { branch: "agent/bo", resource_id: "r-bo", assigned: owner("cy", null) }),
      ],
    });
    const row = buildRepoRows(data, [specialist], []).find((item) => item.name === "agent/bo")!;
    expect(row.owner).toMatchObject({ kind: "worktree", place: { name: "lens-bo" } });
    expect(row.stale).toMatchObject({ name: "cy", link_id: null });
    expect(row.rank).toBe(1);
  });

  it("sorts agent-owned first, then worktrees, then the rest, each by most recent commit", () => {
    const rows = buildRepoRows(result(), [specialist, bo], [{ linkId: "l-bo", path: "/w/lens-bo" }]);
    expect(rows.map((row) => [row.name, row.rank])).toEqual([
      ["agent/bo", 0],
      ["agent/alpha", 1],
      ["main", 1],
      ["old", 2],
      ["older", 2],
    ]);
  });

  it("lists a detached worktree and a linked clone as their own rows", () => {
    const data = result({
      worktrees: [
        worktree("/w/lens", { branch: "main", is_main: true, is_self: true, resource_id: "r1" }),
        worktree("/w/lens-loose", { detached: true, commit: "def5678" }),
        worktree("/w/bare", { bare: true, commit: null }),
      ],
      clones: [
        {
          path: "/w/lens-clone",
          name: "lens-clone",
          resource_id: "r-clone",
          branch: "agent/plank",
          commit: "fff0000",
          detached: false,
          assigned: owner("alpha", "l-alpha"),
        },
      ],
    });
    const rows = buildRepoRows(data, [specialist], []);
    const detached = rows.find((row) => row.kind === "detached")!;
    expect(detached).toMatchObject({ name: "def5678", owner: { kind: "worktree", place: { name: "lens-loose" } } });
    const clone = rows.find((row) => row.kind === "clone")!;
    expect(clone).toMatchObject({ name: "agent/plank", owner: { kind: "assigned", name: "alpha" }, rank: 0 });
    expect(clone.places[0]).toMatchObject({ kind: "clone", resourceId: "r-clone" });
    expect(rows.some((row) => row.places.some((place) => place.path === "/w/bare"))).toBe(false);
  });
});

describe("repo branches helpers", () => {
  it("normalises paths lexically", () => {
    expect(normalisePath("/w//lens/./src/../")).toBe("/w/lens");
    expect(normalisePath("/")).toBe("/");
    expect(normalisePath("relative/x")).toBe("relative/x");
  });

  it("admits only the asked links' absolute paths, the first per link", () => {
    const hostile = {
      get linkId(): string {
        throw new Error("boom");
      },
    };
    expect(
      admitWorkdirs(
        [
          { linkId: "l-alpha", path: "/w/lens-alpha" },
          { linkId: "l-alpha", path: "/w/second" },
          { linkId: "l-foreign", path: "/w/x" },
          { linkId: "l-bo", path: "relative" },
          { linkId: "l-bo", path: "/w/bad\npath" },
          hostile,
          null,
        ],
        new Set(["l-alpha", "l-bo"]),
      ),
    ).toEqual([{ linkId: "l-alpha", path: "/w/lens-alpha" }]);
    expect(admitWorkdirs(null, new Set(["l-alpha"]))).toEqual([]);
  });

  it("takes linked agents from the Fleet's link rows, not sessions or unresolved links", () => {
    expect(
      repoAgents([
        { kind: "session" },
        { kind: "link", linkId: "l-alpha", label: "alpha", state: "online", live: true } as never,
        { kind: "link", linkId: "l-old", label: "old", state: "unresolved", live: false } as never,
      ]),
    ).toEqual([{ linkId: "l-alpha", name: "alpha", state: "online", live: true }]);
  });

  it("filters by branch, owner or place name", () => {
    const rows = buildRepoRows(result(), [specialist], [{ linkId: "l-alpha", path: "/w/lens/.worktrees/alpha" }]);
    expect(rows.filter((row) => rowMatches(row, "ALPHA")).map((row) => row.name)).toEqual(["agent/alpha"]);
    expect(rows.filter((row) => rowMatches(row, "grace")).map((row) => row.name)).toEqual(["old"]);
    expect(rows.filter((row) => rowMatches(row, "lens-bo")).map((row) => row.name)).toEqual(["agent/bo"]);
    expect(rows.filter((row) => rowMatches(row, "  ")).length).toBe(rows.length);
  });

  it("strips transport prefixes from the host's refusal", () => {
    expect(refusalText(new Error("Error invoking remote method 'lens': RuntimeError: not a git repository: /w"))).toBe(
      "not a git repository: /w",
    );
  });
});

describe("splitBranchName for middle ellipsis", () => {
  it.each([
    ["", "", ""], ["a", "a", ""], ["main", "ma", "in"],
    ["a🚀b", "a🚀", "b"], ["topic/one", "topic", "/one"],
    ["fix/release/0.1.9", "fix/release", "/0.1.9"],
    ["triage/task-envelope", "triage", "/task-envelope"],
    ["a👩‍💻b", "a👩‍💻", "b"], ["ae\u0301b", "ae\u0301", "b"],
  ])("keeps the beginning and end of %s intact for opposite-edge clipping", (name, start, end) => {
    expect(splitBranchName(name)).toEqual([start, end]);
  });
});

describe("branch table layout", () => {
  const branchStyles = readFileSync(new URL("./repo-branches.css", import.meta.url), "utf8");

  it("uses fixed table columns and single-height rows without a nested scrollport", () => {
    expect(branchStyles).toMatch(/\.lens-repo-branches-list\s*\{[^}]*table-layout:\s*fixed/);
    expect(branchStyles).toMatch(/\.lens-repo-branch\s*\{[^}]*height:\s*[^;]+;/);
    expect(branchStyles).not.toMatch(/(?:max-height|max-block-size):|overflow(?:-y)?:\s*(?:auto|scroll)/);
    expect(branchStyles).not.toMatch(/grid-template-areas:/);
  });
});
