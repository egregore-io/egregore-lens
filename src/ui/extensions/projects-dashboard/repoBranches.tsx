import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  ArrowDown,
  ArrowUp,
  ChevronDown,
  ChevronRight,
  CircleDot,
  Folder,
  FolderX,
  GitBranch,
  GitCommitHorizontal,
  GitFork,
  Link2,
  RefreshCw,
  Unlink,
  UserCheck,
  UserPlus,
  X,
} from "lucide-react";
import type { ProjectAgentWorkdir } from "@/ports";
import { useLensRuntimeOptional } from "@/runtime";
import type { LensRuntimeContract } from "@/runtime/LensRuntimeContract";
import type {
  ProjectRepoBranchesResult,
  ProjectRuntimeLink,
} from "@/runtime/types/projects";
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Identicon,
  Input,
  Spinner,
} from "@/ui/design/primitives";
import { formatRelativeTime } from "@/ui/design/utils/relativeTime";
import { listRegisteredProjectIntegrations } from "@/ui/extensions/host";
import { OFFICIAL_PROJECT_INTEGRATION_IDS, officialProjectIntegration } from "./projectDependencyState";
import { projectFleetLinks } from "./projectFleet";
import type { FolderLinkOutcome, WorkspaceResource } from "./projectWorkspaces";
import {
  admitWorkdirs,
  buildRepoRows,
  refusalText,
  repoAgents,
  rowMatches,
  splitBranchName,
  type RepoAgent,
  type RepoOwner,
  type RepoPlace,
  type RepoRow,
} from "./repoBranchesModel";
import { useProjectLinkedFleet, useProjectRuntimeLinks } from "./useProjectLinkedFleet";
import "./repo-branches.css";

/** Above this many rows the list gets a filter box. */
export const REPO_BRANCH_FILTER_THRESHOLD = 15;
const BRANCH_PREVIEW_ROWS = 8;

/**
 * Working directories the official integrations REPORT for the project's
 * linked agents (C35 Fleet `workdirs`), through the registry the Fleet
 * already uses; each provider gets only its declared links and is isolated.
 */
export async function readAgentWorkdirs(
  projectId: string,
  links: readonly ProjectRuntimeLink[],
): Promise<ProjectAgentWorkdir[]> {
  const integrations = listRegisteredProjectIntegrations();
  const claimed = new Set<string>();
  const out: ProjectAgentWorkdir[] = [];
  for (const id of OFFICIAL_PROJECT_INTEGRATION_IDS) {
    const owned = officialProjectIntegration(integrations, id);
    const declaration = owned?.integration.fleetDeclaration;
    const source = owned?.integration.fleet;
    const read = source?.workdirs;
    if (!declaration || !source || typeof read !== "function") continue;
    const own = projectFleetLinks(links, projectId, declaration).filter((link) => !claimed.has(link.id));
    if (own.length === 0) continue;
    for (const link of own) claimed.add(link.id);
    try {
      out.push(...admitWorkdirs(await read.call(source, own), new Set(own.map((link) => link.id))));
    } catch {
      // One provider's failure never affects another or the list.
    }
  }
  return out;
}

type ReadState =
  | Readonly<{ phase: "loading"; result: null; error: null }>
  | Readonly<{ phase: "ready"; result: ProjectRepoBranchesResult; error: null }>
  | Readonly<{ phase: "error"; result: null; error: string }>;

const LOADING: ReadState = { phase: "loading", result: null, error: null };

function lastSegment(path: string): string {
  return path.replace(/\/+$/, "").split("/").filter(Boolean).pop() ?? "";
}

/**
 * A linked repo's branches and who owns them (C44), under its chip in the
 * Overview's REPOS card. Collapsed it is one button (a branch icon and the
 * count); open, the rows: branch, current-HEAD mark, owner, last-commit age.
 * Reads on mount (the count), on open and on Refresh; no polling.
 */
export function RepoBranches({
  workspace,
  workspaces,
  onLinkPath,
}: {
  workspace: WorkspaceResource;
  workspaces: readonly WorkspaceResource[];
  /** The card's own folder link (C44), used to link a worktree before assigning it. */
  onLinkPath(path: string): Promise<FolderLinkOutcome>;
}) {
  const runtime = useLensRuntimeOptional();
  if (!runtime || workspace.kind !== "repo" || !workspace.project_id) return null;
  return (
    <RepoBranchesPanel
      runtime={runtime}
      workspace={workspace}
      workspaces={workspaces}
      onLinkPath={onLinkPath}
    />
  );
}

function RepoBranchesPanel({
  runtime,
  workspace,
  workspaces,
  onLinkPath,
}: {
  runtime: LensRuntimeContract;
  workspace: WorkspaceResource;
  workspaces: readonly WorkspaceResource[];
  onLinkPath(path: string): Promise<FolderLinkOutcome>;
}) {
  const projectId = workspace.project_id;
  const repoName = workspace.label || lastSegment(workspace.path || workspace.uri) || "repo";
  const baseId = useId();
  const listId = `${baseId}-branches`;
  const [expanded, setExpanded] = useState(false);
  const [state, setState] = useState<ReadState>(LOADING);
  const [workdirs, setWorkdirs] = useState<readonly ProjectAgentWorkdir[]>([]);
  const [filter, setFilter] = useState("");
  const [showAll, setShowAll] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ key: string; text: string } | null>(null);
  const readSeq = useRef(0);
  const workdirSeq = useRef(0);

  // The project's linked agents, only while the list is open.
  const links = useProjectRuntimeLinks(expanded ? projectId : null);
  const fleet = useProjectLinkedFleet({ projectId: expanded ? projectId : null, links });
  const agents = useMemo(() => repoAgents(fleet.members), [fleet.members]);

  const read = useCallback(() => {
    const seq = ++readSeq.current;
    setState(LOADING);
    Promise.resolve()
      .then(() => runtime.projects.repoBranches(projectId, workspace.id))
      .then(
        (result) => {
          if (seq === readSeq.current) setState({ phase: "ready", result, error: null });
        },
        (error: unknown) => {
          if (seq === readSeq.current) setState({ phase: "error", result: null, error: refusalText(error) });
        },
      );
  }, [projectId, runtime, workspace.id]);

  const readWorkdirs = useCallback(() => {
    const seq = ++workdirSeq.current;
    void readAgentWorkdirs(projectId, links).then((rows) => {
      if (seq === workdirSeq.current) setWorkdirs(rows);
    });
  }, [links, projectId]);

  // Once on mount (for the count); retired on unmount or another repo.
  useEffect(() => {
    read();
    return () => {
      readSeq.current += 1;
      workdirSeq.current += 1;
    };
  }, [read]);

  // While open: the agents' working directories, re-read when the links change.
  useEffect(() => {
    if (expanded) readWorkdirs();
  }, [expanded, readWorkdirs]);

  // While open: a folder linked or detached elsewhere on the card re-reads.
  const linkedKey = workspaces.map((item) => item.id).join("|");
  const seenLinkedKey = useRef(linkedKey);
  useEffect(() => {
    if (seenLinkedKey.current === linkedKey) return;
    seenLinkedKey.current = linkedKey;
    if (expanded) read();
  }, [expanded, linkedKey, read]);

  const result = state.result;
  const rows = useMemo(
    () => (result ? buildRepoRows(result, agents, workdirs) : []),
    [agents, result, workdirs],
  );
  const showFilter = rows.length > REPO_BRANCH_FILTER_THRESHOLD;
  const filtering = expanded && showFilter && filter.trim().length > 0;
  const matches = filtering ? rows.filter((row) => rowMatches(row, filter)) : rows;
  const rowCount = matches.length;
  const partialCount = result?.truncated && !filtering;
  const visible = showAll ? matches : matches.slice(0, BRANCH_PREVIEW_ROWS);

  const assign = useCallback(
    async (row: RepoRow, agent: RepoAgent | null) => {
      const place = row.owner.kind === "last-commit" ? null : row.owner.place;
      if (!place || busyKey) return;
      setBusyKey(row.key);
      setNotice(null);
      try {
        let resourceId = place.resourceId;
        if (!resourceId) {
          if (!agent) return;
          // A worktree that is not linked yet is linked first, by the card's own link.
          const outcome = await onLinkPath(place.path);
          if (outcome.status === "refused") {
            setNotice({ key: row.key, text: outcome.reason });
            return;
          }
          resourceId = outcome.resourceId;
        }
        await runtime.projects.setWorkspaceOwner(
          projectId,
          resourceId,
          agent ? { linkId: agent.linkId, name: agent.name } : null,
        );
        read();
      } catch (error) {
        setNotice({ key: row.key, text: refusalText(error) });
      } finally {
        setBusyKey(null);
      }
    },
    [busyKey, onLinkPath, projectId, read, runtime],
  );

  if (result?.worktree_of) {
    const of = result.worktree_of;
    return (
      <span
        className="lens-repo-branches-of"
        role="note"
        aria-label={`Worktree of ${of.label}${result.head_branch ? `, on ${result.head_branch}` : ""}; its branches are listed under ${of.label}`}
        title={`Worktree of ${of.label}: its branches are listed under ${of.label}`}
      >
        <GitBranch aria-hidden="true" className="lens-repo-branches-icon" />
        {result.head_branch ? (
          <span className="lens-repo-branches-mono" title={result.head_branch}>{result.head_branch}</span>
        ) : null}
        <Link2 aria-hidden="true" className="lens-repo-branches-icon" />
        <span>{of.label}</span>
      </span>
    );
  }

  const count =
    state.phase === "ready" ? `${rowCount}${partialCount ? "+" : ""}` : state.phase === "error" ? "!" : "…";
  const countLabel =
    state.phase === "ready"
      ? `${rowCount}${partialCount ? " or more" : ""}${filtering ? " matching" : ""} branches`
      : state.phase === "error"
        ? "branches could not be read"
        : "loading branches";

  return (
    <div className="lens-repo-branches" data-expanded={expanded || undefined}>
      <button
        type="button"
        className="lens-repo-branches-toggle"
        aria-expanded={expanded}
        aria-controls={listId}
        aria-label={`Branches of ${repoName}: ${countLabel}`}
        title={state.phase === "error" ? state.error : undefined}
        data-state={state.phase}
        onClick={() => {
          const next = !expanded;
          setExpanded(next);
          if (next) read();
          else setShowAll(false);
        }}
      >
        {expanded ? (
          <ChevronDown aria-hidden="true" className="lens-repo-branches-icon" />
        ) : (
          <ChevronRight aria-hidden="true" className="lens-repo-branches-icon" />
        )}
        <GitBranch aria-hidden="true" className="lens-repo-branches-icon" />
        <span>{count}</span>
      </button>
      {expanded ? (
        <div className="lens-repo-branches-panel" id={listId}>
          <div className="lens-repo-branches-tools">
            {showFilter ? (
              <Input
                className="lens-repo-branches-filter"
                aria-label={`Filter branches of ${repoName}`}
                placeholder="Filter"
                spellCheck={false}
                autoComplete="off"
                value={filter}
                onChange={(event) => {
                  setFilter(event.target.value);
                  setShowAll(false);
                }}
              />
            ) : null}
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={`Refresh branches of ${repoName}`}
              title="Refresh"
              disabled={state.phase === "loading"}
              onClick={() => {
                read();
                readWorkdirs();
              }}
            >
              <RefreshCw aria-hidden="true" className="lens-repo-branches-icon" />
            </Button>
          </div>
          {state.phase === "loading" ? (
            <Spinner size="sm" aria-label={`Loading branches of ${repoName}`} />
          ) : null}
          {state.phase === "error" ? (
            <p className="lens-repo-branches-error" role="alert">
              {state.error}
            </p>
          ) : null}
          {state.phase === "ready" ? (
            <>
              {result!.truncated ? (
                <p className="lens-repo-branches-note" role="note">
                  The {result!.branch_limit} most recent branches
                </p>
              ) : null}
              {rows.length === 0 ? (
                <p className="lens-repo-branches-note">No local branches.</p>
              ) : visible.length === 0 ? (
                <p className="lens-repo-branches-note" role="status">
                  No branch matches.
                </p>
              ) : (
                <>
                  <table className="lens-repo-branches-list" id={`${listId}-table`} aria-label={`Branches of ${repoName}`}>
                    <colgroup>
                      <col />
                      <col className="lens-repo-col-delta" />
                      <col className="lens-repo-col-place" />
                      <col className="lens-repo-col-owner" />
                      <col className="lens-repo-col-age" />
                    </colgroup>
                    <thead>
                      <tr>
                        <th scope="col">Branch</th>
                        <th scope="col" aria-label="Ahead / behind" title="Ahead / behind">
                          <span className="lens-repo-branch-delta" aria-hidden="true"><ArrowUp /><ArrowDown /></span>
                        </th>
                        <th scope="col" aria-label="Checked out in" title="Checked out in">Checkout</th>
                        <th scope="col">Owner</th>
                        <th scope="col" aria-label="Last activity" title="Last activity">Age</th>
                      </tr>
                    </thead>
                    <tbody>
                      {visible.map((row) => (
                        <BranchRow
                          key={row.key}
                          row={row}
                          defaultBranch={result!.default_branch}
                          agents={agents}
                          busy={busyKey === row.key}
                          notice={notice?.key === row.key ? notice.text : null}
                          onAssign={(agent) => void assign(row, agent)}
                        />
                      ))}
                    </tbody>
                  </table>
                  {rowCount > BRANCH_PREVIEW_ROWS ? (
                    <Button
                      variant="ghost" size="sm" className="lens-repo-branches-more"
                      aria-controls={`${listId}-table`} aria-expanded={showAll}
                      onClick={() => setShowAll(!showAll)}
                    >
                      {showAll ? "Show fewer" : `Show all ${rowCount}`}
                    </Button>
                  ) : null}
                </>
              )}
            </>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function placeWord(place: RepoPlace): string {
  if (place.kind === "clone") return "Clone";
  if (place.kind === "main") return "Main checkout";
  return "Worktree";
}

function branchAge(timestamp: number): string {
  const now = Date.now();
  const days = Math.floor((now - timestamp) / 86_400_000);
  if (days >= 30) return `${Math.floor(days / 30)}mo`;
  if (days >= 7) return `${Math.floor(days / 7)}w`;
  return formatRelativeTime(timestamp, { now });
}

function BranchRow({
  row,
  defaultBranch,
  agents,
  busy,
  notice,
  onAssign,
}: {
  row: RepoRow;
  defaultBranch: string | null;
  agents: readonly RepoAgent[];
  busy: boolean;
  notice: string | null;
  onAssign(agent: RepoAgent | null): void;
}) {
  const KindIcon = row.kind === "clone" ? GitFork : row.kind === "detached" ? GitCommitHorizontal : GitBranch;
  const kindLabel = row.kind === "clone" ? "Clone on" : row.kind === "detached" ? "Detached HEAD at" : "Branch";
  const place = row.owner.kind === "last-commit" ? null : row.owner.place;
  const delta =
    row.kind === "branch" && !row.isDefault && defaultBranch && row.ahead !== null && row.behind !== null
      ? { ahead: row.ahead, behind: row.behind }
      : null;
  const [nameStart, nameEnd] = splitBranchName(row.name);
  return (
    <>
      <tr className="lens-repo-branch" data-rank={row.rank}>
        <td>
          <span className="lens-repo-branch-name">
            <KindIcon role="img" aria-label={kindLabel} className="lens-repo-branches-icon" />
            <span className="lens-repo-branches-mono lens-repo-branch-label" title={row.name}>
              <span>{nameStart}</span><span dir="rtl"><bdi>{nameEnd}</bdi></span>
            </span>
            {row.isHead ? (
              <CircleDot role="img" aria-label="Checked out here" className="lens-repo-branch-head">
                <title>Checked out in this folder</title>
              </CircleDot>
            ) : null}
          </span>
        </td>
        <td>
          {delta ? (
            <span
              className="lens-repo-branch-delta"
              aria-label={`${delta.ahead} ahead, ${delta.behind} behind ${defaultBranch}`}
              title={`${delta.ahead} ahead, ${delta.behind} behind ${defaultBranch}`}
            >
              <span aria-hidden="true"><ArrowUp />{delta.ahead}</span>
              <span aria-hidden="true"><ArrowDown />{delta.behind}</span>
            </span>
          ) : null}
        </td>
        <td>
          {place ? (
            <span className="lens-repo-branch-checkout" title={row.places.map((p) => p.path).join("\n")}>
              <span dir="rtl"><bdi>{place.name}</bdi></span>
              {place.resourceId && !place.self ? (
                <Link2 role="img" aria-label="Linked to the project" className="lens-repo-branch-linked" />
              ) : null}
            </span>
          ) : null}
        </td>
        <td>
          <span className="lens-repo-branch-owner">
            <OwnerView owner={row.owner} />
            {row.stale ? (
              <span
                className="lens-repo-branch-stale"
                title={`${row.stale.name} was assigned here and is no longer linked to this project`}
              >
                <Identicon seed={row.stale.name} className="lens-repo-branch-avatar" />
                <span>{row.stale.name}</span>
                <Unlink role="img" aria-label="no longer linked to this project" className="lens-repo-branches-icon" />
                <button
                  type="button"
                  className="lens-repo-branch-clear"
                  aria-label={`Clear the assignment of ${row.stale.name}`}
                  disabled={busy}
                  onClick={() => onAssign(null)}
                >
                  <X aria-hidden="true" className="lens-repo-branches-icon" />
                </button>
              </span>
            ) : null}
            {place && row.owner.kind !== "detected" ? (
              <AssignMenu place={place} agents={agents} owner={row.owner} busy={busy} onAssign={onAssign} />
            ) : null}
          </span>
        </td>
        <td>
          {row.committedAt !== null ? (
            <time
              className="lens-repo-branch-age"
              dateTime={new Date(row.committedAt).toISOString()}
              title={new Date(row.committedAt).toLocaleString()}
            >
              {branchAge(row.committedAt)}
            </time>
          ) : null}
        </td>
      </tr>
      {notice ? (
        <tr><td colSpan={5}><p className="lens-repo-branch-notice" role="alert">{notice}</p></td></tr>
      ) : null}
    </>
  );
}

function OwnerView({ owner }: { owner: RepoOwner }) {
  if (owner.kind === "detected") {
    const [first, ...rest] = owner.agents;
    const names = owner.agents.map((agent) => agent.name).join(", ");
    return (
      <span
        className="lens-repo-branch-agent"
        aria-label={`Owner: ${names}, working in ${owner.place.name}`}
        title={`${names}, working in ${owner.place.name}`}
      >
        <Identicon seed={first!.name} className="lens-repo-branch-avatar" />
        <span className="lens-repo-branch-agent-name">{first!.name}</span>
        {rest.length ? <span className="lens-repo-branch-more">+{rest.length}</span> : null}
      </span>
    );
  }
  if (owner.kind === "assigned") {
    return (
      <span
        className="lens-repo-branch-agent"
        aria-label={`Owner: ${owner.name}, assigned to ${owner.place.name}`}
        title={`${owner.name}, assigned to ${owner.place.name}`}
      >
        <Identicon seed={owner.name} className="lens-repo-branch-avatar" />
        <span className="lens-repo-branch-agent-name">{owner.name}</span>
        <UserCheck role="img" aria-label="assigned" className="lens-repo-branch-assigned" />
      </span>
    );
  }
  if (owner.kind === "worktree") {
    const Icon = owner.place.missing ? FolderX : Folder;
    const word = owner.place.missing ? `${placeWord(owner.place)} (missing)` : placeWord(owner.place);
    return (
      <span className="lens-repo-branch-place" title={`${word}: ${owner.place.name}`}>
        <Icon role="img" aria-label={word} className="lens-repo-branches-icon" />
        <span className="lens-repo-branches-mono">{owner.place.name}</span>
      </span>
    );
  }
  const author = owner.author.trim() || "unknown";
  const lastCommit = `Last commit by ${author}`;
  return (
    <span role="img" aria-label={lastCommit} className="lens-repo-branch-last" title={lastCommit}>
      <Identicon seed={author} className="lens-repo-branch-avatar" />
      <span className="lens-repo-branch-byline">by {author.split(/\s+/, 1)[0]}</span>
    </span>
  );
}

function AssignMenu({
  place,
  agents,
  owner,
  busy,
  onAssign,
}: {
  place: RepoPlace;
  agents: readonly RepoAgent[];
  owner: RepoOwner;
  busy: boolean;
  onAssign(agent: RepoAgent | null): void;
}) {
  const assigned = place.assigned;
  const label = owner.kind === "assigned" ? `Change the agent for ${place.name}` : `Assign an agent to ${place.name}`;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="icon-xs"
          className="lens-repo-branch-assign"
          aria-label={label}
          title={label}
          disabled={busy}
        >
          {busy ? <Spinner size="sm" aria-label="Saving" /> : <UserPlus aria-hidden="true" className="lens-repo-branches-icon" />}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {agents.length === 0 ? (
          <DropdownMenuItem disabled>No agents linked to this project</DropdownMenuItem>
        ) : (
          agents.map((agent) => (
            <DropdownMenuItem key={agent.linkId} onSelect={() => onAssign(agent)}>
              <Identicon seed={agent.name} className="lens-repo-branch-avatar" />
              <span>{agent.name}</span>
              {agent.state !== "online" ? <span className="lens-repo-branch-menu-state">{agent.state}</span> : null}
            </DropdownMenuItem>
          ))
        )}
        {assigned ? (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={() => onAssign(null)}>Clear assignment</DropdownMenuItem>
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
