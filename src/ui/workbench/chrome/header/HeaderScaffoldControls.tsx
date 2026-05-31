import { useState } from "react";
import {
  ChevronDown,
  FileText,
  ListTodo,
  Maximize2,
  Pin,
  SquareTerminal,
} from "lucide-react";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
  IconButton,
} from "@/ui/design/primitives";
import { TaskListCard } from "@/ui/scaffolds/task_list/TaskListSurface";
import { useScaffoldPort } from "@/stores/ai/scaffolds";
import { useLayoutMax } from "@/stores/workbench/layout";
import { requestPaneActivation } from "@/ui/workbench/routing";
import { cn } from "@/lib/utils";
import type { InternalNotesState, NoteBlock } from "@/lib/types";

export function HeaderBuiltInScaffoldsPill({ hidden = false }: { hidden?: boolean }) {
  const { dockOpen, toggleDock, sideOpen } = useLayoutMax();

  if (hidden) return null;

  return (
    <div className="lens-header-pill-group lens-header-builtins-group pointer-events-auto mr-3 flex shrink-0 items-center gap-1">
      {!sideOpen && <HeaderNotesPopover />}

      <IconButton
        type="button"
        title={dockOpen ? "Hide Shell" : "Open Shell"}
        aria-label={dockOpen ? "Hide Shell" : "Open Shell"}
        aria-pressed={dockOpen}
        variant="ghost"
        size="icon-xs"
        onClick={toggleDock}
        className={`lens-header-button flex size-6 items-center justify-center rounded hover:bg-accent hover:text-foreground ${
          dockOpen ? "bg-secondary text-foreground" : "text-muted-foreground"
        }`}
      >
        <SquareTerminal className="size-3.5" />
      </IconButton>

      <HeaderTasksPopover />
    </div>
  );
}

function HeaderNotesPopover() {
  const [open, setOpen] = useState(false);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <IconButton
          type="button"
          title="Open notes"
          aria-label="Open notes"
          variant="ghost"
          size="icon-xs"
          className="lens-header-button flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground data-[state=open]:bg-secondary data-[state=open]:text-foreground"
        >
          <FileText className="size-3.5" />
        </IconButton>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        side="bottom"
        sideOffset={8}
        className="w-80 border-0 bg-transparent p-0 shadow-none"
      >
        <HeaderNotesPreview />
      </PopoverContent>
    </Popover>
  );
}

function HeaderTasksPopover() {
  const [open, setOpen] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [progressCollapsed, setProgressCollapsed] = useState(false);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <IconButton
          type="button"
          title="Open tasks"
          aria-label="Open tasks"
          variant="ghost"
          size="icon-xs"
          onClick={(event) => {
            if (open && pinned) {
              event.preventDefault();
              setPinned(false);
              setOpen(false);
            }
          }}
          className="lens-header-button flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground data-[state=open]:bg-secondary data-[state=open]:text-foreground"
        >
          <ListTodo className="size-3.5" />
        </IconButton>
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
  const scaffolds = useScaffoldPort();
  const data = scaffolds.getScaffold("internal_notes");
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
      requestPaneActivation("internal_notes", { reveal: true });
    };
    const openNote = () => {
      window.dispatchEvent(
        new CustomEvent("lens:open-note", {
          detail: { noteId },
        }),
      );
    };
    activate();
    window.requestAnimationFrame(() => {
      activate();
      window.requestAnimationFrame(openNote);
    });
  };

  return (
    <section className="mx-0 flex min-h-0 w-full max-w-none flex-col rounded-2xl border border-border bg-card/95 px-4 py-3 text-sm shadow-xl shadow-black/20">
      <div className="mb-2 flex items-center gap-2">
        <FileText className="size-3.5 text-muted-foreground" />
        <h2 className="text-sm font-medium text-muted-foreground">Notes</h2>
        <div className="flex-1" />
        <IconButton
          type="button"
          onClick={() => setPinned((value) => !value)}
          aria-pressed={pinned}
          variant="ghost"
          size="icon-xs"
          className={cn(
            "flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground",
            pinned && "bg-secondary text-foreground",
          )}
          title={pinned ? "Unpin notes" : "Pin notes"}
          aria-label={pinned ? "Unpin notes" : "Pin notes"}
        >
          <Pin className="size-3.5 fill-current" />
        </IconButton>
        <IconButton
          type="button"
          onClick={() => setCollapsed((value) => !value)}
          variant="ghost"
          size="icon-xs"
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
        </IconButton>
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
                    <IconButton
                      type="button"
                      onClick={(event) => {
                        event.stopPropagation();
                        openFullNote(note, index);
                      }}
                      title="Open note"
                      aria-label="Open note"
                      variant="ghost"
                      size="icon-xs"
                      className="flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-background hover:text-foreground"
                    >
                      <Maximize2 className="size-3.5" />
                    </IconButton>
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
