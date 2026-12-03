import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import { Loader, PanelRight, Play, SquareTerminal, Trash2 } from "lucide-react";
import {
  Input,
  SkeletonList,
} from "@/ui/design/primitives";
import { AsyncListBoundary } from "@/ui/design/patterns";
import { useScaffoldPortForSurface } from "@/stores/ai/scaffolds";
import { useLayoutPortOptional } from "@/stores/workbench/layout";
import { surfaceUserActionError } from "@/stores/userActions";
import {
  useSurfaceFramePlacement,
  useSurfaceHeader,
  type SurfaceHeaderDeclaration,
  type SurfaceHeaderItem,
} from "@/ui/workbench/frame/surfaceHeader";
import type { PaneContributionRenderProps } from "@/ui/workbench/protocol";
import type { ShellCommandEntry, ShellState } from "@/lib/types";
import "../scaffolds.css";

// Shell scaffold UI counterpart. Renders the scaffold's `command_history`
// as a terminal transcript and exposes a live prompt at the bottom that
// invokes `shell.execute` on Enter or Run. Both agent-issued and user-issued
// commands appear in the same stream — `source === "external"` marks the
// user-driven ones with a small "you" tag.
//
// v23 A-028..A-031: opens as a floating local shell with Clear, Run, Dock to
// right rail, and an explicit footer clarifying this is the user's own shell,
// never the agent's terminal.

// Persist local draft + clear cursor across floating <-> docked reparenting
// for the same surface ID (Bravo P1, 2026-12-02).
const shellLocalStateBySurface = new Map<
  string,
  { draft: string; clearedCount: number }
>();

export function resetShellLocalStateForTest(): void {
  shellLocalStateBySurface.clear();
}

export function ShellSurface({
  contract,
  pane,
}: Partial<PaneContributionRenderProps>) {
  const scaffolds = useScaffoldPortForSurface(contract, pane, "shell");
  const layout = useLayoutPortOptional();
  const placement = useSurfaceFramePlacement();
  const data = scaffolds.getScaffold("shell");
  const state = data?.state as ShellState | undefined;
  const history = state?.command_history ?? [];
  const paramCwd =
    typeof pane?.params?.cwd === "string" && pane.params.cwd.trim()
      ? pane.params.cwd.trim()
      : null;
  const cwd = state?.current_directory ?? paramCwd ?? "~";
  const loading = data?.status === "loading";
  const hasNativeShell = data != null;

  const surfaceStateKey = pane?.surfaceId ?? pane?.id ?? null;
  const layoutRef = useRef(layout);
  layoutRef.current = layout;
  useEffect(() => {
    return () => {
      if (!surfaceStateKey) return;
      const currentLayout = layoutRef.current;
      // Retire cached local draft/clear state when the surface is actually
      // closed (absent from layout.state.surfaces), while preserving it across
      // floating <-> docked reparenting where the surface remains in layout.
      if (currentLayout && !(surfaceStateKey in currentLayout.state.surfaces)) {
        shellLocalStateBySurface.delete(surfaceStateKey);
      }
    };
  }, [surfaceStateKey]);
  const [draft, setDraftState] = useState(() =>
    surfaceStateKey ? (shellLocalStateBySurface.get(surfaceStateKey)?.draft ?? "") : "",
  );
  const [running, setRunning] = useState(false);
  // v23 A-031: local Clear empties displayed output without deleting persisted scaffold history.
  const [clearedCount, setClearedCountState] = useState(() =>
    surfaceStateKey ? (shellLocalStateBySurface.get(surfaceStateKey)?.clearedCount ?? 0) : 0,
  );
  const setDraft = useCallback(
    (next: string) => {
      setDraftState(next);
      if (surfaceStateKey) {
        const prev = shellLocalStateBySurface.get(surfaceStateKey);
        shellLocalStateBySurface.set(surfaceStateKey, {
          draft: next,
          clearedCount: prev?.clearedCount ?? 0,
        });
      }
    },
    [surfaceStateKey],
  );
  const setClearedCount = useCallback(
    (next: number) => {
      setClearedCountState(next);
      if (surfaceStateKey) {
        const prev = shellLocalStateBySurface.get(surfaceStateKey);
        shellLocalStateBySurface.set(surfaceStateKey, {
          draft: prev?.draft ?? "",
          clearedCount: next,
        });
      }
    },
    [surfaceStateKey],
  );
  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  // Stick-to-bottom unless the user scrolled up to read.
  const stickRef = useRef(true);

  const effectiveClear = clearedCount > history.length ? 0 : clearedCount;
  const visibleHistory = useMemo(
    () => (effectiveClear > 0 ? history.slice(effectiveClear) : history),
    [history, effectiveClear],
  );

  const handleClear = useCallback(() => {
    setClearedCount(history.length);
    inputRef.current?.focus();
  }, [history.length]);

  const floatingOverlayId = useMemo(() => {
    if (!layout || placement !== "overlay") return null;
    if (surfaceStateKey) {
      return (
        layout.state.floating.find((item) => item.ref.surfaceId === surfaceStateKey)
          ?.id ?? null
      );
    }
    return (
      layout.state.floating.find(
        (item) => layout.state.surfaces[item.ref.surfaceId]?.kind === "shell",
      )?.id ?? null
    );
  }, [layout, placement, surfaceStateKey]);

  const headerDecl = useMemo<SurfaceHeaderDeclaration>(() => {
    const items: SurfaceHeaderItem[] = [
      {
        id: "clear-shell",
        label: "Clear",
        kind: "tool",
        display: "text",
        icon: <Trash2 aria-hidden="true" />,
        disabled: visibleHistory.length === 0 ? "Nothing to clear" : null,
        onSelect: handleClear,
      },
    ];
    if (floatingOverlayId && layout) {
      items.push({
        id: "dock-right",
        label: "Dock to right rail",
        kind: "tool",
        display: "icon",
        icon: <PanelRight aria-hidden="true" />,
        onSelect: () => layout.dockFloatingSurface(floatingOverlayId, "right"),
      });
    }
    return {
      identity: {
        mark: <SquareTerminal aria-hidden="true" />,
        title: "Shell",
        crumb: shorten(cwd),
      },
      items,
    };
  }, [cwd, floatingOverlayId, handleClear, layout, visibleHistory.length]);
  useSurfaceHeader(headerDecl);

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    stickRef.current =
      el.scrollHeight - el.scrollTop - el.clientHeight < 32;
  };

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || !stickRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [visibleHistory.length, running]);

  const submit = useCallback(async () => {
    const command = draft.trim();
    if (!command || running || !hasNativeShell) return;
    setDraft("");
    setRunning(true);
    try {
      await scaffolds.invoke({
        scaffoldType: "shell",
        operation: "execute",
        params: { command },
      });
    } catch (e) {
      surfaceUserActionError(e, {
        area: "shell",
        action: "execute",
        details: { command },
        message: "Shell command failed.",
      });
    } finally {
      setRunning(false);
      // Refocus so the user can keep typing without re-clicking.
      inputRef.current?.focus();
    }
  }, [scaffolds, draft, running, hasNativeShell]);

  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      void submit();
    }
  };

  const canRun = hasNativeShell && draft.trim().length > 0 && !running;
  const runDisabledReason = !hasNativeShell
    ? "Local shell execution requires an active native shell session"
    : running
      ? "Command running"
      : "Enter a command to run";

  return (
    <div
      className="lens-scaffold-shell-root"
      data-testid="lens-shell-surface"
      onClick={() => inputRef.current?.focus()}
    >
      <div
        ref={scrollRef}
        onScroll={onScroll}
        className="lens-scaffold-shell-scroll"
      >
        <AsyncListBoundary
          loading={loading}
          isEmpty={visibleHistory.length === 0}
          loadingFallback={<SkeletonList rows={3} rowHeight={28} />}
          emptyFallback={null}
        >
          {visibleHistory.map((entry, i) => (
            <CommandBlock key={effectiveClear + i} entry={entry} />
          ))}
        </AsyncListBoundary>

        <LivePrompt
          cwd={cwd}
          draft={draft}
          running={running}
          canRun={canRun}
          hasNativeShell={hasNativeShell}
          runDisabledReason={runDisabledReason}
          onChange={setDraft}
          onKey={onKey}
          onRun={() => { void submit(); }}
          inputRef={inputRef}
        />
      </div>
      <div className="lens-scaffold-shell-footer" data-testid="lens-shell-footer">
        <span className="lens-scaffold-shell-footer-note">
          Your own shell, not the agent&apos;s terminal
        </span>
        <span className="lens-scaffold-shell-footer-cwd" title={cwd}>
          {shorten(cwd)}
        </span>
      </div>
    </div>
  );
}

function CommandBlock({ entry }: { entry: ShellCommandEntry }) {
  const cwd = entry.working_directory || "~";
  const isExternal = entry.source === "external";
  const failed =
    typeof entry.exit_code === "number" && entry.exit_code !== 0;
  return (
    <div className="lens-scaffold-shell-block">
      <div className="lens-scaffold-shell-input-line">
        <Prompt cwd={cwd} />
        <span
          className="lens-scaffold-shell-cmd-text"
          data-source={isExternal ? "external" : "agent"}
        >
          {entry.input}
        </span>
        {isExternal && (
          <span className="lens-scaffold-shell-you-badge">
            you
          </span>
        )}
      </div>
      {entry.output && (
        <pre className="lens-scaffold-shell-output">
          {entry.output}
        </pre>
      )}
      {entry.error && (
        <pre className="lens-scaffold-shell-error">
          {entry.error}
        </pre>
      )}
      {failed && (
        <div className="lens-scaffold-shell-exit">
          exit {entry.exit_code}
        </div>
      )}
    </div>
  );
}

function LivePrompt({
  cwd,
  draft,
  running,
  canRun,
  hasNativeShell,
  runDisabledReason,
  onChange,
  onKey,
  onRun,
  inputRef,
}: {
  cwd: string;
  draft: string;
  running: boolean;
  canRun: boolean;
  hasNativeShell: boolean;
  runDisabledReason: string;
  onChange: (v: string) => void;
  onKey: (e: KeyboardEvent<HTMLInputElement>) => void;
  onRun: () => void;
  inputRef: React.MutableRefObject<HTMLInputElement | null>;
}) {
  // Auto-focus the live prompt when the surface mounts so the user can
  // start typing immediately (matches the "click anywhere to focus"
  // behavior of a real terminal).
  useEffect(() => {
    inputRef.current?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div className="lens-scaffold-shell-prompt-row">
      <Prompt cwd={cwd} />
      <Input
        ref={inputRef}
        type="text"
        value={draft}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={onKey}
        placeholder={
          hasNativeShell
            ? "Run a command…"
            : "Connect a native session shell to run commands here"
        }
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
        disabled={running || !hasNativeShell}
        className="lens-scaffold-shell-input"
      />
      {running ? (
        <Loader className="lens-scaffold-shell-loader" />
      ) : (
        <button
          type="button"
          className="lens-scaffold-shell-run-btn"
          disabled={!canRun}
          title={canRun ? "Run command (Enter)" : runDisabledReason}
          aria-label="Run command"
          onClick={(e) => {
            e.stopPropagation();
            onRun();
          }}
        >
          <Play aria-hidden="true" />
          <span>Run</span>
        </button>
      )}
    </div>
  );
}

function Prompt({ cwd }: { cwd: string }) {
  return (
    <span className="lens-scaffold-shell-prompt-label">
      <span className="lens-scaffold-shell-prompt-user">user</span>
      <span className="lens-scaffold-shell-prompt-sep">:</span>
      <span className="lens-scaffold-shell-prompt-cwd">{shorten(cwd)}</span>
      <span className="lens-scaffold-shell-prompt-sep">$ </span>
    </span>
  );
}

function shorten(cwd: string): string {
  const home = cwd.match(/^\/home\/[^/]+|^\/Users\/[^/]+/);
  return home ? cwd.replace(home[0], "~") : cwd;
}
