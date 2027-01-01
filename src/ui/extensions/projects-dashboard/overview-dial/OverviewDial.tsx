// The project at a glance in Obsidian Deco: the big card with the headline and
// the dial, and below it a card for each part of the project. All of it stands
// in one window. An opened card takes the room below the big card, nothing
// else moves.
import { timeOfDay } from "@/ui/design/utils/dayClock";
import { Picture } from "@/ui/theme-views/Picture";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ArrowRight, MessagesSquare } from "lucide-react";
import { Identicon } from "@/ui/design/primitives";
import { needsOversight } from "@/runtime/types/boardStatus";
import { knownActionItemKind, useOperatorIdentity, type PersistedActionItem as Ticket, type ProjectActivityEntry } from "@/ui/extensions/host";
import { useProjectNerveIndex } from "../../project-wiki/nerveIndex";
import { useNerveCatalogue } from "../../project-wiki/nerveHomeApi";
import { nerveSectionIcon } from "../../project-wiki/nerveSectionIcons";
import { collectionTones, directoryRow } from "../../project-wiki/directoryModel";
import type { ProjectWikiKind } from "../../project-wiki/projectWikiModel";
import { TicketOwnerNamesSource } from "../../ticketOwnerNames";
import type { OverviewFleet } from "../OverviewRightColumn";
import { overviewStorage } from "../overviewWidth";
import { decoActivityCaption, projectAuthor } from "../projectActivityDisplay";
import { useProjectActivity } from "../useProjectActivity";
import { changeDays, changeWord, changeWords, CHANGE_DAYS, dayStart, dayTitle, lastHours, type Change, type ChangeKind } from "./changes";
import { Dial, type DialAgent, type DialWords } from "./Dial";
import { Hills } from "./Hills";
import { mattersOf, NeedsPlate, type Needs } from "./Needs";
import { ageOf, Card, Counts, Line, Lines, Quiet, StageSign, usePersonName, type Count, type Part, type Stage } from "./parts";
import type { OverviewThread } from "./threads";
import { OverviewPlace, Room, type OverviewParts } from "./OverviewPlace";
import { useCardMotion } from "./useCardMotion";
import { useProjectChanges, type ProjectChanges } from "./useProjectChanges";
import "./overviewDial.css";

export type OverviewDialProps = {
  projectId: string;
  /** Which of the covers is the project's. */
  cover: number;
  /** The project's tickets, newest first; those on the way; those closed. */
  tickets: Ticket[]; current: Ticket[]; closed: Ticket[];
  /** All that count. Null: not known. */
  total: number | null;
  unavailable: boolean;
  fleet: OverviewFleet;
  needs: Needs;
  /** Null while they are read or could not be read. */
  threads: readonly OverviewThread[] | null;
  tracks: ReactNode;
  folders: ReactNode;
  onOpen(id: string): void;
  onActivity(entry: ProjectActivityEntry): void;
  onQueue?(): void;
  onStatistics?(): void;
  onTeam?(): void;
  onJobs?(): void;
  onThreads?(): void;
  onThread?(thread: OverviewThread): void;
  onSection?(section: string | null): void;
  onPage?(page: { kind: ProjectWikiKind; slug: string; title: string; section: string }): void;
};

const STAGE_OF: Record<ChangeKind, Stage> = { closed: "done", new: "new", review: "review", started: "active", blocked: "blocked" };
const STAGES = [["blocked", "blocked"], ["review", "in review"], ["active", "in progress"]] as const;
type OnTheWay = typeof STAGES[number][0];
const FIRST_LINES = 40, FIRST_CLOSED = 6;
const many = (count: number, one: string, more = one + "s") => (count === 1 ? one : more);

/** Null: paused. It stands still on purpose and is not on the way. */
export function stageOf(ticket: Ticket): OnTheWay | null {
  if (ticket.blocked) return "blocked";
  if (ticket.status === "paused") return null;
  const kind = knownActionItemKind(ticket);
  return kind === "waiting" ? "blocked" : kind === "review" || kind === "active" ? kind : null;
}

function usePutAway(projectId: string, needs: Needs) {
  const key = `overview:needs-away:${projectId}`;
  const [away, setAway] = useState(() => {
    const saved = overviewStorage.readJson<unknown>(key, []);
    return Array.isArray(saved) ? saved.filter((entry): entry is string => typeof entry === "string") : [];
  });
  const keys = mattersOf(needs).map(matter => matter.key);
  const save = (next: string[]) => {
    setAway(next);
    try { overviewStorage.writeJson(key, next); } catch { /* It stays away until the page is left. */ }
  };
  // Only what was there is put away. Anything new brings the card back.
  return { away: keys.length > 0 && away.length > 0 && keys.every(each => away.includes(each)), put: () => save(keys), back: () => save([]) };
}

export function OverviewDial(props: OverviewDialProps) {
  const { projectId, unavailable, fleet, needs, onStatistics, onQueue, onOpen } = props;
  const { now } = needs;
  const root = useRef<HTMLDivElement>(null), room = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState<Part | null>(null);
  const mark = useCardMotion(room, open);
  const nameOf = usePersonName(projectId);
  const changes = useProjectChanges(projectId);
  const { away, put, back } = usePutAway(projectId, needs);
  const waits = (needs.count > 0 || needs.receipts.length > 0) && !away;
  const turn = (part: Part) => { mark(part); setOpen(open === part ? null : part); };
  const go = (part: Part) => {
    if (part === "needs" && away) back();
    if (part !== open) turn(part);
  };

  // A card without anything left closes by itself.
  const shown = open === "needs" && !waits ? null : open;
  useEffect(() => { if (open !== shown) setOpen(shown); }, [open, shown]);
  useEffect(() => {
    if (!shown) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      const from = event.target as Node;
      if (from !== document.body && !root.current?.contains(from)) return;
      event.preventDefault();
      mark(shown);
      setOpen(null);
    };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [mark, shown]);

  const work = useMemo(() => {
    const stages: Record<OnTheWay, Ticket[]> = { blocked: [], review: [], active: [] };
    for (const ticket of props.current) {
      const stage = stageOf(ticket);
      if (stage) stages[stage].push(ticket);
    }
    const ahead = props.tickets.filter(ticket => knownActionItemKind(ticket) === "not_started" && !ticket.blocked).length;
    const paused = props.current.filter(ticket => stageOf(ticket) === null).length;
    return { ...stages, ahead, paused, onTheWay: [...stages.blocked, ...stages.active, ...stages.review] };
  }, [props.current, props.tickets]);
  const partial = props.total === null && !unavailable;

  const today = dayStart(now);
  const days = useMemo(() => changeDays(changes.rows, today, changes.since), [changes.rows, changes.since, today]);
  const hour = new Date(now).setMinutes(0, 0, 0);
  const hours = useMemo(() => lastHours(changes.rows, hour), [changes.rows, hour]);

  const [revision, reload] = useState(0);
  const { sections: listed } = useNerveCatalogue(projectId, 0, false);
  const index = useProjectNerveIndex(projectId, revision, listed);
  const pages = useMemo(() => {
    const sections = (index.sections ?? []).filter(section => section.docs?.length)
      .sort((a, b) => b.docs!.length - a.docs!.length);
    return { sections, rows: sections.flatMap(section => section.docs!.map(doc => ({ section, ...directoryRow(doc, section.id) })))
      .sort((a, b) => b.doc.updated_at - a.doc.updated_at) };
  }, [index.sections]);
  const pageCount = index.total === null ? null : pages.rows.length;

  const members = fleet.linked ?? [];
  const agentsKnown = !fleet.sourceUnknown || members.length > 0;
  const working = members.filter(member => member.state === "working").length;
  const agents: DialAgent[] = members.map(member => ({
    id: member.id, name: member.name, working: member.state === "working", text: member.text ?? (member.state === "working" ? "Working" : member.role ?? ""),
  }));

  const review = work.review.length, active = work.active.length;
  const n = review || active || work.ahead;
  const lead = work.review[0] ?? work.active[0] ?? work.onTheWay[0];
  const changesToday = changes.state === "ready" ? days[CHANGE_DAYS - 1].rows.length : "—";
  const talks = props.threads?.filter(thread => thread.open).length;
  const words: DialWords = {
    threads: [talks ?? "—", many(talks ?? 0, "open thread")],
    tickets: [unavailable ? "—" : work.onTheWay.length, `${many(work.onTheWay.length, "ticket")} on the way`],
    agents: [agentsKnown ? members.length : "—", `${many(members.length, "agent")}${working ? `, ${working} working` : ""}`],
    pages: [pageCount ?? "—", many(pageCount ?? 0, "page")],
    changes: [changesToday, `${many(Number(changesToday), "change")} today`],
    needs: [`${needs.count}${needs.unknown ? "+" : ""}`, needs.count === 1 ? "thing needs you" : "things need you"],
  };
  const shared = { now, turn, nameOf };
  const parts: OverviewParts = {
    Headline: <>
      <h1>{unavailable ? "Board unavailable" : n ? <>{n}{partial && "+"} {many(n, "ticket")}<br />{review ? "in review" : active ? "in progress" : "open"}</>
          : partial ? "Waiting for updates" : "No open tickets"}</h1>
      {lead && !unavailable && <p title={lead.title}>{lead.title}</p>}
    </>,
    Keys: <div className="od-keys">
        {(onQueue || lead) && <button type="button" data-main="" onClick={onQueue ?? (() => onOpen(lead.id))}>View queue <ArrowRight aria-hidden="true" /></button>}
        {onStatistics && <button type="button" onClick={onStatistics}>Statistics</button>}
      </div>,
    Dial: <Dial root={root} now={now} hours={hours} waiting={needs.count} away={away} agents={agents} words={words} opened={shown} open={go}
        tickets={STAGES.map(([stage]) => ({ key: stage, stage, count: unavailable ? 0 : work[stage].length }))}
        pages={pages.sections.map(section => ({ key: section.id, count: section.docs!.length, tone: collectionTones[section.id] }))} />,
    Needs: waits && <NeedsPlate needs={needs} open={shown === "needs"} turn={() => turn("needs")} putAway={put} />,
    Tickets: <TicketsCard {...props} {...shared} open={shown === "tickets"} work={work} />,
    Changes: <ChangesCard {...props} {...shared} open={shown === "changes"} changes={changes} days={days} count={changesToday} />,
    Agents: <AgentsCard {...props} {...shared} open={shown === "agents"} working={working} known={agentsKnown} changes={changes.rows} />,
    Pages: <Card part="pages" count={pageCount ?? "—"} words={many(pageCount ?? 0, "page")} open={shown === "pages"} turn={turn}
        link={props.onSection && { label: "Nerve Center", go: () => props.onSection!(null) }}>
        <Counts items={pages.sections.slice(0, shown === "pages" ? undefined : 3).map((section): Count => ({
          key: section.id, count: section.docs!.length, word: section.label.toLowerCase(), go: props.onSection && (() => props.onSection!(section.id)),
        }))} />
        {index.failed && <Quiet>Some pages could not be read. <button type="button" onClick={() => reload(value => value + 1)}>Try again</button></Quiet>}
        {!index.failed && pageCount === null && <Quiet>Reading the pages…</Quiet>}
        {pageCount === 0 && <Quiet>No pages yet.</Quiet>}
        <Opened open={shown === "pages"}>
          <Lines all={shown === "pages"} rows={pages.rows.slice(0, FIRST_LINES).map(({ doc, section, title, author }) => {
            const Icon = nerveSectionIcon(section.id);
            return <Line key={`${doc.kind}/${doc.slug}`} sign={<Icon aria-hidden="true" />} title={title}
              detail={[section.label, author !== "Author unlisted" && author].filter(Boolean).join(", ")} end={ageOf(doc.updated_at, now)}
              onClick={props.onPage && (() => props.onPage!({ kind: doc.kind === "plans" || doc.kind === "reports" ? doc.kind : "docs", slug: doc.slug, title, section: section.id }))} />;
          })} />
          {shown === "pages" && <div className="od-more">{props.folders}</div>}
        </Opened>
      </Card>,
    Threads: <ThreadsCard {...props} {...shared} open={shown === "threads"} />,
  };
  const later = props.tickets.filter(ticket => ticket.status === "backlog" && !ticket.blocked).length;
  const stages = [["backlog", "Later", later], ["todo", "To do", work.ahead - later], ["in_progress", "In progress", active], ["in_review", "In review", review], ["blocked", "Blocked", work.blocked.length]] as const;
  return <div ref={root} className="overview-dial" data-waits={needs.count > 0 ? "" : undefined}>
    <TicketOwnerNamesSource projectIds={[projectId]} />
    <OverviewPlace parts={parts} room={{ within: room, waits, opened: shown }} given={{
      cover: props.cover, leader: lead && !unavailable ? nameOf(lead.assignee?.id) : null, board: onQueue, opened: shown, open: go,
      done: props.total === null ? null : props.closed.length, total: props.total, onTheWay: work.onTheWay.length,
      stages: unavailable ? [] : stages.map(([name, label, count]) => ({ name, label, count })),
      away: away ? { words: `${needs.count} ${needs.count === 1 ? "thing needs you" : "things need you"}`, back: () => go("needs") } : null,
    }}>
      <section className="od-hero">
        <Picture kind="project" index={props.cover} />
        <div className="od-headline">
          {parts.Headline}
          {parts.Keys}
        </div>
        {parts.Dial}
      </section>
      <Room>
        {parts.Needs}
        {parts.Tickets}
        {parts.Changes}
        {parts.Agents}
        {parts.Pages}
        {parts.Threads}
      </Room>
    </OverviewPlace>
  </div>;
}

/** What an opened card shows scrolls as one; a closed one has only its lines. */
function Opened({ open, children }: { open: boolean; children: ReactNode }) {
  return <div className="od-content" data-scrolls={open ? "" : undefined}>{children}</div>;
}

type Shared = { open: boolean; now: number; turn(part: Part): void; nameOf(raw: string | null | undefined): string | null };

function TicketsCard({ open, turn, now, nameOf, work, unavailable, closed, total, tracks, onOpen, onQueue, onStatistics }: OverviewDialProps & Shared & {
  work: Record<OnTheWay, Ticket[]> & { ahead: number; paused: number; onTheWay: Ticket[] };
}) {
  const [allWork, showWork] = useState(false), [allClosed, showClosed] = useState(false);
  const rows = open ? work.onTheWay : [...work.review, ...work.active, ...work.blocked];
  const line = (ticket: Ticket, stage: Stage) => {
    const owner = nameOf(ticket.assignee?.id), reviewer = stage === "review" ? nameOf(ticket.activeReview?.reviewerId) : null;
    const state = stage === "blocked" ? "Blocked" : stage === "review" && needsOversight(ticket.status) ? "Waits for you"
      : reviewer ? `With ${reviewer}` : ageOf(ticket.updatedAt, now);
    return <Line key={ticket.id} sign={<StageSign stage={stage} />} title={ticket.title} end={state}
      face={open && (owner ? <span title={owner}><Identicon seed={owner} /></span> : <span className="od-nobody" title="Nobody has it" />)} onClick={() => onOpen(ticket.id)} />;
  };
  const counts: Count[] = [...STAGES].reverse().sort((a, b) => Number(b[0] === "review") - Number(a[0] === "review"))
    .map(([stage, word]) => ({ key: stage, stage, word, count: work[stage].length, go: onQueue }));
  if (open) {
    counts.push({ key: "ahead", word: "to do", count: work.ahead, go: onQueue });
    if (work.paused) counts.push({ key: "paused", word: "paused", count: work.paused, go: onQueue });
  }
  const percent = total ? Math.round(100 * closed.length / total) : null;
  return <Card part="tickets" count={unavailable ? "—" : rows.length} words={`${many(rows.length, "ticket")} on the way`} open={open} turn={turn}
    link={onQueue && { label: "Board", go: onQueue }}>
    {unavailable ? <Quiet>The board cannot be read right now.</Quiet> : <Counts items={counts} />}
    {!unavailable && !rows.length && <Quiet>Nothing is on the way.</Quiet>}
    <Opened open={open}>
      {!unavailable && <Lines all={open} rows={rows.slice(0, allWork ? undefined : FIRST_LINES).map(ticket => line(ticket, stageOf(ticket) ?? "active"))} />}
      {open && rows.length > FIRST_LINES && <button type="button" className="od-link" aria-expanded={allWork} onClick={() => showWork(!allWork)}>{allWork ? "Show less" : `Show all ${rows.length}`}</button>}
      {open && <div className="od-more od-two">
        {!unavailable && <section aria-label="Recently closed">
          <h3>Recently closed</h3>
          {!closed.length && <Quiet>No closed tickets.</Quiet>}
          {closed.slice(0, allClosed ? undefined : FIRST_CLOSED).map(ticket => line(ticket, "done"))}
          {closed.length > FIRST_CLOSED && <button type="button" className="od-link" aria-expanded={allClosed} onClick={() => showClosed(!allClosed)}>{allClosed ? "Show less" : `Show all ${closed.length}`}</button>}
        </section>}
        <section aria-label="Progress">
          <h3>Progress {onStatistics && <button type="button" className="od-link" onClick={onStatistics}>Details</button>}</h3>
          <p className="od-progress"><b>{percent === null ? "—" : `${percent}%`}</b>{total === null ? "Not known" : `${closed.length} of ${total} tickets closed`}</p>
          {percent !== null && <div className="od-meter" aria-hidden="true"><i style={{ transform: `scaleX(${percent / 100})` }} /></div>}
          {tracks}
        </section>
      </div>}
    </Opened>
  </Card>;
}

function ChangesCard({ projectId, tickets, open, turn, now, nameOf, changes, days, count, onOpen, onActivity, onStatistics }: OverviewDialProps & Shared & {
  changes: ProjectChanges; days: ReturnType<typeof changeDays>; count: number | string;
}) {
  const last = CHANGE_DAYS - 1;
  const [picked, setPicked] = useState<number | null>(null);
  // The day is kept by its date, so midnight does not move the choice to another one.
  const found = picked === null ? -1 : days.findIndex(each => each.start === picked && each.known);
  const at = found < 0 ? last : found, day = days[at];
  const choose = (next: number) => setPicked(next === last ? null : days[next].start);
  const titles = useMemo(() => new Map(tickets.map(ticket => [ticket.id, ticket])), [tickets]);
  const row = (change: Change) => {
    const by = nameOf(change.actor), ticket = change.ticketId ? titles.get(change.ticketId) : undefined;
    return <Line key={change.id} sign={<><time>{timeOfDay(change.at, { hour: "numeric", minute: "2-digit" }, "en-GB")}</time><StageSign stage={STAGE_OF[change.kind]} /></>}
      title={ticket?.title ?? (change.kind === "new" ? change.title : change.ref ?? "Ticket")} detail={[changeWord(change.kind), by].filter(Boolean).join(", ")}
      face={by && <span title={by}><Identicon seed={by} /></span>} onClick={ticket && (() => onOpen(ticket.id))} />;
  };
  const cut = days.findIndex(each => each.known);
  return <Card part="changes" count={count} words={`${many(Number(count), "change")} today`} open={open} turn={turn}
    link={onStatistics && { label: "Statistics", go: onStatistics, always: true }}>
    {changes.state === "failed" ? <Quiet>The history could not be read. <button type="button" onClick={changes.retry}>Try again</button></Quiet>
      : changes.state === "loading" ? <Quiet>Reading two weeks…</Quiet> : <>
        <Hills days={days} now={now} day={at} choose={choose} label="Day" />
        <div className="od-day">
          <p><b>{dayTitle(day.start, now)}</b><span>{changeWords(day.rows)}{cut > 0 && ` Known since ${dayTitle(days[cut].start, now)}.`}</span>
            {at !== last && <button type="button" className="od-link" onClick={() => setPicked(null)}>Back to today</button>}</p>
          {open ? <div className="od-content od-two" data-scrolls="">
            <section aria-label={dayTitle(day.start, now)}>{day.rows.slice(0, FIRST_LINES).map(row)}
              {day.rows.length > FIRST_LINES && <Quiet>{day.rows.length - FIRST_LINES} more on this day.</Quiet>}</section>
            <Everything projectId={projectId} tickets={tickets} now={now} open={onActivity} />
          </div> : <Lines rows={day.rows.slice(0, 12).map(row)} />}
        </div>
      </>}
  </Card>;
}

/** Comments, decisions and the like belong to no hill. They stand beside the day. */
function Everything({ projectId, tickets, now, open }: { projectId: string; tickets: Ticket[]; now: number; open(entry: ProjectActivityEntry): void }) {
  const operator = useOperatorIdentity({ projectId });
  const feed = useProjectActivity(projectId, { overview: "everything", limit: 100 });
  return <section aria-label="Latest of every kind">
    <h3>Latest of every kind</h3>
    {feed.error ? <Quiet>It could not be read. <button type="button" onClick={() => void feed.refresh()}>Try again</button></Quiet>
      : !feed.items.length && <Quiet>{feed.loading ? "Reading…" : "No activity yet."}</Quiet>}
    {feed.items.slice(0, FIRST_LINES / 2).map(entry => {
      const author = projectAuthor(entry.actor, entry.kind === "your_comment", operator?.name);
      return <Line key={entry.id} sign={author ? <Identicon seed={author} /> : <span className="od-nobody" />} title={decoActivityCaption(entry, tickets)}
        end={ageOf(entry.created_at, now)} onClick={() => open(entry)} />;
    })}
  </section>;
}

function AgentsCard({ open, turn, now, nameOf, fleet, working, known, changes, onTeam }: OverviewDialProps & Shared & { working: number; known: boolean; changes: readonly Change[] }) {
  const members = [...fleet.linked ?? []].sort((a, b) => Number(b.state === "working") - Number(a.state === "working"));
  const latest = useMemo(() => {
    const found = new Map<string, Change>();
    for (const change of changes) {
      const name = nameOf(change.actor);
      if (name && !found.has(name)) found.set(name, change);
    }
    return found;
  // The names come with the changes; a new function each time is no news.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [changes, members.length]);
  return <Card part="agents" count={known ? members.length : "—"} words={`${many(members.length, "agent")}${working ? `, ${working} working` : ""}`} open={open} turn={turn}
    link={onTeam && { label: "Team", go: onTeam }}>
    {!members.length && <Quiet>{known ? "No agents linked." : "The agents cannot be read right now."}</Quiet>}
    <Opened open={open}><Lines all={open} rows={members.map(member => {
      const last = latest.get(member.name), state = member.state === "waiting" ? "Waiting" : last && ageOf(last.at, now);
      const work = member.text ?? member.role ?? (member.state === "working" ? "Working" : "");
      return <Line key={member.id} sign={<Identicon seed={member.name} />} title={open && work && last ? <>{member.name} <em>{work}</em></> : member.name}
        detail={open && last ? `${changeWord(last.kind)}, ${ageOf(last.at, now)}` : work}
        end={member.state === "working" ? <i className="od-working" role="img" aria-label="Working" title="Working" /> : state}
        onClick={member.open ?? onTeam} />;
    })} /></Opened>
  </Card>;
}

function ThreadsCard({ open, turn, now, threads, onThread, onThreads, onJobs }: OverviewDialProps & Shared) {
  const running = threads?.filter(thread => thread.open).length ?? null;
  const list = threads ?? [];
  return <Card part="threads" count={running ?? "—"} words={many(running ?? 0, "open thread")} open={open} turn={turn}
    link={onThreads && { label: "Threads", go: onThreads }}>
    {!threads && <Quiet>The threads cannot be read right now.</Quiet>}
    {threads && !list.length && <Quiet>No threads yet.</Quiet>}
    <Opened open={open}>
      <Lines all={open} rows={list.slice(0, FIRST_LINES).map(thread => <Line key={thread.key} sign={<MessagesSquare aria-hidden="true" />}
        title={thread.title} detail={[thread.open ? "Open" : "Closed", thread.by].filter(Boolean).join(", ")} end={thread.at ? ageOf(thread.at, now) : undefined}
        onClick={onThread && (() => onThread(thread))} />)} />
    </Opened>
    {onJobs && <p className="od-jobs"><span>Jobs stand on their own page.</span><button type="button" className="od-link" onClick={onJobs}>Jobs</button></p>}
  </Card>;
}
