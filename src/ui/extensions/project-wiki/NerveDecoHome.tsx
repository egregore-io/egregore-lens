import { NewsRings } from "@/ui/design/motion/Rings";
import { PageComing } from "@/ui/design/patterns/layout";
import { useCallback, useMemo, useState, type CSSProperties, type ReactNode } from "react";
import { ArrowRight, BookOpen, Plus, RefreshCw, Search, X } from "lucide-react";
import { TaskDiscussionSummaries, useTicketOwnerDisplay, type ProjectDocSummary } from "@/ui/extensions/host";
import { Button, Identicon } from "@/ui/design/primitives";
import { LoadingPlaceholder } from "@/ui/design/patterns";
import type { ProjectNerveIndex } from "./nerveIndex";
import { sectionLabelFrom, type NervePageReadState, type NerveSectionRecord } from "./nerveHomeApi";
import { docRefOf, type NerveDocRef } from "./ProjectSectionPage";
import {
  nerveByline,
  nerveContributors,
  nerveSectionOfDoc,
} from "./projectWikiModel";
import { checklistProgress } from "./projectDocumentModel";
import { NerveDecoArt } from "./NerveDecoArt";
import { PagesPlace, type PagesParts } from "./PagesPlace";
import { SearchPassage, type Selection as PassageSelection } from "./SearchPassage";
import { useNerveSearch } from "./useNerveSearch";
import { PhonePages } from "./PhonePages";
import { usePhoneLayout } from "@/ui/design/utils/phonePeek";
import "./nerveDeco.css";

const SINGULAR_SECTION: Record<string, string> = {
  plans: "Plan",
  specs: "Spec",
  briefs: "Brief",
  reports: "Report",
  documents: "Document",
  rcas: "RCA",
  decisions: "Decision",
};

const HIDDEN_DOCUMENT_TYPE = "decisions";
const INITIAL_HOME_ROWS = 10;
const PAGE_STEP_ROWS = 24;
const MAX_SPOTLIGHT = 6;
const MAX_ALSO_ITEMS = 5;
const MAX_POSTER_ROWS = 5;
const DEFAULT_VISIBLE_WRITERS = 8;

function singularLabel(sectionId: string, sections: readonly NerveSectionRecord[]): string {
  if (SINGULAR_SECTION[sectionId]) return SINGULAR_SECTION[sectionId];
  const label = sectionLabelFrom(sections, sectionId);
  return label.endsWith("s") && label.length > 3 ? label.slice(0, -1) : label;
}

function titleSeed(title: string): number {
  let hash = 7;
  for (let i = 0; i < title.length; i += 1) {
    hash = (hash * 31 + title.charCodeAt(i)) >>> 0;
  }
  return hash;
}

function coverTransformStyle(title: string): CSSProperties {
  const hash = titleSeed(title);
  const rot = (hash % 64) - 32;
  const scale = (1.02 + (((hash >> 6) % 34) / 100)).toFixed(2);
  const shiftX = ((hash >> 13) % 16) - 8;
  const shiftY = ((hash >> 18) % 14) - 7;
  return {
    "--cover-rot": `${rot}deg`,
    "--cover-scale": scale,
    "--cover-x": `${shiftX}%`,
    "--cover-y": `${shiftY}%`,
  } as CSSProperties;
}

function shortDate(timestamp: number): string {
  if (!timestamp) return "";
  return new Date(timestamp).toLocaleDateString("en-GB", {
    day: "numeric",
    month: "short",
  });
}

function readingTime(doc: ProjectDocSummary): string {
  if (typeof doc.word_count !== "number" || doc.word_count <= 0) return "";
  return `${Math.max(1, Math.round(doc.word_count / 230))} min`;
}

function ticketOf(doc: ProjectDocSummary): string {
  const raw = doc.header?.ticket ?? doc.metadata?.ticket;
  return typeof raw === "string" ? raw.trim() : "";
}

function pageSummaryMeta(
  doc: ProjectDocSummary,
  sections: readonly NerveSectionRecord[],
  author: string | null,
): string {
  const sectionId = nerveSectionOfDoc(doc);
  const kindPart = `${singularLabel(sectionId, sections)}${author ? ` by ${author}` : ""}`;
  return [kindPart, shortDate(doc.updated_at), readingTime(doc)].filter(Boolean).join(", ");
}

function rowSubtitle(doc: ProjectDocSummary, sections: readonly NerveSectionRecord[]): string {
  const sectionId = nerveSectionOfDoc(doc);
  const progress = checklistProgress(doc);
  const progressPart = progress ? `${progress.done} of ${progress.total} done` : "";
  return [singularLabel(sectionId, sections), readingTime(doc), progressPart].filter(Boolean).join(", ");
}

function allSectionLinkLabel(label: string): string {
  return label === "RCAs" ? "All RCAs" : `All ${label.toLowerCase()}`;
}

export function NerveCoverThumb({
  section,
  title,
  size,
}: {
  section: string;
  title: string;
  size: "wide" | "sm" | "xs" | "row";
}) {
  return (
    <span className={`nerve-cover is-${size}`} data-section={section} aria-hidden="true">
      <NerveDecoArt section={section} className="nerve-cover-art" style={coverTransformStyle(title)} />
    </span>
  );
}

type CommentAnswerItem = Readonly<{
  threadId: string;
  author: string;
  doc: ProjectDocSummary;
  at: number;
}>;

function useNerveCommentAnswers(
  projectId: string,
  docs: readonly ProjectDocSummary[],
): readonly CommentAnswerItem[] {
  const surfaceThreads = TaskDiscussionSummaries.useProjectSurfaces(projectId);
  return useMemo(() => {
    const rows = surfaceThreads.rows;
    if (!rows?.length || !docs.length) return [];
    const byPath = new Map(docs.map((doc) => [doc.path, doc] as const));
    const answers: CommentAnswerItem[] = [];
    for (const row of rows) {
      if (row.state !== "open" || !row.latest) continue;
      const author = row.latest.author;
      if (author.kind !== "agent" && author.kind !== "reply_door") continue;
      const doc = byPath.get(row.path);
      if (!doc || row.count < 2) continue;
      const name = author.label.trim();
      if (!name) continue;
      answers.push({
        threadId: row.threadId,
        author: name,
        doc,
        at: row.latest.createdAt || row.createdAt,
      });
    }
    answers.sort((a, b) => b.at - a.at);
    return answers.slice(0, 2);
  }, [docs, surfaceThreads.rows]);
}

export function NerveDecoHome({
  projectId,
  index,
  sections,
  readPages,
  tools,
  halves,
  onOpenSection,
  onOpenDocument,
  onOpenTemplates,
  onNewBrief,
  onNewReport,
  onCreate,
  onRefresh,
}: {
  projectId: string;
  index: ProjectNerveIndex;
  sections: readonly NerveSectionRecord[];
  readPages?: ReadonlyMap<string, NervePageReadState> | null;
  tools?: ReactNode;
  /** Between the two halves of the Nerve Center. */
  halves?: ReactNode;
  onOpenSection(id: string): void;
  onOpenDocument(ref: NerveDocRef): void;
  onOpenTemplates?: () => void;
  onNewBrief(): void;
  onNewReport?(): void;
  onCreate(): void;
  onRefresh?: () => void;
}) {
  const [query, setQuery] = useState("");
  const [sectionFilter, setSectionFilter] = useState<string>("all");
  const [authorFilter, setAuthorFilter] = useState<string>("");
  const [ranking, setRanking] = useState<"bm25" | "hybrid">("bm25");
  const [passage, selectPassage] = useState<PassageSelection>();
  const [heroIndex, setHeroIndex] = useState(0);
  const [pinnedPoster, setPinnedPoster] = useState<string | null>(null);
  const [visibleCount, setVisibleCount] = useState(INITIAL_HOME_ROWS);
  const [allWritersShown, setAllWritersShown] = useState(false);

  const search = useNerveSearch(projectId, query, { index, limit: 200, ranking });
  const loaded = index.total !== null;
  const searching = Boolean(query.trim());

  const documentSections = useMemo(
    () => sections.filter((section) => section.id !== HIDDEN_DOCUMENT_TYPE),
    [sections],
  );

  const allDocs = useMemo(() => {
    const flat: ProjectDocSummary[] = [];
    for (const entry of index.kinds) {
      for (const doc of entry.docs ?? []) {
        if (nerveSectionOfDoc(doc) !== HIDDEN_DOCUMENT_TYPE) flat.push(doc);
      }
    }
    flat.sort((a, b) => (b.updated_at || 0) - (a.updated_at || 0));
    return flat;
  }, [index]);

  const docsBySection = useMemo(() => {
    const map = new Map<string, ProjectDocSummary[]>();
    for (const sec of documentSections) map.set(sec.id, []);
    for (const doc of allDocs) {
      const id = nerveSectionOfDoc(doc);
      const list = map.get(id);
      if (list) list.push(doc);
      else map.set(id, [doc]);
    }
    return map;
  }, [allDocs, documentSections]);

  const isUnread = (doc: ProjectDocSummary): boolean =>
    Boolean(readPages && readPages.get(doc.path) !== "read");

  const spotlightDocs = useMemo(() => {
    if (!allDocs.length) return [];
    if (!readPages) return allDocs.slice(0, MAX_SPOTLIGHT);
    const unread = allDocs.filter((doc) => readPages.get(doc.path) !== "read");
    if (unread.length >= MAX_SPOTLIGHT) return unread.slice(0, MAX_SPOTLIGHT);
    const seen = new Set(unread.map((doc) => doc.path));
    const rest = allDocs.filter((doc) => !seen.has(doc.path));
    return [...unread, ...rest].slice(0, MAX_SPOTLIGHT);
  }, [allDocs, readPages]);

  const activeHeroIndex = spotlightDocs.length ? heroIndex % spotlightDocs.length : 0;
  const heroDoc = spotlightDocs[activeHeroIndex] ?? null;

  const commentAnswers = useNerveCommentAnswers(projectId, allDocs);
  const alsoDocs = useMemo(() => {
    const cap = Math.max(0, MAX_ALSO_ITEMS - commentAnswers.length);
    return spotlightDocs.filter((doc) => doc !== heroDoc).slice(0, cap);
  }, [commentAnswers.length, heroDoc, spotlightDocs]);

  const filledSections = useMemo(
    () => documentSections.filter((sec) => (docsBySection.get(sec.id)?.length ?? 0) > 0),
    [docsBySection, documentSections],
  );
  const emptySections = useMemo(
    () => documentSections.filter((sec) => (docsBySection.get(sec.id)?.length ?? 0) === 0),
    [docsBySection, documentSections],
  );

  const activePosterId =
    pinnedPoster && filledSections.some((sec) => sec.id === pinnedPoster)
      ? pinnedPoster
      : filledSections[0]?.id ?? null;

  const ownerDisplay = useTicketOwnerDisplay();
  const resolveAuthor = useCallback(
    (raw: string | null | undefined): string | null => {
      const clean = raw?.trim() ?? "";
      if (!clean) return null;
      const resolved = ownerDisplay(projectId, clean);
      return resolved.unknown ? clean : (resolved.name || clean);
    },
    [ownerDisplay, projectId],
  );
  const bylineOf = useCallback(
    (doc: ProjectDocSummary): string | null => resolveAuthor(nerveByline(doc)),
    [resolveAuthor],
  );
  const docAuthors = useCallback(
    (doc: ProjectDocSummary): string[] => {
      const seen = new Map<string, string>();
      for (const raw of nerveContributors([doc])) {
        const canonical = resolveAuthor(raw);
        if (!canonical) continue;
        const key = canonical.toLowerCase();
        if (!seen.has(key)) seen.set(key, canonical);
      }
      return [...seen.values()];
    },
    [resolveAuthor],
  );

  const { writers, writerCounts } = useMemo(() => {
    const names = new Map<string, string>();
    const counts = new Map<string, number>();
    for (const doc of allDocs) {
      for (const canonical of docAuthors(doc)) {
        const key = canonical.toLowerCase();
        if (!names.has(key)) names.set(key, canonical);
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
    }
    return { writers: [...names.values()], writerCounts: counts };
  }, [allDocs, docAuthors]);

  const matched = useMemo(() => {
    const rows: { doc: ProjectDocSummary; hit?: (typeof search.results)[number] }[] = [];
    if (!searching) {
      for (const doc of allDocs) rows.push({ doc });
      return rows;
    }
    const byPath = new Map(allDocs.map((doc) => [doc.path, doc] as const));
    for (const hit of search.results) {
      const doc = byPath.get(hit.path);
      if (!doc || doc.project_id !== projectId || doc.slug !== hit.slug || doc.kind !== hit.kind) continue;
      if (hit.sha256 && doc.sha256 && hit.sha256 !== doc.sha256) continue;
      rows.push({ doc, hit });
    }
    return rows;
  }, [allDocs, projectId, search.results, searching]);

  const authorFiltered = useMemo(() => {
    if (!authorFilter) return matched;
    const needle = authorFilter.toLowerCase();
    return matched.filter(({ doc }) =>
      docAuthors(doc).some((name) => name.toLowerCase() === needle),
    );
  }, [authorFilter, docAuthors, matched]);

  const listed = useMemo(() => {
    if (sectionFilter === "all") return authorFiltered;
    return authorFiltered.filter(({ doc }) => nerveSectionOfDoc(doc) === sectionFilter);
  }, [authorFiltered, sectionFilter]);

  const countForSection = (id: string) =>
    id === "all"
      ? authorFiltered.length
      : authorFiltered.filter(({ doc }) => nerveSectionOfDoc(doc) === id).length;

  const pillSections = useMemo(
    () => documentSections.filter((sec) => (docsBySection.get(sec.id)?.length ?? 0) > 0 || sectionFilter === sec.id),
    [docsBySection, documentSections, sectionFilter],
  );

  const shownRows = searching ? listed : listed.slice(0, visibleCount);
  const remainingRows = Math.max(0, listed.length - shownRows.length);
  const sectionLabel = (id: string) => sectionLabelFrom(sections, id);

  const visibleWriters = allWritersShown ? writers : writers.slice(0, DEFAULT_VISIBLE_WRITERS);

  const phone = usePhoneLayout();
  if (phone) {
    const page = ({ doc, hit }: (typeof matched)[number]) => ({
      doc, section: nerveSectionOfDoc(doc), line: pageSummaryMeta(doc, sections, null), snippet: hit?.match === "body" ? hit.snippet : undefined,
    });
    const all = authorFiltered.map(page);
    return <PhonePages halves={halves} answers={commentAnswers.map(({ threadId, author, doc, at }) => ({ key: threadId, who: resolveAuthor(author) ?? author, title: doc.title, at: shortDate(at), open: () => onOpenDocument({ ...docRefOf(doc) }) }))} query={query} onQuery={setQuery} searching={searching} found={all}
      empty={loaded && allDocs.length ? null : index.failed ? <p className="lens-phone-none" role="alert">The pages could not be read. {onRefresh && <button type="button" className="lens-phone-all" onClick={onRefresh}>Try again</button>}</p>
        : <p className="lens-phone-none">{loaded ? "No pages yet." : "Reading the pages…"}</p>}
      fresh={readPages && !authorFilter ? all.filter(({ doc }) => isUnread(doc)) : []}
      kinds={documentSections.map(({ id, label }) => ({ id, label, pages: all.filter(({ section }) => section === id) })).filter(({ pages }) => pages.length > 0)}
      writers={writers} writer={authorFilter} onWriter={name => setAuthorFilter(authorFilter === name ? "" : name)}
      isUnread={isUnread} open={doc => onOpenDocument(docRefOf(doc))} onTemplates={onOpenTemplates} onBrief={onNewBrief} onReport={onNewReport} />;
  }

  const parts: PagesParts = {
    Head: <header className="nerve-deco-head">
      <h1 className="lens-project-wiki-title">Nerve Center</h1>
      {halves}
      <label className="nerve-deco-find">
        <Search aria-hidden="true" className="lens-nerve-button-icon" />
        <input
          aria-label="Search pages"
          type="search"
          value={query}
          placeholder="Search pages, tickets and authors"
          onChange={(event) => {
            setQuery(event.target.value);
            setVisibleCount(INITIAL_HOME_ROWS);
          }}
        />
        {query ? (
          <button
            type="button"
            className="nerve-deco-find-clear"
            aria-label="Clear search"
            onClick={() => setQuery("")}
          >
            <X aria-hidden="true" className="lens-nerve-button-icon" />
          </button>
        ) : null}
      </label>
      <div className="nerve-deco-head-acts">
        {onOpenTemplates ? (
          <button
            type="button"
            className="nerve-deco-btn"
            aria-label="Sections and templates"
            onClick={onOpenTemplates}
          >
            <BookOpen aria-hidden="true" className="lens-nerve-button-icon" />
            Templates
          </button>
        ) : null}
        <button
          type="button"
          className="nerve-deco-btn is-primary"
          onClick={onCreate}
        >
          <Plus aria-hidden="true" className="lens-nerve-button-icon" />
          Create a page
        </button>
      </div>
    </header>,
    Ranking: searching && <div className="nerve-deco-ranking" role="group" aria-label="Search ranking">
      <button
        type="button"
        className="nerve-deco-pill"
        aria-pressed={ranking === "bm25"}
        onClick={() => setRanking("bm25")}
      >
        Keywords
      </button>
      <button
        type="button"
        className="nerve-deco-pill"
        aria-pressed={ranking === "hybrid"}
        onClick={() => setRanking("hybrid")}
      >
        Keywords and meaning
      </button>
      {search.ranking === "bm25_fallback" && (
        <small role="status">Local semantic search unavailable. Showing keyword matches.</small>
      )}
      {ranking === "hybrid" && search.ranking === "bm25" && (
        <small>Exact reference search</small>
      )}
    </div>,
    Passage: passage?.projectId === projectId && <SearchPassage selection={passage} close={() => selectPassage(undefined)} />,
    NoPages: heroDoc ? null : !loaded && index.failed ? (
      <div className="nerve-deco-hero-in" role="alert">
        <span className="nerve-deco-hero-kicker">Pages unavailable</span>
        <p className="nerve-deco-hero-lead">Could not read this project's pages.</p>
        {onRefresh ? (
          <div className="nerve-deco-hero-acts">
            <button type="button" className="nerve-deco-btn" onClick={onRefresh}>
              <RefreshCw aria-hidden="true" className="lens-nerve-button-icon" />
              Try again
            </button>
          </div>
        ) : null}
      </div>
    ) : !loaded ? (
      <LoadingPlaceholder label="Loading pages..." />
    ) : (
      <div className="nerve-deco-hero-in">
        <span className="nerve-deco-hero-kicker">Nerve Center</span>
        <button
          type="button"
          className="nerve-deco-hero-title"
          onClick={onCreate}
        >
          Create your first page
        </button>
        <div className="nerve-deco-hero-acts">
          <button type="button" className="nerve-deco-btn is-primary" onClick={onCreate}>
            <Plus aria-hidden="true" className="lens-nerve-button-icon" />
            Create a page
          </button>
        </div>
      </div>
    ),
    Writers: writers.length > 0 && <section className="nerve-deco-card nerve-deco-who" aria-label="Who writes here">
      <b>Contributors</b>
      {visibleWriters.map((name) => {
        const count = writerCounts.get(name.toLowerCase()) ?? 0;
        const selected = authorFilter.toLowerCase() === name.toLowerCase();
        return (
          <button
            key={name}
            type="button"
            aria-pressed={selected}
            onClick={() => {
              setAuthorFilter(selected ? "" : name);
              setVisibleCount(INITIAL_HOME_ROWS);
            }}
          >
            <span className="nerve-deco-face" aria-hidden="true">
              <Identicon seed={name} className="nerve-deco-identicon" />
            </span>
            <span>{name}</span>
            {count > 0 ? <small>{count}</small> : null}
          </button>
        );
      })}
      {writers.length > DEFAULT_VISIBLE_WRITERS ? (
        <button
          type="button"
          aria-expanded={allWritersShown}
          onClick={() => setAllWritersShown((value) => !value)}
        >
          {allWritersShown ? "Show fewer" : `+${writers.length - DEFAULT_VISIBLE_WRITERS}`}
        </button>
      ) : null}
    </section>,
    All: (!loaded && !searching && !heroDoc) ? null : <section className="nerve-deco-all" aria-label="Pages">
      <div className="nerve-deco-all-bar">
        <h2>All pages</h2>
        <div className="nerve-deco-pills" role="group" aria-label="Filter pages by section">
          <button
            type="button"
            className="nerve-deco-pill"
            aria-pressed={sectionFilter === "all"}
            onClick={() => {
              setSectionFilter("all");
              setVisibleCount(INITIAL_HOME_ROWS);
            }}
          >
            All <small>{loaded ? countForSection("all") : ""}</small>
          </button>
          {pillSections.map((sec) => (
            <button
              key={sec.id}
              type="button"
              className="nerve-deco-pill"
              aria-pressed={sectionFilter === sec.id}
              onClick={() => {
                setSectionFilter(sec.id);
                setVisibleCount(INITIAL_HOME_ROWS);
              }}
            >
              {sec.label} <small>{loaded ? countForSection(sec.id) : ""}</small>
            </button>
          ))}
        </div>
        <div className="nerve-deco-all-tools">
          {onNewReport ? (
            <Button size="sm" variant="ghost" onClick={onNewReport}>
              24-hour report
            </Button>
          ) : null}
          <Button size="sm" variant="ghost" onClick={onNewBrief}>
            <Plus aria-hidden="true" className="lens-nerve-button-icon" />
            New brief
          </Button>
          {tools}
        </div>
      </div>

      {searching && search.truncated ? (
        <p className="lens-nerve-quiet">More pages may match. Add a word to narrow the search.</p>
      ) : null}

      {!loaded && index.failed ? (
        <div className="lens-nerve-empty nerve-deco-card" role="alert">
          <b>Could not read this project's pages.</b>
          {onRefresh ? (
            <Button size="sm" variant="outline" onClick={onRefresh}>
              <RefreshCw aria-hidden="true" className="lens-nerve-button-icon" />
              Try again
            </Button>
          ) : null}
        </div>
      ) : !loaded ? (
        <PageComing label="Loading pages..." />
      ) : searching && search.status === "loading" ? (
        <LoadingPlaceholder className="lens-nerve-empty" label="Searching..." />
      ) : shownRows.length > 0 ? (
        <>
          <ul
            className="nerve-deco-list"
            aria-label={sectionFilter === "all" ? "All pages" : `${sectionLabel(sectionFilter)} pages`}
          >
            {shownRows.map(({ doc, hit }) => {
              const secId = nerveSectionOfDoc(doc);
              const author = bylineOf(doc);
              const ticket = ticketOf(doc);
              const unread = isUnread(doc);
              const open = () => onOpenDocument(docRefOf(doc));
              return (
                <li key={hit?.passage?.block_id ?? doc.path}>
                  <button
                    type="button"
                    className="nerve-deco-row"
                    onClick={(event) => {
                      if (hit?.passage) selectPassage({ projectId, hit, from: event.currentTarget, open });
                      else open();
                    }}
                  >
                    <span className="nerve-deco-row-art" data-section={secId} aria-hidden="true">
                      <NerveDecoArt section={secId} className="nerve-deco-row-svg" />
                    </span>
                    <span className="nerve-deco-row-main">
                      <b>{doc.title}</b>
                      {hit?.match === "body" ? (
                        <span className="lens-nerve-row-snippet">{hit.snippet}</span>
                      ) : null}
                      <small>
                        {rowSubtitle(doc, sections)}
                        {doc.added != null && doc.removed != null ? (
                          <span className="lens-nerve-changes"> · +{doc.added} −{doc.removed}</span>
                        ) : null}
                      </small>
                    </span>
                    <span className="nerve-deco-row-author">
                      {author ? (
                        <>
                          <span className="nerve-deco-face" aria-hidden="true">
                            <Identicon seed={author} className="nerve-deco-identicon" />
                          </span>
                          <span>{author}</span>
                        </>
                      ) : null}
                    </span>
                    <span className="nerve-deco-row-ticket">{ticket}</span>
                    <time className="nerve-deco-row-date">{shortDate(doc.updated_at)}</time>
                    <span
                      className={`nerve-unread-dot${unread ? " is-on" : ""}`}
                      title={unread ? "New to you" : undefined}
                      aria-label={unread ? "New to you" : undefined}
                    />
                  </button>
                </li>
              );
            })}
          </ul>
          {remainingRows > 0 ? (
            <button
              type="button"
              className="nerve-deco-more"
              onClick={() => setVisibleCount((count) => count + PAGE_STEP_ROWS)}
            >
              Show {Math.min(PAGE_STEP_ROWS, remainingRows)} more of {listed.length}
            </button>
          ) : null}
        </>
      ) : (
        <p className="nerve-still-empty">
          {searching
            ? `No pages match “${query.trim()}”. `
            : allDocs.length
              ? "No page found. "
              : "No pages yet. "}
          {searching || sectionFilter !== "all" || authorFilter ? (
            <button
              type="button"
              onClick={() => {
                setQuery("");
                setSectionFilter("all");
                setAuthorFilter("");
              }}
            >
              {searching ? "Clear the search" : "Show all pages"}
            </button>
          ) : (
            <button type="button" onClick={onCreate}>
              Create a page
            </button>
          )}
        </p>
      )}
    </section>,
  };
  const openDoc = (doc: ProjectDocSummary) => () => onOpenDocument(docRefOf(doc));
  return (
    <PagesPlace parts={parts} given={{
      searching, loaded, create: onCreate,
      hero: heroDoc ? {
        section: nerveSectionOfDoc(heroDoc), title: heroDoc.title, lead: heroDoc.lead ?? "", about: `${isUnread(heroDoc) ? "New" : "Last changed"}: ${pageSummaryMeta(heroDoc, sections, bylineOf(heroDoc))}`,
        read: openDoc(heroDoc), next: spotlightDocs.length > 1 ? () => setHeroIndex((current) => (current + 1) % spotlightDocs.length) : null,
      } : null,
      also: [
        ...commentAnswers.map((answer) => {
          const who = resolveAuthor(answer.author) ?? answer.author;
          return { key: answer.threadId, section: null, who, title: `${who} answered your comment`, about: answer.doc.title, open: openDoc(answer.doc) };
        }),
        ...alsoDocs.map((doc) => ({ key: doc.path, section: nerveSectionOfDoc(doc), who: null, title: doc.title, about: pageSummaryMeta(doc, sections, bylineOf(doc)), open: openDoc(doc) })),
      ],
      kinds: documentSections.map((sec) => {
        const pages = docsBySection.get(sec.id) ?? [];
        return { id: sec.id, name: sec.label, count: pages.length, news: Boolean(readPages && pages.some(isUnread)), open: () => onOpenSection(sec.id),
          latest: pages.slice(0, 3).map((doc) => ({ key: doc.path, title: doc.title, when: shortDate(doc.updated_at), news: Boolean(readPages && isUnread(doc)), open: openDoc(doc) })) };
      }),
    }}>
    <div className="lens-nerve-home nerve-deco-home">
      {parts.Head}

      {parts.Ranking}

      {parts.Passage}

      {!searching && (
        <>
          <div className="nerve-deco-top">
            <section
              className="nerve-deco-card nerve-deco-hero"
              data-section={heroDoc ? nerveSectionOfDoc(heroDoc) : "plans"}
              aria-label="Featured page"
            >
              {heroDoc ? (
                <>
                  <NerveCoverThumb
                    section={nerveSectionOfDoc(heroDoc)}
                    title={heroDoc.title}
                    size="wide"
                  />
                  <div className="nerve-deco-hero-in">
                    <span className="nerve-deco-hero-kicker">
                      {isUnread(heroDoc) ? "New" : "Last changed"}: {pageSummaryMeta(heroDoc, sections, bylineOf(heroDoc))}
                    </span>
                    <button
                      type="button"
                      className="nerve-deco-hero-title"
                      onClick={() => onOpenDocument(docRefOf(heroDoc))}
                    >
                      {heroDoc.title}
                    </button>
                    {heroDoc.lead ? (
                      <p className="nerve-deco-hero-lead">{heroDoc.lead}</p>
                    ) : null}
                    <div className="nerve-deco-hero-acts">
                      <button
                        type="button"
                        className="nerve-deco-btn is-primary"
                        onClick={() => onOpenDocument(docRefOf(heroDoc))}
                      >
                        Read and comment
                      </button>
                      {spotlightDocs.length > 1 ? (
                        <button
                          type="button"
                          className="nerve-deco-btn is-quiet"
                          onClick={() => setHeroIndex((current) => (current + 1) % spotlightDocs.length)}
                        >
                          Next new one
                          <ArrowRight aria-hidden="true" className="lens-nerve-button-icon" />
                        </button>
                      ) : null}
                    </div>
                  </div>
                  {spotlightDocs.length > 1 ? (
                    <span className="nerve-deco-flip" role="group" aria-label="New pages">
                      {spotlightDocs.map((doc, idx) => (
                        <button
                          key={doc.path}
                          type="button"
                          aria-pressed={idx === activeHeroIndex}
                          aria-label={`Show ${doc.title}`}
                          onClick={() => setHeroIndex(idx)}
                        />
                      ))}
                    </span>
                  ) : null}
                </>
              ) : (
                parts.NoPages
              )}
            </section>

            <section className="nerve-deco-card nerve-deco-also" aria-label="Also new">
              <h2>Also new</h2>
              {commentAnswers.map((answer) => {
                const responder = resolveAuthor(answer.author) ?? answer.author;
                return (
                <button
                  key={answer.threadId}
                  type="button"
                  className="nerve-deco-also-item"
                  onClick={() => onOpenDocument(docRefOf(answer.doc))}
                >
                  <span className="nerve-deco-also-face" aria-hidden="true">
                    <Identicon seed={responder} className="nerve-deco-identicon" />
                  </span>
                  <span className="nerve-deco-also-copy">
                    <b>{responder} answered your comment</b>
                    <small>{answer.doc.title}</small>
                  </span>
                </button>
                );
              })}
              {alsoDocs.map((doc) => {
                const idx = spotlightDocs.indexOf(doc);
                return (
                  <button
                    key={doc.path}
                    type="button"
                    className="nerve-deco-also-item"
                    onClick={() => {
                      if (idx >= 0) setHeroIndex(idx);
                      else onOpenDocument(docRefOf(doc));
                    }}
                  >
                    <NerveCoverThumb
                      section={nerveSectionOfDoc(doc)}
                      title={doc.title}
                      size="sm"
                    />
                    <span className="nerve-deco-also-copy">
                      <b>{doc.title}</b>
                      <small>{pageSummaryMeta(doc, sections, null)}</small>
                    </span>
                  </button>
                );
              })}
              {loaded && !commentAnswers.length && !alsoDocs.length ? (
                <p className="nerve-deco-also-empty">Nothing else new yet.</p>
              ) : null}
            </section>
          </div>

          {filledSections.length > 0 ? (
            <div className="nerve-posters" aria-label="Page collections">
              {filledSections.map((sec) => {
                const pages = docsBySection.get(sec.id) ?? [];
                const active = sec.id === activePosterId;
                const hasUnread = Boolean(readPages && pages.some((doc) => readPages.get(doc.path) !== "read"));
                return (
                  <section
                    key={sec.id}
                    className={`nerve-poster${active ? " is-active" : ""}`}
                    data-section={sec.id}
                    data-active={active ? "true" : "false"}
                    onPointerEnter={() => setPinnedPoster(sec.id)}
                    onFocus={() => setPinnedPoster(sec.id)}
                    onClick={(event) => {
                      if (!active && !(event.target instanceof Element && event.target.closest("button"))) {
                        setPinnedPoster(sec.id);
                      }
                    }}
                  >
                    <NerveDecoArt section={sec.id} className="nerve-poster-art" />
                    <button
                      type="button"
                      className="nerve-poster-head"
                      aria-label={`Open ${sec.label}, ${pages.length} ${pages.length === 1 ? "page" : "pages"}`}
                      onClick={() => onOpenSection(sec.id)}
                    >
                      <b>{sec.label}</b>
                      <NewsRings count={hasUnread ? 1 : 0}>
                        {hasUnread ? <span className="nerve-unread-dot is-on" title="Something new" aria-label="Something new" /> : null}
                      </NewsRings>
                      <em>{pages.length}</em>
                    </button>
                    <div className="nerve-poster-list">
                      {pages.slice(0, MAX_POSTER_ROWS).map((doc) => {
                        const author = bylineOf(doc);
                        return (
                          <button
                            key={doc.path}
                            type="button"
                            className="nerve-poster-row"
                            onClick={() => onOpenDocument(docRefOf(doc))}
                          >
                            <NerveCoverThumb section={sec.id} title={doc.title} size="xs" />
                            <b>{doc.title}</b>
                            {author ? (
                              <span className="nerve-deco-face" title={author} aria-hidden="true">
                                <Identicon seed={author} className="nerve-deco-identicon" />
                              </span>
                            ) : (
                              <span aria-hidden="true" />
                            )}
                            <small>{shortDate(doc.updated_at)}</small>
                          </button>
                        );
                      })}
                      <button
                        type="button"
                        className="nerve-poster-all"
                        onClick={() => onOpenSection(sec.id)}
                      >
                        {allSectionLinkLabel(sec.label)}
                      </button>
                    </div>
                  </section>
                );
              })}
            </div>
          ) : null}

          {loaded && emptySections.length > 0 ? (
            <p className="nerve-still-empty">
              Still empty:{" "}
              {emptySections.map((sec, idx) => (
                <span key={sec.id}>
                  {idx > 0 ? ", " : ""}
                  <button type="button" onClick={() => onOpenSection(sec.id)}>
                    {sec.label}
                  </button>
                </span>
              ))}
            </p>
          ) : null}

          {parts.Writers}
        </>
      )}

      {parts.All}
    </div>
    </PagesPlace>
  );
}
