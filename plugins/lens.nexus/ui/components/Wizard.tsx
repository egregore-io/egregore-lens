// First-boot wizard: name + password = the bus identity. Fires when the
// plugin holds no stored identity. Completing it LOGS IN (register-or-login):
// the returned session cookie is the human Principal that attributed posts AND
// session prompt-inject require. Name prefills from the single registered
// human on the bus so it matches existing identity.
import "./nexusAccess.css";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Fingerprint, Orbit } from "lucide-react";
import { Button, Input } from "@/ui/design/primitives/controls";
import { bindModalEscapeDismissal } from "@/ui/workbench/overlays/escapeCoordinator";
import type { NexusUi } from "../runtime";
import { useNexusSnapshot } from "../hooks";
import { ListRow } from "./kit";
import { CenteredStepPanel } from "./access/AccessKit";

export function Wizard({
  ui,
  onDismiss,
  onSetUpPasskey,
}: {
  ui: NexusUi;
  onDismiss?: () => void;
  /** Open Create your passkey (v5 setup's "Set up a passkey" row). */
  onSetUpPasskey?: () => void;
}) {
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
  // Portaled to <body> (same as NewChannelModal): rendered inline, the fixed
  // backdrop is trapped inside the main tile's stacking context (the view
  // enter animation transforms it), so the right rail paints OVER the dialog
  // and their text visually interleaves. Cancel is the escape hatch — the
  // modal may lock the app while shown, but the user can always exit; nexus
  // simply stays signed out for the run (Owner, 2026-07-05).
  return createPortal(
    <div className="nx-wizard-backdrop" role="dialog" aria-label="Nexus first boot">
      <div className="nx-dash nx-home nx-page nx-wizard-page" data-width="narrow">
        <CenteredStepPanel
          testId="nexus-setup"
          icon={<Orbit size={25} />}
          title="Welcome to Nexus"
          note="Your name is how agents and teammates see you. Your first sign-in registers your identity."
          footer={
            <>
              {onDismiss ? (
                <Button variant="default" title="Nexus stays signed out" onClick={onDismiss}>
                  Cancel
                </Button>
              ) : null}
              <Button
                variant="primary"
                disabled={!trimmed || !password || saving}
                onClick={() => void complete()}
              >
                {saving ? "Signing in…" : "Continue"}
              </Button>
            </>
          }
        >
          <label className="nx-ax-field">
            Your name
            <Input
              value={name}
              autoFocus
              onChange={(event) => setName(event.target.value)}
            />
          </label>
          <label className="nx-ax-field">
            Password
            <Input
              type="password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") void complete();
              }}
            />
          </label>
          {error ? (
            <p className="nx-ax-err" role="alert">
              {error}
            </p>
          ) : null}
          {onSetUpPasskey ? (
            <ListRow
              testId="nexus-setup-passkey"
              leading={<Fingerprint size={18} aria-hidden="true" />}
              title="Set up a passkey"
              subtitle="Pair a phone or browser later"
              chevron
              onClick={onSetUpPasskey}
            />
          ) : null}
        </CenteredStepPanel>
      </div>
    </div>,
    document.body,
  );
}
