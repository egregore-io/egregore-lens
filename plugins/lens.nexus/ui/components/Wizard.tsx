// First-boot wizard: one step, the user's NAME = their bus identity. Fires
// only when the plugin holds no stored operator identity; completing it
// stores the identity and (once the gateway is up) registers it — the
// seeding point for the operator→Principal acts-as mapping.
import { useState } from "react";
import type { NexusUi } from "../runtime";
import { HarnessBadge } from "../shared";

export function Wizard({ ui }: { ui: NexusUi }) {
  const [name, setName] = useState("");
  const [saving, setSaving] = useState(false);
  const trimmed = name.trim();

  const complete = async () => {
    if (!trimmed || saving) return;
    setSaving(true);
    try {
      await ui.completeFirstBoot(trimmed);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="nx-wizard-backdrop" role="dialog" aria-label="Nexus first boot">
      <div className="nx-wizard">
        <div className="nx-wizard-step">First boot · step 1 of 1</div>
        <h2>Welcome to Nexus</h2>
        <p className="nx-wizard-sub">
          Set your name: this is your identity on the bus. It is how every
          agent and teammate sees you in threads and member lists.
        </p>
        <label className="nx-wizard-label" htmlFor="nx-wizard-name">
          Your name
        </label>
        <input
          id="nx-wizard-name"
          value={name}
          autoFocus
          onChange={(event) => setName(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") void complete();
          }}
        />
        <div className="nx-wizard-preview">
          You'll appear as <HarnessBadge kind="human" /> <b>{trimmed || "…"}</b>
          <span className="nx-lane-tag">operator</span>
        </div>
        <div className="nx-wizard-bar">
          <span className="nx-wizard-note">You can change this later in Admin.</span>
          <button
            type="button"
            className="nx-send"
            disabled={!trimmed || saving}
            onClick={() => void complete()}
          >
            Continue
          </button>
        </div>
      </div>
    </div>
  );
}
