import { useEffect, useState } from "react";
import {
  ChevronDown,
  FileText,
  ListTodo,
  Maximize2,
  Pin,
  SquareTerminal,
  Wrench,
} from "lucide-react";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
  IconButton,
} from "@/ui/design/primitives";
import { ClickableRow, EmptyState, LoadingPlaceholder } from "@/ui/design/patterns";
import { TaskListCard } from "@/ui/scaffolds/task_list/TaskListSurface";
import { useScaffoldPort } from "@/stores/ai/scaffolds";
import { useSessionStore } from "@/stores/session/sessions";
import { useLensRuntime, type SessionToolInfo } from "@/runtime";
import { scaffoldDisplayName } from "@/ui/features/chat/scaffoldNames";
import { useLayoutPort } from "@/stores/workbench/layout";
import { hasStartedOperatorShell, isOperatorShellDrawerOpen, openOperatorShellDrawer, revealStartedOperatorShellDrawer } from "@/ui/scaffolds/shell/openFloatingShell";
import { selectedOperatorShellSession } from "@/ui/scaffolds/shell/operatorSessionSelection";
import { LOCAL_SHELL_CWD_PENDING_REASON, useLocalShellCwd } from "@/ui/terminal/useLocalShellCwd";
import { requestNoteOpen } from "@/stores/workbench/notes";
import { requestPaneActivation } from "@/ui/workbench/routing";
import type { InternalNotesState, NoteBlock } from "@/lib/types";

export function HeaderBuiltInScaffoldsPill({ hidden = false }: { hidden?: boolean }) {
  const layout = useLayoutPort();
  const sideOpen = layout.state.regions.right.mode === "open";
  // T-970: wait for the project folder; home only when there is none.
  const shellCwd = useLocalShellCwd();
  const sessionKey = selectedOperatorShellSession(layout)?.sessionKey;
  const shellOpen = sessionKey
    ? isOperatorShellDrawerOpen(layout, { sessionKey })
    : shellCwd.status === "ready" && isOperatorShellDrawerOpen(layout, { cwd: shellCwd.cwd });
  const shellWaiting = sessionKey ? !hasStartedOperatorShell(layout, sessionKey) : shellCwd.status === "pending";
  const openShell = () => {
    const currentKey = selectedOperatorShellSession(layout)?.sessionKey;
    if (currentKey) {
      revealStartedOperatorShellDrawer(layout, { sessionKey: currentKey });
      return;
    }
    if (shellCwd.status === "pending") return;
    openOperatorShellDrawer(layout, { cwd: shellCwd.cwd });
  };

  if (hidden) return null;

  return (
    <div className="lens-header-pill-group lens-header-builtins-group">
      {!sideOpen && <HeaderNotesPopover />}

      <IconButton
        type="button"
        title={shellWaiting
          ? sessionKey ? "Use Run in this chat to start its Shell" : LOCAL_SHELL_CWD_PENDING_REASON
          : shellOpen ? "Focus Shell" : "Open Shell"}
        aria-label={shellOpen ? "Focus Shell" : "Open Shell"}
        aria-pressed={shellOpen}
        aria-busy={(!sessionKey && shellWaiting) || undefined}
        disabled={shellWaiting}
        variant="ghost"
        size="icon-xs"
        onClick={openShell}
        className="lens-header-button"
      >
        <SquareTerminal className="lens-shell-glyph-sm" />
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
          className="lens-header-button"
        >
          <FileText className="lens-shell-glyph-sm" />
        </IconButton>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        side="bottom"
        sideOffset={8}
        className="lens-header-popover-frame"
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
          className="lens-header-button"
        >
          <ListTodo className="lens-shell-glyph-sm" />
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
        className="lens-header-popover-frame lens-header-tasks-popover"
      >
        <TaskListCard
          className="lens-header-tasks-card"
          pinned={pinned}
          collapsed={progressCollapsed}
          onPinnedChange={setPinned}
          onCollapsedChange={setProgressCollapsed}
        />
        <HeaderNotesPreview />
        <HeaderToolsCard />
      </PopoverContent>
    </Popover>
  );
}

function HeaderToolsCard() {
  const runtime = useLensRuntime();
  const { sessionId } = useSessionStore();
  const [tools, setTools] = useState<SessionToolInfo[] | null>(null);
  const [collapsed, setCollapsed] = useState(false);

  useEffect(() => {
    if (!sessionId) {
      setTools([]);
      return;
    }
    let cancelled = false;
    runtime.scaffolds
      .listSessionTools(sessionId)
      .then((result) => {
        if (!cancelled) setTools(result.tools);
      })
      .catch(() => {
        if (!cancelled) setTools([]);
      });
    return () => {
      cancelled = true;
    };
  }, [runtime, sessionId]);

  const groups = groupToolsBySource(tools ?? []);

  return (
    <section className="lens-header-notes-card">
      <div className="u-row u-gap-2 lens-header-notes-head">
        <Wrench className="lens-shell-glyph-sm lens-shell-glyph-muted" />
        <h2 className="lens-header-notes-title">Tools</h2>
        {tools && tools.length > 0 ? (
          <span className="lens-header-tools-count">{tools.length}</span>
        ) : null}
        <div className="u-flex-1" />
        <IconButton
          type="button"
          onClick={() => setCollapsed((value) => !value)}
          variant="ghost"
          size="icon-xs"
          className="lens-header-notes-button"
          title={collapsed ? "Expand tools" : "Collapse tools"}
          aria-label={collapsed ? "Expand tools" : "Collapse tools"}
        >
          <ChevronDown
            className="lens-shell-glyph-sm lens-header-notes-chevron"
            data-collapsed={collapsed ? "true" : "false"}
          />
        </IconButton>
      </div>

      {!collapsed && (
        <div className="lens-header-notes-list">
          {tools === null ? (
            <LoadingPlaceholder
              className="lens-header-notes-empty"
              label="Loading tools..."
            />
          ) : tools.length === 0 ? (
            <EmptyState
              className="lens-header-notes-empty"
              body="No tools registered for this session."
            />
          ) : (
            groups.map(([source, sourceTools]) => (
              <div key={source}>
                <div className="lens-header-tools-group">
                  {toolSourceLabel(source)}
                </div>
                {sourceTools.map((tool) => (
                  <div
                    key={tool.name}
                    className="lens-header-tools-row"
                    title={tool.description || tool.name}
                  >
                    <span className="lens-header-tools-name">{tool.name}</span>
                    {tool.description ? (
                      <span className="lens-header-tools-desc u-truncate">
                        {tool.description}
                      </span>
                    ) : null}
                  </div>
                ))}
              </div>
            ))
          )}
        </div>
      )}
    </section>
  );
}

function groupToolsBySource(
  tools: SessionToolInfo[],
): Array<[string, SessionToolInfo[]]> {
  const groups = new Map<string, SessionToolInfo[]>();
  for (const tool of tools) {
    const source = tool.source || "core";
    const bucket = groups.get(source);
    if (bucket) bucket.push(tool);
    else groups.set(source, [tool]);
  }
  return [...groups.entries()];
}

function toolSourceLabel(source: string): string {
  return source === "core" ? "core" : scaffoldDisplayName(source);
}

function HeaderNotesPreview() {
  const scaffolds = useScaffoldPort();
  const data = scaffolds.getScaffold("internal_notes");
  const state = data?.state as InternalNotesState | undefined;
  const notes = state?.notes ?? [];
  const [pinned, setPinned] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const [openNoteId, setOpenNoteId] = useState<string | null>(null);

  const openFullNote = (note: NoteBlock, index: number) => {
    const noteId = noteKey(note, index);
    // Activation reopens the region through the surface layer; the notes
    // surface consumes the pending request on mount.
    requestPaneActivation("internal_notes", { reveal: true });
    requestNoteOpen({ noteId });
  };

  return (
    <section className="lens-header-notes-card">
      <div className="u-row u-gap-2 lens-header-notes-head">
        <FileText className="lens-shell-glyph-sm lens-shell-glyph-muted" />
        <h2 className="lens-header-notes-title">Notes</h2>
        <div className="u-flex-1" />
        <IconButton
          type="button"
          onClick={() => setPinned((value) => !value)}
          aria-pressed={pinned}
          variant="ghost"
          size="icon-xs"
          className="lens-header-notes-button"
          data-active={pinned ? "true" : "false"}
          title={pinned ? "Unpin notes" : "Pin notes"}
          aria-label={pinned ? "Unpin notes" : "Pin notes"}
        >
          <Pin className="lens-shell-glyph-sm lens-shell-glyph-filled" />
        </IconButton>
        <IconButton
          type="button"
          onClick={() => setCollapsed((value) => !value)}
          variant="ghost"
          size="icon-xs"
          className="lens-header-notes-button"
          title={collapsed ? "Expand notes" : "Collapse notes"}
          aria-label={collapsed ? "Expand notes" : "Collapse notes"}
        >
          <ChevronDown
            className="lens-shell-glyph-sm lens-header-notes-chevron"
            data-collapsed={collapsed ? "true" : "false"}
          />
        </IconButton>
      </div>

      {!collapsed && (
        <div className="lens-header-notes-list">
          {notes.length === 0 ? (
            <EmptyState
              className="lens-header-notes-empty"
              body="No internal notes yet."
            />
          ) : (
            notes.map((note, index) => {
              const key = noteKey(note, index);
              const open = openNoteId === key;
              const content = note.content ?? "";
              return (
                <div key={key}>
                  <ClickableRow
                    onPress={() => setOpenNoteId(open ? null : key)}
                    className="lens-header-notes-row"
                    data-open={open ? "true" : "false"}
                  >
                    <FileText className="lens-shell-glyph-sm lens-shell-glyph-muted u-shrink-0" />
                    <span className="u-min-w-0 u-flex-1 u-truncate">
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
                      className="lens-header-notes-open-button u-shrink-0"
                    >
                      <Maximize2 className="lens-shell-glyph-sm" />
                    </IconButton>
                  </ClickableRow>
                  {open && (
                    <div className="lens-header-notes-body">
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
