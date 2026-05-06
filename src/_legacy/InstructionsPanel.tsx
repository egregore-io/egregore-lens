// Instructions panel — markdown editor for the agent's system message.
//
// Backed by a per-session `instructions.md` file (with default-instructions.md
// as the boot fallback). Saving writes to disk AND hot-applies the new
// instructions to the running agent via ConfigAccessor — no rebuild needed.
//
// Lives as its own panel rather than being tucked inside Settings because
// instructions are content-shaped, edited often, and benefit from a roomier
// editing surface than form fields allow.

import { useCallback, useEffect, useRef, useState } from "react";
import { getInstructions, updateInstructions } from "../lib/ipc";
import { useSubscribe } from "../lib/useSubscribe";

interface Props {
  open: boolean;
  onClose: () => void;
  // Bumped after save so the host can reflect the live instructions
  // change in any in-context display.
  onSaved?: () => void;
}

export function InstructionsPanel({ open, onClose, onSaved }: Props) {
  const [content, setContent] = useState("");
  const [draft, setDraft] = useState("");
  const [path, setPath] = useState("");
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  // Reload from the active profile's instructions.md. Used on `open`
  // toggle and whenever an external mutation broadcasts.
  const reload = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const result = await getInstructions();
      setContent(result.content);
      setDraft(result.content);
      setPath(result.path);
    } catch (e) {
      setError(String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    void reload();
  }, [open, reload]);

  // Backend pub/sub: instructions live on the active profile, so apply_profile
  // (which moves the active pointer) and update_instructions (which writes
  // the .md) both invalidate this panel's content.
  const refreshIfOpen = useCallback(() => {
    if (!open) return;
    void reload();
  }, [open, reload]);
  useSubscribe("instructions_changed", refreshIfOpen);
  useSubscribe("profiles_changed", refreshIfOpen);

  // Esc closes; Cmd/Ctrl+S saves.
  useEffect(() => {
    if (!open) return;
    const handler = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
      if ((e.metaKey || e.ctrlKey) && e.key === "s") {
        e.preventDefault();
        void handleSave();
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, draft]);

  const dirty = draft !== content;

  const handleSave = async () => {
    if (!dirty || saving) return;
    setSaving(true);
    setError(null);
    try {
      const result = await updateInstructions(draft);
      setContent(result.content);
      setDraft(result.content);
      setPath(result.path);
      onSaved?.();
    } catch (e) {
      setError(String(e));
    } finally {
      setSaving(false);
    }
  };

  const handleRevert = () => {
    setDraft(content);
  };

  if (!open) return null;

  return (
    <aside className="instructions-panel" aria-label="Instructions">
      <header className="instructions-head">
        <div className="instructions-head-left">
          <span className="cap">System instructions</span>
          {path && (
            <span className="instructions-path" title={path}>
              {shortenPath(path)}
            </span>
          )}
        </div>
        <div className="instructions-head-actions">
          {dirty && (
            <button
              type="button"
              className="settings-btn settings-btn-ghost instructions-btn-sm"
              onClick={handleRevert}
              disabled={saving}
              title="Discard unsaved changes"
            >
              Revert
            </button>
          )}
          <button
            type="button"
            className="settings-btn settings-btn-primary instructions-btn-sm"
            onClick={handleSave}
            disabled={!dirty || saving}
            title="Save to .md and apply to running agent (Cmd/Ctrl+S)"
          >
            {saving ? "Saving…" : dirty ? "Save" : "Saved"}
          </button>
          <button
            type="button"
            className="panel-icon-btn"
            onClick={onClose}
            aria-label="Close"
            title="Close (Esc)"
          >
            ✕
          </button>
        </div>
      </header>

      {error && <div className="instructions-error">{error}</div>}
      {loading ? (
        <div className="instructions-loading">Loading…</div>
      ) : (
        <textarea
          ref={textareaRef}
          className="instructions-textarea"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder="# System instructions&#10;&#10;Edit in markdown. Saved to instructions.md."
          spellCheck={false}
        />
      )}
    </aside>
  );
}

function shortenPath(p: string): string {
  const home = "/home/";
  if (!p.startsWith(home)) return p;
  const rest = p.slice(home.length);
  const slash = rest.indexOf("/");
  return slash === -1 ? "~" : `~/${rest.slice(slash + 1)}`;
}
