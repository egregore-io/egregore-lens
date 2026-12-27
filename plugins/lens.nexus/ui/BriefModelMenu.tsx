/** Choosing the model or how much an agent thinks, for exactly this session, with the same list as its message box. */
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { ProviderGroup } from "@/lib/types";
import { createNexusSessionModelProfile } from "./chatContract";
import { harnessLabel, remoteNodeOf, type NexusMember } from "./model";
import { normalizeGatewayUrl } from "./runtimeSnapshotState";
import type { NexusUi } from "./runtime";
import { useRuntimeSnapshot } from "./useRuntimeSnapshot";

type Offer = ProviderGroup["models"][number];

/** Stands only while its menu is open, so that a closed brief asks for nothing. */
export function BriefModelMenu({ ui, member, choose, onClose }: {
  ui: NexusUi;
  member: NexusMember;
  choose: "model" | "effort";
  onClose: () => void;
}) {
  const snapshot = ui.store.getSnapshot();
  const gatewayUrl = snapshot.status?.connected ? normalizeGatewayUrl(snapshot.status.gatewayUrl ?? "") : "";
  const { agentId, sessionId, name } = member;
  const node = remoteNodeOf(member);
  const authority = useMemo(
    () => (agentId && sessionId && gatewayUrl ? { agentId, sessionId, gatewayUrl, ...(node ? { node } : {}) } : undefined),
    [agentId, sessionId, gatewayUrl, node],
  );
  const runtime = useRuntimeSnapshot(
    ui.ctx,
    authority ? { gatewayUrl, agentId: authority.agentId, runtimeId: authority.sessionId } : undefined,
    snapshot.sourceEpoch,
  ) ?? null;
  const latestRuntime = useRef(runtime);
  latestRuntime.current = runtime;
  const models = useSyncExternalStore(ui.sessionModels.subscribe, () => ui.sessionModelSnapshot(name, authority));
  const profile = useMemo(
    () => createNexusSessionModelProfile({
      snapshot: models,
      runtimeSnapshot: runtime,
      readRuntimeSnapshot: () => latestRuntime.current,
      refreshCatalog: () => ui.refreshSessionModelCatalog(name, authority),
      readSnapshot: () => ui.sessionModelSnapshot(name, authority),
      setDesired: (selection) => ui.setDesiredSessionModel(name, selection, authority),
      dismissSelectionError: (id) => ui.dismissSelectionError(name, id, authority),
      configureNative: (choice, effort) => ui.configureSessionModel(name, choice, effort, authority, latestRuntime.current),
      configureOption: (offer, value) => ui.configureSessionOption(name, offer, value, authority, latestRuntime.current),
      programLabel: harnessLabel(member.agent ?? ""),
    }),
    [ui, name, member.agent, authority, models, runtime],
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [asked, setAsked] = useState(false);
  const reading = !profile.modelGroups && !asked;
  const read = useRef(profile.listModelGroups);
  read.current = profile.listModelGroups;
  const known = Boolean(authority && runtime);
  useEffect(() => {
    if (!known) return;
    let on = true;
    read.current?.()
      .catch((cause: unknown) => on && setError(cause instanceof Error ? cause.message : String(cause)))
      .finally(() => on && setAsked(true));
    return () => { on = false; };
  }, [known]);

  const run = async (change: () => unknown) => {
    setBusy(true);
    setError(null);
    try {
      await change();
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      setBusy(false);
    }
  };
  const locked = profile.presentation?.readOnly ? profile.presentation.readOnlyReason ?? "The model cannot be changed right now." : null;
  const effort = profile.modelOptions?.controls.find((control) => control.role === "reasoning");
  const offers: readonly Offer[] = profile.modelGroups?.flatMap((group) => group.models) ?? [];
  const current = profile.activeChoiceId ?? profile.activeModel?.provider;
  const items = choose === "model"
    ? offers.map((offer) => ({
        id: offer.id,
        label: offer.label,
        now: offer.id === current,
        pick: () => profile.setModel({
          provider: offer.id,
          reasoningEffort: profile.activeModel?.reasoningEffort ?? "auto",
          ...(offer.catalogOffer ? { catalogOffer: offer.catalogOffer } : {}),
        }),
      }))
    : effort?.choices.map((one) => ({ id: one.id, label: one.label, now: one.id === effort.current, pick: () => effort.select(one.id) })) ?? [];
  const why = error
    ?? (choose === "model" ? locked : effort?.disabledReason ?? (effort ? null : profile.modelOptions?.reasoningUnavailableReason))
    ?? (items.length ? null : reading ? "Reading what it offers…" : "It offers nothing to choose from.");
  return (
    <>
      {items.map((item) => (
        <button
          key={item.id}
          type="button"
          className="nx-brief-menu-item"
          data-active={item.now ? "true" : undefined}
          disabled={busy || item.now || (choose === "model" ? Boolean(locked) : Boolean(effort?.disabledReason))}
          onClick={() => void run(item.pick)}
        >
          {item.label}
          {item.now ? <small>now</small> : null}
        </button>
      ))}
      {why ? <p className="nx-brief-menu-note" role={error ? "alert" : "status"}>{why}</p> : null}
    </>
  );
}
