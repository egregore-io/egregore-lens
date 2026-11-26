import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Search } from "lucide-react";
import type { SessionMeta } from "@/ports";
import { useProfilePort } from "@/stores/ai/profiles";
import { isBackgroundProfile } from "@/stores/ai/profiles/backgroundProfiles";
import { useSessionArchivePort } from "@/stores/session/sessionArchive";
import { useChatPort } from "@/stores/session/sessions";
import { reapplyPersistedTheme, useSettings } from "@/stores/workbench/appChrome";
import { useLensRuntime } from "@/runtime";
import { usePaneNavigation } from "@/stores/workbench/windows";
import { useNavigation } from "@/stores/workbench/navigation/NavigationProvider";
import {
  fireUserAction,
  surfaceUserActionError,
} from "@/stores/userActions";
import { appPageViewRef } from "@/stores/workbench/navigation/appPageViewRef";
import { appPageFromContributionId } from "@/ui/workbench/chrome/header/appPage";
import { Input } from "@/ui/design/primitives";
import { EmptyState, ModalDialog } from "@/ui/design/patterns";
import type { OverlayRenderProps } from "@/ui/workbench/overlays/overlayRegistry";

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
//
// This component is mounted by OverlayHost only when the overlay is open.
// It receives `close` from the host; the hotkey that opens/closes it lives
// in useCommandPaletteHotkey (WorkbenchShell).
export function CommandPalette({ close }: OverlayRenderProps<"command-palette">) {
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const [sessions, setSessions] = useState<SessionMeta[]>([]);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const commandChosen = useRef(false);

  const chat = useChatPort();
  const profilePort = useProfilePort();
  const archivePort = useSessionArchivePort();
  const { setSection } = useSettings();
  const { openContributionPane } = usePaneNavigation();
  const runtime = useLensRuntime();
  const navigation = useNavigation();

  useLayoutEffect(() => {
    const opener = document.activeElement;
    const dialog = inputRef.current?.closest('[role="dialog"]');
    const frame = window.requestAnimationFrame(() => inputRef.current?.focus());
    return () => {
      window.cancelAnimationFrame(frame);
      if (
        !commandChosen.current &&
        opener instanceof HTMLElement &&
        opener.isConnected &&
        dialog?.contains(document.activeElement)
      ) {
        opener.focus({ preventScroll: true });
      }
    };
  }, []);

  useEffect(() => {
    setQuery("");
    setActiveIndex(0);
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
      .catch((error) => {
        surfaceUserActionError(error, {
          area: "palette",
          action: "sessions.list",
          message: "Could not load sessions.",
        });
        setSessions([]);
      });
  }, [archivePort]);

  const commands = useMemo<PaletteCommand[]>(() => {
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
        // navigation.to records AND activates exactly once; setSection resets
        // the panel to the appearance tab. Settings has no restorableParams.
        run: () => {
          setSection("appearance");
          navigation.to({ kind: "takeover", viewDefId: "settings", params: {} });
        },
      },
      {
        id: "reload-themes",
        label: "Reload themes",
        hint: "appearance",
        run: () =>
          fireUserAction(() => reapplyPersistedTheme(runtime.themes), {
            area: "palette",
            action: "themes.reload",
            message: "Could not reload themes.",
          }),
      },
      ...PAGE_COMMANDS.map((page) => ({
        id: `page-${page.id}`,
        label: page.label,
        hint: "app",
        run: () => {
          const appPage = appPageFromContributionId(page.id);
          if (appPage !== null) {
            navigation.to(appPageViewRef(appPage));
          } else {
            openContributionPane(page.id);
          }
        },
      })),
      ...profilePort.profiles
        .filter(
          (profile) =>
            profile.id !== profilePort.activeProfile?.profile_id &&
            !isBackgroundProfile(profile),
        )
        .map((profile) => ({
          id: `profile-${profile.id}`,
          label: `Switch profile: ${profile.name}`,
          hint: profile.provider || "profile",
          run: () =>
            fireUserAction(() => profilePort.switchProfile(profile.id), {
              area: "palette",
              action: "profile.switch",
              message: "Profile switch failed.",
              details: { profileId: profile.id },
              toast: false,
            }),
        })),
      ...sessions
        .filter((session) => session.id !== chat.sessionId)
        .map((session) => ({
          id: `session-${session.id}`,
          label: `Open session: ${session.title || session.id.slice(0, 8)}`,
          hint: "session",
          run: () => navigation.to({ kind: "session", sessionId: session.id }),
        })),
    ];
    const needle = query.trim().toLowerCase();
    if (!needle) return items;
    return items.filter((item) =>
      `${item.label} ${item.hint}`.toLowerCase().includes(needle),
    );
  }, [
    chat,
    navigation,
    openContributionPane,
    profilePort,
    query,
    runtime,
    sessions,
    setSection,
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

  const runCommand = useCallback(
    (command: PaletteCommand | undefined) => {
      if (!command) return;
      commandChosen.current = true;
      close();
      command.run();
    },
    [close],
  );

  return (
    <ModalDialog
      overlay={false}
      ariaLabel="Command palette"
      panelClassName="lens-shell-palette"
      panelProps={{ "data-testid": "palette-overlay" }}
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
            <EmptyState
              data-testid="palette-empty"
              className="lens-shell-palette-empty"
              body="No matching commands."
            />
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
    </ModalDialog>
  );
}
