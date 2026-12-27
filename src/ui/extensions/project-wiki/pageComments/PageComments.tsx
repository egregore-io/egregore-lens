// Page comments and owner on a Nerve Center page (C-056 to C-058).
//
// - PageCommentsProvider: one page's comments state, shared by the parts below.
// - PageOwnerChip: the file owner chip (the page's header author stands in,
//   shown the same way, while no owner was ever set).
// - PageCommentBlockFrame / PageBlockCommentButton: one rendered part of the
//   page and its comment button, with how many comments sit on it.
// - PageCommentsLayer: the page body with comment-on-selection, the comment
// panel beside it, and the drafts bar (Send N to the owner, Operator means save
//   here, Unassigned asks for an owner).
import "./page-comments.css";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import { Button } from "@/ui/design/primitives";
import { MessageSquare, MessageSquarePlus } from "lucide-react";
import {
  canSend,
  FileChangeLog,
  DiscussionEntries,
  FileCommentPanel,
  FileOwnerChip,
  FileOwnershipBar,
  useOperatorIdentity,
  type FileCommentFocus,
} from "./commentsDoor";
import { NoteComposer, ReviewTray, useReview } from "./PageNoteReview";
import { PAGE_BLOCK_ID_ATTRIBUTE } from "./pageCommentBlocks";
import { usePageComments, type PageCommentsController, type PageCommentsOptions } from "./usePageComments";

type PageCommentsContextValue = {
  controller: PageCommentsController;
  /** Owner chips mounted under this provider (the drafts bar draws its own when there is none). */
  chips: number;
  registerChip: () => () => void;
};

const NO_BLOCKS: PageCommentsOptions["blocks"] = [];

const PageCommentsContext = createContext<PageCommentsContextValue | null>(null);

export type PageCommentsProviderProps = PageCommentsOptions & { children: ReactNode };

export function PageCommentsProvider({ children, ...options }: PageCommentsProviderProps) {
  const controller = usePageComments(options);
  const [chips, setChips] = useState(0);
  const registerChip = useCallback(() => {
    setChips((count) => count + 1);
    return () => setChips((count) => count - 1);
  }, []);
  const value = useMemo(() => ({ controller, chips, registerChip }), [chips, controller, registerChip]);
  return <PageCommentsContext.Provider value={value}>{children}</PageCommentsContext.Provider>;
}

/** The page's comments state, or null outside a PageCommentsProvider. */
export function usePageCommentsContext(): PageCommentsController | null {
  return useContext(PageCommentsContext)?.controller ?? null;
}

// --- Owner chip (C-056) ----------------------------------------------------

export type PageOwnerChipProps = {
  fallbackOwner?: string;
  /** Standalone (no provider around it): the page file's path. */
  pagePath?: string | null;
  projectId?: string | null;
};

export function PageOwnerChip({ pagePath = null, projectId = null, fallbackOwner }: PageOwnerChipProps) {
  const context = useContext(PageCommentsContext);
  if (context) return <OwnerChip context={context} fallbackOwner={fallbackOwner} />;
  if (!pagePath) return null;
  return (
    <PageCommentsProvider
      pagePath={pagePath}
      projectId={projectId}
      source=""
      blocks={NO_BLOCKS}
      enabled={false}
    >
      <PageOwnerChip />
    </PageCommentsProvider>
  );
}

function OwnerChip({ context, counted = true, fallbackOwner }: { context: PageCommentsContextValue; counted?: boolean; fallbackOwner?: string }) {
  const { controller, registerChip } = context;
  useEffect(() => (counted ? registerChip() : undefined), [counted, registerChip]);
  const { ownership, shownOwnership, delivery, port } = controller;
  if (!controller.pagePath || !port || typeof port.getFileOwner !== "function") return null;
  return (
    <span
      className="lens-page-owner"
      data-owner-source={controller.ownerFromAuthor ? "author" : shownOwnership?.source ?? "loading"}
    >
      <FileOwnerChip
        pageOwnerLabel={fallbackOwner ?? ""}
        ownership={shownOwnership}
        targets={delivery?.targets ?? []}
        pmLinkId={delivery?.projectManagerLinkId ?? null}
        hasDrafts={ownership.unsent.length > 0}
        loading={ownership.loading || controller.ownerStale}
        saving={ownership.saving}
        error={ownership.error}
        open={controller.ownerPickerOpen}
        onOpenChange={controller.setOwnerPickerOpen}
        onSelectOwner={controller.selectOwner}
      />
    </span>
  );
}

// --- Block comments (C-057) ------------------------------------------------

export function PageBlockCommentButton({ blockId }: { blockId: string }) {
  const controller = usePageCommentsContext();
  if (!controller?.enabled || !controller.blocks.some((block) => block.id === blockId)) return null;
  const count = controller.threadsOnBlock(blockId).length;
  const label = count ? `${count} ${count === 1 ? "comment" : "comments"} here` : "Comment here";
  return (
    <button
      type="button"
      className="lens-page-block-comment"
      data-has-comments={count ? "true" : "false"}
      aria-label={label}
      title={label}
      onClick={() => controller.openBlock(blockId)}
    >
      <MessageSquare aria-hidden="true" />
      {count ? <span className="lens-page-block-comment-count">{count}</span> : null}
    </button>
  );
}

/** A rendered part of the page that carries comments: marks it for selections and holds its button. */
export function PageCommentBlockFrame({ blockId, children }: { blockId: string; children: ReactNode }) {
  return (
    <div className="lens-page-comment-block" {...{ [PAGE_BLOCK_ID_ATTRIBUTE]: blockId }}>
      {children}
      <PageBlockCommentButton blockId={blockId} />
    </div>
  );
}

// --- The layer: selection, panel, drafts bar (C-057, C-058) ----------------

type SelectionPick = { blockId: string; text: string; before: string; top: number; left: number };

function elementOf(node: Node | null): Element | null {
  if (!node) return null;
  return node.nodeType === 1 ? (node as Element) : node.parentElement;
}

/** The words selected inside one marked part of `body`, or null. */
function readSelection(body: HTMLElement): SelectionPick | null {
  const selection = typeof window !== "undefined" ? window.getSelection() : null;
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return null;
  const range = selection.getRangeAt(0);
  const selector = `[${PAGE_BLOCK_ID_ATTRIBUTE}]`;
  const start = elementOf(range.startContainer)?.closest(selector) ?? null;
  const end = elementOf(range.endContainer)?.closest(selector) ?? null;
  if (!start || start !== end || !body.contains(start)) return null;
  const text = selection.toString();
  if (!text.trim()) return null;
  const blockId = start.getAttribute(PAGE_BLOCK_ID_ATTRIBUTE) ?? "";
  let before = "";
  try {
    const lead = document.createRange();
    lead.selectNodeContents(start);
    lead.setEnd(range.startContainer, range.startOffset);
    before = lead.toString();
  } catch {
    before = "";
  }
  let top = 0;
  let left = 0;
  if (typeof range.getBoundingClientRect === "function") {
    const at = range.getBoundingClientRect();
    const origin = body.getBoundingClientRect();
    top = at.bottom - origin.top;
    left = at.left - origin.left;
  }
  return { blockId, text, before, top, left };
}

export type PageCommentsLayerProps = Partial<PageCommentsOptions> & {
  /** The rendered page body; its blocks are PageCommentBlockFrame elements. */
  children?: ReactNode;
};

export function PageCommentsLayer({ children, ...options }: PageCommentsLayerProps) {
  const context = useContext(PageCommentsContext);
  if (context) return <Layer context={context}>{children}</Layer>;
  if (!options.pagePath) return <>{children}</>;
  return (
    <PageCommentsProvider
      {...options}
      pagePath={options.pagePath}
      projectId={options.projectId ?? null}
      source={options.source ?? ""}
      blocks={options.blocks ?? NO_BLOCKS}
    >
      <PageCommentsLayer>{children}</PageCommentsLayer>
    </PageCommentsProvider>
  );
}

function Layer({ context, children }: { context: PageCommentsContextValue; children?: ReactNode }) {
  const { controller } = context;
  const bodyRef = useRef<HTMLDivElement>(null);
  const [pick, setPick] = useState<SelectionPick | null>(null);
  const enabled = controller.enabled;

  const onMouseUp = useCallback(() => {
    if (!enabled || controller.legacySelection || !bodyRef.current) return;
    setPick(readSelection(bodyRef.current));
  }, [enabled, controller.legacySelection]);
  const onMouseDown = useCallback((event: ReactMouseEvent) => {
    if ((event.target as Element | null)?.closest?.(".lens-page-selection-comment")) return;
    setPick(null);
  }, []);
  useEffect(() => setPick(null), [controller.pagePath]);

  const { focus, setFocus, openThread } = controller;
  const onFocus = useCallback(
    (next: FileCommentFocus) => {
      if (next.kind === "thread" && openThread(next.threadAlias)) return;
      setFocus(next);
    },
    [openThread, setFocus],
  );

  // The side column exists only while a panel is open: closed comments (no focus),
  // Edit and `comments: off` give the column back to the page.
  const panelOpen = enabled && Boolean(focus) && Boolean(controller.pagePath);
  const panel = panelOpen ? <PagePanel controller={controller} focus={focus} onFocus={onFocus} /> : null;
  const bar = enabled ? <DraftsBar context={context} /> : null;
  return (
    <div className="lens-page-comments" data-panel-open={panel ? "true" : "false"}>
      <div className="lens-page-comments-body" ref={bodyRef} onMouseUp={onMouseUp} onMouseDown={onMouseDown}>
        {children}
        {pick ? (
          <button
            type="button"
            className="lens-page-selection-comment"
            style={{ top: pick.top, left: pick.left }}
            onClick={() => {
              controller.openSelection(pick.blockId, pick.text, pick.before);
              window.getSelection()?.removeAllRanges();
              setPick(null);
            }}
          >
            <MessageSquarePlus aria-hidden="true" />
            Comment
          </button>
        ) : null}
      </div>
      {panel ? <div className="lens-page-comments-side">{panel}</div> : null}
      {enabled && controller.readRevision && <ReviewTray controller={controller} />}
      {bar}
    </div>
  );
}

function PagePanel({
  controller,
  focus,
  onFocus,
}: {
  controller: PageCommentsController;
  focus: FileCommentFocus | null;
  onFocus: (focus: FileCommentFocus) => void;
}) {
  const operator = useOperatorIdentity();
  const { pagePath, comments, port } = controller;
  if (!focus || !pagePath) return null;
  if (focus.kind === "place") {
    if (controller.readRevision && focus.intent === "create") {
      return <NoteComposer key={JSON.stringify([controller.projectId, pagePath, focus.placement])}
        controller={controller} placement={focus.placement} />;
    }
    return (
      <FileCommentPanel
        focus={focus}
        marks={comments.marks}
        port={port}
        delivery={controller.panelDelivery}
        projectId={controller.subjectProjectId}
        earlier={comments.earlier}
        contents={controller.source}
        operatorName={operator?.name}
        onClose={controller.close}
        onFocus={onFocus}
      />
    );
  }
  if (focus.kind === "changes") {
    return (
      <FileChangeLog
        path={focus.path}
        port={port}
        focusAlias={focus.changeAlias}
        marks={comments.marks}
        onClose={controller.close}
        onOpenThread={(threadAlias) => onFocus({ kind: "thread", path: focus.path, threadAlias })}
      />
    );
  }
  return (
    <aside className="lens-file-comment-panel" aria-label="Page comments">
      <p className="lens-file-comment-panel-lines" role="status">
        {focus.threadAlias} is not among this page&apos;s loaded comments.
      </p>
    </aside>
  );
}

function DraftsBar({ context }: { context: PageCommentsContextValue }) {
  const { controller, chips } = context;
  const { ownership, port, delivery } = controller;
  const {review} = useReview(controller);
  if (review.busy || review.notes.some(note => note.entry)) return null;
  if (!controller.pagePath || !port || typeof port.getFileOwner !== "function") return null;
  const unsent = ownership.unsent.length;
  const showSaved = Boolean(controller.readRevision && unsent);
  if (unsent === 0 && !ownership.lastSend && !ownership.error && !ownership.sendError) return null;
  return (
    <div className="lens-page-comments-bar" aria-label="Draft comments on this page">
      {showSaved ? <SavedNotes controller={controller} /> : unsent > 0 ? (
        <span className="lens-page-comments-bar-lead">
          {unsent} draft {unsent === 1 ? "comment" : "comments"} on this page
        </span>
      ) : null}
      {/* "Pick owner" opens the page's owner chip; draw one here when the page shows none. */}
      {chips === 0 ? <OwnerChip context={context} counted={false} /> : null}
      {showSaved && !controller.shownOwnerTarget && !ownership.lastSend ? (
        <>
          <Button size="sm" variant="ghost" aria-label={`Pick owner to send ${unsent} ${unsent === 1 ? "comment" : "comments"}`}
            onClick={() => controller.setOwnerPickerOpen(true)}>Choose owner</Button>
          {ownership.error && <span role="alert">{ownership.error}</span>}
        </>
      ) : <FileOwnershipBar
        ownership={controller.shownOwnership}
        ownerTarget={controller.shownOwnerTarget}
        pmTarget={ownership.pmTarget}
        unsentCount={unsent}
        unsentTo={ownership.unsentTo}
        lastSend={ownership.lastSend}
        sending={ownership.sending}
        sendError={ownership.sendError}
        ownerError={ownership.error}
        canSend={Boolean(port && canSend(port) && delivery && !controller.ownerStale)}
        onSend={controller.sendDrafts}
        onSaveLocalForHuman={controller.saveDrafts}
        onAssignPm={controller.assignPm}
        onOpenOwnerPicker={() => controller.setOwnerPickerOpen(true)}
      />}
    </div>
  );
}

/** Read saved local notes from the file store. Plan quote threads have their
 * own rounds and counts, independent of these ordinary file threads. */
function SavedNotes({controller}: {controller:PageCommentsController}) {
  const {ownership,shownOwnerTarget,comments} = controller;
  return <section className="lens-page-saved-notes" aria-label="Saved on this page">
    <header>
      <strong>Saved on this page · {ownership.unsent.length}</strong>
      <span>Nobody has been notified. {shownOwnerTarget
        ? "Send when ready to notify the owner and any agents you mention."
        : "Choose an owner to send later. Choosing an owner alone sends nothing."}</span>
    </header>
    <ul>{ownership.unsent.map(({thread,entry}) => {
      const location = thread.location;
      const moved = location && (location.startLine !== location.placedStartLine || location.endLine !== location.placedEndLine);
      const canOpen = comments.marks.some(mark => mark.thread.id === thread.id);
      return <li key={entry.id}>
        <div>
          {canOpen && <Button size="xs" variant="ghost" aria-label={"Open thread "+thread.alias}
            onClick={() => controller.openThread(thread.alias)}>{thread.alias} ↗</Button>}
          {location && <span>
            {location.state === "drifted" ? "Passage removed or changed" :
              [moved ? "Moved" : location.state === "edited" ? "Edited" : "",
                location.startLine === location.endLine ? "Line "+location.startLine :
                  "Lines "+location.startLine+"–"+location.endLine].filter(Boolean).join(" · ")}
          </span>}
        </div>
        <DiscussionEntries port={controller.port ?? null} projectId={thread.projectId ?? null} entries={[entry]} />
      </li>;
    })}</ul>
  </section>;
}
