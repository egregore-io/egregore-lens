// The Control Center's Nerve Center tab (v23 C-004): the project's documents
// home (plans, docs, reports) and, when one is opened, its page, all inside
// the tab. "Open in its own tab" still gives a document a tab of its own.
import { useCallback, useId } from "react";
import { ArrowLeft, ExternalLink, FolderOpen } from "lucide-react";
import { Button } from "@/ui/design/primitives";
import { ProjectWikiIndex } from "../project-wiki/ProjectWikiSurface";
import { ProjectDocumentPane } from "../project-wiki/ProjectDocumentSurface";
import type { ProjectWikiKind } from "../project-wiki/projectWikiModel";
import { CopyPathButton } from "./copyPathButton";
import type { ProjectTracker } from "./overviewTrackers";
import { ProgressTracker } from "../project-wiki/ProjectDocumentHeader";
import "./control-center-tabs.css";

export type NerveCenterPage = Readonly<{ kind: ProjectWikiKind; slug: string; title?: string }>;

/** What an opener asked the tab to show (a plan named by an Overview tracker). */
export type NerveCenterTarget = Readonly<{ kind?: ProjectWikiKind; slug?: string }>;

export const NERVE_CENTER_NOTE = "Shared by the fleet and every session's .internal";

export function ProjectNerveCenterTab({
  projectId,
  projectName,
  nerveRoot,
  target,
  page,
  onTarget,
  onPage,
  onOpenDocumentTab,
  onOpenFolder,
  trackers = null,
}: {
  projectId: string;
  projectName?: string;
  /** The nerve center folder, when known. */
  nerveRoot: string;
  target: NerveCenterTarget;
  page: NerveCenterPage | null;
  onTarget(target: NerveCenterTarget): void;
  onPage(page: NerveCenterPage | null): void;
  onOpenDocumentTab(page: NerveCenterPage): void;
  onOpenFolder(): void;
  /** Plans with progress (the status digest); null when unavailable. They
   *  moved here from Overview (Pliny, 2 Dec: reading widgets, C-011). */
  trackers?: readonly ProjectTracker[] | null;
}) {
  const noteId = useId();
  const openPage = useCallback(
    (ref: { kind: ProjectWikiKind; slug: string; title?: string }) => onPage(ref),
    [onPage],
  );
  const clearTarget = useCallback(
    (params: { kind: ProjectWikiKind; slug: string }) => onTarget({ kind: params.kind, slug: params.slug }),
    [onTarget],
  );

  if (page) {
    return (
      <div className="lens-nerve-tab lens-nerve-tab-page">
        <div className="lens-nerve-page-bar">
          <Button size="sm" variant="quiet" onClick={() => onPage(null)}>
            <ArrowLeft aria-hidden="true" className="lens-projects-button-icon" />
            Nerve Center
          </Button>
          <Button size="sm" variant="quiet" onClick={() => onOpenDocumentTab(page)}>
            <ExternalLink aria-hidden="true" className="lens-projects-button-icon" />
            Open in its own tab
          </Button>
        </div>
        <ProjectDocumentPane
          key={`${projectId}\u0000${page.kind}\u0000${page.slug}`}
          documentRef={{ projectId, kind: page.kind, slug: page.slug }}
          onOpenDocument={(next) => onPage({ kind: next.kind, slug: next.slug, ...(next.title ? { title: next.title } : {}) })}
        />
      </div>
    );
  }

  return (
    <div className="lens-nerve-tab">
      {trackers && trackers.length ? (
        <section className="lens-nerve-trackers" aria-label="Plans in progress">
          <h2>Plans in progress</h2>
          <ul>
            {trackers.map((tracker) => (
              <li key={tracker.slug}>
                <button type="button" title={`Open ${tracker.title}`} onClick={() => onPage({ kind: "plans", slug: tracker.slug, title: tracker.title })}>
                  <span className="lens-nerve-tracker-title">{tracker.title}</span>
                  {tracker.status ? <span className="lens-nerve-tracker-status">{tracker.status}</span> : null}
                  {tracker.progress ? <ProgressTracker progress={tracker.progress} /> : null}
                  {tracker.openComments ? (
                    <span className="lens-nerve-tracker-comments" role="img" aria-label={`${tracker.openComments} open comments`}>
                      {tracker.openComments}
                    </span>
                  ) : null}
                </button>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      <ProjectWikiIndex
        projectId={projectId}
        kindParam={target.kind}
        slugParam={target.slug}
        onParams={clearTarget}
        onOpenDocument={openPage}
        heading={
          <div className="lens-nerve-heading">
            <div className="lens-project-wiki-kicker">
              {projectName ? `${projectName} · Nerve Center` : "Nerve Center"}
            </div>
            <h1 className="lens-project-wiki-title">Nerve Center</h1>
            <p className="lens-nerve-purpose">
              Plans, docs and reports{projectName ? ` for ${projectName}` : ""}, written and kept current by the team as they work.
            </p>
            {nerveRoot ? (
              <div className="lens-nerve-folder" role="group" aria-label="Nerve center folder">
                <CopyPathButton path={nerveRoot} name="nerve center" describedBy={noteId} />
                <span id={noteId} hidden>
                  {NERVE_CENTER_NOTE}
                </span>
                <Button size="sm" variant="ghost" onClick={onOpenFolder} title={NERVE_CENTER_NOTE}>
                  <FolderOpen aria-hidden="true" className="lens-projects-button-icon" />
                  Open folder
                </Button>
              </div>
            ) : null}
          </div>
        }
      />
    </div>
  );
}
