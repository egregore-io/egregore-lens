// A Control Center document in its own tab (plan, doc or report). Opening
// another document from here, or from the Documents index, adds another tab.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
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
  type PendingCommentSelection,
  type WikiCommentState,
} from "./ProjectDocumentView";
import { projectDocumentOpenInput, projectDocumentRef, type ProjectDocumentRef } from "./projectDocumentTabs";
import { buildWikiDocLookup } from "./projectWikiModel";
import { useProjectNerveIndex } from "./nerveIndex";
import type { ProjectPageWriter } from "./ProjectPageSource";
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

export function ProjectDocumentSurface({ contract, pane }: ExtensionSurfaceRenderProps) {
  const ref = projectDocumentRef(contract.params ?? pane.params);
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
  if (!ref) {
    return <div className="lens-project-wiki lens-project-wiki-empty">This document is no longer available.</div>;
  }
  return (
    <PageDraftsProvider>
      <ProjectDocumentPane documentRef={ref} onTitle={onTitle} onOpenDocument={openDocumentTab} />
    </PageDraftsProvider>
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
  projectName,
  onOpenNerveHome,
  onOpenSection,
  onOpenInOwnTab,
  pageWriter = guardedWritePage,
}: {
  documentRef: ProjectDocumentRef;
  onTitle?: (title: string) => void;
  onOpenDocument: (ref: ProjectDocumentRef & { title?: string }) => void;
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
}) {
  const { projectId, kind, slug } = documentRef;
  const [doc, setDoc] = useState<ProjectDoc | null>(null);
  const [docError, setDocError] = useState("");
  const [commentState, setCommentState] = useState<WikiCommentState>(NO_COMMENTS);
  const [readCount, setReadCount] = useState(0);

  // The page the pane holds now. Reading ANOTHER page clears the view while it
  // loads; reading the same page again (a refused save's newer version, the page
  // comments' file watcher) keeps it mounted, so open comment and Edit drafts
  // survive, and swaps in the new source when it arrives.
  const loadedPage = useRef("");
  useEffect(() => {
    if (!projectId || !slug) return;
    let cancelled = false;
    const target = `${projectId}\u0000${kind}\u0000${slug}`;
    const samePage = loadedPage.current === target;
    if (!samePage) {
      loadedPage.current = "";
      setDoc(null);
      setDocError("");
    }
    readProjectDoc(projectId, kind, slug)
      .then((next) => {
        if (cancelled) return;
        if (next.project_id !== projectId || next.kind !== kind || next.slug !== slug) {
          throw new Error("Received a different page. Reopen the page to try again.");
        }
        loadedPage.current = target;
        setDoc(next);
        setDocError("");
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
      });
    return () => {
      cancelled = true;
    };
  }, [kind, projectId, slug, readCount]);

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
    setCommentState((current) => ({ ...current, loading: true, error: "" }));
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
    (selection: PendingCommentSelection, body: string) => {
      if (!projectId || !planSlug || !body.trim()) return;
      setCommentState((current) => ({ ...current, submitting: "new", error: "" }));
      const notify = notifyAfterSave(body);
      void addProjectPlanComment(projectId, "plans", planSlug, {
        quote: selection.quote,
        quote_offset: selection.quoteOffset,
        anchor: selection.anchor,
        body: body.trim(),
        round,
      })
        .then(result => { applyCommentResult(result); notify(); })
        .catch((err) => {
          if (shownDocument.current.planSlug !== planSlug) return;
          setCommentState((current) => ({
            ...current,
            submitting: "",
            error: errorMessage(err, "Could not create comment."),
          }));
        });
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
        // A ticket link opens over the window (Owner: "Modal overlay"); else the rail.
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
    <div className="lens-project-wiki lens-project-document">
      <main className="lens-project-wiki-body">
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
          onDocSaved={setDoc}
          onReload={() => setReadCount((count) => count + 1)}
        />
      </main>
    </div>
  );
}
