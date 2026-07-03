// New-channel modal — the definitive nexus channel-create UX (Earl). Built on
// the Lens ModalDialog primitive (DRY), matching + exceeding the webui's
// NewThreadDialog: channel name + toggleable member pills (WITH harness marks,
// which the webui lacks) + Create. Members are the live bus members.
import { useMemo, useState } from "react";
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

  const toggle = (agentName: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(agentName)) next.delete(agentName);
      else next.add(agentName);
      return next;
    });
  };

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!clean || creating) return;
    setCreating(true);
    setError(null);
    try {
      await ui.createThread(clean, [...selected]);
      reset();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setCreating(false);
    }
  };

  if (!open) return null;

  return (
    <ModalDialog
      title="New channel"
      onClose={() => {
        reset();
        onClose();
      }}
      closeOnOverlayMouseDown
      panelClassName="nx-modal"
      formProps={{ onSubmit: submit }}
      footer={
        <div className="nx-modal-actions">
          <button
            type="button"
            className="nx-ghostbtn"
            onClick={() => {
              reset();
              onClose();
            }}
          >
            Cancel
          </button>
          <button
            type="submit"
            className="nx-send"
            disabled={!clean || creating}
          >
            {creating ? "Creating…" : "Create channel"}
          </button>
        </div>
      }
    >
      <label className="nx-modal-label" htmlFor="nx-new-channel-name">
        Channel name
      </label>
      <div className="nx-modal-name">
        <span className="nx-hash">#</span>
        <input
          id="nx-new-channel-name"
          autoFocus
          value={name}
          onChange={(event) => setName(event.target.value)}
          placeholder="e.g. backend"
        />
      </div>

      {candidates.length > 0 ? (
        <>
          <span className="nx-modal-label">
            Add members <span className="nx-modal-optional">(optional)</span>
          </span>
          <div className="nx-modal-members">
            {candidates.map((member) => {
              const on = selected.has(member.name);
              return (
                <button
                  type="button"
                  key={member.agentId}
                  className="nx-member-pill"
                  data-on={on}
                  aria-pressed={on}
                  onClick={() => toggle(member.name)}
                >
                  <HarnessMark kind={member.agent} />
                  <span className="nx-member-pill-name">{member.name}</span>
                  <Presence on={member.presence === "online"} />
                </button>
              );
            })}
          </div>
        </>
      ) : null}

      {error ? <div className="nx-modal-error">{error}</div> : null}
    </ModalDialog>
  );
}
