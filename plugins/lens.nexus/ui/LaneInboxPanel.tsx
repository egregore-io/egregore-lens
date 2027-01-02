// The floating inbox of an agent's session lane (card; approved
// mock-ups in Downloads/temp/lane-inbox-mockups). Operator: "hovering like an
// inbox thing on the side, then I can expand it"; "separate nexus
// notifications and messages".
//
// - A small tab floats at the top right of the lane, over the conversation,
//   clear of the composer and the scroll bar, taking no width: new messages
//   (bold), new notifications (quieter), held messages (amber) and a steady
//   red dot for a failed delivery. Only a new message sends out a ring. Nothing
//   new: a dim icon, still a door to look back.
// - Hover (or focus) peeks at the newest messages; looking marks nothing.
// - Click or Alt+I opens a panel over the dimmed conversation that stops
//   above the composer (the viewer can still type to the agent). Two tabs,
//   Messages and Notifications; the selected item whole below the list with
//   Reply and Open. Esc or a click outside closes; focus returns.
// - A narrow lane: the tab drops its second count, the panel takes the
//   whole lane and an item replaces the list (with a back arrow).
//
// Rendered inside the chat panel's overlay slot; positions itself from the
// panel's own top occlusion and docked composer, measured, never assumed.
import { Rings } from "@/ui/design/motion/Rings";
import { StackMotion } from "@/ui/design/motion/StackMotion";
import { createPortal } from "react-dom";
import { registerInboxOpener, useInboxHeaderSlot } from "./inboxHeaderSlot";
import { useChatSenders } from "@/lib/lensTheme";
import { useSurfaceFrameKey } from "@/ui/workbench/frame/surfaceHeader";
import { isLayoutResizeActive, subscribeLayoutResizeActive } from "@/ui/workbench/routing/panelDragSignals";
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type ReactNode, type RefObject } from "react";
import {
  AlarmClock,
  Bell,
  Check,
  ChevronLeft,
  ChevronRight,
  Clock,
  ExternalLink,
  Eye,
  GitPullRequest,
  Hash,
  Inbox,
  MapPin,
  MessageSquare,
  Repeat,
  Reply,
  TriangleAlert,
  X,
} from "lucide-react";
import { AssistantMarkdown } from "@/ui/features/chat/rendering/xmlRenderers";
import { ReferenceText } from "@/ui/features/references/ReferenceLink";
import { NexusWave } from "./components/NexusWave";
import { Identicon } from "./identicon";
import { CommentMore } from "./CommentMore";
import { plainDeliveryFailureReason } from "./deliveryFailureReason";
import { formatFileDiscussionBadge, isDecisionDiscussion, isFileDiscussion } from "./messageThread";
import {
  firstLine,
  groupItems,
  heldFor,
  inboxPlace,
  inboxSnippet,
  inboxTabLabel,
  exactTime,
  inboxTitle,
  itemTime,
  displayTime,
  freshIds,
  countOf,
  INBOX_CATEGORIES,
  isPersonMessage,
  newPersonMessages,
  itemsOf,
  needsYou,
  peekItems,
  summarizeLaneInbox,
  traceLabel,
  type InboxCategory,
  type InboxItem,
  type InboxReads,
} from "./laneInbox";
import { classifyJobNotice, summarizeStructuredNotice } from "./jobNotice";
import "./laneInbox.css";

/** The panel's tab per kind, and how an empty one reads. */
const CATEGORY_TITLE: Record<InboxCategory, string> = { dm: "DMs", channel: "Channels", notification: "Notifications" };
const CATEGORY_EMPTY: Record<InboxCategory, string> = { dm: "direct messages", channel: "channel posts", notification: "notifications" };

/** Below this lane width the inbox takes its narrow form. */
export const LANE_INBOX_NARROW_PX = 560;

const PEEK_CLOSE_MS = 180;

export type LaneInboxState = {
  open: boolean;
  tab: InboxCategory;
  selectedId: string | null;
  /** Items the inbox was opened on from a trace, and when they arrived. */
  traced: { ids: ReadonlySet<string>; when: number | null } | null;
  /** Narrow lane only: an item replaces the list. */
  showingItem: boolean;
};

const CLOSED: LaneInboxState = { open: false, tab: "dm", selectedId: null, traced: null, showingItem: false };

/** The lane's inbox state (open, tab, selection). */
export function useLaneInboxState() {
  const [state, setState] = useState<LaneInboxState>(CLOSED);
  return { state, setState };
}

export type LaneInboxProps = {
  owner: string;
  items: readonly InboxItem[];
  reads: InboxReads | null;
  state: LaneInboxState;
  setState: (update: (previous: LaneInboxState) => LaneInboxState) => void;
  onRead(ids: string[]): void;
  onDismiss(id: string): void;
  /** Write to the sender (a DM) or in the channel the message came from. */
  onReply(item: InboxItem): void;
  /** Open the conversation an item lives in. */
  onOpen(item: InboxItem): void;
  /** Open an agent's lane (a failed delivery's recipient). */
  onOpenLane(name: string): void;
  /** Open the Nexus Jobs view filtered to the routine/watcher that sent a notification. */
  onOpenJob?(source: string): void;
  /** Show where in the conversation the item arrived (briefly marked). */
  onShowInConversation?(item: InboxItem): void;
  /** Each delivery's row key to the drawn message row where it arrived:
   * a quiet mark sits in the gutter beside that row. */
  landings?: ReadonlyMap<string, string>;
  now?: () => number;
};

function SourceIcon({ item }: { item: InboxItem }) {
  const source = item.from.toLowerCase();
  const job = classifyJobNotice(item.from, item.body);
  const Icon = item.failure ? TriangleAlert
    : /\bpr\b|pull|github/.test(source) ? GitPullRequest
      : job.kind === "watcher" ? Eye
        : job.kind === "reminder" ? AlarmClock
          : /comment/.test(source) ? MessageSquare
            : job.kind === "routine" ? Repeat
              : Bell;
  return <Icon aria-hidden="true" />;
}

function Avatar({ item, large = false }: { item: InboxItem; large?: boolean }) {
  return (
    <span className="nx-inbox-av" data-size={large ? "large" : undefined}>
      {isPersonMessage(item) ? (
        <Identicon name={item.from} className="nx-inbox-identicon" />
      ) : (
        <span className="nx-inbox-src" data-danger={item.failure ? "true" : undefined}>
          <SourceIcon item={item} />
        </span>
      )}
      {item.delivery === "held" ? (
        <span className="nx-inbox-av-wait" aria-hidden="true"><Clock /></span>
      ) : null}
    </span>
  );
}

function PlaceMark({ item }: { item: InboxItem }) {
  const place = inboxPlace(item);
  if (place.kind === "source") return null;
  const drifted = Boolean(item.discussion && isFileDiscussion(item.discussion) && item.discussion.drifted);
  return (
    <>
      <span className="nx-inbox-place" data-kind={place.kind} title={place.title}>
        {place.label}
      </span>
      {drifted ? <span className="nx-inbox-pill">drifted</span> : null}
    </>
  );
}

function When({ item, now }: { item: InboxItem; now: number }) {
  if (item.delivery === "held") {
    return (
      <span className="nx-inbox-when" data-held="true">
        <Clock aria-hidden="true" />
        {heldFor(item.heldSince ?? item.when, now)}
      </span>
    );
  }
  const time = itemTime(item);
  if (time === null) return null;
  return <span className="nx-inbox-when" title={exactTime(time)}>{displayTime(time, now)}</span>;
}

function Row({
  peek = false,
  item,
  reads,
  fresh,
  selected,
  traced,
  narrow,
  now,
  onSelect,
  onReply,
  onOpen,
  onOpenJob,
  onShow,
  rowRef,
}: {
  peek?: boolean;
  item: InboxItem;
  reads: InboxReads | null;
  fresh: boolean;
  selected: boolean;
  traced?: boolean;
  narrow: boolean;
  now: number;
  onSelect(): void;
  onReply?(): void;
  onOpen?(): void;
  onOpenJob?(): void;
  onShow?(): void;
  rowRef?: (node: HTMLButtonElement | null) => void;
}) {
  const failed = item.failure && needsYou(item, reads);
  const person = isPersonMessage(item);
  const job = !person && !item.failure ? classifyJobNotice(item.from, item.body) : null;
  const showQuickActions = Boolean(
    (person && (onReply || onOpen)) || (!person && (onOpenJob || onShow)),
  );
  return (
    <div
      className="nx-inbox-row-wrap"
      data-selected={selected ? "true" : undefined}
      data-delivery={item.delivery}
    >
      <button
        ref={rowRef}
        type="button"
        className="nx-inbox-row"
        data-item-id={item.id}
        data-new={fresh ? "true" : undefined}
        data-selected={selected ? "true" : undefined}
        data-traced={traced ? "true" : undefined}
        data-delivery={item.delivery}
        aria-current={selected ? "true" : undefined}
        tabIndex={selected ? 0 : -1}
        onClick={onSelect}
      >
        <span className="nx-inbox-dot" aria-label={fresh ? "new" : undefined} />
        <Avatar item={item} />
        <span className="nx-inbox-main">
          <span className="nx-inbox-line">
            <span className="nx-inbox-who">{person || (peek && !item.failure) ? item.from : inboxTitle(item)}</span>
            <PlaceMark item={item} />
            {job ? (
              <span
                className="nx-inbox-job-chip"
                data-testid="nexus-inbox-job-chip"
                data-job-kind={job.kind}
                title={`Sent by ${job.badgeLabel.toLowerCase()} ${item.from}`}
              >
                {job.badgeLabel}
              </span>
            ) : null}
            {item.failure ? (
              <span className="nx-inbox-pill" data-tone={failed ? "danger" : undefined}>not delivered</span>
            ) : null}
            <span className="nx-inbox-fill" />
            <When item={item} now={now} />
          </span>
          <span className="nx-inbox-snip">
            {item.category === "notification" && (!peek || item.failure) ? (
              <span
                className="nx-inbox-srcname"
                title={job ? `Sent by ${job.badgeLabel.toLowerCase()} ${item.from}` : undefined}
              >
                {item.from}
              </span>
            ) : null}
            <ReferenceText code text={inboxSnippet(item)} />
          </span>
        </span>
        {narrow ? <ChevronRight aria-hidden="true" className="nx-inbox-drill" /> : null}
      </button>
      {showQuickActions ? (
        <span className="nx-inbox-row-actions" data-testid="nexus-inbox-row-actions">
          {person && onReply ? (
            <button
              type="button"
              className="nx-inbox-row-act"
              aria-label={`Reply to ${item.from}`}
              title="Reply (R)"
              onClick={(event) => {
                event.stopPropagation();
                onReply();
              }}
            >
              <Reply aria-hidden="true" />
              <span>Reply</span>
              <kbd aria-hidden="true">R</kbd>
            </button>
          ) : null}
          {person && onOpen ? (
            <button
              type="button"
              className="nx-inbox-row-act"
              aria-label={`Quick open ${
                inboxPlace(item).kind === "channel" || inboxPlace(item).kind === "file"
                  ? inboxPlace(item).label
                  : `DM with ${item.from}`
              }`}
              title="Open (O)"
              onClick={(event) => {
                event.stopPropagation();
                onOpen();
              }}
            >
              <ExternalLink aria-hidden="true" />
              <span>Open</span>
              <kbd aria-hidden="true">O</kbd>
            </button>
          ) : null}
          {!person && onOpenJob ? (
            <button
              type="button"
              className="nx-inbox-row-act"
              aria-label={`Open job ${item.from}`}
              title={`Open ${item.from} in Jobs`}
              onClick={(event) => {
                event.stopPropagation();
                onOpenJob();
              }}
            >
              <ExternalLink aria-hidden="true" />
              <span>Open job</span>
            </button>
          ) : null}
          {!person && onShow ? (
            <button
              type="button"
              className="nx-inbox-row-act"
              aria-label={`Show ${inboxTitle(item)} in conversation`}
              title="Show in conversation"
              onClick={(event) => {
                event.stopPropagation();
                onShow();
              }}
            >
              <MapPin aria-hidden="true" />
              <span>Show in conversation</span>
            </button>
          ) : null}
        </span>
      ) : null}
    </div>
  );
}

function Detail({
  item, owner, narrow, now, onBack, onReply, onOpen, onOpenLane, onOpenJob, onDismiss, onShow, reads,
}: {
  onShow?: () => void;
  onOpenJob?: () => void;
  item: InboxItem;
  owner: string;
  narrow: boolean;
  now: number;
  reads: InboxReads | null;
  onBack?: () => void;
  onReply(): void;
  onOpen(): void;
  onOpenLane(name: string): void;
  onDismiss(): void;
}) {
  const place = inboxPlace(item);
  const job = !isPersonMessage(item) && !item.failure ? classifyJobNotice(item.from, item.body) : null;
  const structured =
    !isPersonMessage(item) && !item.failure ? summarizeStructuredNotice(item.body, 160) : null;
  const discussion = item.discussion ?? null;
  const fileDiscussion = discussion && isFileDiscussion(discussion) ? discussion : null;
  const fileBadge = fileDiscussion ? formatFileDiscussionBadge(fileDiscussion) : null;
  const openLabel = discussion
    ? isFileDiscussion(discussion)
      ? discussion.filePath
        ? fileBadge!.openLabel
        : `Open DM with ${item.from}`
      : isDecisionDiscussion(discussion)
        ? `Open ${discussion.decisionRef}`
        : `Open ${discussion.taskRef}`
    : place.kind === "channel"
      ? `Open ${place.label}`
      : `Open DM with ${item.from}`;
  return (
    <section className="nx-inbox-detail" aria-label={[inboxTitle(item), itemTime(item) !== null ? exactTime(itemTime(item)!) : ""].filter(Boolean).join(", ")} data-testid="nexus-inbox-detail">
      <header className="nx-inbox-dhead">
        {onBack ? (
          <button type="button" className="nx-inbox-icon-btn" aria-label="Back to the list" onClick={onBack}>
            <ChevronLeft aria-hidden="true" />
          </button>
        ) : null}
        <Avatar item={item} large />
        <span className="nx-inbox-dmeta">
          <span className="nx-inbox-dwho">{inboxTitle(item)}</span>
          <span className="nx-inbox-dsub">
            {isPersonMessage(item) ? (
              fileBadge ? (
                <>
                  <span title={fileBadge.title}>{fileBadge.detailPlace}</span>
                  {fileDiscussion?.drifted ? (
                    <span className="nx-inbox-pill">drifted</span>
                  ) : null}
                </>
              ) : (
                <span>{place.kind === "channel" ? place.label : `DM to ${owner}`}</span>
              )
            ) : (
              <>
                {job ? (
                  <span
                    className="nx-inbox-job-chip"
                    data-job-kind={job.kind}
                    title={`Sent by ${job.badgeLabel.toLowerCase()} ${item.from}`}
                  >
                    {job.badgeLabel}
                  </span>
                ) : null}
                <span className="nx-inbox-srcname">{item.from}</span>
              </>
            )}
            {itemTime(item) !== null ? (
              <>
                <span className="nx-inbox-sep" aria-hidden="true">·</span>
                <time dateTime={new Date(itemTime(item)!).toISOString()} title={exactTime(itemTime(item)!)}>
                  {displayTime(itemTime(item)!, now)}
                </time>
              </>
            ) : null}
            {isPersonMessage(item) ? (
              <>
                <span className="nx-inbox-sep" aria-hidden="true">·</span>
                {item.delivery === "held" ? (
                  <span className="nx-inbox-status" data-held="true">
                    <Clock aria-hidden="true" />
                    held {heldFor(item.heldSince ?? item.when, now)}, {owner} is busy
                  </span>
                ) : (
                  <span className="nx-inbox-status"><Check aria-hidden="true" />delivered</span>
                )}
              </>
            ) : null}
          </span>
        </span>
      </header>
      <div className="nx-inbox-dbody">
        {item.failure ? (
          <>
            {(() => {
              const summary = plainDeliveryFailureReason({
                error: item.failure.error,
                reason: item.failure.reason,
                recipient: item.failure.to,
              });
              return (
                <>
                  {summary && summary !== item.failure.reason ? (
                    <p className="nx-inbox-why">{summary}</p>
                  ) : null}
                  {item.failure.reason ? (
                    <p className="nx-inbox-why">{item.failure.reason}</p>
                  ) : null}
                </>
              );
            })()}
            <dl className="nx-inbox-facts">
              <dt>To</dt>
              <dd><span className="nx-inbox-person"><Identicon name={item.failure.to} className="nx-inbox-identicon-xs" />{item.failure.to}</span></dd>
              <dt>Outcome</dt>
              <dd><span className="nx-inbox-pill" data-tone={needsYou(item, reads) ? "danger" : undefined}>not delivered</span></dd>
              <dt>Error</dt>
              <dd><code>{item.failure.error}</code></dd>
              {item.failure.session ? (
                <>
                  <dt>Session</dt>
                  <dd><code className="nx-inbox-code-cut" title={item.failure.session}>{item.failure.session}</code></dd>
                </>
              ) : null}
            </dl>
          </>
        ) : structured ? (
          <>
            <dl className="nx-inbox-facts" data-testid="nexus-inbox-structured">
              {structured.fields.map((field) => (
                <div key={`${field.label}:${field.value}`} className="nx-inbox-fact-row">
                  <dt>{field.label}</dt>
                  <dd>{field.value}</dd>
                </div>
              ))}
            </dl>
            <details className="nx-inbox-raw-details">
              <summary>Raw payload</summary>
              <pre className="lens-raw-code">{structured.rawJson}</pre>
            </details>
          </>
        ) : (
          <>
            <AssistantMarkdown content={item.body} />
            {discussion ? <CommentMore message={discussion} /> : null}
          </>
        )}
      </div>
      <footer className="nx-inbox-dfoot">
        {item.failure ? (
          <>
            {needsYou(item, reads) ? (
              <button type="button" className="nx-inbox-act" data-main="true" onClick={onDismiss}>
                <Check aria-hidden="true" />Dismiss
              </button>
            ) : null}
            <button type="button" className="nx-inbox-act" onClick={() => onOpenLane(item.failure!.to)}>
              <ExternalLink aria-hidden="true" />{narrow ? "Open" : `Open ${item.failure.to}'s lane`}
            </button>
          </>
        ) : isPersonMessage(item) ? (
          <>
            <button type="button" className="nx-inbox-act" data-main="true" onClick={onReply}>
              <Reply aria-hidden="true" />Reply
            </button>
            <button type="button" className="nx-inbox-act" onClick={onOpen}>
              <ExternalLink aria-hidden="true" />{narrow ? "Open" : openLabel}
            </button>
          </>
        ) : onOpenJob ? (
          <button
            type="button"
            className="nx-inbox-act"
            onClick={onOpenJob}
            title={`Open ${item.from} in Jobs`}
          >
            <ExternalLink aria-hidden="true" />{narrow ? "Job" : `Open ${item.from}`}
          </button>
        ) : null}
        {onShow ? (
          <button type="button" className="nx-inbox-act" data-quiet="true" onClick={onShow} title="Show where this arrived in the conversation">
            <MapPin aria-hidden="true" />{narrow ? null : "Show in conversation"}
            {narrow ? <span className="u-sr-only">Show in conversation</span> : null}
          </button>
        ) : null}
        <span className="nx-inbox-fill" />
        {narrow ? null : (
          <span className="nx-inbox-keys" aria-hidden="true">
            <kbd>↑</kbd><kbd>↓</kbd>{isPersonMessage(item) ? <><kbd>R</kbd><kbd>O</kbd></> : null}<kbd>Esc</kbd>
          </span>
        )}
      </footer>
    </section>
  );
}

/** Places that type or keep their own keys (outside the inbox itself). */
const OWN_KEYS = "input, textarea, select, [contenteditable]:not([contenteditable='false']), [role='dialog'], [role='alertdialog'], .cm-editor, .monaco-editor";

function keysBelongElsewhere(target: EventTarget | null, inbox: HTMLElement | null): boolean {
  if (!(target instanceof Element)) return false;
  const owner = target.closest(OWN_KEYS);
  return owner !== null && !(inbox?.contains(owner) ?? false);
}

/** Another open dialog or menu above the lane: Esc is its. */
function otherOpenLayer(inbox: HTMLElement | null): boolean {
  for (const layer of document.querySelectorAll("[role='dialog'][aria-modal='true'], [role='alertdialog'], [role='menu']")) {
    if (!inbox?.contains(layer)) return true;
  }
  return false;
}

/** A mark's size and the least gutter it needs (beside the conversation
 * column, clear of the scroll bar); a narrower gutter shows no marks. */
const MARK_PX = 14;
const MARK_MIN_GUTTER_PX = 22;
/** The least room for the mark's hover peek, else only its spoken label. */
const MARK_PEEK_MIN_PX = 140;

type InboxMark = {
  rowId: string;
  items: InboxItem[];
  top: number;
  left: number;
  /** Room to its right for the peek, inside the gutter. */
  room: number;
};

/** The box of a drawn row (its marker draws none: then its first child). */
function boxOf(node: HTMLElement): DOMRect | null {
  if (node.getClientRects().length) return node.getBoundingClientRect();
  for (const child of node.children) {
    if (child instanceof HTMLElement && child.getClientRects().length) return child.getBoundingClientRect();
  }
  return null;
}

/** The drawn rows these marks belong to, found in one go through the chat. */
function drawnRows(scroller: HTMLElement, wanted: ReadonlyMap<string, unknown>): Map<string, HTMLElement> {
  const rows = new Map<string, HTMLElement>();
  for (const node of scroller.querySelectorAll<HTMLElement>("[data-chat-row-id]")) {
    if (wanted.has(node.dataset.chatRowId!) && !rows.has(node.dataset.chatRowId!)) rows.set(node.dataset.chatRowId!, node);
  }
  // A row that is told in a line of work is where that line is.
  if (rows.size < wanted.size) for (const node of scroller.querySelectorAll<HTMLElement>("[data-chat-row-ids]")) {
    for (const id of node.dataset.chatRowIds!.split(" ")) if (wanted.has(id) && !rows.has(id)) rows.set(id, node);
  }
  return rows;
}

function sameInboxMarks(a: readonly InboxMark[], b: readonly InboxMark[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i]!;
    const y = b[i]!;
    if (
      x.rowId !== y.rowId ||
      x.top !== y.top ||
      x.left !== y.left ||
      x.items.length !== y.items.length
    ) {
      return false;
    }
  }
  return true;
}

/** The quiet marks the inbox leaves beside the conversation (Operator,
 * "on the side... like an inconspicuous thing, not in the
 * middle"): one per row where deliveries arrived, in the gutter right of
 * the conversation column, level with that row. They stand in what the chat scrolls, so they go along with
 * their rows by themselves; they are placed anew only when a row comes, goes or changes its height.
 * Switched off in Appearance, nothing here listens, watches or measures. */
function useInboxMarks(
  rootRef: RefObject<HTMLDivElement | null>,
  items: readonly InboxItem[],
  landings: ReadonlyMap<string, string> | undefined,
  width: number,
): { marks: InboxMark[]; scroller: HTMLElement | null } {
  const shown = useChatSenders();
  const [marks, setMarks] = useState<InboxMark[]>([]);
  const [scroller, setScroller] = useState<HTMLElement | null>(null);
  const groups = useMemo(() => {
    const byRow = new Map<string, InboxItem[]>();
    if (!shown || !landings) return byRow;
    for (const item of items) {
      const rowId = item.rowKey ? landings.get(item.rowKey) : undefined;
      if (!rowId) continue;
      byRow.set(rowId, [...(byRow.get(rowId) ?? []), item]);
    }
    return byRow;
  }, [items, landings, shown]);
  useEffect(() => {
    const shell = rootRef.current?.parentElement;
    if (!shell || !groups.size) {
      setMarks((prev) => (prev.length === 0 ? prev : []));
      setScroller(null);
      return;
    }
    const gutter = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--lens-scrollbar-gutter")) || 12;
    let frame = 0;
    let watched: HTMLElement | null = null;
    const sizes = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => schedule());
    const rows = typeof MutationObserver === "undefined" ? null : new MutationObserver(() => schedule());
    const measure = () => {
      frame = 0;
      const place = shell.querySelector<HTMLElement>("[data-lens-copilot-messages]");
      if (place !== watched) {
        sizes?.disconnect();
        rows?.disconnect();
        watched = place;
        if (place) {
          sizes?.observe(place);
          // The column has the height of all rows; a list that draws only a part changes its children as well.
          const column = place.querySelector<HTMLElement>(".lens-copilot__column");
          if (column) {
            sizes?.observe(column);
            rows?.observe(column, { childList: true });
          }
        }
        setScroller(place);
      }
      if (!place) return setMarks((previous) => (previous.length ? [] : previous));
      const box = place.getBoundingClientRect();
      const scrolled = place.scrollTop;
      const next: InboxMark[] = [];
      for (const [rowId, row] of drawnRows(place, groups)) {
        const rect = boxOf(row);
        if (!rect || !rect.width) continue;
        const gutterLeft = rect.right - box.left;
        const gutterRight = box.width - gutter;
        if (gutterRight - gutterLeft < MARK_MIN_GUTTER_PX) continue;
        const left = gutterLeft + Math.min(8, (gutterRight - gutterLeft - MARK_PX) / 2);
        const group = groups.get(rowId)!;
        const mark = { rowId, items: group, top: Math.round(rect.top - box.top + scrolled + 2), left: Math.round(left), room: Math.floor(gutterRight - left - 4) };
        // Rows told in one line of work share its place, and one face.
        const there = next.findIndex((one) => one.top === mark.top && one.left === mark.left);
        if (there < 0) next.push(mark);
        else next[there] = { ...next[there]!, items: [...next[there]!.items, ...group] };
      }
      setMarks((previous) => (sameInboxMarks(previous, next) ? previous : next));
    };
    // While an edge is dragged the chat keeps its place; at the end it is measured once.
    const schedule = () => {
      if (!frame && !isLayoutResizeActive()) frame = window.requestAnimationFrame(measure);
    };
    schedule();
    const rested = subscribeLayoutResizeActive((active) => { if (!active) schedule(); });
    // The chat itself can come later, or another one take its place.
    const history = shell.querySelector(".lens-chat-shell-history");
    const chats = typeof MutationObserver === "undefined" ? null : new MutationObserver(schedule);
    if (history) chats?.observe(history, { childList: true });
    return () => {
      if (frame) window.cancelAnimationFrame(frame);
      rested();
      sizes?.disconnect();
      rows?.disconnect();
      chats?.disconnect();
    };
  }, [groups, width, rootRef]);
  return { marks, scroller };
}

function MarkPeek({ mark, owner }: { mark: InboxMark; owner: string }) {
  const shown = [...mark.items].reverse().slice(0, 3);
  return (
    <div className="nx-inbox-mark-peek" role="tooltip" style={{ top: mark.top + MARK_PX + 4, left: mark.left, width: Math.min(mark.room, 260) }}>
      <span className="nx-inbox-mark-peek-head">{traceLabel(owner, mark.items)}</span>
      {shown.map((item) => (
        <span key={item.id} className="nx-inbox-mark-peek-row">
          <span className="nx-inbox-mark-peek-who">{item.failure ? inboxTitle(item) : item.from}</span>
          {(() => {
            const p = inboxPlace(item);
            return p.kind !== "source" ? (
              <span className="nx-inbox-place" data-kind={p.kind} title={p.title}>{p.label}</span>
            ) : null;
          })()}
          {/* Inline code and references as everywhere else (the safe plain-text path, never markup). */}
          <span className="nx-inbox-mark-peek-snip"><ReferenceText code text={firstLine(item.body, 60)} /></span>
        </span>
      ))}
    </div>
  );
}

function useMeasuredPlace(rootRef: RefObject<HTMLDivElement | null>, active: boolean) {
  const [place, setPlace] = useState<{ top: number; bottom: number; width: number }>({ top: 0, bottom: 0, width: 0 });
  useEffect(() => {
    if (!active) return;
    const root = rootRef.current;
    const shell = root?.parentElement;
    if (!root || !shell) return;
    let frame = 0;
    const measure = () => {
      frame = 0;
      const shellRect = shell.getBoundingClientRect();
      const occlusion = shell.querySelector<HTMLElement>(":scope > .lens-chat-shell-occlusion-top");
      const chrome = shell.querySelector<HTMLElement>(":scope > .lens-chat-shell-bottom-chrome > .lens-chat-shell-bottom-chrome-inner");
      const top = occlusion ? Math.round(occlusion.getBoundingClientRect().height) : 0;
      // The docked composer (with its queue and quote tray): the inbox stops above it.
      const chromeRect = chrome ? chrome.getBoundingClientRect() : null;
      const bottom = chromeRect && chromeRect.height > 0
        ? Math.max(0, Math.round(shellRect.bottom - chromeRect.top))
        : 0;
      const width = Math.round(shellRect.width);
      setPlace((previous) =>
        previous.top === top && previous.bottom === bottom && previous.width === width ? previous : { top, bottom, width });
    };
    const schedule = () => {
      if (frame) return;
      if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
        frame = window.requestAnimationFrame(measure);
      } else {
        measure();
      }
    };
    schedule();
    if (typeof ResizeObserver === "undefined") {
      return () => {
        if (frame) window.cancelAnimationFrame(frame);
      };
    }
    const observer = new ResizeObserver(schedule);
    observer.observe(shell);
    const chrome = shell.querySelector(":scope > .lens-chat-shell-bottom-chrome > .lens-chat-shell-bottom-chrome-inner");
    if (chrome) observer.observe(chrome);
    const occlusion = shell.querySelector(":scope > .lens-chat-shell-occlusion-top");
    if (occlusion) observer.observe(occlusion);
    return () => {
      if (frame) window.cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, [rootRef, active]);
  return place;
}

const linesIn = (list: HTMLElement) => list.querySelectorAll<HTMLElement>(":scope > .nx-inbox-group > *");

export function LaneInbox({
  owner, items, reads, state, setState, onRead, onDismiss, onReply, onOpen, onOpenLane, onOpenJob, onShowInConversation, landings, now: clock,
}: LaneInboxProps) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const tabRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const rowRefs = useRef(new Map<string, HTMLButtonElement>());
  const frameKey = useSurfaceFrameKey();
  const headerSlot = useInboxHeaderSlot(frameKey ?? owner);
  const seated = headerSlot !== null;
  const place = useMeasuredPlace(rootRef, state.open || !seated || items.length > 0);
  const { marks, scroller } = useInboxMarks(rootRef, items, landings, place.width);
  const [markPeek, setMarkPeek] = useState<string | null>(null);
  const narrow = place.width > 0 && place.width < LANE_INBOX_NARROW_PX;
  const now = (clock ?? Date.now)();
  const inboxSummary = useMemo(() => summarizeLaneInbox(items, reads), [items, reads]);
  const counts = inboxSummary.counts;
  const fresh = useMemo(() => freshIds(items, reads), [items, reads]);
  const quiet = inboxSummary.quiet;
  const [peek, setPeek] = useState(false);
  const peekTimer = useRef<number | null>(null);

  // Only a NEW message rings: once, then still.
  const [pulse, setPulse] = useState(0);
  const lastMessages = useRef<number | null>(null);
  useEffect(() => {
    if (!inboxSummary.known) return;
    // Only a new message someone wrote (a DM or a channel post) pulses.
    const messages = newPersonMessages(counts);
    if (lastMessages.current !== null && messages > lastMessages.current) setPulse((value) => value + 1);
    lastMessages.current = messages;
  }, [counts, items, reads]);

  const { open, tab, selectedId, traced, showingItem } = state;
  const list = useMemo(() => groupItems(items, tab, reads, owner, traced), [items, tab, reads, owner, traced]);
  const flat = useMemo(() => list.flatMap((group) => group.items), [list]);
  const selected = flat.find((item) => item.id === selectedId) ?? null;

  const peekOn = useCallback(() => {
    if (peekTimer.current !== null) window.clearTimeout(peekTimer.current);
    peekTimer.current = null;
    setPeek(true);
  }, []);
  const peekOff = useCallback(() => {
    if (peekTimer.current !== null) window.clearTimeout(peekTimer.current);
    peekTimer.current = window.setTimeout(() => setPeek(false), PEEK_CLOSE_MS);
  }, []);
  useEffect(() => () => {
    if (peekTimer.current !== null) window.clearTimeout(peekTimer.current);
  }, []);

  const openPanel = useCallback((tabName: InboxCategory = "dm", id: string | null = null) => {
    returnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setPeek(false);
    setState(() => ({ open: true, tab: tabName, selectedId: id, traced: null, showingItem: false }));
  }, [setState]);
  const close = useCallback(() => {
    setState((previous) => ({ ...previous, open: false, traced: null, showingItem: false }));
  }, [setState]);

  // A trace opened the inbox: focus returns to whatever had it.
  const wasOpen = useRef(false);
  useEffect(() => {
    if (open && !wasOpen.current && !returnFocus.current) {
      returnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    }
    if (!open && wasOpen.current) {
      const target = returnFocus.current && returnFocus.current.isConnected ? returnFocus.current : tabRef.current;
      returnFocus.current = null;
      // The tab is drawn again before it takes focus back.
      window.requestAnimationFrame(() => target?.focus());
    }
    wasOpen.current = open;
  }, [open]);

  // Opening, or switching tab, selects the newest item (wide lanes only: in a
  // narrow lane the list shows first).
  useEffect(() => {
    if (!open || selected || narrow) return;
    const first = flat[0];
    if (first) setState((previous) => ({ ...previous, selectedId: first.id }));
  }, [open, selected, flat, narrow, setState]);

  // Opening an item marks it read (looking at the peek marks nothing).
  useEffect(() => {
    if (!open || !selected) return;
    if (narrow && !showingItem) return;
    if (fresh.has(selected.id)) onRead([selected.id]);
  }, [open, selected, narrow, showingItem, fresh, onRead]);

  // Focus moves into the panel when it opens.
  useEffect(() => {
    if (!open) return;
    const frame = window.requestAnimationFrame(() => {
      const panel = panelRef.current;
      if (!panel || panel.contains(document.activeElement)) return;
      const row = selectedId ? rowRefs.current.get(selectedId) : null;
      (row ?? panel.querySelector<HTMLElement>("[role='tab'][aria-selected='true']") ?? panel).focus();
    });
    return () => window.cancelAnimationFrame(frame);
    // Only on opening.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // Alt+I from the lane (a plain letter would type into the composer). Never
  // from a place that types or holds its own keys: an input, a textarea, a
  // select, an editable or editor surface, or another dialog. Bubble phase,
  // so whatever has focus sees the key first.
  useEffect(() => {
    const shell = rootRef.current?.parentElement;
    if (!shell) return;
    const onKey = (event: KeyboardEvent) => {
      if (!event.altKey || event.ctrlKey || event.metaKey || event.code !== "KeyI" || event.defaultPrevented) return;
      if (keysBelongElsewhere(event.target, rootRef.current)) return;
      event.preventDefault();
      if (open) close();
      else openPanel();
    };
    shell.addEventListener("keydown", onKey);
    return () => shell.removeEventListener("keydown", onKey);
  }, [open, close, openPanel]);

  // Esc closes the inbox only when the inbox has focus (the panel handles
  // that itself) or focus was left on nothing while it is the topmost open
  // layer (a list replaced by an item). Esc from the composer, an editor or
  // another dialog is theirs: never taken.
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      const target = event.target as Node | null;
      if (panelRef.current?.contains(target)) return;
      const inInbox = rootRef.current?.contains(target) ?? false;
      if (!inInbox && target !== document.body) return;
      if (!inInbox && otherOpenLayer(rootRef.current)) return;
      event.preventDefault();
      close();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, close]);

  // A narrow lane: when an item replaces the list, focus goes to its back
  // arrow; back on the list, to the item's row.
  useEffect(() => {
    if (!open || !narrow) return;
    const frame = window.requestAnimationFrame(() => {
      const panel = panelRef.current;
      if (!panel) return;
      if (showingItem) panel.querySelector<HTMLElement>(".nx-inbox-dhead .nx-inbox-icon-btn")?.focus();
      else (selectedId ? rowRefs.current.get(selectedId) : null)?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
    // Only when the item and the list swap.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showingItem]);

  const select = useCallback((id: string, focus = false) => {
    setState((previous) => ({ ...previous, selectedId: id, showingItem: narrow ? true : previous.showingItem }));
    if (focus) window.requestAnimationFrame(() => rowRefs.current.get(id)?.focus());
  }, [narrow, setState]);

  const switchTab = useCallback((next: InboxCategory) => {
    setState((previous) => previous.tab === next ? previous : { ...previous, tab: next, selectedId: null, showingItem: false });
  }, [setState]);

  const onPanelKey = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (narrow && showingItem) setState((previous) => ({ ...previous, showingItem: false }));
      else close();
      return;
    }
    const target = event.target as HTMLElement;
    if (target.closest("input, textarea, [contenteditable='true']") || event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!flat.length) return;
      const index = flat.findIndex((item) => item.id === selectedId);
      const next = Math.max(0, Math.min(flat.length - 1, index + (event.key === "ArrowDown" ? 1 : -1)));
      setState((previous) => ({ ...previous, selectedId: flat[next]!.id }));
      window.requestAnimationFrame(() => rowRefs.current.get(flat[next]!.id)?.focus());
    } else if (event.key === "ArrowRight" || event.key === "ArrowLeft" || event.key === "Home" || event.key === "End") {
      event.preventDefault();
      const at = INBOX_CATEGORIES.indexOf(tab);
      const next =
        event.key === "Home"
          ? INBOX_CATEGORIES[0]!
          : event.key === "End"
            ? INBOX_CATEGORIES[INBOX_CATEGORIES.length - 1]!
            : INBOX_CATEGORIES[Math.max(0, Math.min(INBOX_CATEGORIES.length - 1, at + (event.key === "ArrowRight" ? 1 : -1)))]!;
      switchTab(next);
      if (target.closest('[role="tab"]')) {
        panelRef.current?.querySelector<HTMLButtonElement>(`[role="tab"][data-inbox-tab="${next}"]`)?.focus();
      }
    } else if ((event.key === "r" || event.key === "R") && selected && isPersonMessage(selected)) {
      event.preventDefault();
      onReply(selected);
    } else if ((event.key === "o" || event.key === "O") && selected && isPersonMessage(selected)) {
      event.preventDefault();
      onOpen(selected);
    }
  };

  const peekList = peekItems(items);
  const totals: Record<InboxCategory, number> = {
    dm: itemsOf(items, "dm").length,
    channel: itemsOf(items, "channel").length,
    notification: itemsOf(items, "notification").length,
  };
  const notificationsTotal = itemsOf(items, "notification").length;
  // Until the viewer's read state is known no count is shown at all: every
  // item would otherwise read as new.
  const loading = !inboxSummary.known;
  const tabLabel = loading ? "Inbox, loading" : inboxTabLabel(counts);
  // The peek's notification line: the new ones, else how many there are.
  const peekNotifications = counts.notifications || notificationsTotal;

  const tabContent: ReactNode = loading ? (
    <Inbox aria-hidden="true" className="nx-inbox-tab-glyph" />
  ) : quiet ? (
    <>
      <Inbox aria-hidden="true" className="nx-inbox-tab-glyph" />
      {counts.failed ? <span className="nx-inbox-alert" data-alone="true" aria-hidden="true" /> : null}
    </>
  ) : (
    <>
      <span className="nx-inbox-seg" data-kind="dms" title="Direct messages">
        <Inbox aria-hidden="true" />
        {counts.dms ? <b>{counts.dms}</b> : null}
      </span>
      {counts.channels && !narrow ? (
        <span className="nx-inbox-seg" data-kind="channels" title="Channel posts">
          <Hash aria-hidden="true" />
          <b>{counts.channels}</b>
        </span>
      ) : null}
      {counts.held ? (
        <span className="nx-inbox-seg" data-kind="held">
          <Clock aria-hidden="true" />
          {counts.held}
        </span>
      ) : null}
      <span className="nx-inbox-tab-sep" aria-hidden="true" />
      <span className="nx-inbox-seg" data-kind="notifications">
        <Bell aria-hidden="true" />
        {counts.failed ? <span className="nx-inbox-alert" aria-hidden="true" /> : null}
        {counts.notifications && !narrow ? <span>{counts.notifications}</span> : null}
      </span>
    </>
  );

  // A-002 / A-021: in the lane header when it offers a seat, the trigger is
  // a quiet wordless icon with a subtle unread/held dot (counts stay in aria-label
  // and inside the open panel). Outside a header seat (tests/fallback), keep the pill.
  useEffect(() => registerInboxOpener(frameKey ?? owner, () =>
    openPanel(INBOX_CATEGORIES.find(category => countOf(counts, category) > 0) ?? "dm")),
  [frameKey, owner, openPanel, counts]);
  const seatTab = (tab: ReactNode) => (headerSlot ? createPortal(tab, headerSlot) : tab);
  const hasUnreadOrHeld = !loading && (!quiet || counts.held > 0);
  const effectiveTabContent: ReactNode = seated ? (
    <span className="nx-inbox-header-icon-wrap">
      <Inbox aria-hidden="true" className="nx-inbox-tab-glyph" />
      {counts.failed ? (
        <span className="nx-inbox-header-dot" data-tone="danger" aria-hidden="true" />
      ) : hasUnreadOrHeld ? (
        <span className="nx-inbox-header-dot" data-tone={counts.held > 0 ? "wait" : "accent"} aria-hidden="true" />
      ) : null}
    </span>
  ) : tabContent;

  return (
    <div
      ref={rootRef}
      className="nx-inbox"
      data-testid="nexus-lane-inbox"
      data-narrow={narrow ? "true" : undefined}
      data-open={open ? "true" : undefined}
      style={{ "--nx-inbox-top": `${place.top}px`, "--nx-inbox-bottom": `${place.bottom}px` } as CSSProperties}
    >
      {scroller ? createPortal(<>
      {marks.map((mark) => {
        const newest = [...mark.items].sort((a, b) => b.when - a.when)[0]!;
        const label = `${traceLabel(owner, mark.items)}. Open in the inbox.`;
        return (
          <button
            key={mark.rowId}
            type="button"
            className="nx-inbox-mark"
            data-testid="nexus-inbox-mark"
            data-row-id={mark.rowId}
            aria-label={label}
            title={mark.room < MARK_PEEK_MIN_PX ? label : undefined}
            style={{ top: mark.top, left: mark.left }}
            onMouseEnter={() => setMarkPeek(mark.rowId)}
            onMouseLeave={() => setMarkPeek((current) => (current === mark.rowId ? null : current))}
            onFocus={() => setMarkPeek(mark.rowId)}
            onBlur={() => setMarkPeek((current) => (current === mark.rowId ? null : current))}
            onClick={() => {
              setMarkPeek(null);
              openPanel(newest.category, newest.id);
            }}
          >
            <Identicon name={newest.from} className="nx-inbox-mark-avatar" />
            {mark.items.length > 1 ? <span className="nx-inbox-mark-n">{mark.items.length}</span> : null}
          </button>
        );
      })}
      {(() => {
        const mark = marks.find((candidate) => candidate.rowId === markPeek);
        return mark && !open && mark.room >= MARK_PEEK_MIN_PX ? <MarkPeek mark={mark} owner={owner} /> : null;
      })()}
      </>, scroller) : null}
      {open ? <div className="nx-inbox-scrim" data-testid="nexus-inbox-scrim" onMouseDown={close} /> : null}
      {seatTab(
      <button
        ref={tabRef}
        type="button"
        className="nx-inbox-tab"
        data-quiet={quiet || loading ? "true" : undefined}
        data-loading={loading ? "true" : undefined}
        data-seated={seated ? "true" : undefined}
        aria-label={tabLabel}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-keyshortcuts="Alt+I"
        title={`${tabLabel} (Alt+I)`}
        hidden={open && !seated}
        onMouseEnter={peekOn}
        onMouseLeave={peekOff}
        onFocus={(event) => {
          // Focus given back by the panel closing is not a request to peek;
          // a keyboard visit is.
          if (event.currentTarget.matches(":focus-visible")) peekOn();
        }}
        onBlur={peekOff}
        onClick={() => {
          if (open) close();
          else openPanel(INBOX_CATEGORIES.find((category) => countOf(counts, category) > 0) ?? "dm");
        }}
      >
        {effectiveTabContent}
        {pulse ? <span key={pulse} className="nx-inbox-pulse" aria-hidden="true"><Rings when={pulse} now /></span> : null}
      </button>,
      )}
      {peek && !open ? (
        <div
          className="nx-inbox-peek"
          data-testid="nexus-inbox-peek"
          role="region"
          aria-label="Newest in the inbox"
          onMouseEnter={peekOn}
          onFocus={peekOn}
          onBlur={peekOff}
          onMouseLeave={peekOff}
        >
          <div className="nx-inbox-peek-head">
            <NexusWave />
            <Inbox size={16} aria-hidden="true" />
            Inbox
            <span className="nx-inbox-peek-n">
              {peekNotifications === 1 ? "1 notification" : `${peekNotifications} notifications`}
            </span>
            <button type="button" aria-label="Dismiss inbox preview" onClick={() => setPeek(false)}>
              <X size={14} aria-hidden="true" />
            </button>
          </div>
          {peekList.length ? peekList.map((item) => (
            <Row peek key={item.id} item={item} reads={reads} fresh={fresh.has(item.id)} selected={false} narrow={false} now={now}
              onSelect={() => openPanel(item.category, item.id)} />
          )) : <p className="nx-inbox-empty">Nothing yet.</p>}
          <div className="nx-inbox-peek-foot">
            <button type="button" onClick={() => openPanel(INBOX_CATEGORIES.find((category) => countOf(counts, category) > 0) ?? "dm")}>
              <Inbox size={15} aria-hidden="true" />
              Open inbox
            </button>
            {counts.failed ? <span className="nx-inbox-pill" data-tone="danger">{counts.failed} not delivered</span> : null}
          </div>
        </div>
      ) : null}
      {open ? (
        <div
          ref={panelRef}
          className="nx-inbox-panel"
          data-testid="nexus-inbox-panel"
          data-anchored={seated ? "header" : "corner"}
          role="dialog"
          aria-label={`${owner}'s inbox`}
          tabIndex={-1}
          data-mode={narrow ? (showingItem && selected ? "item" : "list") : "split"}
          data-traced={traced ? "true" : undefined}
          onKeyDown={onPanelKey}
        >
          <div className="nx-inbox-titlebar">
            <span className="nx-inbox-title">{owner}&apos;s inbox</span>
            <span className="nx-inbox-fill" />
            <button type="button" className="nx-inbox-icon-btn" aria-label="Close inbox" onClick={close}>
              <X aria-hidden="true" />
            </button>
          </div>
          <div className="nx-inbox-head">
            <div className="nx-inbox-tabs" role="tablist" aria-label="Inbox">
              {INBOX_CATEGORIES.map((name) => {
                const count = countOf(counts, name);
                const total = totals[name];
                const badge = count || total;
                return (
                  <button
                    key={name}
                    type="button"
                    role="tab"
                    data-inbox-tab={name}
                    className="nx-inbox-ptab"
                    aria-selected={tab === name}
                    tabIndex={tab === name ? 0 : -1}
                    onClick={() => switchTab(name)}
                  >
                    {CATEGORY_TITLE[name]}
                    {badge ? <span className="nx-inbox-count" data-quiet={count === 0 || name === "notification" ? "true" : undefined}>{badge}</span> : null}
                    {name === "notification" && counts.failed ? <span className="nx-inbox-alert" aria-label={`${counts.failed} failed`} /> : null}
                  </button>
                );
              })}
            </div>
          </div>
          {narrow && showingItem && selected ? null : (
            <div ref={listRef} className="nx-inbox-list" role="list" aria-label={CATEGORY_TITLE[tab]}>
              {list.length ? list.map((group) => {
                const rows = group.items.map((item) => (
                  <div role="listitem" key={item.id} data-item={item.id}>
                    <Row
                      item={item}
                      reads={reads}
                      fresh={fresh.has(item.id)}
                      selected={item.id === selectedId && !(narrow && !showingItem)}
                      traced={group.tone === "highlight"}
                      narrow={narrow}
                      now={now}
                      onSelect={() => select(item.id)}
                      onReply={isPersonMessage(item) ? () => onReply(item) : undefined}
                      onOpen={isPersonMessage(item) ? () => onOpen(item) : undefined}
                      onOpenJob={
                        onOpenJob && !isPersonMessage(item) && !item.failure && classifyJobNotice(item.from, item.body).isJobSource
                          ? () => onOpenJob(item.from)
                          : undefined
                      }
                      onShow={onShowInConversation && item.rowKey ? () => onShowInConversation(item) : undefined}
                      rowRef={(node) => {
                        if (node) rowRefs.current.set(item.id, node);
                        else rowRefs.current.delete(item.id);
                      }}
                    />
                  </div>
                ));
                return (
                  <div key={group.key} className="nx-inbox-group" data-tone={group.tone}>
                    {group.label ? (
                      <div className="nx-inbox-group-head" data-tone={group.tone}>
                        {group.tone === "wait" ? <Clock aria-hidden="true" /> : group.tone === "danger" ? <TriangleAlert aria-hidden="true" /> : group.tone === "highlight" ? <Inbox aria-hidden="true" /> : null}
                        <span>{group.label}</span>
                        {group.tone !== "plain" ? <span className="nx-inbox-group-n">{group.items.length}</span> : null}
                      </div>
                    ) : null}
                    {rows}
                  </div>
                );
              }) : (
                <p className="nx-inbox-empty">
                  {totals[tab] ? "" : `No ${CATEGORY_EMPTY[tab]} for ${owner} in this lane yet.`}
                </p>
              )}
            </div>
          )}
          <StackMotion within={listRef} wave="groups" comes="fades" list={tab} pieces={linesIn} nameOf={(line) => line.dataset.item}
            stamp={list.map((group) => [group.key, ...group.items.map(({ id }) => id)].join(" ")).join("\n")} />
          {selected && (!narrow || showingItem) ? (
            <Detail
              item={selected}
              owner={owner}
              narrow={narrow}
              now={now}
              reads={reads}
              onBack={narrow ? () => setState((previous) => ({ ...previous, showingItem: false })) : undefined}
              onReply={() => onReply(selected)}
              onOpen={() => onOpen(selected)}
              onOpenLane={onOpenLane}
              onOpenJob={
                onOpenJob && !isPersonMessage(selected) && !selected.failure && classifyJobNotice(selected.from, selected.body).isJobSource
                  ? () => onOpenJob(selected.from)
                  : undefined
              }
              onDismiss={() => onDismiss(selected.id)}
              {...(onShowInConversation && selected.rowKey ? { onShow: () => onShowInConversation(selected) } : {})}
            />
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
