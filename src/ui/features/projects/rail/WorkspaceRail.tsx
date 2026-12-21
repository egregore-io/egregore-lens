import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  ArrowDown,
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
  Search,
  Users,
} from "lucide-react";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/ui/design/primitives";
import { getExtensionSurface } from "@/stores/extensions";
import {
  CompanionTarget,
  useRailCompanion,
} from "@/ui/workbench/RailCompanion";
import { PhoneFilesGrip } from "@/ui/workbench/layout/PhoneFilesGrip";
import type { LayoutPort } from "@/ports";
import { WorkspaceTicketsSlot } from "@/plugin/workspaceTicketsDoor";
import {
  WorkspaceSectionContext,
  type WorkspaceSectionReporter,
} from "@/plugin/workspaceSectionDoor";
import {
  useWorkspaceDock,
  WorkspaceDock,
  type DockItem,
} from "./WorkspaceDock";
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

/** Channels and Projects share a row when two of them sit side by side. */
const HALF_SECTIONS = new Set(["channels", "projects"]);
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
  half,
  count: ownCount,
  children,
}: {
  id: string;
  title: string;
  half: boolean;
  count?: number;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(true);
  const [reported, setReported] = useState<number | null>(null);
  const reporter = useMemo<WorkspaceSectionReporter>(
    () => ({ setCount: setReported }),
    [],
  );
  const count = ownCount ?? reported;
  const bodyId = `lens-ws-section-${id}`;
  return (
    <section
      className="lens-ws-section"
      data-section={id}
      data-half={half || undefined}
      aria-label={title}
    >
      <div className="lens-ws-bar">
        <button
          aria-expanded={open}
          aria-controls={bodyId}
          onClick={() => setOpen(!open)}
        >
          <span>{title}</span>
          {open ? <ChevronDown aria-hidden /> : <ChevronRight aria-hidden />}
        </button>
        <span className="lens-ws-rule" aria-hidden />
        {count !== null && (
          <small className="lens-ws-count" aria-label={`${count} ${title}`}>
            {count}
          </small>
        )}
      </div>
      {/* Collapsed bodies stay mounted so the heading keeps its count. */}
      <div id={bodyId} className="lens-ws-section-body" hidden={!open}>
        <WorkspaceSectionContext.Provider value={reporter}>
          {children}
        </WorkspaceSectionContext.Provider>
      </div>
    </section>
  );
}

export type WorkspaceProjects = {
  items: { id: string; name: string }[];
  activeId: string | null;
  open: (id: string) => void;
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

type Props = {
  desktopHead?: ReactNode;
  drawer?: { close(): void; search(): void; settings(): void };
  layout: LayoutPort;
  plugins: Map<string, { label: string; content: ReactNode }>;
  compact?: (section: string, active?: Record<string, string>) => ReactNode;
  board: boolean;
  projects?: WorkspaceProjects;
  launcher: ReactNode;
  footer: ReactNode;
  bottomAction?: ReactNode;
  finish: () => void;
  manual: string;
  select: (id: string) => void;
};

/** The Nexus conversation open in main, so its rail row can show as selected. */
function activeConversation(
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
  desktopHead,
  drawer,
  layout,
  plugins,
  compact,
  board,
  projects,
  launcher,
  footer,
  bottomAction,
  finish,
  manual,
  select,
}: Props) {
  const main = layout.state.regions.main;
  const current = main.activeSurfaceId;
  const surface = current ? layout.state.surfaces[current] : undefined;
  const companion = useRailCompanion(current);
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
      : follow && automatic
        ? follow.id
        : manual;
  const active = dock.tabs.find((tab) => tab.id === selected) ?? tabs[0];
  // Edit keeps a draft of the section order. Done saves it; Cancel drops it.
  const [draft, setDraft] = useState<string[] | null>(null);
  const editing = draft !== null && active.id === "workspace";
  function choose(id: string) {
    setDraft(null);
    setOverride({ context, id });
    if (id !== companion?.kind) select(id);
  }
  const startEdit = () => setDraft(dock.sections.map((section) => section.id));
  const saveEdit = () => {
    if (draft) dock.saveSections(draft);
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
  const visibleSections = editing ? [] : dock.sections;
  const halves = new Set<string>();
  visibleSections.forEach((section, index) => {
    const next = visibleSections[index + 1];
    if (
      !halves.has(section.id) &&
      HALF_SECTIONS.has(section.id) &&
      next &&
      HALF_SECTIONS.has(next.id)
    ) {
      halves.add(section.id);
      halves.add(next.id);
    }
  });
  return (
    <>
      {drawer && (
        <PhoneFilesGrip title="More" onClose={drawer.close}>
          <strong>{active.label}</strong>
          <button aria-label="Search" onClick={drawer.search}>
            <Search />
          </button>
          {editButton}
          {/* The phone has no other header to reach destinations from. */}
          <Launcher>{launcher}</Launcher>
        </PhoneFilesGrip>
      )}
      <aside
        ref={railRef}
        className="lens-rail-merged"
        data-testid="merged-rail"
        data-editing={editing || undefined}
      >
        {!drawer && (
          <>
            {desktopHead}
            <div className="lens-ws-title" data-view={active.id}>
              <h2>{active.label}</h2>
              {active.id !== "workspace" && <Launcher>{launcher}</Launcher>}
            </div>
          </>
        )}
        <div
          className="lens-ws-body"
          key={active.id}
          data-view={active.id === "workspace" ? "workspace" : undefined}
          onClick={(event) => {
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
                available={dock.availableSections}
                onChange={setDraft}
                onReset={() =>
                  setDraft(
                    dock.availableSections
                      .filter((section) => !section.defaultHidden)
                      .map((section) => section.id),
                  )
                }
              />
            ) : (
              <>
              {visibleSections.map((section) => (
                <Section
                  key={section.id}
                  id={section.id}
                  title={section.label}
                  half={halves.has(section.id)}
                  count={
                    section.id === "projects" ? projects?.items.length : undefined
                  }
                >
                  {section.id === "tickets" ? (
                    <WorkspaceTicketsSlot />
                  ) : section.id === "projects" && projects ? (
                    <ProjectsList projects={projects} finish={finish} />
                  ) : (
                    compact?.(section.id, conversation)
                  )}
                </Section>
              ))}
              {dock.availableSections.length > 0 && (
                <button className="lens-ws-add lens-ws-add-section" onClick={startEdit}>
                  <Plus aria-hidden />
                  Add section
                </button>
              )}
              </>
            )
          ) : companion && current && active.id === companion.kind ? (
            <CompanionTarget owner={current} kind={companion.kind} />
          ) : (
            plugins.get(active.id)?.content
          )}
        </div>
        <footer className="lens-ws-footer">
          {footer}
          <WorkspaceDock
            tabs={dock.tabs}
            activeId={active.id}
            onSelect={choose}
            onCustomize={dock.editTabs}
            onSettings={drawer?.settings}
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
          />
          {bottomAction && (
            <div className="lens-rl-foot-row lens-ws-utilities">
              {bottomAction}
              {editButton}
            </div>
          )}
        </footer>
        {dock.dialogs}
      </aside>
    </>
  );
}
