// Sessions sidebar — slide-in overlay listing saved sessions.
//
// Sessions are auto-saved at the end of every turn (Python side handles
// minting/saving). This panel exposes the list, lets the user resume a
// past session, rename it, or delete it. The "+ New session" button
// boots a fresh agent with the current provider + scaffold selection
// and rotates the session id.

import { useCallback, useEffect, useState } from "react";
import {
  listSessions,
  loadSession,
  newSession,
  renameSession,
  deleteSession,
  type SessionMeta,
} from "../lib/ipc";
import { useSubscribe } from "../lib/useSubscribe";

interface Props {
  // Boot config used when creating a brand-new session
  provider: string | null;
  scaffolds: string[];
  // After load/new succeeds, App needs to refresh its message list +
  // snapshot. Caller passes a callback that triggers that refresh.
  onSessionSwitched: () => void;
  // Called after "+ New" resets backend state. Different from
  // onSessionSwitched — signals "no agent yet, no session bound", so
  // the host should clear chat + drop the ready flag. The next chat the
  // user sends will lazy-init a fresh agent.
  onSessionReset?: () => void;
  // Fires the moment the user clicks Load (BEFORE awaiting the
  // backend), so App can flip ChatPane into a loading state without
  // waiting for the whole restore to finish. The label is the human
  // session title, useful for the inline loading message.
  onSessionLoadStart?: (label?: string) => void;
  // Bumped by App after auto-save events (end of turn) so the sidebar
  // refreshes its list to surface freshly-minted/updated sessions.
  refreshKey?: number;
}

export function SessionsPanel({
  provider,
  scaffolds,
  onSessionSwitched,
  onSessionReset,
  onSessionLoadStart,
  refreshKey = 0,
}: Props) {
  const [sessions, setSessions] = useState<SessionMeta[]>([]);
  const [currentId, setCurrentId] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const result = await listSessions();
      setSessions(result.sessions);
      setCurrentId(result.current_session_id);
    } catch (e) {
      setError(String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  // Initial fetch + refresh whenever the parent bumps refreshKey
  // (typically after end-of-turn auto-save mints/updates a session).
  useEffect(() => {
    refresh();
  }, [refresh, refreshKey]);

  // Re-fetch on backend pub/sub. Replaces the manual refreshKey bumps
  // from App.tsx after send_message — backend now broadcasts directly.
  useSubscribe("sessions_changed", refresh);

  const handleLoad = async (id: string) => {
    if (id === currentId) return;
    // Find the session row for the human-readable title — used in
    // the chat-pane "Loading 'X'…" placeholder.
    const target = sessions.find((s) => s.id === id);
    onSessionLoadStart?.(target?.title);
    try {
      await loadSession(id);
      onSessionSwitched();
    } catch (e) {
      setError(String(e));
      // Tell App to drop the loading state — onSessionSwitched
      // wouldn't have been called on the error path.
      onSessionSwitched();
    }
  };

  const handleNew = async () => {
    if (!provider) {
      setError("Pick a provider first.");
      return;
    }
    try {
      // Backend tears down current agent + clears _current_session_id
      // but does NOT build a new agent. Lazy init kicks in on first
      // chat. Use onSessionReset (not onSessionSwitched) so the host
      // clears chat + drops the ready flag.
      await newSession(provider, scaffolds);
      if (onSessionReset) onSessionReset();
      else onSessionSwitched();
    } catch (e) {
      setError(String(e));
    }
  };

  const handleRenameStart = (s: SessionMeta) => {
    setRenamingId(s.id);
    setRenameDraft(s.title);
  };

  const handleRenameSubmit = async () => {
    if (!renamingId || !renameDraft.trim()) {
      setRenamingId(null);
      return;
    }
    try {
      await renameSession(renamingId, renameDraft.trim());
      setRenamingId(null);
      setRenameDraft("");
      refresh();
    } catch (e) {
      setError(String(e));
    }
  };

  const handleDelete = async (s: SessionMeta) => {
    try {
      await deleteSession(s.id);
      // If the deleted session was the current one, the backend tore
      // down _agent. Mirror that on the frontend (clear chat, drop
      // ready) so the next message lazy-inits a fresh agent under
      // the active profile.
      if (s.id === currentId) {
        if (onSessionReset) onSessionReset();
        else onSessionSwitched();
      }
      refresh();
    } catch (e) {
      setError(String(e));
    }
  };

  return (
    <aside className="sessions-panel" aria-label="Sessions">
      <header className="sessions-head">
        <span className="cap">Sessions</span>
        <div className="sessions-head-actions">
          <button
            type="button"
            className="sessions-new-btn"
            onClick={handleNew}
            title="Start a fresh session with the current provider + scaffolds"
          >
            + New
          </button>
        </div>
      </header>

        {error && <div className="sessions-error">{error}</div>}

        <div className="sessions-list">
          {loading && sessions.length === 0 && (
            <div className="sessions-empty">Loading…</div>
          )}
          {!loading && sessions.length === 0 && (
            <div className="sessions-empty">
              No saved sessions yet. They appear here automatically after your
              first message.
            </div>
          )}

          {sessions.map((s) => (
            <SessionRow
              key={s.id}
              session={s}
              isCurrent={s.id === currentId}
              isRenaming={s.id === renamingId}
              renameDraft={renameDraft}
              onRenameDraftChange={setRenameDraft}
              onRenameSubmit={handleRenameSubmit}
              onRenameCancel={() => setRenamingId(null)}
              onLoad={() => handleLoad(s.id)}
              onRename={() => handleRenameStart(s)}
              onDelete={() => handleDelete(s)}
            />
          ))}
        </div>
    </aside>
  );
}

interface RowProps {
  session: SessionMeta;
  isCurrent: boolean;
  isRenaming: boolean;
  renameDraft: string;
  onRenameDraftChange: (v: string) => void;
  onRenameSubmit: () => void;
  onRenameCancel: () => void;
  onLoad: () => void;
  onRename: () => void;
  onDelete: () => void;
}

function SessionRow({
  session,
  isCurrent,
  isRenaming,
  renameDraft,
  onRenameDraftChange,
  onRenameSubmit,
  onRenameCancel,
  onLoad,
  onRename,
  onDelete,
}: RowProps) {
  const updated = formatRelative(session.updated_at);
  return (
    <div className={`session-row ${isCurrent ? "is-current" : ""}`}>
      {isRenaming ? (
        <input
          className="session-rename-input"
          autoFocus
          value={renameDraft}
          onChange={(e) => onRenameDraftChange(e.target.value)}
          onBlur={onRenameSubmit}
          onKeyDown={(e) => {
            if (e.key === "Enter") onRenameSubmit();
            else if (e.key === "Escape") onRenameCancel();
          }}
        />
      ) : (
        <button
          type="button"
          className="session-row-main"
          onClick={onLoad}
          title={`${session.provider} · ${session.scaffolds.join(", ") || "no scaffolds"}`}
        >
          <span className="session-title">{session.title}</span>
          <span className="session-meta">
            {session.provider}
            {isCurrent && <span className="session-current-mark"> · current</span>}
            <span className="session-updated"> · {updated}</span>
          </span>
        </button>
      )}
      <div className="session-row-actions">
        <button
          type="button"
          className="panel-icon-btn"
          onClick={onRename}
          title="Rename"
          aria-label="Rename"
        >
          ✎
        </button>
        <button
          type="button"
          className="panel-icon-btn"
          onClick={onDelete}
          title="Delete (irreversible)"
          aria-label="Delete"
        >
          🗑
        </button>
      </div>
    </div>
  );
}

function formatRelative(ms: number): string {
  if (!ms) return "—";
  const diff = Date.now() - ms;
  if (diff < 60_000) return "just now";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h ago`;
  if (diff < 7 * 86_400_000) return `${Math.floor(diff / 86_400_000)}d ago`;
  return new Date(ms).toLocaleDateString();
}
