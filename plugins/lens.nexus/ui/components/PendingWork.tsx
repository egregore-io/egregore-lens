import { useEffect, useState } from "react";
import { createNexusSessionModelProfile, LOADING_MODEL } from "../chatContract";
import type { FirstModel } from "../harnessModels";
import type { HarnessModel } from "../model";
import { EMPTY_SESSION_MODEL_SNAPSHOT as empty } from "../sessionModelState";

// Keep the model seat without claiming a model or enabling writes by name.
export function pendingModelFor(program?: string) {
  return createNexusSessionModelProfile({
    snapshot: empty, runtimeSnapshot: null, fallbackProgram: program,
    readSnapshot: () => empty, refreshCatalog: async () => empty, setDesired: () => false,
  });
}

export const pendingModel = pendingModelFor(LOADING_MODEL);

/** The model the chat was started on, until one is chosen for the next message.
 * Without a list from Nexus it stands there all the same, claims no model and says why. */
export function openingModelFor(
  program: string, started: FirstModel | null | undefined, next: HarnessModel | undefined, choose: (model: HarnessModel) => void,
  /** The start was refused: what is chosen now is what the message goes to. */
  refused = false,
  /** Why there is no list. */
  why = "",
): ReturnType<typeof pendingModelFor> {
  const base = pendingModelFor(program);
  const offered = started?.list.models.filter(model => !model.requiresSignIn) ?? [];
  if (!started || !offered.length) return {
    ...base, presentation: { label: "Default model", title: `Default model. ${why}`.trim(), readOnly: true, readOnlyReason: why, explains: true },
  };
  const shown = next ?? started.current;
  const modelGroups = offered.map(({ id, name }) => ({ provider: id, available: true, models: [{ id, label: name, model: id }] }));
  return {
    ...base, modelGroups, listModelGroups: async () => modelGroups,
    presentation: {
      label: shown?.name ?? "Default model", readOnly: false,
      title: next ? `Selected ${next.name} for the next message.`
        : refused ? `${shown?.name ?? program}. Click to choose another model.` : `This answer comes from ${shown?.name ?? program}. Click to choose a model for the next message.`,
      ...(!next && started.effort && { effortLabel: started.effort }),
    },
    activeModel: started.current && { provider: started.current.id, reasoningEffort: "auto" },
    desiredModel: next ? { provider: next.id, reasoningEffort: "auto" } : null,
    setModel(selection) {
      const model = offered.find(row => row.id === selection.provider);
      if (model) choose(model);
    },
  };
}

// Show the usual working cue without asserting a native turn or offering Stop.
export function PendingWork({ startedAt }: { startedAt?: number }) {
  const [mountedAt] = useState(Date.now);
  const deadline = (startedAt ?? mountedAt) + 20_000;
  const [slow, setSlow] = useState(() => Date.now() >= deadline);
  useEffect(() => {
    const remaining = deadline - Date.now();
    setSlow(remaining <= 0);
    if (remaining <= 0) return;
    const timer = window.setTimeout(() => setSlow(true), remaining);
    return () => window.clearTimeout(timer);
  }, [deadline]);
  return <div className="lens-composer-auxbar-primary lens-composer-auxbar-working u-row u-gap-2" role="status">
    <span className="lens-aux-working-dot" aria-hidden="true" />
    <span className="lens-composer-auxbar-label">{slow ? "Still working on it" : "Working"}</span>
  </div>;
}
