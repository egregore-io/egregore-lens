// Profiles sidebar — list, apply, rename, delete.
//
// A profile bundles model + system instructions + scaffolds + scaffold
// configs + agent settings. Click to apply (rebuilds the agent under
// the active profile pointer; conversation resets).
//
// Editing a profile = applying it + opening Settings. There is no
// separate profile editor — Settings panel always edits whichever
// profile is active. This keeps the model "settings = active profile"
// without a duplicate UI surface.

import { useCallback, useEffect, useState } from "react";
import {
  applyProfile,
  deleteProfile,
  getActiveProfile,
  listProfiles,
  renameProfile,
  saveProfileBundle,
  type ProfileMeta,
} from "../lib/ipc";
import { useSubscribe } from "../lib/useSubscribe";

interface Props {
  // Bumped after a profile is applied so the host can refresh
  // snapshot + chat stream (apply mints a new session under the hood).
  onApplied: () => void;
  // Called when the user wants to edit a profile. Host should open the
  // Settings panel — that's where editing happens.
  onOpenSettings: () => void;
  // Bumped externally to force a re-fetch of the profiles list.
  refreshKey?: number;
}

export function ProfilesPanel({ onApplied, onOpenSettings, refreshKey = 0 }: Props) {
  const [profiles, setProfiles] = useState<ProfileMeta[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [list, active] = await Promise.all([
        listProfiles(),
        getActiveProfile(),
      ]);
      setProfiles(list.profiles);
      setActiveId(active.profile_id);
    } catch (e) {
      setError(String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh, refreshKey]);

  // Re-fetch on backend pub/sub. apply_profile fires the broadcasts
  // below, so refreshing on any of them keeps the active indicator in
  // sync with whichever profile the agent is actually running under.
  useSubscribe("profiles_changed", refresh);
  useSubscribe("scaffold_configs_changed", refresh);
  useSubscribe("instructions_changed", refresh);
  useSubscribe("agent_settings_changed", refresh);

  // Apply: switches active profile, rebuilds agent, fresh session.
  const handleApply = async (id: string) => {
    try {
      await applyProfile(id);
      onApplied();
    } catch (e) {
      setError(String(e));
    }
  };

  // Edit: apply the profile + open Settings panel. Settings always edits
  // the active profile, so this is the "edit profile X" path. Rotates
  // session (same as plain apply) — that's the trade for not having a
  // duplicate editor surface.
  const handleEdit = async (id: string) => {
    try {
      await applyProfile(id);
      onApplied();
      onOpenSettings();
    } catch (e) {
      setError(String(e));
    }
  };

  // New: fork the current active profile under a new name. Doesn't
  // apply automatically — the user picks "apply" to switch into it.
  // To customize before applying, edit the active profile via Settings,
  // then "Save As…" from there.
  const handleNew = async () => {
    const name = window.prompt("New profile name:");
    if (!name || !name.trim()) return;
    try {
      const active = await getActiveProfile();
      await saveProfileBundle({
        name: name.trim(),
        provider: active.bundle.provider,
        instructions: active.bundle.instructions,
        scaffolds: active.bundle.scaffolds,
        scaffold_configs: active.bundle.scaffold_configs,
        call_mode: active.bundle.call_mode,
        agent_settings: active.bundle.agent_settings,
        profile_id: null,
      });
    } catch (e) {
      setError(String(e));
    }
  };

  const handleRenameStart = (p: ProfileMeta) => {
    setRenamingId(p.id);
    setRenameDraft(p.name);
  };

  const handleRenameSubmit = async () => {
    if (!renamingId || !renameDraft.trim()) {
      setRenamingId(null);
      return;
    }
    try {
      await renameProfile(renamingId, renameDraft.trim());
      setRenamingId(null);
      setRenameDraft("");
      refresh();
    } catch (e) {
      setError(String(e));
    }
  };

  const handleDelete = async (p: ProfileMeta) => {
    if (!confirm(`Delete profile "${p.name}"?`)) return;
    try {
      await deleteProfile(p.id);
      refresh();
    } catch (e) {
      setError(String(e));
    }
  };

  return (
    <aside className="sessions-panel" aria-label="Profiles">
      <header className="sessions-head">
        <span className="cap">Profiles</span>
        <div className="sessions-head-actions">
          <button
            type="button"
            className="sessions-new-btn"
            onClick={handleNew}
            title="Fork current active profile under a new name"
          >
            + New
          </button>
        </div>
      </header>

      {error && <div className="sessions-error">{error}</div>}

      <div className="sessions-list">
        {loading && profiles.length === 0 && (
          <div className="sessions-empty">Loading…</div>
        )}
        {!loading && profiles.length === 0 && (
          <div className="sessions-empty">
            No profiles yet. Click "+ New" to fork the active profile under a name.
          </div>
        )}

        {profiles.map((p) => (
          <ProfileRow
            key={p.id}
            profile={p}
            isActive={p.id === activeId}
            isRenaming={p.id === renamingId}
            renameDraft={renameDraft}
            onRenameDraftChange={setRenameDraft}
            onRenameSubmit={handleRenameSubmit}
            onRenameCancel={() => setRenamingId(null)}
            onApply={() => handleApply(p.id)}
            onEdit={() => handleEdit(p.id)}
            onRename={() => handleRenameStart(p)}
            onDelete={() => handleDelete(p)}
          />
        ))}
      </div>
    </aside>
  );
}

interface RowProps {
  profile: ProfileMeta;
  isActive: boolean;
  isRenaming: boolean;
  renameDraft: string;
  onRenameDraftChange: (v: string) => void;
  onRenameSubmit: () => void;
  onRenameCancel: () => void;
  onApply: () => void;
  onEdit: () => void;
  onRename: () => void;
  onDelete: () => void;
}

function ProfileRow({
  profile,
  isActive,
  isRenaming,
  renameDraft,
  onRenameDraftChange,
  onRenameSubmit,
  onRenameCancel,
  onApply,
  onEdit,
  onRename,
  onDelete,
}: RowProps) {
  const updated = formatRelative(profile.updated_at);
  const scaffolds = profile.scaffolds.length
    ? profile.scaffolds.join(", ")
    : "no scaffolds";

  return (
    <div className={`session-row profile-row ${isActive ? "is-active" : ""}`}>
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
          onClick={onApply}
          title={
            isActive
              ? `Currently active · ${profile.provider} · ${scaffolds}`
              : `Apply: ${profile.provider} · ${scaffolds}`
          }
        >
          <span className="session-title">
            {profile.name}
            {isActive && <span className="profile-row-tag">active</span>}
          </span>
          <span className="session-meta">
            {profile.provider}
            <span className="session-updated"> · {updated}</span>
          </span>
        </button>
      )}
      <div className="session-row-actions">
        <button
          type="button"
          className="panel-icon-btn"
          onClick={onEdit}
          title="Apply this profile and open Settings to edit it"
          aria-label="Edit"
        >
          ⚙
        </button>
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
