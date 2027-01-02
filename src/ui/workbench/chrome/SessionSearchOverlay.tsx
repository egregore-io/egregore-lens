import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { Search } from "lucide-react";
import type { SessionMeta } from "@/ports";
import { useSessionArchivePort } from "@/stores/session/sessionArchive";
import { useNavigation } from "@/stores/workbench/navigation/NavigationProvider";
import { Input } from "@/ui/design/primitives";
import { EmptyState, LoadingPlaceholder, ModalDialog } from "@/ui/design/patterns";
import type { OverlayRenderProps } from "@/ui/workbench/overlays/overlayRegistry";
import {
  filterSessionSearchResults,
  sessionSearchHint,
  sessionSearchTitle,
} from "./sessionSearch";

function sortSessions(sessions: readonly SessionMeta[]): SessionMeta[] {
  return [...sessions].sort((a, b) => (b.updated_at ?? 0) - (a.updated_at ?? 0));
}

function formatUpdatedAt(updatedAt: number | null | undefined): string {
  if (!updatedAt) return "No activity";
  return new Date(updatedAt).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

export function SessionSearchOverlay({
  close,
}: OverlayRenderProps<"session-search">) {
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const [sessions, setSessions] = useState<SessionMeta[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const archivePort = useSessionArchivePort();
  const navigation = useNavigation();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    const frame = window.requestAnimationFrame(() => inputRef.current?.focus());
    archivePort
      .listSessions()
      .then((list) => {
        if (cancelled) return;
        setSessions(sortSessions(list));
      })
      .catch((reason) => {
        if (cancelled) return;
        setSessions([]);
        setError(String(reason));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
      window.cancelAnimationFrame(frame);
    };
  }, [archivePort]);

  const results = useMemo(
    () => filterSessionSearchResults(sessions, query),
    [query, sessions],
  );

  useEffect(() => {
    setActiveIndex((current) =>
      results.length === 0 ? 0 : Math.min(current, results.length - 1),
    );
  }, [results.length]);

  useEffect(() => {
    const node = listRef.current?.querySelector('[data-active="true"]');
    node?.scrollIntoView({ block: "nearest" });
  }, [activeIndex]);

  const openSession = useCallback(
    (session: SessionMeta | undefined) => {
      if (!session) return;
      close({ restoreFocus: false });
      navigation.to({ kind: "session", sessionId: session.id });
    },
    [close, navigation],
  );

  const listboxId = useId();
  const activeOptionId =
    results.length > 0 && activeIndex >= 0
      ? `${listboxId}-opt-${activeIndex}`
      : undefined;

  return (
    <ModalDialog
      overlay={false}
      layout="own"
      ariaLabel="Search conversations"
      panelClassName="lens-shell-palette lens-session-search"
      panelProps={{ "data-testid": "session-search-overlay" }}
    >
      <div className="u-row u-gap-2 lens-shell-palette-head">
        <Search className="lens-shell-palette-search-icon u-shrink-0" />
        <Input
          ref={inputRef}
          role="combobox"
          aria-label="Search conversations"
          aria-autocomplete="list"
          aria-expanded={results.length > 0}
          aria-controls={listboxId}
          aria-activedescendant={activeOptionId}
          value={query}
          placeholder="Search conversations by title, provider, profile, project, or id..."
          data-testid="session-search-input"
          className="lens-shell-palette-input"
          onChange={(event) => {
            setQuery(event.target.value);
            setActiveIndex(0);
          }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
            if (event.key === "ArrowDown") {
              event.preventDefault();
              if (results.length === 0) return;
              setActiveIndex((current) =>
                Math.min(current + 1, results.length - 1),
              );
            } else if (event.key === "ArrowUp") {
              event.preventDefault();
              if (results.length === 0) return;
              setActiveIndex((current) => Math.max(current - 1, 0));
            } else if (
              event.key === "Home" &&
              !event.shiftKey &&
              !event.ctrlKey &&
              !event.metaKey &&
              !event.altKey
            ) {
              if (results.length === 0) return;
              event.preventDefault();
              setActiveIndex(0);
            } else if (
              event.key === "End" &&
              !event.shiftKey &&
              !event.ctrlKey &&
              !event.metaKey &&
              !event.altKey
            ) {
              if (results.length === 0) return;
              event.preventDefault();
              setActiveIndex(results.length - 1);
            } else if (event.key === "Enter") {
              event.preventDefault();
              openSession(results[activeIndex]);
            }
          }}
        />
        <kbd className="lens-shell-palette-kbd u-shrink-0">esc</kbd>
      </div>
      <div
        ref={listRef}
        id={listboxId}
        role="listbox"
        aria-label="Matching conversations"
        className="lens-shell-palette-list"
      >
        {loading ? (
          <LoadingPlaceholder
            className="lens-shell-palette-empty"
            label="Loading conversations"
          />
        ) : error ? (
          <EmptyState
            className="lens-shell-palette-empty"
            body="Search unavailable"
          />
        ) : results.length === 0 ? (
          <EmptyState
            className="lens-shell-palette-empty"
            body="No matching conversations."
          />
        ) : (
          results.map((session, index) => {
            const hint = sessionSearchHint(session);
            return (
              <button
                key={session.id}
                id={`${listboxId}-opt-${index}`}
                type="button"
                role="option"
                tabIndex={-1}
                aria-selected={index === activeIndex}
                data-active={index === activeIndex ? "true" : "false"}
                data-testid="session-search-result"
                className="lens-shell-palette-item lens-session-search-item"
                onPointerMove={() => setActiveIndex(index)}
                onClick={() => openSession(session)}
              >
                <span className="u-min-w-0 u-flex-1 u-stack u-gap-1">
                  <span className="u-row u-gap-2 u-min-w-0">
                    <span className="u-min-w-0 u-flex-1 u-truncate">
                      {sessionSearchTitle(session)}
                    </span>
                    {session.archived_at ? (
                      <span className="lens-session-search-badge">Archived</span>
                    ) : null}
                  </span>
                  <span className="lens-session-search-meta u-truncate">
                    {hint || session.id}
                  </span>
                </span>
                <span className="lens-shell-palette-hint u-shrink-0">
                  {formatUpdatedAt(session.updated_at)}
                </span>
              </button>
            );
          })
        )}
      </div>
    </ModalDialog>
  );
}
