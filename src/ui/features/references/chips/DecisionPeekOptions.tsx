import { useRef, useState } from "react";
import { Check, Undo2 } from "lucide-react";
import type { ActionDecision, ActionDecisionWriteResult } from "@/runtime/types/projects";
import { useDecisionWriter } from "@/stores/extensions/extensionRuntime";
import { refreshReferenceData } from "./referenceData";
import { aliasKey } from "./referenceLoaders";
import "./decisionPeekOptions.css";

function useDecisionMutation(decision: ActionDecision) {
  const writer = useDecisionWriter();
  const running = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function record(send: () => Promise<ActionDecisionWriteResult>) {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setError("");
    try {
      const result = await send();
      if (result.status === "conflict") setError("This decision changed. Showing its latest answer.");
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : "Could not record the change.");
    } finally {
      // The backend also emits action_items.changed. The exact re-read covers
      // conflicts (no event), lost acknowledgements and chip-only hosts.
      refreshReferenceData(aliasKey(decision.ref));
      running.current = false;
      setBusy(false);
    }
  }
  return { writer, record, busy, error };
}

/** The choices belong to this revision of the decision. Only its stored answer is checked. */
export function DecisionPeekOptions({ decision }: { decision: ActionDecision }) {
  const { writer, record, busy, error } = useDecisionMutation(decision);
  if (decision.state === "withdrawn") return null;
  const decided = decision.state === "decided";
  const stored = decided ? decision.answer : null;
  return (
    <div className="lens-peek-options" role="group" aria-label={`Options for ${decision.ref}`} aria-busy={busy}>
      {decision.options.map(option => {
        const selected = stored?.option_key === option.key;
        return (
          <button className="lens-peek-option" data-peek-initial key={option.key} type="button" aria-pressed={selected}
            disabled={!writer || busy || decided}
            onClick={() => writer && void record(() => writer.answer(decision.id, decision.revision, {
              via: "change", option_key: option.key,
            }))}>
            <span className="lens-peek-option-key">{option.key.toUpperCase()}</span>
            <span>{option.label}</span>
            {selected && <Check size={14} aria-hidden="true" />}
          </button>
        );
      })}
      {stored?.text && <p className="lens-peek-recorded-answer"><Check size={14} aria-hidden="true" />{stored.text}</p>}
      {error && <p role="alert" className="lens-peek-write-error">{error}</p>}
    </div>
  );
}

/** Reopening clears the current answer while keeping the decision's history. */
export function DecisionReopen({ decision }: { decision: ActionDecision }) {
  const { writer, record, busy, error } = useDecisionMutation(decision);
  if (decision.state !== "decided" || !writer) return null;
  return (
    <>
      {error && <span role="alert" className="lens-peek-write-error">{error}</span>}
      <button type="button" className="lens-peek-action" title="Reopen the decision" aria-label="Reopen the decision"
        disabled={busy} onClick={() => void record(() => writer.reopen(decision.id, decision.revision))}>
        <Undo2 aria-hidden="true" />
      </button>
    </>
  );
}
