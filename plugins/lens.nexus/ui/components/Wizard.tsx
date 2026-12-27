// First-boot wizard: name + password = the bus identity. Fires when the
// plugin holds no stored identity. Completing it LOGS IN (register-or-login):
// the returned session cookie is the human Principal that attributed posts AND
// session prompt-inject require. Name prefills from the single registered
// human on the bus so it matches existing identity.
import "./nexusAccess.css";
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Fingerprint } from "lucide-react";
import { Button, Input } from "@/ui/design/primitives/controls";
import { ModalDialog } from "@/ui/design/patterns/frames";
import type { NexusUi } from "../runtime";
import { useNexusSnapshot } from "../hooks";
import { ListRow } from "./kit";

export function Wizard({
  ui,
  onDismiss,
  onSetUpPasskey,
}: {
  ui: NexusUi;
  onDismiss?: () => void;
  /** Open Create your passkey (setup's "Set up a passkey" row). */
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

  // Portaled to <body>: inside the main tile, whose way in moves it, the right rail would lie over the
  // window. Cancel is the way out; Nexus then stays signed out for the run.
  return createPortal(
    <ModalDialog
      title="Welcome to Nexus"
      note="Your name is how agents and teammates see you. Your first sign-in registers your identity."
      onClose={onDismiss}
      bodyClassName="nx-dialog-form"
      panelProps={{ "data-testid": "nexus-setup" }}
      footer={<>
        {onDismiss ? (
          <Button variant="outline" title="Nexus stays signed out" onClick={onDismiss}>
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
      </>}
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
    </ModalDialog>,
    document.body,
  );
}
