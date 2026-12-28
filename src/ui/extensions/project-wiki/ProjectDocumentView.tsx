import { CompanionContent } from "@/ui/workbench/RailCompanion";
// One Control Center document as Lens reads it: the header, the rendered
// Markdown with its links, and (for plans) the comment rail beside it.
import { useEffect, useMemo, useRef, useState, type ComponentType, type ReactNode } from "react";
import {
  AlertTriangle,
  BookOpen,
  BookOpenCheck,
  ChevronRight,
  Check,
  CheckCircle2,
  ExternalLink,
  Link as LinkIcon,
  ListTree,
  ScrollText,
  MessageSquare,
  PencilLine,
  Pin,
  Puzzle,
  Reply,
  X,
} from "lucide-react";
import { withHtmlBlocks } from "./ReaderHtml";
import { createPortal } from "react-dom";
import { DialogFrame } from "@/ui/design/patterns/frames";
import { Identicon } from "@/ui/design/primitives";
import { Button, IconButton } from "@/ui/design/primitives";
import { useThemeScopeProps } from "@/ui/design/ThemeScope";
import { LoadingPlaceholder } from "@/ui/design/patterns";
import {
  AssistantMarkdown,
  DocumentNoteField,
  type CommentMentionControl,
  MarkdownPathLink,
  ReferenceAnchor,
  ReferenceScope,
  readProjectDoc,
  boardIntentCurrent,
  captureBoardIntent,
  referenceFor,
  referenceFromHref,
  useActionColumnScopes,
  useActionColumnsRevision,
  useNeedsYouQueue,
  useProjectReferenceScope,
  referenceMark,
  surfaceUserActionError,
  type AssistantMarkdownComponents,
  type ProjectDoc,
  type ProjectDocSummary,
  type ProjectPlanComment,
  type ProjectPlanCommentsResult,
} from "@/ui/extensions/host";
import {
  planCommentActionId,
  syncPlanCommentActionItem,
} from "./planCommentStore";
import { markdownWithWikiLinks, nerveSectionOfDoc, normalizeWikiTarget, type ProjectWikiKind } from "./projectWikiModel";
import { ProjectDocumentHeader } from "./ProjectDocumentHeader";
import {
  bodyWithoutTitle,
  formatUpdated,
  pageBlockAnchors,
  pageFallbackOwner,
  pageSourceOf,
  stripLeadingH1,
} from "./projectDocumentModel";
import { frontmatterFrom, parsePage } from "./pageFormat/parse";
import type { PageNode, ParsedPage } from "./pageFormat/types";
import { pagePluginLabel, usePageComponentRegistry } from "./pageComponents/registry";
import { registerDocumentExamples } from "./pageComponents/documentExamples";
import { registerLocalComponents } from "./pageComponents/local";
import { registerBriefBodyComponents } from "./pageComponents/briefBody";
import { ProjectPageBody, componentDrawsNothing } from "./ProjectPageRenderer";
import { ProjectPageSource, type PageSourceEditorProps, type ProjectPageWriter } from "./ProjectPageSource";
import { PageApproval, type PageApprovalStatus } from "./PageApproval";
import { usePageCommentsSlot, usePageHistoryDoor, type PageBlockAnchor } from "./pageSlots";
import { DocumentTable, DocumentTableScope } from "./DocumentTable";
import { pageChapters, type Chapter } from "./pageFormat/chapters";
import { DocumentContents, ChapterFooter, ChapterIndex } from "./DocumentContents";
import { ReaderMenu, ReaderSource } from "./ReaderTools";
import { ProjectCommitScope, commitMarkdownComponents, CommitText } from "./ProjectCommits";
import { ReaderLists, ReaderListItem, ReaderSession } from "./ReaderLists";
import { literalPlaceholders, sourcePreamble, readerProse } from "./ReaderProse";
import "./reader.css";
import { DirectoryCover } from "./DirectoryCover";
import {
  AT_A_GLANCE_ID,
  buildDocumentTypeLayout,
  type NodeSlice,
  type RcaChainStep,
} from "./pageDocumentTypes";
import { DecoCoverExtras, PageAtAGlance } from "./PageAtAGlance";

import { nerveSectionLabel } from "./sections";

import {
  pageDraftKey,
  usePageDraft,
  usePageDraftStore,
  pageEditRevision,
  usePageEditor,
  usePageSaveReceipts,
  usePageSaveFence,
  type PageEditorClaim,
} from "./pageDrafts";
import { nervePageReadState, noteNervePageReadChanged, useNerveHomeApi, useNerveReadReceipts } from "./nerveHomeApi";

// The brief body pieces (C-055) are Lens core: every page can use them.
registerBriefBodyComponents();
registerDocumentExamples();
registerLocalComponents();

export type WikiCommentState = {
  result: ProjectPlanCommentsResult | null;
  loading: boolean;
  error: string;
  submitting: string;
};
export type PendingCommentSelection = {
  section?: boolean;
  quote: string;
  quoteOffset: number | null;
  anchor: string;
  top: number;
  left: number;
};

/**
 * The section the breadcrumb opens: the same reading the project index files the
 * page under (nerveSectionOfDoc), with the page's own header as parsed taking the
 * place of the backend's, so a legacy reference doc opens Designs, not "docs".
 */
function pageSectionId(doc: ProjectDoc, page: ParsedPage): string {
  const { section, template } = page.frontmatter;
  const header: Record<string, string | string[]> = { ...(doc.header ?? {}) };
  if (section) header.section = section;
  if (template) header.template = template;
  return nerveSectionOfDoc({ ...doc, section: section || doc.section, header });
}

/** Persisted reader location for a single Nerve Center document. */
export type DocumentReaderLocation = Readonly<{
  sectioned?: boolean;
  chapterId?: string | null;
}>;

/** Ids for page editor claims: one per mounted page view. */
let nextEditorId = 0;

function isOpaqueRequesterId(value: string): boolean {
  return /^(?:a_s_|s_|a_)[a-z0-9_-]{8,}$/i.test(value.trim());
}

function needsYouLinkMatchesPage(
  link: string | null | undefined,
  projectId: string,
  kind: string,
  slug: string,
): boolean {
  const raw = (link ?? "").trim().replace(/[?#].*$/, "").replace(/\/+$/, "");
  if (!raw) return false;
  const canonical = `lens://project/${projectId}/${kind}/${slug}`;
  if (raw === canonical) return true;
  if (raw === `${kind}/${slug}` || raw === `${kind}/${slug}.md`) return true;
  return false;
}

export function ProjectDocumentView({
  commentState,
  doc,
  error,
  lookup,
  onCreateComment,
  mentionsFor,
  onFollowWikiLink,
  onOpenTicket,
  onReplyComment,
  onResolveComment,
  projectId,
  projectName,
  onOpenNerveHome,
  onOpenSection,
  onOpenInOwnTab,
  pageWriter,
  onDocSaved,
  onReload,
  externalChangeAuthor,
  pageSourceEditor,
  initialReaderLocation,
  onReaderLocationChange,
}: {
  commentState: WikiCommentState;
  doc: ProjectDoc | null;
  error: string;
  lookup: Map<string, { kind: ProjectWikiKind; doc: ProjectDocSummary }>;
  onCreateComment: (selection: PendingCommentSelection, body: string) => Promise<boolean> | boolean | void;
  mentionsFor?: CommentMentionControl | null;
  /** Open a linked document (in its own tab). */
  onFollowWikiLink: (target: string) => void;
  /** Open a ticket (T-24) named in the document, in a tab of its own. */
  onOpenTicket: (alias: string) => void;
  onReplyComment: (commentId: string, body: string) => Promise<boolean> | boolean;
  onResolveComment: (commentId: string) => void;
  projectId: string;
  /** For the breadcrumb ("<Project> Nerve Center"). */
  projectName?: string;
  /** Breadcrumb: back to the Nerve Center home; plain text when absent. */
  onOpenNerveHome?: () => void;
  /** Breadcrumb: open the page's section; plain text when absent. */
  onOpenSection?: (sectionId: string) => void;
  /** Opens the page in a tab of its own (an icon in the header); absent in that tab. */
  onOpenInOwnTab?: () => void;
  /** Saves the source in Edit (C-048); Edit is off when absent. */
  pageWriter?: ProjectPageWriter;
  /** The page as saved: the caller shows it. */
  onDocSaved?: (doc: ProjectDoc) => void;
  /** Read the page again (after a refused save). */
  onReload?: () => void;
  /** Who wrote the most recent concurrent external change to this page, if known. */
  externalChangeAuthor?: string | null;
  /** The code editor in Edit; the app's own unless a test passes another. */
  pageSourceEditor?: ComponentType<PageSourceEditorProps>;
  /** Restored reader mode + section id from persisted surface instance state. */
  initialReaderLocation?: DocumentReaderLocation | null;
  /** Notifies host when the user changes reading mode or active section. */
  onReaderLocationChange?: (location: { sectioned: boolean; chapterId: string | null }) => void;
}) {
  const frameRef = useRef<HTMLElement | null>(null);
  const markdownRef = useRef<HTMLDivElement | null>(null);
  // References in this document resolve against ITS project (and its links).
  const referenceScope = useProjectReferenceScope(projectId);
  const [pendingSelection, setPendingSelection] =
    useState<PendingCommentSelection | null>(null);
  const [commentDraft, setCommentDraft] = useState("");
  const draftVersionRef = useRef(0);
  const submittingDraftVersionRef = useRef<number | null>(null);
  const unmountedRef = useRef(false);
  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
    };
  }, []);
  const reviewTrigger = useRef<HTMLButtonElement>(null);
  const [reviewOpen, setReviewOpen] = useState(false);
  const [selectedCommentId, setSelectedCommentId] = useState("");
  const [mode, setMode] = useState<"read" | "edit">("read");
  const [editAnchor, setEditAnchor] = useState<{
    path: string;
    doc: ProjectDoc;
    source: string;
    reloadNonce: number;
  } | null>(null);
  const [sourceOpen, setSourceOpen] = useState(false);
  const historyRef = useRef<HTMLButtonElement>(null);
  const [showComponents, setShowComponents] = useState(false);
  // Unsaved Edit text and its save belong to the page's draft in the store above
  // this view (pageDrafts.ts): Read, a reload, a breadcrumb or any other way out of
  // the page keeps it; only Save or Discard changes drops it.
  const draftStore = usePageDraftStore();
  const draftKey = doc ? pageDraftKey(projectId, doc.path) : "";
  const keptDraft = usePageDraft(draftStore, draftKey);
  const saveFence = usePageSaveFence(draftStore, draftKey);
  const saveReceipts = usePageSaveReceipts(draftStore, draftKey);
  // One editor per page (the same page can be open in the Nerve Center and in its
  // own tab): this view edits only while it holds the page's editor claim.
  const [editorClaim] = useState<PageEditorClaim>(() => ({
    id: `page-editor-${(nextEditorId += 1)}`,
    place: onOpenInOwnTab ? "nerve-center" : "own-tab",
  }));
  const pageEditor = usePageEditor(draftStore, draftKey);
  const holdsEditor = pageEditor?.id === editorClaim.id;
  const editingElsewhere = Boolean(pageEditor && !holdsEditor);
  const commentsSlot = usePageCommentsSlot();
  const HistoryDoor = usePageHistoryDoor();
  // C-043: the local person's read receipt for this page; null when the build keeps none.
  const nerveApi = useNerveHomeApi();
  const readReceipts = useNerveReadReceipts(nerveApi.markPageRead ? projectId : null);
  const [readSaving, setReadSaving] = useState(false);
  const registry = usePageComponentRegistry();
  const deco = useThemeScopeProps()["data-pc-design"] === "deco";
  const pageView = useMemo(() => (doc ? readPage(doc) : null), [doc]);
  const [chapter, setChapter] = useState<{ document: string; id: string } | null>(null);
  const [readingMode, setReadingMode] = useState<{ document: string; sectioned: boolean } | null>(null);
  const [visitedPages, setVisitedPages] = useState<{ document: string; ids: ReadonlySet<string> }>({
    document: "",
    ids: new Set(),
  });
  const [planApproval, setPlanApproval] = useState<{ document: string; status: PageApprovalStatus }>({
    document: "",
    status: "loading",
  });
  const [narrowForContents, setNarrowForContents] = useState(false);
  const needsYouQueue = useNeedsYouQueue();
  const planRequester = useMemo(() => {
    if (!deco || !doc || doc.kind !== "plans") return null;
    for (const item of needsYouQueue.items) {
      if (item.status !== "open") continue;
      if (item.project_id && item.project_id !== projectId) continue;
      if (!needsYouLinkMatchesPage(item.link, projectId, doc.kind, doc.slug)) continue;
      const name = (item.agent_name || "").trim();
      if (!name || isOpaqueRequesterId(name)) continue;
      const seed = (item.agent_id || name).trim();
      return { name, seed };
    }
    return null;
  }, [deco, doc, needsYouQueue.items, projectId]);
  useEffect(() => {
    if (!deco) {
      setNarrowForContents(false);
      return;
    }
    const el = frameRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const syncWidth = () => {
      const width = el.getBoundingClientRect().width;
      if (width > 0) setNarrowForContents(width < 811);
    };
    syncWidth();
    const observer = new ResizeObserver(syncWidth);
    observer.observe(el);
    return () => observer.disconnect();
  }, [deco]);
  const navKeysRef = useRef<{
    active: boolean;
    before?: Chapter;
    after?: Chapter;
    onSelect?: (entry: Chapter) => void;
  }>({ active: false });

  const memoDocKey = doc ? JSON.stringify([projectId, doc.path]) : "";
  const memoPaged = Boolean(
    doc &&
      pageView &&
      !showComponents &&
      pageView.entries.length > 1 &&
      pageView.entries[0].end < pageView.nodes.length &&
      (readingMode?.document === memoDocKey
        ? readingMode.sectioned
        : typeof initialReaderLocation?.sectioned === "boolean"
          ? initialReaderLocation.sectioned
          : pageView.paged),
  );
  const typeLayout = useMemo(() => {
    if (!deco || !doc || !pageView || showComponents) return null;
    return buildDocumentTypeLayout({
      section: pageSectionId(doc, pageView.page),
      doc,
      page: pageView.page,
      source: pageView.source,
      nodes: pageView.nodes,
      blocks: pageView.blocks,
      entries: pageView.entries,
      paged: memoPaged,
      planApproved: planApproval.document === memoDocKey && planApproval.status === "approved",
    });
  }, [deco, doc, pageView, showComponents, memoPaged, planApproval, memoDocKey]);

  useEffect(() => {
    if (!deco) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      const state = navKeysRef.current;
      if (!state.active || !state.onSelect) return;
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }
      if (document.querySelector('[role="dialog"]')) return;
      const destination = event.key === "ArrowRight" ? state.after : state.before;
      if (!destination) return;
      event.preventDefault();
      state.onSelect(destination);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [deco]);
  const comments = commentState.result?.comments ?? [];
  const openComments = comments.filter((comment) => !comment.resolved && !comment.drifted);
  const driftedComments = comments.filter((comment) => !comment.resolved && comment.drifted);
  const resolvedCount = comments.filter((comment) => comment.resolved).length;

  useEffect(() => {
    if (!doc || doc.kind !== "plans") return;
    return installCommentHighlights(markdownRef.current, openComments);
  }, [doc, openComments]);

  // A new page resets the view; the same page read again (a save, a file-watcher
  // refresh, the loading gap in between) keeps the mode and any unsaved text.
  const pageIdentity = doc?.path ?? null;
  const currentPageIdentityRef = useRef<string | null>(pageIdentity);
  currentPageIdentityRef.current = pageIdentity;
  const shownPage = useRef<string | null>(null);
  useEffect(() => {
    if (pageIdentity === null || pageIdentity === shownPage.current) return;
    shownPage.current = pageIdentity;
    draftVersionRef.current += 1;
    submittingDraftVersionRef.current = null;
    setPendingSelection(null);
    setCommentDraft("");
    setSelectedCommentId("");
    setReviewOpen(false);
    setSourceOpen(false);
    setShowComponents(false);
    setEditAnchor(null);
    setMode("read");
  }, [pageIdentity]);

  // Edit holds the page's editor claim until this view leaves Edit or unmounts.
  useEffect(() => {
    if (mode !== "edit" || !draftKey) return undefined;
    return () => draftStore.releaseEditor(draftKey, editorClaim.id);
  }, [draftKey, draftStore, editorClaim.id, mode]);
  // Edit moved to the page's other copy ("Edit here instead" there): back to Read.
  useEffect(() => {
    if (mode === "edit" && editingElsewhere) setMode("read");
  }, [editingElsewhere, mode]);

  // The plan-comment ticket follows its project's board by column KIND (see
  // syncPlanCommentActionItem). The board's columns are read for it; the sync
  // runs again once they arrive, and it is bound to the project and visit it
  // started on: a newer render (another project or document) or another
  // runtime makes it write nothing.
  useActionColumnScopes(doc?.kind === "plans" ? [projectId] : []);
  const columnsRevision = useActionColumnsRevision();
  useEffect(() => {
    if (!doc || doc.kind !== "plans" || !commentState.result) return;
    // Only a result for THIS document drives its Board sync (a late result
    // for another plan must never write this plan's count).
    if (commentState.result.slug !== doc.slug || commentState.result.project_id !== projectId) return;
    const openCount = commentState.result.open_count;
    const startedOn = captureBoardIntent(projectId, planCommentActionId(projectId, doc.slug));
    let current = true;
    void syncPlanCommentActionItem({
      doc,
      openCount,
      projectId,
      live: () => current && boardIntentCurrent(startedOn),
    }).catch((err) => {
      if (!current || !boardIntentCurrent(startedOn)) return;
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
    return () => {
      current = false;
    };
  }, [commentState.result, doc, projectId, columnsRevision]);

  const markdownComponents: AssistantMarkdownComponents = {
    ...commitMarkdownComponents,
    ...readerProse,
    li: ReaderListItem,
    table: DocumentTable,
    a({ href, children, node, title, ...rest }) {
      void node;
      if (href?.startsWith("#") && href.length > 1) {
        let fragment = href.slice(1);
        try { fragment = decodeURIComponent(fragment); } catch { /* Keep a literal percent sign. */ }
        const entry = pageView?.entries.find(item => item.slug === fragment);
        if (entry) {
          return <a {...rest} href={href} title={title} onClick={event => {
            event.preventDefault();
            navigation?.onSelect(entry);
          }}>{children}</a>;
        }
      }
      const target = wikiHrefTarget(href);
      if (!target) {
        // A ticket opens in a tab; a local path in a Files tab and
        // a web link in the browser (the renderer's own link).
        const reference = referenceFromHref(href);
        if (reference?.kind === "ticket") {
          return <TicketLink alias={reference.value} onOpen={onOpenTicket}>{children}</TicketLink>;
        }
        // A reference link's mark (its title) is never shown.
        return <MarkdownPathLink href={href} {...rest} title={referenceMark(title) ? undefined : title}>{children}</MarkdownPathLink>;
      }
      const resolved = lookup.has(target);
      return (
        <button
          className="lens-project-wiki-link"
          data-resolved={resolved ? "true" : "false"}
          type="button"
          title={resolved ? "Open linked document" : "Not written yet"}
          onClick={() => {
            if (resolved) onFollowWikiLink(target);
          }}
        >
          {children}
        </button>
      );
    },
  };

  const homeLabel = projectName ? `${projectName} Nerve Center` : "Nerve Center";
  const openInOwnTab = onOpenInOwnTab ? (
    <IconButton size="icon-sm" variant="ghost" aria-label="Open in its own tab" title="Open in its own tab" onClick={onOpenInOwnTab}>
      <ExternalLink aria-hidden="true" className="lens-page-icon" />
    </IconButton>
  ) : null;
  // While the page loads or cannot be read, the breadcrumb (the way back) and
  // "Open in its own tab" are already there.
  const waitingBar =
    onOpenNerveHome || openInOwnTab ? (
      <header className="lens-project-wiki-doc-header lens-page-header">
        <div className="lens-page-topbar">
          <nav className="lens-page-crumb" aria-label="Breadcrumb">
            <CrumbStep onClick={onOpenNerveHome}>{homeLabel}</CrumbStep>
          </nav>
          {openInOwnTab ? <div className="lens-page-actions">{openInOwnTab}</div> : null}
        </div>
      </header>
    ) : null;
  if (error) {
    return (
      <>
        {waitingBar}
        <div className="lens-project-wiki-error">{error}</div>
      </>
    );
  }
  if (!doc || !pageView) {
    return (
      <>
        {waitingBar}
        <LoadingPlaceholder
          className="lens-project-wiki-empty"
          label="Loading document..."
        />
      </>
    );
  }
  const { page, source, nodes, blocks, entries } = pageView;
  const documentKey = JSON.stringify([projectId, doc.path]);
  const canSection = entries.length > 1 && entries[0].end < nodes.length;
  const sectioned =
    readingMode?.document === documentKey
      ? readingMode.sectioned
      : typeof initialReaderLocation?.sectioned === "boolean"
        ? initialReaderLocation.sectioned
        : pageView.paged;
  const isBriefCard = typeLayout?.type === "briefs";
  const rawPaged = canSection && sectioned && !showComponents && !isBriefCard;
  let decoGlanceEntries: Chapter[] | null = null;
  if (typeLayout && rawPaged && typeLayout.hasGlance) {
    const filtered = entries.filter(
      (entry) =>
        !typeLayout.frontChapterIds.has(entry.id) &&
        !(entry.parentId && typeLayout.frontChapterIds.has(entry.parentId)),
    );
    if (filtered.length) {
      let topSeq = 0;
      const topNumById = new Map<string, number>();
      const subSeqByParent = new Map<string, number>();
      const renumbered = filtered.map((entry) => {
        if (!entry.parentId) {
          topSeq += 1;
          topNumById.set(entry.id, topSeq);
          return { ...entry, number: String(topSeq).padStart(2, "0") };
        }
        const parentNum = topNumById.get(entry.parentId);
        if (parentNum !== undefined) {
          const nextSub = (subSeqByParent.get(entry.parentId) ?? 0) + 1;
          subSeqByParent.set(entry.parentId, nextSub);
          return { ...entry, number: `${parentNum}.${nextSub}` };
        }
        return entry;
      });
      const glanceEntry: Chapter = {
        id: AT_A_GLANCE_ID,
        slug: "at-a-glance",
        title: "At a glance",
        label: "At a glance",
        number: "",
        depth: 2,
        line: 1,
        start: -1,
        end: -1,
      };
      decoGlanceEntries = [glanceEntry, ...renumbered];
    }
  }
  const activeEntries = decoGlanceEntries ?? entries;
  const restoredChapter =
    chapter?.document !== documentKey && initialReaderLocation?.chapterId
      ? activeEntries.find(entry => entry.id === initialReaderLocation.chapterId)
      : undefined;
  const selected =
    (chapter?.document === documentKey && activeEntries.find(entry => entry.id === chapter.id))
    || restoredChapter
    || activeEntries[0];
  const paged = Boolean(rawPaged && selected);
  const onAtAGlance = Boolean(typeLayout && (!paged || selected?.id === AT_A_GLANCE_ID));
  const compactCover = Boolean(typeLayout && paged && selected && selected.id !== AT_A_GLANCE_ID);
  const visitedForDoc = visitedPages.document === documentKey ? visitedPages.ids : undefined;
  const markVisited = (entryId: string) => {
    if (!deco || !paged || entryId === AT_A_GLANCE_ID) return;
    setVisitedPages((prev) => {
      const base = prev.document === documentKey ? prev.ids : new Set<string>();
      if (base.has(entryId)) return prev;
      const next = new Set(base);
      next.add(entryId);
      return { document: documentKey, ids: next };
    });
  };
  const changeReadingMode = (next: boolean) => {
    if (next === paged) return;
    setReadingMode({ document: documentKey, sectioned: next });
    onReaderLocationChange?.({ sectioned: next, chapterId: selected?.id ?? null });
    // Keep the header in view at the beginning. Otherwise follow the active
    // heading into the new layout without moving focus off the control.
    if (selected && selected !== activeEntries[0] && selected.id !== AT_A_GLANCE_ID) {
      requestAnimationFrame(() => {
        const heading = markdownRef.current?.querySelector<HTMLElement>(`[data-start-line="${selected.line}"]`);
        scrollWithinDocument(heading ?? null);
      });
    }
  };
  const parentChapter = paged && selected?.parentId
    ? activeEntries.find(entry => entry.id === selected.parentId && entry.start !== selected.start)
    : undefined;
  const navigation = selected && !isBriefCard ? { entries: activeEntries, selected, onSelect: (entry: Chapter, quote?: string) => {
    if (!commentDraft.trim()) {
      draftVersionRef.current += 1;
      setPendingSelection(null);
    }
    markVisited(entry.id);
    setChapter({ document: documentKey, id: entry.id });
    onReaderLocationChange?.({ sectioned, chapterId: entry.id });
    requestAnimationFrame(() => {
      const container = frameRef.current?.closest(".lens-project-wiki-body");
      if (entry.id === AT_A_GLANCE_ID) {
        if (container instanceof HTMLElement) container.scrollTop = 0;
        return;
      }
      const destination = markdownRef.current?.querySelector<HTMLElement>(`[data-start-line="${entry.line}"]`);
      if (destination) {
        destination.tabIndex = -1;
        destination.focus({ preventScroll: true });
      }
      if (quote && scrollToCommentQuote(markdownRef.current, quote)) return;
      if (paged && container instanceof HTMLElement) {
        container.scrollTop = 0;
        return;
      }
      destination?.scrollIntoView?.({ block: "start" });
    });
  } } : null;
  const distinctPages = activeEntries.filter(
    (entry, index) => !index || entry.start !== activeEntries[index - 1].start,
  );
  const currentPageIndex = selected ? distinctPages.findIndex((entry) => entry.start === selected.start) : -1;
  navKeysRef.current = {
    active: Boolean(deco && paged && mode !== "edit" && !reviewOpen && !sourceOpen && navigation),
    before: currentPageIndex > 0 ? distinctPages[currentPageIndex - 1] : undefined,
    after: currentPageIndex >= 0 && currentPageIndex + 1 < distinctPages.length ? distinctPages[currentPageIndex + 1] : undefined,
    onSelect: navigation?.onSelect,
  };
  const jumpToCoverStep = (step: RcaChainStep) => {
    if (navigation && step.chapterId) {
      const direct = activeEntries.find((entry) => entry.id === step.chapterId);
      if (direct) {
        navigation.onSelect(direct);
        return;
      }
      if (typeLayout?.frontChapterIds.has(step.chapterId) && activeEntries[0]?.id === AT_A_GLANCE_ID) {
        navigation.onSelect(activeEntries[0]);
        return;
      }
    }
    if (step.headingLine) {
      const destination = markdownRef.current?.querySelector<HTMLElement>(`[data-start-line="${step.headingLine}"]`);
      scrollWithinDocument(destination ?? null);
    }
  };
  // Comments sit only on parts the page draws.
  const drawnBlocks = blocks.filter((_, index) => !componentDrawsNothing(registry, nodes[index], page));
  const editing = mode === "edit" && Boolean(pageWriter) && holdsEditor;
  const plugins = page.frontmatter.plugins;
  const loadedProviders = new Set(registry.list().map((definition) => definition.provider));
  const componentCount = countComponents(page.nodes);
  // Draft plans retain quote selection in their review rail; the per-block
  // review buttons are available for every page that allows comments.
  const draftPlan = doc.kind === "plans" && String(doc.status || "").toLowerCase() === "draft";
  const pageCommentsOn = !["off", "false", "no"].includes(String(page.frontmatter.raw.comments ?? "").trim().toLowerCase());
  const fallbackOwner = pageFallbackOwner(page.frontmatter) ?? doc.owner ?? undefined;
  const sectionId = pageSectionId(doc, page);
  const openHistory = HistoryDoor ? () => historyRef.current?.click() : undefined;
  const updatedLabel = doc.updated_at ? `updated ${formatUpdated(doc.updated_at)}` : "";
  // Read belongs to a revision: a receipt for other bytes than the ones shown is "changed".
  const readState =
    readReceipts && nerveApi.markPageRead ? nervePageReadState(readReceipts.get(doc.path), doc.sha256) : null;
  const toggleRead = () => {
    const markPageRead = nerveApi.markPageRead;
    if (!markPageRead || !readState || readSaving) return;
    const read = readState !== "read";
    setReadSaving(true);
    void markPageRead(projectId, doc.path, read)
      .then(() => noteNervePageReadChanged())
      .catch((err) =>
        surfaceUserActionError(err, {
          action: "project-page.mark-read",
          area: "project-wiki",
          details: { project_id: projectId, read },
          message: read ? "Could not mark this page read." : "Could not mark this page unread.",
        }),
      )
      .finally(() => setReadSaving(false));
  };
  const draftDirty = Boolean(pageWriter && keptDraft && keptDraft.text !== keptDraft.baseSource);
  // Edit opens on the page's latest confirmed revision, by lineage (never file times):
  // this copy's read, or, when that read is exactly what another copy's save replaced,
  // that save's result (its hash is the next save's base).
  const latestDoc = pageEditRevision(doc, saveReceipts);
  const latestSource = latestDoc === doc ? source : pageSourceOf(latestDoc);
  // Edit works on the page as it was when the edit session opened (or typing began):
  // pinning `editAnchor` prevents an external save from silently remounting the editor
  // or silently advancing the base hash before the user notices the concurrent change.
  const anchored = editAnchor && editAnchor.path === doc.path ? editAnchor : null;
  const editBase = keptDraft?.base ?? anchored?.doc ?? latestDoc;
  const editSource = keptDraft?.baseSource ?? anchored?.source ?? latestSource;
  const externalChange =
    editing && latestDoc.sha256 && editBase.sha256 && latestDoc.sha256 !== editBase.sha256
      ? {
          sha256: latestDoc.sha256,
          author: externalChangeAuthor || latestDoc.last_author || null,
          updatedAt: latestDoc.updated_at,
        }
      : null;
  // Only the page's one editor writes its text: no view writes over text it did not type.
  const isPageEditor = () => draftStore.editor(draftKey)?.id === editorClaim.id;
  const pinEditAnchor = () => {
    const anchorDoc = keptDraft?.base ?? latestDoc;
    const anchorSource = keptDraft?.baseSource ?? latestSource;
    setEditAnchor((prev) => ({
      path: doc.path,
      doc: anchorDoc,
      source: anchorSource,
      reloadNonce: (prev?.reloadNonce ?? 0) + 1,
    }));
  };
  const openEdit = () => {
    if (!pageWriter || !draftKey) return;
    if (draftStore.claimEditor(draftKey, editorClaim)) {
      pinEditAnchor();
      setMode("edit");
    }
  };
  const editHere = () => {
    if (!pageWriter || !draftKey || draftStore.fence(draftKey)) return;
    draftStore.takeEditor(draftKey, editorClaim);
    pinEditAnchor();
    setMode("edit");
  };
  const keepDraft = (text: string) => {
    if (!isPageEditor()) return;
    const current = draftStore.get(draftKey);
    if (current) {
      if (text === current.text) return;
      // Back to the base with no save in flight: nothing is unsaved.
      if (text === current.baseSource && !draftStore.fence(draftKey)) draftStore.set(draftKey, undefined);
      else draftStore.set(draftKey, { ...current, text });
      return;
    }
    if (text === editSource) return;
    draftStore.set(draftKey, { text, base: editBase, baseSource: editSource, landed: false });
  };
  // Discard drops the text only; a save in flight keeps its own fence (pageDrafts.ts).
  const discardDraft = () => {
    const editor = draftStore.editor(draftKey);
    if (editor && editor.id !== editorClaim.id) return;
    draftStore.set(draftKey, undefined);
  };
  // A save settles on the page's draft, not on the editor that sent it: an editor
  // remounted by Read and Edit, or a view left and opened again, sees the same save.
  // Each send owns its fence; null means another send of this page is still out.
  const startSave = (sent: string, reviewedSha256?: string): number | null => {
    if (!isPageEditor()) return null;
    const shared = draftStore.get(draftKey);
    // The text sent must be the page's text as it stands; never another copy's.
    if (shared && shared.text !== sent) return null;
    const fence = draftStore.beginSave(draftKey, sent, reviewedSha256 ?? (shared?.base ?? editBase).sha256 ?? null);
    if (!fence) return null;
    const current = draftStore.get(draftKey);
    draftStore.set(draftKey, current ? { ...current, text: sent } : { text: sent, base: editBase, baseSource: editSource, landed: false });
    return fence.id;
  };
  const endSave = (id: number) => draftStore.endSave(draftKey, id);
  const settleSave = (saved: ProjectDoc, sent: string) => {
    // A copy that still shows the revision this save replaced now edits from its result.
    const replaced = draftStore.fence(draftKey)?.replaces;
    if (replaced && saved.sha256) draftStore.recordSave(draftKey, { replaced, doc: saved });
    else draftStore.clearReceipts(draftKey);
    const current = draftStore.get(draftKey);
    if (!current || current.text === sent) {
      draftStore.set(draftKey, undefined);
      setEditAnchor(null);
      setMode("read");
    } else {
      // Newer text was typed while the save was out: keep it, now on the saved revision.
      const savedSource = pageSourceOf(saved);
      setEditAnchor((prev) => ({
        path: saved.path,
        doc: saved,
        source: savedSource,
        reloadNonce: prev?.reloadNonce ?? 0,
      }));
      draftStore.set(draftKey, {
        ...current,
        base: saved,
        baseSource: savedSource,
        landed: true,
      });
    }
    onDocSaved?.(saved);
    // New bytes: every read chip reads its receipts again (the page shows "changed").
    noteNervePageReadChanged();
  };
  // A restore is an ordinary new save. The hash belongs to the revision
  // shown in the comparison, never to a file re-read just before writing.
  const restoreBlocked = draftDirty || pageEditor
    ? "Finish or discard your edits before restoring."
    : saveFence ? "Wait for the current save to finish." : undefined;
  const restoreRevision = async (content: string, expectedSha256: string) => {
    if (!pageWriter || !draftKey || doc.project_id !== projectId || !/^[a-f0-9]{64}$/.test(expectedSha256)
        || latestDoc.sha256 !== expectedSha256
        || pageEditRevision(doc, draftStore.receipts(draftKey)).sha256 !== expectedSha256) {
      throw new Error("The page changed. Reopen history to compare the current revision.");
    }
    if (draftStore.get(draftKey) || draftStore.editor(draftKey) || draftStore.fence(draftKey)) {
      throw new Error("Finish or discard your edits before restoring.");
    }
    const fence = draftStore.beginSave(draftKey, content, expectedSha256);
    if (!fence) throw new Error("Wait for the current save to finish.");
    const claim = { ...editorClaim, id: `restore-${editorClaim.id}` };
    try {
      if (!draftStore.claimEditor(draftKey, claim)) throw new Error("Finish editing before restoring.");
      const saved = await pageWriter({ projectId, kind: doc.kind, slug: doc.slug, content, expectedSha256 });
      settleSave(saved, content);
    } finally {
      draftStore.releaseEditor(draftKey, claim.id);
      endSave(fence.id);
    }
  };
  const OwnerChip = commentsSlot?.OwnerChip;
  const Scope = commentsSlot?.Scope;
  const Body = pageCommentsOn ? commentsSlot?.Body : undefined;
  const BlockFrame = pageCommentsOn ? commentsSlot?.BlockFrame : undefined;
  const Margin = pageCommentsOn ? commentsSlot?.Margin : undefined;
  const BlockAction = pageCommentsOn ? commentsSlot?.BlockAction : undefined;
  const intro = paged && selected.start === 0 ? pageView.intro : null;
  const renderMarkdown = (source: string) => withHtmlBlocks(source, markdown => (
    <AssistantMarkdown documentPath={doc.path} content={markdownWithWikiLinks(literalPlaceholders(markdown))}
      referencePathsInCode components={markdownComponents} />
  ));
  const renderMarkdownBlock = (markdown: string, key: string) => (
    <div key={key} className="markdown-body lens-render-md lens-project-wiki-markdown lens-page-markdown">
      <DocumentTableScope.Provider value={{ documentKey, tableKey: key }}>
        {intro && key === "top:0" ? <div className="nr-evidence">
          {renderMarkdown(intro.history)}
          <details><summary>Source material</summary>
            <AssistantMarkdown content={markdownWithWikiLinks(intro.material)} referencePathsInCode
              components={{ ...markdownComponents, li: ({ children, node: _node, ...rest }) =>
                <li {...rest}><CommitText timeline={false}>{children}</CommitText></li> }} />
          </details>
        </div> : <ReaderLists block={key} markdown={markdown} hasDraft={!!commentDraft.trim()}
          discuss={draftPlan && pageCommentsOn ? (quote, draft) => {
            if (!commentDraft.trim()) {
              const offset = doc.content.indexOf(quote);
              draftVersionRef.current += 1;
              setPendingSelection({ quote, quoteOffset: offset < 0 ? null : offset,
                anchor: `selection:${offset >= 0 ? offset : Date.now()}`, left: 0, top: 0 });
              setCommentDraft(draft);
            }
            setReviewOpen(true);
          } : undefined}>{renderMarkdown(markdown)}</ReaderLists>}
      </DocumentTableScope.Provider>
    </div>
  );
  const commentsEnabled = doc.kind === "plans";
  const showPlanReview = commentsEnabled && reviewOpen && !editing;
  const authoringEnabled =
    commentsEnabled && String(doc.status || "").toLowerCase() === "draft";
  const captureSelection = () => {
    if (!authoringEnabled || commentDraft.trim()) return;
    const selection = readDocCommentSelection(
      markdownRef.current,
      frameRef.current,
      doc,
    );
    draftVersionRef.current += 1;
    setPendingSelection(selection);
    if (selection) setCommentDraft("");
  };
  // Section notes use the exact heading in this saved revision. A passage
  // selected by the operator always wins over the current chapter heading.
  const heading = selected && source.split("\n", selected.line)[selected.line - 1];
  const sectionQuote = heading?.replace(/^ {0,3}#{1,6}\s+/, "").trim() || doc.title;
  const sectionOffset = heading && selected
    ? source.split("\n", selected.line - 1).reduce((n, line) => n + line.length + 1, 0) + heading.indexOf(sectionQuote)
    : source.indexOf(sectionQuote);
  const submitComment = () => {
    if (!commentDraft.trim() || (!pendingSelection && sectionOffset < 0)) return;
    const submittedPage = pageIdentity;
    const submittedVersion = draftVersionRef.current;
    if (submittingDraftVersionRef.current === submittedVersion || commentState.submitting === "new") return;
    const submittedDraft = commentDraft;
    const submittedSelection: PendingCommentSelection = pendingSelection ?? {
      quote: sectionQuote,
      quoteOffset: sectionOffset,
      anchor: `selection:${sectionOffset}`,
      top: 0,
      left: 0,
    };
    submittingDraftVersionRef.current = submittedVersion;
    let outcome: Promise<boolean> | boolean | void;
    try {
      outcome = onCreateComment(submittedSelection, submittedDraft);
    } catch {
      outcome = false;
    }
    void Promise.resolve(outcome)
      .then(
        (succeeded) => succeeded !== false,
        () => false,
      )
      .then((saved) => {
        if (submittingDraftVersionRef.current === submittedVersion) {
          submittingDraftVersionRef.current = null;
        }
        if (!saved || unmountedRef.current) return;
        if (
          currentPageIdentityRef.current !== submittedPage ||
          draftVersionRef.current !== submittedVersion
        ) {
          return;
        }
        draftVersionRef.current += 1;
        setPendingSelection(null);
        setCommentDraft("");
      });
  };
  const pinComment = (comment: ProjectPlanComment) => {
    setReviewOpen(false);
    setSelectedCommentId(comment.id);
    if (comment.drifted || !comment.quote) return;
    // Offsets belong to the saved file. Mount the containing chapter before looking for the quote in the DOM.
    if (paged && navigation) {
      const offset = source === doc.content && comment.quote_offset != null && comment.quote_offset >= 0
        ? comment.quote_offset : source.indexOf(comment.quote);
      if (offset >= 0) {
        const line = source.slice(0, offset).split("\n").length;
        let entry = activeEntries[0];
        for (const heading of entries) {
          if (heading.line > line) break;
          if (typeLayout?.frontChapterIds.has(heading.id) && activeEntries[0]?.id === AT_A_GLANCE_ID) {
            entry = activeEntries[0];
          } else {
            const matched = activeEntries.find((item) => item.id === heading.id);
            if (matched) entry = matched;
          }
        }
        navigation.onSelect(entry, comment.quote);
        return;
      }
    }
    scrollToCommentQuote(markdownRef.current, comment.quote);
  };

  const wrapBody = (body: ReactNode) => (Body ? <Body>{body}</Body> : body);
  // One comments scope around the whole page (A4): the owner chip in the header and
  // the comments in the body share it. Edit and pages with comments off keep the chip only.
  const wrapPage = (article: ReactNode) =>
    Scope ? (
      <Scope
        projectId={projectId}
        pagePath={doc.path}
        source={source}
        blocks={drawnBlocks}
        fallbackOwner={fallbackOwner}
        pageAuthor={page.frontmatter.author ?? null}
        legacySelection={draftPlan}
        readRevision={async () => {
          const saved = await readProjectDoc(projectId, doc.kind, doc.slug);
          return saved.project_id === projectId && saved.path === doc.path && saved.kind === doc.kind && saved.slug === doc.slug
            ? pageSourceOf(saved) : null;
        }}
        enabled={pageCommentsOn && !editing}
        onPageChanged={onReload}
      >
        {article}
      </Scope>
    ) : (
      article
    );

  const approvalState = planApproval.document === documentKey ? planApproval.status : "loading";
  const planApprovalWanted = Boolean(
    deco &&
      !editing &&
      doc.kind === "plans" &&
      doc.sha256 &&
      doc.project_id === projectId &&
      doc.sha256 === latestDoc.sha256 &&
      !restoreBlocked &&
      (approvalState === "ready" || approvalState === "confirm" || approvalState === "saving"),
  );

  return (
    <ReferenceScope value={referenceScope}>
    {wrapPage(
    <article ref={frameRef} className="lens-project-wiki-doc nerve-reader">
      <header className="lens-project-wiki-doc-header lens-page-header">
        <div className="lens-page-topbar">
          <nav className="lens-page-crumb" aria-label="Breadcrumb">
            <CrumbStep onClick={onOpenNerveHome}>{homeLabel}</CrumbStep>
            <ChevronRight size={14} aria-hidden />
            <CrumbStep onClick={onOpenSection ? () => onOpenSection(sectionId) : undefined}>
              {nerveSectionLabel(sectionId)}
            </CrumbStep>
          </nav>
          {canSection && !editing && !showComponents && (
            <div className="nr-reading-mode" role="group" aria-label="Reading mode">
              <button type="button" aria-pressed={paged} onClick={() => changeReadingMode(true)}>
                <ListTree aria-hidden size={15} />Sectioned
              </button>
              <button type="button" aria-pressed={!paged} onClick={() => changeReadingMode(false)}>
                <ScrollText aria-hidden size={15} />Continuous
              </button>
            </div>
          )}
          <div className="lens-page-actions">
            {readState ? (
              <button
                type="button"
                className="lens-page-read-mark"
                aria-label="Mark as read"
                aria-pressed={readState === "read"}
                data-read-state={readState}
                disabled={readSaving}
                title={
                  readState === "read"
                    ? "You have read this page. Click to mark it unread."
                    : readState === "changed"
                      ? "This page changed since you read it."
                      : "Mark this page read"
                }
                onClick={toggleRead}
              >
                {readState === "read" ? <Check aria-hidden size={17} /> : <BookOpenCheck aria-hidden size={17} />}
                <span>{readState === "read" ? "Read" : "Mark as read"}</span>
              </button>
            ) : null}
            {pageWriter && (editing ? (
              <button type="button" className="nr-edit" onClick={() => setMode("read")}>
                <BookOpen aria-hidden size={16} />Read
              </button>
            ) : (
              <button type="button" className="nr-edit" aria-label="Edit" title="Edit Markdown" onClick={openEdit}>
                <PencilLine aria-hidden size={16} /><span>Edit</span>
              </button>
            ))}
            {!editing && commentsEnabled && (
              <button
                type="button"
                className="nr-review"
                data-quiet={planApprovalWanted ? "true" : undefined}
                ref={reviewTrigger}
                aria-haspopup="dialog"
                aria-expanded={reviewOpen}
                onClick={() => setReviewOpen(open => !open)}
              >
                <MessageSquare aria-hidden="true" className="lens-page-icon" />
                Review{openComments.length ? ` · ${openComments.length}` : ""}
              </button>
            )}
            <ReaderMenu key={documentKey} editing={editing} inspecting={showComponents}
              count={componentCount} onInspect={() => setShowComponents(on => !on)}
              onSource={() => setSourceOpen(true)} onHistory={openHistory} onOpenTab={onOpenInOwnTab} />
          </div>
        </div>
        <DirectoryCover
          doc={doc}
          section={sectionId}
          frontmatter={page.frontmatter}
          compact={compactCover}
          typeLabel={typeLayout?.typeLabel}
          readingMinutes={typeLayout?.readingMinutes}
          decoExtras={
            typeLayout ? <DecoCoverExtras layout={typeLayout} onJumpToStep={jumpToCoverStep} /> : undefined
          }
          onOpenTicket={onOpenTicket} links={
            <ProjectDocumentHeader
              linksOnly
              doc={doc}
              lookup={lookup}
              onOpenDocument={onFollowWikiLink}
              renderReference={(value) => {
                // The related line names tickets, paths and documents.
                const reference = referenceFor(value);
                if (reference?.kind === "ticket") {
                  return <TicketLink alias={reference.value} onOpen={onOpenTicket}>{value}</TicketLink>;
                }
                if (reference?.kind === "path" && !reference.text.startsWith("~/")) {
                  return <MarkdownPathLink href={reference.text}>{value}</MarkdownPathLink>;
                }
                // Any other reference (a decision, a ~/ path, a plugin's kind) is drawn by its kind.
                if (reference) return <ReferenceAnchor reference={reference}>{value}</ReferenceAnchor>;
                const linked = lookup.get(normalizeWikiTarget(value));
                return linked ? (
                  <button type="button" className="lens-project-doc-ref" onClick={() => onFollowWikiLink(normalizeWikiTarget(value))}>
                    {linked.doc.title}
                  </button>
                ) : value;
              }}
            />
          } byline={<>
            {OwnerChip ? (
              <OwnerChip projectId={projectId} pagePath={doc.path} fallbackOwner={fallbackOwner} />
            ) : fallbackOwner ? (
              <FallbackOwnerChip name={fallbackOwner} />
            ) : null}
            {HistoryDoor ? (
              <HistoryDoor
                triggerRef={historyRef}
                projectId={projectId}
                kind={doc.kind}
                slug={doc.slug}
                pagePath={doc.path}
                updatedAt={doc.updated_at}
                current={{ reviewable: doc.project_id === projectId && doc.sha256 === latestDoc.sha256 && !editing && !showPlanReview, source: latestSource, sha256: latestDoc.sha256, blocked: restoreBlocked,
                  restore: pageWriter ? restoreRevision : undefined }}
                label={updatedLabel || "History"}
              />
            ) : updatedLabel ? (
              <span className="lens-page-updated">{updatedLabel}</span>
            ) : null}
            {plugins.length ? (
              <>
                {(HistoryDoor || updatedLabel) && <span aria-hidden="true">·</span>}
                <span className="lens-page-uses" title="This page may only use components from the plugins it lists">
                  uses
                  {plugins.map((plugin) => {
                    const loaded = loadedProviders.has(plugin);
                    return (
                      <span
                        key={plugin}
                        className="lens-page-plugin-chip"
                        data-loaded={loaded ? "true" : "false"}
                        title={loaded ? pagePluginLabel(plugin) : `${pagePluginLabel(plugin)} is not loaded`}
                      >
                        {pagePluginLabel(plugin)}
                      </span>
                    );
                  })}
                </span>
              </>
            ) : null}
          </>} />
        {sourceOpen && <ReaderSource source={source} onClose={() => setSourceOpen(false)} />}
        {showComponents && !editing && <div className="nr-inspecting" role="status">
          <Puzzle aria-hidden size={16} />
          {componentCount ? `${componentCount} page component${componentCount === 1 ? "" : "s"}` : "Markdown only · No page components"}
          <button type="button" onClick={() => setShowComponents(false)}>Done</button>
        </div>}
      </header>
      {editing && pageWriter && keptDraft?.landed ? (
        <div className="lens-page-edit-alert" role="status">
          <CheckCircle2 aria-hidden="true" className="lens-page-icon" />
          <span>Your earlier save landed. The changes you made after it are not saved yet.</span>
        </div>
      ) : null}
      {editing && pageWriter ? (
        <ProjectPageSource
          key={`${editBase.slug}:${anchored?.reloadNonce ?? 0}`}
          doc={editBase}
          source={editSource}
          initialDraft={keptDraft?.text}
          onDraftChange={keepDraft}
          savePending={Boolean(saveFence)}
          onSaveStart={startSave}
          onSaveEnd={endSave}
          externalChange={externalChange}
          projectId={projectId}
          writer={pageWriter}
          onSaved={settleSave}
          onCancel={() => {
            discardDraft();
            setEditAnchor(null);
            setMode("read");
          }}
          onReload={() => {
            discardDraft();
            setEditAnchor(null);
            // Conflict recovery: the fresh read wins; no earlier save's receipt outranks it.
            draftStore.clearReceipts(draftKey);
            setMode("read");
            onReload?.();
          }}
          {...(pageSourceEditor ? { Editor: pageSourceEditor } : {})}
        />
      ) : (
      <>
      {pageWriter && editingElsewhere ? (
        <div className="lens-page-edit-alert" role="status">
          <PencilLine aria-hidden="true" className="lens-page-icon" />
          <span>Editing in another tab.</span>
          {pageEditor?.place === "own-tab" && onOpenInOwnTab ? (
            <Button type="button" size="xs" variant="ghost" onClick={onOpenInOwnTab}>
              Switch there
            </Button>
          ) : null}
          {/* Not while the other copy's save is out: Edit here opens on its confirmed revision. */}
          <Button
            type="button"
            size="xs"
            variant="ghost"
            onClick={editHere}
            disabled={Boolean(saveFence)}
            title={saveFence ? "Saving… try again in a moment" : undefined}
          >
            Edit here instead
          </Button>
        </div>
      ) : draftDirty ? (
        <div className="lens-page-edit-alert" role="status">
          <PencilLine aria-hidden="true" className="lens-page-icon" />
          <span>Your unsaved changes to this page are kept in Edit.</span>
          <Button type="button" size="xs" variant="ghost" onClick={openEdit}>
            Back to Edit
          </Button>
          <Button type="button" size="xs" variant="ghost" onClick={discardDraft}>
            Discard changes
          </Button>
        </div>
      ) : null}
      <div
        className="lens-project-wiki-doc-layout"
        data-contents={Boolean(navigation)}
        data-comments={Margin ? "true" : "false"}
      >
        {navigation && (!deco || narrowForContents || Boolean(Margin)) && <CompanionContent kind="contents">
          {activeEntries.map(entry => (
            <button key={entry.id} type="button" aria-current={entry.id === selected?.id ? "location" : undefined}
              style={{ paddingInlineStart: 10 + Math.min(4, Math.max(0, entry.depth - 1)) * 12 }}
              onClick={() => navigation.onSelect(entry)}>{entry.label || entry.title}</button>
          ))}
        </CompanionContent>}
        {navigation && (
          <DocumentContents
            key={documentKey}
            {...navigation}
            visitedIds={visitedForDoc}
            onSource={() => setSourceOpen(true)}
            onHistory={openHistory}
          />
        )}
        <div className="lens-project-wiki-doc-reader">
          {authoringEnabled && pendingSelection && !reviewOpen && pendingSelection.top > 0 ? (
            <button
              className="lens-project-wiki-floating-comment"
              style={{
                left: `${pendingSelection.left}px`,
                top: `${pendingSelection.top}px`,
              }}
              type="button"
              onClick={() => {
                setReviewOpen(true);
                requestAnimationFrame(() => {
                  document.querySelector<HTMLTextAreaElement>(".nr-review-dialog textarea")?.focus();
                });
              }}
            >
              <MessageSquare className="lens-project-wiki-button-icon" />
              Comment
            </button>
          ) : null}
          {parentChapter && navigation && (
            <div className="nr-section-path">
              <button type="button" title={parentChapter.label} onClick={() => navigation.onSelect(parentChapter)}>
                {parentChapter.label}
              </button>
              {selected.number && selected.title === selected.label && <>
                <ChevronRight size={13} aria-hidden />
                <span>{selected.number}</span>
              </>}
            </div>
          )}
          <div
            ref={markdownRef}
            className="lens-page-reader-body"
            onKeyUp={captureSelection}
            onMouseUp={captureSelection}
            onTouchEnd={() => requestAnimationFrame(captureSelection)}
          >
            <ProjectCommitScope projectId={projectId} source={source}>
            <ReaderSession key={documentKey + (doc.sha256 ?? "")}>
            {wrapBody(
              onAtAGlance && typeLayout ? (
                <PageAtAGlance
                  layout={typeLayout}
                  paged={paged}
                  onSelectChapter={(target) => {
                    if (navigation) {
                      const matched = activeEntries.find((item) => item.id === target.id) ?? target;
                      navigation.onSelect(matched);
                    } else {
                      const destination = markdownRef.current?.querySelector<HTMLElement>(
                        `[data-start-line="${target.line}"]`,
                      );
                      scrollWithinDocument(destination ?? null);
                    }
                  }}
                  renderInlineMarkdown={(markdown, key) => renderMarkdownBlock(markdown, key)}
                  renderSlice={(slice: NodeSlice, keyPrefix: string) =>
                    slice.nodes.length ? (
                      <ProjectPageBody
                        key={keyPrefix}
                        page={page}
                        nodes={slice.nodes}
                        blocks={slice.blocks}
                        offset={slice.offset}
                        projectId={projectId}
                        pagePath={doc.path}
                        pageSlug={doc.slug}
                        mode="read"
                        showComponents={showComponents}
                        renderMarkdown={renderMarkdownBlock}
                        renderBlockAction={
                          BlockAction
                            ? (block: PageBlockAnchor) => (
                                <BlockAction projectId={projectId} pagePath={doc.path} block={block} commentsEnabled={pageCommentsOn} />
                              )
                            : undefined
                        }
                        renderBlockFrame={
                          BlockFrame
                            ? (block: PageBlockAnchor, children: ReactNode) => <BlockFrame block={block}>{children}</BlockFrame>
                            : undefined
                        }
                      />
                    ) : null
                  }
                />
              ) : (() => {
                const headingStart =
                  paged && selected && decoGlanceEntries && selected.start === 0 && typeLayout?.preamble.nodes.length
                    ? nodes.findIndex((node) => node.range.startLine >= selected.line)
                    : -1;
                const chapterStart = paged && selected ? (headingStart > 0 ? headingStart : selected.start) : 0;
                return (
                <ProjectPageBody
                  page={page}
                  nodes={paged && selected ? nodes.slice(chapterStart, selected.end) : nodes}
                  blocks={paged && selected ? blocks.slice(chapterStart, selected.end) : blocks}
                  trailingSources={Boolean(intro)}
                  offset={paged && selected ? chapterStart : 0}
                  projectId={projectId}
                  pagePath={doc.path}
                  pageSlug={doc.slug}
                  mode="read"
                  showComponents={showComponents}
                  renderMarkdown={renderMarkdownBlock}
                  renderBlockAction={
                    BlockAction
                      ? (block: PageBlockAnchor) => (
                          <BlockAction projectId={projectId} pagePath={doc.path} block={block} commentsEnabled={pageCommentsOn} />
                        )
                      : undefined
                  }
                  renderBlockFrame={
                    BlockFrame
                      ? (block: PageBlockAnchor, children: ReactNode) => <BlockFrame block={block}>{children}</BlockFrame>
                      : undefined
                  }
                />
                );
              })(),
            )}
            </ReaderSession>
            </ProjectCommitScope>
          </div>
          {navigation && paged && <>
            {selected.id !== AT_A_GLANCE_ID && <ChapterIndex {...navigation} />}
            <ChapterFooter {...navigation} />
          </>}
        </div>
        {commentsEnabled ? (
          <PlanCommentRail
            key={"review:" + documentKey}
            visible={showPlanReview}
            trigger={reviewTrigger.current}
            onClose={() => setReviewOpen(false)}
            section={sectionOffset < 0 ? null : sectionQuote}
            resolvedCount={resolvedCount}
            approval={showPlanReview && doc.sha256 && doc.project_id === projectId && doc.sha256 === latestDoc.sha256 && (
              <PageApproval project_id={projectId} kind={doc.kind} slug={doc.slug} sha256={doc.sha256} blocked={!!restoreBlocked} />
            )}
            mentionsFor={mentionsFor ?? null}
            authoringEnabled={authoringEnabled}
            commentDraft={commentDraft}
            commentState={commentState}
            driftedComments={driftedComments}
            onCancelDraft={() => {
              draftVersionRef.current += 1;
              submittingDraftVersionRef.current = null;
              setPendingSelection(null);
              setCommentDraft("");
            }}
            onChangeDraft={value => {
              draftVersionRef.current += 1;
              if (!pendingSelection && value && sectionOffset >= 0) {
                setPendingSelection({ quote: sectionQuote, quoteOffset: sectionOffset,
                  anchor: `selection:${sectionOffset}`, left: 0, top: 0, section: true });
              }
              setCommentDraft(value);
            }}
            onPinComment={pinComment}
            onReplyComment={onReplyComment}
            onResolveComment={onResolveComment}
            onSubmitDraft={submitComment}
            openComments={openComments}
            pendingSelection={pendingSelection}
            selectedCommentId={selectedCommentId}
          />
        ) : null}
        {Margin ? (
          <div className="lens-page-margin">
            <Margin
              projectId={projectId}
              pagePath={doc.path}
              pageSlug={doc.slug}
              kind={doc.kind}
              page={page}
              source={source}
              blocks={drawnBlocks}
              mode="read"
              commentsEnabled={pageCommentsOn}
              fallbackOwner={fallbackOwner}
              getBlockElement={(id) =>
                markdownRef.current?.querySelector<HTMLElement>(`[data-page-block="${cssEscape(id)}"]`) ?? null
              }
            />
          </div>
        ) : null}
      </div>
      {deco &&
      !editing &&
      doc.kind === "plans" &&
      doc.sha256 &&
      doc.project_id === projectId &&
      doc.sha256 === latestDoc.sha256 ? (() => {
        const visibleBar =
          approvalState === "approved" ||
          approvalState === "stale" ||
          approvalState === "failed" ||
          approvalState === "confirm" ||
          approvalState === "saving" ||
          (approvalState === "ready" && !restoreBlocked);
        const totalPages = distinctPages.filter((entry) => entry.id !== AT_A_GLANCE_ID).length;
        const visitedCount = distinctPages.filter(
          (entry) => entry.id !== AT_A_GLANCE_ID && (visitedForDoc?.has(entry.id) || entry.id === selected?.id),
        ).length;
        const pagesReadText = paged && totalPages > 0 ? `${visitedCount} of ${totalPages} pages read` : null;
        return (
          <div className="ng-plan-bar" hidden={!visibleBar}>
            {planRequester ? (
              <span className="ng-plan-bar-by">
                <Identicon seed={planRequester.seed} className="ng-plan-bar-face" />
                <span className="ng-plan-bar-text">
                  <b>{planRequester.name} asks for your yes</b>
                  {pagesReadText ? <small>{pagesReadText}</small> : null}
                </span>
              </span>
            ) : pagesReadText ? (
              <span className="ng-plan-bar-progress">{pagesReadText}</span>
            ) : null}
            <div className="ng-plan-bar-actions">
              <PageApproval
                project_id={projectId}
                kind={doc.kind}
                slug={doc.slug}
                sha256={doc.sha256}
                blocked={!!restoreBlocked}
                label="Approve"
                primary={planApprovalWanted}
                onStatusChange={(nextStatus) =>
                  setPlanApproval((prev) =>
                    prev.document === documentKey && prev.status === nextStatus
                      ? prev
                      : { document: documentKey, status: nextStatus },
                  )
                }
              />
            </div>
          </div>
        );
      })() : null}
      </>
      )}
      {!!doc.wikilinks.length && <footer className="lens-project-wiki-footer">
        <div className="lens-project-wiki-links">
          <LinkIcon className="lens-project-wiki-button-icon" />
          {doc.wikilinks.map((target) => {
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
            })}
        </div>
      </footer>}
    </article>,
    )}
    </ReferenceScope>
  );
}

function PlanCommentRail({
  visible, trigger, onClose, section, approval, resolvedCount,
  mentionsFor,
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
  visible: boolean;
  trigger: HTMLElement | null;
  onClose(): void;
  section: string | null;
  approval: ReactNode;
  resolvedCount: number;
  authoringEnabled: boolean;
  mentionsFor: CommentMentionControl | null;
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
    let outcome: Promise<boolean> | boolean;
    try {
      outcome = onReplyComment(commentId, body);
    } catch {
      outcome = false;
    }
    void Promise.resolve(outcome)
      .then(
        (succeeded) => succeeded !== false,
        () => false,
      )
      .then((saved) => {
        if (!saved) return;
        setReplyDrafts((current) =>
          current[commentId] === body ? { ...current, [commentId]: "" } : current,
        );
      });
  };

  if (!visible) return null;
  return createPortal(<DialogFrame title={`Plan review · Round ${commentState.result?.round ?? 1}`}
    placement="side" panelClassName="nr-review-dialog" overlayClassName="nr-review-overlay"
    returnFocusTo={trigger} onClose={onClose} closeLabel="Close review" closeOnOverlayMouseDown
    footer={approval}>
    <aside className="lens-project-wiki-comments" aria-label="Plan comments">
      <div className="nr-review-meta" aria-live="polite">
        {commentState.loading ? "Loading comments…" : `${commentState.result?.open_count ?? openComments.length} open · ${resolvedCount} resolved`}
        {driftedComments.length ? ` · ${driftedComments.length} drifted` : ""}
      </div>
      {commentState.error ? (
        <div className="lens-project-wiki-comment-error">{commentState.error}</div>
      ) : null}
      {!authoringEnabled ? (
        <div className="lens-project-wiki-comment-empty">
          Quote threads can be started while the plan is a draft.
        </div>
      ) : null}
      {authoringEnabled && (pendingSelection || section) ? (
        <section className="lens-project-wiki-comment-composer">
          {pendingSelection ? <div className="lens-project-wiki-comment-quote">{pendingSelection.quote}</div>
            : <strong>{section}</strong>}
          <DocumentNoteField mentionsFor={mentionsFor}
            className="lens-project-wiki-comment-textarea"
            onAnswer={onChangeDraft}
            placeholder={pendingSelection && !pendingSelection.section ? "Leave a comment" : "Add a note to this section…"}
            rows={3}
            value={commentDraft}
          />
          <div className="lens-project-wiki-comment-actions">
            <Button
              type="button"
              size="xs"
              variant="ghost"
              onClick={() => { onCancelDraft(); onClose(); }}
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
              {pendingSelection && !pendingSelection.section ? "Add comment" : "Add note"}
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
                <DocumentNoteField mentionsFor={mentionsFor}
                  className="lens-project-wiki-comment-textarea"
                  disabled={!authoringEnabled}
                  onAnswer={value => updateReplyDraft(comment.id, value)}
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
            ? "Select text to start a quote thread. Notes on page sections appear beside the text."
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
  </DialogFrame>, document.body);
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
  const frameRect = (markdownRoot.closest(".lens-project-wiki-doc-reader") ?? frame).getBoundingClientRect();
  const quoteOffset = doc.content.indexOf(quote);
  return {
    quote,
    quoteOffset: quoteOffset >= 0 ? quoteOffset : null,
    anchor: `selection:${quoteOffset >= 0 ? quoteOffset : Date.now()}`,
    left: Math.max(0, Math.min(frameRect.width - 108, rect.left - frameRect.left)),
    top: Math.max(0, rect.bottom - frameRect.top + 8),
  };
}

function installCommentHighlights(
  markdownRoot: HTMLElement | null,
  comments: ProjectPlanComment[],
) {
  if (!markdownRoot || typeof window === "undefined" || typeof CSS === "undefined") return undefined;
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
  if (!quote) return null;
  let matched: Range | null = null;
  let node = walker.nextNode();
  while (node) {
    const text = node.textContent ?? "";
    const offset = text.indexOf(quote);
    if (offset >= 0) {
      if (matched || text.indexOf(quote, offset + 1) !== -1) return null;
      const range = ownerDocument.createRange();
      range.setStart(node, offset);
      range.setEnd(node, offset + quote.length);
      matched = range;
    }
    node = walker.nextNode();
  }
  return matched;
}

function scrollToCommentQuote(markdownRoot: HTMLElement | null, quote: string) {
  if (!markdownRoot || !quote) return false;
  const target = rangeForQuote(markdownRoot, quote)?.startContainer.parentElement;
  if (!target) return false;
  scrollWithinDocument(target, "center");
  return true;
}

/**
 * Bring an element of the document into view by scrolling the document's own
 * body only. `scrollIntoView` would also scroll every clipped ancestor up to
 * the window, shifting the whole workbench by a few pixels.
 */
/** A ticket named in a document: opens that ticket in a tab of its own. */
function TicketLink({
  alias,
  onOpen,
  children,
}: {
  alias: string;
  onOpen: (alias: string) => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      className="lens-project-doc-ref"
      data-kind="ticket"
      title={`Open ${alias}`}
      onClick={() => onOpen(alias)}
    >
      {children}
    </button>
  );
}

export function scrollWithinDocument(target: Element | null, position: "start" | "center" = "start") {
  const body = target?.closest(".lens-project-wiki-body");
  if (!target || !(body instanceof HTMLElement)) return;
  const box = target.getBoundingClientRect();
  const offset = box.top - body.getBoundingClientRect().top + body.scrollTop;
  const top = position === "center" ? offset - (body.clientHeight - box.height) / 2 : offset - 8;
  if (typeof body.scrollTo === "function") body.scrollTo({ top: Math.max(0, top), behavior: "smooth" });
  else body.scrollTop = Math.max(0, top);
}

function wikiHrefTarget(href?: string) {
  if (!href?.startsWith("lens-wiki:")) return "";
  return decodeURIComponent(href.slice("lens-wiki:".length));
}


/** The page read from the document: parsed source, the nodes to draw and their anchors. */
function readPage(doc: ProjectDoc): {
  page: ParsedPage;
  source: string;
  nodes: PageNode[];
  blocks: PageBlockAnchor[];
  entries: Chapter[];
  paged: boolean;
  intro: ReturnType<typeof sourcePreamble>;
} {
  const source = pageSourceOf(doc);
  const parsed = parsePage(source).page;
  // A body without its header (older readers): the header still comes from the index.
  const page: ParsedPage =
    source === doc.content || !doc.header ? parsed : { ...parsed, frontmatter: frontmatterFrom(doc.header) };
  // The title line is not repeated when the header already shows it.
  const nodes: PageNode[] = [];
  let titleDropped = false;
  for (const node of page.nodes) {
    if (!titleDropped && node.type === "markdown") {
      titleDropped = true;
      const markdown = (page.frontmatter.title ? stripLeadingH1(node.markdown) : bodyWithoutTitle(node.markdown, doc.title)).replace(/^\s*\n/, "");
      if (!markdown.trim()) continue;
      if (markdown !== node.markdown) {
        const dropped = node.markdown.split("\n").length - markdown.split("\n").length;
        nodes.push({ ...node, markdown, range: { startLine: node.range.startLine + dropped, endLine: node.range.endLine } });
        continue;
      }
    }
    titleDropped = true;
    nodes.push(node);
  }
  const chapters = pageChapters(nodes);
  const first = chapters.nodes[0];
  const intro = chapters.paged && first?.type === "markdown" && chapters.entries[0].line > first.range.endLine
    ? sourcePreamble(first.markdown) : null;
  return { page, source, ...chapters, intro, blocks: pageBlockAnchors(chapters.nodes, source) };
}

function countComponents(nodes: readonly PageNode[]): number {
  return nodes.reduce((total, node) => (node.type === "component" ? total + 1 + countComponents(node.children) : total), 0);
}

function cssEscape(value: string): string {
  return typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(value) : value.replace(/["\\]/g, "\\$&");
}

/** A breadcrumb step: a button when it can go somewhere, else plain text. */
function CrumbStep({ onClick, children }: { onClick?: () => void; children: ReactNode }) {
  return onClick ? (
    <button type="button" className="lens-page-crumb-step" onClick={onClick}>
      {children}
    </button>
  ) : (
    <span className="lens-page-crumb-step">{children}</span>
  );
}

/**
 * The page owner until the file owner chip is mounted (lane A4): the header's owner,
 * else its author, shown the same way as an owner (mark and name), never as "author".
 */
function FallbackOwnerChip({ name }: { name: string }) {
  return (
    <span className="lens-page-owner" title={`Owner: ${name}`}>
      <Identicon seed={name} className="lens-page-owner-mark" />
      <span className="lens-project-doc-sr-only">Owner: </span>
      {name}
    </span>
  );
}
