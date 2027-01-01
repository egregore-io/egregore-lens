import { memo, useCallback, useContext, useLayoutEffect, useMemo, useRef, useState, type DragEvent, type HTMLAttributes, type ReactNode } from "react";
import { Ban, ChevronDown } from "lucide-react";
import { Rolls } from "@/ui/design/motion/Rolls";
import { TicketPresenter } from "@/ui/design/patterns";
import { Ribbon, type RibbonPart } from "@/ui/design/primitives";
import { Picture, usePictures } from "@/ui/theme-views/Picture";
import { ProjectReferenceScope } from "@/ui/extensions/host";
import { blockedTitle } from "./ActionBoardBlockedMark";
import { QuickAddButton, QuickAddForm, type QuickCreate } from "./ActionBoardCreation";
import { Owner, ParentCrumb, Talk, UncountedTag, ticketRowOpening, useListContext, type RowProps } from "./ActionBoardList";
import { BoardRowMenu, useBoardRowCloseHost } from "./ActionBoardRowMenu";
import { StatusRing, statusStage } from "./ActionBoardShared";
import { useFoldChoices } from "./ActionBoardViews";
import { AddColumn, ColumnMenu, ColumnRename, DeleteColumnPanel, RekindColumnPanel, useColumnAdminState } from "./BoardColumnAdmin";
import { columnKind, globalDropTarget, isTerminalColumn, statusColumns } from "./BoardColumnsViewport";
import { captureBoardIntent, itemKind, itemScope, reportBoardGesture, useActionColumns, useActionColumnScopes, useActionColumnsRevision, type BoardIntent } from "./actionBoardColumns";
import { formatAge, isBlocked, listSignals, plainUpdate, updateLine, waitsForYes } from "./actionBoardListModel";
import { actionDisplayTitle, statusLabel, type ActionItem, type ActionStatus } from "./actionBoardModel";
import { backendRefusalText } from "./actionBoardStore";
import { stageWords } from "./boardLibraryModel";
import { JiraChip } from "./jira/JiraChip";
import { TicketOwnerNamesSource } from "./ticketOwnerNames";
import { TicketCardSeats } from "./ticketSeats";
import { takesMove } from "./manualMove";
import { CLOSED_STAGE, firstCards, openStages, STAGE_ADD, StageRoom, useStagesThatFit } from "./stageRoom";
import { CardsMotion } from "./CardsMotion";
import { StagesMotion } from "./StagesMotion";
import { AnswerButtons, AnswerNote, type AnswerHandlers } from "./TicketLine";
import { useTicketAnswers, type TicketAnswerState } from "./ticketAnswers";
import { ticketDue } from "./ticketDue";
import { useActionBoardVirtualList } from "./useActionBoardVirtualList";
import { useActionCardDrag } from "./useActionCardDrag";
import "./flowingBoard.css";

/** Which stages stand closed, per board in this browser. */
const CLOSED_STAGES_KEY = "lens.action-board.stages-closed.v1";

type CardProps = Pick<RowProps, "onOpen" | "onCloseTicket" | "onReopenTicket" | "onMoveToIdeas" | "signals" | "discussions" | "now"> & {
  item: ActionItem;
  parent?: ActionItem;
  projectName?: string;
  selected: boolean;
  dragging: boolean;
  whole: boolean;
  onWhole(id: string): void;
  onDragStart(id: string, event: DragEvent<HTMLElement>): void;
  onDragEnd(): void;
  answer?: TicketAnswerState;
  on: AnswerHandlers;
};

/** A ticket as a card: two lines of its title and one of what was last said; what is cut off opens in place. */
const FlowingCard = memo(function FlowingCard({ item, parent, projectName, selected, dragging, whole, onWhole, onDragStart, onDragEnd,
  onOpen, onCloseTicket, onReopenTicket, onMoveToIdeas, signals, discussions, now, answer, on }: CardProps) {
  const title = actionDisplayTitle(item);
  const kind = itemKind(item);
  const needs = signals.needsYou(item);
  const talk = discussions.get(item.id);
  const due = ticketDue(item, now);
  const [near, setNear] = useState(false);
  const approach = () => setNear(true);
  const words = useRef<HTMLDivElement>(null);
  const [cut, setCut] = useState(false);
  useLayoutEffect(() => {
    const box = words.current;
    if (!box || whole) return;
    const measure = () => setCut([...box.children].some(line => line.scrollHeight > line.clientHeight + 1));
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const size = new ResizeObserver(measure);
    size.observe(box);
    return () => size.disconnect();
  }, [item, whole]);
  const drag: HTMLAttributes<HTMLDivElement> = { draggable: true, onDragStart: event => onDragStart(item.id, event), onDragEnd };
  return (
    <TicketPresenter variant="card" className="board-card" role="button" tabIndex={0} selected={selected} {...drag} {...ticketRowOpening(item, onOpen)}
      aria-label={`Open ${item.ref ? `${item.ref} ` : ""}${title}`} data-ticket={item.id} data-dragging={dragging || undefined} data-whole={whole || undefined} onPointerMove={approach} onFocus={approach}>
      <div className="board-card-words" ref={words}>
        <b title={title}>{title}</b>
        {answer?.error ? <small role="alert" data-tone="bad">{answer.error}</small>
          : <small title={updateLine(item) ?? undefined}>{plainUpdate(item) ?? [projectName, formatAge(now - item.updatedAt)].filter(Boolean).join(" · ")}</small>}
      </div>
      <div className="board-card-foot">
        <span className="board-line-faces"><Owner item={item} reviewing={kind === "review"} /></span>
        <span className="board-line-ref">{item.ref ?? ""}</span>
        <ParentCrumb parent={parent} onOpen={onOpen} />
        <JiraChip sync={item.jira} compact />
        {due ? <span className="board-line-due" data-late={due.late || undefined}>{due.label}</span> : null}
        {isBlocked(item) && kind !== "waiting" ? <span className="board-line-blocked" role="img" aria-label={blockedTitle(item.blockedByRefs)} title={blockedTitle(item.blockedByRefs)}><Ban aria-hidden="true" /></span> : null}
        {talk?.open ? <Talk taskId={item.id} discussion={talk} /> : null}
        {item.priority === "urgent" ? <em>Urgent</em> : null}
        {waitsForYes(item, needs) ? <AnswerButtons item={item} answer={answer} on={on} /> : needs ? <span className="board-line-you">You</span> : null}
        <TicketCardSeats item={item} />
        {cut || whole ? (
          <button type="button" className="board-card-grow" aria-expanded={whole} aria-label={`${whole ? "Show less" : "Show all"} of ${item.ref || title}`} title={whole ? "Show less" : "Show all"}
            onClick={() => onWhole(item.id)}><ChevronDown aria-hidden="true" /></button>
        ) : null}
      </div>
      {near && onCloseTicket && onReopenTicket ? <BoardRowMenu item={item} onCloseTicket={onCloseTicket} onReopenTicket={onReopenTicket} onMoveToIdeas={onMoveToIdeas} /> : null}
      {answer?.answer === "not-yet" ? <AnswerNote item={item} answer={answer} on={on} /> : null}
    </TicketPresenter>
  );
});

/** The cards of one open stage; a long one draws only what is in sight. A theme may show only the first ones at first: what needs the person is always among them. */
function StageCards({ items: every, needs, keep, card }: { items: readonly ActionItem[]; needs(item: ActionItem): boolean; /** Cards that stay drawn out of view: in hand, or being written in. */ keep: readonly (string | null)[]; card(item: ActionItem): ReactNode }) {
  const { cards: room } = useContext(StageRoom);
  const [all, setAll] = useState(false);
  const first = firstCards(every, all ? 0 : room, item => keep.includes(item.id) || needs(item));
  const shown = first.map(({ id }) => id).join(" ");
  const items = useMemo(() => first, [every, shown]);
  const entries = useMemo(() => items.map(item => ({ key: item.id, estimatePx: 122, item })), [items]);
  const { containerRef, pendingProbe, virtualize, virtualizer, scrollMargin } = useActionBoardVirtualList(entries, { threshold: 24, overscan: 4, keep });
  return (
    <><div ref={containerRef} className="board-stage-cards" data-all={all || undefined}>
      {pendingProbe ? null : virtualize ? (
        <div style={{ position: "relative", blockSize: virtualizer.getTotalSize() }}>
          {virtualizer.getVirtualItems().map(row => entries[row.index] && (
            <div key={row.key} data-index={row.index} ref={virtualizer.measureElement} className="board-stage-slot"
              style={{ position: "absolute", insetInline: 0, insetBlockStart: 0, transform: `translateY(${row.start - scrollMargin}px)` }}>{card(entries[row.index].item)}</div>
          ))}
        </div>
      ) : items.map(item => <div key={item.id} className="board-stage-slot">{card(item)}</div>)}
    </div>
    {room > 0 && every.length > room ? <button type="button" className="lens-view-more board-stage-all" aria-expanded={all} onClick={() => setAll(!all)}>{all ? "Show less" : `Show all ${every.length}`}</button> : null}</>
  );
}

/** Every stage side by side under one ribbon. A stage opens and closes on its name; closed it is its number and its name, and still takes a card. */
export function FlowingBoard({ items, allItems, scope = null, finished, projectNames, selectedId, onOpen, onMove, onQuickCreate }: {
  items: ActionItem[];
  allItems: ActionItem[];
  /** A project's own board, or null for the board of all projects. */
  scope?: string | null;
  /** Stages of finished work stand here as well. */
  finished: boolean;
  projectNames: ReadonlyMap<string, string>;
  selectedId: string | null;
  onOpen: RowProps["onOpen"];
  onMove(id: string, status: ActionStatus, intent: BoardIntent): void | Promise<void>;
  onQuickCreate?: QuickCreate;
}) {
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState<BoardIntent | null>(null);
  const [wholeCards, setWholeCards] = useState<ReadonlySet<string>>(() => new Set());
  const grid = useRef<HTMLDivElement>(null);
  const drawRibbon = useRef<(() => void) | null>(null);
  const moving = useRef<StagesMotion>(null);
  const board = useActionColumns(scope ?? "", scope !== null);
  const editable = scope !== null && board.state !== "unavailable";
  const admin = useColumnAdminState(scope ?? "", setError);
  const revision = useActionColumnsRevision();
  useActionColumnScopes(scope === null ? allItems.map(itemScope) : [scope]);
  const parents = useMemo(() => new Map(allItems.map(item => [item.id, item])), [allItems]);
  const context = useListContext(scope);
  const signals = useMemo(() => listSignals(context), [context]);
  const close = useBoardRowCloseHost({ items: allItems, onError: setError });
  const answers = useTicketAnswers(allItems, setError);
  const columns = useMemo(() => statusColumns(items, scope).filter(column => finished || !isTerminalColumn(column)), [items, scope, finished, revision]);
  const closed = useFoldChoices(CLOSED_STAGES_KEY, scope, status => {
    const kind = columnKind(columns.find(column => column.status === status) ?? { status, items: [] });
    return kind !== "active" && kind !== "review";
  });
  const inWork = (status: string) => [adding?.target, admin.renaming, admin.deleting, admin.rekinding?.id].includes(status);
  const isWanted = (status: string) => !closed.isFolded(status) || inWork(status);
  // What the person opened last, so that it is not the one that gives way.
  const [lately, setLately] = useState<readonly string[]>([]);
  const fit = useStagesThatFit(grid, columns.length, editable);
  const wanted = columns.filter(({ status }) => isWanted(status));
  const needing = (tickets: readonly ActionItem[]) => tickets.filter(item => signals.needsYou(item)).length;
  const kept = wanted.length > (fit ?? Infinity)
    ? openStages(wanted.map(({ status, items: tickets }) => ({ status, held: inWork(status), needs: needing(tickets), tickets: tickets.length })), fit ?? 1, lately) : null;
  const isOpen = (status: string) => kept ? kept.has(status) : isWanted(status);
  const toggle = (status: string, wide: boolean) => {
    setLately(last => [...(wide ? [] : [status]), ...last.filter(one => one !== status)]);
    closed.toggleFold(status, wide);
  };
  const latest = useRef({ onOpen, onMove });
  latest.current = { onOpen, onMove };
  const open = useCallback<RowProps["onOpen"]>((id, target, from) => latest.current.onOpen(id, target, from), []);
  const whole = useCallback((id: string) => setWholeCards(cards => {
    const next = new Set(cards);
    if (!next.delete(id)) next.add(id);
    return next;
  }), []);
  const drag = useActionCardDrag(items, (item, status, started) => {
    const target = scope === null ? globalDropTarget(item, status) : status;
    if (item.status === target) return;
    if (!target) return setError(`${actionDisplayTitle(item)}: its board has no stage like ${stageWords(statusLabel(status))}.`);
    setError(null);
    reportBoardGesture(started, Promise.resolve(latest.current.onMove(item.id, target, started)), setError, backendRefusalText);
  }, true);
  const inHand = drag.draggedId ? parents.get(drag.draggedId) : undefined;
  /** The stage where the card in hand is can take it back; the others only what may be moved by hand. */
  const refuses = (status: string, tickets: readonly ActionItem[]) => Boolean(inHand && !tickets.includes(inHand) &&
    !takesMove(inHand, scope === null ? globalDropTarget(inHand, status) : status, allItems));
  const stageOf = (status: string) => statusStage(status, scope ?? "");
  const stages = () => [...grid.current?.querySelectorAll<HTMLElement>(":scope > .board-stage") ?? []];
  const plan = (canvas: HTMLCanvasElement) => {
    const start = canvas.getBoundingClientRect().left;
    // Finished work is not on its way any more: the ribbon ends before it.
    const parts = stages().flatMap((stage, n): RibbonPart[] => {
      const column = columns[n], { left, width } = stage.getBoundingClientRect();
      return column && !isTerminalColumn(column) ? [{ at: left - start + (moving.current?.widthOf(stage, width) ?? width) / 2, amount: column.items.length, stage: stageOf(column.status) }] : [];
    });
    return { from: 0, parts };
  };
  const cards = useMemo(() => columns.map(({ status, items: tickets }) => [status, ...tickets.map(({ id }) => id)].join(" ")).join("\n"), [columns]);
  const pictures = usePictures();
  const opened = wanted.length;
  return (
    <ProjectReferenceScope inActionBoard ticketTarget="rail" projectId={scope}>
      <TicketOwnerNamesSource projectIds={scope === null ? items.map(item => item.egregoreProjectId) : [scope]} />
      {error ? <p className="lens-board-columns-error" role="alert">{error}</p> : null}
      {close.noticeBanner}
      {scope !== null && !editable ? <p className="lens-board-columns-error" role="status">This board’s own stages could not be read. The usual ones are shown and cannot be changed.</p> : null}
      <div ref={grid} className="board-flow" role="group" aria-label="Stages" data-folds={columns.some(({ status }) => !isOpen(status)) || undefined}
        style={{ gridTemplateColumns: [...columns.map(({ status }) => isOpen(status) ? "minmax(var(--board-stage-room, 16.375rem), 1fr)" : `${CLOSED_STAGE}rem`), ...(editable ? [`${STAGE_ADD}rem`] : [])].join(" ") }}>
        {pictures ? null : <Ribbon way="across" className="board-flow-ribbon" stages={columns.map(({ status }) => stageOf(status))} plan={plan} beside={stages} draws={drawRibbon} />}
        {columns.map(({ status, items: tickets, column, label }) => {
          const name = stageWords(column?.name ?? label ?? statusLabel(status)), wide = isOpen(status);
          const needs = kept && !wide ? needing(tickets) : 0;
          const addable = editable && onQuickCreate && column?.kind === "not_started" && (status === "backlog" || status === "todo");
          return (
            <section key={status} className="board-stage" data-stage={status} data-open={wide || undefined} data-needs={needs || undefined} aria-label={name}
              {...(refuses(status, tickets) ? { "data-refuses": "" } : drag.columnProps(status))}>
              <header className="board-stage-head">
                <Picture kind="stage" name={stageOf(status)} />
                {column && admin.renaming === column.id ? <ColumnRename column={column} admin={board.admin} state={admin} /> : (
                  <button type="button" className="board-stage-name" aria-expanded={wide} disabled={wide && opened === 1}
                    title={wide ? opened === 1 ? "One stage stays open" : `Close ${name}` : `Open ${name}${needs ? `, ${needs} need you` : ""}`} onClick={() => toggle(status, wide)}>
                    <StatusRing status={status} scope={scope ?? ""} /><b><Rolls>{tickets.length}</Rolls></b><span className="board-stage-words">{name}</span><ChevronDown aria-hidden="true" />
                  </button>
                )}
                {wide ? <>
                  {column?.counts_in_metrics === false ? <UncountedTag /> : null}
                  {addable ? <QuickAddButton name={name} open={adding?.target === status} onToggle={() => setAdding(adding?.target === status ? null : captureBoardIntent(scope ?? "", status))} /> : null}
                  {column && editable ? <ColumnMenu column={column} board={board} admin={board.admin} state={admin} /> : null}
                </> : null}
              </header>
              {wide ? <>
                {column && admin.deleting === column.id ? <DeleteColumnPanel column={column} board={board} count={tickets.length} admin={board.admin} state={admin} /> : null}
                {column && editable ? <RekindColumnPanel column={column} board={board} admin={board.admin} state={admin} /> : null}
                {adding?.target === status && onQuickCreate ? <QuickAddForm key={status} intent={adding} create={onQuickCreate} onClose={() => setAdding(null)} /> : null}
                <StageCards items={tickets} needs={item => signals.needsYou(item) !== null} keep={[drag.draggedId, ...answers.answers.keys()]} card={item => (
                  <FlowingCard item={item} parent={item.parent_id ? parents.get(item.parent_id) : undefined} projectName={scope === null ? projectNames.get(item.egregoreProjectId ?? "") : undefined}
                    selected={selectedId === item.id} dragging={drag.draggedId === item.id} whole={wholeCards.has(item.id)} onWhole={whole}
                    onDragStart={drag.handleCardDragStart} onDragEnd={drag.clear} onOpen={open} signals={signals} discussions={context.discussions} now={context.now}
                    onCloseTicket={close.openClose} onReopenTicket={close.openReopen} onMoveToIdeas={close.moveToIdeas}
                    answer={answers.answers.get(item.id)} on={answers.on} />
                )} />
              </> : null}
            </section>
          );
        })}
        {editable ? <div className="board-stage-add"><AddColumn admin={board.admin} state={admin} /></div> : null}
        <CardsMotion within={grid} hand={drag.landed} stamp={cards} />
        <StagesMotion ref={moving} within={grid} ribbon={drawRibbon} stamp={fit === null ? "" : columns.map(({ status }) => `${status}:${isOpen(status)}`).join()} />
      </div>
      {close.dialog}
      {answers.runs}
    </ProjectReferenceScope>
  );
}
