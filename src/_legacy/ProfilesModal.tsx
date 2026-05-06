// Modal wrapper around ProfilesPanel. Opens when the title-bar profile
// chip is clicked — Codex reserves the title-bar slot for the active
// profile/session/cwd, and clicking the profile name surfaces the
// switcher as an overlay rather than a sidebar section.
//
// Mirrors the SettingsPanel modal shape (modal-backdrop + modal-window)
// so the chrome stays consistent across overlays.

import { ProfilesPanel } from "./ProfilesPanel";

interface Props {
  open: boolean;
  onClose: () => void;
  onApplied: () => void;
  onOpenSettings: () => void;
  refreshKey?: number;
}

export function ProfilesModal({
  open,
  onClose,
  onApplied,
  onOpenSettings,
  refreshKey,
}: Props) {
  if (!open) return null;
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal-window profiles-modal"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-labelledby="profiles-modal-title"
      >
        <div className="modal-head">
          <span className="cap" id="profiles-modal-title">Profiles</span>
          <button
            className="panel-icon-btn"
            onClick={onClose}
            title="Close (Esc)"
            aria-label="Close"
          >
            ✕
          </button>
        </div>
        <div className="modal-body profiles-modal-body">
          <ProfilesPanel
            onApplied={() => {
              onApplied();
              onClose();
            }}
            onOpenSettings={() => {
              onOpenSettings();
              onClose();
            }}
            refreshKey={refreshKey}
          />
        </div>
      </div>
    </div>
  );
}
