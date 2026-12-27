/**
 * Thin page hook for the redesigned Harness page.
 *
 * Reads facts exclusively from shared per-kind stores (`NexusStore`,
 * `HarnessInventoryStore`, `AgentRamStore`, `AgentAccountStore`,
 * `AgentActivityStore`), keeps only ephemeral section/UI state locally, and
 * returns `{ state, commands }` with data and commands strictly separated.
 * Zero timers, zero polling, zero direct backend invokes in components.
 */

import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from "react";
import { getAgentAccountStore } from "./agentAccountStore";
import {
  getAgentActivityStore,
  type AgentActivityEntrySnapshot,
} from "./agentActivityStore";
import { useAgentRamFact } from "./agentRamStore";
import {
  useHarnessAvailabilityFact,
  useHarnessModelsFact,
} from "./harnessInventoryStore";
import {
  openAgentProfileFromHarness,
  openAgentsFromHarnessPage,
  openNewAgentForHarness,
  openProviderManagementFromHarness,
  refreshHarnessInventoryCommand,
  saveHarnessRamLimitsCommand,
  switchHarnessPage,
  type HarnessCommandResult,
} from "./harnessPageCommands";
import {
  selectHarnessPageModel,
  toLaunchableHarness,
  type HarnessPageModel,
  type HarnessSectionId,
} from "./harnessPageModel";
import { useNexusSnapshot } from "./hooks";
import { agentMembers, harnessKind, isRemoteMember, type HarnessKind } from "./model";
import type { NexusUi } from "./runtime";

export type UseHarnessPageOptions = Readonly<{
  ui: NexusUi;
  harness: HarnessKind;
  initialSection?: HarnessSectionId;
}>;

export type HarnessPageState = Readonly<{
  model: HarnessPageModel;
  savingRam: boolean;
  ramFeedback: Readonly<{ text: string; failed: boolean }>;
}>;

export type HarnessPageCommands = Readonly<{
  selectSection: (section: HarnessSectionId) => void;
  toggleShowAllAgents: () => void;
  switchHarness: (harness: HarnessKind) => void;
  openAgents: (filterToHarness?: boolean) => void;
  openNewAgent: () => void;
  openAgentProfile: (agentKey: string) => void;
  openProviderManagement: () => void;
  refreshInventory: () => void;
  saveRamLimits: (input: Readonly<{
    ownLimits: boolean;
    highGb: number;
    maxGb: number;
    agyCapGb?: number | null;
    agyGogc?: "50" | "100";
  }>) => Promise<HarnessCommandResult>;
}>;

const EMPTY_FEEDBACK = { text: "", failed: false } as const;

export function useHarnessPage(options: UseHarnessPageOptions): Readonly<{
  state: HarnessPageState;
  commands: HarnessPageCommands;
}> {
  const { ui, harness, initialSection = "start" } = options;
  const snapshot = useNexusSnapshot(ui.store);
  const offline = Boolean(snapshot.gatewayOffline);
  const launchableKind = toLaunchableHarness(harness);

  const availability = useHarnessAvailabilityFact(ui, { enabled: !offline });
  const models = useHarnessModelsFact(ui, launchableKind, {
    enabled: !offline && launchableKind !== null,
  });
  const ram = useAgentRamFact(ui, { enabled: !offline });

  // Shared AgentAccountStore subscription (reads accounts across all harnesses once)
  const accountStore = getAgentAccountStore(ui);
  const subscribeAccounts = useCallback(
    (onChange: () => void) =>
      offline ? () => {} : accountStore.subscribe(onChange),
    [accountStore, offline],
  );
  const getAccountsSnap = useCallback(
    () => accountStore.getSnapshot(),
    [accountStore],
  );
  const accounts = useSyncExternalStore(
    subscribeAccounts,
    getAccountsSnap,
    getAccountsSnap,
  );
  useEffect(() => {
    if (!offline) accountStore.ensureLoaded();
  }, [accountStore, offline]);

  // Shared AgentActivityStore subscription for local agents on this harness
  const localAgentIds = useMemo(() => {
    const ids = agentMembers(snapshot.members, snapshot.runtimes)
      .filter(
        (member) =>
          harnessKind(member.agent) === harness &&
          Boolean(member.agentId) &&
          !isRemoteMember(member),
      )
      .map((member) => member.agentId!);
    return [...new Set(ids)].sort();
  }, [snapshot.members, snapshot.runtimes, harness]);

  const localAgentKey = localAgentIds.join("\0");
  const activityStore = getAgentActivityStore(ui);
  const [activityTick, setActivityTick] = useState(0);

  useEffect(() => {
    if (offline || localAgentIds.length === 0) return;
    const unsubs = localAgentIds.map((agentId) =>
      activityStore.subscribe(agentId, () => setActivityTick((n) => n + 1)),
    );
    for (const agentId of localAgentIds) {
      activityStore.ensureLoaded(agentId);
    }
    return () => {
      for (const unsub of unsubs) unsub();
    };
    // `localAgentKey` captures exact sorted local agent IDs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activityStore, offline, localAgentKey]);

  const activityByAgentId = useMemo(() => {
    const map = new Map<string, AgentActivityEntrySnapshot>();
    for (const agentId of localAgentIds) {
      map.set(agentId, activityStore.getSnapshot(agentId));
    }
    return map;
    // Re-read snapshots when activityTick advances.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activityStore, localAgentKey, activityTick]);

  const [activeSection, setActiveSection] =
    useState<HarnessSectionId>(initialSection);
  const [showAllAgents, setShowAllAgents] = useState(false);
  const [savingRam, setSavingRam] = useState(false);
  const [ramFeedback, setRamFeedback] = useState<{
    text: string;
    failed: boolean;
  }>(EMPTY_FEEDBACK);

  useEffect(() => {
    setShowAllAgents(false);
    setRamFeedback(EMPTY_FEEDBACK);
  }, [harness]);

  const model = useMemo(
    () =>
      selectHarnessPageModel({
        harness,
        snapshot,
        availability,
        models,
        ram,
        accounts,
        activityByAgentId,
        activeSection,
        showAllAgents,
      }),
    [
      harness,
      snapshot,
      availability,
      models,
      ram,
      accounts,
      activityByAgentId,
      activeSection,
      showAllAgents,
    ],
  );

  const toggleShowAllAgents = useCallback(() => {
    setShowAllAgents((prev) => !prev);
  }, []);

  const switchHarness = useCallback(
    (next: HarnessKind) => switchHarnessPage(ui, next),
    [ui],
  );

  const openAgents = useCallback(
    (filterToHarness = false) =>
      openAgentsFromHarnessPage(ui, filterToHarness ? harness : undefined),
    [ui, harness],
  );

  const openNewAgent = useCallback(
    () => openNewAgentForHarness(ui, harness),
    [ui, harness],
  );

  const openAgentProfile = useCallback(
    (agentKey: string) => openAgentProfileFromHarness(ui, agentKey),
    [ui],
  );

  const openProviderManagement = useCallback(
    () => openProviderManagementFromHarness(ui),
    [ui],
  );

  const refreshInventory = useCallback(
    () => refreshHarnessInventoryCommand(ui, harness),
    [ui, harness],
  );

  const saveRamLimits = useCallback(
    async (
      input: Readonly<{
        ownLimits: boolean;
        highGb: number;
        maxGb: number;
        agyCapGb?: number | null;
        agyGogc?: "50" | "100";
      }>,
    ): Promise<HarnessCommandResult> => {
      setSavingRam(true);
      setRamFeedback(EMPTY_FEEDBACK);
      try {
        const result = await saveHarnessRamLimitsCommand(ui, harness, input);
        if (result.ok) {
          setRamFeedback({
            text: "Saved. Counts from the next start of each agent.",
            failed: false,
          });
        } else {
          setRamFeedback({ text: result.error, failed: true });
        }
        return result;
      } finally {
        setSavingRam(false);
      }
    },
    [ui, harness],
  );

  const state: HarnessPageState = useMemo(
    () => ({
      model,
      savingRam,
      ramFeedback,
    }),
    [model, savingRam, ramFeedback],
  );

  const commands: HarnessPageCommands = useMemo(
    () => ({
      selectSection: setActiveSection,
      toggleShowAllAgents,
      switchHarness,
      openAgents,
      openNewAgent,
      openAgentProfile,
      openProviderManagement,
      refreshInventory,
      saveRamLimits,
    }),
    [
      toggleShowAllAgents,
      switchHarness,
      openAgents,
      openNewAgent,
      openAgentProfile,
      openProviderManagement,
      refreshInventory,
      saveRamLimits,
    ],
  );

  return { state, commands };
}
