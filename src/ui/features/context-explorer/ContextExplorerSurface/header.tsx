import {
  ChevronLeft,
  ChevronRight,
  Copy,
  FileJson2,
  PanelRight,
  RefreshCw,
} from "lucide-react";
import {
  shortSessionLabel,
  type ContextExplorerRuntime,
} from "../helpers";
import type { SessionMeta } from "@/ports";
import {
  IconButton,
  Select,
} from "@/ui/design/primitives";

export function ContextExplorerHeader({
  copied,
  explicitSessionId,
  followsCurrentSession,
  inspectedIndex,
  latestHistoryIndex,
  navigationIndex,
  onAttachToPanel,
  onCopyText,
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
  copied: string | null;
  explicitSessionId: string | null;
  followsCurrentSession: boolean;
  inspectedIndex: number | null;
  latestHistoryIndex: number | null;
  navigationIndex: number | null;
  onAttachToPanel: () => Promise<void>;
  onCopyText: (label: string, text: string) => void;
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
    <div className="lens-explorer-header">
      <FileJson2 className="lens-explorer-header-icon" />
      <div className="lens-explorer-header-title-block">
        <div className="u-truncate lens-explorer-header-title">
          Context Explorer{windowMode ? " Window" : ""}
        </div>
      </div>
      <label
        className="lens-explorer-session-label"
        title={
          followsCurrentSession
            ? "Following the current Lens session"
            : "Pinned to a specific session"
        }
      >
        <span className="lens-explorer-session-mode u-shrink-0">
          {followsCurrentSession ? "Current" : "Pinned"}
        </span>
        <Select
          value={explicitSessionId ?? "__current__"}
          onChange={(event) => onSelectSession(event.target.value)}
          className="lens-explorer-session-select"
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
        </Select>
      </label>
      {runtime.inFlight && (
        <span className="lens-explorer-live-badge">
          live
        </span>
      )}
      {refreshError && (
        <span
          title={refreshError}
          className="lens-explorer-error-badge"
        >
          refresh failed
        </span>
      )}
      <IconButton
        type="button"
        title="Refresh context snapshot"
        aria-label="Refresh context snapshot"
        variant="ghost"
        size="icon-sm"
        onClick={() => void onRefresh()}
        className="lens-explorer-header-btn"
        disabled={refreshing}
      >
        <RefreshCw className={`lens-explorer-glyph-sm${refreshing ? " lens-explorer-header-spin" : ""}`} />
      </IconButton>
      <div className="lens-explorer-nav-group">
        <IconButton
          type="button"
          title="Previous context snapshot"
          aria-label="Previous context snapshot"
          variant="ghost"
          size="icon-sm"
          onClick={() => {
            if (navigationIndex != null) {
              void onInspectSnapshotIndex(Math.max(0, navigationIndex - 1));
            }
          }}
          disabled={
            navigationIndex == null || navigationIndex <= 0 || refreshing
          }
          className="lens-explorer-nav-prev"
        >
          <ChevronLeft className="lens-explorer-glyph-sm" />
        </IconButton>
        <IconButton
          type="button"
          title="Return Context Explorer to live context"
          aria-label="Return Context Explorer to live context"
          variant="ghost"
          size="sm"
          onClick={onInspectLiveSnapshot}
          className="lens-explorer-nav-label"
        >
          {snapshotLabel}
        </IconButton>
        <IconButton
          type="button"
          title="Next context snapshot"
          aria-label="Next context snapshot"
          variant="ghost"
          size="icon-sm"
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
          className="lens-explorer-nav-next"
        >
          <ChevronRight className="lens-explorer-glyph-sm" />
        </IconButton>
      </div>
      {windowMode && (
        <IconButton
          type="button"
          title="Attach Context Explorer back to the side panel"
          aria-label="Attach Context Explorer back to the side panel"
          variant="ghost"
          size="icon-sm"
          onClick={() => void onAttachToPanel()}
          className="lens-explorer-header-btn"
        >
          <PanelRight className="lens-explorer-glyph-sm" />
        </IconButton>
      )}
      <IconButton
        type="button"
        title="Copy debug report"
        aria-label="Copy debug report"
        variant="ghost"
        size="icon-sm"
        onClick={() => onCopyText("report", report)}
        className="lens-explorer-header-btn"
      >
        {copied === "report" ? (
          <span className="lens-explorer-copy-ok">OK</span>
        ) : (
          <Copy className="lens-explorer-glyph-sm" />
        )}
      </IconButton>
    </div>
  );
}
