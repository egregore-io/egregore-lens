import { useEffect, useMemo, useState } from "react";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Button } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  ChevronDown,
  ChevronRight,
  Folder,
  MessageSquarePlus,
  Pin,
  PinOff,
  Plug,
  Search,
  Settings,
  Zap,
} from "lucide-react";
import { ProviderLogo } from "@/components/ProviderLogo";
import { listSessions, type SessionMeta } from "@/lib/ipc";
import { useSubscribe } from "@/lib/useSubscribe";
import { useWorkspace } from "@/workspace/WorkspaceProvider";

// Lens-shell concern (not an egregore scaffold). Codex-shape rail:
//   - head: sidebar toggle + back/forward (within-panel navigation)
//   - top nav: New chat, Search, Plugins, Automations
//   - projects: things-you-want-to-work-on (cwd + instructions + linked
//     sessions). Stage 0a placeholder until Lens-side projects.json store
//     + CRUD lands; egregore-v2 itself doesn't carry a project_id on
//     SessionMeta.
//   - sessions: every chat the agent has run. Default is a flat
//     reverse-chronological list; a header-level toggle lets the user
//     group by profile (== provider key) instead.
//   - foot: Settings pinned at the bottom.

type SessionView = "recent" | "by-profile";

const VIEW_LABEL: Record<SessionView, string> = {
  recent: "Recent",
  "by-profile": "By profile",
};

// Pin set lives in localStorage so the user's pins survive reloads
// without a backend round-trip. When egregore-v2 grows a `pinned` flag
// on SessionMeta we can swap the storage to that and drop this hook.
const PIN_STORAGE_KEY = "lens.pinned-sessions";

function readPins(): Set<string> {
  if (typeof window === "undefined") return new Set();
  try {
    const raw = window.localStorage.getItem(PIN_STORAGE_KEY);
    if (!raw) return new Set();
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? new Set(arr.filter((x) => typeof x === "string")) : new Set();
  } catch {
    return new Set();
  }
}

function usePinnedSessions(): {
  pinned: Set<string>;
  isPinned: (id: string) => boolean;
  togglePin: (id: string) => void;
} {
  const [pinned, setPinned] = useState<Set<string>>(() => readPins());
  const togglePin = (id: string) => {
    setPinned((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      try {
        window.localStorage.setItem(PIN_STORAGE_KEY, JSON.stringify([...next]));
      } catch {
        /* storage may be disabled — silently keep in-memory state */
      }
      return next;
    });
  };
  return { pinned, isPinned: (id) => pinned.has(id), togglePin };
}

export function ProjectsRail() {
  const [sessions, setSessions] = useState<SessionMeta[]>([]);
  const [view, setView] = useState<SessionView>("recent");
  const [sessionsOpen, setSessionsOpen] = useState(true);
  const [projectsOpen, setProjectsOpen] = useState(true);
  const [pinnedOpen, setPinnedOpen] = useState(true);
  const { actions, ready } = useWorkspace();
  const { isPinned, togglePin } = usePinnedSessions();

  const refresh = async () => {
    try {
      const result = await listSessions();
      setSessions(result.sessions);
    } catch {
      // sessions are optional in Stage 0a — keep rendering the shell
    }
  };

  useEffect(() => {
    refresh();
  }, []);
  useSubscribe("sessions_changed", refresh);

  const sortedFlat = useMemo(
    () => [...sessions].sort((a, b) => b.updated_at - a.updated_at),
    [sessions],
  );
  const profileGroups = useMemo(() => groupByProvider(sessions), [sessions]);
  // Pinned sessions are sourced from the same `sessions` list — the pin
  // set is just an ID filter, so unpinning anywhere immediately removes
  // it from the Pinned section.
  const pinnedSessions = useMemo(
    () => sortedFlat.filter((s) => isPinned(s.id)),
    [sortedFlat, isPinned],
  );

  return (
    // pt-9 reserves space for the transparent AppHeader overlay above
    // (the rail-control buttons live in that strip). See PanelSurface for
    // the same pattern on chat / explorer / notes.
    <div className="flex h-full w-full flex-col bg-card pt-9">
      <div className="flex flex-col gap-0.5 px-2 py-2">
        <NavItem
          icon={<MessageSquarePlus className="size-4" />}
          label="New chat"
          disabled={!ready}
          onClick={() => actions.newChat()}
        />
        <NavItem icon={<Search className="size-4" />} label="Search" />
        <NavItem icon={<Plug className="size-4" />} label="Plugins" />
        <NavItem icon={<Zap className="size-4" />} label="Automations" />
      </div>

      <Separator />

      <ScrollArea className="flex-1">
        <SectionHeader
          label="Pinned"
          open={pinnedOpen}
          onToggle={() => setPinnedOpen((v) => !v)}
        />
        {pinnedOpen && (
          <div className="flex flex-col gap-0.5 px-2 py-1">
            {pinnedSessions.length === 0 ? (
              <div className="px-2 py-1 text-xs text-muted-foreground">
                Nothing pinned. Hover a session to pin it.
              </div>
            ) : (
              pinnedSessions.map((s) => (
                <SessionRow
                  key={s.id}
                  session={s}
                  pinned
                  onTogglePin={() => togglePin(s.id)}
                  onOpen={() => actions.loadSession(s.id)}
                />
              ))
            )}
          </div>
        )}

        <SectionHeader
          label="Projects"
          open={projectsOpen}
          onToggle={() => setProjectsOpen((v) => !v)}
        />
        {projectsOpen && (
          <div className="px-3 py-2 text-xs text-muted-foreground">
            No projects yet.
          </div>
        )}

        <SectionHeader
          label="Sessions"
          open={sessionsOpen}
          onToggle={() => setSessionsOpen((v) => !v)}
          right={<SessionViewToggle view={view} onChange={setView} />}
        />
        {sessionsOpen && (
          <div className="flex flex-col gap-0.5 px-2 py-1">
            {sessions.length === 0 ? (
              <div className="px-2 py-2 text-xs text-muted-foreground">
                No sessions yet.
              </div>
            ) : view === "recent" ? (
              sortedFlat.map((s) => (
                <SessionRow
                  key={s.id}
                  session={s}
                  pinned={isPinned(s.id)}
                  onTogglePin={() => togglePin(s.id)}
                  onOpen={() => actions.loadSession(s.id)}
                />
              ))
            ) : (
              profileGroups.map((g) => (
                <SessionGroup
                  key={g.id}
                  group={g}
                  isPinned={isPinned}
                  onTogglePin={togglePin}
                  onOpenSession={(id) => actions.loadSession(id)}
                />
              ))
            )}
          </div>
        )}
      </ScrollArea>

      <Separator />
      <div className="px-2 py-2">
        <Button variant="ghost" size="sm" className="w-full justify-start gap-2">
          <Settings className="size-4" />
          Settings
        </Button>
      </div>
    </div>
  );
}

function SectionHeader({
  label,
  right,
  open,
  onToggle,
}: {
  label: string;
  right?: React.ReactNode;
  open?: boolean;
  onToggle?: () => void;
}) {
  return (
    <div className="flex items-center justify-between gap-2 px-3 pt-3 pb-1 text-[11px] uppercase tracking-wide text-muted-foreground">
      <button
        type="button"
        onClick={onToggle}
        disabled={!onToggle}
        className="flex flex-1 items-center gap-1 text-left hover:text-foreground disabled:cursor-default"
      >
        {onToggle && (
          <ChevronRight
            className={`size-3 transition-transform ${open ? "rotate-90" : ""}`}
          />
        )}
        <span>{label}</span>
      </button>
      {right}
    </div>
  );
}

function SessionViewToggle({
  view,
  onChange,
}: {
  view: SessionView;
  onChange: (v: SessionView) => void;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          title="Sort sessions"
          className="flex h-5 items-center gap-0.5 rounded px-1 text-[10px] normal-case tracking-normal text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <span>{VIEW_LABEL[view]}</span>
          <ChevronDown className="size-3" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuRadioGroup
          value={view}
          onValueChange={(v) => onChange(v as SessionView)}
        >
          <DropdownMenuRadioItem value="recent">
            Recent (date)
          </DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="by-profile">
            Group by profile
          </DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function NavItem({
  icon,
  label,
  onClick,
  disabled,
}: {
  icon: React.ReactNode;
  label: string;
  onClick?: () => void;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className="flex items-center gap-2 rounded-md px-2 py-1.5 text-sm text-foreground hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50"
    >
      {icon}
      <span>{label}</span>
    </button>
  );
}

interface SessionGroup {
  id: string;
  name: string;
  sessions: SessionMeta[];
}

function groupByProvider(sessions: SessionMeta[]): SessionGroup[] {
  const groups = new Map<string, SessionGroup>();
  for (const s of sessions) {
    const id = s.provider || "unknown";
    if (!groups.has(id)) {
      groups.set(id, { id, name: prettyProvider(id), sessions: [] });
    }
    groups.get(id)!.sessions.push(s);
  }
  return Array.from(groups.values()).sort((a, b) => {
    const ma = Math.max(...a.sessions.map((s) => s.updated_at), 0);
    const mb = Math.max(...b.sessions.map((s) => s.updated_at), 0);
    return mb - ma;
  });
}

function prettyProvider(id: string): string {
  // "codex-oauth:gpt-5.5" → "codex"; "anthropic-oauth:claude-opus-4-7" → "anthropic"
  const head = id.split(":")[0] ?? id;
  return head.replace(/-oauth$/, "").replace(/-/g, " ");
}

function SessionGroup({
  group,
  isPinned,
  onTogglePin,
  onOpenSession,
}: {
  group: SessionGroup;
  isPinned: (id: string) => boolean;
  onTogglePin: (id: string) => void;
  onOpenSession: (id: string) => void;
}) {
  const [open, setOpen] = useState(true);
  const SHOW_LIMIT = 4;
  const [expanded, setExpanded] = useState(false);
  const visible = expanded
    ? group.sessions
    : group.sessions.slice(0, SHOW_LIMIT);
  const hidden = group.sessions.length - visible.length;
  const providerKey = group.sessions[0]?.provider ?? "";

  return (
    <div className="flex flex-col">
      <button
        onClick={() => setOpen((v) => !v)}
        className="flex items-center gap-1 rounded-md px-2 py-1 text-sm hover:bg-accent"
      >
        <ChevronRight
          className={`size-3.5 text-muted-foreground transition-transform ${
            open ? "rotate-90" : ""
          }`}
        />
        {providerKey ? (
          <ProviderLogo providerKey={providerKey} size={14} className="text-muted-foreground" />
        ) : (
          <Folder className="size-3.5 text-muted-foreground" />
        )}
        <span className="truncate">{group.name}</span>
      </button>
      {open && (
        <div className="ml-4 flex flex-col gap-0.5 border-l border-border/50 pl-2 py-0.5">
          {visible.map((s) => (
            <SessionRow
              key={s.id}
              session={s}
              pinned={isPinned(s.id)}
              onTogglePin={() => onTogglePin(s.id)}
              onOpen={() => onOpenSession(s.id)}
            />
          ))}
          {hidden > 0 && (
            <button
              onClick={() => setExpanded(true)}
              className="px-2 py-1 text-left text-[11px] text-muted-foreground hover:text-foreground"
            >
              Show more ({hidden})
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function SessionRow({
  session,
  pinned = false,
  onOpen,
  onTogglePin,
}: {
  session: SessionMeta;
  pinned?: boolean;
  onOpen: () => void;
  onTogglePin?: () => void;
}) {
  return (
    <div
      className={`group relative flex items-center gap-2 rounded px-2 py-1 text-xs hover:bg-accent ${
        session.is_current ? "bg-accent text-foreground" : "text-muted-foreground"
      }`}
    >
      <button
        type="button"
        onClick={onOpen}
        title={session.title}
        className="flex flex-1 items-center gap-2 text-left min-w-0"
      >
        <span className="flex-1 truncate text-foreground">{session.title}</span>
      </button>
      {/* Time stamp hides on hover so the pin toggle can take its slot
          (avoids extra horizontal width in the rail). */}
      <span className="shrink-0 text-[10px] text-muted-foreground group-hover:invisible">
        {formatRelative(session.updated_at)}
      </span>
      {onTogglePin && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onTogglePin();
          }}
          title={pinned ? "Unpin" : "Pin"}
          aria-label={pinned ? "Unpin session" : "Pin session"}
          // Always visible when pinned (so user can find what's pinned);
          // otherwise reveal on row hover.
          className={`absolute right-2 flex size-5 items-center justify-center rounded text-muted-foreground hover:bg-secondary hover:text-foreground ${
            pinned ? "opacity-100" : "opacity-0 group-hover:opacity-100"
          }`}
        >
          {pinned ? <PinOff className="size-3" /> : <Pin className="size-3" />}
        </button>
      )}
    </div>
  );
}

function formatRelative(ms: number): string {
  if (!ms) return "—";
  const diff = Date.now() - ms;
  if (diff < 60_000) return "now";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h`;
  if (diff < 7 * 86_400_000) return `${Math.floor(diff / 86_400_000)}d`;
  return new Date(ms).toLocaleDateString();
}
