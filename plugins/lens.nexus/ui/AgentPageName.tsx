/** The agent's name on its page, and the one place there to change it. */
import { useState } from "react";
import { Pencil } from "lucide-react";
import { Input } from "@/ui/design/primitives/controls";
import { humanErrorMessage } from "@/lib/humanErrors";
import { agentRenameSource } from "./components/AgentContextMenu";
import { isRemoteMember, type NexusMember } from "./model";
import type { NexusUi } from "./runtime";

export function AgentPageName({ ui, member, shown, offline }: { ui: NexusUi; member: NexusMember; shown: string; offline: boolean }) {
  const [draft, setDraft] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const can = !offline && !isRemoteMember(member) && Boolean(member.agentId) && typeof ui.renameAgent === "function";
  const close = () => {
    setDraft(null);
    setError(null);
  };
  const save = async () => {
    const next = draft?.trim();
    if (busy || !next) return;
    if (next === member.name) return close();
    setBusy(true);
    setError(null);
    try {
      await ui.renameAgent(agentRenameSource(member), member.name, next);
      close();
    } catch (cause) {
      setError(humanErrorMessage(cause, "The name was not changed. Try again."));
    } finally {
      setBusy(false);
    }
  };
  if (draft === null) return (
    <h1 className="nx-ap-name">
      {shown}
      {can ? (
        <button type="button" className="nx-ap-rename" aria-label={`Rename ${shown}`} title="Rename" onClick={() => setDraft(member.name)}>
          <Pencil size={14} aria-hidden="true" />
        </button>
      ) : null}
    </h1>
  );
  return (
    <form className="nx-ap-naming" onSubmit={(event) => { event.preventDefault(); void save(); }}>
      <Input autoFocus aria-label="Display name" value={draft} maxLength={64} disabled={busy}
        onChange={(event) => setDraft(event.currentTarget.value)}
        onKeyDown={(event) => { if (event.key === "Escape") { event.stopPropagation(); close(); } }} />
      <div className="nx-ap-actions">
        <button type="submit" className="nx-ap-btn nx-ap-btn-key" disabled={busy || !can || !draft.trim()}>{busy ? "Saving…" : "Save"}</button>
        <button type="button" className="nx-ap-btn" disabled={busy} onClick={close}>Cancel</button>
      </div>
      {error ? <p className="nx-ap-feedback" data-tone="error" role="alert">{error}</p> : null}
    </form>
  );
}
