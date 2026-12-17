import { useEffect, useRef, useState } from "react";
import { Check, Undo2 } from "lucide-react";
import { humanErrorMessage } from "@/lib/humanErrors";
import type { ActionDecision, ActionDecisionWriteResult } from "@/runtime/types/projects";
import { useProjectCommentDelivery } from "@/stores/extensions/commentDelivery";
import { useDecisionWriter } from "@/stores/extensions/extensionRuntime";
import { useDecisionOutcomeSender, type OutcomeResult } from "@/ui/features/comments/useDecisionOutcomeSender";
import { onReferenceDataResetForTests, readReferenceData, refreshReferenceData } from "./referenceData";
import { aliasKey, type AliasTarget } from "./referenceLoaders";
import "./decisionPeekOptions.css";

type OutcomeStatus =
  | { kind: "sending"; recipientLabel: string }
  | { kind: "sent"; recipientLabel: string }
  | { kind: "unreachable"; message: string }
  | { kind: "failed"; message: string; retry: () => Promise<OutcomeResult> };

type OutcomeEntry = {
  status: OutcomeStatus;
  inFlight: Promise<OutcomeResult> | null;
};

const MAX_OUTCOME_ENTRIES = 64;
const outcomeEntries = new Map<string, OutcomeEntry>();
const outcomeListeners = new Map<string, Set<() => void>>();

onReferenceDataResetForTests(() => {
  outcomeEntries.clear();
  outcomeListeners.clear();
});

function outcomeEntryKey(refKey: string, decisionId: string, revision: number): string {
  return `${refKey}\u0000${decisionId}\u0000${revision}`;
}

function notifyOutcomeListeners(entryKey: string): void {
  const listeners = outcomeListeners.get(entryKey);
  if (!listeners) return;
  for (const listener of [...listeners]) listener();
}

function setOutcomeEntry(entryKey: string, entry: OutcomeEntry): void {
  outcomeEntries.delete(entryKey);
  outcomeEntries.set(entryKey, entry);
  while (outcomeEntries.size > MAX_OUTCOME_ENTRIES) {
    const oldest = outcomeEntries.keys().next().value;
    if (oldest !== undefined) outcomeEntries.delete(oldest);
    else break;
  }
  notifyOutcomeListeners(entryKey);
}

function useOutcomeStatus(entryKey: string): OutcomeEntry | null {
  const [, setTick] = useState(0);
  useEffect(() => {
    let set = outcomeListeners.get(entryKey);
    if (!set) {
      set = new Set();
      outcomeListeners.set(entryKey, set);
    }
    const bump = () => setTick((t) => t + 1);
    set.add(bump);
    return () => {
      const current = outcomeListeners.get(entryKey);
      if (!current) return;
      current.delete(bump);
      if (current.size === 0) outcomeListeners.delete(entryKey);
    };
  }, [entryKey]);
  return outcomeEntries.get(entryKey) ?? null;
}

type CapturedOutcome = {
  notify: (revision: number, expected?: { recipientKey: string | null }) => Promise<OutcomeResult>;
  recipientLabel: string | null;
  recipientKey: string | null;
  unreachableReason: string | null;
};

function runOutcomeDelivery(
  refKey: string,
  decisionRef: string,
  decisionId: string,
  revision: number,
  captured: CapturedOutcome,
): Promise<OutcomeResult> {
  if (refKey !== aliasKey(decisionRef)) {
    return Promise.resolve({ ok: false, message: "The runtime changed before delivery." });
  }
  const entryKey = outcomeEntryKey(refKey, decisionId, revision);
  const existing = outcomeEntries.get(entryKey);
  if (existing?.inFlight) return existing.inFlight;
  if (existing?.status.kind === "sent") return Promise.resolve({ ok: true });

  const label = captured.recipientLabel;
  if (!label) {
    if (captured.unreachableReason) {
      setOutcomeEntry(entryKey, {
        status: { kind: "unreachable", message: captured.unreachableReason },
        inFlight: null,
      });
    }
    return Promise.resolve({ ok: true });
  }

  const execute = (): Promise<OutcomeResult> => {
    if (refKey !== aliasKey(decisionRef)) {
      return Promise.resolve({ ok: false, message: "The runtime changed before delivery." });
    }
    const current = outcomeEntries.get(entryKey);
    if (current?.inFlight) return current.inFlight;
    if (current?.status.kind === "sent") return Promise.resolve({ ok: true });

    const promise = (async (): Promise<OutcomeResult> => {
      let result: OutcomeResult;
      try {
        result = await captured.notify(revision, { recipientKey: captured.recipientKey });
      } catch (err) {
        result = {
          ok: false,
          message: humanErrorMessage(err, "Notification unavailable"),
        };
      }
      if (result.ok) {
        setOutcomeEntry(entryKey, {
          status: { kind: "sent", recipientLabel: label },
          inFlight: null,
        });
      } else {
        setOutcomeEntry(entryKey, {
          status: {
            kind: "failed",
            message: humanErrorMessage(result.message, "Notification could not be delivered yet."),
            retry: execute,
          },
          inFlight: null,
        });
      }
      return result;
    })();

    setOutcomeEntry(entryKey, {
      status: { kind: "sending", recipientLabel: label },
      inFlight: promise,
    });
    return promise;
  };

  return execute();
}

function useDecisionMutation(decision: ActionDecision) {
  const writer = useDecisionWriter();
  const key = aliasKey(decision.ref);
  const running = useRef(false);
  const mounted = useRef(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  async function record(
    send: () => Promise<ActionDecisionWriteResult>,
    capturedOutcome?: CapturedOutcome | null,
  ) {
    const shown = readReferenceData<AliasTarget>(key);
    if (running.current || key !== aliasKey(decision.ref) || shown?.status !== "ready" ||
        shown.data.kind !== "decision" || shown.data.decision !== decision) return;
    running.current = true;
    if (mounted.current) {
      setBusy(true);
      setError("");
    }
    let confirmed: AliasTarget | undefined;
    let deliverRevision: number | null = null;
    try {
      const result = await send();
      if (key !== aliasKey(decision.ref)) return;
      const row = result.decision;
      const current = readReferenceData<AliasTarget>(key);
      const latest = current?.status === "ready" && current.data.kind === "decision"
        ? current.data.decision.revision : decision.revision;
      if (row.id === decision.id && row.ref === decision.ref && row.revision >= latest) {
        confirmed = {kind: "decision", decision: row};
      }
      if (result.status === "conflict") {
        if (mounted.current) setError("This decision changed. Showing its latest answer.");
      } else if (result.status === "ok" && row.id === decision.id && row.ref === decision.ref && capturedOutcome) {
        deliverRevision = row.revision;
      }
    } catch (err) {
      if (mounted.current) setError(humanErrorMessage(err, "Could not record the change."));
    } finally {
      // The backend also emits action_items.changed. The exact re-read covers
      // conflicts (no event), lost acknowledgements and chip-only hosts.
      if (key === aliasKey(decision.ref)) refreshReferenceData(key, confirmed);
      running.current = false;
      if (mounted.current) setBusy(false);
    }

    // Deliver the C43 outcome only after a confirmed answer on the same runtime visit.
    // Runs even if the peek card closed while the answer write was in flight.
    if (deliverRevision !== null && capturedOutcome && key === aliasKey(decision.ref)) {
      await runOutcomeDelivery(key, decision.ref, decision.id, deliverRevision, capturedOutcome);
    }
  }
  return { writer, record, busy, error, key };
}

/** The choices belong to this revision of the decision. Only its stored answer is checked. */
export function DecisionPeekOptions({ decision }: { decision: ActionDecision }) {
  const { writer, record, busy, error, key } = useDecisionMutation(decision);
  const delivery = useProjectCommentDelivery({
    projectId: decision.project_id ?? null,
    decisionAsker: decision.asker ?? null,
  });
  const outcome = useDecisionOutcomeSender(
    { id: decision.id, projectId: decision.project_id ?? null, asker: decision.asker ?? null },
    delivery,
  );
  const entryKey = outcomeEntryKey(key, decision.id, decision.revision);
  const outcomeEntry = useOutcomeStatus(entryKey);

  if (decision.state === "withdrawn") return null;
  const decided = decision.state === "decided";
  const stored = decided ? decision.answer : null;
  const activeOutcome = decided ? outcomeEntry?.status ?? null : null;

  return (
    <div className="lens-peek-options" role="group" aria-label={`Options for ${decision.ref}`} aria-busy={busy}>
      {decision.options.map(option => {
        const selected = stored?.option_key === option.key;
        return (
          <button className="lens-peek-option" data-peek-initial key={option.key} type="button" aria-pressed={selected}
            disabled={!writer || busy || decided}
            onClick={() => {
              if (!writer) return;
              const captured: CapturedOutcome = {
                notify: outcome.notify,
                recipientLabel: outcome.recipientLabel,
                recipientKey: outcome.recipientKey,
                unreachableReason: outcome.unreachableReason,
              };
              void record(
                () => writer.answer(decision.id, decision.revision, {
                  via: "change", option_key: option.key,
                }),
                captured,
              );
            }}>
            <span className="lens-peek-option-key">{option.key.toUpperCase()}</span>
            <span>{option.label}{option.description && <small>{option.description}</small>}</span>
            {selected && <Check size={16} aria-hidden="true" />}
          </button>
        );
      })}
      {stored?.text && <p className="lens-peek-recorded-answer"><Check size={16} aria-hidden="true" />{stored.text}</p>}
      {activeOutcome?.kind === "sending" && (
        <p role="status" className="lens-peek-outcome-status">Notifying {activeOutcome.recipientLabel}…</p>
      )}
      {activeOutcome?.kind === "sent" && (
        <p role="status" className="lens-peek-outcome-status">Sent to {activeOutcome.recipientLabel}.</p>
      )}
      {activeOutcome?.kind === "unreachable" && (
        <p role="status" className="lens-peek-outcome-status">Recorded. Not sent: {activeOutcome.message}</p>
      )}
      {activeOutcome?.kind === "failed" && (
        <div role="alert" className="lens-peek-write-error lens-peek-outcome-error">
          <span>Recorded, not sent: {activeOutcome.message}</span>
          <button
            type="button"
            className="lens-peek-retry"
            disabled={Boolean(outcomeEntry?.inFlight)}
            onClick={() => void activeOutcome.retry()}
          >
            Retry notification
          </button>
        </div>
      )}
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
