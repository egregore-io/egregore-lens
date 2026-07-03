// New-channel modal — built on the Lens ModalDialog primitive, portaled to
// document.body (escapes the rail DOM) and centered. DS-aligned (beatrice):
// Obsidian Void, monochrome chrome, hairline borders not shadows, white
// primary CTA with black text, member pills as restrained monochrome chips
// with mono harness marks + status dots. No cardy SaaS styling, no brand hue.
import { useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { ModalDialog } from "@/ui/design/patterns/frames";
import type { NexusUi } from "../runtime";
import { visibleMembers } from "../model";
import { HarnessMark, Presence } from "../shared";

export function NewChannelModal({
  ui,
  open,
  onClose,
  members,
}: {
  ui: NexusUi;
  open: boolean;
  onClose: () => void;
  members: ReturnType<typeof visibleMembers>;
}) {
  const [name, setName] = useState("");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const clean = name.trim().replace(/^#+\s*/, "");

  const candidates = useMemo(
    () => [...members].sort((a, b) => a.name.localeCompare(b.name)),
    [members],
  );

  const reset = () => {
    setName("");
    setSelected(new Set());
    setError(null);
    setCreating(false);
  };
  const close = () => {
    reset();
    onClose();
  };

  const toggle = (agentName: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(agentName)) next.delete(agentName);
      else next.add(agentName);
      return next;
    });

  const doCreate = async () => {
    if (!clean || creating) return;
    setCreating(true);
    setError(null);
    try {
      await ui.createThread(clean, [...selected]);
      close();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setCreating(false);
    }
  };
  const onFormSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    void doCreate();
  };

  if (!open || typeof document === "undefined") return null;

  return createPortal(
    <ModalDialog
      title="New channel"
      onClose={close}
      closeOnOverlayMouseDown
      overlayClassName="nx-modal-overlay"
      panelClassName="nx-modal-panel"
      titlebarClassName="nx-modal-titlebar"
      formProps={{ onSubmit: onFormSubmit }}
      footer={
        <div className="nx-modal-actions">
          <button type="button" className="nx-btn nx-btn-ghost" onClick={close}>
            Cancel
          </button>
          {/* type="button" (not submit) so projects.css's layered-!important
              `.lens-modal-panel button[type=submit]` rule never matches it —
              our DS white primary wins cleanly. Enter still submits via the
              form's onSubmit. */}
          <button
            type="button"
            className="nx-btn nx-btn-primary"
            disabled={!clean || creating}
            onClick={() => void doCreate()}
          >
            {creating ? "Creating…" : "Create channel"}
          </button>
        </div>
      }
    >
      <label className="nx-field-label" htmlFor="nx-new-channel-name">
        Channel name
      </label>
      <div className="nx-input">
        <span className="nx-input-prefix">#</span>
        <input
          id="nx-new-channel-name"
          className="nx-input-field"
          autoFocus
          value={name}
          onChange={(event) => setName(event.target.value)}
          placeholder="e.g. backend"
        />
      </div>

      {members.length > 0 ? (
        <>
          <span className="nx-field-label">
            Add members <span className="nx-field-optional">optional</span>
            {selected.size > 0 ? (
              <span className="nx-field-count">{selected.size} selected</span>
            ) : null}
          </span>
          {/* A scannable LIST of people, one row each — click a row to add or
              remove. Not a pill blob (Earl). */}
          <div className="nx-people-list" role="listbox" aria-label="People">
            {candidates.map((member) => {
              const on = selected.has(member.name);
              return (
                <button
                  type="button"
                  key={member.agentId}
                  className="nx-person-row"
                  data-on={on}
                  role="option"
                  aria-selected={on}
                  onClick={() => toggle(member.name)}
                >
                  <HarnessMark kind={member.agent} />
                  <span className="nx-person-name">{member.name}</span>
                  <Presence on={member.presence === "online"} />
                  <span className="nx-person-action">{on ? "Added" : "Add"}</span>
                </button>
              );
            })}
          </div>
        </>
      ) : null}

      {error ? <div className="nx-modal-error">{error}</div> : null}
    </ModalDialog>,
    document.body,
  );
}
