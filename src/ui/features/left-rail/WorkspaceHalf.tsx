// The person's own half of the rail: everybody one talks to, the channels, the projects, and what else was put there.
// It stays as it is while other windows open, so it keeps its place, its search and its folds by itself.
import { createContext, memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ChevronDown, Layers, Plus, Search, X } from "lucide-react";
import { Unfolds } from "@/ui/design/motion/Unfolds";
import { WorkspaceTicketsSlot } from "@/plugin/workspaceTicketsDoor";
import { WorkspaceArrangementContext, WorkspaceGroup, type WorkspaceArrangement, type WorkspaceGroupProps } from "@/plugin/workspaceArrangement";
import type { WorkbenchPane } from "@/ui/workbench/protocol";
import { PluginBlock, pluginBlockId, type PluginBlockEntry } from "@/ui/features/projects/rail/PluginBlock";
import { getLeftRail, keepPlace, setSection, toggleFolded, useLeftRail } from "./leftRailPreferences";
import { useListGlide } from "./useListGlide";
import { useSlidingPlate } from "./useSlidingPlate";

/** From this many agents on there is a search on top. */
const SEARCH_FROM = 20;
const PROJECTS_SHOWN = 6;
/** So many more rows come with each press, so a long list never comes at once. */
const STEP = 40;

type Chrome = {
  first: string | undefined;
  folded: readonly string[];
  searching: boolean;
  /** The rail itself is narrow, and shows every group. */
  narrow: boolean;
  edit(): void;
  more(id: string, by: number): void;
  extra(id: string): number;
};
const ChromeContext = createContext<Chrome | null>(null);

function Group({ id, title, total = 0, shown = total, word, actions, children }: WorkspaceGroupProps) {
  const chrome = useContext(ChromeContext)!;
  const open = chrome.searching || !chrome.folded.includes(id);
  const rest = total - shown;
  return (
    <section className="lens-lr-group" data-group={id} data-first={chrome.first === id || undefined} aria-label={title}>
      {chrome.searching ? null : (
        <h3 className="lens-lr-heading">
          <button type="button" className="lens-lr-fold" aria-label={title} aria-expanded={open} onClick={() => toggleFolded(id)}>
            <span>{title}</span>{total ? <small>{total}</small> : null}<ChevronDown aria-hidden />
          </button>
          {actions?.map(({ id: action, label, Icon, on, disabled, run }) => (
            <button key={action} type="button" className="lens-lr-act" data-on={on || undefined} disabled={disabled} title={label} aria-label={label} onClick={run}>
              <Icon aria-hidden />
            </button>
          ))}
          {chrome.first === id ? <button type="button" className="lens-lr-edit" title="Choose what stands here" onClick={chrome.edit}>Edit</button> : null}
        </h3>
      )}
      <Unfolds open={open} still={chrome.searching || chrome.narrow}>
        {children}
        {rest > 0 ? (
          <button type="button" className="lens-lr-row lens-lr-rest" onClick={() => chrome.more(id, STEP)}>
            <span>{rest} more{word ? ` ${word}` : ""}</span>
          </button>
        ) : !chrome.searching && chrome.extra(id) > 0 && total > 0 ? (
          <button type="button" className="lens-lr-row lens-lr-rest" onClick={() => chrome.more(id, 0)}><span>Show fewer</span></button>
        ) : null}
      </Unfolds>
    </section>
  );
}

export type ChatsEntry = PluginBlockEntry;
/** The conversation that is open, as the rows know it. */
export type OpenConversation = Readonly<Record<string, string>>;

/** The rows of the plugin that knows who one talks to. */
const Chats = memo(function Chats({ entry, section, conversation }: { entry: ChatsEntry; section: "agents" | "channels"; conversation: string }) {
  const Render = entry.rail.Render;
  const pane = useMemo(() => ({
    id: entry.rail.id, slot: "main", chrome: "main", active: false, title: entry.rail.label, kind: "extension",
    extensionId: entry.extension.id, surfaceId: entry.rail.surfaceId,
    params: { workspaceSection: section, ...(conversation ? JSON.parse(conversation) as OpenConversation : {}) },
  }) as WorkbenchPane, [entry, section, conversation]);
  return <Render activePane={pane} contribution={entry.rail} contract={null as never} extension={entry.extension} />;
});

const ProjectRows = memo(function ProjectRows({ projects, activeId, open, create, arrangement }: {
  projects: WorkspaceProjects["items"]; activeId: string | null; open(id: string): void; create(): void; arrangement: WorkspaceArrangement;
}) {
  const { query } = arrangement;
  const found = query ? projects.filter((project) => project.name.toLocaleLowerCase().includes(query)) : projects;
  const room = arrangement.room("projects", found.length, PROJECTS_SHOWN);
  const shown = found.slice(0, room);
  const active = found.find((project) => project.id === activeId);
  if (active && !shown.includes(active)) shown[shown.length - 1] = active;
  const actions = useMemo(() => [{ id: "new", label: "New project", Icon: Plus, run: create }], [create]);
  if (query && !found.length) return null;
  return (
    <WorkspaceGroup id="projects" title="Projects" total={found.length} shown={shown.length} actions={actions}>
      {shown.map((project) => (
        <button key={project.id} type="button" className="lens-lr-row" title={project.name} aria-current={project.id === activeId ? "page" : undefined} onClick={() => open(project.id)}>
          <Layers aria-hidden /><span>{project.name}</span>
        </button>
      ))}
      {found.length ? null : <p className="lens-lr-say">No projects yet.</p>}
    </WorkspaceGroup>
  );
});

export type WorkspaceProjects = Readonly<{
  items: readonly Readonly<{ id: string; name: string }>[];
  activeId: string | null;
  loading: boolean;
  open(id: string): void;
  create(): void;
}>;

export type WorkspaceHalfProps = {
  /** It is what one sees now. */
  shown: boolean;
  folded: boolean;
  chats: ChatsEntry | null;
  /** The open conversation, written out, so that it is the same as long as it says the same. */
  conversation: string;
  agents: number | null;
  tasks: boolean;
  blocks: readonly PluginBlockEntry[];
  projects: readonly Readonly<{ id: string; name: string }>[];
  activeProjectId: string | null;
  projectsLoading: boolean;
  openProject(id: string): void;
  createProject(): void;
};

type Offer = { id: string; title: string; from?: string; stands: boolean };

export const WorkspaceHalf = memo(function WorkspaceHalf(props: WorkspaceHalfProps) {
  const { shown, folded, chats, conversation, agents, tasks, blocks, projects, activeProjectId, projectsLoading, openProject, createProject } = props;
  const { sections, folded: foldedGroups } = useLeftRail();
  const [editing, setEditing] = useState(false);
  const [typed, setTyped] = useState("");
  const [extra, setExtra] = useState<Readonly<Record<string, number>>>({});
  const roll = useRef<HTMLDivElement>(null);
  const held = useRef<HTMLDivElement>(null);
  const searchable = (agents ?? 0) >= SEARCH_FROM;
  const query = folded || editing || !searchable ? "" : typed.trim().toLocaleLowerCase();
  useSlidingPlate(roll);
  useListGlide(roll, shown, true);
  useKeptPlace(roll, held, shown && !folded);

  const offers = useMemo<Offer[]>(() => [
    ...(chats ? [
      { id: "pinned", title: "Pinned", stands: true },
      { id: "rest", title: "Everybody else", stands: true },
      { id: "channels", title: "Channels", stands: true },
    ] : []),
    { id: "projects", title: "Projects", stands: true },
    ...(tasks ? [{ id: "tickets", title: "My tasks", stands: false }] : []),
    // A plugin's block is offered, never put into the rail unasked.
    ...blocks.map((block) => ({ id: pluginBlockId(block), title: block.rail.label, from: block.extension.name, stands: false })),
  ], [chats, tasks, blocks]);
  const standing = useMemo(() => offers.filter((offer) => sections[offer.id] ?? offer.stands).map((offer) => offer.id), [offers, sections]);

  const arrangement = useMemo<WorkspaceArrangement>(() => ({
    query, folded, Group,
    shows: (id) => standing.includes(id),
    room: (id, total, first) => {
      if (query) return Math.min(total, STEP + (extra[id] ?? 0));
      return total <= first + 1 ? total : Math.min(total, first + (extra[id] ?? 0));
    },
  }), [query, folded, standing, extra]);
  const chrome = useMemo<Chrome>(() => ({
    first: standing[0], folded: folded ? [] : foldedGroups, searching: !!query, narrow: folded,
    edit: () => setEditing(true),
    more: (id, by) => setExtra((now) => ({ ...now, [id]: by ? (now[id] ?? 0) + by : 0 })),
    extra: (id) => extra[id] ?? 0,
  }), [standing, folded, foldedGroups, query, extra]);
  const type = useCallback((next: string) => { setTyped(next); if (roll.current) roll.current.scrollTop = 0; }, []);

  let body: ReactNode;
  if (editing && !folded) {
    body = <WorkspaceEditor offers={offers} standing={standing} done={() => setEditing(false)} />;
  } else {
    body = <>
      {searchable && !folded ? (
        <label className="lens-lr-find">
          <Search aria-hidden />
          <input value={typed} placeholder="Find an agent" aria-label="Find an agent, a channel or a project" onChange={(event) => type(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape" && typed) { event.preventDefault(); event.stopPropagation(); type(""); }
              if (event.key === "Enter" && typed) roll.current?.querySelector<HTMLElement>(".nx-sess-open, .nx-chan-row, .lens-lr-group .lens-lr-row")?.click();
            }} />
          {typed ? <button type="button" aria-label="Clear the search" onClick={() => type("")}><X aria-hidden /></button> : null}
        </label>
      ) : null}
      {chats && (arrangement.shows("pinned") || arrangement.shows("rest"))
        ? <div data-lens-opening-agents=""><Chats entry={chats} section="agents" conversation={conversation} /></div> : null}
      {chats && arrangement.shows("channels") && !folded ? <Chats entry={chats} section="channels" conversation={conversation} /> : null}
      {arrangement.shows("projects") && !folded ? (
        <div data-lens-opening-pending={projectsLoading && !projects.length ? "" : undefined}>
          <ProjectRows projects={projects} activeId={activeProjectId} open={openProject} create={createProject} arrangement={arrangement} />
        </div>
      ) : null}
      {tasks && arrangement.shows("tickets") && !folded && !query ? <WorkspaceGroup id="tickets" title="My tasks"><WorkspaceTicketsSlot /></WorkspaceGroup> : null}
      {folded || query ? null : blocks.filter((block) => arrangement.shows(pluginBlockId(block))).map((block) => (
        <WorkspaceGroup key={pluginBlockId(block)} id={pluginBlockId(block)} title={block.rail.label}><PluginBlock entry={block} /></WorkspaceGroup>
      ))}
      {query ? <p className="lens-lr-say lens-lr-none">Nothing with that name.</p> : null}
      {standing.length || folded ? null : <button type="button" className="lens-lr-key" onClick={() => setEditing(true)}>Choose what stands here</button>}
    </>;
  }
  return (
    <div className="lens-lr-roll" ref={roll} data-shown={shown || undefined} data-half="workspace">
      <div ref={held}>
        <WorkspaceArrangementContext.Provider value={arrangement}>
          <ChromeContext.Provider value={chrome}>{body}</ChromeContext.Provider>
        </WorkspaceArrangementContext.Provider>
      </div>
    </div>
  );
});

function WorkspaceEditor({ offers, standing, done }: { offers: readonly Offer[]; standing: readonly string[]; done(): void }) {
  const first = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => first.current?.focus({ preventScroll: true }), []);
  return (
    <div role="group" data-first="" aria-label="What stands in your Workspace" onKeyDown={(event) => { if (event.key === "Escape") { event.preventDefault(); done(); } }}>
      <h3 className="lens-lr-heading"><span>What stands in your Workspace</span></h3>
      {offers.map(({ id, title, from }, at) => {
        const on = standing.includes(id);
        return (
          <button key={id} ref={at ? undefined : first} type="button" role="switch" aria-checked={on} className="lens-lr-row lens-lr-choose" onClick={() => setSection(id, !on)}>
            <span>{title}{from ? <small>{from}</small> : null}</span><i className="lens-lr-switch" aria-hidden />
          </button>
        );
      })}
      <button type="button" className="lens-lr-key" data-main="" onClick={done}>Done</button>
    </div>
  );
}

/** The place in the list is kept for the next start. Until the rows are there, it is asked again with every change of the height. */
function useKeptPlace(roll: React.RefObject<HTMLDivElement | null>, held: React.RefObject<HTMLDivElement | null>, shown: boolean) {
  const back = useRef(getLeftRail().place);
  useEffect(() => {
    const [box, inner] = [roll.current, held.current];
    if (!box || !inner || !back.current || typeof ResizeObserver === "undefined") return;
    const stop = () => { observer.disconnect(); box.removeEventListener("pointerdown", stop); box.removeEventListener("wheel", stop); back.current = 0; };
    const observer = new ResizeObserver(() => {
      if (box.scrollHeight - box.clientHeight < back.current) return;
      box.scrollTop = back.current;
      stop();
    });
    observer.observe(inner);
    box.addEventListener("pointerdown", stop, { passive: true });
    box.addEventListener("wheel", stop, { passive: true });
    return () => { observer.disconnect(); box.removeEventListener("pointerdown", stop); box.removeEventListener("wheel", stop); };
  }, [roll, held]);
  useEffect(() => {
    const box = roll.current;
    if (!shown || !box) return;
    const keep = () => { if (!back.current) keepPlace(box.scrollTop); };
    window.addEventListener("pagehide", keep);
    return () => { window.removeEventListener("pagehide", keep); keep(); };
  }, [roll, shown]);
}
