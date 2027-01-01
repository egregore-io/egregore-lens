// the Notes panel docked on the right edge of the Mock-ups pane, with a leader line from
// each note to its spot (docked-notes design, variant A, approved). It extends the
// run's existing Notes panel (same card parts); notes still come from useRunNotes, unchanged.
import { type CSSProperties, type ReactNode, type RefObject, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useRoomOfCorner } from "@/stores/workbench/cornerRoom";
import type { AttachmentRef } from "@/ports/attachments/AttachmentStore";
import { useRuntimeCommentsPort } from "@/ports/comments/runtimeCommentsPort";
import { MentionText, withMentionOwner, type CommentMentionControl, type MentionCandidate } from "@/ui/features/comments/CommentMentions";
import { DiscussionBox, DiscussionEntries, useDiscussionDraft } from "@/ui/features/comments/Discussion";
import { ResolvedFold, ResolvedLine, useResolvedFold, type ResolvedFoldState } from "@/ui/features/comments/ResolvedFold";
import { ResolveChoice, UnsentNote } from "@/ui/features/comments/UnsentComments";
import { useNoteSend, type NoteSend } from "./useNoteSend";
import { buildReviewMentionControl, reviewStartsWithMention } from "@/ui/features/explorer/review/reviewMentions";
import { useMockupRecipients } from "../useMockupOwner";
import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  Check,
  ChevronLeft,
  ChevronRight,
  CornerDownRight,
  List,
  MessageSquare,
  MessageSquarePlus,
  PanelRightClose,
  Pencil,
  PanelRightOpen,
  X,
} from "lucide-react";
import { runRevision, type DesignRunManifest, type DesignRunSelection } from "./designRunModel";
import { noteLocation, type RunNote } from "./designRunNotes";
import { boxOf, centre, intersect, leaderGeometry, type Box, type LeaderGeometry } from "./leaderLine";

export type DockLayout = "panel" | "rail" | "sheet" | "peek";
type Filter = "open" | "all" | "mine";

const esc = (value: string) => (typeof CSS !== "undefined" && CSS.escape ? CSS.escape(value) : value.replace(/["\\]/g, "\\$&"));

/** The board a note's spot sits on in this view, found in the run's own DOM (never in the guest). */
export function spotOf(body: HTMLElement, id: string) {
  const key = esc(id);
  // Canvas: a board picture's pin, the selected tile first.
  const tilePin = body.querySelector<HTMLElement>(`.dr-tile.is-selected .dr-pin[data-note="${key}"]`)
    ?? body.querySelector<HTMLElement>(`.dr-pin[data-note="${key}"]`);
  if (tilePin) {
    const tile = tilePin.closest<HTMLElement>(".dr-tile");
    return {
      pin: tilePin,
      mark: tile?.querySelector<HTMLElement>(`.dr-spot[data-note="${key}"]`) ?? null,
      clip: tile?.querySelector<HTMLElement>(".dr-frame") ?? tile,
      fold: false,
      revision: tile?.dataset.r ?? null,
    };
  }
  // A Canvas picture shows the page's first screen: a spot below it has a fold marker instead.
  const fold = body.querySelector<HTMLElement>(`.dr-fold[data-note="${key}"]`);
  if (fold) {
    const tile = fold.closest<HTMLElement>(".dr-tile");
    return { pin: fold, mark: null, clip: tile, fold: true, revision: tile?.dataset.r ?? null };
  }
  // A live board (Focus, Structured, Note on a tile): the review layer's own pin and mark, which
  // the board's picker measures in the guest by the note's element key.
  const livePin = body.querySelector<HTMLElement>(`[data-review-pin="${key}"]`);
  if (livePin) {
    const group = livePin.closest<HTMLElement>(".review-page-mark-group");
    return {
      pin: livePin,
      mark: group?.querySelector<HTMLElement>(".review-page-mark") ?? null,
      clip: livePin.closest<HTMLElement>(".mockups-board-clip, .mockups-artboard"),
      fold: false,
      revision: null,
    };
  }
  return null;
}

/** The note's anchor in the dock: an open peek card, its card in the list, or its rail chip. */
function anchorOf(body: HTMLElement, id: string): { el: HTMLElement; chip: HTMLElement | null; list: HTMLElement | null } | null {
  const key = esc(id);
  const peek = body.querySelector<HTMLElement>(`[data-dock-peek="${key}"]`);
  const chip = body.querySelector<HTMLElement>(`[data-rail-chip="${key}"]`);
  if (peek) return { el: peek, chip, list: null };
  const card = body.querySelector<HTMLElement>(`.dr-notes [data-note-card="${key}"]`);
  if (card) return { el: card, chip: null, list: card.closest<HTMLElement>(".dr-notes-list") };
  return chip ? { el: chip, chip, list: null } : null;
}

export type LinkMeasure = {
  geo: LeaderGeometry;
  /** The note has an anchor in the dock (no anchor: the phone's bar; pans still use the spot). */
  anchored: boolean;
  fold: boolean;
  revision: string | null;
  /** The pin's centre and the visible stage, in viewport pixels. */
  point: { x: number; y: number };
  visible: Box;
  /** The stage less any panel lying over it (pans centre the spot here). */
  free: Box;
  /** Where a panel overlaying the stage starts (narrow pane), if one does. */
  panelLeft: number | null;
  pin: HTMLElement;
  mark: HTMLElement | null;
  chip: Box | null;
  peek: Box | null;
};

/** Measure the line for one note now; null when the note has no spot or no anchor in this view. */
export function measureLink(body: HTMLElement, id: string, overlay: boolean): LinkMeasure | null {
  const spot = spotOf(body, id);
  const stage = body.querySelector<HTMLElement>(".dr-stage");
  if (!spot || !stage) return null;
  let visible = boxOf(stage);
  const panel = body.querySelector<HTMLElement>(".dr-notes");
  let panelLeft: number | null = null;
  if (overlay && panel) {
    const p = boxOf(panel);
    if (p.left > visible.left && p.left < visible.left + visible.width) {
      panelLeft = p.left;
      visible = { ...visible, width: p.left - visible.left };
    }
  }
  const free = visible;
  if (spot.clip && !spot.fold) visible = intersect(visible, boxOf(spot.clip));
  const pinBox = boxOf(spot.pin);
  const point = spot.mark && !pinBox.width ? centre(boxOf(spot.mark)) : centre(pinBox);
  const anchor = anchorOf(body, id);
  const origin = boxOf(body);
  let a = anchor ? boxOf(anchor.el) : { left: origin.left + origin.width, top: point.y, width: 0, height: 0 };
  // A card scrolled out of the list keeps its line at the list's edge.
  if (anchor?.list) {
    const l = boxOf(anchor.list);
    const top = Math.min(Math.max(a.top, l.top), l.top + l.height - 16);
    a = { ...a, top, height: Math.max(16, Math.min(a.height, l.top + l.height - top)) };
  }
  const chipOnly = Boolean(anchor && anchor.chip === anchor.el);
  let geo = leaderGeometry({ origin, anchor: a, point, visible, chip: chipOnly });
  if (spot.fold && !geo.off) {
    // Below the picture's first screen: the line ends at a cue on the tile's bottom edge.
    geo = { ...geo, off: true, dir: "down" };
  }
  const peek = anchor?.chip && anchor.el !== anchor.chip ? boxOf(anchor.el) : null;
  return {
    geo, anchored: Boolean(anchor), fold: spot.fold, revision: spot.revision, point, visible, free, panelLeft, pin: spot.pin, mark: spot.mark,
    chip: anchor?.chip ? boxOf(anchor.chip) : null, peek,
  };
}

/**
 * The leader line overlay (an SVG over the run's body, never inside the sandboxed page). It
 * re-measures every frame while a note is linked, so it follows pan, zoom, the guest's own scroll,
 * list scroll and resize.
 */
export function LeaderOverlay(props: {
  bodyRef: RefObject<HTMLElement | null>;
  linked: string | null;
  note: RunNote | null;
  overlay: boolean;
  onCue: (id: string) => void;
  onCueHover: (inside: boolean) => void;
  /** Narrow pane: the spot lies under the overlaying panel; pan it by dx into the uncovered part. */
  onCovered: (id: string, dx: number) => void;
}) {
  const { bodyRef, linked, overlay } = props;
  const [m, setM] = useState<{ id: string; geo: LeaderGeometry; chip: Box | null; peek: Box | null; origin: Box } | null>(null);
  const nudged = useRef<string | null>(null);
  const covered = useRef(props.onCovered);
  covered.current = props.onCovered;
  useLayoutEffect(() => {
    const body = bodyRef.current;
    if (!linked || !body) {
      setM(null);
      nudged.current = null;
      return;
    }
    let last = "";
    let frame = 0;
    const tick = () => {
      const measured = measureLink(body, linked, overlay);
      const next = measured?.anchored ? measured : null;
      const origin = boxOf(body);
      const sig = next ? `${next.geo.d}|${next.geo.off}|${next.chip?.top}|${next.peek?.left}` : "";
      if (sig !== last) {
        last = sig;
        setM(next ? { id: linked, geo: next.geo, chip: next.chip, peek: next.peek, origin } : null);
      }
      if (next && overlay && next.panelLeft !== null && nudged.current !== linked && !next.fold) {
        const v = next.free;
        const insideY = next.point.y >= v.top && next.point.y <= v.top + v.height;
        if (insideY && next.point.x > next.panelLeft - 24) {
          nudged.current = linked;
          covered.current(linked, next.point.x - (v.left + v.width / 2));
        }
      }
      frame = window.requestAnimationFrame(tick);
    };
    tick();
    return () => window.cancelAnimationFrame(frame);
  }, [bodyRef, linked, overlay]);
  if (!m || m.id !== linked) return null;
  const { geo } = m;
  const Arrow = geo.dir === "up" ? ArrowUp : geo.dir === "left" ? ArrowLeft : geo.dir === "right" ? ArrowRight : ArrowDown;
  const where = geo.dir === "up" ? "above" : geo.dir === "left" ? "to the left" : geo.dir === "right" ? "to the right" : "below";
  const quote = props.note?.quote.trim() ?? "";
  const name = quote ? (quote.length > 26 ? `${quote.slice(0, 25)}…` : quote) : `Note ${props.note?.number ?? ""}`;
  return (
    <>
      <svg className="dr-leader" aria-hidden data-testid="leader-line" data-off={geo.off ? "true" : "false"}
        data-end={`${Math.round(geo.ex)},${Math.round(geo.ey)}`} data-start={`${Math.round(geo.ax)},${Math.round(geo.ay)}`}>
        {m.chip && m.peek ? (
          <path className="dr-leader-wire" d={`M${m.chip.left - m.origin.left} ${m.chip.top + m.chip.height / 2 - m.origin.top} L${m.peek.left + m.peek.width - m.origin.left} ${m.chip.top + m.chip.height / 2 - m.origin.top}`} />
        ) : null}
        <path className="dr-leader-halo" d={geo.d} />
        <path className={`dr-leader-wire${geo.off ? " is-dashed" : ""}`} d={geo.d} />
        <circle className="dr-leader-end" cx={geo.ax} cy={geo.ay} r="4" />
        {geo.off ? null : <circle className="dr-leader-spot" cx={geo.ex} cy={geo.ey} r="3" />}
      </svg>
      {geo.off ? (
        <button type="button" className={`dr-cue is-${geo.dir}`} data-act="cue" style={{ left: geo.ex, top: geo.ey }}
          onMouseEnter={() => props.onCueHover(true)} onMouseLeave={() => props.onCueHover(false)}
          onClick={() => props.onCue(m.id)}>
          <Arrow aria-hidden /><span className="dr-clip">{name}</span><span className="dr-cue-k">{where} · click to show</span>
        </button>
      ) : null}
    </>
  );
}

function Avatar({ name, agent }: { name: string; agent: boolean }) {
  return <span className={`dr-av${agent ? " is-agent" : ""}`} aria-hidden>{(name.trim()[0] ?? "?").toUpperCase()}</span>;
}

export type NotesDockProps = {
  run: DesignRunManifest;
  notes: RunNote[];
  current: DesignRunSelection;
  layout: DockLayout;
  /** Focus/Structured: the live board's file. Its notes lead; the rest are dimmed, with no line. */
  livePath: string | null;
  hot: string | null;
  picked: string | null;
  replying: string | null;
  owner?: ReactNode;
  /** The owner of the live board's file: every reply there goes to them. */
  ownerLabel?: string | null;
  /** Send, for waiting notes whose board shows no Send of its own. */
  waiting?: ReactNode;
  listRef: RefObject<HTMLDivElement>;
  onHover: (id: string | null) => void;
  onPick: (note: RunNote) => void;
  onLocate: (note: RunNote) => void;
  onReply: (id: string | null) => void;
  onSend: (note: RunNote, body: string, files: readonly AttachmentRef[]) => Promise<void>;
  onResolve: (note: RunNote) => void | Promise<void>;
  /** The agent whose message opened the mock-up: who gets its comments when it has no other owner. */
  sourceAgent?: string | null;
  /** Comments were sent from a note's own card. */
  onSent?: () => Promise<unknown> | void;
  /** What is opened among the resolved notes, for as long as the page is open. */
  resolvedFold?: ResolvedFoldState;
  onClose: () => void;
  onCollapse: () => void;
  onExpand: () => void;
  onNewNote: () => void;
  onStep: (delta: number) => void;
  onList: () => void;
  /** edit the noted element (Edit turns on and selects it, the note pinned in the inspector). */
  onEditElement?: (note: RunNote) => void;
  /** the rail shows no peek while the inspector is open (the note is pinned in it). */
  noPeek?: boolean;
  /** Rendered inside the workbench right drawer (tabs and close live in the drawer header). */
  hosted?: boolean;
};

const NOBODY: readonly MentionCandidate[] = [];

export function NotesDock(props: NotesDockProps) {
  const { run, notes, current, layout, livePath, hot, picked } = props;
  const [filter, setFilter] = useState<Filter>("open");
  const cornerRoom = useRoomOfCorner();
  const ownFold = useResolvedFold();
  const fold = props.resolvedFold ?? ownFold;
  const open = notes.filter((n) => !n.resolved);
  const linked = hot ?? picked;
  // The boards of one run lie in one folder, so they share a project and its people.
  const { delivery } = useMockupRecipients(notes[0]?.projectId);
  const mentions = useMemo(
    () => buildReviewMentionControl(delivery?.targets ?? [], delivery?.projectManagerLinkId ?? null),
    [delivery],
  );
  const people = mentions?.candidates ?? NOBODY;
  const boardLabel = (n: RunNote) => {
    const board = n.boards.find((b) => b.viewport === current.viewport) ?? n.boards[0];
    return board ? runRevision(run, board.revision)?.label ?? board.revision : "";
  };

  if (layout === "peek") {
    const n = notes.find((x) => x.threadId === picked) ?? open[0];
    if (!n) return null;
    return (
      <div className="dr-peekbar" role="region" aria-label="Note">
        <div className="dr-peekbar-text">
          <div className="dr-row"><Avatar name={n.author} agent={n.authorType === "agent"} /><b>{n.author}</b>
            <small className="dr-clip">#{n.number} · {noteLocation(run, n, current)}</small></div>
          <p><MentionText text={n.body} candidates={people} /></p>
        </div>
        <button type="button" className="dr-b dr-icon" aria-label="Previous note" title="Previous note" onClick={() => props.onStep(-1)}><ChevronLeft aria-hidden /></button>
        <button type="button" className="dr-b dr-icon" aria-label="Next note" title="Next note" onClick={() => props.onStep(1)}><ChevronRight aria-hidden /></button>
        <button type="button" className="dr-b dr-icon" aria-label="All notes" title="All notes" onClick={props.onList}><List aria-hidden /></button>
      </div>
    );
  }

  if (layout === "rail") {
    const groups: { label: string; items: RunNote[] }[] = [];
    for (const n of open) {
      const label = boardLabel(n);
      const last = groups.at(-1);
      if (last?.label === label) last.items.push(n);
      else groups.push({ label, items: [n] });
    }
    const peekNote = linked ? open.find((n) => n.threadId === linked) : undefined;
    return (
      <aside className="dr-notes dr-rail" aria-label="Notes">
        <button type="button" className="dr-b dr-icon" data-act="expand-notes" aria-label="Expand notes" title="Expand notes" onClick={props.onExpand}>
          <PanelRightOpen aria-hidden />
        </button>
        <span className="dr-rail-count">{open.length}</span>
        <div className="dr-rail-list">
          {groups.map((g, gi) => (
            <div key={`${g.label}-${gi}`} className="dr-rail-group">
              <span className="dr-rail-label">{g.label}</span>
              {g.items.map((n) => (
                <button key={n.threadId} type="button" className={`dr-rail-chip${linked === n.threadId ? " is-hot" : ""}`}
                  data-rail-chip={n.threadId} aria-label={`Note ${n.number}`} aria-pressed={picked === n.threadId}
                  onMouseEnter={() => props.onHover(n.threadId)} onMouseLeave={() => props.onHover(null)}
                  onFocus={() => props.onHover(n.threadId)} onBlur={() => props.onHover(null)}
                  onClick={() => props.onPick(n)}>{n.number}</button>
              ))}
            </div>
          ))}
        </div>
        {peekNote && !props.noPeek ? <RailPeek note={peekNote} run={run} current={current} people={people} /> : null}
      </aside>
    );
  }

  const mine = (n: RunNote) => n.authorType === "user";
  const shown = filter === "mine" ? notes.filter(mine) : notes;
  const shownOpen = shown.filter((n) => !n.resolved);
  const shownResolved = shown.filter((n) => n.resolved);
  const card = (n: RunNote, dim = false) => (
    <NoteCard key={n.threadId} {...props} mentions={mentions} note={n} dim={dim} hotNote={linked === n.threadId && !dim && !n.resolved} />
  );
  let list: ReactNode;
  if (livePath) {
    const here = shownOpen.filter((n) => n.path === livePath);
    const other = shownOpen.filter((n) => n.path !== livePath);
    const label = runRevision(run, current.revision)?.label ?? "";
    list = (
      <>
        <div className="dr-grp">This board <span className="dr-chip">{label}</span></div>
        {here.length ? here.map((n) => card(n)) : <div className="dr-empty">No open notes on this board.</div>}
        {other.length ? <><div className="dr-grp">Other boards</div>{other.map((n) => card(n, true))}</> : null}
      </>
    );
  } else {
    list = shownOpen.map((n) => card(n));
  }
  const resolvedOf = (n: RunNote) => ({ id: n.threadId, closedAt: n.closedAt, entries: n.comments });
  const resolvedGroup = (
    <ResolvedFold threads={shownResolved.map(resolvedOf)} shown={fold.shown} onToggle={fold.toggle}>
      {shownResolved.map((n) => (
        <ResolvedLine key={n.threadId} thread={resolvedOf(n)} place={noteLocation(run, n, current)} words={n.body} who={n.author}
          when={n.closedAt ?? n.comments.at(-1)?.createdAt ?? null} open={fold.threads.includes(n.threadId)}
          onToggle={() => fold.toggleThread(n.threadId)}>{card(n)}</ResolvedLine>
      ))}
    </ResolvedFold>
  );
  return (
    <aside className={`dr-notes dr-dock-notes${layout === "sheet" ? " is-sheet" : ""}${props.hosted ? " is-hosted" : ""}`} aria-label="Notes">
      {layout === "sheet" ? <div className="dr-grab" aria-hidden /> : null}
      <div className="dr-notes-top">
        {!props.hosted ? (
          <div className="dr-between"><h2>Notes · {open.length} open</h2>
            <div className="dr-row dr-notes-acts">
              {layout === "panel" ? (
                <button type="button" className="dr-b dr-icon" data-act="collapse-notes" aria-label="Collapse notes" title="Collapse notes" onClick={props.onCollapse}>
                  <PanelRightClose aria-hidden />
                </button>
              ) : null}
              <button type="button" className="dr-b dr-icon" data-act="notes" aria-label="Close notes" title="Close notes" onClick={props.onClose}><X aria-hidden /></button>
            </div>
          </div>
        ) : null}
        <div className="dr-filter" role="group" aria-label="Show">
          {(["open", "all", "mine"] as Filter[]).map((f) => (
            <button key={f} type="button" className={`dr-b${filter === f ? " is-active" : ""}`} aria-pressed={filter === f}
              onClick={() => setFilter(f)}>{f === "open" ? "Open" : f === "all" ? "All" : "Mine"}</button>
          ))}
        </div>
        {/* G2: the owner chip of the live board's file sits in the Notes panel header. */}
        {props.owner ? <div className="dr-owner" data-testid="design-run-owner">{props.owner}</div> : null}
      </div>
      <div className="dr-notes-list" ref={props.listRef} style={props.hosted && cornerRoom ? { "--lens-corner-room": `${cornerRoom}px` } as CSSProperties : undefined}>
        {!notes.length ? <div className="dr-empty">Choose Note, then a spot on any design.</div> : null}
        {list}
        {resolvedGroup}
      </div>
      {props.waiting}
      {layout === "panel" ? (
        <div className="dr-sidefoot">
          <button type="button" className="dr-b dr-btn" data-act="note" aria-label="New note" title="New note" onClick={props.onNewNote}>
            <MessageSquarePlus aria-hidden /><span>New note</span>
          </button>
        </div>
      ) : null}
    </aside>
  );
}

function RailPeek({ note, run, current, people }: {
  note: RunNote;
  run: DesignRunManifest;
  current: DesignRunSelection;
  people: readonly MentionCandidate[];
}) {
  const [top, setTop] = useState<number | null>(null);
  const ref = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    const rail = ref.current?.parentElement;
    const chip = rail?.querySelector<HTMLElement>(`[data-rail-chip="${esc(note.threadId)}"]`);
    if (!rail || !chip) return;
    setTop(chip.getBoundingClientRect().top - rail.getBoundingClientRect().top - 30);
  }, [note.threadId]);
  return (
    <div ref={ref} className="dr-peek" data-dock-peek={note.threadId} style={{ top: top ?? 0, visibility: top === null ? "hidden" : undefined }}>
      <div className="dr-between"><span className="dr-link dr-clip"><CornerDownRight aria-hidden />{noteLocation(run, note, current)}</span><small>#{note.number}</small></div>
      <div className="dr-by"><Avatar name={note.author} agent={note.authorType === "agent"} />{note.author}</div>
      <p><MentionText text={note.body} candidates={people} /></p>
    </div>
  );
}

type NoteCardProps = NotesDockProps & {
  mentions: CommentMentionControl | null;
  note: RunNote;
  dim: boolean;
  hotNote: boolean;
};

/** Only a note with something to send looks up whom its page belongs to. */
function NoteCard(props: NoteCardProps) {
  return !props.note.resolved && props.note.unsent?.length ? <SendingNoteCard {...props} /> : <NoteCardView {...props} />;
}

function SendingNoteCard(props: NoteCardProps) {
  return <NoteCardView {...props} sender={useNoteSend(props.note, props.sourceAgent ?? null)} />;
}

function NoteCardView(props: NoteCardProps & { sender?: NoteSend }) {
  const { note: n, run, current, picked, replying, sender } = props;
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState(false);
  const sendAndResolve = async () => {
    if (await sender?.send()) await props.onResolve(n);
    else await props.onSent?.();
  };
  const resolve = () => {
    if (sender) setAsking(!asking);
    else void props.onResolve(n);
  };
  const composing = replying === n.threadId;
  const port = useRuntimeCommentsPort();
  const draft = useDiscussionDraft(port, n.threadId);
  const save = async (body: string, files: readonly AttachmentRef[]) => {
    setBusy(true);
    try {
      await props.onSend(n, body, files);
      props.onReply(null);
      return true;
    } catch {
      // The run has said why. The words stay.
      return false;
    } finally {
      setBusy(false);
    }
  };
  const sel = picked === n.threadId && !n.resolved && !props.dim;
  const cls = ["dr-note", props.dim ? "is-dim" : "", sel ? "is-sel" : props.hotNote ? "is-hot" : ""].filter(Boolean).join(" ");
  return (
    <div className={cls} id={`dr-thread-${n.threadId}`} data-note-card={n.threadId} tabIndex={0}
      aria-label={`Note ${n.number} by ${n.author}`}
      onMouseEnter={() => props.onHover(n.threadId)} onMouseLeave={() => props.onHover(null)}
      onFocus={(event) => {
        if (event.target === event.currentTarget) props.onHover(n.threadId);
      }}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) props.onHover(null);
      }}
      onKeyDown={(event) => {
        if (event.target === event.currentTarget && (event.key === "Enter" || event.key === " ")) {
          event.preventDefault();
          props.onPick(n);
        }
      }}
      onClick={(event) => {
        // The list of names is drawn outside the card; a choice in it is not a click on the card.
        if (!event.currentTarget.contains(event.target as Node)) return;
        if ((event.target as Element).closest("button, textarea, a, input")) return;
        props.onPick(n);
      }}>
      <div className="dr-between">
        <button type="button" className="dr-b dr-link dr-locate" data-act="locate" title={noteLocation(run, n, current)} aria-label={noteLocation(run, n, current)}
          onClick={() => props.onLocate(n)}><CornerDownRight aria-hidden /><span>{noteLocation(run, n, current)}</span></button>
        <small className="dr-num">#{n.number}</small>
      </div>
      <DiscussionEntries entries={n.comments} projectId={n.projectId} port={port} people={props.mentions?.candidates}
        delivery={(entry) => <UnsentNote entry={entry} unsent={n.unsent} />} />
      {sender && asking ? <ResolveChoice count={n.unsent?.length ?? 0} blocked={sender.blocked} busy={sender.busy} problem={sender.problem}
        onSendAndResolve={() => void sendAndResolve()} onResolve={() => void props.onResolve(n)}
        onCancel={() => setAsking(false)} /> : null}
      {composing ? (
        <div className="dr-compose">
          <DiscussionBox
            port={port}
            draft={draft}
            draftKey={n.threadId}
            label={`Reply to note ${n.number}`}
            placeholder="Reply"
            saveText="Save"
            saveTitle="Save reply"
            saveHint="Save the reply. It goes out with Send."
            busy={busy}
            mentions={withMentionOwner(props.mentions, n.path === props.livePath && !reviewStartsWithMention(draft.text, props.mentions) ? props.ownerLabel : null)}
            focused
            onSave={save}
            onCancel={() => props.onReply(null)}
          />
          <div className="dr-between">
            <button type="button" className="dr-b dr-link" data-act="resolve" aria-label={n.resolved ? "Reopen" : "Resolve"} onClick={resolve}>
              <Check aria-hidden /><span>{n.resolved ? "Reopen" : "Resolve"}</span></button>
          </div>
        </div>
      ) : (
        <div className="dr-between">
          <button type="button" className="dr-b dr-link" data-act="reply" aria-label="Reply" title="Reply" onClick={() => props.onReply(n.threadId)}>
            <MessageSquare aria-hidden /><span>Reply</span></button>
          {props.onEditElement && !n.resolved ? (
            <button type="button" className="dr-b dr-link" data-act="edit-element" aria-label={`Edit element of note ${n.number}`} title="Edit element"
              onClick={() => props.onEditElement?.(n)}><Pencil aria-hidden /><span>Edit element</span></button>
          ) : null}
          <button type="button" className="dr-b dr-link" data-act="resolve" aria-label={n.resolved ? "Reopen" : "Resolve"} title={n.resolved ? "Reopen" : "Resolve"}
            onClick={resolve}><Check aria-hidden /><span>{n.resolved ? "Reopen" : "Resolve"}</span></button>
        </div>
      )}
    </div>
  );
}
