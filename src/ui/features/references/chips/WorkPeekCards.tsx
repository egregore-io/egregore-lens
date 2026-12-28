// The cards of a commit and of a page in a project: what one wants to know before opening it.
import { useEffect, useState } from "react";
import { ChartColumn, FileText, ListChecks } from "lucide-react";
import { useLensRuntimeOptional } from "@/runtime";
import type { CommitLinkTarget } from "@/ui/features/projects/commitUri";
import { humanizeProjectPageSlug, projectPageKindLabel, type ProjectPageLinkTarget } from "@/ui/features/projects/projectPageUri";
import { descriptionPreviewText } from "@/ui/extensions/action-board/taskDescriptionText";
import type { ProjectCommitPreview } from "@/runtime/types/projects";
import { CopyPeekRef, PeekFoot, PeekHeaderTools } from "./PeekFoot";
import { PeekShell } from "./PeekShell";
import { CommitMark } from "./ReferenceChip";
import { useCommitData } from "./referenceLoaders";
import type { PeekActions } from "./ReferencePeek";

type CardProps = { actions: PeekActions; expanded: boolean; onExpand: () => void; onClose?: () => void };
const SHOWN_FILES = 6;
const SHOWN_WORDS = 420;

function Loading() {
  return <div className="lens-peek-loading" aria-hidden="true" />;
}

export function CommitPeekCard({ commit: target, projectId, ...card }: CardProps & { commit: CommitLinkTarget; projectId: string | null }) {
  const runtime = useLensRuntimeOptional();
  const state = useCommitData(target, projectId, { priority: "high" });
  const commit = state?.status === "ready" ? state.data : null;
  const [preview, setPreview] = useState<ProjectCommitPreview | null>(null);
  const owner = target.projectId ?? projectId;
  const read = runtime?.projects?.readCommit;
  useEffect(() => {
    setPreview(null);
    if (!commit || !owner || !read) return;
    let live = true;
    void read(owner, commit.resource_id, commit.oid).then((found) => { if (live) setPreview(found); }, () => {});
    return () => { live = false; };
  }, [commit, owner, read]);
  if (!state || state.status === "loading") return <Loading />;
  const files = preview?.files ?? [];
  const shown = card.expanded ? files : files.slice(0, SHOWN_FILES);
  const sum = (key: "additions" | "deletions") => files.reduce((all, file) => all + (file[key] ?? 0), 0);
  return (
    <PeekShell className="lens-work-peek" head={
      <div className="lens-peek-v2-header">
        <div className="lens-peek-v2-bar">
          <CommitMark />
          <span>Commit</span>
          <CopyPeekRef value={(commit?.oid ?? target.sha).slice(0, 9)} inline />
          <PeekHeaderTools {...card} />
        </div>
        <div className="lens-peek-title">{commit?.subject ?? "This commit was not found."}</div>
        {commit ? <div className="lens-peek-path">{commit.repo}, {commit.date}</div> : null}
      </div>
    } foot={<PeekFoot {...card} hideExpand actions={commit ? card.actions : {}} />}>
      {!commit ? <div className="lens-peek-note">It is in none of the folders linked to this project.</div> : preview ? (
        <div className="lens-work-peek-files">
          <p>
            {files.length} {files.length === 1 ? "file" : "files"}
            <ins>+{sum("additions")}</ins><del>−{sum("deletions")}</del>
          </p>
          <ul>
            {shown.map(({ path, additions, deletions }) => (
              <li key={path} title={path}>
                <span>{path.split("/").pop()}</span>
                {additions === null && deletions === null ? null : <><ins>+{additions ?? 0}</ins><del>−{deletions ?? 0}</del></>}
              </li>
            ))}
          </ul>
          {files.length > shown.length ? <button type="button" onClick={card.onExpand}>{files.length - shown.length} more</button> : null}
        </div>
      ) : null}
    </PeekShell>
  );
}

export function ProjectPagePeekCard({ page, ...card }: CardProps & { page: ProjectPageLinkTarget }) {
  const readDoc = useLensRuntimeOptional()?.projects?.readDoc;
  const [found, setFound] = useState<{ title: string; words: string } | "missing" | null>(null);
  const { projectId, kind, slug } = page;
  useEffect(() => {
    setFound(null);
    if (!readDoc) { setFound("missing"); return; }
    let live = true;
    void readDoc(projectId, kind, slug).then(
      (doc) => { if (live) setFound({ title: doc.title, words: descriptionPreviewText(doc.body ?? "") }); },
      () => { if (live) setFound("missing"); },
    );
    return () => { live = false; };
  }, [kind, projectId, readDoc, slug]);
  if (!found) return <Loading />;
  const Icon = kind === "reports" ? ChartColumn : kind === "plans" ? ListChecks : FileText;
  const title = (found !== "missing" && found.title) || humanizeProjectPageSlug(slug);
  const words = found === "missing" ? "" : found.words.startsWith(title) ? found.words.slice(title.length).trim() : found.words;
  return (
    <PeekShell className="lens-work-peek" head={
      <div className="lens-peek-v2-header">
        <div className="lens-peek-v2-bar">
          <Icon aria-hidden="true" />
          <span>{projectPageKindLabel(kind)}</span>
          <PeekHeaderTools {...card} />
        </div>
        <div className="lens-peek-title">{title}</div>
      </div>
    } foot={<PeekFoot {...card} hideExpand actions={found === "missing" ? {} : card.actions} />}>
      {found === "missing" ? <div className="lens-peek-note">This page could not be read.</div>
        : words ? <div className="lens-peek-note lens-work-peek-words">{card.expanded || words.length <= SHOWN_WORDS ? words : `${words.slice(0, SHOWN_WORDS).trimEnd()}…`}</div> : null}
    </PeekShell>
  );
}
