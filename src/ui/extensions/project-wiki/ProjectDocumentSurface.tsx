// A Control Center document in its own tab (plan, doc or report). Opening
// another document from here, or from the Documents index, adds another tab.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  addProjectPlanComment,
  useDocumentNoteMentions,
  getProjectPlanComments,
  listProjectDocs,
  readProjectDoc,
  replyProjectPlanComment,
  resolveProjectPlanComment,
  surfaceUserActionError,
  useOpenTaskTabOptional,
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
import { PROJECT_WIKI_KINDS, buildWikiDocLookup, sortProjectDocs } from "./projectWikiModel";
import "./project-wiki.css";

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
  return <ProjectDocumentPane documentRef={ref} onTitle={onTitle} onOpenDocument={openDocumentTab} />;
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
}: {
  documentRef: ProjectDocumentRef;
  onTitle?: (title: string) => void;
  onOpenDocument: (ref: ProjectDocumentRef & { title?: string }) => void;
}) {
  const { projectId, kind, slug } = documentRef;
  const [doc, setDoc] = useState<ProjectDoc | null>(null);
  const [docError, setDocError] = useState("");
  const [allDocs, setAllDocs] = useState<Parameters<typeof buildWikiDocLookup>[0]>({ plans: [], docs: [], reports: [] });
  const [commentState, setCommentState] = useState<WikiCommentState>(NO_COMMENTS);

  useEffect(() => {
    if (!projectId || !slug) return;
    let cancelled = false;
    setDoc(null);
    setDocError("");
    readProjectDoc(projectId, kind, slug)
      .then((next) => {
        if (!cancelled) setDoc(next);
      })
      .catch((err) => {
        if (!cancelled) setDocError(errorMessage(err, "Could not load document."));
      });
    return () => {
      cancelled = true;
    };
  }, [kind, projectId, slug]);

  // The other documents, to resolve this one's links.
  useEffect(() => {
    if (!projectId) return;
    let cancelled = false;
    void Promise.all(
      PROJECT_WIKI_KINDS.map((each) =>
        listProjectDocs(projectId, each)
          .then((result) => [each, sortProjectDocs(each, result.docs)] as const)
          .catch(() => [each, []] as const),
      ),
    ).then((entries) => {
      if (!cancelled) setAllDocs(Object.fromEntries(entries) as typeof allDocs);
    });
    return () => {
      cancelled = true;
    };
  }, [projectId]);
  const lookup = useMemo(() => buildWikiDocLookup(allDocs), [allDocs]);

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
        />
      </main>
    </div>
  );
}
