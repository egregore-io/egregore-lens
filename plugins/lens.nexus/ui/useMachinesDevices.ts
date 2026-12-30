/**
 * Thin subscriber hook for Settings > Machines and Devices.
 *
 * Subscribes strictly to `NexusStore`, `DevicesStore`, and `PeerLinksStore` and
 * holds only ephemeral view state (`view`, `search`, `selectedKey`,
 * `expandedSections`, `sheet`, `busyKey`, `notice`). Zero polling timers; data
 * and commands stay strictly separated.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { DeviceScope } from "./devicesApi";
import { useDevicesFact } from "./devicesStore";
import { useNexusSnapshot } from "./hooks";
import type { PeerInviteCreateResult, PeerLinkMode } from "./linksApi";
import {
  acceptPeerInviteCommand,
  approveOwnerPhoneEnrollmentCommand,
  approvePendingDeviceCommand,
  createPeerInviteCommand,
  declinePendingDeviceCommand,
  DeviceApprovalRollbackError,
  isRelayConsentRequiredError,
  linkPeerByTokenCommand,
  openRemoteAgentChatCommand,
  removePeerLinkCommand,
  revokeDeviceCommand,
  revokeOwnerPasskeyCommand,
  revokePeerInviteCommand,
  sanitizeReachError,
  setPeerVisibilityCommand,
  saveRemoteAccessWayCommand,
  toggleRemoteAccessCommand,
  toggleSharedThreadCommand,
  updateDeviceScopesCommand,
  type SaveRemoteAccessWayInput,
} from "./machinesDevicesCommands";
import {
  buildMachinesDevicesViewModel,
  type MachinesDevicesViewModel,
} from "./machinesDevicesModel";
import type { NexusMember } from "./model";
import {
  consumePendingMachinesSettingsIntent,
  subscribePendingMachinesSettingsIntent,
} from "./nexusSettingsCommands";
import { usePeerLinksFact } from "./peerLinksStore";
import type { NexusUi } from "./runtime";

export type MachinesDevicesViewMode = "map" | "cards" | "list";

export type MachinesDevicesSelectionKey =
  | "door"
  | "me"
  | "you"
  | `req:${string}`
  | `dev:${string}`
  | `machine:${string}`
  | `invite:${string}`;

export type MachinesDevicesSheet =
  | Readonly<{ kind: "none" }>
  | Readonly<{ kind: "detail"; key: MachinesDevicesSelectionKey }>
  | Readonly<{ kind: "open_way"; consentRequired?: boolean }>
  | Readonly<{ kind: "add"; step?: "phone" | "mine" | "talk" | "join" | null }>
  | Readonly<{ kind: "removed" }>;

export type MachinesDevicesNotice = Readonly<{
  tone: "good" | "error";
  text: string;
  removeDeviceId?: string;
  openDevicesList?: boolean;
}>;

export type MachinesDevicesHookState = Readonly<{
  loading: boolean;
  error: string | null;
  view: MachinesDevicesViewMode;
  search: string;
  selectedKey: MachinesDevicesSelectionKey;
  sheet: MachinesDevicesSheet;
  busyKey: string | null;
  notice: MachinesDevicesNotice | null;
  model: MachinesDevicesViewModel;
}>;

/** `stay`: the panel that asked says how it went and stays open. */
type SettleOptions = Readonly<{ stay?: boolean }>;

export type MachinesDevicesHookActions = Readonly<{
  setView: (view: MachinesDevicesViewMode) => void;
  setSearch: (query: string) => void;
  openItem: (key: MachinesDevicesSelectionKey) => void;
  openAdd: (step?: "phone" | "mine" | "talk" | "join" | null) => void;
  openRemoved: () => void;
  closeSheet: () => void;
  completeOpenWay: () => void;
  toggleWayIn: (enabled: boolean) => Promise<void>;
  saveWayIn: (input: SaveRemoteAccessWayInput) => Promise<void>;
  updateDeviceScopes: (deviceId: string, scopes: DeviceScope[]) => Promise<void>;
  revokeDevice: (deviceId: string) => Promise<void>;
  approveRequest: (
    enrollmentId: string,
    confirmationCode: string,
    scopes: DeviceScope[],
    options?: SettleOptions,
  ) => Promise<boolean>;
  approveOwnerPhone: (
    enrollmentId: string,
    confirmationCode: string,
    ownerName: string,
    options?: SettleOptions,
  ) => Promise<boolean>;
  declineRequest: (enrollmentId: string, options?: SettleOptions) => Promise<boolean>;
  revokePasskey: (deviceId?: string) => Promise<void>;
  createInvite: (input: {
    node?: string;
    mode: PeerLinkMode;
    expiresInMs: number;
    publicUrl?: string;
    ownerName?: string;
    visibility?: string;
  }) => Promise<PeerInviteCreateResult>;
  revokeInvite: (inviteId: string) => Promise<void>;
  /** Why it is not linked, or null once it is. */
  acceptInvite: (inviteCode: string, visibility?: string) => Promise<string | null>;
  setVisibility: (node: string, visibility: string) => Promise<boolean>;
  linkByToken: (input: {
    node: string;
    url: string;
    token: string;
    mode?: PeerLinkMode;
  }) => Promise<boolean>;
  removeMachine: (node: string) => Promise<void>;
  toggleSharedThread: (
    node: string,
    thread: string,
    share: boolean,
  ) => Promise<void>;
  openRemoteChat: (member: NexusMember) => void;
}>;

export type UseMachinesDevicesOptions = Readonly<{
  initialNode?: string | null;
  /**
   * Whether this instance is the Settings > Machines and Devices host and may
   * consume pending Settings deep-link intents. Background/Dashboard mounts
   * pass `false` so they never steal intents meant for Settings.
   */
  acceptSettingsIntent?: boolean;
}>;

export function useMachinesDevices(
  ui: NexusUi,
  options?: UseMachinesDevicesOptions,
): Readonly<{
  state: MachinesDevicesHookState;
  actions: MachinesDevicesHookActions;
}> {
  const initialNode = options?.initialNode ?? null;
  const acceptSettingsIntent = options?.acceptSettingsIntent ?? true;
  const snapshot = useNexusSnapshot(ui.store);
  const initialSelectionRef = useRef<string | null | undefined>(undefined);
  if (initialSelectionRef.current === undefined) {
    const pending = acceptSettingsIntent
      ? consumePendingMachinesSettingsIntent()?.node ?? ""
      : "";
    const fromProp = initialNode?.trim() ?? "";
    initialSelectionRef.current = pending || fromProp || null;
  }
  const appliedInitialNodeRef = useRef<string | null>(
    initialNode?.trim().toLowerCase() || null,
  );
  const [view, setViewState] = useState<MachinesDevicesViewMode>("map");
  const [search, setSearch] = useState("");
  const [selectedKey, setSelectedKey] = useState<MachinesDevicesSelectionKey>(() =>
    initialSelectionRef.current ? `machine:${initialSelectionRef.current}` : "door",
  );
  const [sheet, setSheet] = useState<MachinesDevicesSheet>(() =>
    initialSelectionRef.current
      ? { kind: "detail", key: `machine:${initialSelectionRef.current}` }
      : { kind: "none" },
  );
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [notice, setNotice] = useState<MachinesDevicesNotice | null>(null);

  const activeMachineNode = useMemo(() => {
    const key = sheet.kind === "detail" ? sheet.key : selectedKey;
    return key.startsWith("machine:") ? key.slice("machine:".length) : null;
  }, [sheet, selectedKey]);

  const devicesState = useDevicesFact(ui, { enabled: true });
  const peerLinksState = usePeerLinksFact(ui, {
    enabled: true,
    detailNode: activeMachineNode,
  });

  const rawGatewayUrl = snapshot.status?.gatewayUrl?.trim() ?? "";
  const provenLocalGatewayUrl = snapshot.status?.localGatewayUrl?.trim() ?? "";
  const effectiveGatewayUrl =
    snapshot.status?.recordingMode === "bridge" || rawGatewayUrl === "bridge://local"
      ? (provenLocalGatewayUrl && provenLocalGatewayUrl !== "bridge://local"
          ? provenLocalGatewayUrl
          : "")
      : rawGatewayUrl;
  const gatewayAvailable = Boolean(
    snapshot.status?.connected && !snapshot.gatewayOffline && effectiveGatewayUrl,
  );

  const model = useMemo(
    () =>
      buildMachinesDevicesViewModel({
        connected: Boolean(snapshot.status?.connected && !snapshot.gatewayOffline),
        gatewayAvailable,
        members: snapshot.members,
        runtimes: snapshot.runtimes,
        threads: snapshot.threads,
        devicesState,
        peerLinksState,
        search,
      }),
    [
      snapshot.status?.connected,
      snapshot.gatewayOffline,
      gatewayAvailable,
      snapshot.members,
      snapshot.runtimes,
      snapshot.threads,
      devicesState,
      peerLinksState,
      search,
    ],
  );

  /** Whether it worked; what went wrong is said in the notice. */
  const tryMutation = useCallback(
    async (key: string, okText: string, fn: () => Promise<void>): Promise<boolean> => {
      setBusyKey(key);
      setNotice(null);
      try {
        await fn();
        if (okText) setNotice({ tone: "good", text: okText });
        return true;
      } catch (error) {
        if (
          error instanceof DeviceApprovalRollbackError &&
          error.kind === "left_active_wider_rights"
        ) {
          setNotice({
            tone: "error",
            text: sanitizeReachError(error),
            removeDeviceId: error.deviceId,
          });
        } else if (
          error instanceof DeviceApprovalRollbackError &&
          error.kind === "missing_device_id"
        ) {
          setNotice({
            tone: "error",
            text: sanitizeReachError(error),
            openDevicesList: true,
          });
        } else {
          setNotice({
            tone: "error",
            text: sanitizeReachError(error),
          });
        }
        return false;
      } finally {
        setBusyKey(null);
      }
    },
    [],
  );

  const runMutation = useCallback(async (key: string, okText: string, fn: () => Promise<void>) => {
    await tryMutation(key, okText, fn);
  }, [tryMutation]);

  const setView = useCallback((next: MachinesDevicesViewMode) => {
    setViewState(next);
    setSheet({ kind: "none" });
  }, []);

  const openItem = useCallback(
    (key: MachinesDevicesSelectionKey) => {
      setSelectedKey(key);
      if (view === "list") {
        setSheet({ kind: "none" });
      } else {
        setSheet({ kind: "detail", key });
      }
    },
    [view],
  );

  const machinesRef = useRef(model.machines);
  machinesRef.current = model.machines;
  const wayInRef = useRef(model.wayIn);
  wayInRef.current = model.wayIn;
  const viewRef = useRef(view);
  viewRef.current = view;

  const openMachineNode = useCallback((node: string) => {
    const trimmed = node.trim();
    if (!trimmed) return;
    const lower = trimmed.toLowerCase();
    const matched = machinesRef.current.find(
      (m) => m.node.toLowerCase() === lower,
    );
    const key: MachinesDevicesSelectionKey = `machine:${matched?.node ?? trimmed}`;
    setSelectedKey(key);
    if (viewRef.current === "list") {
      setSheet({ kind: "none" });
    } else {
      setSheet({ kind: "detail", key });
    }
  }, []);

  useEffect(() => {
    const trimmed = initialNode?.trim() ?? "";
    const normalized = trimmed.toLowerCase() || null;
    if (normalized === appliedInitialNodeRef.current) return;
    appliedInitialNodeRef.current = normalized;
    if (trimmed) openMachineNode(trimmed);
  }, [initialNode, openMachineNode]);

  useEffect(() => {
    if (!acceptSettingsIntent) return;
    return subscribePendingMachinesSettingsIntent(() => {
      const next = consumePendingMachinesSettingsIntent();
      if (next?.node) openMachineNode(next.node);
    });
  }, [acceptSettingsIntent, openMachineNode]);

  useEffect(() => {
    const key = sheet.kind === "detail" ? sheet.key : selectedKey;
    if (!key.startsWith("machine:")) return;
    const node = key.slice("machine:".length);
    const matched = model.machines.find(
      (m) => m.node.toLowerCase() === node.toLowerCase(),
    );
    if (!matched || matched.node === node) return;
    const canonical: MachinesDevicesSelectionKey = `machine:${matched.node}`;
    setSelectedKey(canonical);
    if (sheet.kind === "detail" && sheet.key === key) {
      setSheet({ kind: "detail", key: canonical });
    }
  }, [model.machines, selectedKey, sheet]);

  const actions: MachinesDevicesHookActions = useMemo(
    () => ({
      setView,
      setSearch,
      openItem,
      openAdd: (step = null) => setSheet({ kind: "add", step }),
      openRemoved: () => setSheet({ kind: "removed" }),
      closeSheet: () => setSheet({ kind: "none" }),
      completeOpenWay: () => {
        setSheet({ kind: "none" });
        setNotice({ tone: "good", text: "The way in is open for phones and browsers." });
      },
      toggleWayIn: async (enabled) => {
        const current = wayInRef.current;
        if (enabled && current.enabled) return;
        if (!enabled && !current.enabled) return;
        if (enabled && current.needsRelayConsent) {
          setNotice(null);
          setSheet({ kind: "open_way", consentRequired: true });
          return;
        }
        setBusyKey("way:toggle");
        setNotice(null);
        try {
          await toggleRemoteAccessCommand(ui, enabled);
          setNotice({
            tone: "good",
            text: enabled
              ? "The way in is open for phones and browsers."
              : "Closed. Phones and browsers cannot reach this computer.",
          });
        } catch (error) {
          if (enabled && isRelayConsentRequiredError(error)) {
            setSheet({ kind: "open_way", consentRequired: true });
            return;
          }
          setNotice({
            tone: "error",
            text: sanitizeReachError(error),
          });
        } finally {
          setBusyKey(null);
        }
      },
      saveWayIn: (input) =>
        runMutation("way:save", "Way in saved.", () =>
          saveRemoteAccessWayCommand(ui, input),
        ),
      updateDeviceScopes: (deviceId, scopes) =>
        runMutation(`dev:scopes:${deviceId}`, "Saved.", () =>
          updateDeviceScopesCommand(ui, deviceId, scopes),
        ),
      revokeDevice: (deviceId) =>
        runMutation(`dev:rm:${deviceId}`, "Device removed.", async () => {
          await revokeDeviceCommand(ui, deviceId);
          setSelectedKey("door");
          setSheet({ kind: "none" });
        }),
      approveRequest: (enrollmentId, confirmationCode, scopes, options) =>
        tryMutation(`req:yes:${enrollmentId}`, options?.stay ? "" : "Device approved.", async () => {
          await approvePendingDeviceCommand(
            ui,
            enrollmentId,
            confirmationCode,
            scopes,
          );
          if (!options?.stay) setSheet({ kind: "none" });
        }),
      approveOwnerPhone: (enrollmentId, confirmationCode, ownerName, options) =>
        tryMutation(`req:owner:${enrollmentId}`, options?.stay ? "" : "Phone passkey added.", async () => {
          await approveOwnerPhoneEnrollmentCommand(
            ui,
            enrollmentId,
            confirmationCode,
            ownerName,
          );
          if (!options?.stay) setSheet({ kind: "none" });
        }),
      declineRequest: (enrollmentId, options) =>
        tryMutation(
          `req:no:${enrollmentId}`,
          options?.stay ? "" : "Declined. It learns nothing about this computer.",
          async () => {
            await declinePendingDeviceCommand(ui, enrollmentId);
            setSelectedKey("door");
            if (!options?.stay) setSheet({ kind: "none" });
          },
        ),
      revokePasskey: (deviceId) =>
        runMutation(
          deviceId ? `pk:rm:${deviceId}` : "pk:rm:all",
          deviceId ? "Passkey removed." : "All passkeys taken back.",
          () => revokeOwnerPasskeyCommand(ui, deviceId),
        ),
      // The panel that asked shows the code, or why there is none: it is never put into this state.
      createInvite: async (input) => {
        setBusyKey("inv:create");
        setNotice(null);
        try {
          return await createPeerInviteCommand(ui, input);
        } finally {
          setBusyKey(null);
        }
      },
      revokeInvite: (inviteId) =>
        runMutation(`inv:rm:${inviteId}`, "The invitation no longer works.", async () => {
          await revokePeerInviteCommand(ui, inviteId);
          setSelectedKey("door");
          setSheet({ kind: "none" });
        }),
      // The panel that asked says why it did not work: it still holds the code.
      acceptInvite: async (inviteCode, visibility) => {
        setBusyKey("inv:accept");
        setNotice(null);
        try {
          await acceptPeerInviteCommand(ui, inviteCode, visibility);
          setNotice({ tone: "good", text: "Computer linked." });
          setSheet({ kind: "none" });
          return null;
        } catch (error) {
          return sanitizeReachError(error);
        } finally {
          setBusyKey(null);
        }
      },
      setVisibility: (node, visibility) =>
        tryMutation(`mac:seen:${node}`, "", () => setPeerVisibilityCommand(ui, node, visibility)),
      linkByToken: (input) =>
        tryMutation("link:token", "Computer linked.", async () => {
          await linkPeerByTokenCommand(ui, input);
          setSheet({ kind: "none" });
        }),
      removeMachine: (node) =>
        runMutation(`mac:rm:${node}`, `${node} is no longer linked.`, async () => {
          await removePeerLinkCommand(ui, node);
          setSelectedKey("door");
          setSheet({ kind: "none" });
        }),
      toggleSharedThread: (node, thread, share) =>
        runMutation(`mac:ch:${node}:${thread}`, "", () =>
          toggleSharedThreadCommand(ui, node, thread, share),
        ),
      openRemoteChat: (member) => openRemoteAgentChatCommand(ui, member),
    }),
    [setView, openItem, runMutation, tryMutation, ui],
  );

  const state: MachinesDevicesHookState = {
    loading:
      devicesState.status === "idle" ||
      devicesState.status === "loading" ||
      peerLinksState.status === "idle" ||
      peerLinksState.status === "loading",
    error: devicesState.error ?? peerLinksState.error,
    view,
    search,
    selectedKey,
    sheet,
    busyKey,
    notice,
    model,
  };

  return { state, actions };
}
