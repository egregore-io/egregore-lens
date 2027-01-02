import { humanSessionName } from "@/lib/humanLabels";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Search } from "lucide-react";
import { egregoreChatEnabled } from "@/lib/buildFeatures";
import type { SessionMeta } from "@/ports";
import type { PaletteItem } from "@/ports/palette";
import { useProfilePort } from "@/stores/ai/profiles";
import { isBackgroundProfile } from "@/stores/ai/profiles/backgroundProfiles";
import {
  getPaletteSelectionTimestamp,
  recordPaletteSelection,
  refreshPaletteItemSources,
  usePaletteItems,
} from "@/stores/palette";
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
import { Identicon } from "@/ui/design/primitives/display/Identicon";
import { EmptyState, ModalDialog } from "@/ui/design/patterns";
import type { OverlayRenderProps } from "@/ui/workbench/overlays/overlayRegistry";
import { rankPaletteItems } from "./paletteSearch";

function pageCommands(): Array<{ id: string; label: string }> {
  return [
    { id: "extensions", label: "Open Plugins" },
    ...(egregoreChatEnabled
      ? [
          { id: "agents", label: "Open Agents" },
          { id: "profiles", label: "Open Profiles" },
          { id: "scaffolds", label: "Open Scaffolds" },
        ]
      : []),
  ];
}

// Cmd/Ctrl+K palette over actions the ports already expose. Every
// capability here is reachable elsewhere by mouse; the palette makes them
// nameable and keyboard-reachable.
//
// This component is mounted by OverlayHost only when the overlay is open.
// It receives `close` from the host; the hotkey that opens/closes it lives
// in useCommandPaletteHotkey (WorkbenchShell).
type PaletteSelection =
  | { mode: "auto" }
  | { mode: "explicit"; id: string };

export function CommandPalette({ close }: OverlayRenderProps<"command-palette">) {
  const [query, setQuery] = useState("");
  const [selection, setSelection] = useState<PaletteSelection>({ mode: "auto" });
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
  const contributedItems = usePaletteItems();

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
    setSelection({ mode: "auto" });
    refreshPaletteItemSources();
    if (!egregoreChatEnabled) return;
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

  const commands = useMemo<PaletteItem[]>(() => {
    const builtIn: PaletteItem[] = [];
    if (egregoreChatEnabled) {
      builtIn.push({
        id: "new-chat",
        kind: "command",
        label: "New conversation",
        hint: "chat",
        run: () => void chat.newChat(),
      });
    }
    builtIn.push(
      {
        id: "open-settings",
        kind: "command",
        label: "Open Settings",
        hint: "app",
        // navigation.to records AND activates exactly once; setSection resets
        // the panel to the appearance tab. Settings has no restorableParams.
        run: () => {
          setSection("appearance");
          navigation.to({ kind: "settings" });
        },
      },
      {
        id: "reload-themes",
        kind: "command",
        label: "Reload themes",
        hint: "appearance",
        run: () =>
          fireUserAction(() => reapplyPersistedTheme(runtime.themes), {
            area: "palette",
            action: "themes.reload",
            message: "Could not reload themes.",
          }),
      },
      ...pageCommands().map((page): PaletteItem => ({
        id: `page-${page.id}`,
        kind: "command",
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
      ...(egregoreChatEnabled
        ? profilePort.profiles
            .filter(
              (profile) =>
                profile.id !== profilePort.activeProfile?.profile_id &&
                !isBackgroundProfile(profile),
            )
            .map((profile): PaletteItem => ({
              id: `profile-${profile.id}`,
              kind: "profile",
              label: `Switch profile: ${profile.name}`,
              exactNames: [profile.name],
              hint: profile.provider || "profile",
              run: () =>
                fireUserAction(() => profilePort.switchProfile(profile.id), {
                  area: "palette",
                  action: "profile.switch",
                  message: "Profile switch failed.",
                  details: { profileId: profile.id },
                  toast: false,
                }),
            }))
        : []),
      ...sessions
        .filter((session) => session.id !== chat.sessionId)
        .map((session): PaletteItem => {
          const rawUpdated = session.updated_at ?? 0;
          const recentAt =
            rawUpdated > 0
              ? rawUpdated < 1_000_000_000_000
                ? rawUpdated * 1000
                : rawUpdated
              : null;
          return {
            id: `session-${session.id}`,
            kind: "session",
            label: `Open session: ${humanSessionName(session.title, session.id)}`,
            hint: "session",
            recentAt,
            run: () => navigation.to({ kind: "session", sessionId: session.id }),
          };
        }),
    );
    return rankPaletteItems(
      [...builtIn, ...contributedItems],
      query,
      getPaletteSelectionTimestamp,
    );
  }, [
    chat,
    contributedItems,
    navigation,
    openContributionPane,
    profilePort,
    query,
    runtime,
    sessions,
    setSection,
  ]);

  const activeIndex = useMemo(() => {
    if (commands.length === 0) return -1;
    if (selection.mode === "auto") return 0;
    return commands.findIndex((item) => item.id === selection.id);
  }, [commands, selection]);

  useEffect(() => {
    if (activeIndex < 0) return;
    const node = listRef.current?.querySelector('[data-active="true"]');
    node?.scrollIntoView({ block: "nearest" });
  }, [activeIndex]);

  const runCommand = useCallback(
    (command: PaletteItem | undefined) => {
      if (!command) return;
      commandChosen.current = true;
      recordPaletteSelection(command.id);
      close({ restoreFocus: false });
      command.run();
    },
    [close],
  );

  const listboxId = useId();
  const activeOptionId =
    activeIndex >= 0 ? `${listboxId}-opt-${activeIndex}` : undefined;

  return (
    <ModalDialog
      overlay={false}
      layout="own"
      ariaLabel="Command palette"
      panelClassName="lens-shell-palette"
      panelProps={{ "data-testid": "palette-overlay" }}
    >
        <div className="u-row u-gap-2 lens-shell-palette-head">
          <Search className="lens-shell-palette-search-icon u-shrink-0" />
          <Input
            ref={inputRef}
            role="combobox"
            aria-label="Command palette"
            aria-autocomplete="list"
            aria-expanded={commands.length > 0}
            aria-controls={listboxId}
            aria-activedescendant={activeOptionId}
            value={query}
            placeholder={egregoreChatEnabled
              ? "Type a command, person, channel, or session…"
              : "Type a command, person, or channel…"}
            data-testid="palette-input"
            className="lens-shell-palette-input"
            onChange={(event) => {
              setQuery(event.target.value);
              setSelection({ mode: "auto" });
            }}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.keyCode === 229) return;
              if (event.key === "ArrowDown") {
                event.preventDefault();
                if (commands.length === 0) return;
                const nextIndex =
                  activeIndex < 0
                    ? 0
                    : Math.min(activeIndex + 1, commands.length - 1);
                setSelection({ mode: "explicit", id: commands[nextIndex]!.id });
              } else if (event.key === "ArrowUp") {
                event.preventDefault();
                if (commands.length === 0) return;
                const prevIndex =
                  activeIndex < 0
                    ? commands.length - 1
                    : Math.max(activeIndex - 1, 0);
                setSelection({ mode: "explicit", id: commands[prevIndex]!.id });
              } else if (
                event.key === "Home" &&
                !event.shiftKey &&
                !event.ctrlKey &&
                !event.metaKey &&
                !event.altKey
              ) {
                if (commands.length === 0) return;
                event.preventDefault();
                setSelection({ mode: "explicit", id: commands[0]!.id });
              } else if (
                event.key === "End" &&
                !event.shiftKey &&
                !event.ctrlKey &&
                !event.metaKey &&
                !event.altKey
              ) {
                if (commands.length === 0) return;
                event.preventDefault();
                setSelection({ mode: "explicit", id: commands[commands.length - 1]!.id });
              } else if (event.key === "Enter") {
                event.preventDefault();
                if (activeIndex < 0) return;
                runCommand(commands[activeIndex]);
              }
            }}
          />
          <kbd className="lens-shell-palette-kbd u-shrink-0">
            esc
          </kbd>
        </div>
        <div
          ref={listRef}
          id={listboxId}
          role="listbox"
          aria-label="Commands"
          className="lens-shell-palette-list"
        >
          {commands.length === 0 ? (
            <EmptyState
              data-testid="palette-empty"
              className="lens-shell-palette-empty"
              body="No matching results."
            />
          ) : (
            commands.map((command, index) => {
              const displayLabel =
                command.leadingGlyph === "hash" && command.label.startsWith("#")
                  ? command.label.slice(1)
                  : command.label;
              return (
                <button
                  key={command.id}
                  id={`${listboxId}-opt-${index}`}
                  type="button"
                  role="option"
                  tabIndex={-1}
                  aria-selected={index === activeIndex}
                  data-active={index === activeIndex ? "true" : "false"}
                  data-palette-kind={command.kind}
                  data-testid="palette-item"
                  className="lens-shell-palette-item"
                  onPointerMove={() =>
                    setSelection({ mode: "explicit", id: command.id })
                  }
                  onClick={() => runCommand(command)}
                >
                  {command.avatarSeed ? (
                    <Identicon
                      seed={command.avatarSeed}
                      className="lens-shell-palette-avatar u-shrink-0"
                    />
                  ) : command.leadingGlyph === "hash" ? (
                    <span className="lens-shell-palette-glyph u-shrink-0">
                      #
                    </span>
                  ) : null}
                  <span className="u-min-w-0 u-flex-1 u-truncate">
                    {displayLabel}
                  </span>
                  {command.harness || command.state ? (
                    <span className="lens-shell-palette-meta u-shrink-0">
                      {command.harness ? (
                        <span className="lens-shell-palette-harness">
                          {command.harness.mark ? (
                            <span
                              className="lens-shell-palette-harness-mark"
                              aria-hidden="true"
                            >
                              {command.harness.mark}
                            </span>
                          ) : null}
                          <span>{command.harness.label}</span>
                        </span>
                      ) : null}
                      {command.state ? (
                        <span
                          className="lens-shell-palette-state"
                          data-tone={command.state.tone}
                        >
                          <span
                            className="lens-shell-palette-state-dot"
                            aria-hidden="true"
                          />
                          <span>{command.state.label}</span>
                        </span>
                      ) : null}
                    </span>
                  ) : command.hint ? (
                    <span className="lens-shell-palette-hint u-shrink-0">
                      {command.hint}
                    </span>
                  ) : null}
                </button>
              );
            })
          )}
        </div>
    </ModalDialog>
  );
}
