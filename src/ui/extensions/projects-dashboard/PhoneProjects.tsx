import { useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { AlignLeft, ArrowRight, ChevronDown, Pin, Plus, Settings } from "lucide-react";
import { PhoneCut, PhoneGroup, PhoneKey, PhoneMain, PhonePicks, PhoneRow, PhoneSections, PhoneSign } from "@/ui/design/patterns/phone";
import { PhoneSheet } from "@/ui/design/primitives/PhoneSheet";
import { PhoneArt } from "@/ui/design/DecoDrawing";
import { EngravedFigure, IconButton, Identicon, StatusRingGlyph } from "@/ui/design/primitives";
import { usePhonePreview } from "@/lib/phoneHistory";
import { knownActionItemKind, PeekFor, useOperatorIdentity, useTicketOwnerDisplay, type PersistedActionItem, type ProjectActivityEntry } from "@/ui/extensions/host";
import { agentFaceSeed } from "@/lib/ticketOwnerDisplay";
import { ticketStage, ticketStatusLabel } from "@/ui/features/references/chips/ticketStatus";
import { PhoneTitle } from "@/ui/workbench/frame/phonePlaces";
import { useSurfaceHeader } from "@/ui/workbench/frame/surfaceHeader";
import { useProjectNerveIndex } from "../project-wiki/nerveIndex";
import { useNerveCatalogue } from "../project-wiki/nerveHomeApi";
import { PhonePageLine } from "../project-wiki/PhonePages";
import type { DecisionOrigin } from "./DecisionAnswerCard";
import type { OverviewFleet } from "./OverviewRightColumn";
import { decoActivityCaption, projectAuthor } from "./projectActivityDisplay";
import { useProjectActivity } from "./useProjectActivity";
import { projectDashboardTabLabel, type ProjectDashboardTab } from "./projectDashboardTabs";
import type { ProjectsHomeCardRow } from "./ProjectsHomeCards";
import { useOpenTicket } from "./ProjectsHomePreview";
import { ProjectsRoomList, WORK, workKinds, workLine } from "./ProjectsRoomList";
import type { ProjectsRoomList as Room } from "./projectsRoomStore";
import { waited, type AtWork, type StandsStill } from "./projectsToday";
import "./phoneProjects.css";

const TODAY = { phoneEdge: true, phoneNeeds: false } as const;
const RING = { blocked: "blocked", review: "in_review", progress: "in_progress" } as const;

/** One ticket in a list of a project. A tap looks at it, a second one opens it. */
export function PhoneTicketLine({ ticket, open }: { ticket: PersistedActionItem; open?(): void }) {
  const owner = useTicketOwnerDisplay()(ticket.egregoreProjectId || null, ticket.assignee?.id ?? "");
  const row = <PhoneRow lines={2} className="phone-project-ticket" lead={<StatusRingGlyph stage={ticket.blocked ? "blocked" : ticketStage(ticket)} />}
    title={ticket.title} line={[ticket.ref, ticketStatusLabel(ticket).toLowerCase()].filter(Boolean).join(", ")}
    end={ticket.assignee?.id && <Identicon seed={agentFaceSeed(owner.name, ticket.assignee.id)} />} onPress={open} />;
  return ticket.ref ? <PeekFor ticket={ticket.ref} anchor="row">{row}</PeekFor> : row;
}

/** The card that says whose page this is: Today, or one of the projects. */
function ProjectChoice({ room, from, close }: { room: Room; from: Element; close(): void }) {
  usePhonePreview(true, close);
  return <PhoneSheet label="Projects" from={from} onClose={close}><ProjectsRoomList room={room} chosen={close} /></PhoneSheet>;
}

/** Today and one project, on the phone: the same things as on the computer, one under the other. */
export function PhoneProjects({ room, sentence, unread, matters, needs, projects, still, openStill, working, card, tickets, projectNeeds, choose, enter, now }: {
  room: Room;
  sentence: string; unread: boolean; matters: number;
  /** What needs the person, a card for each. */
  needs: ReactNode;
  projects: readonly ProjectsHomeCardRow[];
  still: readonly StandsStill[]; openStill(one: StandsStill): (() => void) | undefined;
  working: readonly AtWork[];
  /** The one project that is looked at. */
  card: ProjectsHomeCardRow | undefined; tickets: readonly PersistedActionItem[]; projectNeeds: ReactNode;
  choose(project: string | null): void; enter(project: string): void;
  now: number;
}) {
  const [asked, setAsked] = useState<Element | null>(null);
  useSurfaceHeader(TODAY);
  const lines = sentence.replace(/ (needs?) you$/, "\n$1 you");
  return <div className="projects-room phone-projects">
    {/* Today stays mounted beside a project's page: an answer begun there is still there. */}
    <div className="phone-projects-page" data-phone-scroll="" data-today="" hidden={!!card}>
      <PhoneTitle title={lines} art={<PhoneArt name="horizon" />} over={<ChoiceKey ask={setAsked}>Today</ChoiceKey>} />
      <div className="lens-phone-page">
        {needs}
        {!matters && !unread && <p className="lens-phone-none">New questions come here first.</p>}
        {!matters && projects.length > 0 && <>
          <PhoneGroup title="Projects" count={projects.length} />
          <PhoneCut items={projects} keep={row => !!row.needs}>{row => <PhoneRow key={row.project.id} lead={<EngravedFigure className="phone-project-figure" seed={row.project.id} />}
            title={row.project.name} line={workLine(row, now)} onPress={() => choose(row.project.id)} />}</PhoneCut>
        </>}
        {still.length > 0 && <>
          <PhoneGroup title="Stands still" count={still.length} />
          <PhoneCut items={still}>{one => <PhoneRow key={one.key} lead={<StatusRingGlyph stage={one.ticket ? ticketStage(one.ticket) : "blocked"} />} className="phone-project-ticket"
            title={one.text} line={`${one.project.name}, ${waited(now - one.since)}`} onPress={openStill(one)} />}</PhoneCut>
        </>}
        {working.length > 0 && <>
          <PhoneGroup title="At work" count={working.length} />
          <PhoneCut items={working}>{one => <WorkingRow key={one.key} one={one} line={one.project.name} />}</PhoneCut>
        </>}
      </div>
    </div>
    {card && <div className="phone-projects-page" data-phone-scroll="" key={card.project.id}>
      <PhoneTitle title={card.project.name} onPress={setAsked} art={<PhoneArt name="nerve" />} line={<ProjectFacts card={card} now={now} />} />
      <div className="lens-phone-page">
        <div className="phone-project-go">
          <button type="button" className="lens-phone-sheet-cancel" onClick={() => enter(card.project.id)}>Go to project<ArrowRight aria-hidden="true" size={18} /></button>
          <IconButton variant="ghost" size="icon-sm" aria-label={`Pin ${card.project.name}`} aria-pressed={!!card.pinned} onClick={card.togglePin}>
            <Pin aria-hidden="true" fill={card.pinned ? "currentColor" : "none"} />
          </IconButton>
        </div>
        {projectNeeds}
        <ProjectMore card={card} tickets={tickets} working={working.filter(one => one.project.id === card.project.id)} />
      </div>
    </div>}
    {asked && <ProjectChoice room={room} from={asked} close={() => setAsked(null)} />}
  </div>;
}

function ChoiceKey({ ask, children }: { ask(from: Element): void; children: ReactNode }) {
  return <button type="button" className="lens-phone-line" aria-haspopup="dialog" onClick={event => ask(event.currentTarget)}>{children}<ChevronDown aria-hidden="true" size={12} /></button>;
}

function WorkingRow({ one, line }: { one: AtWork; line?: string }) {
  return <PhoneRow lead={<Identicon className="phone-project-figure" seed={one.seed} />} title={one.text === one.name ? one.name : `${one.name}: ${one.text}`} line={line} onPress={() => one.open()} />;
}

function ProjectFacts({ card, now }: { card: ProjectsHomeCardRow; now: number }) {
  const some = workKinds.filter(kind => card[kind]);
  return some.length ? <span className="phone-project-facts">{some.map(kind =>
    <span key={kind}><StatusRingGlyph stage={RING[kind]} />{card[kind]} {WORK[kind]}</span>)}</span> : <>{workLine(card, now)}</>;
}

function ProjectMore({ card, tickets, working }: { card: ProjectsHomeCardRow; tickets: readonly PersistedActionItem[]; working: readonly AtWork[] }) {
  const { project, completions, manager, managerName, team, lastActivity } = card;
  const openTicket = useOpenTicket();
  const purpose = card.purpose || project.description;
  const done = (completions ?? []).reduce((sum, n) => sum + n, 0);
  return <>
    {working.length > 0 && <><PhoneGroup title="At work" count={working.length} /><PhoneCut items={working}>{one => <WorkingRow key={one.key} one={one} />}</PhoneCut></>}
    <PhoneGroup title="Open tasks" count={tickets.length} />
    {tickets.length ? <PhoneCut items={tickets}>{ticket => <PhoneTicketLine key={ticket.id} ticket={ticket}
      open={ticket.ref && openTicket ? () => openTicket(ticket.ref!) : undefined} />}</PhoneCut>
      : <p className="lens-phone-none">{card.blocked == null ? "They are not available right now." : "None."}</p>}
    <PhoneGroup title="The project" />
    {purpose && <p className="phone-project-purpose">{purpose}</p>}
    {manager && <p className="phone-project-led">Led by {manager} {managerName}</p>}
    <p className="lens-phone-none">{[team != null && `${team || "No"} ${team === 1 ? "agent" : "agents"}${card.online ? `, ${card.online} online` : ""}`,
      completions && `${done || "Nothing"} done this week`, lastActivity && `Last change ${waited(Math.max(60_000, Date.now() - lastActivity))} ago`].filter(Boolean).join(". ")}.</p>
  </>;
}

const SECTION_NAME: Partial<Record<string, string>> = { "action-board": "Board", "coding-files": "Files", statistics: "Statistics" };
/** In the order one needs them. What a plugin brings stands before the seldom ones. */
const FIRST = ["overview", "nerve-center", "action-board", "jobs", "threads"], LAST = ["decisions", "coding-files", "statistics"];

/** The head of a project's pages: its name, which opens the others, and its parts in one line pulled sideways. */
export function PhoneProjectHead({ name, projectId, projects, active, tabs, counts, onSection, onSettings, choose, create }: {
  name: string; projectId: string; projects: readonly { id: string; name: string }[];
  active: string;
  /** The parts plugins bring. */
  tabs: readonly { id: string; label: string }[];
  counts: Partial<Record<string, number>>;
  onSection(id: string): void; onSettings(): void; choose(id: string | null): void;
  /** What can be made or begun here. */
  create: readonly { label: string; icon: ReactNode; run(): void; disabled?: string }[];
}) {
  const [card, setCard] = useState<{ shows: "projects" | "create"; from: Element } | null>(null);
  const close = () => setCard(null);
  usePhonePreview(card !== null, close);
  const settings = active === "roles";
  const names = new Map(tabs.map(({ id, label }) => [id, label]));
  const sections = [...FIRST, ...tabs.map(({ id }) => id).filter(id => !FIRST.includes(id) && !LAST.includes(id)), ...LAST]
    .map(id => ({ id, label: names.get(id) ?? SECTION_NAME[id] ?? projectDashboardTabLabel(id as ProjectDashboardTab), count: counts[id] || undefined }));
  return <>
    <PhoneTitle title={settings ? "Settings" : name} onPress={settings ? undefined : from => setCard({ shows: "projects", from })} line={settings && name}
      art={<PhoneArt name="nerve" />} signs={!settings && <PhoneSign bare label="Project settings" onClick={onSettings}><Settings aria-hidden="true" /></PhoneSign>} />
    {!settings && <div className="lens-phone-page"><PhoneSections label="Parts of the project" value={active} choices={sections} onChange={onSection} /></div>}
    {card?.shows === "projects" && <PhoneSheet label="Projects" from={card.from} onClose={close}>
      <PhonePicks label="Projects" value={projectId} onChange={id => { close(); choose(id || null); }}
        choices={[{ id: "", label: "Today", mark: <AlignLeft aria-hidden="true" size={20} /> },
          ...projects.map(({ id, name: label }) => ({ id, label, mark: <EngravedFigure className="phone-project-figure" seed={id} /> }))]} />
    </PhoneSheet>}
    {!settings && <PhoneProjectKey label={`New in ${name}`} open={from => setCard({ shows: "create", from })} />}
    {card?.shows === "create" && <PhoneSheet label={`New in ${name}`} from={card.from} onClose={close}>
      {create.map(({ label, icon, run, disabled }) => <button key={label} type="button" className="lens-phone-sheet-action" disabled={!!disabled} title={disabled}
        onClick={() => { close(); run(); }}>{icon} {label}</button>)}
    </PhoneSheet>}
  </>;
}

/** The round key of a project's pages. It stands over the page, so it is drawn beside what scrolls. */
function PhoneProjectKey({ label, open }: { label: string; open(from: Element): void }) {
  const [seat, setSeat] = useState<Element | null>(null);
  return <>
    <span hidden ref={node => setSeat(node?.closest(".phone-project") ?? null)} />
    {seat && createPortal(<PhoneMain><PhoneKey large label={label} aria-haspopup="dialog" onClick={event => open(event.currentTarget)}><Plus aria-hidden="true" /></PhoneKey></PhoneMain>, seat)}
  </>;
}

/** What goes on in a project: what needs the person, what is on the way, what is new to read, who works, what happened. */
export function PhoneProjectOverview({ needs, current, closed, unavailable, fleet, projectId, tickets, onOpen, onPage, onTeam, onChange }: {
  needs: ReactNode; current: readonly PersistedActionItem[]; closed: readonly PersistedActionItem[]; unavailable: boolean;
  fleet: OverviewFleet; projectId: string;
  /** All of the project's tickets, to say in words what happened. */
  tickets: readonly PersistedActionItem[];
  onOpen(id: string): void; onPage?(origin: DecisionOrigin): void; onTeam?(): void; onChange(entry: ProjectActivityEntry): void;
}) {
  const { items: changes } = useProjectActivity(projectId, { overview: "everything", limit: 20 });
  const operator = useOperatorIdentity({ projectId });
  const { sections } = useNerveCatalogue(projectId, 0, false);
  const index = useProjectNerveIndex(projectId, 0, sections);
  const pages = (index.sections ?? []).flatMap(section => (section.docs ?? []).map(doc => ({ section, doc }))).sort((a, b) => b.doc.updated_at - a.doc.updated_at);
  const members = fleet.linked ?? [];
  const now = Date.now();
  const ago = (at: number) => now - at < 60_000 ? "just now" : `${waited(now - at)} ago`;
  const order = ["review", "waiting", "active"];
  const rank = (ticket: PersistedActionItem) => ticket.blocked ? 1 : order.indexOf(knownActionItemKind(ticket) ?? "active");
  const way = [...current].sort((a, b) => rank(a) - rank(b));
  const line = (ticket: PersistedActionItem) => <PhoneTicketLine key={ticket.id} ticket={ticket} open={() => onOpen(ticket.id)} />;
  return <div className="phone-project-overview">
    {needs}
    <PhoneGroup title="On the way" count={unavailable ? undefined : way.length} />
    {way.length ? <PhoneCut items={way}>{line}</PhoneCut> : <p className="lens-phone-none">{unavailable ? "The tasks are not available right now." : "Nothing is on the way."}</p>}
    {pages.length > 0 && <><PhoneGroup title="Pages" count={pages.length} />
      <PhoneCut items={pages}>{({ section, doc }) => <PhonePageLine key={doc.path} doc={doc} section={section.id} line={`${section.label}, ${ago(doc.updated_at)}`}
        open={() => onPage?.({ kind: doc.kind === "plans" || doc.kind === "reports" ? doc.kind : "docs", slug: doc.slug, title: doc.title, section: section.id })} />}</PhoneCut></>}
    {members.length > 0 && <><PhoneGroup title="Agents" count={members.length} />
      <PhoneCut items={members} keep={member => member.state === "waiting"}>{member => <PhoneRow key={member.id} lead={<Identicon className="phone-project-figure" seed={member.name} />}
        title={member.name} line={member.text ?? (member.state === "working" ? "Working" : member.role)} onPress={() => (member.open ?? onTeam)?.()} />}</PhoneCut></>}
    {changes.length > 0 && <><PhoneGroup title="What happened" />
      <PhoneCut items={changes}>{entry => {
        const who = projectAuthor(entry.actor, entry.kind === "your_comment", operator?.name);
        return <PhoneRow key={entry.id} lead={<Identicon className="phone-project-figure" seed={who ?? "Lens"} />} title={decoActivityCaption(entry, tickets)}
          line={[who, ago(new Date(entry.created_at).getTime())].filter(Boolean).join(", ")} onPress={() => onChange(entry)} />;
      }}</PhoneCut></>}
    {closed.length > 0 && <><PhoneGroup title="Done" count={closed.length} /><PhoneCut items={closed}>{line}</PhoneCut></>}
  </div>;
}
