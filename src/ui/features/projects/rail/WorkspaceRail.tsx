import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  Check,
  BookOpen,
  ChevronDown,
  ChevronRight,
  ClipboardList,
  Files,
  FolderKanban,
  Hash,
  Layers,
  MessageSquare,
  Minus,
  Network,
  PanelLeft,
  Pencil,
  Plus,
  Puzzle,
  Repeat2,
  Search,
  Users,
} from "lucide-react";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/ui/design/primitives";
import { getExtensionSurface } from "@/stores/extensions";
import { useSurfaceLeftTabs, WholeScreenLeftTarget } from "@/ui/workbench/wholeScreen";
import { usePhoneLayout } from "@/ui/design/utils/phonePeek";
import { StampedIcon } from "@/ui/design/icons/StampedIcon";
import { PhoneFilesGrip } from "@/ui/workbench/layout/PhoneFilesGrip";
import type { LayoutPort } from "@/ports";
import { WorkspaceTicketsSlot } from "@/plugin/workspaceTicketsDoor";
import {
  WorkspaceSectionContext,
  type WorkspaceSectionReporter,
  type WorkspaceSectionSearch,
} from "@/plugin/workspaceSectionDoor";
import { RailGlide } from "./RailGlide";
import {
  useWorkspaceDock,
  WorkspaceDock,
  type DockItem,
} from "./WorkspaceDock";
import { PhonePlaceRows, PhoneProjectRows, PhoneWorkspacePart, type PhoneWorkspacePlace } from "./PhoneWorkspace";
import { Unfolds } from "@/ui/design/motion/Unfolds";
import { FoldMotion } from "./FoldMotion";
import { PluginBlock, pluginBlockId, type PluginBlockEntry } from "./PluginBlock";
import { FoldedDock, type FoldedPlace } from "./FoldedRail";
import "./WorkspaceRail.css";
import "./WorkspaceTheme.css";

const icons: Record<string, typeof Layers> = {
  "lens.nexus": Network,
  "lens.action-board": ClipboardList,
  "lens.projects": FolderKanban,
  files: Files,
  contents: BookOpen,
  chat: MessageSquare,
};

const PROJECT_LIMIT = 3;

function Launcher({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button aria-label="Open a tab" title="Open a tab">
          <Plus />
        </button>
      </PopoverTrigger>
      <PopoverContent
        className="lens-ws-launcher"
        aria-label="Open a tab"
        side="bottom"
        align="end"
        onClick={(event) => {
          if (event.target instanceof Element && event.target.closest("button"))
            setOpen(false);
        }}
      >
        {children}
      </PopoverContent>
    </Popover>
  );
}

function Section({
  id,
  title,
  Icon,
  folded,
  onUnfold,
  count: ownCount,
  pending = false,
  drawer = false,
  children,
}: {
  id: string;
  title: string;
  Icon: DockItem["Icon"];
  /** Only its icon and count show; the rows wait until the rail opens. */
  folded: boolean;
  onUnfold(): void;
  count?: number;
  /** Its number is not known yet. */
  pending?: boolean;
  /** In the left drawer of the phone. */
  drawer?: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(true);
  const [reported, setReported] = useState<number | null>(null);
  const [search, setSearch] = useState<WorkspaceSectionSearch | null>(null);
  const reporter = useMemo<WorkspaceSectionReporter>(
    () => ({ setCount: setReported, setSearch }),
    [],
  );
  const count = ownCount ?? reported;
  if (drawer)
    return (
      <PhoneWorkspacePart title={title} count={count}>
        <WorkspaceSectionContext.Provider value={reporter}>{children}</WorkspaceSectionContext.Provider>
      </PhoneWorkspacePart>
    );
  // The agents are drawn folded by their owner: faces, not an icon.
  const faces = folded && id === "agents";
  const bodyId = `lens-ws-section-${id}`;
  return (
    <section
      className="lens-ws-section"
      data-section={id}
      data-lens-opening-pending={pending || (id === "tickets" && count === null) ? "" : undefined}
      aria-label={title}
    >
      <div className="lens-ws-bar" hidden={faces}>
        <button
          aria-expanded={open && !folded}
          aria-controls={bodyId}
          title={folded ? (count ? `${title}, ${count}` : title) : undefined}
          onClick={() => {
            if (folded) {
              setOpen(true);
              onUnfold();
            } else setOpen(!open);
          }}
        >
          <Icon className="lens-ws-bar-icon" aria-hidden />
          <span>{title}</span>
          <ChevronDown aria-hidden data-turned={open ? undefined : ""} />
        </button>
        <span className="lens-ws-rule" aria-hidden />
        {search && !folded && (
          <button
            type="button"
            className="lens-ws-bar-search"
            aria-label={search.label}
            title={search.label}
            onClick={() => {
              setOpen(true);
              search.open();
            }}
          >
            <Search aria-hidden />
          </button>
        )}
        {count !== null && (
          <small className="lens-ws-count" aria-label={`${count} ${title}`}>
            {count}
          </small>
        )}
      </div>
      {/* Collapsed bodies stay mounted so the heading keeps its count. */}
      <Unfolds stays still={folded} open={faces || (!folded && open)} id={bodyId} data-lens-opening-agents={id === "agents" ? "" : undefined} className="lens-ws-section-body">
        <WorkspaceSectionContext.Provider value={reporter}>
          {children}
        </WorkspaceSectionContext.Provider>
      </Unfolds>
    </section>
  );
}

export type WorkspaceProjects = {
  items: { id: string; name: string }[];
  activeId: string | null;
  /** They are being read. */
  loading?: boolean;
  open: (id: string) => void;
  /** Stands instead of the names while the page of all projects is open. */
  list?: ReactNode;
  /** What stands in the folded rail instead of the one icon. */
  folded?(instead: ReactNode): ReactNode;
};

function ProjectsList({
  projects,
  finish,
}: {
  projects: WorkspaceProjects;
  finish: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const { items, activeId } = projects;
  if (!items.length)
    return <span className="lens-ws-empty">No projects yet</span>;
  const shown =
    expanded || items.length <= PROJECT_LIMIT
      ? items
      : items.slice(0, PROJECT_LIMIT);
  return (
    <>
      {shown.map((project) => (
        <button
          key={project.id}
          className="lens-ws-entry"
          title={project.name}
          aria-current={project.id === activeId ? "page" : undefined}
          onClick={() => {
            projects.open(project.id);
            finish();
          }}
        >
          <Layers aria-hidden />
          <span>{project.name}</span>
        </button>
      ))}
      {items.length > PROJECT_LIMIT && (
        <button
          className="lens-ws-more"
          aria-expanded={expanded}
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded ? "Show fewer" : `Show all ${items.length}`}
          {expanded ? <ChevronDown aria-hidden /> : <ChevronRight aria-hidden />}
        </button>
      )}
    </>
  );
}

function SectionEditor({
  ids,
  available,
  onChange,
  onReset,
}: {
  ids: string[];
  available: DockItem[];
  onChange: (ids: string[]) => void;
  onReset: () => void;
}) {
  const byId = new Map(available.map((item) => [item.id, item]));
  const shown = ids.flatMap((id) => byId.get(id) ?? []);
  const hidden = available.filter((item) => !ids.includes(item.id));
  const move = (from: number, to: number) => {
    const next = shown.map((item) => item.id);
    next.splice(to, 0, ...next.splice(from, 1));
    onChange(next);
  };
  return (
    <div className="lens-ws-editor" role="group" aria-label="Edit workspace">
      <h3>Workspace sections</h3>
      {shown.map(({ id, label, Icon, owner }, index) => (
        <div key={id} className="lens-ws-config">
          <Icon aria-hidden />
          <div>
            {label}
            {owner && <small>{owner}</small>}
          </div>
          <button
            className="lens-ws-push"
            aria-label={`Move ${label} up`}
            title={`Move ${label} up`}
            disabled={index === 0}
            onClick={() => move(index, index - 1)}
          >
            <ArrowUp aria-hidden />
          </button>
          <button
            aria-label={`Move ${label} down`}
            title={`Move ${label} down`}
            disabled={index === shown.length - 1}
            onClick={() => move(index, index + 1)}
          >
            <ArrowDown aria-hidden />
          </button>
          <button
            aria-label={`Hide ${label}`}
            title={`Hide ${label}`}
            onClick={() => onChange(shown.flatMap((item) => (item.id === id ? [] : item.id)))}
          >
            <Minus aria-hidden />
          </button>
        </div>
      ))}
      {hidden.length > 0 && <h3>Available sections</h3>}
      {hidden.map(({ id, label, Icon, owner }) => (
        <button
          key={id}
          className="lens-ws-config"
          aria-label={`Add ${label}`}
          onClick={() => onChange([...shown.map((item) => item.id), id])}
        >
          <Icon aria-hidden />
          <div>
            {label}
            {owner && <small>{owner}</small>}
          </div>
          <Plus aria-hidden className="lens-ws-push" />
        </button>
      ))}
      <button className="lens-ws-add" onClick={onReset}>
        Reset workspace layout
      </button>
    </div>
  );
}

/** On the phone the chats have a drawer of their own, tasks and projects a sign at the bottom. */
const SEEN_ELSEWHERE: ReadonlySet<string> = new Set(["lens.nexus", "lens.projects", "lens.action-board"]);
const AMONG_THE_CHATS: ReadonlySet<string> = new Set(["agents", "channels"]);

type Props = {
  /** The desktop rail's own top; the phone drawer has its grip instead. */
  head?: {
    search(): void;
    /** Folds the rail to one column, or opens it again. */
    toggle(): void;
    newSession?: { active: boolean; open(): void };
    agentsPage?: { active: boolean; count: number | null; open(): void };
    jobsPage?: { active: boolean; count: number | null; open(): void };
  };
  /** Set while the rail is folded to one column: what its places open. */
  folded?: { places: FoldedPlace[]; pinned: FoldedPlace[] };
  /** The left drawer of the phone. It has no dock: every place it knows is a row in it. */
  drawer?: { close(): void; chats(): void; search(): void; createProject(): void; places: readonly PhoneWorkspacePlace[] };
  layout: LayoutPort;
  /** `open`: the page that belongs to the tab, opened with it. */
  plugins: Map<string, { label: string; content: ReactNode; open?: () => void }>;
  compact?: (section: string, active?: Record<string, string>) => ReactNode;
  board: boolean;
  /** Blocks plugins offer for the Workspace. */
  blocks?: PluginBlockEntry[];
  projects?: WorkspaceProjects;
  launcher: ReactNode;
  footer: ReactNode;
  bottomAction?: ReactNode;
  finish: () => void;
  manual: string;
  select: (id: string) => void;
};

/** The Nexus conversation open in main, so its rail row can show as selected. */
export function activeConversation(
  surface: LayoutPort["state"]["surfaces"][string] | undefined,
): Record<string, string> | undefined {
  if (
    surface?.extensionId !== "lens.nexus" ||
    surface.extensionSurfaceId !== "nexus-conversation"
  )
    return undefined;
  const params = surface.params ?? {};
  const active: Record<string, string> = {};
  for (const [from, to] of [
    ["mode", "activeMode"],
    ["target", "activeTarget"],
    ["agentId", "activeAgentId"],
    ["sessionId", "activeSessionId"],
  ] as const) {
    const value = params[from];
    if (typeof value === "string" && value) active[to] = value;
  }
  return active.activeMode ? active : undefined;
}

export function WorkspaceRail({
  head,
  folded,
  drawer,
  layout,
  plugins,
  compact,
  board,
  blocks,
  projects,
  launcher,
  footer,
  bottomAction,
  finish,
  manual,
  select,
}: Props) {
  const phone = usePhoneLayout();
  const main = layout.state.regions.main;
  const current = main.activeSurfaceId;
  const surface = current ? layout.state.surfaces[current] : undefined;
  // A page keeps its own lists where the rail has no half for the open window.
  const list = useSurfaceLeftTabs(current).find(({ id }) => id === "files" || id === "contents");
  const companion = list && { kind: list.id as "files" | "contents" };
  const owner = surface?.extensionId;
  const view = surface?.extensionSurfaceId;
  const behavior =
    owner && view
      ? getExtensionSurface(owner, view)?.surface?.railBehavior
      : undefined;
  const candidate = companion?.kind ?? owner;
  const tabs: DockItem[] = [
    { id: "workspace", label: "Workspace", Icon: Layers },
  ];
  for (const [id, { label }] of plugins)
    tabs.push({ id, label, Icon: icons[id] ?? Puzzle });
  if (companion)
    tabs.push({
      id: companion.kind,
      label: companion.kind === "files" ? "Files" : "Contents",
      Icon: icons[companion.kind],
    });
  // Default order: Agents, My tickets, Channels, Projects. A section whose
  // plugin is missing is simply not offered; it never shows sample rows.
  const sections: DockItem[] = [];
  if (compact)
    sections.push({ id: "agents", label: "Agents", Icon: Users, owner: "Nexus" });
  if (board)
    sections.push({
      id: "tickets",
      label: "My tickets",
      Icon: ClipboardList,
      owner: "Action Board",
    });
  if (compact)
    sections.push({ id: "channels", label: "Channels", Icon: Hash, owner: "Nexus" });
  if (projects)
    sections.push({ id: "projects", label: "Projects", Icon: Layers, owner: "Projects" });
  // A plugin's block is offered, never put into the rail unasked.
  const pluginBlocks = new Map((blocks ?? []).map((entry) => [pluginBlockId(entry), entry]));
  for (const [id, { extension, rail }] of pluginBlocks)
    sections.push({ id, label: rail.label, Icon: Puzzle, owner: extension.name, defaultHidden: true });
  const dock = useWorkspaceDock(tabs, sections);
  const follow =
    behavior !== "dedicated" && dock.tabs.find((t) => t.id === candidate);
  const key = [
    "lens.rail.follow",
    owner,
    view,
    surface?.kind,
    companion?.kind,
  ].join("/");
  const [choices, setChoices] = useState<Record<string, boolean>>({});
  let saved: string | null = null;
  try {
    saved = localStorage.getItem(key);
  } catch {
    /* private window */
  }
  const automatic =
    choices[key] ??
    (saved === null ? !!companion || behavior === "follow" : saved === "true");
  const context = current + key;
  const [override, setOverride] = useState<{
    context: string;
    id: string;
  } | null>(null);
  if (override && override.context !== context) setOverride(null);
  const selected =
    override?.context === context
      ? override.id
      : drawer ? "workspace" : follow && automatic
        ? follow.id
        : manual;
  // Folded, the rail is always the Workspace.
  const active =
    (!folded && dock.tabs.find((tab) => tab.id === selected)) || tabs[0];
  // Edit keeps a draft of the section order. Done saves it; Cancel drops it.
  const [draft, setDraft] = useState<string[] | null>(null);
  const editing = draft !== null && !folded && active.id === "workspace";
  function choose(id: string) {
    setDraft(null);
    setOverride({ context, id });
    if (id !== companion?.kind) select(id);
    plugins.get(id)?.open?.();
  }
  const here = (section: DockItem) => !drawer || !AMONG_THE_CHATS.has(section.id);
  const startEdit = () => setDraft(dock.sections.filter(here).map((section) => section.id));
  const saveEdit = () => {
    // What the drawer leaves to the chats keeps its place on a wide window.
    const kept = drawer ? dock.sections.filter(({ id }) => AMONG_THE_CHATS.has(id)).map(({ id }) => id) : [];
    if (draft) dock.saveSections([...kept, ...draft]);
    setDraft(null);
  };
  const cancelEdit = () => setDraft(null);
  useEffect(() => {
    if (!editing) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) setDraft(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [editing]);
  // Entering or leaving Edit swaps the footer buttons: keep keyboard focus on
  // the toggle (Done, then Edit again) instead of dropping it to the page.
  const railRef = useRef<HTMLElement | null>(null);
  const wasEditing = useRef(editing);
  useEffect(() => {
    if (wasEditing.current === editing) return;
    wasEditing.current = editing;
    // The phone drawer seats the toggle in its grip, beside the rail.
    const scope = railRef.current?.parentElement;
    const focused = document.activeElement;
    if (focused && focused !== document.body && !scope?.contains(focused)) return;
    scope?.querySelector<HTMLElement>(".lens-ws-customize")?.focus({ preventScroll: true });
  }, [editing]);
  const conversation = activeConversation(surface);
  const editButton = active.id === "workspace" && (
    editing ? (
      <>
        <button
          className="lens-ws-cancel"
          onClick={cancelEdit}
        >
          Cancel
        </button>
        <button
          className="lens-ws-customize"
          aria-label="Done"
          title="Save workspace layout"
          aria-pressed
          onClick={saveEdit}
        >
          <Check aria-hidden />
          Done
        </button>
      </>
    ) : (
      <button
        className="lens-ws-customize"
        aria-label="Edit workspace"
        title="Edit workspace"
        aria-pressed={false}
        onClick={startEdit}
      >
        <Pencil aria-hidden />
      </button>
    )
  );
  const visibleSections = editing ? [] : dock.sections.filter(here);
  // Opening a section from the folded rail brings it into view.
  const [reveal, setReveal] = useState<string | null>(null);
  useEffect(() => {
    if (!reveal || folded) return;
    const section = railRef.current?.querySelector(`[data-section="${reveal}"]`);
    section?.scrollIntoView?.({ block: "nearest" });
    section?.querySelector<HTMLElement>(".lens-ws-bar button")?.focus({ preventScroll: true });
    setReveal(null);
  }, [reveal, folded]);
  return (
    <>
      {drawer && (
        <PhoneFilesGrip title="Workspace" onClose={drawer.close}>
          <button aria-label={active.id === "workspace" ? "Back to chats" : "Back to Workspace"}
            onClick={active.id === "workspace" ? drawer.chats : () => choose("workspace")}>
            <ArrowLeft />
          </button>
          <strong>{active.label}</strong>
          <span className="lens-phone-signs lens-phone-part">
            <button aria-label="Search" onClick={drawer.search}>
              <Search />
            </button>
            {editButton}
          </span>
        </PhoneFilesGrip>
      )}
      <aside
        ref={railRef}
        className="lens-rail-merged"
        data-testid={folded ? "rail-spine" : "merged-rail"}
        data-folded={folded ? "" : undefined}
        data-editing={editing || undefined}
      >
        {!drawer && (
          <>
            <div className="lens-ws-title" data-view={active.id}>
              {head && (
                <button
                  type="button"
                  className="lens-rail-mark"
                  title={folded ? "Expand rail (Ctrl+B)" : "Collapse to icons (Ctrl+B)"}
                  aria-label={folded ? "Expand rail" : "Collapse rail"}
                  onClick={head.toggle}
                >
                  <StampedIcon name="lens" />
                </button>
              )}
              <h2 aria-label={active.label}>
                {active.id === "workspace" ? "Lens" : active.label}
              </h2>
              {!folded && active.id !== "workspace" && <Launcher>{launcher}</Launcher>}
              {!folded && head && (
                <button
                  type="button"
                  className="lens-rl-ib"
                  title="Search (Ctrl+K)"
                  aria-label="Search"
                  onClick={head.search}
                >
                  <Search aria-hidden />
                </button>
              )}
            </div>
            {head?.newSession && (
              <button
                type="button"
                className="lens-rail-newsession"
                aria-label={folded ? "New session" : undefined}
                title={folded ? "New session" : undefined}
                aria-current={head.newSession.active ? "page" : undefined}
                onClick={head.newSession.open}
              >
                <span className="lens-rail-key" aria-hidden>
                  <StampedIcon name="new" />
                </span>
                <span>New session</span>
              </button>
            )}
            {head?.agentsPage && (
              <button
                type="button"
                className="lens-rail-place"
                data-testid="rail-agents-place"
                aria-label={
                  folded
                    ? head.agentsPage.count !== null
                      ? `Agents, ${head.agentsPage.count}`
                      : "Agents"
                    : undefined
                }
                title={
                  folded
                    ? head.agentsPage.count !== null
                      ? `Agents, ${head.agentsPage.count}`
                      : "Agents"
                    : undefined
                }
                aria-current={head.agentsPage.active ? "page" : undefined}
                onClick={head.agentsPage.open}
              >
                <span className="lens-rail-place-icon" aria-hidden>
                  <Users />
                </span>
                <span className="lens-rail-place-label">Agents</span>
                {head.agentsPage.count !== null && (
                  <small className="lens-rail-place-count">{head.agentsPage.count}</small>
                )}
              </button>
            )}
            {head?.jobsPage && (
              <button
                type="button"
                className="lens-rail-place"
                data-testid="rail-jobs-place"
                aria-label={
                  folded
                    ? head.jobsPage.count !== null
                      ? `Jobs, ${head.jobsPage.count}`
                      : "Jobs"
                    : undefined
                }
                title={
                  folded
                    ? head.jobsPage.count !== null
                      ? `Jobs, ${head.jobsPage.count}`
                      : "Jobs"
                    : undefined
                }
                aria-current={head.jobsPage.active ? "page" : undefined}
                onClick={head.jobsPage.open}
              >
                <span className="lens-rail-place-icon" aria-hidden>
                  <Repeat2 />
                </span>
                <span className="lens-rail-place-label">Jobs</span>
                {head.jobsPage.count !== null && (
                  <small className="lens-rail-place-count">{head.jobsPage.count}</small>
                )}
              </button>
            )}
          </>
        )}
        <div
          className="lens-ws-body"
          key={active.id}
          data-view={active.id === "workspace" ? "workspace" : undefined}
          onClick={(event) => {
            // "All agents" on the folded rail opens it.
            if (folded && event.target instanceof Element && event.target.closest("[data-rail-show-all]"))
              head?.toggle();
            if (
              event.target instanceof Element &&
              event.target.closest(
                '.lens-ws-companion[data-kind="contents"] button',
              )
            )
              finish();
          }}
        >
          {active.id === "workspace" ? (
            editing ? (
              <SectionEditor
                ids={draft ?? []}
                available={dock.availableSections.filter(here)}
                onChange={setDraft}
                onReset={() =>
                  setDraft(
                    dock.availableSections
                      .filter((section) => here(section) && !section.defaultHidden)
                      .map((section) => section.id),
                  )
                }
              />
            ) : (
              <>
              {drawer && <PhonePlaceRows places={[
                ...drawer.places,
                ...[...plugins].filter(([id]) => !SEEN_ELSEWHERE.has(id)).map(([id, plugin]) =>
                  ({ name: id === "plugins" ? "Installed plugins" : plugin.label, Icon: Puzzle, open: () => choose(id) })),
              ]} />}
              {visibleSections.map((section) => {
                if (drawer && section.id === "projects" && projects)
                  return <PhoneProjectRows key={section.id} Icon={section.Icon} create={drawer.createProject}
                    projects={{ ...projects, open: (id) => { projects.open(id); finish(); } }} />;
                const drawn = <Section
                  key={section.id}
                  drawer={!!drawer}
                  id={section.id}
                  title={section.label}
                  Icon={section.Icon}
                  folded={!!folded}
                  onUnfold={() => {
                    setReveal(section.id);
                    head?.toggle();
                  }}
                  count={
                    section.id === "projects" ? projects?.items.length : undefined
                  }
                  pending={section.id === "projects" && !!projects?.loading && !projects.items.length}
                >
                  {section.id === "tickets" ? (
                    // Behind a chat on the phone nobody sees this section: it asks for nothing.
                    !phone || drawer ? <WorkspaceTicketsSlot /> : null
                  ) : section.id === "projects" && projects ? (
                    !folded && projects.list || <ProjectsList projects={projects} finish={finish} />
                  ) : pluginBlocks.has(section.id) ? (
                    <PluginBlock entry={pluginBlocks.get(section.id)!} />
                  ) : (
                    // The same agents, drawn as faces while folded.
                    compact?.(folded && section.id === "agents" ? "people" : section.id, conversation)
                  )}
                </Section>;
                return folded && section.id === "projects" && projects?.folded
                  ? <Fragment key={section.id}>{projects.folded(drawn)}</Fragment> : drawn;
              })}
              {drawer ? footer : <RailGlide folded={!!folded} />}
              {!drawer && !folded && dock.availableSections.length > 0 && (
                <button className="lens-ws-add lens-ws-add-section" onClick={startEdit}>
                  <Plus aria-hidden />
                  Add section
                </button>
              )}
              </>
            )
          ) : companion && current && active.id === companion.kind ? (
            <WholeScreenLeftTarget owner={current} tabId={companion.kind} />
          ) : (
            plugins.get(active.id)?.content
          )}
        </div>
        <footer className="lens-ws-footer">
          {!folded && !drawer && footer}
          {folded ? (
            <FoldedDock
              tabs={dock.tabs}
              places={folded.places}
              pinned={folded.pinned}
              onExpand={(id) => {
                if (id !== "workspace") choose(id);
                head?.toggle();
              }}
            />
          ) : drawer ? null : <WorkspaceDock
            tabs={dock.tabs}
            activeId={active.id}
            onSelect={choose}
            onCustomize={dock.editTabs}
            preference={
              follow && (
                <button
                  className="lens-dock-action lens-ws-follow"
                  aria-label={"Automatically follow " + follow.label}
                  title={"Automatically follow " + follow.label}
                  aria-pressed={automatic}
                  onClick={() => {
                    setChoices({ ...choices, [key]: !automatic });
                    try {
                      localStorage.setItem(key, String(!automatic));
                    } catch {
                      /* keep local selection */
                    }
                    setOverride(null);
                  }}
                >
                  <PanelLeft />
                  <span>Follow {follow.label}</span>
                  {automatic && <Check />}
                </button>
              )
            }
          />}
          {bottomAction ? (
            <div className="lens-rl-foot-row lens-ws-utilities">
              {bottomAction}
              {!folded && editButton}
            </div>
          ) : null}
        </footer>
        {dock.dialogs}
        <FoldMotion folded={!!folded} rail={railRef} />
      </aside>
    </>
  );
}
