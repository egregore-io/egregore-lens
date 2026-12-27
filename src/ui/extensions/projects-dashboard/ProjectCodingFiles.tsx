import { useCallback, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { useLensRuntimeOptional } from "@/runtime";
import type { ProjectDetail, ProjectRepoBranchesResult } from "@/runtime/types/projects";
import { Chip } from "@/ui/design/patterns";
import {
  actionColumnOf,
  ensureProjectSurfaceLinks,
  FileChip,
  getProjectLinksVersion,
  getTicketByIdOrRef,
  hasHydratedProjectSurfaceLinks,
  humanizeEnumToken,
  openFileInApp,
  shortPathLabel,
  subscribeProjectLinks,
  upsertTicketEntities,
  useTicketOwnerDisplay,
  type PersistedActionItem,
} from "@/ui/extensions/host";
import { Button, Identicon } from "@/ui/design/primitives";
import { repoWorkspaceKey, useRepoRead } from "./projectRepoReads";
import { isWorkspaceResource } from "./projectWorkspaces";
import { buildProfile } from "./ProjectSettings";
import "./project-sections.css";

function links(item: PersistedActionItem) {
  return (item.boardLinks ?? []).filter(link => link.fromId === item.id && link.state === "active" &&
    link.kind === "implemented_in" && link.toRef.trim()).sort((a,b) => b.updatedAt - a.updatedAt);
}

export function codingRows(repo: ProjectRepoBranchesResult, tickets: readonly PersistedActionItem[], quietDays: number, now: number) {
  const candidates = tickets.filter(t => !t.idea && t.egregoreProjectId === repo.project_id)
    .map(ticket => ({ ticket, work: links(ticket) }));
  return repo.worktrees.filter(tree => !tree.bare && !tree.is_main).map(tree => {
    const branch = repo.branches.find(row => row.name === tree.branch);
    const matches = candidates.filter(({ ticket, work }) =>
      work.some(link => link.toType === "worktree" && link.toRef === tree.path) ||
      (tree.branch && (ticket.branch === tree.branch || work.some(link => link.toType === "branch" && link.toRef === tree.branch))
        && (!ticket.repo || ticket.repo === repo.path || ticket.repo === repo.path.split("/").pop())));
    const last = Math.max(branch?.committed_at || 0, ...matches.map(({ ticket }) => ticket.updatedAt));
    const quiet = last > 0 && now - last >= quietDays * 86_400_000;
    const issue = tree.missing ? "Directory missing" : tree.prunable ? "Prunable" :
      quiet ? "Quiet for " + Math.floor((now - last) / 86_400_000) + " days" : null;
    return { tree, branch, matches, issue };
  });
}

export function ProjectCodingFiles({ detail, tickets, openTicket, children }: {
  detail: ProjectDetail | null; tickets: readonly PersistedActionItem[] | null;
  openTicket(id: string): void; children: ReactNode;
}) {
  const runtime = useLensRuntimeOptional();
  const ownerDisplay = useTicketOwnerDisplay();
  const folders = detail?.resources.filter(isWorkspaceResource) ?? [];
  const [selected, select] = useState("");
  const current = folders.find(f => f.id === selected) ?? folders.find(f => f.kind === "repo") ?? folders[0];
  const id = current?.id;
  const projectId = detail?.project.id;
  const hasLeanTickets = Boolean(tickets?.some((ticket) => ticket.lean));
  const subscribeLinks = useCallback(
    (listener: () => void) => (projectId ? subscribeProjectLinks(projectId, listener) : () => undefined),
    [projectId],
  );
  const linksVersion = useSyncExternalStore(subscribeLinks, getProjectLinksVersion, getProjectLinksVersion);
  useEffect(() => {
    if (!projectId || !hasLeanTickets || !tickets?.length) return;
    upsertTicketEntities(tickets);
    void ensureProjectSurfaceLinks(projectId, "coding", ["implemented_in"], runtime?.actionItems ?? null);
  }, [projectId, hasLeanTickets, tickets, runtime]);
  const linksHydrated = Boolean(projectId && hasHydratedProjectSurfaceLinks(projectId, "coding"));
  const hydratedTickets = useMemo(() => {
    if (!tickets) return null;
    void linksVersion;
    return tickets.map((ticket) => getTicketByIdOrRef(ticket.id) ?? ticket);
  }, [tickets, linksVersion]);
  const { state, read } = useRepoRead(runtime, current?.project_id === projectId ? current : undefined, repoWorkspaceKey(folders));
  const repo = state.result;
  const [foldersOpen, setFoldersOpen] = useState<boolean>();
  const visible = foldersOpen ?? (Boolean(detail) && !current);
  const quietDays = Number(detail && buildProfile(detail.project).quietDays) || 2;
  const rows = repo ? codingRows(repo, hydratedTickets ?? [], quietDays, Date.now()) : [];
  const warnings = rows.filter(row => row.issue);
  const pruned = (hydratedTickets ?? []).filter(ticket => ticket.egregoreProjectId === projectId &&
    links(ticket).some(link => link.toType === "worktree" && link.metadata.state === "pruned"));
  return <div className="project-sections project-coding">
    {current && <header className="project-section-line"><div>
      <small>{current.kind === "repo" ? "Repository" : "Folder"}</small>
      {folders.length > 1 ? <select className="project-title" aria-label="Workspace" value={id} onChange={event => select(event.target.value)}>
        {folders.map(f => <option value={f.id} key={f.id}>{f.label}</option>)}
      </select> : <h1 className="project-title">{current.label}</h1>}
      <code>{repo?.head_branch ?? repo?.head_commit?.slice(0,9) ?? shortPathLabel(current.path, current.label)}</code></div>
        {current.path && <Button size="sm" onClick={() => openFileInApp(current.path!)}>Open files</Button>}
    </header>}
    <details open={visible} onToggle={event => setFoldersOpen(event.currentTarget.open)}>
      <summary>Linked folders</summary>{visible && children}
    </details>
    {current?.kind === "repo" && !repo && (state.phase === "error" ? <p role="alert">
      {state.error.startsWith("path does not exist:") ? "Linked repository missing." : "Could not read worktrees."}
      <Button variant="ghost" size="sm" onClick={() => read()}>Retry</Button>
    </p> : <p>Loading worktrees…</p>)}
    {repo && <div className="project-split"><section>
      <h2>Worktrees · {rows.length}</h2>
      {!tickets && <p>Ticket links unavailable.</p>}
      {hasLeanTickets && !linksHydrated && <p>Only tickets with a branch name are shown here. Their other links are not loaded on the phone.</p>}
      {rows.map(({ tree, branch, matches }) => {
        const rawOwner = tree.assigned?.name ?? matches[0]?.ticket.assignee?.id;
        const resolvedOwner = rawOwner ? ownerDisplay(projectId, rawOwner) : null;
        const owner = resolvedOwner?.name || rawOwner;
        const revision = [
          branch?.ahead != null && repo.default_branch ? branch.ahead + " ahead of " + repo.default_branch : null,
          tree.commit?.slice(0,9),
        ].filter(Boolean).join(" · ");
        return <article key={tree.path}>
          {matches.map(({ ticket }) => {
            const stageLabel = actionColumnOf(ticket)?.name ?? (ticket.status === "in_progress" ? "Active" : humanizeEnumToken(ticket.status));
            return <div className="project-section-line" key={ticket.id}>
              <Button variant="ghost" size="sm" onClick={() => openTicket(ticket.id)}>{ticket.ref && <Chip className="project-ticket-id" data-state={ticket.status}>{ticket.ref}</Chip>} {ticket.title}</Button>
              <small className="project-status" data-warning={ticket.status === "paused"}>{stageLabel}</small>
            </div>;
          })}
          <code>{tree.branch || tree.name}</code>
          <p>{owner && <Chip className="project-worktree-owner" title={resolvedOwner?.title || owner}><Identicon seed={owner} />{owner}</Chip>}
            {owner && revision && " · "}{revision}</p>
          <details><summary>Files</summary>
            <FileChip path={tree.path} label={tree.name} written={tree.path} />
            {matches.map(({ ticket }) => ticket.linkedFile && <FileChip key={ticket.id} path={ticket.linkedFile} written={ticket.linkedFile} label={shortPathLabel(ticket.linkedFile, ticket.linkedFile)} />)}
          </details>
        </article>;
      })}
    </section>
    <aside><div><h2 className="project-status" data-warning={!!warnings.length}>Needs attention · {warnings.length}</h2>
      {warnings.map(({tree,issue}) => <p key={tree.path}>{tree.branch || tree.name} · {issue}</p>)}
      </div><details><summary>Inspect</summary>Quiet limit: {quietDays} days since the latest commit or ticket change.</details>
    </aside></div>}
    {!!pruned.length && <details><summary>Pruned worktrees · {pruned.length}</summary>
      {pruned.map(ticket => <Button key={ticket.id} variant="ghost" onClick={() => openTicket(ticket.id)}>{ticket.ref} {ticket.title}</Button>)}
    </details>}
  </div>;
}
