import { useRef, useState, type PointerEvent, type ReactNode } from "react";
import { Archive, ChevronDown, Layers, Lightbulb, Plus, Search, SlidersHorizontal } from "lucide-react";
import {
  PhoneChips, PhoneFind, PhoneGroup, PhoneKey, PhoneMain, PhonePicks, PhoneSections, PhoneSegments, PhoneSign,
} from "@/ui/design/patterns/phone";
import { PhoneArt } from "@/ui/design/DecoDrawing";
import { activityTone } from "@/ui/design/tokens/activityTone";
import { PhoneSheet } from "@/ui/design/primitives/PhoneSheet";
import { usePhonePreview } from "@/lib/phoneHistory";
import { PhoneTitle } from "@/ui/workbench/frame/phonePlaces";
import { PhonePageSigns } from "@/ui/workbench/frame/PhonePageSigns";
import type { BoardWord } from "@/lib/boardWord";
import { GROUPINGS, useDeferredSearchInput } from "./ActionBoardSurface";
import type { ListGrouping } from "./ActionBoardList";
import { StatusRing, statusStage } from "./ActionBoardShared";
import { statusColumns } from "./BoardColumnsViewport";
import { useActionColumnsRevision } from "./actionBoardColumns";
import { LIST_SORTS, type ListSort } from "./actionBoardListModel";
import { addDays, statusLabel, toDateKey, type ActionItem, type ActionView } from "./actionBoardModel";
import { actionCalendarKey } from "./ActionBoardViews";
import { libraryLanes, libraryScopes, stageRank, stageWords, type LibraryStage, type libraryCounts } from "./boardLibraryModel";

const VIEWS = [{ id: "list", label: "List" }, { id: "kanban", label: "Board" }, { id: "calendar", label: "Calendar" }] as const;
const RING = { review: "in_review", blocked: "blocked", active: "in_progress", todo: "todo", backlog: "backlog" } as const;
const stageName = { ...libraryScopes, ...libraryLanes };
const STAGES = [
  { id: "open" as LibraryStage, label: "Every stage" },
  ...(Object.keys(RING) as (keyof typeof RING)[]).map(id => ({ id: id as LibraryStage, label: stageName[id], mark: <StatusRing status={RING[id]} /> })),
];
/** A project's board stands in the project's page, without the line of parts: the card has them all. */
const PROJECT_STAGES = [{ id: "all" as LibraryStage, label: "Everything" }, { id: "open" as LibraryStage, label: "Everything open" }, ...STAGES.slice(1), { id: "done" as LibraryStage, label: "Done" }];
const NO_GROUPS = "flat";

/** What stands over the tickets on the phone: whose they are, finding, and the parts of the list. All the rest is behind one sign. */
export function PhoneBoardBar({ word, view, onView, query, onQuery, filters, filtered, projects, project, onProject, scopeName,
  stage, onStage, totals, sort, onSort, grouping, onGroup, ideas, archived }: {
  word: BoardWord;
  view: ActionView; onView(view: ActionView): void;
  query: string; onQuery(next: string): void;
  /** Every filter, open, for the card. */
  filters: ReactNode; filtered: boolean;
  /** Absent on a project's own board, which stands in the project's page. */
  projects?: readonly { id: string; name: string }[]; project: string; onProject(id: string): void;
  scopeName: string | null;
  stage: LibraryStage; onStage(stage: LibraryStage): void; totals: ReturnType<typeof libraryCounts>;
  sort: ListSort; onSort(sort: ListSort): void;
  grouping: ListGrouping; onGroup(grouping: ListGrouping): void;
  ideas: number; archived: boolean;
}) {
  const [card, setCard] = useState<{ shows: "board" | "filter" | "project"; from: Element } | null>(null);
  const [value, find] = useDeferredSearchInput(query, onQuery);
  const [finding, setFinding] = useState(Boolean(query));
  const close = () => setCard(null);
  usePhonePreview(card !== null, close);
  const off = view === "ideas" ? "Ideas" : view === "archived" ? "Archive" : null;
  const lane = stage in libraryLanes;
  const signs = <>
    <PhoneSign bare label={`Find a ${word}`} lit={Boolean(value)} aria-pressed={finding}
      onClick={() => { if (finding) find(""); setFinding(!finding); }}><Search aria-hidden="true" /></PhoneSign>
    <PhoneSign bare label="What the board shows" lit={lane || filtered || Boolean(off)} aria-haspopup="dialog" aria-expanded={card?.shows === "board"}
      onClick={event => setCard({ shows: "board", from: event.currentTarget })}><SlidersHorizontal aria-hidden="true" /></PhoneSign>
  </>;
  const amount = off === "Ideas" ? `${ideas} ${ideas === 1 ? "idea" : "ideas"}`
    : off ? "What was put away" : `${totals.open} open ${totals.open === 1 ? word : `${word}s`}`;
  return <>
    {projects ? <PhoneTitle title={off ?? "Action Board"} signs={signs} art={<PhoneArt name="backlog" />} line={
      <button type="button" className="lens-phone-line" aria-haspopup="dialog" onClick={event => setCard({ shows: "project", from: event.currentTarget })}>
        {amount}, {scopeName ?? "all projects"}<ChevronDown aria-hidden="true" />
      </button>} />
      : <PhonePageSigns>{signs}</PhonePageSigns>}
    <div className="lens-phone-page">
    {finding && <PhoneFind label={`Find a ${word}`} value={value} onChange={find} onClose={() => { find(""); setFinding(false); }} />}
    {off ? <button type="button" className="lens-phone-all" onClick={() => onView("list")}>Back to the {word}s</button>
      : view === "list" && projects && <PhoneSections label={`Which ${word}s`} value={lane ? undefined : stage} onChange={onStage}
        choices={(Object.keys(libraryScopes) as (keyof typeof libraryScopes)[]).map(id => ({ id: id as LibraryStage, label: libraryScopes[id], count: totals[id] }))} />}
    </div>
    {card?.shows === "project" && projects && (
      <PhoneSheet label={`Whose ${word}s?`} from={card.from} onClose={close}>
        <PhonePicks label={`Whose ${word}s?`} value={project} onChange={id => { close(); onProject(id); }}
          choices={[{ id: "", label: "All projects", mark: <Layers aria-hidden="true" size={20} /> },
            ...projects.map(({ id, name }) => ({ id, label: name, mark: <Layers aria-hidden="true" size={20} /> }))]} />
      </PhoneSheet>
    )}
    {card && card.shows !== "project" && (
      <PhoneSheet label={card.shows === "filter" ? "Filter" : "What the board shows"} from={card.from} onClose={close}>
        {card.shows === "filter" ? <>
          {filters}
          <button type="button" className="lens-phone-sheet-cancel" onClick={() => setCard({ ...card, shows: "board" })}>Back</button>
        </> : <>
          <PhoneGroup title="As" />
          <PhoneSegments label="As" value={VIEWS.find(({ id }) => id === view)?.id} choices={VIEWS} onChange={onView} />
          {view !== "kanban" && <>
            <PhoneGroup title="Stage" />
            <PhoneChips label="Stage" value={!projects || lane || stage === "blocked" ? stage : "open"} choices={projects ? STAGES : PROJECT_STAGES} onChange={onStage} />
          </>}
          {view === "list" && <>
            <PhoneGroup title="Order" />
            <PhoneChips label="Order" value={sort} onChange={onSort} choices={(Object.keys(LIST_SORTS) as ListSort[]).map(id => ({ id, label: LIST_SORTS[id] }))} />
            <PhoneGroup title="In groups by" />
            <PhoneChips label="In groups by" value={grouping} onChange={onGroup} choices={[{ id: NO_GROUPS as ListGrouping, label: "Nothing" }, ...GROUPINGS]} />
          </>}
          <div className="phone-board-more">
            <button type="button" className="lens-phone-sheet-action" onClick={() => setCard({ ...card, shows: "filter" })}>
              <SlidersHorizontal aria-hidden="true" size={20} /> Filter {filtered && <em>on</em>}
            </button>
            <button type="button" className="lens-phone-sheet-action" onClick={() => { close(); onView("ideas"); }}>
              <Lightbulb aria-hidden="true" size={20} /> Ideas <em>{ideas}</em>
            </button>
            {archived && <button type="button" className="lens-phone-sheet-action" onClick={() => { close(); onView("archived"); }}>
              <Archive aria-hidden="true" size={20} /> Archive
            </button>}
          </div>
        </>}
      </PhoneSheet>
    )}
  </>;
}

/** The stages side by side: one shows, a pull sideways or its name brings the next. */
export function PhoneLanes({ items, scope, children }: {
  items: readonly ActionItem[]; scope: string | null; children(items: ActionItem[]): ReactNode;
}) {
  useActionColumnsRevision();
  const [chosen, choose] = useState<string | null>(null);
  const pull = useRef<{ x: number; y: number } | null>(null);
  const lanes = statusColumns([...items], scope).map(({ status, column, label, items: rows }) => ({
    id: status as string, label: stageWords(column?.name ?? label ?? statusLabel(status)), rows,
  })).sort((a, b) => stageRank(a.id, scope ?? "") - stageRank(b.id, scope ?? ""));
  const at = Math.max(0, lanes.findIndex(({ id, rows }) => chosen === null ? rows.length > 0 : id === chosen));
  const lane = lanes[at];
  if (!lane) return null;
  const letGo = (event: PointerEvent) => {
    const from = pull.current;
    pull.current = null;
    if (!from) return;
    const dx = event.clientX - from.x, dy = event.clientY - from.y;
    if (Math.abs(dx) < 60 || Math.abs(dx) < 2 * Math.abs(dy)) return;
    const next = lanes[at + (dx < 0 ? 1 : -1)];
    if (next) choose(next.id);
  };
  return <>
    <PhoneSections label="Stages" value={lane.id} onChange={choose}
      choices={lanes.map(({ id, label, rows }) => ({ id, label, count: rows.length }))} />
    <div className="phone-board-lane" onPointerDown={event => { if (event.isPrimary) pull.current = { x: event.clientX, y: event.clientY }; }}
      onPointerUp={letGo} onPointerCancel={() => { pull.current = null; }}>
      {lane.rows.length ? children(lane.rows) : <p className="lens-phone-none">Nothing here.</p>}
    </div>
  </>;
}

const DAYS = ["Mo", "Tu", "We", "Th", "Fr", "Sa", "Su"];

/** The month with a dot on each day that has something due, and below it the tickets of the day one presses. */
export function PhoneCalendar({ items, children }: { items: readonly ActionItem[]; children(items: ActionItem[]): ReactNode }) {
  const [day, setDay] = useState<string | null>(null);
  const today = new Date();
  const first = new Date(today.getFullYear(), today.getMonth(), 1);
  const length = new Date(today.getFullYear(), today.getMonth() + 1, 0).getDate();
  const dated = items.map(item => ({ item, on: actionCalendarKey(item) })).filter(({ on }) => on)
    .sort((a, b) => a.on.localeCompare(b.on));
  const due = new Map(dated.map(({ item, on }) => [on, item]));
  const now = toDateKey(today);
  const shown = (day ? dated.filter(({ on }) => on === day) : dated.filter(({ on }) => on >= now).slice(0, 3)).map(({ item }) => item);
  const loose = items.filter(item => !actionCalendarKey(item));
  return <>
    <h2 className="phone-board-month">{first.toLocaleDateString(undefined, { month: "long" })}</h2>
    <div className="phone-board-days">
      {DAYS.map(name => <span key={name} aria-hidden="true">{name}</span>)}
      {Array.from({ length }, (_, index) => {
        const date = addDays(first, index), key = toDateKey(date), item = due.get(key);
        return (
          <button key={key} type="button" aria-pressed={day === key} aria-current={key === now ? "date" : undefined}
            aria-label={date.toLocaleDateString(undefined, { day: "numeric", month: "long" }) + (item ? ", something is due" : "")}
            data-due={item ? "" : undefined} data-activity-tone={item && activityTone(statusStage(item.status, item.egregoreProjectId || ""))}
            style={index ? undefined : { gridColumnStart: (first.getDay() + 6) % 7 + 1 }}
            onClick={() => setDay(day === key ? null : key)}>{index + 1}</button>
        );
      })}
    </div>
    {shown.length ? children(shown) : <p className="lens-phone-none">{day ? "Nothing on this day." : "Nothing is due from now on."}</p>}
    {!day && loose.length > 0 && <><PhoneGroup title="Without a day" count={loose.length} />{children(loose)}</>}
  </>;
}

/** The round key of the board: a tap writes one down, a hold says it to the assistant. */
export function PhoneNewTicket({ word, onNew, onSay }: { word: BoardWord; onNew(): void; onSay(): void }) {
  return (
    <PhoneMain>
      <PhoneKey large label={`New ${word}. Hold to say it`} onClick={onNew} hold={{ start() {}, end(kept) { if (kept) onSay(); } }}>
        <Plus aria-hidden="true" />
      </PhoneKey>
    </PhoneMain>
  );
}
