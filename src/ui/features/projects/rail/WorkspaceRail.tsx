import { useState, type ReactNode } from "react";
import {
  Check,
  ArrowUpRight,
  BookOpen,
  ChevronDown,
  ClipboardList,
  Files,
  FolderKanban,
  Layers,
  MessageSquare,
  Network,
  PanelLeft,
  Plus,
  Puzzle,
  SlidersHorizontal,
  Search,
  Users,
} from "lucide-react";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/ui/design/primitives";
import { getExtensionSurface } from "@/stores/extensions";
import { surfaceIdsInTree } from "@/ui/workbench/protocol/layoutReducer";
import {
  CompanionTarget,
  useRailCompanion,
} from "@/ui/workbench/RailCompanion";
import { PhoneFilesGrip } from "@/ui/workbench/layout/PhoneFilesGrip";
import type { LayoutPort } from "@/ports";
import { WorkspaceTicketsSlot } from "@/plugin/workspaceTicketsDoor";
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
  title,
  action,
  children,
}: {
  title: string;
  action: ReactNode;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(true);
  return (
    <section className="lens-ws-section">
      <div className="lens-ws-bar">
        <button aria-expanded={open} onClick={() => setOpen(!open)}>
          {title}
          <ChevronDown />
        </button>
        <span />
        {action}
      </div>
      {open && children}
    </section>
  );
}

type Props = {
  desktopHead?: ReactNode;
  drawer?: { close(): void; search(): void; settings(): void };
  layout: LayoutPort;
  plugins: Map<string, { label: string; content: ReactNode }>;
  compact?: (section: string) => ReactNode;
  board: boolean;
  launcher: ReactNode;
  footer: ReactNode;
  bottomAction?: ReactNode;
  finish: () => void;
  manual: string;
  select: (id: string) => void;
};

export function WorkspaceRail({
  desktopHead,
  drawer,
  layout,
  plugins,
  compact,
  board,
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
  const sections: DockItem[] = [
    { id: "open", label: "Open tabs", Icon: PanelLeft },
  ];
  if (compact) sections.push({ id: "agents", label: "Agents", Icon: Users });
  if (board)
    sections.push({ id: "tickets", label: "My tickets", Icon: ClipboardList });
  if (compact)
    sections.push({
      id: "channels",
      label: "Channels",
      Icon: MessageSquare,
      defaultHidden: true,
    });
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
  function choose(id: string) {
    setOverride({ context, id });
    if (id !== companion?.kind) select(id);
  }
  const openTabs = surfaceIdsInTree(main.tree ?? null);
  if (current && !openTabs.includes(current)) openTabs.push(current);
  const [expandedTabs, setExpandedTabs] = useState(false);
  const foldTabs = drawer && openTabs.length > 3;
  const visibleTabs =
    foldTabs && !expandedTabs ? openTabs.slice(0, 3) : openTabs;
  if (current && !visibleTabs.includes(current)) visibleTabs[2] = current;
  const sharedActions = (
    <>
      {active.id === "workspace" && (
        <button
          aria-label={drawer ? "Edit workspace" : undefined}
          onClick={dock.editSections}
        >
          <SlidersHorizontal />
          {!drawer && "Edit"}
        </button>
      )}
      {(active.id !== "workspace" ||
        !dock.sections.some((s) => s.id === "open")) && (
        <Launcher>{launcher}</Launcher>
      )}
    </>
  );
  return (
    <>
      {drawer && (
        <PhoneFilesGrip title="More" onClose={drawer.close}>
          <strong>{active.label}</strong>
          <button aria-label="Search" onClick={drawer.search}>
            <Search />
          </button>
          {sharedActions}
        </PhoneFilesGrip>
      )}
      <aside className="lens-rail-merged" data-testid="merged-rail">
        {!drawer && (
          <>
            {desktopHead}
            <div className="lens-ws-title">
              <strong>{active.label}</strong>
              {sharedActions}
            </div>
          </>
        )}
        <div
          className="lens-ws-body"
          key={active.id}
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
            dock.sections.map((section) => {
              const target =
                section.id === "tickets" ? "lens.action-board" : "lens.nexus";
              const action =
                section.id === "open" ? (
                  <Launcher>{launcher}</Launcher>
                ) : (
                  dock.tabs.some((t) => t.id === target) && (
                    <button
                      aria-label={"Show " + plugins.get(target)?.label}
                      onClick={() => choose(target)}
                    >
                      <ArrowUpRight />
                    </button>
                  )
                );
              return (
                <Section key={section.id} title={section.label} action={action}>
                  {section.id === "open" ? (
                    <>
                      {visibleTabs.map((id) => {
                        const tab = layout.state.surfaces[id];
                        if (!tab) return null;
                        const Icon =
                          icons[tab.extensionId ?? tab.kind] ?? PanelLeft;
                        return (
                          <button
                            className="lens-ws-tab"
                            key={id}
                            aria-current={current === id ? "page" : undefined}
                            onClick={() => {
                              layout.focusSurface(id);
                              finish();
                            }}
                          >
                            <Icon />
                            <span>{tab.title || tab.kind}</span>
                            {current === id && <i />}
                          </button>
                        );
                      })}
                      {foldTabs && (
                        <button
                          className="lens-ws-more-tabs"
                          aria-expanded={expandedTabs}
                          onClick={() => setExpandedTabs((value) => !value)}
                        >
                          {expandedTabs
                            ? "Show fewer tabs"
                            : "Show all " + openTabs.length + " tabs"}
                          <ChevronDown size={14} />
                        </button>
                      )}
                      {!openTabs.length && (
                        <span className="lens-ws-empty">No open tabs</span>
                      )}
                    </>
                  ) : section.id === "tickets" ? (
                    <WorkspaceTicketsSlot />
                  ) : (
                    compact?.(section.id)
                  )}
                </Section>
              );
            })
          ) : companion && current && active.id === companion.kind ? (
            <CompanionTarget owner={current} kind={companion.kind} />
          ) : (
            plugins.get(active.id)?.content
          )}
        </div>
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
        {bottomAction}
        {dock.dialogs}
      </aside>
    </>
  );
}
