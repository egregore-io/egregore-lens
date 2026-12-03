// The Control Center's Documents panel: the index of a project's plans, docs
// and reports. Opening a document adds a tab of its own (project-document);
// the index stays where it is.
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import {
  BookOpen,
  FileText,
  Layers3,
  Newspaper,
  RefreshCw,
  Search,
} from "lucide-react";
import { Button } from "@/ui/design/primitives";
import { LoadingPlaceholder, paneTabStripShortcuts } from "@/ui/design/patterns";
import {
  indexProjectDocs,
  listProjectDocs,
  promoteProjectDoc,
  type ExtensionSurfaceRenderProps,
  type ProjectDocIndexResult,
  type ProjectDocSummary,
} from "@/ui/extensions/host";
import {
  PROJECT_WIKI_CLOSED_EVENT,
  projectWikiCompositionId,
  type ProjectWikiClosedPayload,
} from "./projectWikiEvents";
import {
  PROJECT_WIKI_KINDS,
  groupProjectDocs,
  groupsFromProjectDocRecord,
  normalizePlanCommentCounts,
  normalizeWikiTarget,
  planCommentCountForDoc,
  sortProjectDocs,
  type ProjectWikiPlanCommentCounts,
  type ProjectWikiKind,
} from "./projectWikiModel";
import {
  commentCountStorage,
  errorMessage,
  formatDocDate as formatDate,
  planCommentCountsKey,
} from "./planCommentStore";
import { projectDocumentOpenInput } from "./projectDocumentTabs";
import { ProgressTracker } from "./ProjectDocumentHeader";
import { checklistProgress } from "./projectDocumentModel";
import "./project-wiki.css";

type WikiDocsByKind = Record<ProjectWikiKind, ProjectDocSummary[]>;
type WikiDocsState = {
  docs: WikiDocsByKind;
  inbox: ProjectDocSummary[];
  planIndex: ProjectDocIndexResult | null;
  loading: boolean;
  error: string;
};
const EMPTY_DOCS: WikiDocsByKind = {
  plans: [],
  docs: [],
  reports: [],
};

const WIKI_TABS: Array<{
  kind: ProjectWikiKind;
  label: string;
  Icon: typeof BookOpen;
}> = [
  { kind: "plans", label: "Plans", Icon: Layers3 },
  { kind: "docs", label: "Docs", Icon: BookOpen },
  { kind: "reports", label: "Reports", Icon: Newspaper },
];

export function ProjectWikiSurface({
  contract,
  pane,
  updateParams,
}: ExtensionSurfaceRenderProps) {
  const surfaceParams = contract.params ?? pane.params ?? {};
  const projectId =
    typeof surfaceParams.projectId === "string" ? surfaceParams.projectId : "";

  useEffect(() => {
    if (!projectId) return;
    return () => {
      const payload = { projectId } satisfies ProjectWikiClosedPayload;
      contract.bus.publish({
        type: PROJECT_WIKI_CLOSED_EVENT,
        compositionId: projectWikiCompositionId(projectId),
        sourceSurfaceId: contract.identity.surfaceId,
        projectId,
        payload,
      });
    };
  }, [contract.bus, contract.identity.surfaceId, projectId]);

  const layout = contract.capabilities.layout;
  const openDocumentTab = useCallback(
    (ref: { kind: ProjectWikiKind; slug: string; title?: string }) => {
      if (!projectId || !layout.available) return;
      // A document is a tab of its own, beside this index (C: opening adds a tab).
      layout.openSurface(projectDocumentOpenInput({ projectId, ...ref }));
    },
    [layout, projectId],
  );

  return (
    <ProjectWikiIndex
      projectId={projectId}
      kindParam={surfaceParams.kind}
      slugParam={surfaceParams.slug}
      onParams={updateParams}
      onOpenDocument={openDocumentTab}
    />
  );
}

/**
 * A project's documents index (plans, docs, reports, inbox): its own surface
 * (Documents) and, in the Control Center, the Nerve Center tab's home. The
 * host decides where an opened document goes (a tab of its own, or the
 * Nerve Center tab's page view).
 */
export function ProjectWikiIndex({
  projectId,
  kindParam: surfaceKindParam,
  slugParam: surfaceSlugParam,
  onParams,
  onOpenDocument,
  heading,
}: {
  projectId: string;
  /** The kind (and document) an opener names; the index keeps the kind. */
  kindParam?: unknown;
  slugParam?: unknown;
  /** Selection mirrored to the host's params (the Documents surface). */
  onParams?: (params: { projectId: string; kind: ProjectWikiKind; slug: string }) => void;
  onOpenDocument: (ref: { kind: ProjectWikiKind; slug: string; title?: string }) => void;
  /** Replaces the default "Control Center · Documents" heading. */
  heading?: ReactNode;
}) {
  const initialKind = wikiKindValue(surfaceKindParam) ?? "plans";
  const [activeKind, setActiveKind] = useState<ProjectWikiKind>(initialKind);
  const [wikiQuery, setWikiQuery] = useState("");
  const [docsState, setDocsState] = useState<WikiDocsState>({
    docs: EMPTY_DOCS,
    inbox: [],
    planIndex: null,
    loading: false,
    error: "",
  });
  const [promotingSlug, setPromotingSlug] = useState("");
  const [planCommentCounts, setPlanCommentCounts] =
    useState<ProjectWikiPlanCommentCounts>({});
  const scrollPositions = useRef<Record<ProjectWikiKind, number>>({
    plans: 0,
    docs: 0,
    reports: 0,
  });
  const lastSurfaceSelectionRef = useRef("");
  const scrollerRef = useRef<HTMLDivElement | null>(null);

  const loadIndexes = useCallback(() => {
    if (!projectId) return;
    setDocsState((current) => ({ ...current, loading: true, error: "" }));
    void (async () => {
      try {
        const planIndex = await indexProjectDocs(projectId).catch(() => null);
        const entries = await Promise.all(
          ([...PROJECT_WIKI_KINDS, "inbox"] as Array<ProjectWikiKind | "inbox">).map((kind) =>
            listProjectDocs(projectId, kind).then((result) => [
              kind,
              kind === "inbox"
                ? sortProjectDocs("reports", result.docs)
                : sortProjectDocs(kind, result.docs),
            ] as const),
          ),
        );
        const mapped = Object.fromEntries(entries);
        setDocsState({
          docs: {
            plans: planIndex?.plans ?? ((mapped.plans ?? []) as ProjectDocSummary[]),
            docs: (mapped.docs ?? []) as ProjectDocSummary[],
            reports: (mapped.reports ?? []) as ProjectDocSummary[],
          },
          inbox: (mapped.inbox ?? []) as ProjectDocSummary[],
          planIndex,
          loading: false,
          error: "",
        });
      } catch (err) {
        setDocsState({
          docs: EMPTY_DOCS,
          inbox: [],
          planIndex: null,
          loading: false,
          error: errorMessage(err, "Could not load documents."),
        });
      }
    })();
  }, [projectId]);

  useEffect(() => {
    loadIndexes();
  }, [loadIndexes]);

  useEffect(() => {
    if (!projectId) {
      setPlanCommentCounts({});
      return;
    }
    const key = planCommentCountsKey(projectId);
    const refresh = () => {
      setPlanCommentCounts(
        normalizePlanCommentCounts(commentCountStorage.readJson<unknown>(key, null)),
      );
    };
    refresh();
    return commentCountStorage.subscribe(key, refresh);
  }, [projectId]);

  const openDoc = useCallback(
    (kind: ProjectWikiKind, slug: string, title?: string) => {
      if (!projectId || !slug) return;
      onOpenDocument({ kind, slug, ...(title ? { title } : {}) });
    },
    [onOpenDocument, projectId],
  );

  // An opener that names a document (an Overview tracker, a chat link, a
  // restored layout) opens that document's tab; this panel stays the index.
  useEffect(() => {
    if (!projectId) return;
    const nextKind = wikiKindValue(surfaceKindParam) ?? "plans";
    const rawSlug = typeof surfaceSlugParam === "string" ? surfaceSlugParam : "";
    const nextSlug = normalizeWikiTarget(rawSlug);
    const selectionKey = `${projectId}\u0000${nextKind}\u0000${nextSlug}`;
    if (lastSurfaceSelectionRef.current === selectionKey) return;
    lastSurfaceSelectionRef.current = selectionKey;
    setActiveKind(nextKind);
    if (!nextSlug) return;
    onParams?.({ projectId, kind: nextKind, slug: "" });
    openDoc(nextKind, nextSlug);
  }, [onParams, openDoc, projectId, surfaceKindParam, surfaceSlugParam]);

  const selectKind = useCallback((kind: ProjectWikiKind) => {
    if (scrollerRef.current) {
      scrollPositions.current[activeKind] = scrollerRef.current.scrollTop;
    }
    setActiveKind(kind);
    onParams?.({ projectId, kind, slug: "" });
    requestAnimationFrame(() => {
      if (scrollerRef.current) {
        scrollerRef.current.scrollTop = scrollPositions.current[kind] ?? 0;
      }
    });
  }, [activeKind, onParams, projectId]);

  const promoteInboxDoc = useCallback(
    (slug: string) => {
      if (!projectId || promotingSlug) return;
      setPromotingSlug(slug);
      promoteProjectDoc(projectId, slug, "reports")
        .then((promoted) => {
          setPromotingSlug("");
          loadIndexes();
          openDoc("reports", promoted.slug, promoted.title);
        })
        .catch((err) => {
          setPromotingSlug("");
          setDocsState((current) => ({
            ...current,
            error: errorMessage(err, "Could not promote inbox report."),
          }));
        });
    },
    [loadIndexes, openDoc, projectId, promotingSlug],
  );

  if (!projectId) {
    return (
      <div className="lens-project-wiki lens-project-wiki-empty">
        <BookOpen className="lens-project-wiki-empty-icon" />
        <span>Open a project to read its documents.</span>
      </div>
    );
  }

  return (
    <div className="lens-project-wiki">
      <header className="lens-project-wiki-header">
        {heading ?? (
          <div>
            <div className="lens-project-wiki-kicker">Control Center</div>
            <h1 className="lens-project-wiki-title">Documents</h1>
          </div>
        )}
        <Button
          type="button"
          size="icon-xs"
          variant="ghost"
          aria-label="Refresh documents"
          title="Refresh documents"
          onClick={loadIndexes}
        >
          <RefreshCw className="lens-project-wiki-button-icon" />
        </Button>
      </header>

      <nav
        aria-label="Document kinds"
        className="lens-project-wiki-tabs"
        role="tablist"
      >
        {WIKI_TABS.map(({ kind, label, Icon }, index) => (
          <button
            key={kind}
            aria-controls="project-wiki-panel"
            aria-selected={activeKind === kind}
            className="lens-project-wiki-tab"
            data-active={activeKind === kind ? "true" : "false"}
            data-project-wiki-tab={kind}
            id={`project-wiki-tab-${kind}`}
            onClick={() => selectKind(kind)}
            onKeyDown={(event) => {
              let nextIndex: number | null = null;
              if (event.key === "ArrowRight") {
                nextIndex = (index + 1) % WIKI_TABS.length;
              }
              if (event.key === "ArrowLeft") {
                nextIndex = (index - 1 + WIKI_TABS.length) % WIKI_TABS.length;
              }
              if (event.key === "Home") nextIndex = 0;
              if (event.key === "End") nextIndex = WIKI_TABS.length - 1;
              if (nextIndex === null) return;
              event.preventDefault();
              const next = WIKI_TABS[nextIndex].kind;
              selectKind(next);
              event.currentTarget.parentElement
                ?.querySelector<HTMLButtonElement>(`[data-project-wiki-tab="${next}"]`)
                ?.focus();
            }}
            role="tab"
            tabIndex={activeKind === kind ? 0 : -1}
            type="button"
          >
            <Icon className="lens-project-wiki-button-icon" />
            <span>{label}</span>
            <span className="lens-project-wiki-count">
              {docsState.docs[kind].length}
            </span>
          </button>
        ))}
      </nav>

      {docsState.error ? (
        <div className="lens-project-wiki-error">{docsState.error}</div>
      ) : null}

      <label className="lens-project-wiki-search">
        <Search className="lens-project-wiki-button-icon" />
        <input
          aria-label="Search documents"
          onChange={(event) => setWikiQuery(event.target.value)}
          placeholder="Search documents…"
          type="search"
          value={wikiQuery}
        />
      </label>

      <main
        aria-labelledby={`project-wiki-tab-${activeKind}`}
        className="lens-project-wiki-body"
        id="project-wiki-panel"
        ref={scrollerRef}
        role="tabpanel"
      >
        <WikiIndex
          docs={docsState.docs[activeKind]}
          inboxDocs={docsState.inbox}
          kind={activeKind}
          loading={docsState.loading}
          onOpenDoc={(slug) => {
            const summary = docsState.docs[activeKind].find((doc) => doc.slug === slug)
              ?? docsState.inbox.find((doc) => doc.slug === slug);
            openDoc(activeKind, slug, summary?.title);
          }}
          onPromoteInboxDoc={promoteInboxDoc}
          planCommentCounts={planCommentCounts}
          planIndex={docsState.planIndex}
          promotingSlug={promotingSlug}
          query={wikiQuery}
        />
      </main>
    </div>
  );
}

function WikiIndex({
  docs,
  inboxDocs,
  kind,
  loading,
  onOpenDoc,
  onPromoteInboxDoc,
  planCommentCounts,
  planIndex,
  promotingSlug,
  query,
}: {
  docs: ProjectDocSummary[];
  inboxDocs: ProjectDocSummary[];
  kind: ProjectWikiKind;
  loading: boolean;
  onOpenDoc: (slug: string) => void;
  onPromoteInboxDoc: (slug: string) => void;
  planCommentCounts: ProjectWikiPlanCommentCounts;
  planIndex: ProjectDocIndexResult | null;
  promotingSlug: string;
  query: string;
}) {
  const [planSubtab, setPlanSubtab] = useState<"recent" | "category" | "repo">("recent");
  const normalizedQuery = query.trim().toLocaleLowerCase();
  const matchesQuery = (doc: ProjectDocSummary) =>
    !normalizedQuery ||
    `${doc.title} ${doc.slug} ${doc.category ?? ""} ${doc.repo ?? ""}`
      .toLocaleLowerCase()
      .includes(normalizedQuery);
  const visibleDocs = docs.filter(matchesQuery);
  const visibleInboxDocs = inboxDocs.filter(matchesQuery);
  if (loading) {
    return (
      <LoadingPlaceholder
        className="lens-project-wiki-empty"
        label="Loading documents..."
      />
    );
  }
  if (!visibleDocs.length && !(kind === "reports" && visibleInboxDocs.length)) {
    return (
      <div className="lens-project-wiki-empty">
        {normalizedQuery ? "No documents match this search." : `No ${kind} written yet.`}
      </div>
    );
  }
  if (kind === "plans") {
    return (
      <div className="lens-project-wiki-index">
        <div className="lens-project-wiki-index-header">
          <span className="lens-project-wiki-path">= plans/index.md</span>
          <div className="lens-project-wiki-subtabs" {...paneTabStripShortcuts()}>
            {(["recent", "category", "repo"] as const).map((subtab) => (
              <button
                key={subtab}
                className="lens-project-wiki-subtab"
                data-active={planSubtab === subtab ? "true" : "false"}
                type="button"
                onClick={() => setPlanSubtab(subtab)}
              >
                {subtab}
              </button>
            ))}
          </div>
        </div>
        {planSubtab === "recent" ? (
          <DocRows
            commentCounts={planCommentCounts}
            docs={(planIndex?.plans ?? docs).filter(matchesQuery)}
            kind={kind}
            onOpenDoc={onOpenDoc}
          />
        ) : (
          <GroupedDocRows
            commentCounts={planCommentCounts}
            groups={
              planSubtab === "category"
                ? planIndex
                  ? groupsFromProjectDocRecord(planIndex.by_category)
                      .map((group) => ({ ...group, docs: group.docs.filter(matchesQuery) }))
                      .filter((group) => group.docs.length > 0)
                  : groupProjectDocs(visibleDocs, "category")
                : planIndex
                  ? groupsFromProjectDocRecord(planIndex.by_repo)
                      .map((group) => ({ ...group, docs: group.docs.filter(matchesQuery) }))
                      .filter((group) => group.docs.length > 0)
                  : groupProjectDocs(visibleDocs, "repo")
            }
            kind={kind}
            onOpenDoc={onOpenDoc}
          />
        )}
      </div>
    );
  }
  return (
    <div className="lens-project-wiki-index">
      {kind === "reports" && visibleInboxDocs.length ? (
        <section className="lens-project-wiki-inbox">
          <div className="lens-project-wiki-index-header">
            <span className="lens-project-wiki-path">inbox arrivals</span>
          </div>
          <DocRows
            docs={visibleInboxDocs}
            kind={kind}
            newFlag
            onOpenDoc={onOpenDoc}
            onPromoteDoc={onPromoteInboxDoc}
            promotingSlug={promotingSlug}
          />
        </section>
      ) : null}
      <DocRows docs={visibleDocs} kind={kind} onOpenDoc={onOpenDoc} />
    </div>
  );
}

function GroupedDocRows({
  commentCounts,
  groups,
  kind,
  onOpenDoc,
}: {
  commentCounts?: ProjectWikiPlanCommentCounts;
  groups: Array<{ label: string; docs: ProjectDocSummary[] }>;
  kind: ProjectWikiKind;
  onOpenDoc: (slug: string) => void;
}) {
  return (
    <div className="lens-project-wiki-groups">
      {groups.map((group) => (
        <section key={group.label} className="lens-project-wiki-group">
          <h2>{group.label}</h2>
          <DocRows
            commentCounts={commentCounts}
            docs={group.docs}
            kind={kind}
            onOpenDoc={onOpenDoc}
          />
        </section>
      ))}
    </div>
  );
}

function DocRows({
  commentCounts = {},
  docs,
  kind,
  newFlag = false,
  onOpenDoc,
  onPromoteDoc,
  promotingSlug = "",
}: {
  commentCounts?: ProjectWikiPlanCommentCounts;
  docs: ProjectDocSummary[];
  kind: ProjectWikiKind;
  newFlag?: boolean;
  onOpenDoc: (slug: string) => void;
  onPromoteDoc?: (slug: string) => void;
  promotingSlug?: string;
}) {
  return (
    <div className="lens-project-wiki-rows">
      {docs.map((doc) => {
        const commentCount =
          kind === "plans" ? planCommentCountForDoc(commentCounts, doc) : undefined;
        return (
          <div
            key={doc.slug}
            className="lens-project-wiki-row"
          >
            <button
              className="lens-project-wiki-row-open"
              type="button"
              onClick={() => onOpenDoc(doc.slug)}
            >
              <FileText className="lens-project-wiki-row-icon" />
              <span className="lens-project-wiki-row-main">
                <span className="lens-project-wiki-row-title">{doc.title}</span>
                <span className="lens-project-wiki-row-meta">
                  {formatDate(doc.updated_at)}
                  {doc.repo ? ` · ${doc.repo}` : ""}
                </span>
              </span>
            </button>
            {newFlag ? <span className="lens-project-wiki-chip">new</span> : null}
            <span className="lens-project-wiki-chip">{doc.status}</span>
            <ProgressTracker progress={checklistProgress(doc)} />
            {kind === "docs" ? (
              <span className="lens-project-wiki-chip" data-tone="importance">
                {doc.importance}
              </span>
            ) : null}
            {onPromoteDoc ? (
              <button
                className="lens-project-wiki-promote"
                type="button"
                disabled={Boolean(promotingSlug)}
                onClick={() => onPromoteDoc(doc.slug)}
              >
                {promotingSlug === doc.slug ? "Promoting" : "Promote"}
              </button>
            ) : null}
            {commentCount ? (
              <span
                className="lens-project-wiki-comment-count"
                aria-label={`${commentCount} ${commentCount === 1 ? "comment" : "comments"}`}
                title={`${commentCount} ${commentCount === 1 ? "comment" : "comments"}`}
              >
                {commentCount}
              </span>
            ) : (
              <span className="lens-project-wiki-comment-slot" aria-hidden="true" />
            )}
          </div>
        );
      })}
    </div>
  );
}

function wikiKindValue(value: unknown): ProjectWikiKind | null {
  return PROJECT_WIKI_KINDS.includes(value as ProjectWikiKind)
    ? (value as ProjectWikiKind)
    : null;
}
