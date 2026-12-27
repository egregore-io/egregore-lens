// One page's comments and owner (C-056 to C-058), shared by the owner chip,
// the per-block comment buttons, the side panel and the drafts bar. It is the
// Files reader's host side (useFileReaderComments) for a page: the same file
// threads, file owner and batch send, keyed by the page's absolute path.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { isAbsolutePath } from "@/files/paths";
import type { CommentDelivery, CommentDeliveryTarget } from "@/ports/comments/CommentDeliveryPort";
import type {
  CommentFileOwnershipView,
  CommentFileOwnerView,
  CommentsPort,
  CommentThreadView,
} from "@/ports/comments/CommentsPort";
import {
  sourceLines,
  useFileComments,
  useFileOwnership,
  useProjectCommentDelivery,
  useRuntimeCommentsPort,
  type FileCommentFocus,
  type FileCommentsState,
  type FileOwnershipController,
} from "./commentsDoor";
import {
  pageBlockOfThread,
  pageBlockPlacement,
  ownerIsPageAuthor,
  pageSelectionPlacement,
  pageSourceBlock,
  threadsByBlock,
  type PageCommentBlock,
} from "./pageCommentBlocks";

import { usePageDraftStore, type PageDraftStore } from "../pageDrafts";
export type PageCommentsOptions = {
  /** The page file's absolute path (ProjectDocSummary.path). */
  pagePath: string | null;
  /** The project the page belongs to: whose agents comments can go to. */
  projectId: string | null;
  /** The page's full source (ProjectDoc.content); block ranges count its lines. */
  source: string;
  blocks: readonly PageCommentBlock[];
  /** False on a template that turns comments off. The owner chip still shows. */
  enabled?: boolean;
  /** The page changed on disk under its comments: reload what the page shows. */
  onPageChanged?: () => void;
  /**
   * The header `author:` of the revision shown (null: it has none). The backend's
   * author-derived owner is trusted only while it names this author; undefined skips
   * the check (a host that does not know the page's header).
   */
  pageAuthor?: string | null;
  readRevision?: () => Promise<string | null>;
  legacySelection?: boolean;
  /** Tests and hosts without a runtime: the comments port and delivery to use. */
  port?: CommentsPort | null;
  delivery?: CommentDelivery | null;
};

export type PagePanelFocus = FileCommentFocus | null;

export type PageCommentsController = {
  draftStore: PageDraftStore;
  projectId: string | null;
  readRevision?: () => Promise<string | null>;
  legacySelection?: boolean;
  pagePath: string | null;
  enabled: boolean;
  port: CommentsPort | null;
  delivery: CommentDelivery | null;
  /** What a new thread names as its project when no linked folder holds the page. */
  subjectProjectId: string | null;
  source: string;
  blocks: readonly PageCommentBlock[];
  comments: FileCommentsState;
  /** The real file ownership controller (record, batch send, PM fallback). */
  ownership: FileOwnershipController;
  /** What the chip and the bar show: the file owner, else (never set) the page's header author. */
  shownOwnership: CommentFileOwnershipView | null;
  ownerFromAuthor: boolean;
  /** The backend's author-derived owner names another author than the revision shown: re-reading. */
  ownerStale: boolean;
  /** The delivery the comment panel uses: the proved owner's, never a stale one. */
  panelDelivery: CommentDelivery | null;
  shownOwnerTarget: CommentDeliveryTarget | null;
  /** Open threads on each block, by block id. */
  threadsOnBlock: (blockId: string) => readonly CommentThreadView[];
  focus: PagePanelFocus;
  setFocus: (focus: PagePanelFocus) => void;
  openBlock: (blockId: string) => void;
  openSelection: (blockId: string, selected: string, before: string) => void;
  /** Open one thread on the block it shows on now; false when it is not among the loaded threads. */
  openThread: (threadAlias: string) => boolean;
  close: () => void;
  ownerPickerOpen: boolean;
  setOwnerPickerOpen: (open: boolean) => void;
  selectOwner: (owner: CommentFileOwnerView | null) => void;
  /** Send N to owner: one batch to the owner (adopting the author as owner first when that is who is shown). */
  sendDrafts: () => void;
  /** Owner is Operator: the drafts are saved here, nobody is pinged. */
  saveDrafts: () => void;
  assignPm: () => void;
};

const NO_THREADS: readonly CommentThreadView[] = [];

export function usePageComments({
  pagePath,
  projectId,
  source,
  blocks,
  enabled = true,
  onPageChanged,
  pageAuthor,
  readRevision,
  legacySelection,
  port: portOverride,
  delivery: deliveryOverride,
}: PageCommentsOptions): PageCommentsController {
  const runtimePort = useRuntimeCommentsPort();
  const draftStore = usePageDraftStore();
  const port = portOverride === undefined ? runtimePort : portOverride;
  const path = isAbsolutePath(pagePath) ? pagePath : null;
  const commentPath = enabled ? path : null;
  const changed = useRef(onPageChanged);
  changed.current = onPageChanged;
  const reload = useCallback(() => changed.current?.(), []);
  const comments = useFileComments(port, commentPath, reload, source);

  // A page lives in its project's Nerve Center: the backend's answer wins,
  // the page's project stands in until it answers.
  const deliveryProjectId = projectId && comments.projectId && projectId !== comments.projectId ? null : comments.projectId ?? projectId;
  const runtimeDelivery = useProjectCommentDelivery({
    projectId: deliveryOverride === undefined ? deliveryProjectId : null,
  });
  const delivery = deliveryOverride === undefined ? (deliveryProjectId ? runtimeDelivery : null) : deliveryOverride;
  const subjectProjectId = comments.projectId ? null : projectId;

  const ownership = useFileOwnership({
    port,
    path,
    marks: comments.marks,
    delivery,
    onCommentsUpdated: comments.refresh,
    // A new revision of the page re-reads its owner: the header author may have changed.
    revision: source,
  });

  // The backend says who owns the page: the file owner, else the header
  // author while no owner was ever set. A cleared owner stays cleared. An owner
  // the backend inferred from the file (its header author, a legacy
  // .mockup-owner, any other inference) is evidence only for the revision it was
  // read for: on any other revision, or naming another author than the shown
  // header, it is not shown, adopted, sent to or offered as a default until a
  // re-read proves it. Stored owners, a cleared owner and manual choices stand.
  const shownSource = ownership.ownership?.source;
  const inferredOwner =
    Boolean(ownership.ownership?.owner) && shownSource !== "record" && shownSource !== "none";
  // The owner read can see newer bytes than the page shows, so its revision stamp
  // alone does not prove it. While the shown page names an author, that author is
  // the only inferred owner it can have: a lower-precedence inference (a
  // .mockup-owner sidecar, anything else) never stands in for it.
  const shownNamesAuthor = typeof pageAuthor === "string" && pageAuthor.trim() !== "";
  const authorStale =
    inferredOwner &&
    (ownership.ownershipRevision !== source ||
      (ownerIsPageAuthor(ownership.ownership)
        ? pageAuthor !== undefined && !sameHandle(ownership.ownership?.owner, pageAuthor)
        : shownNamesAuthor));
  const shown = useMemo(
    () =>
      authorStale
        ? { ownership: null, fromAuthor: false }
        : { ownership: ownership.ownership, fromAuthor: ownerIsPageAuthor(ownership.ownership) },
    [authorStale, ownership.ownership],
  );
  const shownOwnerTarget = authorStale ? null : ownership.ownerTarget;
  // What the comment panel routes by: the owner's delivery only while that owner is
  // proved for the revision shown. Stale evidence gets no default recipient at all
  // (as with no owner), so a new thread never preselects the previous author.
  const panelDelivery = useMemo<CommentDelivery | null>(() => {
    if (!authorStale) return ownership.ownerDelivery ?? delivery;
    return delivery ? { ...delivery, ownerLinkId: null, ownerId: null, ownerLabel: null, projectManagerLinkId: null } : null;
  }, [authorStale, delivery, ownership.ownerDelivery]);

  const [ownerPickerOpen, setOwnerPickerOpen] = useState(false);
  const [focus, setFocusState] = useState<{ path: string | null; focus: PagePanelFocus }>({ path: null, focus: null });
  useEffect(() => {
    setOwnerPickerOpen(false);
  }, [path]);
  const currentFocus = commentPath && focus.path === commentPath ? focus.focus : null;
  const setFocus = useCallback(
    (next: PagePanelFocus) => setFocusState({ path: commentPath, focus: next }),
    [commentPath],
  );
  const close = useCallback(() => setFocusState({ path: null, focus: null }), []);

  const lines = useMemo(() => sourceLines(source), [source]);
  const byBlock = useMemo(
    () => threadsByBlock(comments.marks.map((mark) => mark.thread), blocks),
    [blocks, comments.marks],
  );
  const threadsOnBlock = useCallback((blockId: string) => byBlock.get(blockId) ?? NO_THREADS, [byBlock]);
  const sections = useMemo(() => blocks.map(pageSourceBlock), [blocks]);

  const openBlock = useCallback(
    (blockId: string) => {
      if (!commentPath) return;
      const block = blocks.find((entry) => entry.id === blockId);
      if (!block) return;
      const on = byBlock.get(blockId) ?? NO_THREADS;
      // A thread whose text is gone is shown here by its identity.
      const drifted = on.some((thread) => thread.location?.state === "drifted");
      setFocus({
        kind: "place",
        path: commentPath,
        block: pageSourceBlock(block),
        blocks: sections,
        placement: pageBlockPlacement(lines, block),
        intent: on.length ? "open" : "create",
        ...(drifted ? { threadAliases: on.map((thread) => thread.alias) } : {}),
      });
    },
    [blocks, byBlock, commentPath, lines, sections, setFocus],
  );

  const openSelection = useCallback(
    (blockId: string, selected: string, before: string) => {
      if (!commentPath || !selected.trim()) return;
      const block = blocks.find((entry) => entry.id === blockId);
      if (!block) return;
      setFocus({
        kind: "place",
        path: commentPath,
        block: pageSourceBlock(block),
        blocks: sections,
        placement: pageSelectionPlacement(lines, block, selected, before),
        intent: "create",
      });
    },
    [blocks, commentPath, lines, sections, setFocus],
  );

  const openThread = useCallback(
    (threadAlias: string): boolean => {
      if (!commentPath) return false;
      const mark = comments.marks.find((entry) => entry.thread.alias === threadAlias);
      const block = mark ? pageBlockOfThread(mark.thread, blocks) : null;
      if (!block) return false;
      setFocus({
        kind: "place",
        path: commentPath,
        block: pageSourceBlock(block),
        blocks: sections,
        placement: pageBlockPlacement(lines, block),
        threadAlias,
        threadAliases: [threadAlias],
        intent: "open",
      });
      return true;
    },
    [blocks, commentPath, comments.marks, lines, sections, setFocus],
  );

  const { setOwner, sendWaiting, saveLocalForHuman, assignPm: assignOwnerPm } = ownership;
  const selectOwner = useCallback(
    (next: CommentFileOwnerView | null) => {
      void setOwner(next);
    },
    [setOwner],
  );

  // Sending to the author shown in the owner's place makes them the owner
  // first (exact recipient), then sends through the file's own batch once
  // the controller holds that owner.
  const adopting = useRef<string | null>(null);
  const [, adopted] = useState(0);
  const sendDrafts = useCallback(() => {
    if (authorStale) return;
    if (shown.fromAuthor) {
      const owner = shown.ownership?.owner;
      if (!owner || owner.kind !== "agent" || !shownOwnerTarget) return;
      void setOwner({ kind: "agent", id: owner.id, label: owner.label, recipient: shownOwnerTarget.recipient }).then(
        (saved) => {
          if (!saved) return;
          adopting.current = path;
          adopted((tick) => tick + 1);
        },
      );
      return;
    }
    void sendWaiting();
  }, [authorStale, path, sendWaiting, setOwner, shown, shownOwnerTarget]);
  const adoptedOwnerReady = ownership.ownership?.source === "record" && Boolean(ownership.ownerTarget);
  useEffect(() => {
    if (adopting.current === null || adopting.current !== path || !adoptedOwnerReady) return;
    adopting.current = null;
    void sendWaiting();
  });

  const assignPm = useCallback(() => {
    void assignOwnerPm();
  }, [assignOwnerPm]);

  return {
    pagePath: path,
    draftStore,
    projectId,
    readRevision,
    legacySelection,
    enabled: Boolean(enabled && path),
    port,
    delivery,
    subjectProjectId,
    source,
    blocks,
    comments,
    ownership,
    shownOwnership: shown.ownership,
    ownerFromAuthor: shown.fromAuthor,
    ownerStale: authorStale,
    panelDelivery,
    shownOwnerTarget,
    threadsOnBlock,
    focus: currentFocus,
    setFocus,
    openBlock,
    openSelection,
    openThread,
    close,
    ownerPickerOpen,
    setOwnerPickerOpen,
    selectOwner,
    sendDrafts,
    saveDrafts: saveLocalForHuman,
    assignPm,
  };
}

/** Whether an owner names this header handle ("@visitor", "visitor" and "Visitor" alike). */
function sameHandle(owner: { id?: string | null; label?: string | null } | null | undefined, handle: string | null): boolean {
  if (!owner || !handle) return false;
  const want = normalHandle(handle);
  return normalHandle(owner.id ?? "") === want || normalHandle(owner.label ?? "") === want;
}

function normalHandle(value: string): string {
  return value.trim().replace(/^@/, "").toLowerCase();
}
