// One Nerve Center section's landing page (iteration 6, C-038): where its pages
// come from (template, who made it, where they are kept), how many there are,
// a New button for its template, and its pages by title with owner, last
// update and read or new.
import { useCallback, useEffect, useState } from "react";
import { ChevronRight, Plus } from "lucide-react";
import { nerveSectionIcon } from "./nerveSectionIcons";
import { LENS_PROJECTS_REFRESH_EVENT } from "@/lib/protocol";
import { missedEvents } from "@/runtime/lanes/laneChannel";
import { Button, Identicon } from "@/ui/design/primitives";
import { LoadingPlaceholder } from "@/ui/design/patterns";
import { formatRelativeTime } from "@/ui/design/utils/relativeTime";
import {
  listProjectDocs,
  promoteProjectDoc,
  type ProjectDocSummary,
} from "@/ui/extensions/host";
import {
  nerveOriginLabel,
  nerveStorageLabel,
  nerveTemplateLabel,
  type NervePageReadState,
  type NerveSectionRecord,
  type NerveTemplate,
} from "./nerveHomeApi";
import { nerveDocOwner, type ProjectWikiKind } from "./projectWikiModel";
import { errorMessage } from "./planCommentStore";
import "./nerve-home.css";

export { nerveSectionIcon } from "./nerveSectionIcons";

/** Compact age of a page ("now", "12m", "3h", "2d", then the date). */
export function nerveAge(updatedAt: number): string {
  return formatRelativeTime(updatedAt, { dateFallbackAfterDays: 7, shortDateFallback: true, treatZeroAsMissing: true, missingFallback: "" });
}

export type NerveDocRef = { kind: ProjectWikiKind; slug: string; title?: string };

export function docRefOf(doc: ProjectDocSummary): NerveDocRef {
  const kind: ProjectWikiKind = doc.kind === "plans" || doc.kind === "reports" ? doc.kind : "docs";
  return { kind, slug: doc.slug, title: doc.title };
}

/** Owner avatar and name; nothing when the page names no owner (never a guess). */
export function NerveOwner({ doc, showName = true }: { doc: ProjectDocSummary; showName?: boolean }) {
  const owner = nerveDocOwner(doc);
  if (!owner) return <span className="lens-nerve-owner" aria-hidden="true" />;
  return (
    <span className="lens-nerve-owner" title={`Owner: ${owner}`}>
      <Identicon seed={owner} className="lens-nerve-avatar" />
      {showName ? <span className="lens-nerve-owner-name">{owner}</span> : <span className="lens-nerve-sr-only">{owner}</span>}
    </span>
  );
}

export function ProjectSectionPage({
  projectId,
  section,
  docs,
  templates,
  readPages,
  onHome,
  onNew,
  onOpenDocument,
  failed = false,
  onRefresh,
}: {
  projectId: string;
  /** The pages could not be read (with docs null). */
  failed?: boolean;
  onRefresh?: () => void;
  section: NerveSectionRecord;
  /** The section's pages, newest first; null while they are read. */
  docs: readonly ProjectDocSummary[] | null;
  templates: readonly NerveTemplate[];
  /** Paths read by the local person; null when the build keeps no read state. */
  readPages: ReadonlyMap<string, NervePageReadState> | null;
  onHome(): void;
  onNew(section: string, template: string | null): void;
  onOpenDocument(ref: NerveDocRef): void;
}) {
  const Icon = nerveSectionIcon(section.id, section.icon);
  const templateLabel = nerveTemplateLabel(templates, section.template);
  const count = docs?.length ?? 0;
  const facts = [
    docs ? `${count} ${count === 1 ? "page" : "pages"}` : null,
    section.template ? `${templateLabel} template` : "Blank pages",
    nerveOriginLabel(section.madeBy),
    nerveStorageLabel(section.storage),
  ].filter(Boolean);
  const newLabel = section.template ? `New ${templateLabel.toLowerCase()}` : "New page";
  const newPage = () => onNew(String(section.id), section.template);

  return (
    <div className="lens-nerve-section" data-nerve-section={section.id}>
      <nav className="lens-nerve-crumb" aria-label="Breadcrumb">
        <button type="button" className="lens-nerve-crumb-link" onClick={onHome}>
          Nerve Center
        </button>
        <span aria-hidden="true">/</span>
        <span aria-current="page">{section.label}</span>
      </nav>
      <header className="lens-nerve-section-head">
        <div className="lens-nerve-section-heading">
          <h1 className="lens-nerve-section-title">{section.label}</h1>
          <p className="lens-nerve-section-facts">{facts.join(" · ")}</p>
        </div>
        <Button size="sm" variant="primary" onClick={newPage}>
          <Plus aria-hidden="true" className="lens-nerve-button-icon" />
          {newLabel}
        </Button>
      </header>

      {section.id === "reports" ? (
        <InboxArrivals projectId={projectId} onOpenDocument={page => {onRefresh?.(); onOpenDocument(page);}} />
      ) : null}

      {docs === null && failed ? (
        <div className="lens-nerve-empty lens-nerve-card" role="alert">
          <b>Could not read this project's pages.</b>
          {onRefresh ? (
            <Button size="sm" variant="outline" onClick={onRefresh}>
              Try again
            </Button>
          ) : null}
        </div>
      ) : docs === null ? (
        <LoadingPlaceholder className="lens-nerve-empty" label="Loading pages..." />
      ) : docs.length === 0 ? (
        <div className="lens-nerve-empty lens-nerve-card">
          <Icon aria-hidden="true" className="lens-nerve-empty-icon" />
          <b>No {section.label.toLowerCase()} yet</b>
          <span>
            {section.template ? `Pages made from the ${templateLabel.toLowerCase()} template land here.` : "New pages in this section land here."}
          </span>
          <Button size="sm" variant="outline" onClick={newPage}>
            <Plus aria-hidden="true" className="lens-nerve-button-icon" />
            {newLabel}
          </Button>
        </div>
      ) : (
        <ul className="lens-nerve-card lens-nerve-section-rows" aria-label={`${section.label} pages`}>
          {docs.map((doc) => (
            <li key={doc.path}>
              <button type="button" className="lens-nerve-section-row" onClick={() => onOpenDocument(docRefOf(doc))}>
                <Icon aria-hidden="true" className="lens-nerve-row-icon" />
                <span className="lens-nerve-row-title">
                  {doc.title}
                  {section.id === "rcas" && <RcaInfo doc={doc}/>}
                </span>
                {readPages ? (
                  <span className="lens-nerve-read-chip" data-state={readPages.get(doc.path) ?? "new"}>
                    {readPages.get(doc.path) ?? "new"}
                  </span>
                ) : null}
                <NerveOwner doc={doc} />
                <span className="lens-nerve-row-time">{nerveAge(doc.updated_at)}</span>
                <ChevronRight aria-hidden="true" className="lens-nerve-row-chevron" />
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** Reports that arrived in the inbox: promote one into Reports and open it. */
export function InboxArrivals({ projectId, onOpenDocument }: { projectId: string; onOpenDocument(ref: NerveDocRef): void }) {
  const [state, setState] = useState<{ projectId: string; docs: readonly ProjectDocSummary[] } | null>(null);
  const [promoting, setPromoting] = useState("");
  const [error, setError] = useState("");

  const read = useCallback(() => {
    let current = true;
    void Promise.resolve()
      .then(() => listProjectDocs(projectId, "inbox"))
      .then(
        (result) => {
          if (current) setState({ projectId, docs: result?.docs ?? [] });
        },
        () => {
          if (current) setState({ projectId, docs: [] });
        },
      );
    return () => {
      current = false;
    };
  }, [projectId]);
  useEffect(() => {
    let stop = read();
    const onChanged = (event: Event) => {
      const detail = ((event as CustomEvent).detail ?? {}) as Record<string, unknown>;
      const id = detail.id ?? detail.project_id;
      if (typeof id === "string" && id && id !== projectId) return;
      const inboxEvent = detail.doc_kind === "inbox" || detail.source_kind === "inbox" || missedEvents(detail);
      if (!inboxEvent && Object.keys(detail).some(key => key !== "id" && key !== "project_id")) return;
      stop();
      stop = read();
    };
    window.addEventListener(LENS_PROJECTS_REFRESH_EVENT, onChanged);
    return () => {
      stop();
      window.removeEventListener(LENS_PROJECTS_REFRESH_EVENT, onChanged);
    };
  }, [projectId, read]);

  const docs = state?.projectId === projectId ? state.docs : [];
  if (!docs.length && !error) return null;

  const promote = (slug: string) => {
    if (promoting) return;
    setPromoting(slug);
    setError("");
    promoteProjectDoc(projectId, slug, "reports")
      .then((promoted) => {
        setPromoting("");
        read();
        // The host's projects_changed event refreshes other surfaces.
        onOpenDocument({ kind: "reports", slug: promoted.slug, title: promoted.title });
      })
      .catch((err) => {
        setPromoting("");
        setError(errorMessage(err, "Could not move this report into Reports."));
      });
  };

  return (
    <section className="lens-nerve-inbox" aria-label="New arrivals">
      <h2 className="lens-nerve-subhead">New arrivals</h2>
      {error ? <div className="lens-nerve-error" role="alert">{error}</div> : null}
      <ul className="lens-nerve-card lens-nerve-section-rows">
        {docs.map((doc) => (
          <li key={doc.path} className="lens-nerve-inbox-row">
            <span className="lens-nerve-row-title">{doc.title}</span>
            <span className="lens-nerve-row-time">{nerveAge(doc.updated_at)}</span>
            <Button size="xs" variant="outline" disabled={Boolean(promoting)} onClick={() => promote(doc.slug)}>
              {promoting === doc.slug ? "Moving…" : "Move to Reports"}
            </Button>
          </li>
        ))}
      </ul>
    </section>
  );
}


/** RCA summaries only use facts stated in the document. */
function RcaInfo({doc}: {doc: ProjectDocSummary}) {
  const field = (key: string) => {
    const raw = doc.header?.[key] ?? doc.metadata?.[key];
    return typeof raw === "string" ? raw.split("\n")[0]?.trim() : undefined;
  };
  const byline = [field("ticket"), field("author"), doc.date ?? field("date")].filter(Boolean);
  const cause = field("cause") || field("root_cause");
  return <>
    {!!byline.length && <span className="lens-nerve-row-snippet">{byline.join(" · ")}</span>}
    {cause && <span className="lens-nerve-row-snippet">{cause}</span>}
  </>;
}
