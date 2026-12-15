// The file reader's comment panel, beside the document: the threads of one
// rendered section (or one highlight) through the shared CommentThreads
// component, plus a line for each comment whose text moved on. Delivery is
// the host's.
import "./file-comments.css";
import "../explorer/review/ReviewLayer.css";
import { isOpaqueAgentId } from "@/lib/humanLabels";
import { usePhoneLayout } from "@/ui/design/utils/phonePeek";
import { ReviewRailHeader, useNotesPlacement, type ReviewStatusFilter } from "../explorer/review/ReviewNotesRail";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Code2,
  FileText,
  Heading,
  History,
  Image as ImageIcon,
  List,
  PencilLine,
  Quote,
  Sigma,
  Table2,
  TriangleAlert,
  type LucideIcon,
} from "lucide-react";
import { IconButton } from "@/ui/design/primitives";
import type { CommentDelivery } from "@/ports/comments/CommentDeliveryPort";
import type {
  CommentCursor,
  CommentFilePlacement,
  CommentSubjectInput,
  CommentThreadView,
  CommentsPort,
} from "@/ports/comments/CommentsPort";
import { CommentThreads } from "./CommentThreads";
import { CODE_LINE_REFUSALS, codeLineRefusal } from "./codeLineComments";
import {
  detachedListItem,
  blockKey,
  blockName,
  lineLabel,
  threadInBlock,
  type FileCommentFocus,
  type SourceBlock,
} from "./fileComments";
import type { FileCommentMark } from "./useFileComments";

function threadRefNumber(alias: string): number | null {
  const match = /^TH-([1-9]\d*)$/.exec(alias);
  return match ? Number(match[1]) : null;
}

const BLOCK_ICONS: Partial<Record<SourceBlock["kind"], LucideIcon>> = {
  heading: Heading,
  list: List,
  list_item: List,
  table: Table2,
  code: Code2,
  image: ImageIcon,
  blockquote: Quote,
  math: Sigma,
};

export type FileCommentPanelProps = {
  focus: Extract<FileCommentFocus, { kind: "place" }>;
  marks: readonly FileCommentMark[];
  port?: CommentsPort | null;
  delivery?: CommentDelivery | null;
  /**
   * The project a new thread is about when no linked folder holds the file
   * (the host's active project, whose agents `delivery` offers).
   */
  projectId?: string | null;
  /** The saved file's text: an exact placement is checked against it before a new thread. */
  contents?: string | null;
  contentHash?: string | null;
  /** The saved file was read cut short (its last line is incomplete). */
  truncated?: boolean;
  /**
   * The viewer's refusal now (what it shows is not the saved file): a new
   * thread on exact lines waits, even in a panel opened before.
   */
  sourceBlocked?: string | null;
  /**
   * A fresh read of the saved file (the exact lines are checked against it
   * when a new comment is saved, not against what was shown); null or a
   * failure is unreadable.
   */
  readSaved?: () => Promise<{ contents: string; truncated: boolean; contentHash?: string | null } | null>;
  operatorName?: string | null;
  onClose: () => void;
  /** Open another view of this file's comments (its change log entry). */
  onFocus: (focus: FileCommentFocus) => void;
};

function samePlacement(a: CommentFilePlacement, b: CommentFilePlacement): boolean {
  return a.startLine === b.startLine && a.endLine === b.endLine && a.block === b.block
    && a.contentHash === b.contentHash && a.anchor === b.anchor && (a.quote ?? "") === (b.quote ?? "");
}

/**
 * A rendered placement's identity still holds: proved, on the document
 * shown, still kept (and proved) by this reader's visit, under the comments
 * owner the visit began with. No identity: nothing to hold.
 */
function held(
  focus: FileCommentPanelProps["focus"],
  shown: string | null | undefined,
  port: CommentsPort | null | undefined,
): boolean {
  const { choice, choices } = focus;
  if (!choice) return true;
  if (!choice.proved || (typeof shown === "string" && choice.provedOn !== shown)) return false;
  const kept = choices?.choices.get(choice.id);
  if (!choices || !kept || kept.lost || !kept.proved) return false;
  return choices.owner === undefined || choices.owner === (port ?? null);
}

/** The placement's first and last lines are rows of one rendered table (by its source lines). */
function rowsOfOneTable(blocks: readonly SourceBlock[], placement: CommentFilePlacement): boolean {
  const first = blocks.find((entry) => entry.row && entry.start === placement.startLine);
  const last = blocks.find((entry) => entry.row && entry.start === placement.endLine);
  return Boolean(first?.table && last?.table && first.table.start === last.table.start && first.table.end === last.table.end);
}

export function FileCommentPanel({
  focus,
  marks,
  port,
  delivery,
  projectId,
  contents,
  contentHash,
  truncated,
  sourceBlocked,
  readSaved,
  operatorName,
  onClose,
  onFocus,
}: FileCommentPanelProps) {
  const { block, blocks, placement, path, threadAlias } = focus;
  const subject = useMemo<CommentSubjectInput>(
    () => (projectId ? { kind: "file", path, placement, projectId } : { kind: "file", path, placement }),
    [path, placement, projectId],
  );
  // The thread it was opened on is shown by its identity, wherever its
  // comment sits now. Exact lines show the threads that start in them, and
  // only those; a rendered block shows the threads whose section it is.
  const opened = focus.threadAliases;
  const inBlock = useCallback(
    (thread: CommentThreadView) => {
      // Opened on a set of threads: exactly that set, by identity.
      if (opened?.length) return opened.includes(thread.alias) && (thread.alias === threadAlias || !detachedListItem(thread.location, contentHash));
      if (thread.alias === threadAlias) return true;
      // The rendered document groups by section, also for exact table rows.
      if (!focus.exact || focus.rendered) return threadInBlock(thread, block, blocks, contentHash);
      const location = thread.location;
      return Boolean(location && !detachedListItem(location, contentHash) && location.path === path && location.startLine >= block.start && location.startLine <= block.end);
    },
    [block, blocks, contentHash, focus.exact, focus.rendered, opened, path, threadAlias],
  );
  // For an explicit finite alias set (`opened`), only keep paging when an
  // unloaded alias can still be reached below the exclusive backend cursor
  // (`ref_number < olderCursor`). For normal section views, `useCommentThreads`
  // probes the live store authoritatively instead of relying on margin marks.
  const hasOlderBlockThreads = useMemo(
    () => (opened?.length
      ? (loaded: readonly CommentThreadView[], olderCursor: CommentCursor): boolean => {
          if (olderCursor === null) return false;
          const loadedAliases = new Set(loaded.map((thread) => thread.alias));
          return opened.some((alias) => {
            if (loadedAliases.has(alias)) return false;
            const refNum = threadRefNumber(alias);
            return refNum === null || refNum < olderCursor;
          });
        }
      : undefined),
    [opened],
  );
  // A placement whose identity a refresh could not prove (rendered view), or
  // was proved on another document than the one shown now (a change while the
  // margin was away), or rendered rows that are no longer a complete run of
  // one table's rows, wait for the person to choose again.
  const unproved = held(focus, contents, port) ? null : CODE_LINE_REFUSALS.changed;
  // Another comments owner (a new port) ends this visit's proof: this
  // reader's picks are retired, and only a new pick holds again.
  const [, retired] = useState(0);
  useEffect(() => {
    const store = focus.choices;
    if (!store) return;
    const owner = port ?? null;
    if (store.owner === undefined) {
      store.owner = owner;
    } else if (store.owner !== owner) {
      store.choices.clear();
      store.provedOn = null;
      store.owner = owner;
      retired((count) => count + 1);
    }
  }, [focus.choices, port]);
  const notRows = focus.rendered && !rowsOfOneTable(blocks, placement) ? CODE_LINE_REFUSALS.changed : null;
  const originalOnly = focus.originalOnly;
  const itemRefusal = originalOnly
    ? "Choose an item in the complete, current saved file to start a new discussion."
    : null;
  const newThreadBlocked = itemRefusal || unproved || (focus.exact
    ? sourceBlocked || notRows || (typeof contents === "string" ? codeLineRefusal(contents, placement, { truncated }) : null)
    : null);
  // Each action (a new focus object) decides the composer: Comment opens it, Open closes it.
  const composeRequest = useMemo(
    () => (focus.intent ? { create: focus.intent === "create" } : null),
    [focus],
  );
  // What the panel shows now, for a check that outlives the render it began in.
  const latest = useRef({ focus, contents, port, cut: Boolean(truncated) });
  latest.current = { focus, contents, port, cut: Boolean(truncated) };
  // At save: the placement is taken at the click and must still be the same
  // one, still proved, when the check ends; exact lines are checked against
  // a fresh read of the file, which for rendered rows must be the very
  // document shown (whose rendering proved them).
  const checkBeforeNew = useMemo(
    () => ((focus.exact && readSaved) || focus.choice
      ? async () => {
          const taken = latest.current.focus;
          if (!held(taken, latest.current.contents, latest.current.port)) return CODE_LINE_REFUSALS.changed;
          const verifySaved = taken.exact || (taken.placement.block === "list_item" && Boolean(readSaved));
          let saved: { contents: string; truncated: boolean; contentHash?: string | null } | null = null;
          if (verifySaved) {
            if (!readSaved) return CODE_LINE_REFUSALS.unreadable;
            try {
              saved = await readSaved();
            } catch {
              saved = null;
            }
          }
          const now = latest.current;
          const same = now.focus.choice?.id === taken.choice?.id && held(now.focus, now.contents, now.port)
            && samePlacement(now.focus.placement, taken.placement);
          if (!same) return CODE_LINE_REFUSALS.changed;
          if (!verifySaved) return null;
          if (!saved) return CODE_LINE_REFUSALS.unreadable;
          if (taken.rendered || taken.placement.block === "list_item") {
            if (saved.contents !== now.contents || saved.truncated !== now.cut) {
              return CODE_LINE_REFUSALS.changed;
            }
            if (taken.placement.contentHash && saved.contentHash && taken.placement.contentHash !== saved.contentHash) {
              return CODE_LINE_REFUSALS.changed;
            }
          }
          if (!taken.exact) return null;
          return codeLineRefusal(saved.contents, taken.placement, { truncated: saved.truncated });
        }
      : undefined),
    [focus.choice, focus.exact, readSaved],
  );
  // A draft, a recipient choice and an open composer belong to the placement
  // itself: its identity when it has one (rendered view), else its section,
  // its own lines and words.
  const section = block.row ? "row:" : block.inner ? "table:" : block.part ? "part:" : "";
  const ownLines = placement.startLine !== block.start || placement.endLine !== block.end
    ? `@${placement.startLine}-${placement.endLine}`
    : "";
  const scope = originalOnly ? `original:${threadAlias}` : focus.choice
    ? `choice:${focus.choice.id}`
    : `${section}${blockKey(block)}${ownLines}${placement.quote ? `#${placement.quote}` : ""}`;
  const moved = marks.filter((mark) => inBlock(mark.thread) && (originalOnly || mark.thread.location?.state !== "placed"));
  const Icon = BLOCK_ICONS[block.kind] ?? FileText;
  const lines = lineLabel(placement.startLine, placement.endLine);
  const kind = blockName(block.kind);
  const rawOwner = delivery?.targets.find(t => t.linkId === delivery.ownerLinkId)?.label
    || delivery?.rosterTargets?.find(t => t.recipient.targetId === delivery.ownerId)?.label
    || delivery?.ownerLabel
    || delivery?.ownerId;
  const owner = rawOwner && isOpaqueAgentId(rawOwner) ? "Assigned owner" : rawOwner;
  const excerpt = placement.quote || (!originalOnly ? placement.anchor : "");
  return (
    <FileNotesRail marks={marks} operatorName={operatorName} onClose={onClose}
      onSelect={alias => onFocus({ kind: "thread", path, threadAlias: alias })}>
      <div className="file-note-card">
        <header className="lens-file-comment-panel-head">
          {/* The section's kind is its icon; the word is the icon's hover and spoken text. */}
          <span className="lens-file-comment-panel-icon" role="img" aria-label={kind} title={kind}>
            <Icon aria-hidden="true" />
          </span>
          <span className="lens-file-comment-panel-lines" title={`${path}, ${lines}`}>{originalOnly ? `Originally ${lines}` : lines}</span>
          {excerpt ? (
            <q className="lens-file-comment-panel-quote" title={excerpt}>{excerpt}</q>
          ) : null}
          <IconButton
            aria-label="Changes to this file"
            title="Changes to this file"
            className="lens-file-comment-panel-close"
            variant="ghost"
            onClick={() => onFocus({ kind: "changes", path })}
          >
            <History aria-hidden="true" />
          </IconButton>
        </header>
        <small className="file-note-owner">{delivery?.loading ? "Checking owner…" :
          owner ? "Owner · " + owner : delivery?.targets.length ? "No owner · @mention an agent to send" : "No owner · Save locally"}</small>
        {moved.map(({ thread }) => {
          const location = thread.location!;
          const drifted = originalOnly || location.state === "drifted";
          const tip = originalOnly ? "This discussion belongs to an earlier file revision." : drifted
            ? "The text this comment was placed on changed or is gone. This is the original text."
            : "The text this comment was placed on was edited. This is the original text.";
          const StateIcon = drifted ? TriangleAlert : PencilLine;
          return (
            <div key={thread.id} className="lens-file-comment-drift" data-state={drifted ? "drifted" : location.state} title={tip}>
              <span className="lens-file-comment-drift-head">
                <StateIcon aria-hidden="true" />
                <span>{thread.alias}</span>
                <span className="lens-file-comment-drift-word">{drifted ? "Outdated" : "Edited"}</span>
                {location.changeAlias ? (
                  <button
                    type="button"
                    className="lens-file-comment-chip"
                    aria-label={`Show change ${location.changeAlias}`}
                    onClick={() => onFocus({ kind: "changes", path, changeAlias: location.changeAlias ?? undefined })}
                  >
                    {location.changeAlias}
                  </button>
                ) : null}
              </span>
              <blockquote className="lens-file-comment-drift-anchor">{location.anchor}</blockquote>
              {location.quote && location.quote !== location.anchor ? (
                <q className="lens-file-comment-panel-quote" title={location.quote}>{location.quote}</q>
              ) : null}
            </div>
          );
        })}
        <CommentThreads
          subject={subject}
          port={port}
          delivery={delivery}
          presentation="discussion"
          marks
          threadFilter={inBlock}
          hasOlderThreads={hasOlderBlockThreads}
          scope={scope}
          initialThreadRef={focus.threadAlias}
          newThreadBlocked={newThreadBlocked}
          checkBeforeNew={checkBeforeNew}
          composeRequest={composeRequest}
          label={originalOnly ? `Discussion originally on ${lines}` : `Comments on ${lines}`}
        />
      </div>
    </FileNotesRail>
  );
}

// File threads keep C40's source anchors and delivery controls, not PDF page pins.
export function FileNotesRail({ marks, operatorName, onClose, onSelect, children }: {
  marks: readonly FileCommentMark[];
  operatorName?: string | null;
  onClose: () => void;
  onSelect: (alias: string) => void;
  children?: React.ReactNode;
}) {
  const placement = useNotesPlacement(!usePhoneLayout(), operatorName ?? undefined);
  const [status, setStatus] = useState<ReviewStatusFilter>("All");
  const visible = marks.filter(({ thread }) =>
    status === "All" || (thread.state === "open") === (status === "Open"));
  return (
    <aside className="lens-file-comment-panel review-rail" aria-label="File comments"
      data-file-notes={placement.floating ? "float" : "dock"}
      data-testid={children ? undefined : "file-comments-overview"}>
      <div className="review-layer file-notes-heading">
        <ReviewRailHeader total={marks.length} openCount={marks.filter(m => m.thread.state === "open").length}
          status={status} setStatus={setStatus} placement={placement} onClose={onClose} closeLabel="Close comments" />
      </div>
      <div className="file-notes-body">
        {children}
        {!marks.length && !children && <p className="lens-file-comment-overview-empty">
          No comments on this file yet. Select text or click a line marker to start a thread.
        </p>}
        {!!marks.length && !visible.length && <p className="review-empty">No notes match.</p>}
        <ul className="lens-file-comment-overview-list">
          {visible.map(({ thread, latest }) => {
            const start = thread.location?.placedStartLine;
            const end = thread.location?.placedEndLine ?? start;
            return (
              <li key={thread.id}>
                <button type="button" className="lens-file-comment-overview-item"
                  onClick={() => onSelect(thread.alias)}>
                  <span className="lens-file-comment-overview-meta">
                    <span>{!start ? thread.alias : start === end ? "Line " + start : "Lines " + start + "–" + end}</span>
                    <span>{thread.state === "closed" ? "Resolved" : "Open"} · {thread.entryCount}</span>
                  </span>
                  <span className="lens-file-comment-overview-excerpt">
                    {latest?.body.trim() || thread.alias}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      </div>
    </aside>
  );
}
