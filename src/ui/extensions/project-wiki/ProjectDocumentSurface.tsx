// A Control Center document in its own tab (plan, doc or report). Opening
// another document from here, or from the Documents index, adds another tab.
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  addProjectPlanComment,
  getProjectPlanComments,
  listProjectDocs,
  readProjectDoc,
  replyProjectPlanComment,
  resolveProjectPlanComment,
  surfaceUserActionError,
  useOpenTaskTab,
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
import { projectDocumentOpenInput, projectDocumentRef } from "./projectDocumentTabs";
import { PROJECT_WIKI_KINDS, buildWikiDocLookup, sortProjectDocs } from "./projectWikiModel";
import "./project-wiki.css";

const NO_COMMENTS: WikiCommentState = { result: null, loading: false, error: "", submitting: "" };

export function ProjectDocumentSurface({ contract, pane }: ExtensionSurfaceRenderProps) {
  const ref = projectDocumentRef(contract.params ?? pane.params);
  const projectId = ref?.projectId ?? "";
  const kind = ref?.kind ?? "plans";
  const slug = ref?.slug ?? "";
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

  // The tab is named by its document.
  const { updateParams } = contract.actions;
  useEffect(() => {
    if (doc?.title && doc.title !== contract.title) updateParams({}, { title: doc.title });
  }, [contract.title, doc?.title, updateParams]);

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

  const applyCommentResult = useCallback(
    (result: ProjectPlanCommentsResult) => {
      setCommentState({ result, loading: false, error: "", submitting: "" });
      writePlanCommentCount(projectId, result.slug, result.open_count);
    },
    [projectId],
  );

  const round = commentState.result?.round ?? null;
  const createPlanComment = useCallback(
    (selection: PendingCommentSelection, body: string) => {
      if (!projectId || !planSlug || !body.trim()) return;
      setCommentState((current) => ({ ...current, submitting: "new", error: "" }));
      void addProjectPlanComment(projectId, "plans", planSlug, {
        quote: selection.quote,
        quote_offset: selection.quoteOffset,
        anchor: selection.anchor,
        body: body.trim(),
        round,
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
    [applyCommentResult, planSlug, projectId, round],
  );

  const replyToPlanComment = useCallback(
    async (commentId: string, body: string): Promise<boolean> => {
      if (!projectId || !planSlug || !body.trim()) return false;
      setCommentState((current) => ({ ...current, submitting: commentId, error: "" }));
      try {
        const result = await replyProjectPlanComment(projectId, "plans", planSlug, commentId, {
          body: body.trim(),
          round,
        });
        applyCommentResult(result);
        return true;
      } catch (err) {
        surfaceUserActionError(err, {
          action: "comment.reply",
          area: "project-wiki",
          details: { comment_id: commentId, project_id: projectId, slug: planSlug },
          message: "Could not reply to comment.",
          setError: (message) => {
            setCommentState((current) => ({ ...current, submitting: "", error: message }));
          },
        });
        return false;
      }
    },
    [applyCommentResult, planSlug, projectId, round],
  );

  const resolvePlanComment = useCallback(
    (commentId: string) => {
      if (!projectId || !planSlug) return;
      setCommentState((current) => ({ ...current, submitting: commentId, error: "" }));
      void resolveProjectPlanComment(projectId, "plans", planSlug, commentId, true, round)
        .then(applyCommentResult)
        .catch((err) => {
          setCommentState((current) => ({
            ...current,
            submitting: "",
            error: errorMessage(err, "Could not resolve comment."),
          }));
        });
    },
    [applyCommentResult, planSlug, projectId, round],
  );

  const layout = contract.capabilities.layout;
  const followWikiLink = useCallback(
    (target: string) => {
      const match = lookup.get(target);
      if (!match || !layout.available) return;
      layout.openSurface(
        projectDocumentOpenInput({ projectId, kind: match.kind, slug: match.doc.slug, title: match.doc.title }),
      );
    },
    [layout, lookup, projectId],
  );

  const openTaskTab = useOpenTaskTab();
  const openTicket = useCallback(
    (alias: string) => {
      try {
        // A ticket link opens over the window (Owner: "Modal overlay"); else the rail.
        if (!openReferenceOverlay({ kind: "ticket", alias })) openTaskTab(alias);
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

  if (!ref) {
    return <div className="lens-project-wiki lens-project-wiki-empty">This document is no longer available.</div>;
  }
  return (
    <div className="lens-project-wiki lens-project-document">
      <main className="lens-project-wiki-body">
        <ProjectDocumentView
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
