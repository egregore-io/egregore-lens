/**
 * Thin subscriber hook for Settings > Nexus.
 *
 * Subscribes strictly to existing per-kind stores (`NexusStore`,
 * `AgentRamStore`, `AgentAccountStore`, `NexusConnectionStore`,
 * `NexusSystemStore`) and keeps only ephemeral view state (active tab, draft
 * limits, connection mode/address draft, open sheet/plugin detail, transient
 * notices). Data and commands stay cleanly separated.
 */

import { useCallback, useEffect, useMemo, useState } from "react";
import { useAgentAccountsFact } from "./agentAccountStore";
import { useAgentRamFact } from "./agentRamStore";
import { useNexusSnapshot } from "./hooks";
import type { NexusMember } from "./model";
import {
  getNexusConnectionStore,
  useNexusConnectionFact,
} from "./nexusConnectionStore";
import {
  dismissUndeliveredMessageCommand,
  openAgentRamFromNexusSettingsCommand,
  openAgentsFromNexusSettingsCommand,
  openHarnessFromNexusSettingsCommand,
  openLensPluginsFromNexusSettingsCommand,
  openMachinesAndDevicesSettingsCommand,
  openNexusLogCommand,
  openNexusRecordingsFolderCommand,
  openProviderManagementSettingsCommand,
  rebuildNexusSearchIndexCommand,
  restartNexusDaemonCommand,
  retryUndeliveredMessageCommand,
  runNexusCheckupCommand,
  saveNexusGatewayAddressCommand,
  saveNexusGlobalRamLimitsCommand,
  saveNexusRecordingRootCommand,
  startNexusDaemonCommand,
  stopNexusDaemonCommand,
  testNexusGatewayConnectionCommand,
} from "./nexusSettingsCommands";
import {
  buildNexusSettingsViewModel,
  stepRamLimitsPair,
  type NexusPluginRowModel,
  type NexusSettingsTabId,
  type NexusSettingsViewModel,
} from "./nexusSettingsModel";
import { useNexusSystemFact } from "./nexusSystemStore";
import { isLocalGateway } from "./components/GatewaySettings";
import { isRemoteLensClient } from "./accountSignIn";
import type { NexusUi } from "./runtime";

export type NexusSettingsNotice = Readonly<{
  tone: "good" | "error";
  text: string;
}>;

export type NexusSettingsHookState = Readonly<{
  tab: NexusSettingsTabId;
  model: NexusSettingsViewModel;
  ownerNotice?: string | null;
  writeAuthenticated: boolean;
  signInOpen: boolean;
  savingLimits: boolean;
  savingConnection: boolean;
  busyDaemon: string | null;
  runningCheckup: boolean;
  selectedPlugin: NexusPluginRowModel | null;
  undeliveredOpen: boolean;
  busyUndeliveredId: string | null;
  undeliveredNotice: NexusSettingsNotice | null;
  releaseNotesOpen: boolean;
  recordingRootEditing: boolean;
  recordingRootDraft: string;
  savingRecordingRoot: boolean;
  recordsNotice: NexusSettingsNotice | null;
  ramNotice: NexusSettingsNotice | null;
  connectionNotice: NexusSettingsNotice | null;
  generalNotice: NexusSettingsNotice | null;
}>;

export type NexusSettingsHookActions = Readonly<{
  setTab: (tab: NexusSettingsTabId) => void;
  stepLimit: (which: 0 | 1, deltaGb: number) => void;
  undoLimits: () => void;
  saveLimits: () => Promise<void>;
  setConnectionMode: (mode: "auto" | "custom") => void;
  setAddressDraft: (value: string) => void;
  undoConnection: () => void;
  testConnection: () => Promise<void>;
  saveConnection: () => Promise<void>;
  openPlugin: (pluginId: string | null) => void;
  setUndeliveredOpen: (open: boolean) => void;
  setReleaseNotesOpen: (open: boolean) => void;
  openSignIn: () => void;
  closeSignIn: () => void;
  openMachinesAndDevices: () => void;
  openProviderManagement: () => void;
  openAgents: () => void;
  openHarness: (harness: string) => void;
  openAgentRam: (member: NexusMember) => void;
  openLensPlugins: () => void;
  restartDaemon: () => Promise<void>;
  stopDaemon: () => Promise<void>;
  startDaemon: () => Promise<void>;
  runCheckup: () => Promise<void>;
  retryUndelivered: (id: string) => Promise<void>;
  dismissUndelivered: (id: string) => Promise<void>;
  openLog: () => Promise<void>;
  openRecordingsFolder: () => Promise<void>;
  startEditRecordingRoot: () => void;
  cancelEditRecordingRoot: () => void;
  setRecordingRootDraft: (value: string) => void;
  saveRecordingRoot: () => Promise<void>;
  resetRecordingRoot: () => Promise<void>;
  rebuildSearchIndex: () => Promise<void>;
}>;

export function useNexusSettings(
  ui: NexusUi,
  options?: {
    tab?: NexusSettingsTabId;
    onTabChange?: (tab: NexusSettingsTabId) => void;
  },
): Readonly<{ state: NexusSettingsHookState; actions: NexusSettingsHookActions }> {
  const snapshot = useNexusSnapshot(ui.store);
  const controlledTab = options?.tab;
  const [localTab, setLocalTab] = useState<NexusSettingsTabId>(
    controlledTab ?? "general",
  );
  const tab = controlledTab ?? localTab;

  const ram = useAgentRamFact(ui, { enabled: true });
  const accounts = useAgentAccountsFact(ui, { enabled: true });
  const connection = useNexusConnectionFact(ui, { enabled: true });
  const system = useNexusSystemFact(ui, { enabled: true });

  const currentGatewayUrl =
    snapshot.status?.gatewayUrl ?? snapshot.status?.offlineGatewayUrl ?? null;

  const [limitsDraft, setLimitsDraft] = useState<readonly [number, number] | null>(
    null,
  );
  const [connectionMode, setConnectionModeState] = useState<"auto" | "custom">(
    "auto",
  );
  const [addressDraft, setAddressDraftState] = useState(
    currentGatewayUrl ?? "",
  );
  const [connectionTouched, setConnectionTouched] = useState(false);
  const [savingLimits, setSavingLimits] = useState(false);
  const [savingConnection, setSavingConnection] = useState(false);
  const [busyDaemon, setBusyDaemon] = useState<string | null>(null);
  const [runningCheckup, setRunningCheckup] = useState(false);
  const [selectedPluginId, setSelectedPluginId] = useState<string | null>(null);
  const [signInOpen, setSignInOpen] = useState(false);
  const [undeliveredOpen, setUndeliveredOpen] = useState(false);
  const [busyUndeliveredId, setBusyUndeliveredId] = useState<string | null>(null);
  const [undeliveredNotice, setUndeliveredNotice] =
    useState<NexusSettingsNotice | null>(null);
  const [releaseNotesOpen, setReleaseNotesOpen] = useState(false);
  const [recordingRootEditing, setRecordingRootEditing] = useState(false);
  const [recordingRootDraft, setRecordingRootDraft] = useState("");
  const [savingRecordingRoot, setSavingRecordingRoot] = useState(false);
  const [recordsNotice, setRecordsNotice] =
    useState<NexusSettingsNotice | null>(null);

  const writeAuthenticated = snapshot.status?.writeAuthenticated === true;
  useEffect(() => {
    if (writeAuthenticated) setSignInOpen(false);
  }, [writeAuthenticated]);
  const [ramNotice, setRamNotice] = useState<NexusSettingsNotice | null>(null);
  const [connectionNotice, setConnectionNotice] =
    useState<NexusSettingsNotice | null>(null);
  const [generalNotice, setGeneralNotice] = useState<NexusSettingsNotice | null>(
    null,
  );

  useEffect(() => {
    setAddressDraftState((prev) => (prev ? prev : currentGatewayUrl ?? ""));
  }, [currentGatewayUrl]);

  // Reset pending drafts whenever the Gateway authority epoch changes.
  useEffect(() => {
    setLimitsDraft(null);
    setRamNotice(null);
    setRecordingRootEditing(false);
    setRecordsNotice(null);
    setUndeliveredOpen(false);
    setUndeliveredNotice(null);
  }, [snapshot.sourceEpoch, currentGatewayUrl]);

  const model = useMemo(
    () =>
      buildNexusSettingsViewModel({
        connected: Boolean(snapshot.status?.connected),
        connecting: Boolean(snapshot.loading),
        gatewayOffline: Boolean(snapshot.gatewayOffline),
        gatewayUrl: currentGatewayUrl,
        members: snapshot.members,
        runtimes: snapshot.runtimes,
        ram,
        accounts,
        connection,
        system: system.data,
        limitsDraft,
        connectionMode,
        addressDraft,
        connectionTouched,
        busyLabel: busyDaemon,
      }),
    [
      snapshot.status?.connected,
      snapshot.loading,
      snapshot.gatewayOffline,
      currentGatewayUrl,
      snapshot.members,
      snapshot.runtimes,
      ram,
      accounts,
      connection,
      system.data,
      limitsDraft,
      connectionMode,
      addressDraft,
      connectionTouched,
      busyDaemon,
    ],
  );

  const selectedPlugin = useMemo(() => {
    if (!selectedPluginId) return null;
    return (
      [...model.plugins.managedByLens, ...model.plugins.others].find(
        (item) => item.id === selectedPluginId,
      ) ?? null
    );
  }, [model.plugins, selectedPluginId]);

  const setTab = useCallback(
    (next: NexusSettingsTabId) => {
      setLocalTab(next);
      options?.onTabChange?.(next);
    },
    [options],
  );

  const stepLimit = useCallback(
    (which: 0 | 1, deltaGb: number) => {
      setRamNotice(null);
      setLimitsDraft((prev) => {
        const base: readonly [number, number] = prev ?? [
          model.ram.savedHighGb,
          model.ram.savedMaxGb,
        ];
        return stepRamLimitsPair(base, which, deltaGb);
      });
    },
    [model.ram.savedHighGb, model.ram.savedMaxGb],
  );

  const undoLimits = useCallback(() => {
    setLimitsDraft(null);
    setRamNotice(null);
  }, []);

  const saveLimits = useCallback(async () => {
    if (!ram.settings) return;
    const pair: readonly [number, number] = limitsDraft ?? [
      model.ram.savedHighGb,
      model.ram.savedMaxGb,
    ];
    setSavingLimits(true);
    setRamNotice(null);
    try {
      await saveNexusGlobalRamLimitsCommand(ui, ram.settings, pair);
      setLimitsDraft(null);
      setRamNotice({
        tone: "good",
        text: "Saved. Counts when an agent starts again.",
      });
    } catch (error) {
      setRamNotice({
        tone: "error",
        text: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setSavingLimits(false);
    }
  }, [limitsDraft, model.ram.savedHighGb, model.ram.savedMaxGb, ram.settings, ui]);

  const setConnectionMode = useCallback(
    (mode: "auto" | "custom") => {
      setConnectionModeState(mode);
      setConnectionTouched(true);
      setConnectionNotice(null);
      getNexusConnectionStore(ui).clearProbe();
    },
    [ui],
  );

  const setAddressDraft = useCallback(
    (value: string) => {
      setAddressDraftState(value);
      setConnectionTouched(true);
      setConnectionNotice(null);
      getNexusConnectionStore(ui).clearProbe();
    },
    [ui],
  );

  const undoConnection = useCallback(() => {
    setConnectionModeState("auto");
    setAddressDraftState(currentGatewayUrl ?? "");
    setConnectionTouched(false);
    setConnectionNotice(null);
    getNexusConnectionStore(ui).clearProbe();
  }, [currentGatewayUrl, ui]);

  const testConnection = useCallback(async () => {
    if (!model.connection.targetAddress) return;
    setConnectionNotice(null);
    await testNexusGatewayConnectionCommand(ui, model.connection.targetAddress);
  }, [model.connection.targetAddress, ui]);

  const saveConnection = useCallback(async () => {
    setSavingConnection(true);
    setConnectionNotice(null);
    try {
      await saveNexusGatewayAddressCommand(ui, connectionMode, addressDraft);
      setConnectionTouched(false);
      setConnectionNotice({
        tone: "good",
        text:
          connectionMode === "auto"
            ? "Lens finds Nexus automatically."
            : "Address saved.",
      });
    } catch (error) {
      setConnectionNotice({
        tone: "error",
        text: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setSavingConnection(false);
    }
  }, [addressDraft, connectionMode, ui]);

  const runDaemonAction = useCallback(
    async (
      label: string,
      doneText: string,
      fn: () => Promise<void>,
    ): Promise<void> => {
      setBusyDaemon(label);
      setGeneralNotice(null);
      try {
        await fn();
        setGeneralNotice({ tone: "good", text: doneText });
      } catch (error) {
        setGeneralNotice({
          tone: "error",
          text: error instanceof Error ? error.message : String(error),
        });
      } finally {
        setBusyDaemon(null);
      }
    },
    [],
  );

  const restartDaemon = useCallback(
    () =>
      runDaemonAction("Starts again…", "Nexus is back.", () =>
        restartNexusDaemonCommand(ui),
      ),
    [runDaemonAction, ui],
  );

  const stopDaemon = useCallback(
    () =>
      runDaemonAction("Stops…", "Nexus has stopped.", () =>
        stopNexusDaemonCommand(ui),
      ),
    [runDaemonAction, ui],
  );

  const startDaemon = useCallback(
    () =>
      runDaemonAction("Starts…", "Nexus is running.", () =>
        startNexusDaemonCommand(ui),
      ),
    [runDaemonAction, ui],
  );

  const runCheckup = useCallback(async () => {
    setRunningCheckup(true);
    setGeneralNotice(null);
    try {
      await runNexusCheckupCommand(ui);
    } catch (error) {
      setGeneralNotice({
        tone: "error",
        text: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setRunningCheckup(false);
    }
  }, [ui]);

  const retryUndelivered = useCallback(
    async (id: string) => {
      setBusyUndeliveredId(id);
      setUndeliveredNotice(null);
      try {
        await retryUndeliveredMessageCommand(ui, id);
        setUndeliveredNotice({ tone: "good", text: "Requeued for delivery." });
      } catch (error) {
        setUndeliveredNotice({
          tone: "error",
          text: error instanceof Error ? error.message : String(error),
        });
      } finally {
        setBusyUndeliveredId(null);
      }
    },
    [ui],
  );

  const dismissUndelivered = useCallback(
    async (id: string) => {
      setBusyUndeliveredId(id);
      setUndeliveredNotice(null);
      try {
        await dismissUndeliveredMessageCommand(ui, id);
        setUndeliveredNotice({
          tone: "good",
          text: "Gone. It will not be sent.",
        });
      } catch (error) {
        setUndeliveredNotice({
          tone: "error",
          text: error instanceof Error ? error.message : String(error),
        });
      } finally {
        setBusyUndeliveredId(null);
      }
    },
    [ui],
  );

  const openLog = useCallback(async () => {
    setRecordsNotice(null);
    try {
      await openNexusLogCommand(ui);
    } catch (error) {
      setRecordsNotice({
        tone: "error",
        text: error instanceof Error ? error.message : String(error),
      });
    }
  }, [ui]);

  const openRecordingsFolder = useCallback(async () => {
    const folder = model.records.recordingsPath;
    if (!folder) return;
    setRecordsNotice(null);
    try {
      await openNexusRecordingsFolderCommand(ui, folder);
    } catch (error) {
      setRecordsNotice({
        tone: "error",
        text: error instanceof Error ? error.message : String(error),
      });
    }
  }, [model.records.recordingsPath, ui]);

  const startEditRecordingRoot = useCallback(() => {
    setRecordsNotice(null);
    setRecordingRootDraft(model.records.recordingsPath ?? "");
    setRecordingRootEditing(true);
  }, [model.records.recordingsPath]);

  const cancelEditRecordingRoot = useCallback(() => {
    setRecordingRootEditing(false);
    setRecordsNotice(null);
  }, []);

  const saveRecordingRoot = useCallback(async () => {
    const trimmed = recordingRootDraft.trim();
    if (!trimmed) {
      setRecordsNotice({
        tone: "error",
        text: "Enter an absolute folder path, or use Reset to default.",
      });
      return;
    }
    setSavingRecordingRoot(true);
    setRecordsNotice(null);
    try {
      await saveNexusRecordingRootCommand(ui, trimmed);
      setRecordingRootEditing(false);
      setRecordsNotice({
        tone: "good",
        text: "Saved to nexus.toml. Takes effect when Nexus starts again.",
      });
    } catch (error) {
      setRecordsNotice({
        tone: "error",
        text: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setSavingRecordingRoot(false);
    }
  }, [recordingRootDraft, ui]);

  const resetRecordingRoot = useCallback(async () => {
    setSavingRecordingRoot(true);
    setRecordsNotice(null);
    try {
      await saveNexusRecordingRootCommand(ui, null);
      setRecordingRootEditing(false);
      setRecordsNotice({
        tone: "good",
        text: "Reset to the default recording folder in nexus.toml. Takes effect when Nexus starts again.",
      });
    } catch (error) {
      setRecordsNotice({
        tone: "error",
        text: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setSavingRecordingRoot(false);
    }
  }, [ui]);

  const rebuildSearchIndex = useCallback(async () => {
    await rebuildNexusSearchIndexCommand(ui);
  }, [ui]);

  const actions: NexusSettingsHookActions = useMemo(
    () => ({
      setTab,
      stepLimit,
      undoLimits,
      saveLimits,
      setConnectionMode,
      setAddressDraft,
      undoConnection,
      testConnection,
      saveConnection,
      openPlugin: setSelectedPluginId,
      setUndeliveredOpen,
      setReleaseNotesOpen,
      openSignIn: () => setSignInOpen(true),
      closeSignIn: () => setSignInOpen(false),
      openMachinesAndDevices: () => openMachinesAndDevicesSettingsCommand(ui),
      openProviderManagement: () => openProviderManagementSettingsCommand(ui),
      openAgents: () => openAgentsFromNexusSettingsCommand(ui),
      openHarness: (harness: string) =>
        openHarnessFromNexusSettingsCommand(ui, harness),
      openAgentRam: (member: NexusMember) =>
        openAgentRamFromNexusSettingsCommand(ui, member),
      openLensPlugins: openLensPluginsFromNexusSettingsCommand,
      restartDaemon,
      stopDaemon,
      startDaemon,
      runCheckup,
      retryUndelivered,
      dismissUndelivered,
      openLog,
      openRecordingsFolder,
      startEditRecordingRoot,
      cancelEditRecordingRoot,
      setRecordingRootDraft,
      saveRecordingRoot,
      resetRecordingRoot,
      rebuildSearchIndex,
    }),
    [
      setTab,
      stepLimit,
      undoLimits,
      saveLimits,
      setConnectionMode,
      setAddressDraft,
      undoConnection,
      testConnection,
      saveConnection,
      ui,
      restartDaemon,
      stopDaemon,
      startDaemon,
      runCheckup,
      retryUndelivered,
      dismissUndelivered,
      openLog,
      openRecordingsFolder,
      startEditRecordingRoot,
      cancelEditRecordingRoot,
      saveRecordingRoot,
      resetRecordingRoot,
      rebuildSearchIndex,
    ],
  );

  const state: NexusSettingsHookState = {
    ownerNotice: !isRemoteLensClient() && isLocalGateway(currentGatewayUrl) ? snapshot.localOwnerNotice : null,
    tab,
    model,
    writeAuthenticated,
    signInOpen,
    savingLimits,
    savingConnection,
    busyDaemon,
    runningCheckup,
    selectedPlugin,
    undeliveredOpen,
    busyUndeliveredId,
    undeliveredNotice,
    releaseNotesOpen,
    recordingRootEditing,
    recordingRootDraft,
    savingRecordingRoot,
    recordsNotice,
    ramNotice,
    connectionNotice,
    generalNotice,
  };

  return { state, actions };
}
