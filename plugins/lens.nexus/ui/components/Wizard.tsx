// First-boot wizard: name + password = the bus identity. Fires when the
// plugin holds no stored identity. Completing it LOGS IN (register-or-login):
// the returned session cookie is the human Principal that attributed posts AND
// session prompt-inject require. Name prefills from the single registered
// human on the bus so it matches existing identity.
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { bindModalEscapeDismissal } from "@/ui/workbench/overlays/escapeCoordinator";
import type { NexusUi } from "../runtime";
import { useNexusSnapshot } from "../hooks";
import { HarnessBadge } from "../shared";

export function Wizard({ ui, onDismiss }: { ui: NexusUi; onDismiss?: () => void }) {
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const trimmed = name.trim();
  // Re-runs as members load: prefill the name from the bus (single registered
  // human) so login binds to the same identity, not a divergent one.
  const snapshot = useNexusSnapshot(ui.store);
  useEffect(() => {
    const suggested = ui.suggestedIdentityName();
    if (suggested) setName((current) => current || suggested);
  }, [ui, snapshot.members]);

  const onDismissRef = useRef(onDismiss);
  onDismissRef.current = onDismiss;
  const dismissible = Boolean(onDismiss);

  // Escape = the same exit as the [x], seated in the shared Escape coordinator
  // ahead of floating workbench windows and below host-managed overlays,
  // preserving IME composition and standalone dismissal.
  useEffect(() => {
    if (!dismissible) return;
    return bindModalEscapeDismissal(() => onDismissRef.current?.());
  }, [dismissible]);

  const complete = async () => {
    if (!trimmed || !password || saving) return;
    setSaving(true);
    setError(null);
    try {
      const failure = await ui.completeFirstBoot(trimmed, password);
      if (failure) setError(failure);
    } finally {
      setSaving(false);
    }
  };

  if (typeof document === "undefined") return null;

  // Portaled to <body> (same as NewChannelModal): rendered inline, the fixed
  // backdrop is trapped inside the main tile's stacking context (the view
  // enter animation transforms it), so the right rail paints OVER the dialog
  // and their text visually interleaves. The [x] is the escape hatch — the
  // modal may lock the app while shown, but the user can always exit; nexus
  // simply stays signed out for the run (Owner, 2026-07-05).
  return createPortal(
    <div className="nx-wizard-backdrop" role="dialog" aria-label="Nexus first boot">
      <div className="nx-wizard">
        {onDismiss ? (
          <button
            type="button"
            className="nx-wizard-close"
            aria-label="Dismiss sign-in"
            title="Dismiss — nexus stays signed out"
            onClick={onDismiss}
          >
            ×
          </button>
        ) : null}
        <div className="nx-wizard-step">First boot · step 1 of 1</div>
        <h2>Welcome to Nexus</h2>
        <p className="nx-wizard-sub">
          Sign in to the bus. Your name is how every agent and teammate sees
          you; the password secures this identity (first sign-in registers it).
        </p>
        <label className="nx-wizard-label" htmlFor="nx-wizard-name">
          Your name
        </label>
        <input
          id="nx-wizard-name"
          value={name}
          autoFocus
          onChange={(event) => setName(event.target.value)}
        />
        <label className="nx-wizard-label" htmlFor="nx-wizard-password">
          Password
        </label>
        <input
          id="nx-wizard-password"
          type="password"
          value={password}
          onChange={(event) => setPassword(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") void complete();
          }}
        />
        <div className="nx-wizard-preview">
          You'll appear as <HarnessBadge kind="human" /> <b>{trimmed || "…"}</b>
          <span className="nx-lane-tag">operator</span>
        </div>
        {error ? <div className="nx-wizard-error">{error}</div> : null}
        <div className="nx-wizard-bar">
          <span className="nx-wizard-note">You can change this later in Admin.</span>
          <button
            type="button"
            className="nx-send"
            disabled={!trimmed || !password || saving}
            onClick={() => void complete()}
          >
            {saving ? "Signing in…" : "Continue"}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
