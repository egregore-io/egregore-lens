import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowUpRight,
  BookOpen,
  CheckCircle2,
  FileText,
  Layers3,
  Link as LinkIcon,
  MessageSquare,
  Newspaper,
  Pin,
  RefreshCw,
  Reply,
  Search,
  X,
} from "lucide-react";
import { Button } from "@/ui/design/primitives";
import { LoadingPlaceholder } from "@/ui/design/patterns";
import {
  AssistantMarkdown,
  addProjectPlanComment,
  createActionItem,
  createExtensionStorage,
  getProjectPlanComments,
  indexProjectDocs,
  listActionItems,
  listProjectDocs,
  promoteProjectDoc,
  readProjectDoc,
  replyProjectPlanComment,
  resolveProjectPlanComment,
  updateActionItem,
  type ExtensionSurfaceRenderProps,
  type ProjectDoc,
  type ProjectDocIndexResult,
  type ProjectDocSummary,
  type ProjectPlanComment,
  type ProjectPlanCommentsResult,
  type PersistedActionItem,
  surfaceUserActionError,
  useNavigation,
} from "@/ui/extensions/host";
import {
  PROJECT_WIKI_CLOSED_EVENT,
  projectWikiCompositionId,
  type ProjectWikiClosedPayload,
} from "./projectWikiEvents";
import {
  PROJECT_WIKI_KINDS,
  buildWikiDocLookup,
  groupProjectDocs,
  groupsFromProjectDocRecord,
  markdownWithWikiLinks,
  normalizePlanCommentCounts,
  normalizeWikiTarget,
  planCommentCountForDoc,
  sortProjectDocs,
  type ProjectWikiPlanCommentCounts,
  type ProjectWikiKind,
  type ProjectWikiView,
} from "./projectWikiModel";
import "./project-wiki.css";

type WikiDocsByKind = Record<ProjectWikiKind, ProjectDocSummary[]>;
type WikiDocsState = {
  docs: WikiDocsByKind;
  inbox: ProjectDocSummary[];
  planIndex: ProjectDocIndexResult | null;
  loading: boolean;
  error: string;
};
type WikiCommentState = {
  result: ProjectPlanCommentsResult | null;
  loading: boolean;
  error: string;
  submitting: string;
};
type PendingCommentSelection = {
  quote: string;
  quoteOffset: number | null;
  anchor: string;
  top: number;
  left: number;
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

const commentCountStorage = createExtensionStorage("project-comments");
const planCommentCountsKey = (projectId: string) =>
  `plan-comment-counts:v1:${projectId}`;

function writePlanCommentCount(
  projectId: string,
  slug: string,
  openCount: number,
) {
  if (!projectId || !slug) return;
  const key = planCommentCountsKey(projectId);
  const counts = normalizePlanCommentCounts(commentCountStorage.readJson<unknown>(key, null));
  const normalizedSlug = normalizeWikiTarget(slug);
  if (openCount > 0) {
    counts[normalizedSlug] = openCount;
  } else {
    delete counts[normalizedSlug];
  }
  commentCountStorage.writeJson(key, counts);
}

function planCommentActionId(projectId: string, slug: string) {
  return `comment:${normalizeWikiTarget(projectId)}:plans:${normalizeWikiTarget(slug)}`;
}

function planCommentActionTitle(count: number) {
  return `Reply to ${count} plan comment${count === 1 ? "" : "s"}`;
}

function buildPlanCommentActionItem({
  doc,
  openCount,
  projectId,
}: {
  doc: ProjectDoc;
  openCount: number;
  projectId: string;
}): PersistedActionItem {
  const now = Date.now();
  const id = planCommentActionId(projectId, doc.slug);
  return {
    id,
    title: planCommentActionTitle(openCount),
    description: `${doc.title} has ${openCount} open plan comment${openCount === 1 ? "" : "s"}.`,
    status: "todo",
    owner: doc.owner || "user",
    executionMode: "manual",
    priority: "medium",
    source: "project-wiki",
    project: doc.title,
    egregoreProjectId: projectId,
    assignee: { type: "user", id: "" },
    acceptance_criteria: "All open plan comments are replied to or resolved.",
    origin: { type: "comment", id },
    parent_id: null,
    labels: ["plan-comments"],
    dueDate: "",
    scheduledStart: "",
    scheduledEnd: "",
    estimateMinutes: null,
    repo: doc.repo || "",
    repoUrl: "",
    branch: "",
    linkedFile: doc.path,
    linkedSessionIds: [],
    linkedPullRequest: "",
    linkedIssue: "",
    linearKey: "",
    linearUrl: "",
    externalId: "",
    runId: "",
    sessionId: "",
    lastAgentStatus: "",
    lastAgentError: "",
    lastAgentEventAt: null,
    createdAt: now,
    updatedAt: now,
    completedAt: null,
    metadata: {
      project_id: projectId,
      kind: "plans",
      slug: doc.slug,
      open_comments: openCount,
    },
  };
}

export function ProjectWikiSurface({
  contract,
  pane,
  updateParams,
}: ExtensionSurfaceRenderProps) {
  const surfaceParams = contract.params ?? pane.params ?? {};
  const surfaceKindParam = surfaceParams.kind;
  const surfaceSlugParam = surfaceParams.slug;
  const projectId =
    typeof surfaceParams.projectId === "string" ? surfaceParams.projectId : "";
  const initialKind = wikiKindValue(surfaceKindParam) ?? "plans";
  const initialSlug =
    typeof surfaceSlugParam === "string" ? surfaceSlugParam : "";
  const navigation = useNavigation();
  const navigationRef = useRef(navigation);
  navigationRef.current = navigation;
  const [activeKind, setActiveKind] = useState<ProjectWikiKind>(initialKind);
  const [wikiQuery, setWikiQuery] = useState("");
  const [views, setViews] = useState<Record<ProjectWikiKind, ProjectWikiView>>({
    plans: initialKind === "plans" && initialSlug ? { mode: "doc", slug: initialSlug } : { mode: "index" },
    docs: initialKind === "docs" && initialSlug ? { mode: "doc", slug: initialSlug } : { mode: "index" },
    reports: initialKind === "reports" && initialSlug ? { mode: "doc", slug: initialSlug } : { mode: "index" },
  });
  const [docsState, setDocsState] = useState<WikiDocsState>({
    docs: EMPTY_DOCS,
    inbox: [],
    planIndex: null,
    loading: false,
    error: "",
  });
  const [doc, setDoc] = useState<ProjectDoc | null>(null);
  const [docError, setDocError] = useState("");
  const [promotingSlug, setPromotingSlug] = useState("");
  const [planCommentCounts, setPlanCommentCounts] =
    useState<ProjectWikiPlanCommentCounts>({});
  const [commentState, setCommentState] = useState<WikiCommentState>({
    result: null,
    loading: false,
    error: "",
    submitting: "",
  });
  const scrollPositions = useRef<Record<ProjectWikiKind, number>>({
    plans: 0,
    docs: 0,
    reports: 0,
  });
  const lastSurfaceSelectionRef = useRef("");
  const scrollerRef = useRef<HTMLDivElement | null>(null);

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
          error: errorMessage(err, "Could not load project wiki."),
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

  const activeView = views[activeKind];
  useEffect(() => {
    if (!projectId || activeView.mode !== "doc") {
      setDoc(null);
      setDocError("");
      return;
    }
    let cancelled = false;
    setDoc(null);
    setDocError("");
    readProjectDoc(projectId, activeKind, activeView.slug)
      .then((nextDoc) => {
        if (!cancelled) setDoc(nextDoc);
      })
      .catch((err) => {
        if (!cancelled) setDocError(errorMessage(err, "Could not load document."));
      });
    return () => {
      cancelled = true;
    };
  }, [activeKind, activeView, projectId]);

  const lookup = useMemo(() => buildWikiDocLookup(docsState.docs), [docsState.docs]);
  const activePlanSlug =
    activeKind === "plans" && activeView.mode === "doc" ? activeView.slug : "";

  useEffect(() => {
    if (!projectId) return;
    const nextKind = wikiKindValue(surfaceKindParam) ?? "plans";
    const rawSlug = typeof surfaceSlugParam === "string" ? surfaceSlugParam : "";
    const nextSlug = normalizeWikiTarget(rawSlug);
    const selectionKey = `${projectId}\u0000${nextKind}\u0000${nextSlug}`;
    const surfaceSelectionChanged = lastSurfaceSelectionRef.current !== selectionKey;
    lastSurfaceSelectionRef.current = selectionKey;
    if (!nextSlug) {
      if (surfaceSelectionChanged) {
        setActiveKind(nextKind);
        setViews((current) => ({ ...current, [nextKind]: { mode: "index" } }));
      }
      return;
    }
    setActiveKind(nextKind);
    setViews((current) => ({
      ...current,
      [nextKind]: { mode: "doc", slug: nextSlug },
    }));
  }, [surfaceKindParam, surfaceSlugParam, projectId]);

  useEffect(() => {
    if (!projectId || !activePlanSlug) {
      setCommentState({
        result: null,
        loading: false,
        error: "",
        submitting: "",
      });
      return;
    }
    let cancelled = false;
    setCommentState((current) => ({ ...current, loading: true, error: "" }));
    getProjectPlanComments(projectId, "plans", activePlanSlug)
      .then((result) => {
        if (cancelled) return;
        setCommentState({
          result,
          loading: false,
          error: "",
          submitting: "",
        });
        writePlanCommentCount(projectId, activePlanSlug, result.open_count);
      })
      .catch((err) => {
        if (cancelled) return;
        setCommentState({
          result: null,
          loading: false,
          error: errorMessage(err, "Could not load plan comments."),
          submitting: "",
        });
      });
    return () => {
      cancelled = true;
    };
  }, [activePlanSlug, projectId]);

  const applyCommentResult = useCallback(
    (result: ProjectPlanCommentsResult) => {
      setCommentState({
        result,
        loading: false,
        error: "",
        submitting: "",
      });
      writePlanCommentCount(projectId, result.slug, result.open_count);
    },
    [projectId],
  );

  const createPlanComment = useCallback(
    (selection: PendingCommentSelection, body: string) => {
      if (!projectId || !activePlanSlug || !body.trim()) return;
      setCommentState((current) => ({ ...current, submitting: "new", error: "" }));
      void addProjectPlanComment(projectId, "plans", activePlanSlug, {
        quote: selection.quote,
        quote_offset: selection.quoteOffset,
        anchor: selection.anchor,
        body: body.trim(),
        round: commentState.result?.round ?? null,
      })
        .then(applyCommentResult)
        .catch((err) => {
          setCommentState((current) => ({
            ...current,
            submitting: "",
            error: errorMessage(err, "Could not create comment."),
          }));
        });
    },
    [activePlanSlug, applyCommentResult, commentState.result?.round, projectId],
  );

  const replyToPlanComment = useCallback(
    async (commentId: string, body: string): Promise<boolean> => {
      if (!projectId || !activePlanSlug || !body.trim()) return false;
      setCommentState((current) => ({ ...current, submitting: commentId, error: "" }));
      try {
        const result = await replyProjectPlanComment(
          projectId,
          "plans",
          activePlanSlug,
          commentId,
          {
            body: body.trim(),
            round: commentState.result?.round ?? null,
          },
        );
        applyCommentResult(result);
        return true;
      } catch (err) {
        surfaceUserActionError(err, {
          action: "comment.reply",
          area: "project-wiki",
          details: {
            comment_id: commentId,
            project_id: projectId,
            slug: activePlanSlug,
          },
          message: "Could not reply to comment.",
          setError: (message) => {
            setCommentState((current) => ({
              ...current,
              submitting: "",
              error: message,
            }));
          },
        });
        return false;
      }
    },
    [activePlanSlug, applyCommentResult, commentState.result?.round, projectId],
  );

  const resolvePlanComment = useCallback(
    (commentId: string) => {
      if (!projectId || !activePlanSlug) return;
      setCommentState((current) => ({ ...current, submitting: commentId, error: "" }));
      void resolveProjectPlanComment(
        projectId,
        "plans",
        activePlanSlug,
        commentId,
        true,
        commentState.result?.round ?? null,
      )
        .then(applyCommentResult)
        .catch((err) => {
          setCommentState((current) => ({
            ...current,
            submitting: "",
            error: errorMessage(err, "Could not resolve comment."),
          }));
        });
    },
    [activePlanSlug, applyCommentResult, commentState.result?.round, projectId],
  );

  const selectKind = useCallback((kind: ProjectWikiKind) => {
    if (scrollerRef.current) {
      scrollPositions.current[activeKind] = scrollerRef.current.scrollTop;
    }
    setActiveKind(kind);
    updateParams({
      projectId,
      kind,
      slug: views[kind].mode === "doc" ? views[kind].slug : "",
    });
    requestAnimationFrame(() => {
      if (scrollerRef.current) {
        scrollerRef.current.scrollTop = scrollPositions.current[kind] ?? 0;
      }
    });
  }, [activeKind, projectId, updateParams, views]);

  const openDoc = useCallback(
    (kind: ProjectWikiKind, slug: string) => {
      setActiveKind(kind);
      setViews((current) => ({ ...current, [kind]: { mode: "doc", slug } }));
      updateParams({ projectId, kind, slug });
    },
    [projectId, updateParams],
  );

  const openIndex = useCallback(
    (kind: ProjectWikiKind = activeKind) => {
      setViews((current) => ({ ...current, [kind]: { mode: "index" } }));
      updateParams({ projectId, kind, slug: "" });
    },
    [activeKind, projectId, updateParams],
  );

  const followWikiLink = useCallback(
    (target: string) => {
      const match = lookup.get(target);
      if (match) {
        openDoc(match.kind, match.doc.slug);
      }
    },
    [lookup, openDoc],
  );

  const expandDoc = useCallback(() => {
    if (activeView.mode !== "doc") return;
    navigationRef.current.to({
      kind: "extension-surface",
      extensionId: "lens.projects",
      extensionSurfaceId: "project-wiki",
      params: { projectId, kind: activeKind, slug: activeView.slug },
      title: doc?.title ?? "Project wiki",
    });
  }, [activeKind, activeView, doc?.title, projectId]);

  const promoteInboxDoc = useCallback(
    (slug: string) => {
      if (!projectId || promotingSlug) return;
      setPromotingSlug(slug);
      promoteProjectDoc(projectId, slug, "reports")
        .then((promoted) => {
          setPromotingSlug("");
          loadIndexes();
          openDoc("reports", promoted.slug);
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
        <span>Open a project to view its nerve center wiki.</span>
      </div>
    );
  }

  return (
    <div className="lens-project-wiki">
      <header className="lens-project-wiki-header">
        <div>
          <div className="lens-project-wiki-kicker">Project wiki</div>
          <h1 className="lens-project-wiki-title">Plans, docs, reports</h1>
        </div>
        <Button type="button" size="xs" variant="ghost" onClick={loadIndexes}>
          <RefreshCw className="lens-project-wiki-button-icon" />
          Refresh
        </Button>
      </header>

      <nav
        aria-label="Project wiki tabs"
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

      {activeView.mode === "index" ? (
        <label className="lens-project-wiki-search">
          <Search className="lens-project-wiki-button-icon" />
          <input
            aria-label="Search wiki pages"
            onChange={(event) => setWikiQuery(event.target.value)}
            placeholder="Search pages…"
            type="search"
            value={wikiQuery}
          />
        </label>
      ) : null}

      <main
        aria-labelledby={`project-wiki-tab-${activeKind}`}
        className="lens-project-wiki-body"
        id="project-wiki-panel"
        ref={scrollerRef}
        role="tabpanel"
      >
        {activeView.mode === "index" ? (
          <WikiIndex
            docs={docsState.docs[activeKind]}
            inboxDocs={docsState.inbox}
            kind={activeKind}
            loading={docsState.loading}
            onOpenDoc={(slug) => openDoc(activeKind, slug)}
            onPromoteInboxDoc={promoteInboxDoc}
            planCommentCounts={planCommentCounts}
            planIndex={docsState.planIndex}
            promotingSlug={promotingSlug}
            query={wikiQuery}
          />
        ) : (
          <WikiDocView
            commentState={commentState}
            doc={doc}
            error={docError}
            lookup={lookup}
            onBack={() => openIndex(activeKind)}
            onCreateComment={createPlanComment}
            onExpand={expandDoc}
            onFollowWikiLink={followWikiLink}
            onReplyComment={replyToPlanComment}
            onResolveComment={resolvePlanComment}
            projectId={projectId}
          />
        )}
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
        label="Loading wiki..."
      />
    );
  }
  if (!visibleDocs.length && !(kind === "reports" && visibleInboxDocs.length)) {
    return (
      <div className="lens-project-wiki-empty">
        {normalizedQuery ? "No pages match this search." : `No ${kind} written yet.`}
      </div>
    );
  }
  if (kind === "plans") {
    return (
      <div className="lens-project-wiki-index">
        <div className="lens-project-wiki-index-header">
          <span className="lens-project-wiki-path">= plans/index.md</span>
          <div className="lens-project-wiki-subtabs">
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

function WikiDocView({
  commentState,
  doc,
  error,
  lookup,
  onBack,
  onCreateComment,
  onExpand,
  onFollowWikiLink,
  onReplyComment,
  onResolveComment,
  projectId,
}: {
  commentState: WikiCommentState;
  doc: ProjectDoc | null;
  error: string;
  lookup: Map<string, { kind: ProjectWikiKind; doc: ProjectDocSummary }>;
  onBack: () => void;
  onCreateComment: (selection: PendingCommentSelection, body: string) => void;
  onExpand: () => void;
  onFollowWikiLink: (target: string) => void;
  onReplyComment: (commentId: string, body: string) => Promise<boolean> | boolean;
  onResolveComment: (commentId: string) => void;
  projectId: string;
}) {
  const frameRef = useRef<HTMLElement | null>(null);
  const markdownRef = useRef<HTMLDivElement | null>(null);
  const [pendingSelection, setPendingSelection] =
    useState<PendingCommentSelection | null>(null);
  const [commentDraft, setCommentDraft] = useState("");
  const [selectedCommentId, setSelectedCommentId] = useState("");
  const comments = commentState.result?.comments ?? [];
  const openComments = comments.filter((comment) => !comment.resolved && !comment.drifted);
  const driftedComments = comments.filter((comment) => !comment.resolved && comment.drifted);
  const resolvedCount = comments.filter((comment) => comment.resolved).length;

  useEffect(() => {
    if (!doc || doc.kind !== "plans") return;
    return installCommentHighlights(markdownRef.current, openComments);
  }, [doc, openComments]);

  useEffect(() => {
    setPendingSelection(null);
    setCommentDraft("");
    setSelectedCommentId("");
  }, [doc?.slug]);

  useEffect(() => {
    if (!doc || doc.kind !== "plans" || !commentState.result) return;
    const openCount = commentState.result.open_count;
    const actionId = planCommentActionId(projectId, doc.slug);
    void listActionItems()
      .then(({ items }) => {
        const existing = items.find((item) => item.id === actionId);
        if (openCount > 0) {
          const next = buildPlanCommentActionItem({ doc, openCount, projectId });
          if (existing) {
            return updateActionItem(actionId, {
              title: next.title,
              description: next.description,
              status: "todo",
              completedAt: null,
              linkedFile: next.linkedFile,
              metadata: next.metadata,
              updatedAt: Date.now(),
            });
          }
          return createActionItem(next);
        }
        if (existing && existing.status !== "done") {
          return updateActionItem(actionId, {
            status: "done",
            completedAt: Date.now(),
            metadata: {
              ...existing.metadata,
              open_comments: 0,
            },
            updatedAt: Date.now(),
          });
        }
        return null;
      })
      .catch((err) => {
        surfaceUserActionError(err, {
          action: "plan-comment.action-sync",
          area: "project-wiki",
          details: {
            open_count: openCount,
            project_id: projectId,
            slug: doc.slug,
          },
          message: "Could not sync plan comments to Action Board.",
        });
      });
  }, [commentState.result, doc, projectId]);

  if (error) return <div className="lens-project-wiki-error">{error}</div>;
  if (!doc) {
    return (
      <LoadingPlaceholder
        className="lens-project-wiki-empty"
        label="Loading document..."
      />
    );
  }
  const commentsEnabled = doc.kind === "plans";
  const authoringEnabled =
    commentsEnabled && String(doc.status || "").toLowerCase() === "draft";
  const captureSelection = () => {
    if (!authoringEnabled) return;
    const selection = readDocCommentSelection(
      markdownRef.current,
      frameRef.current,
      doc,
    );
    setPendingSelection(selection);
    if (selection) setCommentDraft("");
  };
  const submitComment = () => {
    if (!pendingSelection || !commentDraft.trim()) return;
    onCreateComment(pendingSelection, commentDraft);
    setPendingSelection(null);
    setCommentDraft("");
  };
  const pinComment = (comment: ProjectPlanComment) => {
    setSelectedCommentId(comment.id);
    scrollToCommentQuote(markdownRef.current, comment.quote);
  };

  return (
    <article ref={frameRef} className="lens-project-wiki-doc">
      <div className="lens-project-wiki-doc-toolbar">
        <Button type="button" size="xs" variant="ghost" onClick={onBack}>
          Index
        </Button>
        <Button type="button" size="xs" variant="ghost" onClick={onExpand}>
          <ArrowUpRight className="lens-project-wiki-button-icon" />
          Expand
        </Button>
      </div>
      <header className="lens-project-wiki-doc-header">
        <span className="lens-project-wiki-path">
          {doc.kind}/{doc.slug}.md
        </span>
        <h2>{doc.title}</h2>
        <div className="lens-project-wiki-chips">
          {[
            doc.status,
            doc.importance,
            doc.owner,
            doc.repo,
          ].filter(Boolean).map((value) => (
            <span key={value} className="lens-project-wiki-chip">
              {value}
            </span>
          ))}
        </div>
        {commentsEnabled ? (
          <div className="lens-project-wiki-comment-meta" aria-live="polite">
            <span>
              Round {commentState.result?.round ?? 1}
            </span>
            <span>
              {commentState.result?.open_count ?? 0} open
            </span>
            {driftedComments.length ? (
              <span data-tone="warning">{driftedComments.length} drifted</span>
            ) : null}
            {resolvedCount ? <span>{resolvedCount} resolved</span> : null}
          </div>
        ) : null}
      </header>
      <div
        className="lens-project-wiki-doc-layout"
        data-comments={commentsEnabled ? "true" : "false"}
      >
        <div className="lens-project-wiki-doc-reader">
          {authoringEnabled && pendingSelection ? (
            <button
              className="lens-project-wiki-floating-comment"
              style={{
                left: `${pendingSelection.left}px`,
                top: `${pendingSelection.top}px`,
              }}
              type="button"
              onClick={() => setCommentDraft((current) => current || "")}
            >
              <MessageSquare className="lens-project-wiki-button-icon" />
              Comment
            </button>
          ) : null}
          <div
            ref={markdownRef}
            className="markdown-body lens-render-md lens-project-wiki-markdown"
            onKeyUp={captureSelection}
            onMouseUp={captureSelection}
          >
            <AssistantMarkdown
              content={markdownWithWikiLinks(doc.body)}
              components={{
                a({ href, children }) {
                  const target = wikiHrefTarget(href);
                  if (!target) {
                    return <a href={href}>{children}</a>;
                  }
                  const resolved = lookup.has(target);
                  return (
                    <button
                      className="lens-project-wiki-link"
                      data-resolved={resolved ? "true" : "false"}
                      type="button"
                      title={resolved ? "Open wiki link" : "Not written yet"}
                      onClick={() => {
                        if (resolved) onFollowWikiLink(target);
                      }}
                    >
                      {children}
                    </button>
                  );
                },
              }}
            />
          </div>
        </div>
        {commentsEnabled ? (
          <PlanCommentRail
            authoringEnabled={authoringEnabled}
            commentDraft={commentDraft}
            commentState={commentState}
            driftedComments={driftedComments}
            onCancelDraft={() => {
              setPendingSelection(null);
              setCommentDraft("");
            }}
            onChangeDraft={setCommentDraft}
            onPinComment={pinComment}
            onReplyComment={onReplyComment}
            onResolveComment={onResolveComment}
            onSubmitDraft={submitComment}
            openComments={openComments}
            pendingSelection={pendingSelection}
            selectedCommentId={selectedCommentId}
          />
        ) : null}
      </div>
      <footer className="lens-project-wiki-footer">
        <div className="lens-project-wiki-links">
          <LinkIcon className="lens-project-wiki-button-icon" />
          {doc.wikilinks.length ? (
            doc.wikilinks.map((target) => {
              const resolved = lookup.get(target);
              return (
                <button
                  key={target}
                  className="lens-project-wiki-footer-link"
                  data-resolved={resolved ? "true" : "false"}
                  type="button"
                  title={resolved ? "Open linked doc" : "Not written yet"}
                  onClick={() => {
                    if (resolved) onFollowWikiLink(target);
                  }}
                >
                  {resolved?.doc.title ?? target}
                </button>
              );
            })
          ) : (
            <span>No wikilinks</span>
          )}
        </div>
        <span>Updated {formatDate(doc.updated_at)}</span>
      </footer>
    </article>
  );
}

function PlanCommentRail({
  authoringEnabled,
  commentDraft,
  commentState,
  driftedComments,
  onCancelDraft,
  onChangeDraft,
  onPinComment,
  onReplyComment,
  onResolveComment,
  onSubmitDraft,
  openComments,
  pendingSelection,
  selectedCommentId,
}: {
  authoringEnabled: boolean;
  commentDraft: string;
  commentState: WikiCommentState;
  driftedComments: ProjectPlanComment[];
  onCancelDraft: () => void;
  onChangeDraft: (value: string) => void;
  onPinComment: (comment: ProjectPlanComment) => void;
  onReplyComment: (commentId: string, body: string) => Promise<boolean> | boolean;
  onResolveComment: (commentId: string) => void;
  onSubmitDraft: () => void;
  openComments: ProjectPlanComment[];
  pendingSelection: PendingCommentSelection | null;
  selectedCommentId: string;
}) {
  const [replyDrafts, setReplyDrafts] = useState<Record<string, string>>({});
  const updateReplyDraft = (commentId: string, value: string) => {
    setReplyDrafts((current) => ({ ...current, [commentId]: value }));
  };
  const submitReply = (commentId: string) => {
    const body = replyDrafts[commentId] ?? "";
    if (!body.trim()) return;
    void Promise.resolve(onReplyComment(commentId, body)).then((succeeded) => {
      if (succeeded === false) return;
      setReplyDrafts((current) => ({ ...current, [commentId]: "" }));
    });
  };

  return (
    <aside className="lens-project-wiki-comments" aria-label="Plan comments">
      <div className="lens-project-wiki-comments-header">
        <span>
          <MessageSquare className="lens-project-wiki-button-icon" />
          Comments
        </span>
        <span className="lens-project-wiki-count">
          {commentState.loading ? "loading" : `${commentState.result?.open_count ?? 0} open`}
        </span>
      </div>
      {commentState.error ? (
        <div className="lens-project-wiki-comment-error">{commentState.error}</div>
      ) : null}
      {!authoringEnabled ? (
        <div className="lens-project-wiki-comment-empty">
          Commenting is available only while status is draft.
        </div>
      ) : null}
      {authoringEnabled && pendingSelection ? (
        <section className="lens-project-wiki-comment-composer">
          <div className="lens-project-wiki-comment-quote">
            {pendingSelection.quote}
          </div>
          <textarea
            className="lens-project-wiki-comment-textarea"
            onChange={(event) => onChangeDraft(event.target.value)}
            placeholder="Leave a comment"
            rows={3}
            value={commentDraft}
          />
          <div className="lens-project-wiki-comment-actions">
            <Button
              type="button"
              size="xs"
              variant="ghost"
              onClick={onCancelDraft}
            >
              <X className="lens-project-wiki-button-icon" />
              Cancel
            </Button>
            <Button
              type="button"
              size="xs"
              onClick={onSubmitDraft}
              disabled={!commentDraft.trim() || commentState.submitting === "new"}
            >
              <MessageSquare className="lens-project-wiki-button-icon" />
              Add comment
            </Button>
          </div>
        </section>
      ) : null}
      {openComments.length ? (
        <div className="lens-project-wiki-thread-list">
          {openComments.map((comment) => {
            const replyDraft = replyDrafts[comment.id] ?? "";
            return (
              <section
                key={comment.id}
                className="lens-project-wiki-thread"
                data-selected={selectedCommentId === comment.id ? "true" : "false"}
              >
                <div className="lens-project-wiki-thread-head">
                  <button
                    className="lens-project-wiki-pin"
                    type="button"
                    onClick={() => onPinComment(comment)}
                  >
                    <Pin className="lens-project-wiki-button-icon" />
                    Pin
                  </button>
                  <span>Round {comment.round}</span>
                </div>
                {comment.quote ? (
                  <button
                    className="lens-project-wiki-comment-quote lens-project-wiki-comment-quote-button"
                    type="button"
                    onClick={() => onPinComment(comment)}
                  >
                    {comment.quote}
                  </button>
                ) : null}
                <p>{comment.body}</p>
                {comment.replies.length ? (
                  <div className="lens-project-wiki-replies">
                    {comment.replies.map((reply) => (
                      <div key={reply.id} className="lens-project-wiki-reply">
                        <span>{reply.author.id || reply.author.type}</span>
                        <p>{reply.body}</p>
                      </div>
                    ))}
                  </div>
                ) : null}
                <textarea
                  className="lens-project-wiki-comment-textarea"
                  disabled={!authoringEnabled}
                  onChange={(event) => updateReplyDraft(comment.id, event.target.value)}
                  placeholder="Reply"
                  rows={2}
                  value={replyDraft}
                />
                <div className="lens-project-wiki-comment-actions">
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    onClick={() => submitReply(comment.id)}
                    disabled={
                      !authoringEnabled ||
                      !replyDraft.trim() ||
                      commentState.submitting === comment.id
                    }
                  >
                    <Reply className="lens-project-wiki-button-icon" />
                    Reply
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    onClick={() => onResolveComment(comment.id)}
                    disabled={commentState.submitting === comment.id}
                  >
                    <CheckCircle2 className="lens-project-wiki-button-icon" />
                    Resolve
                  </Button>
                </div>
              </section>
            );
          })}
        </div>
      ) : (
        <div className="lens-project-wiki-comment-empty">
          {authoringEnabled
            ? "Select plan text to start a review thread."
            : "No open comments."}
        </div>
      )}
      {driftedComments.length ? (
        <section className="lens-project-wiki-drifted">
          <div className="lens-project-wiki-drifted-title">
            <AlertTriangle className="lens-project-wiki-button-icon" />
            Drifted
          </div>
          {driftedComments.map((comment) => (
            <div key={comment.id} className="lens-project-wiki-drifted-item">
              <span>{comment.quote || "Missing quote"}</span>
              <Button
                type="button"
                size="xs"
                variant="ghost"
                onClick={() => onResolveComment(comment.id)}
                disabled={commentState.submitting === comment.id}
              >
                Resolve
              </Button>
            </div>
          ))}
        </section>
      ) : null}
    </aside>
  );
}

function readDocCommentSelection(
  markdownRoot: HTMLElement | null,
  frame: HTMLElement | null,
  doc: ProjectDoc,
): PendingCommentSelection | null {
  if (!markdownRoot || !frame || typeof window === "undefined") return null;
  const selection = window.getSelection();
  if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return null;
  const anchor = selection.anchorNode;
  const focus = selection.focusNode;
  if (
    !anchor ||
    !focus ||
    !markdownRoot.contains(anchor) ||
    !markdownRoot.contains(focus)
  ) {
    return null;
  }
  const quote = selection.toString().trim();
  if (!quote) return null;
  const range = selection.getRangeAt(0);
  const rect = range.getBoundingClientRect();
  const frameRect = frame.getBoundingClientRect();
  const quoteOffset = doc.content.indexOf(quote);
  return {
    quote,
    quoteOffset: quoteOffset >= 0 ? quoteOffset : null,
    anchor: `selection:${quoteOffset >= 0 ? quoteOffset : Date.now()}`,
    left: Math.max(0, rect.left - frameRect.left),
    top: Math.max(0, rect.bottom - frameRect.top + 8),
  };
}

function installCommentHighlights(
  markdownRoot: HTMLElement | null,
  comments: ProjectPlanComment[],
) {
  if (!markdownRoot || typeof window === "undefined") return undefined;
  const highlightCtor = (window as typeof window & { Highlight?: new (...ranges: Range[]) => unknown }).Highlight;
  const cssHighlights = (CSS as typeof CSS & {
    highlights?: { set(name: string, value: unknown): void; delete(name: string): void };
  }).highlights;
  if (!highlightCtor || !cssHighlights) return undefined;
  const ranges = comments
    .filter((comment) => comment.quote)
    .map((comment) => rangeForQuote(markdownRoot, comment.quote))
    .filter((range): range is Range => Boolean(range));
  if (!ranges.length) {
    cssHighlights.delete("lens-project-wiki-comment-open");
    return undefined;
  }
  cssHighlights.set("lens-project-wiki-comment-open", new highlightCtor(...ranges));
  return () => {
    cssHighlights.delete("lens-project-wiki-comment-open");
  };
}

function rangeForQuote(markdownRoot: HTMLElement, quote: string): Range | null {
  const ownerDocument = markdownRoot.ownerDocument;
  const walker = ownerDocument.createTreeWalker(markdownRoot, NodeFilter.SHOW_TEXT);
  let node = walker.nextNode();
  while (node) {
    const text = node.textContent ?? "";
    const offset = text.indexOf(quote);
    if (offset >= 0) {
      const range = ownerDocument.createRange();
      range.setStart(node, offset);
      range.setEnd(node, offset + quote.length);
      return range;
    }
    node = walker.nextNode();
  }
  return null;
}

function scrollToCommentQuote(markdownRoot: HTMLElement | null, quote: string) {
  if (!markdownRoot || !quote) return;
  const range = rangeForQuote(markdownRoot, quote);
  const target = range?.startContainer.parentElement;
  target?.scrollIntoView({ block: "center", behavior: "smooth" });
}

function wikiHrefTarget(href?: string) {
  if (!href?.startsWith("lens-wiki:")) return "";
  return decodeURIComponent(href.slice("lens-wiki:".length));
}

function wikiKindValue(value: unknown): ProjectWikiKind | null {
  return PROJECT_WIKI_KINDS.includes(value as ProjectWikiKind)
    ? (value as ProjectWikiKind)
    : null;
}

function formatDate(value: number) {
  if (!value) return "not dated";
  return new Date(value).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

function errorMessage(error: unknown, fallback: string) {
  if (error instanceof Error && error.message) return error.message;
  return fallback;
}
