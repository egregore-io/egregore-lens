import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Search } from "lucide-react";
import type { SessionMeta } from "@/ports";
import { useProfilePort } from "@/stores/ai/profiles";
import { useSessionArchivePort } from "@/stores/session/sessionArchive";
import { useChatPort } from "@/stores/session/sessions";
import { reapplyPersistedTheme, useSettings } from "@/stores/workbench/appChrome";
import { useLensRuntime } from "@/runtime";
import { usePaneNavigation } from "@/stores/workbench/windows";
import { Input } from "@/ui/design/primitives";

type PaletteCommand = {
  id: string;
  label: string;
  hint: string;
  run: () => void;
};

const PAGE_COMMANDS: Array<{ id: string; label: string }> = [
  { id: "extensions", label: "Open Extensions" },
  { id: "agents", label: "Open Agents" },
  { id: "profiles", label: "Open Profiles" },
  { id: "scaffolds", label: "Open Scaffolds" },
];

// Cmd/Ctrl+K palette over actions the ports already expose. Every
// capability here is reachable elsewhere by mouse; the palette makes them
// nameable and keyboard-reachable.
export function CommandPalette() {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const [sessions, setSessions] = useState<SessionMeta[]>([]);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  const chat = useChatPort();
  const profilePort = useProfilePort();
  const archivePort = useSessionArchivePort();
  const { openSettings } = useSettings();
  const { openContributionPane } = usePaneNavigation();
  const runtime = useLensRuntime();

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setOpen((current) => !current);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setActiveIndex(0);
    const frame = window.requestAnimationFrame(() => inputRef.current?.focus());
    archivePort
      .listSessions()
      .then((list) =>
        setSessions(
          list
            .filter((session) => !session.archived_at)
            .sort((a, b) => (b.updated_at ?? 0) - (a.updated_at ?? 0))
            .slice(0, 20),
        ),
      )
      .catch(() => setSessions([]));
    return () => window.cancelAnimationFrame(frame);
  }, [open, archivePort]);

  const close = useCallback(() => setOpen(false), []);

  const commands = useMemo<PaletteCommand[]>(() => {
    if (!open) return [];
    const items: PaletteCommand[] = [
      {
        id: "new-chat",
        label: "New conversation",
        hint: "chat",
        run: () => void chat.newChat(),
      },
      {
        id: "open-settings",
        label: "Open Settings",
        hint: "app",
        run: openSettings,
      },
      {
        id: "reload-themes",
        label: "Reload themes",
        hint: "appearance",
        run: () => void reapplyPersistedTheme(runtime.themes).catch(() => {}),
      },
      ...PAGE_COMMANDS.map((page) => ({
        id: `page-${page.id}`,
        label: page.label,
        hint: "app",
        run: () => {
          openContributionPane(page.id);
        },
      })),
      ...profilePort.profiles
        .filter((profile) => profile.id !== profilePort.activeProfile?.profile_id)
        .map((profile) => ({
          id: `profile-${profile.id}`,
          label: `Switch profile: ${profile.name}`,
          hint: profile.provider || "profile",
          run: () => void profilePort.switchProfile(profile.id),
        })),
      ...sessions
        .filter((session) => session.id !== chat.sessionId)
        .map((session) => ({
          id: `session-${session.id}`,
          label: `Open session: ${session.title || session.id.slice(0, 8)}`,
          hint: "session",
          run: () => void chat.selectSession(session.id),
        })),
    ];
    const needle = query.trim().toLowerCase();
    if (!needle) return items;
    return items.filter((item) =>
      `${item.label} ${item.hint}`.toLowerCase().includes(needle),
    );
  }, [
    chat,
    open,
    openContributionPane,
    openSettings,
    profilePort,
    query,
    runtime,
    sessions,
  ]);

  useEffect(() => {
    setActiveIndex((current) =>
      commands.length === 0 ? 0 : Math.min(current, commands.length - 1),
    );
  }, [commands.length]);

  useEffect(() => {
    const node = listRef.current?.querySelector('[data-active="true"]');
    node?.scrollIntoView({ block: "nearest" });
  }, [activeIndex]);

  if (!open) return null;

  const runCommand = (command: PaletteCommand | undefined) => {
    if (!command) return;
    close();
    command.run();
  };

  return (
    <div
      data-testid="palette-overlay"
      className="lens-shell-palette-overlay"
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) close();
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.stopPropagation();
          close();
        }
      }}
    >
      <section
        role="dialog"
        aria-modal="true"
        aria-label="Command palette"
        className="lens-modal-panel lens-shell-palette"
      >
        <div className="u-row u-gap-2 lens-shell-palette-head">
          <Search className="lens-shell-palette-search-icon u-shrink-0" />
          <Input
            ref={inputRef}
            value={query}
            placeholder="Type a command, profile, or session name…"
            data-testid="palette-input"
            className="lens-shell-palette-input"
            onChange={(event) => {
              setQuery(event.target.value);
              setActiveIndex(0);
            }}
            onKeyDown={(event) => {
              if (event.key === "ArrowDown") {
                event.preventDefault();
                setActiveIndex((current) =>
                  Math.min(current + 1, commands.length - 1),
                );
              } else if (event.key === "ArrowUp") {
                event.preventDefault();
                setActiveIndex((current) => Math.max(current - 1, 0));
              } else if (event.key === "Enter") {
                event.preventDefault();
                runCommand(commands[activeIndex]);
              }
            }}
          />
          <kbd className="lens-shell-palette-kbd u-shrink-0">
            esc
          </kbd>
        </div>
        <div ref={listRef} className="lens-shell-palette-list">
          {commands.length === 0 ? (
            <p data-testid="palette-empty" className="lens-shell-palette-empty">
              No matching commands.
            </p>
          ) : (
            commands.map((command, index) => (
              <button
                key={command.id}
                type="button"
                data-active={index === activeIndex ? "true" : "false"}
                data-testid="palette-item"
                className="lens-shell-palette-item"
                onPointerMove={() => setActiveIndex(index)}
                onClick={() => runCommand(command)}
              >
                <span className="u-min-w-0 u-flex-1 u-truncate">
                  {command.label}
                </span>
                <span className="lens-shell-palette-hint u-shrink-0">
                  {command.hint}
                </span>
              </button>
            ))
          )}
        </div>
      </section>
    </div>
  );
}
