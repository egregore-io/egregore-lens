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

interface Props {
  // Boot config used when creating a brand-new session
  provider: string | null;
  scaffolds: string[];
  // After load/new succeeds, App needs to refresh its message list +
  // snapshot. Caller passes a callback that triggers that refresh.
  onSessionSwitched: () => void;
  // Bumped by App after auto-save events (end of turn) so the sidebar
  // refreshes its list to surface freshly-minted/updated sessions.
  refreshKey?: number;
}

export function SessionsPanel({
  provider,
  scaffolds,
  onSessionSwitched,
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

  const handleLoad = async (id: string) => {
    if (id === currentId) return;
    try {
      await loadSession(id);
      onSessionSwitched();
    } catch (e) {
      setError(String(e));
    }
  };

  const handleNew = async () => {
    if (!provider) {
      setError("Pick a provider first.");
      return;
    }
    try {
      await newSession(provider, scaffolds);
      onSessionSwitched();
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
    // Confirm via native dialog. Could swap for an in-app dialog but
    // confirm() is irreversible-action-appropriate and Tauri honors it.
    if (!confirm(`Delete session "${s.title}"? This drops its history file too.`)) {
      return;
    }
    try {
      await deleteSession(s.id);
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
