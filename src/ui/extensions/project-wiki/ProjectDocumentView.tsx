// One Control Center document as Lens reads it: the header, the rendered
// Markdown with its links, and (for plans) the comment rail beside it.
import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Link as LinkIcon,
  MessageSquare,
  Pin,
  Reply,
  X,
} from "lucide-react";
import { Button } from "@/ui/design/primitives";
import { LoadingPlaceholder } from "@/ui/design/patterns";
import {
  AssistantMarkdown,
  DocumentNoteField,
  type CommentMentionControl,
  MarkdownPathLink,
  ReferenceAnchor,
  ReferenceScope,
  boardIntentCurrent,
  captureBoardIntent,
  referenceFor,
  referenceFromHref,
  useActionColumnScopes,
  useActionColumnsRevision,
  useProjectReferenceScope,
  referenceMark,
  surfaceUserActionError,
  type ProjectDoc,
  type ProjectDocSummary,
  type ProjectPlanComment,
  type ProjectPlanCommentsResult,
} from "@/ui/extensions/host";
import {
  formatDocDate as formatDate,
  planCommentActionId,
  syncPlanCommentActionItem,
} from "./planCommentStore";
import { markdownWithWikiLinks, normalizeWikiTarget, type ProjectWikiKind } from "./projectWikiModel";
import { ProjectDocumentHeader, ProjectDocumentOutline } from "./ProjectDocumentHeader";
import { bodyWithoutTitle, documentOutline } from "./projectDocumentModel";

export type WikiCommentState = {
  result: ProjectPlanCommentsResult | null;
  loading: boolean;
  error: string;
  submitting: string;
};
export type PendingCommentSelection = {
  quote: string;
  quoteOffset: number | null;
  anchor: string;
  top: number;
  left: number;
};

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
}: {
  commentState: WikiCommentState;
  doc: ProjectDoc | null;
  error: string;
  lookup: Map<string, { kind: ProjectWikiKind; doc: ProjectDocSummary }>;
  onCreateComment: (selection: PendingCommentSelection, body: string) => void;
  mentionsFor?: CommentMentionControl | null;
  /** Open a linked document (in its own tab). */
  onFollowWikiLink: (target: string) => void;
  /** Open a ticket (T-24) named in the document, in a tab of its own. */
  onOpenTicket: (alias: string) => void;
  onReplyComment: (commentId: string, body: string) => Promise<boolean> | boolean;
  onResolveComment: (commentId: string) => void;
  projectId: string;
}) {
  const frameRef = useRef<HTMLElement | null>(null);
  const markdownRef = useRef<HTMLDivElement | null>(null);
  // References in this document resolve against ITS project (and its links).
  const referenceScope = useProjectReferenceScope(projectId);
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
  const outline = documentOutline(doc.body);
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
    <ReferenceScope value={referenceScope}>
    <article ref={frameRef} className="lens-project-wiki-doc">
      <header className="lens-project-wiki-doc-header">
        <span className="lens-project-wiki-path">
          {doc.kind}/{doc.slug}.md
        </span>
        <h2>{doc.title}</h2>
        <ProjectDocumentHeader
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
        <ProjectDocumentOutline
          entries={outline}
          onJump={(entry) => {
            const heading = markdownRef.current?.querySelectorAll("h2, h3")[entry.index] ?? null;
            scrollWithinDocument(heading, "start");
          }}
        />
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
              content={markdownWithWikiLinks(bodyWithoutTitle(doc.body, doc.title))}
              referencePathsInCode
              components={{
                a({ href, children, node, title, ...rest }) {
                  void node;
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
              }}
            />
          </div>
        </div>
        {commentsEnabled ? (
          <PlanCommentRail
            mentionsFor={mentionsFor ?? null}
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
            <span>No links</span>
          )}
        </div>
        <span>Updated {formatDate(doc.updated_at)}</span>
      </footer>
    </article>
    </ReferenceScope>
  );
}

function PlanCommentRail({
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
          <DocumentNoteField mentionsFor={mentionsFor}
            className="lens-project-wiki-comment-textarea"
            onAnswer={onChangeDraft}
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
  scrollWithinDocument(range?.startContainer.parentElement ?? null, "center");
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

export function scrollWithinDocument(target: Element | null, block: "start" | "center" = "start") {
  const body = target?.closest(".lens-project-wiki-body");
  if (!target || !(body instanceof HTMLElement)) return;
  const box = target.getBoundingClientRect();
  const offset = box.top - body.getBoundingClientRect().top + body.scrollTop;
  const top = block === "center" ? offset - (body.clientHeight - box.height) / 2 : offset - 8;
  if (typeof body.scrollTo === "function") body.scrollTo({ top: Math.max(0, top), behavior: "smooth" });
  else body.scrollTop = Math.max(0, top);
}

function wikiHrefTarget(href?: string) {
  if (!href?.startsWith("lens-wiki:")) return "";
  return decodeURIComponent(href.slice("lens-wiki:".length));
}

