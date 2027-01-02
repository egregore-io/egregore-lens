import { useDeferredValue, useMemo, type ReactNode } from "react";
import { ArrowRight, ChevronLeft, Pin } from "lucide-react";
import type { AgentHealthAlert, WaitingAgentRequest } from "@/ports/attention";
import { ClothBackdrop, SoftScroll } from "@/ui/design/patterns";
import { coverIndex } from "@/ui/design/ProjectLandscape";
import { Picture } from "@/ui/theme-views/Picture";
import { useDrawnByTheme } from "@/ui/theme-views/ThemeView";
import { Button, IconButton, Identicon } from "@/ui/design/primitives";
import { actionItemKind, SubagentListPopover, type PersistedActionItem } from "@/ui/extensions/host";
import type { ProjectsHomeCardRow } from "./ProjectsHomeCards";
import type { ProjectsHomeFleet, machineSubagentsFromFleets } from "./ProjectsHomeFleet";
import { useNeeds } from "./ProjectsHomeNeeds";
import { KIND_LABEL, openTicketsOf, previewTickets, useOpenTicket } from "./ProjectsHomePreview";
import { countMatters, ProjectMatters } from "./ProjectMatters";
import { agentNames, agentsAtWork, counted, inWords, sentenceCase, standingStill, waited, type AtWork, type StandsStill } from "./projectsToday";
import { usePhoneLayout } from "@/ui/design/utils/phonePeek";
import { PhoneProjects } from "./PhoneProjects";
import { ProjectPlace, shownProject, TodayPlace } from "./ProjectsPlace";
import { ProjectsRoomMenu, WORK, workKinds } from "./ProjectsRoomList";
import { usePublishProjectsRoom, useProjectsRoomShown, type ProjectsRoomList } from "./projectsRoomStore";
import "./projectsRoom.css";

const EMPTY_REQUESTS: readonly WaitingAgentRequest[] = [];

/** The page of the Projects Center: Today, or one project. Its list stands in the rail, or in a menu at the page's title. */
export function ProjectsRoom({
  paneId, drawn, first, search, filter, sort, cards, shown, archived, loading, partial, page, choose, enter, restore,
  requests, requestsByProject, alerts, fleets, tickets, subagents, now,
}: Pick<ProjectsRoomList, "search" | "filter" | "sort" | "shown" | "archived" | "loading" | "page" | "choose" | "restore" | "drawn"> & {
  paneId: string;
  /** Stands instead of the page while there is no project. */
  first: ReactNode;
  cards: readonly ProjectsHomeCardRow[];
  partial: boolean;
  enter(project: string): void;
  requests: readonly WaitingAgentRequest[];
  requestsByProject: ReadonlyMap<string, readonly WaitingAgentRequest[]>;
  alerts: readonly AgentHealthAlert[];
  fleets: ReadonlyMap<string, ProjectsHomeFleet>;
  tickets: readonly PersistedActionItem[];
  subagents: ReturnType<typeof machineSubagentsFromFleets>;
  now: number;
}) {
  const needs = useNeeds();
  const openTicket = useOpenTicket();
  const answered = new Set(needs.receipts.map(receipt => receipt.row.key));
  const rows = needs.rows.filter(row => !answered.has(row.key));
  const projects = useMemo(() => cards.map(card => card.project), [cards]);
  const nameOf = useMemo(() => agentNames(fleets), [fleets]);
  const working = useMemo(() => agentsAtWork(projects, fleets, tickets), [projects, fleets, tickets]);
  const waiting = useMemo(() => new Set(needs.rows.flatMap(({ body }) => "ticket" in body ? [body.ticket.id] : [])), [needs.rows]);
  const still = useMemo(() => standingStill({ projects, fleets, tickets, waiting, now }), [projects, fleets, tickets, waiting, now]);
  const matters = countMatters({ rows, requests, alerts });
  const card = cards.find(row => row.project.id === page);
  const unread = loading || (partial && !matters);
  const sentence = loading ? "Reading your projects" : unread ? "Not everything is read yet"
    : matters ? `${sentenceCase(counted(matters, "thing needs", "things need"))} you` : "Nothing needs you";

  const room: ProjectsRoomList = {
    drawn, search, filter, sort, shown, archived, loading, page: card ? page : null, choose, restore, sentence, matters, now, any: cards.length > 0,
    status: subagents.length > 0 && <SubagentListPopover items={subagents} showParentAgent compactCountOnly triggerVariant="chip"
      side="top" align="start" testId="projects-home-subagents" />,
  };
  usePublishProjectsRoom(paneId, room);
  // When somebody goes to another page this one stands until that one is built, and keeps its head as it was.
  const listed = useDeferredValue(useProjectsRoomShown(paneId));

  const phone = usePhoneLayout();
  const themed = useDrawnByTheme("projects");
  const receipts = needs.receipts;
  const matterList = <ProjectMatters few={themed || phone} {...{ rows, receipts, requests, alerts, nameOf, now }} side={needs.side} />;
  const receiptsOf = (id: string) => receipts.filter(receipt => receipt.row.project.id === id);
  if (first) return <div className="projects-room projects-first">
    {first}
    {(matters > 0 || receipts.length > 0) && <section className="projects-today-needs"><SoftScroll label="Needs you">{matterList}</SoftScroll></section>}
  </div>;
  const openStill = ({ ticket, project }: StandsStill) => ticket ? (ticket.ref && openTicket ? () => openTicket(ticket.ref!) : undefined) : () => choose(project.id);
  const projectNeeds = card && (!!card.needs || receiptsOf(card.project.id).length > 0) && <ProjectMatters inProject few={themed || phone} side={needs.side} receipts={receiptsOf(card.project.id)} rows={rows.filter(row => row.project.id === card.project.id)}
    requests={requestsByProject.get(card.project.id) ?? EMPTY_REQUESTS} nameOf={nameOf} now={now} />;
  if (phone) return <PhoneProjects {...{ room, sentence, unread, still, openStill, working, card, projectNeeds, choose, enter, now }} matters={matters}
    needs={matters + receipts.length > 0 && matterList} projects={shown} tickets={card ? openTicketsOf(card.project.id, tickets) : []} />;
  return <div className="projects-room">
    {!themed && <Picture key={card?.project.id} {...(card ? { kind: "project", index: coverIndex(card.project.id, card.cover) } : { kind: "backdrop", name: "today" })} className="projects-room-picture">
      <ClothBackdrop fold={card?.project.id} />
    </Picture>}
    <section className="projects-room-page" aria-label={card?.project.name ?? "Today"}>
      {/* Today stays mounted beside a project's page: an answer begun there is still there. */}
      <div className="projects-page" hidden={!!card}>
        <Today {...{ sentence, unread, matters: matters + receipts.length, cards, shown, working, still, openStill }} showProject={choose}
          menu={!listed && <ProjectsRoomMenu room={room} title="Today" />} needs={matterList} now={now} />
      </div>
      {card && <div className="projects-page" key={card.project.id}>
        <ProjectPage card={card} tickets={tickets} now={now} back={() => choose(null)} go={() => enter(card.project.id)}
          menu={!listed && <ProjectsRoomMenu room={room} title={card.project.name} />}
          working={working.filter(agent => agent.project.id === card.project.id)}
          needs={projectNeeds} />
      </div>}
    </section>
  </div>;
}

function WorkFacts({ counts }: { counts: Pick<ProjectsHomeCardRow, "blocked" | "review" | "progress"> }) {
  return <div className="projects-facts">
    {workKinds.map(kind => !!counts[kind] && <span key={kind} data-work={kind}><b>{counts[kind]}</b> {WORK[kind]}</span>)}
  </div>;
}

function GlanceRow({ mark, text, note, label, open }: { mark: ReactNode; text: string; note: string; label?: string; open?(): void }) {
  return <button type="button" className="projects-glance-row" disabled={!open} title={label ?? text} aria-label={label && `${label}, ${note}`} onClick={open}>
    <span>{mark}</span><b>{text}</b><small>{note}</small>
  </button>;
}

function Today({ menu, sentence, unread, matters, needs, cards, shown, working, still, openStill, showProject, now }: {
  openStill(one: StandsStill): (() => void) | undefined;
  menu: ReactNode; sentence: string; unread: boolean; matters: number; needs: ReactNode; cards: readonly ProjectsHomeCardRow[]; shown: readonly ProjectsHomeCardRow[];
  working: readonly AtWork[]; still: readonly StandsStill[]; showProject(id: string): void; now: number;
}) {
  const known = working.length > 0 || cards.every(card => card.working != null);
  const places = new Set(working.map(agent => agent.project.id)).size;
  const sum = (kind: keyof typeof WORK) => cards.reduce((total, card) => total + (card[kind] ?? 0), 0);
  const line = unread ? "" : [
    !known ? "" : working.length ? `${sentenceCase(counted(working.length, "agent is", "agents are"))} at work in ${counted(places, "project", "projects")}.` : "Nobody is at work right now.",
    still.length ? ` ${sentenceCase(counted(still.length, "thing stands", "things stand"))} still.` : "",
  ].join("");
  const facts = <WorkFacts counts={{ blocked: sum("blocked"), review: sum("review"), progress: sum("progress") }} />;
  return <TodayPlace reading={unread} {...{ sentence, line, matters, working, still, openStill, now }} cards={shown} choose={showProject} parts={{ Menu: menu, Facts: facts, Needs: needs }}>
    <div className="projects-today" data-calm={!matters || undefined}>
      <header>
        {menu}
        <h1>{sentence}</h1>
        {!unread && <p>{line}</p>}
        {facts}
      </header>
      {matters > 0 && <section className="projects-today-needs"><SoftScroll label="Needs you">{needs}</SoftScroll></section>}
      <div className="projects-today-rest"><SoftScroll label="At a glance">
        <div className="projects-glance">
          {still.length > 0 && <section>
            <h2>Stands still <span>{still.length}</span></h2>
            {still.map(one => <GlanceRow key={one.key} mark={<i data-still="" />} text={one.text}
              label={[one.ticket?.ref, one.text].filter(Boolean).join(", ")} note={`${one.project.name}, ${waited(now - one.since)}`} open={openStill(one)} />)}
          </section>}
          {working.length > 0 && <section>
            <h2>At work <span>{working.length}</span></h2>
            {working.map(({ key, name, seed, text, project, open }) => <GlanceRow key={key} mark={<Identicon seed={seed} />} text={text}
              label={text === name ? name : `${name}: ${text}`} note={project.name} open={open} />)}
          </section>}
        </div>
      </SoftScroll></div>
    </div>
  </TodayPlace>;
}

function ProjectPage({ menu, card, tickets, working, needs, back, go, now }: {
  menu: ReactNode; card: ProjectsHomeCardRow; tickets: readonly PersistedActionItem[]; working: readonly AtWork[]; needs: ReactNode;
  back(): void; go(): void; now: number;
}) {
  const { project, completions, previous = [], manager, managerName, team, sources, repos = 0 } = card;
  const openTicket = useOpenTicket();
  const open = previewTickets(project.id, tickets);
  const purpose = card.purpose || project.description;
  const sum = (days: readonly number[]) => days.reduce((total, n) => total + n, 0);
  const done = sum(completions ?? []);
  const change = done - sum(previous);
  const days = [...previous, ...(completions ?? [])];
  const most = Math.max(1, ...days);
  const folders = (sources ?? 0) - repos;
  const linked = [repos && `${repos} ${repos === 1 ? "repo" : "repos"}`, folders && `${folders} ${folders === 1 ? "folder" : "folders"}`].filter(Boolean).join(", ");
  const parts = {
    Menu: menu || project.name,
    Back: <Button variant="ghost" size="sm" className="projects-back" onClick={back}><ChevronLeft aria-hidden="true" />Today</Button>,
    Now: <p className="projects-now">{working.length ? working.map(({ key, name, seed, text, open: chat }) => <span key={key}>
      <button type="button" title={`Open the chat with ${name}`} onClick={chat}><Identicon seed={seed} />{name}</button>
      {text === name ? "" : ` ${text}.`} </span>)
      : card.working === 0 ? "Nobody is at work here right now." : ""}</p>,
    Facts: <WorkFacts counts={card} />,
    Go: <div className="projects-go">
      <Button variant="primary" onClick={go}>Go to project<ArrowRight aria-hidden="true" /></Button>
      <IconButton variant="ghost" size="icon-sm" aria-label={`Pin ${project.name}`} aria-pressed={!!card.pinned}
        title={card.pinned ? "Pinned to the top" : "Pin to the top"} onClick={card.togglePin}>
        <Pin aria-hidden="true" fill={card.pinned ? "currentColor" : "none"} />
      </IconButton>
    </div>,
    Needs: needs,
    Tickets: <section>
      <h2>Open tickets</h2>
      {open.map(ticket => {
        const ref = ticket.ref && /^T-[1-9]\d*$/.test(ticket.ref) ? ticket.ref : null;
        return <button key={ticket.id} type="button" className="projects-ticket" disabled={!ref || !openTicket} title={ticket.title}
          onClick={() => ref && openTicket?.(ref)}>
          <code>{ref}</code><span>{ticket.title}</span><small>{ticket.blocked ? "Blocked" : KIND_LABEL[actionItemKind(ticket)]}</small>
        </button>;
      })}
      {!open.length && <p>{card.blocked == null ? "Tickets are not available right now." : "No open tickets."}</p>}
      {!!(card.ready || card.todo || card.backlog) && <p>{[card.ready && `${card.ready} ready`, card.todo && `${card.todo} to do`,
        card.backlog && `${card.backlog} in the backlog`].filter(Boolean).join(", ")}</p>}
    </section>,
    Week: <section>
      <h2>This week</h2>
      {done + sum(previous) > 0 && <span className="projects-bars" aria-hidden="true">
        {days.map((n, index) => <i key={index} style={{ height: `${Math.max(8, 100 * n / most)}%`, opacity: !n ? .13 : index < 7 ? .4 : .95 }} />)}
      </span>}
      <p>{!completions ? "Not known right now." : !done ? "Nothing done this week."
        : `${done} done this week${change ? `, ${inWords(Math.abs(change))} ${change > 0 ? "more" : "fewer"} than before` : ""}.`}</p>
    </section>,
    About: <section>
      <h2>The project</h2>
      {purpose && <p className="projects-purpose">{purpose}</p>}
      <p className="projects-led">{manager ? <>Led by {manager} {managerName}</>
        : <Button variant="ghost" size="sm" onClick={go} aria-label={`Open ${project.name} to assign a project manager`}>Choose who leads it</Button>}</p>
      {team != null && <p>{team ? `${team} ${team === 1 ? "agent" : "agents"}${card.online ? `, ${card.online} online` : ""}` : "No agents"}</p>}
      <p>{[sources == null ? null : linked || "No sources linked",
        card.lastActivity && `last change ${now - card.lastActivity < 60_000 ? "just now" : `${waited(now - card.lastActivity)} ago`}`]
        .filter(Boolean).join(", ")}</p>
    </section>,
  };
  return <ProjectPlace project={shownProject(card, working, now)} needs={!!needs} parts={parts}>
    <SoftScroll label={`About ${project.name}`}><div className="projects-project">
      {parts.Back}
      <h1>{parts.Menu}</h1>
      {parts.Now}
      {parts.Facts}
      {parts.Go}
      {needs && <section className="projects-project-needs" aria-label="Needs you in this project">{needs}</section>}
      <div className="projects-project-more">
        {parts.Tickets}
        <div>
          {parts.Week}
          {parts.About}
        </div>
      </div>
    </div></SoftScroll>
  </ProjectPlace>;
}
