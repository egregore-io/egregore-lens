import { useMemo, useState, type CSSProperties, type ReactNode } from "react";
import { ArrowRight, ArrowUpRight, Clock, ChevronRight, Library } from "lucide-react";
import { Identicon, identiconMark } from "@/ui/design/primitives";
import { LoadingPlaceholder } from "@/ui/design/patterns";
import type { ProjectDocSummary } from "@/ui/extensions/host";
import type { Appearance } from "../projects-dashboard/projectAppearance";
import { HorizonSky } from "../projects-dashboard/HorizonSky";
import { docRefOf, nerveAge, nerveSectionIcon, type NerveDocRef } from "./ProjectSectionPage";
import { nerveContributors, nerveContributorsLine, nerveByline, nerveSectionOfDoc } from "./projectWikiModel";
import { sectionLabelFrom, type NerveSectionRecord } from "./nerveHomeApi";
import { SectionArt } from "./SectionArt";
import { useThemeScopeProps } from "@/ui/design/ThemeScope";
import "./nerve-showcase.css";
import "./nerveDeco.css";

function Person({ name }: { name?: string | null }) {
  if (!name) return null;
  return (
    <span className="lens-nerve-person" style={{ "--tone": identiconMark(name).color } as CSSProperties}>
      <Identicon seed={name} className="lens-nerve-avatar" />{name}
    </span>
  );
}

function pageDate(doc: ProjectDocSummary, full = false, dateOnly = false) {
  const ticket = doc.header?.ticket ?? doc.metadata?.ticket;
  const date = doc.updated_at ? new Date(doc.updated_at).toLocaleDateString("en-GB", {
    day: "numeric", month: "short", year: full ? "numeric" : undefined,
  }) : "";
  return dateOnly ? date : [typeof ticket === "string" ? ticket : "", date].filter(Boolean).join(" · ");
}

export function NerveShowcase({
  layout, docs, groups, sections, loaded, failed, projectName, onOpenSection, onOpenDocument, onCreate,
}: {
  layout: Appearance["nerve"]["layout"];
  docs: ProjectDocSummary[];
  groups: Map<string, ProjectDocSummary[]>;
  sections: readonly NerveSectionRecord[];
  loaded: boolean;
  failed: boolean;
  projectName?: string;
  onOpenSection(id: string): void;
  onOpenDocument(ref: NerveDocRef): void;
  onCreate(): void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [latest, setLatest] = useState(false);
  const deco = useThemeScopeProps()["data-pc-design"] === "deco" && layout === "horizon";
  const writers = useMemo(() => nerveContributors(docs), [docs]);
  const label = (id: string) => sectionLabelFrom(sections, id);
  const icon = (id: string) => nerveSectionIcon(id, sections.find(s => s.id === id)?.icon);
  const preferred = {
    desk: "decisions", team: "decisions", focus: "plans", horizon: "plans", reader: "plans",
    workbench: "documents", library: "specs", spotlight: null, gallery: null, sections: null, mosaic: null,
  }[layout];
  const featured = (preferred && groups.get(preferred)?.[0]) || docs[0];
  const kind = featured ? nerveSectionOfDoc(featured) : "specs";
  const Icon = icon(kind);
  const written = useMemo(() => {
    const counts = new Map<string, number>();
    if (deco) for (const doc of docs) {
      for (const person of nerveContributors([doc])) {
        const key = person.toLowerCase();
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
    }
    return counts;
  }, [deco, docs]);
  const contributors = (
    <aside className="lens-nerve-contributors" aria-label="Who writes here" title={nerveContributorsLine(writers)}>
      <b>Contributors</b>
      {writers.length === 0 && <span>{loaded ? "No contributors yet" : "—"}</span>}
      {writers.slice(0, expanded ? undefined : 4).map(name => {
        const count = written.get(name.toLowerCase());
        return count ? <span key={name}><Person name={name} /> <small>{count} {count === 1 ? "page" : "pages"}</small></span>
          : <Person key={name} name={name} />;
      })}
      {writers.length > 4 && (
        <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          {expanded ? "Show fewer" : `+${writers.length - 4}`}
        </button>
      )}
    </aside>
  );
  const lead = (
    <section className="lens-nerve-feature" data-section={kind}>
      {layout === "reader" && <span className="lens-nerve-sticker">Featured page</span>}
      {layout === "horizon" ? <HorizonSky /> : <SectionArt section={kind} />}
      {featured ? (
        <button type="button" className="lens-nerve-feature-kind" onClick={() => onOpenSection(kind)}>
          <Icon aria-hidden="true" size={17} />{deco ? kind === "plans" ? "Featured plan" : "Featured page" : label(kind)}<ChevronRight aria-hidden="true" size={17} />
        </button>
      ) : <span className="lens-nerve-feature-kind"><Icon size={17} />{projectName}</span>}
      {featured ? (
        <button type="button" className="lens-nerve-feature-title" aria-label={`Read ${featured.title}`}
          onClick={() => onOpenDocument(docRefOf(featured))}>
          {featured.title}
        </button>
      ) : loaded && !failed ? (
        <button type="button" className="lens-nerve-feature-title" aria-label="Start a page" onClick={onCreate}>
          Create your first page
        </button>
      ) : (
        <span className="lens-nerve-feature-title" role={failed ? "alert" : "status"}>
          {failed ? "Pages unavailable" : "Loading pages…"}
        </span>
      )}
      {featured && <>
        <p className="lens-nerve-feature-byline">
          {(deco || layout === "reader") && <Person name={nerveByline(featured)} />}
          {pageDate(featured, !deco, deco)}
        </p>
        <div className="lens-nerve-feature-meta">
          {!deco && layout !== "reader" && <Person name={nerveByline(featured)} />}
          <button type="button" onClick={() => onOpenDocument(docRefOf(featured))}>{deco ? kind === "plans" ? "Read plan" : "Read page" : layout === "horizon" ? "View details" : "Read page"} <ArrowRight size={17} /></button>
        </div>
      </>}
    </section>
  );
  const limit = deco ? 5 : ["spotlight", "library", "mosaic", "reader"].includes(layout) ? 4 : layout === "sections" ? 5 : 6;
  const recent = (
    <section className="lens-nerve-recent" aria-label="Recently updated">
      <h2>{deco ? <><Clock size={16} /> Recently updated
        {groups.has("reports") && <button type="button" onClick={() => onOpenSection("reports")}>Reports</button>}</> : "Recently updated pages"}</h2>
      {!loaded ? failed ? <p role="alert">Could not load pages.</p> : <LoadingPlaceholder label="Loading pages..." />
        : !docs.length ? <p>Nothing written yet.</p> : (
          <ul className="lens-nerve-recent-list">
            {docs.slice(0, limit).map(doc => {
              const id = nerveSectionOfDoc(doc);
              const Symbol = icon(id);
              return <li key={doc.path} data-section={id}>
                <button type="button" className="lens-nerve-recent-item" onClick={() => onOpenDocument(docRefOf(doc))}>
                  <i><Symbol size={17} aria-hidden="true" /></i>
                  <span className="lens-nerve-recent-main">
                    <b>{doc.title}</b>
                    <small>{label(id)} · {pageDate(doc, false, deco)}</small>
                    <span className="lens-nerve-sr-only">{label(id)} · {nerveAge(doc.updated_at)}</span>
                  </span>
                  <span className="lens-nerve-read">Read <ArrowRight size={15} /></span>
                  <Person name={nerveByline(doc)} />
                </button>
              </li>;
            })}
          </ul>
        )}
    </section>
  );
  if (deco) return (
    <section className="lens-nerve-bento nerve-deco" data-style="deco" aria-label="Page collections">
      <section className="nerve-shelf">
        <h2><Library size={16} /> Sections</h2>
        {Array.from(groups, ([id, pages]) => (
          <button type="button" key={id} data-section={id}
            aria-label={`Open ${label(id)}, ${loaded ? pages.length : "loading"} ${pages.length === 1 ? "page" : "pages"}`}
            onClick={() => onOpenSection(id)}>
            <i aria-hidden="true" /><b>{label(id)}</b><small>{loaded ? pages.length : "—"}</small>
          </button>
        ))}
      </section>
      {lead}
      {recent}
      {contributors}
    </section>
  );
  const titled = ["reader", "focus", "team"].includes(layout);
  const books = (
    <div className="lens-nerve-tiles" data-titled={titled || undefined}>
      {titled && <h2>Sections</h2>}
      {Array.from(groups, ([id, pages]) => {
        const Symbol = icon(id);
        const count = loaded ? `${pages.length} ${pages.length === 1 ? "page" : "pages"}` : "loading";
        const first = pages[0];
        return (
          <button key={id} type="button" data-section={id} className="lens-nerve-tile-open"
            aria-label={`Open ${label(id)}, ${count}`} onClick={() => onOpenSection(id)}>
            <span><Symbol aria-hidden="true" />{layout !== "mosaic" && layout !== "reader" && <small>{count}</small>}</span>
            <SectionArt section={id} />
            <strong>{label(id)}<ChevronRight aria-hidden="true" size={17} /></strong>
            {layout === "mosaic" && <>
              {first && <b>{first.title}</b>}
              <small>{count}</small>
              {first && <Person name={nerveByline(first)} />}
              <ArrowUpRight aria-hidden="true" size={17} className="lens-nerve-open-mark" />
            </>}
          </button>
        );
      })}
      {layout === "reader" && contributors}
    </div>
  );
  const galleryCover = (page: ProjectDocSummary) => (
    <button type="button" key={page.path} data-section={nerveSectionOfDoc(page)}
      className="lens-nerve-gallery-cover" onClick={() => onOpenDocument(docRefOf(page))}>
      <SectionArt section={nerveSectionOfDoc(page)} />
      <strong>{page.title}</strong>
      <Person name={nerveByline(page)} />
    </button>
  );
  const stack = (top: ReactNode, bottom: ReactNode) => <div className="lens-nerve-stack">{top}{bottom}</div>;
  const renderLayout = () => {
    switch (layout) {
      case "focus": case "horizon": case "desk": return <>{stack(lead, books)}{stack(recent, contributors)}</>;
      case "workbench": return <>{stack(recent, contributors)}{stack(lead, books)}</>;
      case "library": return <>{stack(contributors, lead)}{stack(books, recent)}</>;
      case "sections": return <>{stack(contributors, recent)}{books}</>;
      case "team": return <>{recent}{stack(lead, contributors)}{books}</>;
      case "reader": return <>{books}{lead}{stack(recent, docs.length > limit && (
        <section className="lens-nerve-recent">
          <h2>More pages</h2>
          {docs.slice(limit, limit + 2).map(doc => <button key={doc.path} type="button"
            onClick={() => onOpenDocument(docRefOf(doc))}>{doc.title}</button>)}
        </section>
      ))}</>;
      case "mosaic": return <>{books}{recent}{contributors}</>;
      case "gallery": return <>
        <div className="lens-nerve-gallery-filter">
          <button type="button" aria-pressed={!latest} onClick={() => setLatest(false)}>All sections</button>
          <button type="button" aria-pressed={latest} onClick={() => setLatest(true)}><Clock size={17} />Recently updated pages</button>
          {contributors}
        </div>
        {latest ? docs.length ? (
          <div className="lens-nerve-gallery-row" data-latest>{docs.slice(0, 12).map(galleryCover)}</div>
        ) : recent : Array.from(groups, ([id, pages]) => {
          const Symbol = icon(id);
          return (
            <div key={id} data-section={id} className="lens-nerve-gallery-row">
              <button type="button" className="lens-nerve-gallery-label" onClick={() => onOpenSection(id)}>
                <Symbol aria-hidden="true" size={17} />{label(id)}{" "}<ChevronRight aria-hidden="true" size={16} />
                <small>{pages.length} {pages.length === 1 ? "page" : "pages"}</small>
              </button>
              {pages.slice(0, 4).map(galleryCover)}
            </div>
          );
        })}
      </>;
      case "spotlight": return <>{stack(lead, contributors)}{books}{recent}</>;
    }
  };
  return <section className="lens-nerve-bento" data-style={layout} aria-label="Page collections">{renderLayout()}</section>;
}
