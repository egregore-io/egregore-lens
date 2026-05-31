import {
  ChevronLeft,
  ChevronRight,
  Copy,
  ExternalLink,
  FileJson2,
  PanelRight,
  RefreshCw,
} from "lucide-react";
import {
  shortSessionLabel,
  type ContextExplorerRuntime,
} from "../ContextExplorerSurface.helpers";
import type { SessionMeta } from "@/ports";

export function ContextExplorerHeader({
  canDetach,
  copied,
  explicitSessionId,
  followsCurrentSession,
  inspectedIndex,
  latestHistoryIndex,
  navigationIndex,
  onAttachToPanel,
  onCopyText,
  onDetachToWindow,
  onInspectLiveSnapshot,
  onInspectSnapshotIndex,
  onRefresh,
  onSelectSession,
  refreshError,
  refreshing,
  report,
  runtime,
  sessionOptions,
  snapshotLabel,
  windowMode,
}: {
  canDetach: boolean;
  copied: string | null;
  explicitSessionId: string | null;
  followsCurrentSession: boolean;
  inspectedIndex: number | null;
  latestHistoryIndex: number | null;
  navigationIndex: number | null;
  onAttachToPanel: () => Promise<void>;
  onCopyText: (label: string, text: string) => void;
  onDetachToWindow: () => Promise<void>;
  onInspectLiveSnapshot: () => void;
  onInspectSnapshotIndex: (index: number) => Promise<void>;
  onRefresh: () => Promise<void>;
  onSelectSession: (value: string) => void;
  refreshError: string | null;
  refreshing: boolean;
  report: string;
  runtime: ContextExplorerRuntime;
  sessionOptions: SessionMeta[];
  snapshotLabel: string;
  windowMode: boolean;
}) {
  return (
    <div className="flex h-10 shrink-0 items-center gap-2 border-b px-3">
      <FileJson2 className="size-4 text-muted-foreground" />
      <div className="min-w-0 flex-1">
        <div className="truncate text-sm font-medium">
          Context Explorer{windowMode ? " Window" : ""}
        </div>
      </div>
      <label
        className="flex h-7 max-w-[280px] items-center gap-1 rounded-md border border-border/70 bg-background/60 px-2 text-[11px] text-muted-foreground"
        title={
          followsCurrentSession
            ? "Following the current Lens session"
            : "Pinned to a specific session"
        }
      >
        <span className="shrink-0 uppercase tracking-wide">
          {followsCurrentSession ? "Current" : "Pinned"}
        </span>
        <select
          value={explicitSessionId ?? "__current__"}
          onChange={(event) => onSelectSession(event.target.value)}
          className="h-6 min-w-0 max-w-48 cursor-pointer appearance-none bg-transparent font-mono text-foreground outline-none"
          aria-label="Context Explorer session"
        >
          <option value="__current__">
            Current session
            {runtime.sessionId
              ? ` · ${shortSessionLabel(runtime.sessionId)}`
              : ""}
          </option>
          {sessionOptions.map((session) => (
            <option key={session.id} value={session.id}>
              {session.title || shortSessionLabel(session.id)} ·{" "}
              {shortSessionLabel(session.id)}
            </option>
          ))}
        </select>
      </label>
      {runtime.inFlight && (
        <span className="rounded-full bg-secondary px-2 py-0.5 text-[11px] text-muted-foreground">
          live
        </span>
      )}
      {refreshError && (
        <span
          title={refreshError}
          className="max-w-40 truncate rounded-full bg-destructive/10 px-2 py-0.5 text-[11px] text-destructive"
        >
          refresh failed
        </span>
      )}
      <button
        type="button"
        title="Refresh context snapshot"
        aria-label="Refresh context snapshot"
        onClick={() => void onRefresh()}
        className="flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-50"
        disabled={refreshing}
      >
        <RefreshCw className={`size-3.5 ${refreshing ? "animate-spin" : ""}`} />
      </button>
      <div className="flex h-7 items-center rounded-md border border-border/70 bg-background/50 text-[11px] text-muted-foreground">
        <button
          type="button"
          title="Previous context snapshot"
          aria-label="Previous context snapshot"
          onClick={() => {
            if (navigationIndex != null) {
              void onInspectSnapshotIndex(Math.max(0, navigationIndex - 1));
            }
          }}
          disabled={
            navigationIndex == null || navigationIndex <= 0 || refreshing
          }
          className="flex size-7 items-center justify-center rounded-l-md hover:bg-accent hover:text-foreground disabled:opacity-40"
        >
          <ChevronLeft className="size-3.5" />
        </button>
        <button
          type="button"
          title="Return Context Explorer to live context"
          aria-label="Return Context Explorer to live context"
          onClick={onInspectLiveSnapshot}
          className="min-w-16 border-x border-border/70 px-2 font-mono hover:bg-accent hover:text-foreground"
        >
          {snapshotLabel}
        </button>
        <button
          type="button"
          title="Next context snapshot"
          aria-label="Next context snapshot"
          onClick={() => {
            if (navigationIndex != null && latestHistoryIndex != null) {
              const nextIndex = navigationIndex + 1;
              if (nextIndex > latestHistoryIndex) onInspectLiveSnapshot();
              else void onInspectSnapshotIndex(nextIndex);
            }
          }}
          disabled={
            inspectedIndex == null ||
            latestHistoryIndex == null ||
            inspectedIndex >= latestHistoryIndex ||
            refreshing
          }
          className="flex size-7 items-center justify-center rounded-r-md hover:bg-accent hover:text-foreground disabled:opacity-40"
        >
          <ChevronRight className="size-3.5" />
        </button>
      </div>
      {canDetach && (
        <button
          type="button"
          title="Detach Context Explorer to a separate window"
          aria-label="Detach Context Explorer to a separate window"
          onClick={() => void onDetachToWindow()}
          className="flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <ExternalLink className="size-3.5" />
        </button>
      )}
      {windowMode && (
        <button
          type="button"
          title="Attach Context Explorer back to the side panel"
          aria-label="Attach Context Explorer back to the side panel"
          onClick={() => void onAttachToPanel()}
          className="flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <PanelRight className="size-3.5" />
        </button>
      )}
      <button
        type="button"
        title="Copy debug report"
        aria-label="Copy debug report"
        onClick={() => onCopyText("report", report)}
        className="flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
      >
        {copied === "report" ? (
          <span className="text-[10px] text-[var(--lens-accent)]">OK</span>
        ) : (
          <Copy className="size-3.5" />
        )}
      </button>
    </div>
  );
}
