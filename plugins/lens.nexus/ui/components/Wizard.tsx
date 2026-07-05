// First-boot wizard: name + password = the bus identity. Fires when the
// plugin holds no stored identity. Completing it LOGS IN (register-or-login):
// the returned session cookie is the human Principal that attributed posts AND
// session prompt-inject require. Name prefills from the single registered
// human on the bus so it matches existing identity.
import { useEffect, useState } from "react";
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

  // Rendered INLINE, backdrop absolute — the lock scopes to the nexus
  // surface only. The old <body> portal with a fixed backdrop held the whole
  // app hostage while signed out (Earl, 2026-07-05): sign-in gates NEXUS,
  // not Lens. The [x] dismisses for this app run.
  return (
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
    </div>
  );
}
