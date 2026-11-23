import type { ProjectAgentWorkdir, ProjectFleetLinkState } from "@/ports";
import type {
  ProjectRepoBranchesResult,
  ProjectWorkspaceOwner,
} from "@/runtime/types/projects";
import type { ProjectFleetLinkMember } from "./projectFleet";

/**
 * Who owns a branch of a linked repo (C44 "Branch ownership"). The rule, in
 * order, for the directory a branch is checked out in (a worktree, the main
 * checkout, or a linked clone):
 *
 * a1. DETECTED: a linked agent whose reported working directory is that
 *     directory or inside it (paths compared after lexical normalisation;
 *     with nested directories the innermost wins). Only when the agent's
 *     provider reports working directories.
 * a2. ASSIGNED: the agent the user assigned to that directory (stored on the
 *     linked resource), while the agent is still linked to the project. An
 *     assignment whose agent is no longer linked is STALE: shown muted and
 *     clearable, never as an owner.
 * b.  WORKTREE: the directory's name, when no agent is known.
 * c.  A branch checked out nowhere has no owner: "last commit by <author>".
 *
 * An agent is never guessed from a branch name or a commit author.
 */

export type RepoAgent = Readonly<{
  linkId: string;
  name: string;
  state: ProjectFleetLinkState;
  live: boolean;
}>;

export type RepoPlace = Readonly<{
  path: string;
  name: string;
  kind: "main" | "worktree" | "clone";
  /** The project's linked resource at this directory, if linked. */
  resourceId: string | null;
  /** The linked directory the list was read for. */
  self: boolean;
  missing: boolean;
  assigned: ProjectWorkspaceOwner | null;
}>;

export type RepoOwner =
  | Readonly<{ kind: "detected"; agents: readonly RepoAgent[]; place: RepoPlace }>
  | Readonly<{ kind: "assigned"; name: string; linkId: string; agent: RepoAgent | null; place: RepoPlace }>
  | Readonly<{ kind: "worktree"; place: RepoPlace }>
  | Readonly<{ kind: "last-commit"; author: string }>;

export type RepoRow = Readonly<{
  key: string;
  /** A branch, a worktree with a detached HEAD, or a linked clone. */
  kind: "branch" | "detached" | "clone";
  /** Branch name, or the short commit of a detached HEAD. */
  name: string;
  commit: string | null;
  committedAt: number | null;
  isHead: boolean;
  isDefault: boolean;
  ahead: number | null;
  behind: number | null;
  /** Where it is checked out; the first is the one ownership and Assign use. */
  places: readonly RepoPlace[];
  owner: RepoOwner;
  /** An assignment on the owning place whose agent is no longer linked. */
  stale: ProjectWorkspaceOwner | null;
  /** 0 agent-owned, 1 checked out in a worktree with no known agent, 2 the rest. */
  rank: 0 | 1 | 2;
}>;

/** Lexical POSIX normalisation: duplicate and trailing slashes, `.` and `..`. */
export function normalisePath(path: string): string {
  if (!path.startsWith("/")) return path;
  const parts: string[] = [];
  for (const part of path.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return `/${parts.join("/")}`;
}

function inside(dir: string, path: string): boolean {
  return path === dir || path.startsWith(dir === "/" ? "/" : `${dir}/`);
}

/** The project's linked agents (the Fleet's link members), assignable unless unresolved. */
export function repoAgents(members: readonly { kind: string }[]): RepoAgent[] {
  return members.flatMap((member) => {
    if (member.kind !== "link") return [];
    const link = member as ProjectFleetLinkMember;
    if (link.state === "unresolved") return [];
    return [{ linkId: link.linkId, name: link.label, state: link.state, live: link.live }];
  });
}

/** Only rows for the links asked about, with an absolute path; the first per link wins. */
export function admitWorkdirs(
  rows: unknown,
  linkIds: ReadonlySet<string>,
): ProjectAgentWorkdir[] {
  if (!Array.isArray(rows)) return [];
  const seen = new Set<string>();
  const out: ProjectAgentWorkdir[] = [];
  for (const row of rows.slice(0, Math.max(linkIds.size, 0) * 4)) {
    try {
      const linkId: unknown = row?.linkId;
      const path: unknown = row?.path;
      if (typeof linkId !== "string" || !linkIds.has(linkId) || seen.has(linkId)) continue;
      if (typeof path !== "string" || !path.startsWith("/") || path.length > 4096) continue;
      if (/[\u0000-\u001f\u007f-\u009f]/.test(path)) continue;
      seen.add(linkId);
      out.push({ linkId, path });
    } catch {
      // A throwing row is dropped on its own.
    }
  }
  return out;
}

function places(result: ProjectRepoBranchesResult): RepoPlace[] {
  const worktrees = result.worktrees
    .filter((entry) => !entry.bare)
    .map(
      (entry): RepoPlace => ({
        path: entry.path,
        name: entry.name,
        kind: entry.is_main ? "main" : "worktree",
        resourceId: entry.resource_id,
        self: entry.is_self,
        missing: entry.missing,
        assigned: entry.assigned,
      }),
    );
  return worktrees;
}

/** Detected agents per place: each workdir goes to the innermost place that contains it. */
function detectedByPlace(
  all: readonly RepoPlace[],
  workdirs: readonly ProjectAgentWorkdir[],
  agents: ReadonlyMap<string, RepoAgent>,
): Map<string, RepoAgent[]> {
  const out = new Map<string, RepoAgent[]>();
  const normalised = all.map((place) => ({ place, dir: normalisePath(place.path) }));
  for (const workdir of workdirs) {
    const agent = agents.get(workdir.linkId);
    if (!agent) continue;
    const path = normalisePath(workdir.path);
    const owner = normalised
      .filter(({ dir }) => inside(dir, path))
      .sort((a, b) => b.dir.length - a.dir.length)[0];
    if (!owner) continue;
    const list = out.get(owner.place.path) ?? [];
    if (!list.some((item) => item.linkId === agent.linkId)) list.push(agent);
    out.set(owner.place.path, list);
  }
  return out;
}

function ownerOf(
  candidates: readonly RepoPlace[],
  detected: ReadonlyMap<string, RepoAgent[]>,
  agents: ReadonlyMap<string, RepoAgent>,
): { owner: RepoOwner | null; stale: ProjectWorkspaceOwner | null } {
  for (const place of candidates) {
    const found = detected.get(place.path);
    if (found?.length) return { owner: { kind: "detected", agents: found, place }, stale: null };
  }
  for (const place of candidates) {
    const assigned = place.assigned;
    if (assigned?.link_id) {
      const agent = agents.get(assigned.link_id) ?? null;
      return {
        owner: { kind: "assigned", name: agent?.name || assigned.name, linkId: assigned.link_id, agent, place },
        stale: null,
      };
    }
  }
  const first = candidates[0];
  if (!first) return { owner: null, stale: null };
  const stale = first.assigned && !first.assigned.link_id ? first.assigned : null;
  return { owner: { kind: "worktree", place: first }, stale };
}

/**
 * The list's rows: every local branch (with the places it is checked out),
 * every worktree with a detached HEAD and every linked clone, each with its
 * owner by the rule above, sorted agent-owned first, then checked out in a
 * worktree, then the rest, each group by most recent commit.
 */
export function buildRepoRows(
  result: ProjectRepoBranchesResult,
  agentList: readonly RepoAgent[],
  workdirs: readonly ProjectAgentWorkdir[],
): RepoRow[] {
  const agents = new Map(agentList.map((agent) => [agent.linkId, agent]));
  const worktreePlaces = places(result);
  const clonePlaces = result.clones.map(
    (clone): RepoPlace => ({
      path: clone.path,
      name: clone.name,
      kind: "clone",
      resourceId: clone.resource_id,
      self: false,
      missing: false,
      assigned: clone.assigned,
    }),
  );
  const detected = detectedByPlace([...worktreePlaces, ...clonePlaces], workdirs, agents);
  const rank = (owner: RepoOwner): 0 | 1 | 2 =>
    owner.kind === "detected" || owner.kind === "assigned" ? 0 : owner.kind === "worktree" ? 1 : 2;

  const rows: RepoRow[] = [];
  for (const branch of result.branches) {
    const at = worktreePlaces.filter((place) =>
      result.worktrees.some((entry) => entry.path === place.path && entry.branch === branch.name),
    );
    const found = ownerOf(at, detected, agents);
    const owner: RepoOwner = found.owner ?? { kind: "last-commit", author: branch.author_name };
    rows.push({
      key: `branch:${branch.name}`,
      kind: "branch",
      name: branch.name,
      commit: branch.commit,
      committedAt: branch.committed_at || null,
      isHead: branch.is_head,
      isDefault: branch.name === result.default_branch,
      ahead: branch.ahead,
      behind: branch.behind,
      places: at,
      owner,
      stale: found.stale,
      rank: rank(owner),
    });
  }
  for (const entry of result.worktrees) {
    if (entry.bare || entry.branch) continue;
    const place = worktreePlaces.find((item) => item.path === entry.path);
    if (!place) continue;
    const found = ownerOf([place], detected, agents);
    const owner = found.owner!;
    rows.push({
      key: `detached:${entry.path}`,
      kind: "detached",
      name: entry.commit ?? "detached",
      commit: entry.commit,
      committedAt: null,
      isHead: entry.is_self,
      isDefault: false,
      ahead: null,
      behind: null,
      places: [place],
      owner,
      stale: found.stale,
      rank: rank(owner),
    });
  }
  for (const [index, clone] of result.clones.entries()) {
    const place = clonePlaces[index]!;
    const found = ownerOf([place], detected, agents);
    const owner = found.owner!;
    rows.push({
      key: `clone:${clone.resource_id}`,
      kind: "clone",
      name: clone.branch ?? clone.commit ?? "detached",
      commit: clone.commit,
      committedAt: null,
      isHead: false,
      isDefault: false,
      ahead: null,
      behind: null,
      places: [place],
      owner,
      stale: found.stale,
      rank: rank(owner),
    });
  }
  return rows
    .map((row, index) => ({ row, index }))
    .sort(
      (a, b) =>
        a.row.rank - b.row.rank ||
        (b.row.committedAt ?? 0) - (a.row.committedAt ?? 0) ||
        a.index - b.index,
    )
    .map(({ row }) => row);
}

/** Case-insensitive match on the branch name, the place name or the owner's name. */
export function rowMatches(row: RepoRow, query: string): boolean {
  const text = query.trim().toLowerCase();
  if (!text) return true;
  const owner =
    row.owner.kind === "detected"
      ? row.owner.agents.map((agent) => agent.name).join(" ")
      : row.owner.kind === "assigned"
        ? row.owner.name
        : row.owner.kind === "worktree"
          ? row.owner.place.name
          : row.owner.author;
  return [row.name, owner, ...row.places.map((place) => place.name)].some((value) =>
    value.toLowerCase().includes(text),
  );
}

/** The host's refusal in its own words, without transport prefixes. */
export function refusalText(error: unknown): string {
  const raw = error instanceof Error && error.message ? error.message : String(error || "unknown error");
  return raw
    .replace(/^Error invoking remote method '[^']*':\s*/, "")
    .replace(/^[A-Za-z]*Error:\s*/, "")
    .replace(/^[a-z_]+\.[a-z_]+:\s*/, "");
}

const graphemes = new Intl.Segmenter();

/** Two runs shrink from their adjacent edges, preserving both ends as the rail resizes. */
export function splitBranchName(name: string): [string, string] {
  const slash = name.lastIndexOf("/");
  if (slash >= 0) return [name.slice(0, slash), name.slice(slash)];
  const characters = Array.from(graphemes.segment(name), (part) => part.segment);
  const middle = Math.ceil(characters.length / 2);
  return [characters.slice(0, middle).join(""), characters.slice(middle).join("")];
}
