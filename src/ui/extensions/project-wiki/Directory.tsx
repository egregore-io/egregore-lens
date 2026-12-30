import { PageComing } from "@/ui/design/patterns/layout";
import { useCallback, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import {
  ArrowDownUp, ArrowRight, ChevronDown, ChevronRight, Folder, Plus, Search, Users, type LucideIcon,
} from "lucide-react";
import { useTicketOwnerDisplay, type ProjectDocSummary } from "@/ui/extensions/host";
import { Identicon } from "@/ui/design/primitives";
import { useThemeScopeProps } from "@/ui/design/ThemeScope";
import type { NervePageReadState, NerveSectionRecord } from "./nerveHomeApi";
import { collectionTones, directoryRow, isDirectory } from "./directoryModel";
import { checklistProgress } from "./projectDocumentModel";
import { nerveSectionIcon } from "./nerveSectionIcons";
import { DirectoryAuthor } from "./DirectoryAuthor";
import { NerveDecoArt } from "./NerveDecoArt";
import { SectionArt } from "./SectionArt";
import "./Directory.css";

export { isDirectory } from "./directoryModel";

const sorts = ["Index order", "Newest first", "Oldest first", "Title A–Z"];
const decoSorts = ["Newest first", "Oldest first", "Title A–Z", "Index order"];
const batch = 24;

const SINGULAR_SECTION: Record<string, string> = {
  plans: "Plan",
  specs: "Spec",
  briefs: "Brief",
  reports: "Report",
  documents: "Document",
  rcas: "RCA",
};

function shortDay(timestamp: number, fallback: string): string {
  if (!timestamp) return fallback;
  return new Date(timestamp).toLocaleDateString("en-GB", { day: "numeric", month: "short" });
}

function decoRowSubtitle(doc: ProjectDocSummary, sectionId: string, sectionLabel: string): string {
  const singular = SINGULAR_SECTION[sectionId]
    ?? (sectionLabel.endsWith("s") && sectionLabel.length > 3 ? sectionLabel.slice(0, -1) : sectionLabel);
  const mins = typeof doc.word_count === "number" && doc.word_count > 0
    ? `${Math.max(1, Math.round(doc.word_count / 230))} min`
    : "";
  const progress = checklistProgress(doc);
  const progressPart = progress ? `${progress.done} of ${progress.total} done` : "";
  return [singular, mins, progressPart].filter(Boolean).join(", ");
}

export interface DirectoryVisit {
  section: string;
  query: string;
  author: string;
  sort: string;
  limit: number;
  path: string;
  top: number;
}

function Selector({ label, icon: Icon, value, options, change }: {
  label: string;
  icon: LucideIcon;
  value: string;
  options: { id: string; label: string }[];
  change: (next: string) => void;
}) {
  return <label className="nd-picker">
    <Icon aria-hidden="true" size={18} />
    <span>{options.find(item => item.id === value)?.label}</span>
    <ChevronDown aria-hidden="true" size={18} />
    <select aria-label={label} value={value} onChange={event => change(event.currentTarget.value)}>
      {options.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
    </select>
  </label>;
}

function scrollHost(node: HTMLElement) {
  for (let el = node; el; el = el.parentElement!) {
    if (/^(auto|scroll)$/.test(getComputedStyle(el).overflowY)) return el;
  }
  return document.scrollingElement ?? node;
}

export function Directory({
  projectId, projectName, projectIcon: ProjectIcon = Folder, section, sections, docs, visit, readPages, newLabel, onNew, onHome, onSection,
  onRead, failed, onRefresh, children,
}: {
  projectId?: string;
  projectName?: string;
  projectIcon?: LucideIcon;
  section: NerveSectionRecord;
  sections: readonly NerveSectionRecord[];
  docs: readonly ProjectDocSummary[] | null;
  visit: DirectoryVisit | null;
  readPages: ReadonlyMap<string, NervePageReadState> | null;
  newLabel: string;
  onNew(): void;
  onHome(): void;
  onSection(id: string): void;
  onRead(doc: ProjectDocSummary, position: DirectoryVisit): void;
  failed: boolean;
  onRefresh(): void;
  children?: ReactNode;
}) {
  const deco = useThemeScopeProps()["data-pc-design"] === "deco";
  const ownerDisplay = useTicketOwnerDisplay();
  const resolveAuthor = useCallback(
    (name: string): string => {
      if (!name || name === "Author unlisted") return name;
      const resolved = ownerDisplay(projectId ?? null, name);
      return resolved.unknown ? name : (resolved.name || name);
    },
    [ownerDisplay, projectId],
  );
  const sortOptions = deco ? decoSorts : sorts;
  const Icon = nerveSectionIcon(section.id, section.icon);
  const tone = collectionTones[section.id];
  const [query, setQuery] = useState(visit?.query ?? "");
  const [author, setAuthor] = useState(visit?.author ?? "");
  const [sort, setSort] = useState(visit?.sort ?? sortOptions[0]);
  const [limit, setLimit] = useState(visit?.limit ?? batch);
  const root = useRef<HTMLDivElement>(null);
  const selected = useRef<HTMLButtonElement>(null);
  const restored = useRef(false);
  const rows = useMemo(
    () =>
      docs?.map((doc) => {
        const base = directoryRow(doc, section.id);
        const resolved = resolveAuthor(base.author);
        return resolved === base.author
          ? base
          : { ...base, author: resolved, search: `${base.search} ${resolved.toLowerCase()}` };
      }) ?? [],
    [docs, resolveAuthor, section.id],
  );
  const authors = useMemo(
    () => Array.from(new Set(rows.map((row) => row.author).filter((name) => !deco || name !== "Author unlisted"))).sort(),
    [deco, rows],
  );
  const matches = useMemo(() => {
    const terms = query.toLowerCase().trim().split(/\s+/);
    const found = rows.filter(row => (!author || author === row.author) && terms.every(term => row.search.includes(term)));
    if (sort === "Title A–Z") found.sort((a, b) => a.title.localeCompare(b.title));
    if (sort === "Newest first") found.sort((a, b) => b.timestamp - a.timestamp);
    if (sort === "Oldest first") found.sort((a, b) => a.timestamp - b.timestamp);
    return found;
  }, [rows, author, query, sort]);

  useLayoutEffect(() => {
    if (!docs || !root.current || restored.current) return;
    restored.current = true;
    scrollHost(root.current).scrollTop = visit?.top ?? 0;
    if (visit) (selected.current ?? root.current.querySelector("input"))?.focus({ preventScroll: true });
  }, [docs, visit]);

  const choices = sections.filter(entry => isDirectory(entry.id));
  const count = matches.length;
  const clear = () => { setQuery(""); setAuthor(""); setSort(sortOptions[0]); setLimit(batch); };
  return <div ref={root} className={`nerve-directory${deco ? " is-deco" : ""}`} data-nerve-section={section.id} data-section={section.id} style={{ "--hue": tone } as CSSProperties}>
    <header>
      <nav aria-label="Breadcrumb">
        {projectName && <><b><ProjectIcon aria-hidden="true" size={18}/>{projectName}</b><em>/</em></>}
        <button type="button" onClick={onHome}>Nerve Center</button>
        <em>/</em>
        <Selector label="Section" icon={Icon} value={section.id} options={choices.some(s => s.id === section.id) ? choices : [section, ...choices]} change={onSection} />
      </nav>
    </header>
    <div className="nd-body">
      <div className="nd-banner" data-section={section.id}>
        {deco ? <NerveDecoArt section={section.id} className="nd-deco-banner-art" /> : <SectionArt section={section.id} />}
        <div className="nd-heading">
          <h1>{section.label}</h1>
          <span aria-live="polite">{docs ? `${count} ${count === 1 ? "page" : "pages"}` : null}</span>
        </div>
      </div>
      <div className="nd-tools">
        <label className="nd-find">
          <Search aria-hidden="true" size={18} />
          <input type="search" aria-label="Search this section" placeholder={`Search ${section.label.toLowerCase()}, authors or tickets`}
            value={query} onChange={event => { setQuery(event.currentTarget.value); setLimit(batch); }} />
        </label>
        <Selector label="Author" value={author} icon={Users}
          options={[{ id: "", label: "All authors" }, ...authors.map(name => ({ id: name, label: name }))]}
          change={next => { setAuthor(next); setLimit(batch); }} />
        <Selector label="Sort pages" value={sort} icon={ArrowDownUp}
          options={sortOptions.map(name => ({ id: name, label: name }))} change={next => { setSort(next); setLimit(batch); }} />
        {deco && <button type="button" className="nd-deco-new" onClick={onNew}>
          <Plus aria-hidden="true" size={15} />
          {newLabel}
        </button>}
      </div>
      {children}
      {!docs ? failed ? <div role="alert" className="nd-empty">
        <b>Could not read this project's pages.</b>
        <button type="button" className="nd-pill" onClick={onRefresh}>Try again</button>
      </div> : <PageComing label="Loading pages..." /> : !count ? <div className="nd-empty">
        <Icon aria-hidden="true" />
        <h2>{rows.length ? "No matching pages" : `No ${section.label} yet`}</h2>
        {rows.length ? <button type="button" className="nd-pill" onClick={clear}>Clear filters</button> : <>
          <p>The first page saved in this section will appear here.</p>
          <button type="button" className="nd-pill" onClick={onNew}>{newLabel} <ArrowRight size={18} aria-hidden="true" /></button>
        </>}
      </div> : <>
        {!deco && <div className="nd-columns"><span>Page</span><span>Author</span><span>Ticket</span><span>Date</span></div>}
        <ul aria-label={`${section.label} pages`}>
          {matches.slice(0, limit).map(({ doc, author: byline, ticket, title, displayDate, timestamp, cause }) => {
            const readState = readPages ? (readPages.get(doc.path) ?? "new") : null;
            const unread = Boolean(readState && readState !== "read");
            const namedAuthor = byline !== "Author unlisted" ? byline : "";
            return <li key={doc.path}><button type="button" className="nd-row" ref={visit?.path === doc.path ? selected : null}
              onClick={event => onRead(doc, { query, author, sort, limit, section: section.id, path: doc.path, top: scrollHost(event.currentTarget).scrollTop })}>
              {deco ? (
                <>
                  <span className="nd-deco-row-art" data-section={section.id} aria-hidden="true">
                    <NerveDecoArt section={section.id} className="nd-deco-row-svg" />
                  </span>
                  <span className="nd-subject">
                    <b>{title}</b>
                    <small className="nd-deco-sub">{decoRowSubtitle(doc, section.id, section.label)}</small>
                    {cause && <span className="nd-cause">{cause}</span>}
                    {readState && <span className="lens-nerve-read-chip lens-nerve-sr-only">{readState}</span>}
                  </span>
                  <span className="nd-who">
                    {namedAuthor ? (
                      <span className="nd-deco-author">
                        <span className="nd-deco-face" aria-hidden="true">
                          <Identicon seed={namedAuthor} className="nd-deco-identicon" />
                        </span>
                        <span>{namedAuthor}</span>
                      </span>
                    ) : null}
                  </span>
                  <span className="nd-ref">{ticket}</span>
                  <time>{shortDay(timestamp, displayDate)}</time>
                  <span className={`nd-deco-dot${unread ? " is-on" : ""}`} title={unread ? "New to you" : undefined} aria-hidden="true" />
                </>
              ) : (
                <>
                  <span className="nd-glyph"><Icon size={18} aria-hidden="true" /></span>
                  <span className="nd-subject">
                    <b>{title}</b>
                    {cause && <span className="nd-cause">{cause}</span>}
                    <span className="nd-mini">{[ticket, byline, displayDate].filter(Boolean).join(" · ")}</span>
                    {readState && <span className="lens-nerve-read-chip lens-nerve-sr-only">{readState}</span>}
                  </span>
                  <span className="nd-who"><DirectoryAuthor name={byline} /></span>
                  <span className="nd-ref">{ticket || "—"}</span>
                  <time>{displayDate}</time>
                  <ChevronRight size={18} aria-hidden="true" />
                </>
              )}
            </button></li>;
          })}
        </ul>
        {count > limit && <button type="button" className="nd-more" onClick={() => setLimit(limit + batch)}>
          {deco ? `Show ${Math.min(batch, count - limit)} more of ${count}` : <>Show more　·　{count - limit} remaining <ChevronDown size={18} aria-hidden="true" /></>}
        </button>}
      </>}
    </div>
  </div>;
}
