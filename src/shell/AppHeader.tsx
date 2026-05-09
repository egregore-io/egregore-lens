import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Download,
  FileText,
  Info,
  ListTodo,
  Maximize2,
  MoreHorizontal,
  PanelLeft,
  PanelRight,
  Play,
  Minimize2,
  SquareTerminal,
  X,
} from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { ProviderLogo } from "@/components/ProviderLogo";
import { TaskListCard } from "@/scaffolds/task_list/TaskListSurface";
import { getSessionDetails, type SessionDetailsResult } from "@/lib/ipc";
import { useScaffold, useWorkspace } from "@/workspace/WorkspaceProvider";
import { cn } from "@/lib/utils";
import type { InternalNotesState, NoteBlock } from "@/lib/types";
import { useLayoutMax } from "./LayoutMaxContext";
import { useHeaderPortal } from "./HeaderPortal";

// Window-spanning top bar at the Shell level (above the layout tree). One
// continuous strip across rail + content + side, so the rail controls
// visually sit at the left edge of the window even though they are not
// inside the rail. Closing the rail (drag-snap or toggle) doesn't move
// the controls — they stay put.
//
//   [rail toggles]  Title  ⋯              ▶  [◆ model ▾]   ⌧  [side toggle?]

export function AppHeader() {
  const { snapshot, sessionId } = useWorkspace();
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [sessionDetails, setSessionDetails] =
    useState<SessionDetailsResult | null>(null);
  const {
    dockOpen,
    toggleDock,
    railOpen,
    toggleRail,
    sideOpen,
    toggleSide,
    maximized,
    toggle,
  } = useLayoutMax();
  const { setSideTabsTarget } = useHeaderPortal();
  const sessionTitle =
    snapshot?.episode != null ? `Cycle ${snapshot.episode}` : "New conversation";
  const sessionDirectory = sessionId
    ? `~/.local/share/egregore-lens/sessions/${sessionId}`
    : "No active session";
  const hideConversationChrome = maximized != null;
  const sideIsMaximized = maximized === "side";

  // Side width drops when the side panel closes so the right-side chrome
  // collapses to fit-content.
  useEffect(() => {
    if (!sideOpen) {
      document.documentElement.style.removeProperty("--side-width");
      document.documentElement.style.removeProperty("--side-panel-width-px");
    }
  }, [sideOpen]);

  useEffect(() => {
    if (!detailsOpen) return;
    let cancelled = false;

    setSessionDetails(null);
    getSessionDetails(sessionId)
      .then((details) => {
        if (!cancelled) setSessionDetails(details);
      })
      .catch(() => {
        if (!cancelled) {
          setSessionDetails({
            session_id: sessionId,
            directory: sessionId ? sessionDirectory : null,
            exists: false,
          });
        }
      });

    return () => {
      cancelled = true;
    };
  }, [detailsOpen, sessionDirectory, sessionId]);

  const sideHeaderWidth = sideOpen
    ? "var(--side-panel-width-px, 30vw)"
    : "2rem";
  const railHeaderWidth = railOpen
    ? "var(--rail-panel-width-px, var(--rail-width, 18vw))"
    : "6rem";
  const headerGridStyle = {
    gridTemplateColumns: `${railHeaderWidth} minmax(0, 1fr) ${sideHeaderWidth}`,
  };

  return (
    <>
      <div
        className="pointer-events-none absolute inset-x-0 top-0 z-50 grid h-9 text-xs"
        style={headerGridStyle}
      >
      <div
        className="pointer-events-auto flex h-full min-w-0 items-center gap-1 overflow-hidden px-2"
      >
        {/* Header is a transparent overlay sitting on top of the layout
            panels. Each control is `pointer-events-auto` so clicks land,
            but the strip itself shows whichever panel's bg is behind it —
            rail-control buttons sit over the rail (bg-card), title sits
            over the chat (bg-panel), side controls sit over the side.

            When the rail is open, this section reserves the rail's width
            via --rail-width so the title lands at the rail's right edge
            (matching the panel boundary below). When closed, the section
            collapses to fit-content and the title hugs the nav buttons. */}
        <HeaderIcon
          title={railOpen ? "Hide sidebar" : "Show sidebar"}
          onClick={toggleRail}
          active={railOpen}
        >
          <PanelLeft className="size-3.5" />
        </HeaderIcon>
        <HeaderIcon title="Back" disabled>
          <ChevronLeft className="size-3.5" />
        </HeaderIcon>
        <HeaderIcon title="Forward" disabled>
          <ChevronRight className="size-3.5" />
        </HeaderIcon>
      </div>

      <div
        className={`flex h-full min-w-0 items-center overflow-hidden ${
          sideOpen ? "border-b border-border" : ""
        }`}
      >
        {/* Title section flows immediately after the nav buttons (or after
            the rail-control's reserved width when the rail is open). pl-3
            gives the title breathing room from whatever sits to its left
            instead of bumping up against the rail panel edge. */}
        <div
          className={`pointer-events-auto h-full items-center gap-1 pl-5 pr-2 ${
            hideConversationChrome ? "hidden" : "flex"
          }`}
        >
          <span className="truncate font-medium">{sessionTitle}</span>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                title="Conversation menu"
                className="flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                <MoreHorizontal className="size-3.5" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start">
              <DropdownMenuItem disabled>
                <Download className="mr-2 size-3.5" />
                Export conversation
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={() => setDetailsOpen(true)}>
                <Info className="mr-2 size-3.5" />
                Details
              </DropdownMenuItem>
              <DropdownMenuItem disabled>Rename…</DropdownMenuItem>
              <DropdownMenuItem disabled>Archive</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>

        <div className="flex-1" />

        {/* Right-side controls cluster — wrapped so pointer-events-auto
            applies to all of them (the AppHeader root is pointer-events-
            none so the spacer doesn't trap clicks meant for the panels
            below the overlay). */}
        <div
          className={`pointer-events-auto h-full items-center gap-1 pr-3 ${
            hideConversationChrome ? "hidden" : "flex"
          }`}
        >
          <button
            type="button"
            title="Run last command (coming soon)"
            disabled
            className="flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40"
          >
            <Play className="size-3.5" />
          </button>

          <ModelChip />

          <button
            type="button"
            title={dockOpen ? "Hide terminal" : "Open terminal"}
            aria-pressed={dockOpen}
            onClick={toggleDock}
            className={`flex size-6 items-center justify-center rounded hover:bg-accent hover:text-foreground ${
              dockOpen ? "bg-secondary text-foreground" : "text-muted-foreground"
            }`}
          >
            <SquareTerminal className="size-3.5" />
          </button>
          <HeaderTasksPopover />
        </div>
      </div>

      {/* Side-tabs portal target — SlotFrame for the side slot renders its
          tab strip + chrome (Explorer / Notes / maximize / collapse) into
          this container. Width mirrors the measured side panel below via
          `--side-panel-width-px`. When the side is closed the section collapses
          to fit-content (just enough for the open-side button). Bg is
          transparent so it inherits the AppHeader's bg-panel — matching
          the side panel below exactly with no chance of mismatched
          shades. */}
      <div
        className={`pointer-events-auto flex h-full min-w-0 items-center justify-end overflow-hidden bg-transparent ${
          sideOpen ? "border-b border-border" : ""
        }`}
      >
        {sideOpen ? (
          <>
            <div
              ref={setSideTabsTarget}
              className="flex h-full min-w-0 flex-1 items-center overflow-hidden pl-1"
            />
            <div className="flex h-full shrink-0 items-center gap-1 pl-1 pr-2">
              <HeaderIcon
                title={
                  sideIsMaximized
                    ? "Restore side panel"
                    : "Maximize side panel"
                }
                onClick={() => toggle("side")}
              >
                {sideIsMaximized ? (
                  <Minimize2 className="size-3.5" />
                ) : (
                  <Maximize2 className="size-3.5" />
                )}
              </HeaderIcon>
              <HeaderIcon title="Hide side panel" onClick={toggleSide}>
                <PanelRight className="size-3.5" />
              </HeaderIcon>
            </div>
          </>
        ) : (
          <div className="flex h-full shrink-0 items-center pr-2">
            <HeaderIcon title="Show side panel" onClick={toggleSide}>
              <PanelRight className="size-3.5" />
            </HeaderIcon>
          </div>
        )}
      </div>
      </div>
      <SessionDetailsModal
        open={detailsOpen}
        onClose={() => setDetailsOpen(false)}
        sessionId={sessionDetails?.session_id ?? sessionId}
        sessionDirectory={sessionDetails?.directory ?? sessionDirectory}
      />
    </>
  );
}

function SessionDetailsModal({
  open,
  onClose,
  sessionId,
  sessionDirectory,
}: {
  open: boolean;
  onClose: () => void;
  sessionId: string | null;
  sessionDirectory: string;
}) {
  useEffect(() => {
    if (!open) return;

    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") onClose();
    }

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [onClose, open]);

  if (!open || typeof document === "undefined") return null;

  return createPortal(
    <div
      aria-labelledby="session-details-title"
      aria-modal="true"
      className="fixed inset-0 z-[100] flex items-center justify-center bg-black/55 px-4"
      role="dialog"
      onMouseDown={onClose}
    >
      <div
        className="w-full max-w-lg rounded-lg border border-border bg-popover p-4 text-sm text-popover-foreground shadow-2xl"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-3">
          <h2 id="session-details-title" className="font-medium">
            Session details
          </h2>
          <button
            type="button"
            aria-label="Close details"
            className="flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
            onClick={onClose}
          >
            <X className="size-4" />
          </button>
        </div>

        <div className="mt-4 divide-y divide-border rounded-md border border-border">
          <SessionDetailRow
            label="Session ID"
            value={sessionId ?? "No active session"}
          />
          <SessionDetailRow label="Directory" value={sessionDirectory} />
        </div>

        <div className="mt-4 flex justify-end">
          <button
            type="button"
            className="rounded-md border border-border px-3 py-1.5 text-sm hover:bg-accent hover:text-foreground"
            onClick={onClose}
          >
            Close
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

function SessionDetailRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="grid gap-1 px-3 py-2 sm:grid-cols-[7rem_minmax(0,1fr)] sm:gap-3">
      <div className="text-muted-foreground">{label}</div>
      <div className="min-w-0 select-all break-all font-mono text-xs text-foreground">
        {value}
      </div>
    </div>
  );
}

function ModelChip() {
  const { activeProfile, profiles, actions } = useWorkspace();
  const provider = activeProfile?.bundle.provider ?? null;
  const label = provider ? formatModelLabel(provider) : "—";
  const activeId = activeProfile?.profile_id ?? null;

  return (
    <DropdownMenu
      onOpenChange={(open) => {
        if (open) void actions.refreshProfiles();
      }}
    >
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          title={
            provider
              ? `Running ${provider}. Click to switch profile.`
              : "No active profile. Click to pick one."
          }
          className="flex h-6 max-w-[220px] items-center gap-1.5 rounded-md px-1.5 text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          {provider ? (
            <ProviderLogo providerKey={provider} size={14} />
          ) : (
            <span className="flex size-3.5 items-center justify-center text-foreground">
              ◆
            </span>
          )}
          <span className="truncate">{label}</span>
          <ChevronDown className="size-3 shrink-0" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-64">
        {profiles.length === 0 && (
          <DropdownMenuItem disabled>No profiles</DropdownMenuItem>
        )}
        {profiles.map((profile) => (
          <DropdownMenuCheckboxItem
            key={profile.id}
            checked={profile.id === activeId}
            onCheckedChange={() => {
              if (profile.id !== activeId) void actions.switchProfile(profile.id);
            }}
          >
            <div className="flex min-w-0 items-center gap-2">
              <span className="flex size-4 shrink-0 items-center justify-center">
                <ProviderLogo providerKey={profile.provider} size={14} />
              </span>
              <span className="flex min-w-0 flex-col">
                <span className="truncate text-sm">{profile.name}</span>
                <span className="truncate text-[10px] text-muted-foreground">
                  {profile.provider || "No model selected"}
                </span>
              </span>
            </div>
          </DropdownMenuCheckboxItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function formatModelLabel(provider: string): string {
  return provider.split(":").pop() ?? provider;
}

function HeaderTasksPopover() {
  const [open, setOpen] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [progressCollapsed, setProgressCollapsed] = useState(false);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          title="Open tasks"
          aria-label="Open tasks"
          onClick={(event) => {
            if (open && pinned) {
              event.preventDefault();
              setPinned(false);
              setOpen(false);
            }
          }}
          className="flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground data-[state=open]:bg-secondary data-[state=open]:text-foreground"
        >
          <ListTodo className="size-3.5" />
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        side="bottom"
        sideOffset={8}
        onEscapeKeyDown={(event) => {
          if (pinned) event.preventDefault();
        }}
        onInteractOutside={(event) => {
          if (pinned) event.preventDefault();
        }}
        className="flex max-h-[calc(100vh-4rem)] w-80 flex-col gap-3 overflow-hidden border-0 bg-transparent p-0 shadow-none"
      >
        <TaskListCard
          className="mx-0 max-w-none"
          pinned={pinned}
          collapsed={progressCollapsed}
          onPinnedChange={setPinned}
          onCollapsedChange={setProgressCollapsed}
        />
        <HeaderNotesPreview />
      </PopoverContent>
    </Popover>
  );
}

function HeaderNotesPreview() {
  const data = useScaffold("internal_notes");
  const state = data?.state as InternalNotesState | undefined;
  const notes = state?.notes ?? [];
  const { sideOpen, toggleSide } = useLayoutMax();
  const [pinned, setPinned] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const [openNoteId, setOpenNoteId] = useState<string | null>(null);

  const openFullNote = (note: NoteBlock, index: number) => {
    const noteId = noteKey(note, index);
    if (!sideOpen) toggleSide();
    const activate = () => {
      window.dispatchEvent(
        new CustomEvent("lens:activate-surface", {
          detail: { surfaceId: "internal_notes" },
        }),
      );
      window.dispatchEvent(
        new CustomEvent("lens:open-note", {
          detail: { noteId },
        }),
      );
    };
    activate();
    window.requestAnimationFrame(activate);
  };

  return (
    <section className="mx-0 flex min-h-0 w-full max-w-none flex-col rounded-2xl border border-border bg-card/95 px-4 py-3 text-sm shadow-xl shadow-black/20">
      <div className="mb-2 flex items-center gap-2">
        <FileText className="size-3.5 text-muted-foreground" />
        <h2 className="text-sm font-medium text-muted-foreground">Notes</h2>
        <div className="flex-1" />
        <button
          type="button"
          onClick={() => setPinned((value) => !value)}
          aria-pressed={pinned}
          className={cn(
            "flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground",
            pinned && "bg-secondary text-foreground",
          )}
          title={pinned ? "Unpin notes" : "Pin notes"}
          aria-label={pinned ? "Unpin notes" : "Pin notes"}
        >
          <span className="text-[11px]">pin</span>
        </button>
        <button
          type="button"
          onClick={() => setCollapsed((value) => !value)}
          className="flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
          title={collapsed ? "Expand notes" : "Collapse notes"}
          aria-label={collapsed ? "Expand notes" : "Collapse notes"}
        >
          <ChevronDown
            className={cn(
              "size-3.5 transition-transform",
              collapsed && "-rotate-90",
            )}
          />
        </button>
      </div>

      {!collapsed && (
        <div className="flex max-h-[min(22rem,calc(100vh-23rem))] min-h-0 flex-col gap-1 overflow-y-auto pr-1">
          {notes.length === 0 ? (
            <div className="px-0.5 py-2 text-xs text-muted-foreground">
              No internal notes yet.
            </div>
          ) : (
            notes.map((note, index) => {
              const key = noteKey(note, index);
              const open = openNoteId === key;
              const content = note.content ?? "";
              return (
                <div key={key}>
                  <div
                    role="button"
                    tabIndex={0}
                    onClick={() => setOpenNoteId(open ? null : key)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" || event.key === " ") {
                        event.preventDefault();
                        setOpenNoteId(open ? null : key);
                      }
                    }}
                    className={cn(
                      "flex min-h-8 cursor-pointer items-center gap-2 rounded-md px-0.5 text-sm text-foreground hover:bg-accent",
                      open && "bg-accent/60",
                    )}
                  >
                    <FileText className="size-3.5 shrink-0 text-muted-foreground" />
                    <span className="min-w-0 flex-1 truncate">
                      {firstWords(content) || "Empty note"}
                    </span>
                    <button
                      type="button"
                      onClick={(event) => {
                        event.stopPropagation();
                        openFullNote(note, index);
                      }}
                      title="Open note"
                      aria-label="Open note"
                      className="flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-background hover:text-foreground"
                    >
                      <Maximize2 className="size-3.5" />
                    </button>
                  </div>
                  {open && (
                    <div className="ml-5 max-h-40 overflow-y-auto border-l border-border px-3 py-1.5 text-xs leading-relaxed text-muted-foreground">
                      {previewBlock(content)}
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      )}
    </section>
  );
}

function noteKey(note: NoteBlock, index: number): string {
  return note.id ?? `note-${index}`;
}

function firstWords(content: string): string {
  return stripMarkdown(content).split(/\s+/).slice(0, 7).join(" ");
}

function previewBlock(content: string): string {
  const text = stripMarkdown(content);
  if (text.length <= 220) return text;
  return `${text.slice(0, 220).trim()}...`;
}

function stripMarkdown(content: string): string {
  return content
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^[-*+]\s+/gm, "")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

function HeaderIcon({
  children,
  title,
  disabled,
  onClick,
  active,
}: {
  children: React.ReactNode;
  title: string;
  disabled?: boolean;
  onClick?: () => void;
  active?: boolean;
}) {
  return (
    <button
      type="button"
      title={title}
      aria-label={title}
      disabled={disabled}
      onClick={onClick}
      className={`flex size-6 items-center justify-center rounded hover:bg-accent hover:text-foreground disabled:opacity-40 ${
        active ? "bg-secondary text-foreground" : "text-muted-foreground"
      }`}
    >
      {children}
    </button>
  );
}
