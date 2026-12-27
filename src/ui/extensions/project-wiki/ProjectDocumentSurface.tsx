import { ProjectThemeScope } from "../projects-dashboard/ProjectThemeScope";
import { useThemeScopeProps } from "@/ui/design/ThemeScope";
// A Control Center document in its own tab (plan, doc or report). Opening
// another document from here, or from the Documents index, adds another tab.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { LENS_PROJECTS_REFRESH_EVENT } from "@/lib/protocol";
import { missedEvents } from "@/runtime/lanes/laneChannel";
import {
  addProjectPlanComment,
  useDocumentNoteMentions,
  getProjectPlanComments,
  readProjectDoc,
  replyProjectPlanComment,
  resolveProjectPlanComment,
  surfaceUserActionError,
  useOpenTaskTabOptional,
  writeProjectDoc,
  openReferenceOverlay,
  type ExtensionSurfaceRenderProps,
  type ProjectDoc,
  type ProjectPlanCommentsResult,
} from "@/ui/extensions/host";
import { errorMessage, writePlanCommentCount } from "./planCommentStore";
import {
  ProjectDocumentView,
  type DocumentReaderLocation,
  type PendingCommentSelection,
  type WikiCommentState,
} from "./ProjectDocumentView";
import { projectDocumentOpenInput, projectDocumentRef, type ProjectDocumentRef } from "./projectDocumentTabs";
import { buildWikiDocLookup } from "./projectWikiModel";
import { useProjectNerveIndex } from "./nerveIndex";
import type { ProjectPageWriter } from "./ProjectPageSource";
import { InstalledPageComponents } from "./pageComponents/installed";
import { PageDraftsProvider } from "./pageDrafts";
import "./project-wiki.css";
import "./nerve-home.css";
import "./page.css";
import "./components.css";

/**
 * Save in Edit (C-048): the backend writes only when the file still has the
 * hash it had when it was opened, and refuses with page_changed or
 * page_missing otherwise. No race window between a check and the write.
 */
export const guardedWritePage: ProjectPageWriter = (input) =>
  writeProjectDoc(input.projectId, input.kind, input.slug, input.content, {
    expected_sha256: input.expectedSha256,
  });

const NO_COMMENTS: WikiCommentState = { result: null, loading: false, error: "", submitting: "" };

export type PersistedDocumentReader = Readonly<{
  projectId: string;
  kind: ProjectDocumentRef["kind"];
  slug: string;
  sectioned?: boolean;
  chapterId?: string | null;
}>;

const READER_KINDS: readonly ProjectDocumentRef["kind"][] = ["plans", "docs", "reports"];

export function readPersistedDocumentReader(
  raw: unknown,
  match: ProjectDocumentRef | null,
): DocumentReaderLocation | null {
  if (!match || !raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (
    record.projectId !== match.projectId ||
    record.kind !== match.kind ||
    record.slug !== match.slug ||
    !READER_KINDS.includes(record.kind as ProjectDocumentRef["kind"])
  ) {
    return null;
  }
  const sectioned = typeof record.sectioned === "boolean" ? record.sectioned : undefined;
  const chapterId =
    typeof record.chapterId === "string" && record.chapterId.trim()
      ? record.chapterId.trim()
      : null;
  if (sectioned === undefined && chapterId === null) return null;
  return { ...(sectioned !== undefined ? { sectioned } : {}), chapterId };
}

export function isMissingProjectDocError(error: unknown): boolean {
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : String(error ?? "");
  return /\b(?:project document not found|document not found|page_missing|no such file)\b/i.test(message);
}

export function ProjectDocumentSurface({ contract, pane }: ExtensionSurfaceRenderProps) {
  const ref = projectDocumentRef(contract.params ?? pane.params);
  const instanceState = contract.instanceState;
  const [savedReader, setSavedReader] = useState<PersistedDocumentReader | null>(() => {
    const raw = instanceState?.snapshot.documentReader;
    if (!ref || !raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const matched = readPersistedDocumentReader(raw, ref);
    if (!matched) return null;
    return {
      projectId: ref.projectId,
      kind: ref.kind,
      slug: ref.slug,
      ...(matched.sectioned !== undefined ? { sectioned: matched.sectioned } : {}),
      chapterId: matched.chapterId ?? null,
    };
  });
  const initialReaderLocation = useMemo(
    () => readPersistedDocumentReader(savedReader, ref),
    [ref, savedReader],
  );
  const handleReaderLocationChange = useCallback(
    (location: { sectioned: boolean; chapterId: string | null }) => {
      if (!ref) return;
      const next: PersistedDocumentReader = {
        projectId: ref.projectId,
        kind: ref.kind,
        slug: ref.slug,
        sectioned: location.sectioned,
        chapterId: location.chapterId,
      };
      setSavedReader(next);
      if (instanceState) {
        const previous = instanceState.snapshot.documentReader ?? null;
        if (JSON.stringify(previous) !== JSON.stringify(next)) {
          instanceState.patch({ documentReader: next });
        }
      }
    },
    [instanceState, ref],
  );
  // The tab is named by its document.
  const { updateParams } = contract.actions;
  const onTitle = useCallback(
    (title: string) => {
      if (title !== contract.title) updateParams({}, { title });
    },
    [contract.title, updateParams],
  );
  const layout = contract.capabilities.layout;
  const openDocumentTab = useCallback(
    (next: ProjectDocumentRef & { title?: string }) => {
      if (!layout.available) return;
      layout.openSurface(projectDocumentOpenInput(next));
    },
    [layout],
  );
  const onRedirected = useCallback(
    (next: ProjectDocumentRef & { title?: string }) => {
      setSavedReader((previous) => {
        if (!previous || previous.projectId !== next.projectId) return previous;
        const updated: PersistedDocumentReader = {
          ...previous,
          kind: next.kind,
          slug: next.slug,
        };
        if (instanceState) {
          instanceState.patch({ documentReader: updated });
        }
        return updated;
      });
      updateParams(
        { projectId: next.projectId, kind: next.kind, slug: next.slug },
        next.title ? { title: next.title } : undefined,
      );
    },
    [instanceState, updateParams],
  );
  const onMissingDocument = useCallback(() => {
    setSavedReader(null);
    if (instanceState && instanceState.snapshot.documentReader != null) {
      instanceState.patch({ documentReader: null });
    }
  }, [instanceState]);
  if (!ref) {
    return <div className="lens-project-wiki lens-project-wiki-empty">This document is no longer available.</div>;
  }
  return (
    <ProjectThemeScope projectId={ref.projectId} tab="nerve">
      <PageDraftsProvider>
        <ProjectDocumentPane
          documentRef={ref}
          onTitle={onTitle}
          onOpenDocument={openDocumentTab}
          onRedirected={onRedirected}
          initialReaderLocation={initialReaderLocation}
          onReaderLocationChange={handleReaderLocationChange}
          onMissingDocument={onMissingDocument}
        />
      </PageDraftsProvider>
    </ProjectThemeScope>
  );
}

/**
 * One project document (plan, doc or report) with its comments: its own tab
 * (project-document) and the Nerve Center tab's page view. The host decides
 * where a linked document opens.
 */
export function ProjectDocumentPane({
  documentRef,
  onTitle,
  onOpenDocument,
  onRedirected,
  projectName,
  onOpenNerveHome,
  onOpenSection,
  onOpenInOwnTab,
  pageWriter = guardedWritePage,
  initialReaderLocation,
  onReaderLocationChange,
  onMissingDocument,
  onDocLoaded,
}: {
  documentRef: ProjectDocumentRef;
  onTitle?: (title: string) => void;
  onOpenDocument: (ref: ProjectDocumentRef & { title?: string }) => void;
  /** Called when reading an old slug followed a server redirect to the canonical page. */
  onRedirected?: (ref: ProjectDocumentRef & { title?: string }) => void;
  /** Breadcrumb: the project's name ("<Project> Nerve Center"). */
  projectName?: string;
  /** Breadcrumb: back to the Nerve Center home (the Nerve Center tab passes it). */
  onOpenNerveHome?: () => void;
  /** Breadcrumb: open a section of the Nerve Center. */
  onOpenSection?: (sectionId: string) => void;
  /** The header's "Open in its own tab" (the Nerve Center tab passes it). */
  onOpenInOwnTab?: () => void;
  /** Saves a page in Edit; the backend's guarded write unless a caller passes its own. */
  pageWriter?: ProjectPageWriter;
  /** Restored reader mode + section id for this document. */
  initialReaderLocation?: DocumentReaderLocation | null;
  /** Called whenever the user changes reading mode or active section. */
  onReaderLocationChange?: (location: { sectioned: boolean; chapterId: string | null }) => void;
  /** Called when initial read fails because the document no longer exists. */
  onMissingDocument?: (ref: ProjectDocumentRef) => void;
  /** Called when a document finishes loading cleanly. */
  onDocLoaded?: (ref: ProjectDocumentRef) => void;
}) {
  const { projectId, kind, slug } = documentRef;
  const [doc, setDoc] = useState<ProjectDoc | null>(null);
  const [docError, setDocError] = useState("");
  const [commentState, setCommentState] = useState<WikiCommentState>(NO_COMMENTS);
  const [readCount, setReadCount] = useState(0);
  const [externalChangeAuthor, setExternalChangeAuthor] = useState<string | null>(null);

  // The page the pane holds now. Reading ANOTHER page clears the view while it
  // loads; reading the same page again (a refused save's newer version, the page
  // comments' file watcher) keeps it mounted, so open comment and Edit drafts
  // survive, and swaps in the new source when it arrives.
  const loadedPage = useRef("");
  const loadedSha256 = useRef("");
  const handleRedirectRef = useRef(onRedirected ?? onOpenDocument);
  handleRedirectRef.current = onRedirected ?? onOpenDocument;
  const handleMissingRef = useRef(onMissingDocument);
  handleMissingRef.current = onMissingDocument;
  const handleLoadedRef = useRef(onDocLoaded);
  handleLoadedRef.current = onDocLoaded;
  useEffect(() => {
    if (!projectId || !slug) return;
    let cancelled = false;
    const target = `${projectId}\u0000${kind}\u0000${slug}`;
    const samePage = loadedPage.current === target;
    if (!samePage) {
      loadedPage.current = "";
      loadedSha256.current = "";
      setExternalChangeAuthor(null);
      setDoc(null);
      setDocError("");
    }
    readProjectDoc(projectId, kind, slug)
      .then((next) => {
        if (cancelled) return;
        const redirected =
          next.project_id === projectId &&
          next.redirected_from === slug &&
          (next.slug !== slug || next.kind !== kind);
        if (next.project_id !== projectId || (!redirected && (next.kind !== kind || next.slug !== slug))) {
          throw new Error("Received a different page. Reopen the page to try again.");
        }
        loadedPage.current = `${next.project_id}\u0000${next.kind}\u0000${next.slug}`;
        loadedSha256.current = next.sha256 ?? "";
        setDoc(next);
        setDocError("");
        handleLoadedRef.current?.({
          projectId: next.project_id,
          kind: next.kind as ProjectDocumentRef["kind"],
          slug: next.slug,
        });
        if (redirected) {
          handleRedirectRef.current({
            projectId: next.project_id,
            kind: next.kind as ProjectDocumentRef["kind"],
            slug: next.slug,
            title: next.title,
          });
        }
      })
      .catch((err) => {
        if (cancelled) return;
        if (samePage) {
          // The page shown stays; the failed refresh is reported, not swapped in.
          surfaceUserActionError(err, {
            action: "project-doc.refresh",
            area: "project-wiki",
            details: { project_id: projectId, kind, slug },
            message: "Could not read the newer version of this page.",
          });
          return;
        }
        setDocError(errorMessage(err, "Could not load document."));
        if (isMissingProjectDocError(err)) {
          handleMissingRef.current?.({ projectId, kind, slug });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [kind, projectId, slug, readCount]);

  // Refresh the open page when the backend announces a live save or rename.
  // Because `samePage` stays true, open Edit drafts stay mounted and receive
  // the concurrent-change notice instead of losing work.
  useEffect(() => {
    if (!projectId || !slug || typeof window === "undefined") return undefined;
    const onProjectChanged = (event: Event) => {
      const detail = (event as CustomEvent<Record<string, unknown>>).detail;
      if (!detail || typeof detail !== "object") return;
      if (missedEvents(detail)) {
        setReadCount((count) => count + 1);
        return;
      }
      const eventProjectId = detail.id ?? detail.project_id;
      if (eventProjectId !== projectId) return;
      const eventKind = detail.doc_kind ?? detail.kind;
      if (eventKind && eventKind !== kind) return;
      const matchesPage = detail.slug === slug || detail.renamed_from === slug;
      if (!matchesPage) return;
      const nextSha = typeof detail.sha256 === "string" ? detail.sha256 : "";
      if (nextSha && nextSha === loadedSha256.current && detail.renamed_from !== slug) return;
      if (typeof detail.author === "string" && detail.author.trim()) {
        setExternalChangeAuthor(detail.author.trim());
      }
      setReadCount((count) => count + 1);
    };
    window.addEventListener(LENS_PROJECTS_REFRESH_EVENT, onProjectChanged);
    return () => window.removeEventListener(LENS_PROJECTS_REFRESH_EVENT, onProjectChanged);
  }, [kind, projectId, slug]);

  // Direct opens of plain pages need no directory scans. For links, use
  // the same project-scoped index the rail and the library already own.
  const linked = doc && (doc.wikilinks?.length || doc.depends_on?.length || doc.related?.length ||
    doc.content?.includes("[[") || doc.content?.includes("lens-wiki:"));
  const index = useProjectNerveIndex(linked ? projectId : null);
  const lookup = useMemo(() => {
    const all: Parameters<typeof buildWikiDocLookup>[0] = { plans: [], docs: [], reports: [] };
    for (const { kind: group, docs } of index.kinds) if (docs) all[group] = [...docs];
    return buildWikiDocLookup(all);
  }, [index]);

  useEffect(() => {
    if (doc?.title) onTitle?.(doc.title);
  }, [doc?.title, onTitle]);

  const planSlug = kind === "plans" ? slug : "";
  useEffect(() => {
    if (!projectId || !planSlug) {
      setCommentState(NO_COMMENTS);
      return;
    }
    let cancelled = false;
    setCommentState({ ...NO_COMMENTS, loading: true });
    getProjectPlanComments(projectId, "plans", planSlug)
      .then((result) => {
        if (cancelled) return;
        setCommentState({ result, loading: false, error: "", submitting: "" });
        writePlanCommentCount(projectId, planSlug, result.open_count);
      })
      .catch((err) => {
        if (cancelled) return;
        setCommentState({ ...NO_COMMENTS, error: errorMessage(err, "Could not load plan comments.") });
      });
    return () => {
      cancelled = true;
    };
  }, [planSlug, projectId]);

  // The document the pane shows NOW: a reply or resolve that settles after
  // the pane moved to another document must not land on it (the same pane is
  // reused when its document changes).
  const shownDocument = useRef({ projectId, planSlug });
  shownDocument.current = { projectId, planSlug };
  const applyCommentResult = useCallback(
    (result: ProjectPlanCommentsResult) => {
      // The stored count is the result's own plan; the pane shows it only if
      // it is still the pane's document.
      writePlanCommentCount(result.project_id || projectId, result.slug, result.open_count);
      const shown = shownDocument.current;
      if (result.slug !== shown.planSlug || (result.project_id && result.project_id !== shown.projectId)) return;
      setCommentState({ result, loading: false, error: "", submitting: "" });
    },
    [projectId],
  );

  const round = commentState.result?.round ?? null;
  const { control, capture } = useDocumentNoteMentions(kind === "plans" ? projectId : null);
  const notifyAfterSave = useCallback((body: string) => {
    const dispatch = capture(body.trim());
    return () => void dispatch().then(error => {
      if (error && shownDocument.current.planSlug === planSlug && shownDocument.current.projectId === projectId) {
        setCommentState(current => ({ ...current, error: "Comment saved. " + error }));
      }
    });
  }, [capture, projectId, planSlug]);
  const createPlanComment = useCallback(
    async (selection: PendingCommentSelection, body: string): Promise<boolean> => {
      if (!projectId || !planSlug || !body.trim()) return false;
      setCommentState((current) => ({ ...current, submitting: "new", error: "" }));
      const notify = notifyAfterSave(body);
      try {
        const result = await addProjectPlanComment(projectId, "plans", planSlug, {
          quote: selection.quote,
          quote_offset: selection.quoteOffset,
          anchor: selection.anchor,
          body: body.trim(),
          round,
        });
        applyCommentResult(result);
        notify();
        return true;
      } catch (err) {
        if (shownDocument.current.planSlug === planSlug && shownDocument.current.projectId === projectId) {
          setCommentState((current) => ({
            ...current,
            submitting: "",
            error: errorMessage(err, "Could not create comment."),
          }));
        }
        return false;
      }
    },
    [applyCommentResult, planSlug, projectId, round, notifyAfterSave],
  );

  const replyToPlanComment = useCallback(
    async (commentId: string, body: string): Promise<boolean> => {
      if (!projectId || !planSlug || !body.trim()) return false;
      setCommentState((current) => ({ ...current, submitting: commentId, error: "" }));
      try {
        const notify = notifyAfterSave(body);
        const result = await replyProjectPlanComment(projectId, "plans", planSlug, commentId, {
          body: body.trim(),
          round,
        });
        applyCommentResult(result);
        notify();
        return true;
      } catch (err) {
        surfaceUserActionError(err, {
          action: "comment.reply",
          area: "project-wiki",
          details: { comment_id: commentId, project_id: projectId, slug: planSlug },
          message: "Could not reply to comment.",
          setError: (message) => {
            if (shownDocument.current.planSlug !== planSlug) return;
            setCommentState((current) => ({ ...current, submitting: "", error: message }));
          },
        });
        return false;
      }
    },
    [applyCommentResult, planSlug, projectId, round, notifyAfterSave],
  );

  const resolvePlanComment = useCallback(
    (commentId: string) => {
      if (!projectId || !planSlug) return;
      setCommentState((current) => ({ ...current, submitting: commentId, error: "" }));
      void resolveProjectPlanComment(projectId, "plans", planSlug, commentId, true, round)
        .then(applyCommentResult)
        .catch((err) => {
          if (shownDocument.current.planSlug !== planSlug) return;
          setCommentState((current) => ({
            ...current,
            submitting: "",
            error: errorMessage(err, "Could not resolve comment."),
          }));
        });
    },
    [applyCommentResult, planSlug, projectId, round],
  );

  const followWikiLink = useCallback(
    (target: string) => {
      const match = lookup.get(target);
      if (!match) return;
      onOpenDocument({ projectId, kind: match.kind, slug: match.doc.slug, title: match.doc.title });
    },
    [lookup, onOpenDocument, projectId],
  );

  // Optional: the Nerve Center tab can render outside a layout (tests, embeds).
  const openTaskTab = useOpenTaskTabOptional();
  const openTicket = useCallback(
    (alias: string) => {
      try {
        // A ticket link opens over the window (Operator: "Modal overlay"); else the rail.
        if (!openReferenceOverlay({ kind: "ticket", alias })) openTaskTab?.(alias);
      } catch (err) {
        surfaceUserActionError(err, {
          action: "reference.open-ticket",
          area: "project-wiki",
          details: { ref: alias, project_id: projectId },
          message: `Could not open ${alias}.`,
        });
      }
    },
    [openTaskTab, projectId],
  );

  return (
    <div {...useThemeScopeProps()} className="lens-project-wiki lens-project-document">
      <main className="lens-project-wiki-body">
        <InstalledPageComponents>
        <ProjectDocumentView
          mentionsFor={control}
          commentState={commentState}
          doc={doc}
          error={docError}
          lookup={lookup}
          onCreateComment={createPlanComment}
          onFollowWikiLink={followWikiLink}
          onOpenTicket={openTicket}
          onReplyComment={replyToPlanComment}
          onResolveComment={resolvePlanComment}
          projectId={projectId}
          projectName={projectName}
          onOpenNerveHome={onOpenNerveHome}
          onOpenSection={onOpenSection}
          onOpenInOwnTab={onOpenInOwnTab}
          pageWriter={pageWriter}
          externalChangeAuthor={externalChangeAuthor}
          initialReaderLocation={initialReaderLocation}
          onReaderLocationChange={onReaderLocationChange}
          onDocSaved={(saved) => {
            loadedSha256.current = saved.sha256 ?? "";
            setExternalChangeAuthor(null);
            setDoc(saved);
          }}
          onReload={() => {
            setExternalChangeAuthor(null);
            setReadCount((count) => count + 1);
          }}
        />
        </InstalledPageComponents>
      </main>
    </div>
  );
}
