import { afterMovement } from "@/ui/design/motion/moving";
import { FromLine } from "@/ui/design/motion/FromLine";
import { useSideInRail, WindowSide } from "@/ui/workbench/wholeScreen";
import { useShownHere } from "@/ui/workbench/frame/shownHere";
import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ArrowLeft, Bell, Check, ChevronRight, CornerLeftUp, FileText, Lightbulb, Link2, ListTodo, MoreHorizontal, Pencil, SquareArrowOutUpRight, SquareKanban, Trash2, Archive, ChartNoAxesColumn, SearchCheck } from "lucide-react";
import {
  Button, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuPortal, DropdownMenuSub, DropdownMenuSubContent,
  DropdownMenuSubTrigger, DropdownMenuTrigger, IconButton, Input,
} from "@/ui/design/primitives";
import { linkActivation } from "@/ui/design/utils/linkActivation";
import { useLensRuntimeOptional } from "@/runtime";
import {
  CommentThreads, goToSource, projectsDashboardViewRef, ReferenceText, useDocumentNoteMentions, useLayoutPortOptional, useNavigationOptional, useTicketAnalytics,
  type CommentThreadsProps, type ProjectMeta,
} from "@/ui/extensions/host";
import type { ActionTrack } from "@/runtime/types/projects";
import { useFrameHolds, useSurfaceFramePlacement, useSurfaceHeader, type SurfaceHeaderItem } from "@/ui/workbench/frame/surfaceHeader";
import { reportKinds, ReportSaved, useBoardReport, type ReportKind } from "../ReportAction";
import { captureBoardIntent, isDone, itemKind, type BoardIntent } from "./actionBoardColumns";
import { TicketFrameControls, shownTicket, ticketHeaderDeclaration } from "./actionBoardTicketHeader";
import { openLinkedTicketPopup } from "./actionBoardTicketOpen";
import { actionDisplayTitle, criteriaLines, formatActorDisplay, storyProgress, type ActionItem, type ActionStatus, type DraftAction } from "./actionBoardModel";
import { readActionBoardItems } from "./actionBoardStore";
import { CopyAlias, StatusRing, statusStage } from "./ActionBoardShared";
import { TaskDescription, TaskOwnerMark, TaskOwnerPeek, TaskTextField, type TaskOwnerControl } from "./ActionBoardTaskOpen";
import { TicketRowsComing } from "./TicketComing";
import { useIdleReminders } from "./AgentNudges";
import { useFollowUp } from "./FileFollowUp";
import { TicketBelongings } from "./TicketBelongings";
import { TicketFields } from "./TicketFields";
import { HappenedFilterMenu, TicketFace, TicketHappenedList, TicketProgressBox, useTicketHappened } from "./TicketHappened";
import { sentBack, type HappenedFilter } from "./ticketHappenings";
import { useTicketLifecycle } from "./TicketLifecycle";
import { isPersonAssignee } from "./actionBoardListModel";
import { said as inWords, wordOf } from "@/lib/boardWord";
import { TicketOwnerNamesSource, useTicketOwnerDisplay } from "./ticketOwnerNames";
import { useTicketTabs } from "./ticketSeats";
import { useFocusAfterMenu } from "./useFocusAfterMenu";
import { Picture } from "@/ui/theme-views/Picture";
import { TicketOwnerMenu, TicketPriorityMenu, TicketReviewerMenu, TicketStart, TicketStatusMenu, TicketStrip, type TicketClosing } from "./TicketStanding";
import { usePhoneBoard } from "./usePhoneBoard";
import { TicketMates } from "./TicketMates";
import { PhoneSign } from "@/ui/design/patterns/phone";
import { TicketPlace, type TicketParts } from "./TicketPlace";
import "./ticketHalves.css";
import "./ticketPhone.css";

const SUBTASKS_SHOWN = 8;
/** A part of the page, or the tab of another plug-in by its id. */
type Side = "comments" | "updates" | "details" | (string & {});

export type TicketHalvesProps = {
  /** The ticket as it is stored. */
  item: ActionItem;
  /** The tickets above it, root first. */
  path: readonly ActionItem[];
  pathProgress: { done: number; total: number } | null;
  subtasks: readonly ActionItem[];
  owner: { name: string; control: TaskOwnerControl | null; assign?: (id: string) => void };
  manager?: string;
  project: string;
  projects: readonly ProjectMeta[];
  tracks: readonly ActionTrack[];
  track?: string;
  busy: boolean;
  /** Writing the texts where they stand. Done saves them, once. */
  edit: {
    active: boolean;
    blocked: boolean;
    draft: DraftAction;
    /** Something is written that is not saved. */
    dirty: boolean;
    saving: boolean;
    start: () => void;
    save: () => void;
    change: (patch: Partial<DraftAction>) => void;
    /** Leaves without saving; asks first where something was written. */
    escape: () => void;
    asking: boolean;
    discard: () => void;
    goOn: () => void;
  };
  onStatus: (status: ActionStatus, opened: BoardIntent) => void;
  onMoveToIdeas: ((opened: BoardIntent) => void) | null;
  closing: TicketClosing | null;
  /** Changes single fields in place; refused, it rejects with why. */
  onPatch?: (patch: Partial<DraftAction>) => Promise<void>;
  onAddSubtask?: ((title: string, intent: BoardIntent) => Promise<void>) | null;
  onOpenTask?: (item: ActionItem) => void;
  onOpenOwn?: ((item: ActionItem) => void) | null;
  onAudit: (() => void) | null;
  onDelete: (() => void) | null;
  archive: { busy: boolean; error: string; run: (reason: string) => Promise<boolean>; restore: () => void };
  comments: Pick<CommentThreadsProps, "subject" | "delivery" | "initialThreadRef" | "threadOpenRequest">;
  dropped?: { path: string; nonce: number } | null;
  /** What has to be known first: refused saves, somebody else's change, a notice, closing it. */
  notes?: ReactNode;
  /** The controls of a host without a frame. */
  bar?: { back?: () => void; actions?: ReactNode };
  /** Other plug-ins' sections. */
  extensions?: ReactNode;
};

/** How long the hint waits before it is seen (ticketComing.css). */
const COMING_SEEN_MS = 120;

type Extra = { id: string; label: string; icon: ReactNode; run?: () => void; menu?: ReactNode; danger?: boolean };

/** A ticket in two halves: what it is, and what happened. The same page in a pane, in its window and on a phone. */
export function TicketHalves(props: TicketHalvesProps) {
  const { item, edit, owner, comments, onPatch } = props;
  const project = item.egregoreProjectId || null;
  const happened = useTicketHappened(item);
  const tabs = useTicketTabs(item);
  const inRail = useSideInRail();
  const display = useTicketOwnerDisplay();
  const navigation = useNavigationOptional();
  const layout = useLayoutPortOptional();
  const runtime = useLensRuntimeOptional();
  const [view, setView] = useState<{ id: string; side: Side; arrives?: boolean } | null>(null);
  const [asked, setAsked] = useState<string | null>(null);
  const opened = useRef({ id: "", at: 0 });
  if (opened.current.id !== item.id) opened.current = { id: item.id, at: performance.now() };
  const [count, setCount] = useState<{ id: string; open: number; closed: number; begun: boolean } | null>(null);
  const [filter, setFilter] = useState<HappenedFilter>("all");
  const [goTo, setGoTo] = useState<{ id: string } | null>(null);
  const [asking, setAsking] = useState<{ id: string; what: "owner" | "archive" | "delete" } | null>(null);
  const [wide, setWide] = useState(false);
  const said = count?.id === item.id ? count : null;
  const onCount = useCallback((next: { open: number; closed: number; begun: boolean }) => setCount({ id: item.id, ...next }), [item.id]);

  const onAnswered = useCallback(() => setAsked(item.id), [item.id]);

  // It opens on the comments, or on the updates when nobody has said anything yet. Chosen once per ticket, and
  // before either is shown: until then the rows are only hinted at.
  const chosen = view?.id === item.id ? view.side : null;
  // That it was made is no update yet.
  const made = happened.rows.find((row) => row.kind === "line" && row.event.kind === "item.created");
  const spoken = !said || said.open + said.closed > 0 || said.begun;
  const quiet = asked !== item.id ? null : spoken ? false : happened.rows.some((row) => row !== made) ? true : happened.loading ? null : false;
  useLayoutEffect(() => {
    if (chosen !== null || quiet === null) return;
    // Many rows take long to build: the window they stand in arrives first. They only fade in where the hint was seen before.
    return afterMovement(() => setView({ id: item.id, side: quiet ? "updates" : "comments", arrives: performance.now() - opened.current.at > COMING_SEEN_MS }));
  }, [chosen, quiet, item.id]);
  useLayoutEffect(() => {
    if (comments.initialThreadRef || comments.threadOpenRequest) setView({ id: item.id, side: "comments" });
  }, [item.id, comments.initialThreadRef, comments.threadOpenRequest]);
  useEffect(() => { setFilter("all"); setGoTo(null); setWide(false); }, [item.id]);
  const added = tabs.find((tab) => tab.id === chosen);
  // A plug-in that goes takes its tab along.
  const side: Side | null = chosen === null ? null : added || chosen === "updates" || chosen === "details" ? chosen : "comments";
  const arrives = view?.id === item.id && view.arrives ? "" : undefined;

  const back = sentBack(happened.rows);
  const inReview = itemKind(item) === "review";
  const askedId = item.activeReview?.reviewerId ?? "";
  const reviewerName = !askedId ? "" : isPersonAssignee(askedId) ? "You" : display(item.egregoreProjectId, askedId).name || askedId;
  const plannedId = item.plannedReviewerId ?? "";
  const plannedReviewerName = !plannedId ? "" : isPersonAssignee(plannedId) ? "You" : display(item.egregoreProjectId, plannedId).name || plannedId;
  const word = wordOf(item.egregoreProjectId);
  const live = !isDone(item) && itemKind(item) !== "dropped";
  const waits = live && item.blockedByRefs?.find(Boolean);
  // Something stands in the way: the ring says so wherever this ticket is named here.
  const held = live && Boolean(waits || back);
  const report = useBoardReport({ itemId: item.id });
  const analytics = useTicketAnalytics({ ticketRef: item.ref ?? "", ticketTitle: item.title, projectId: project });
  const mentionControl = useDocumentNoteMentions(project).control;
  const agent = item.assignee.type === "profile" ? item.assignee.id : "";
  const reminders = useIdleReminders(agent);
  const followUp = useFollowUp(item);
  const ask = asking?.id === item.id ? asking.what : null;
  // The frame draws the number, the pen and the menu; without one the page has a row of its own.
  const frame = useContext(TicketFrameControls);
  const placement = useSurfaceFramePlacement();
  const phone = usePhoneBoard();
  // A window has no menu of its own to fold into, nor the link that is in it. The phone lists them in the card behind "...".
  const ownMenu = placement === null || placement === "overlay";
  const extras: Extra[] = [
    ...(item.ref ? [{ id: "board", label: "Show on the board", icon: <SquareKanban aria-hidden="true" />, run: () => void goToSource({ kind: "ticket", alias: item.ref! }, {
      ...(layout ? { layout } : {}), ...(navigation ? { navigation } : {}), ...(runtime ? { runtime } : {}),
    }) }] : []),
    ...(props.onOpenOwn && item.ref ? [{ id: "own", label: "Open in its own tab", icon: <SquareArrowOutUpRight aria-hidden="true" />, run: () => props.onOpenOwn!(item) }] : []),
    ...(item.ref && (ownMenu || phone) ? [{ id: "copy", label: "Copy link", icon: <Link2 aria-hidden="true" />, run: () => void navigator.clipboard?.writeText(item.ref!) }] : []),
    ...(report ? [{ id: "report", label: "Write a report", icon: <FileText aria-hidden="true" />, menu: (Object.entries(reportKinds) as [ReportKind, string][]).map(([kind, label]) =>
      <DropdownMenuItem key={kind} disabled={report.busy} onSelect={() => void report.run(kind)}>{label}</DropdownMenuItem>) }] : []),
    ...(analytics ? [{ id: "analytics", label: "See it in Analytics", icon: <ChartNoAxesColumn aria-hidden="true" />, run: analytics }] : []),
    ...(props.onAudit ? [{ id: "audit", label: inWords(item.egregoreProjectId, "Work without a ticket"), icon: <SearchCheck aria-hidden="true" />, run: props.onAudit }] : []),
    ...(reminders && !reminders.failed ? [{ id: "reminders", label: reminders.paused ? `Remind ${owner.name} again` : `Do not remind ${owner.name}`,
      icon: <Bell aria-hidden="true" />, run: reminders.ready ? reminders.toggle : undefined }] : []),
    ...(item.idea && onPatch ? [{ id: "promote", label: "Move to To do", icon: <ListTodo aria-hidden="true" />, run: () => promote() }] : []),
    ...(!item.idea && props.onMoveToIdeas ? [{ id: "ideas", label: "Move to Ideas", icon: <Lightbulb aria-hidden="true" />,
      run: () => props.onMoveToIdeas!(captureBoardIntent(item.egregoreProjectId || "", item.id)) }] : []),
    ...(!item.archivedAt ? [{ id: "archive", label: "Archive…", icon: <Archive aria-hidden="true" />, run: () => setAsking({ id: item.id, what: "archive" }) }] : []),
    ...(props.onDelete ? [{ id: "delete", label: "Delete…", icon: <Trash2 aria-hidden="true" />, run: () => setAsking({ id: item.id, what: "delete" }), danger: true }] : []),
  ];
  const [refused, setRefused] = useState<{ id: string; text: string } | null>(null);
  const patch = (change: Partial<DraftAction>) => {
    setRefused(null);
    onPatch?.(change).catch((cause: unknown) => setRefused({ id: item.id, text: cause instanceof Error ? cause.message : "Lens could not save it." }));
  };
  const promote = () => patch({ idea: false, kind: "ticket", status: "todo" });

  const editing = edit.active;
  const declared = frame?.taskId === item.id ? ticketHeaderDeclaration({
    task: item, onEdit: editing ? edit.save : edit.start, popOut: frame.popOut, keepOpen: frame.keepOpen,
    goToActionBoard: frame.goToActionBoard, dock: frame.dock, editDisabled: edit.blocked ? "Editing unavailable" : undefined,
  }) : null;
  const done = <Button size="sm" variant="primary" className="ticket-key" disabled={edit.saving} onClick={edit.save}>Done</Button>;
  useShownHere(declared && shownTicket(item));
  const framed = useSurfaceHeader(declared && {
    ...declared,
    phoneEdge: true,
    // On the phone the ring stands large under the name.
    ...(held || phone ? { identity: { ...declared.identity, mark: phone ? undefined : <StatusRing status="blocked" /> } } : {}),
    items: [
      ...(declared.items ?? []).flatMap((entry): SurfaceHeaderItem[] => entry.id === "assignee" || entry.id === "priority" ? []
        : entry.id === "edit" && phone ? [{ ...entry, phone: true, content: <PhoneSign label={editing ? "Done" : "Edit"} lit={editing} disabled={Boolean(entry.disabled) || edit.saving}
          onClick={editing ? edit.save : edit.start}>{editing ? <Check aria-hidden="true" /> : <Pencil aria-hidden="true" />}</PhoneSign> }]
        : entry.id === "edit" && editing ? [{ ...entry, label: "Done", content: done }]
          // The page's own row in the menu says the same.
          : entry.id === "go-to-board" ? [] : [entry]),
      ...(ownMenu
        ? [{ id: "more", label: `More ${word} actions`, kind: "tool" as const, content: <MoreMenu word={word} extras={extras} /> }]
        : extras.map(({ id, label, icon, run, menu }): SurfaceHeaderItem => ({
          id, label, icon, fold: "always", kind: "tool", ...(menu ? { menuContent: menu } : {}), ...(run ? { onSelect: run } : {}),
        }))),
    ],
  });

  const story = props.path.at(-1);
  const progress = storyProgress(props.subtasks);
  const ordered = [...props.subtasks].sort((a, b) => Number(isDone(b)) - Number(isDone(a)));
  const waitsFor = waits ? readActionBoardItems().find((row) => row.ref === waits) : undefined;
  const waitingWord = typeof item.metadata.waiting_on === "string" ? item.metadata.waiting_on.trim() : "";
  const criteria = criteriaLines(item.acceptance_criteria);
  const bug = ([["What was reported", "bug_report"], ["Steps", "steps_to_reproduce"], ["Expected", "expected"], ["Actual", "actual"]] as const)
    .flatMap(([label, key]) => { const text = item.metadata[key]; return typeof text === "string" && text.trim() ? [{ label, text }] : []; });
  const person = (id: string) => formatActorDisplay(id, (known) => display(project, known)).name;
  const open = (target: ActionItem) => linkActivation((alternate, from) => {
    if (alternate && openLinkedTicketPopup(target, from)) return;
    props.onOpenTask?.(target);
  });
  const goToReview = () => {
    if (!back) return;
    setFilter("all");
    setView({ id: item.id, side: "updates" });
    setGoTo({ id: back.id });
  };

  const stage = held ? "blocked" : statusStage(item.status, item.egregoreProjectId || "");
  const reviewerPicker = inReview || live ? <TicketReviewerMenu item={item} planned={!inReview}
    name={inReview ? reviewerName : plannedReviewerName} candidates={owner.control?.candidates ?? []}
    onAsk={onPatch ? (reviewerId) => patch({ reviewerId }) : undefined} /> : undefined;
  const parts: TicketParts = {
    Parent: story ? <button type="button" className="ticket-part" {...open(story)}>
      <CornerLeftUp aria-hidden="true" /><span>Part of {story.ref ? `${story.ref}, ` : ""}{actionDisplayTitle(story)}</span>
      {props.pathProgress ? <small>{props.pathProgress.done} of {props.pathProgress.total} done</small> : null}
    </button> : null,
    Heading: editing ? <TaskTextField line autoFocus className="lens-task-title-field" label="Title" placeholder="Title" value={edit.draft.title}
      control={mentionControl} onChange={(title) => edit.change({ title })} onSave={edit.save} onCancel={edit.escape} />
      : <h2>{actionDisplayTitle(item)}</h2>,
    Standing: <Standing key={item.id} {...props} held={held} plannedReviewer={!inReview && plannedId ? reviewerPicker : null}
      onOther={owner.assign ? () => setAsking({ id: item.id, what: "owner" }) : undefined}
      onPriority={onPatch ? (priority) => patch({ priority }) : undefined}
      onPromote={item.idea && onPatch ? promote : undefined}
      onProject={project && navigation ? () => navigation.to(projectsDashboardViewRef(project)) : undefined}
      onField={() => setView({ id: item.id, side: "details" })} />,
    Notes: <>
      {props.notes}
      <FromLine key={`refused ${item.id}`}>{refused?.id === item.id ? <TicketStrip tone="stop" role="alert">Not saved: {refused.text}</TicketStrip> : null}</FromLine>
      {ask === "owner" ? <AskLine label="Owner" ask="Whose is it?" button="Give it" onCancel={() => setAsking(null)}
        onSay={async (name) => { owner.assign?.(name); setAsking(null); }} /> : null}
      {ask === "archive" ? <AskLine label="Archive" ask="Why? For example, the same as another one" button="Archive" busy={props.archive.busy} error={props.archive.error}
        onCancel={() => setAsking(null)} onSay={async (reason) => { if (await props.archive.run(reason)) setAsking(null); }} /> : null}
      <FromLine key={`delete ${item.id}`}>{ask === "delete" ? <TicketStrip tone="stop" actions={<>
        <Button size="sm" variant="destructive" autoFocus onClick={() => { setAsking(null); props.onDelete?.(); }}>Delete</Button>
        <Button size="sm" variant="ghost" onClick={() => setAsking(null)}>Cancel</Button>
      </>}>{inWords(item.egregoreProjectId, "Delete this ticket? This cannot be undone.")}</TicketStrip> : null}</FromLine>
      <FromLine key={`report ${item.id}`}>{report && (report.busy || report.failed || report.result) ? <TicketStrip>
        {report.busy ? "Lens writes the report…" : report.failed ? "Lens could not write the report." : <ReportSaved {...report.result!} />}
      </TicketStrip> : null}</FromLine>
      <FromLine key={`archived ${item.id}`}>{item.archivedAt ? <TicketStrip face={item.archivedBy ? <TicketFace id={item.archivedBy} name={person(item.archivedBy)} projectId={project} /> : undefined}
        actions={<Button size="sm" variant="ghost" disabled={props.archive.busy} onClick={props.archive.restore}>{props.archive.busy ? "Restoring…" : "Restore"}</Button>}>
        <b>Archived{item.archivedBy ? ` by ${person(item.archivedBy)}` : ""}{item.archiveReason ? ":" : ""}</b> {item.archiveReason}
        {item.canonicalItemRef ? <> <ReferenceText text={item.canonicalItemRef} projectId={project} /></> : null}
        {props.archive.error && ask !== "archive" ? ` ${props.archive.error}` : ""}
      </TicketStrip> : null}</FromLine>
      <FromLine key={`waits ${item.id}`}>{waits ? <button type="button" className="ticket-strip" data-tone="stop" disabled={!waitsFor} {...(waitsFor ? open(waitsFor) : {})}>
        <StatusRing status="blocked" /><span><b>Waits for {waits}{waitsFor || waitingWord ? ":" : ""}</b> {waitingWord || (waitsFor ? actionDisplayTitle(waitsFor) : "")}</span><ChevronRight aria-hidden="true" />
      </button> : waitingWord && live ? <TicketStrip tone="stop" face={<StatusRing status="blocked" />}><b>Waits for</b> {waitingWord}</TicketStrip> : null}</FromLine>
      <FromLine key={`back ${item.id}`}>{back && live ? <button type="button" className="ticket-strip" data-tone="stop" onClick={goToReview}>
        <span className="ticket-face"><TaskOwnerMark id={back.who} /></span>
        <span data-cut="" data-coming={!back.text && happened.loading ? "" : undefined}><b>{person(back.who) || "A review"} sent it back{back.text ? ":" : ""}</b> {back.text.split("\n")[0]}</span><ChevronRight aria-hidden="true" />
      </button> : null}</FromLine>
    </>,
    About: <>
      {editing ? <TaskTextField label="Description" placeholder="Say what it is about" value={edit.draft.description}
        control={mentionControl} onChange={(description) => edit.change({ description })} onSave={edit.save} onCancel={edit.escape} />
        : item.description.trim() ? <TaskDescription text={item.description} />
          : <button type="button" className="ticket-quiet-action" disabled={edit.blocked} onClick={edit.start}><Pencil aria-hidden="true" />Say what it is about</button>}
      {bug.map(({ label, text }) => <section key={label}><h3>{label}</h3><TaskDescription text={text} /></section>)}
    </>,
    DoneWhen: editing ? <section><h3>Done when</h3><TaskTextField label="Acceptance criteria" placeholder="It is done when…" value={edit.draft.acceptance_criteria}
      control={mentionControl} onChange={(acceptance_criteria) => edit.change({ acceptance_criteria })} onSave={edit.save} onCancel={edit.escape} /></section>
      : criteria.length ? <section><h3>Done when</h3><ul className="ticket-criteria" aria-label="Acceptance criteria">
        {criteria.map((line, index) => <li key={index} data-done={line.done || undefined}><ReferenceText text={line.text} code projectId={project} /></li>)}
      </ul></section> : null,
    Unsaved: editing && edit.asking ? <TicketStrip actions={<>
      <Button size="sm" variant="destructive" onClick={edit.discard}>Discard</Button>
      <Button size="sm" variant="ghost" autoFocus onClick={edit.goOn}>Keep editing</Button>
    </>}>Discard your changes?</TicketStrip> : editing ? <p className="ticket-edit-state">
      <span role="status">{edit.saving ? "Saving…" : edit.dirty ? "Not saved yet. Done saves it." : ""}</span>
      <button type="button" className="ticket-quiet-action" disabled={edit.saving} onClick={edit.escape}>Cancel</button>
    </p> : edit.dirty ? <TicketStrip actions={<Button size="sm" variant="ghost" disabled={edit.blocked} onClick={edit.start}>Go on</Button>}>
      What you wrote here is not saved.
    </TicketStrip> : null,
    Mates: <TicketMates item={item} open={open} />,
    Subtasks: progress ? <section className="ticket-parts" aria-label="Subtasks">
      <small>Subtasks, {progress.allDropped ? "none left" : `${progress.done} of ${progress.total} done`}</small>
      <ul>{(wide ? ordered : ordered.slice(0, SUBTASKS_SHOWN)).map((row) => <li key={row.id}>
        <button type="button" title={row.ref ?? undefined} {...open(row)}><StatusRing status={row.status} scope={row.egregoreProjectId} /><span>{actionDisplayTitle(row)}</span></button>
        {row.assignee.id ? <TaskOwnerPeek id={row.assignee.id} projectId={row.egregoreProjectId || null} role="Owner of this subtask" /> : null}
      </li>)}</ul>
      {!wide && ordered.length > SUBTASKS_SHOWN ? <button type="button" className="ticket-quiet-action" onClick={() => setWide(true)}>{ordered.length - SUBTASKS_SHOWN} more</button> : null}
    </section> : null,
    Belongings: <TicketBelongings item={item} tests={happened.tests} dropped={props.dropped} onPatch={onPatch} onAddSubtask={props.onAddSubtask} />,
    Extensions: props.extensions,
    Comments: <CommentThreads {...comments} presentation="cards" onOwnPage onAnswered={onAnswered} whileLoading={<TicketRowsComing label="Loading comments" />} label={inWords(item.egregoreProjectId, "Ticket comments")} onCount={onCount}
      threadMenu={followUp ? (thread, entries) => entries[0] ? <DropdownMenuItem onSelect={() => {
        const { author, body } = entries[0]!;
        followUp({ source: thread.alias, sourceLabel: "Comment", author: author.kind === "user" ? "You" : author.label, body });
      }}>Make a {word} of it</DropdownMenuItem> : null : undefined} />,
    Tab: added ? <div className="ticket-seat" role="region" aria-label={added.label}>{added.body}</div> : null,
    Updates: <>
      <TicketHappenedList item={item} read={happened} filter={filter} goTo={goTo} />
      <TicketProgressBox item={item} addUpdate={happened.addUpdate} />
    </>,
    Filter: <HappenedFilterMenu value={filter} onChange={setFilter} />,
    Details: <TicketFields item={item} projects={props.projects} tracks={props.tracks} manager={props.manager} onPatch={onPatch}
      reviewer={item.activeReview?.reviewerId} reviewerLabel={inReview ? "Asked to review" : "Reviewer"} reviewerPicker={reviewerPicker} madeBy={made?.who} lastSeenAt={happened.rows.at(-1)?.at}
      status={<StatusOnly key={item.id} {...props} onPromote={item.idea && onPatch ? promote : undefined} />}
      ownerPicker={<TicketOwnerMenu item={item} name={owner.name} owner={owner.control} onOther={owner.assign ? () => setAsking({ id: item.id, what: "owner" }) : undefined} />} />,
  };
  const show = (id: Side) => setView({ id: item.id, side: id });

  // The same side in its place and, while the ticket takes the whole screen, in the right rail.
  const happenedSide = <WindowSide id="ticket" label={word.charAt(0).toUpperCase() + word.slice(1)} className="ticket-halves" asked={view && view.arrives === undefined ? view : null}>
    <section className="ticket-story-side" aria-label="What happened">
      <nav aria-label={inWords(item.egregoreProjectId, "Ticket sections")}>
        {[{ id: "comments", label: "Comments", mark: said?.open ? <small>{said.open}</small> : null }, { id: "updates", label: "Updates", mark: null }, ...tabs,
          { id: "details", label: "Details", mark: null }].map(({ id, label, mark }) =>
          <button key={id} type="button" aria-pressed={side === id} onClick={() => show(id)}>{label}{mark}</button>)}
        <span />
        {side === "updates" ? parts.Filter : null}
      </nav>
      {/* They stay in place while another part is shown: what is half written is not lost, and new ones are counted. */}
      {side === null ? <div className="ticket-side-part"><TicketRowsComing label="Loading what happened" /></div> : null}
      <div className="ticket-side-part" data-arrives={arrives} hidden={side !== "comments"}>{parts.Comments}</div>
      {added ? <div className="ticket-side-part">{parts.Tab}</div> : null}
      {side === "updates" ? <div className="ticket-side-part" data-arrives={arrives}>{parts.Updates}</div> : null}
      {side === "details" ? parts.Details : null}
    </section>
  </WindowSide>;

  useFrameHolds("ticket");
  return <div className="ticket-halves" data-ticket-halves="">
    <TicketOwnerNamesSource projectIds={[item.egregoreProjectId, ...props.subtasks.map((row) => row.egregoreProjectId)]} />
    {framed ? null : <div className="ticket-top">
      {props.bar?.back ? <IconButton size="icon-sm" variant="ghost" aria-label="Close action detail" title="Close action detail" onClick={props.bar.back}><ArrowLeft aria-hidden="true" /></IconButton> : null}
      <StatusRing status={held ? "blocked" : item.status} scope={item.egregoreProjectId} />
      {item.ref ? <CopyAlias alias={item.ref} what={word} /> : null}
      <span />
      {props.bar?.actions}
      {editing ? done
        : <IconButton size="icon-sm" variant="ghost" aria-label="Edit" title="Edit the title and the text" disabled={edit.blocked} onClick={edit.start}><Pencil aria-hidden="true" /></IconButton>}
      <MoreMenu word={word} extras={extras} />
    </div>}
    <TicketPlace parts={parts} given={{
      place: [props.project, item.ref].filter(Boolean).join(" / "), stage, editing, criteria: criteria.length > 0, comments: said?.open ?? 0,
      side, show, beside: !inRail, tabs: tabs.map(({ id, label }) => ({ id, label })), sections: inWords(item.egregoreProjectId, "Ticket sections"), title: actionDisplayTitle(item),
    }}>
      <div className="ticket-halves-in" data-phone-scroll="" data-alone={inRail || undefined}>
        <article className="ticket-what" aria-label={actionDisplayTitle(item)}>
          <Picture kind="stage" name={stage} />
          {parts.Parent}
          {parts.Heading}
          {parts.Standing}
          {parts.Notes}
          {parts.About}
          {parts.DoneWhen}
          {parts.Unsaved}
          {parts.Subtasks}
          {parts.Belongings}
          {parts.Extensions}
        </article>
        {inRail ? null : happenedSide}
      </div>
    </TicketPlace>
    {inRail ? happenedSide : null}
  </div>;
}

function MoreMenu({ word, extras }: { word: string; extras: readonly Extra[] }) {
  return <DropdownMenu>
    <DropdownMenuTrigger asChild><IconButton size="icon-sm" variant="ghost" aria-label={`More ${word} actions`} title="More"><MoreHorizontal aria-hidden="true" /></IconButton></DropdownMenuTrigger>
    <DropdownMenuContent align="end" className="ticket-more-menu">{extras.map(({ id, label, icon, run, menu, danger }) => menu
      ? <DropdownMenuSub key={id}><DropdownMenuSubTrigger>{icon}{label}</DropdownMenuSubTrigger>
        <DropdownMenuPortal><DropdownMenuSubContent>{menu}</DropdownMenuSubContent></DropdownMenuPortal></DropdownMenuSub>
      : <DropdownMenuItem key={id} disabled={!run} variant={danger ? "destructive" : "default"} onSelect={run}>{icon}{label}</DropdownMenuItem>)}</DropdownMenuContent>
  </DropdownMenu>;
}

/** The parts of a ticket say how it stands. Then it is not started or paused by itself. */
function useOwnLifecycle({ item, subtasks }: TicketHalvesProps) {
  const lifecycle = useTicketLifecycle(item);
  return lifecycle && subtasks.length ? { ...lifecycle, run: null } : lifecycle;
}

function StatusOnly(props: TicketHalvesProps & { onPromote?: () => void }) {
  const { item, busy, closing, onStatus, onPromote } = props;
  const lifecycle = useOwnLifecycle(props);
  return <TicketStatusMenu item={item} busy={busy} lifecycle={lifecycle} closing={closing} onStatus={onStatus} onPromote={onPromote} />;
}

/** The one line that says how it stands; each word in it can be changed. */
function Standing(props: TicketHalvesProps & {
  held: boolean;
  plannedReviewer?: ReactNode;
  onPromote?: () => void;
  onOther?: () => void;
  onPriority?: (priority: ActionItem["priority"]) => void;
  onProject?: () => void;
  onField: () => void;
}) {
  const { item, busy, closing, onStatus, owner, project, track, onOther, onPriority, onPromote, onProject, onField, held, plannedReviewer } = props;
  const lifecycle = useOwnLifecycle(props);
  const phone = usePhoneBoard();
  const [refused, setRefused] = useState<string | null>(null);
  const due = item.dueDate ? new Date(`${item.dueDate.slice(0, 10)}T00:00`) : null;
  const word = (text: string, press?: () => void, title?: string) => press
    ? <button type="button" className="ticket-standing-word" title={title} onClick={press}>{text}</button> : <span className="ticket-standing-word">{text}</span>;
  return <>
    <div className="ticket-standing" role="group" aria-label="How it stands" aria-busy={lifecycle?.busy}>
      <TicketStatusMenu held={held} item={item} busy={busy} lifecycle={lifecycle} closing={closing} onStatus={onStatus} onPromote={onPromote} />
      <TicketOwnerMenu item={item} name={owner.name} owner={owner.control} onOther={onOther} />
      {!phone && plannedReviewer}
      {/* On the phone it stands under Details: the line has room for whose it is and where. */}
      {phone ? null : <TicketPriorityMenu item={item} onChange={onPriority} />}
      {project ? word(project, onProject, `Open ${project}`) : null}
      {track ? word(track, onField) : null}
      {due && !Number.isNaN(due.getTime()) ? word(`Due ${due.toLocaleDateString([], { weekday: "short", day: "numeric", month: "short" })}`, onField) : null}
      <TicketStart item={item} lifecycle={lifecycle} onRefused={setRefused} />
    </div>
    <FromLine>{lifecycle?.other ? <TicketStrip actions={<>
      <Button size="sm" variant="ghost" onClick={lifecycle.other.switchTo}>Pause {lifecycle.other.ref} and start this</Button>
      <Button size="sm" variant="ghost" onClick={lifecycle.other.leave}>Leave it</Button>
    </>}>{lifecycle.agentName} is working on {lifecycle.other.ref} now.</TicketStrip> : null}</FromLine>
    <FromLine>{refused && refused === lifecycle?.blocked ? <TicketStrip>{refused}</TicketStrip> : null}</FromLine>
    <FromLine>{lifecycle?.error ? <TicketStrip tone="stop" role="alert">{lifecycle.error}</TicketStrip> : null}</FromLine>
  </>;
}

function AskLine({ label, ask, button, busy = false, error, onSay, onCancel }: {
  label: string; ask: string; button: string; busy?: boolean; error?: string;
  onSay: (text: string) => Promise<void>; onCancel: () => void;
}) {
  const [text, setText] = useState("");
  const field = useRef<HTMLInputElement>(null);
  useFocusAfterMenu(field);
  return <form className="ticket-add" aria-label={label} onSubmit={(event) => { event.preventDefault(); if (text.trim() && !busy) void onSay(text.trim()); }}
    onKeyDown={(event) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      onCancel();
    }}>
    <Input bare ref={field} aria-label={label} placeholder={ask} value={text} onChange={(event) => setText(event.target.value)} />
    <Button type="submit" size="sm" variant="primary" className="ticket-key" disabled={!text.trim() || busy}>{button}</Button>
    <Button type="button" size="sm" variant="ghost" onClick={onCancel}>Cancel</Button>
    {error ? <span role="alert">{error}</span> : null}
  </form>;
}
