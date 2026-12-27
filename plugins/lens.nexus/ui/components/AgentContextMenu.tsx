import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEventHandler,
} from "react";
import { createPortal } from "react-dom";
import { Check } from "lucide-react";
import { ConfirmDialog } from "@/ui/design/patterns/frames";
import {
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from "@/ui/design/primitives/overlays";
import {
  JobRoleIcon,
  jobRoleColorVar,
} from "@/ui/design/patterns/badges/jobRoleVisuals";
import {
  resolveJobRole,
  useJobRoles,
} from "@/stores/workbench/appChrome/jobRolesSettings";
import { isRemoteMember, remoteNodeOf, type NexusMember } from "../model";
import {
  getCachedPeerLink,
  hasPeerLinksCacheEntry,
  isOwnerPeerLink,
  peerLinksLookupScopeKey,
} from "../linksApi";
import type {
  AgentLifecycleOperation,
  RuntimeLifecycleAction,
} from "../agentLifecycle";
import {
  isRosterCurrentForAuthority,
  type DestructiveAgentConsent,
  type NexusSnapshot,
} from "../store";

export type ValidatedAgentOpenTarget = {
  name: string;
  authority: {
    agentId: string;
    sessionId: string;
    gatewayUrl: string;
    node?: string;
  };
};

/**
 * Revalidates a rail menu / row open action at activation time against the
 * current Nexus store snapshot. Rejects actions when offline, when the roster
 * is stale/transitional, when the Gateway or sourceEpoch changed since the menu
 * rendered, or when the exact (agentId, sessionId) is no longer in the roster.
 */
export function resolveCurrentAgentOpenAuthority(args: {
  snapshot: NexusSnapshot;
  capturedGatewayUrl: string | null | undefined;
  capturedSourceEpoch: number | undefined;
  member: NexusMember;
}): ValidatedAgentOpenTarget | null {
  const { snapshot, capturedGatewayUrl, capturedSourceEpoch, member } = args;
  const expectedGateway = capturedGatewayUrl?.trim() ?? "";
  if (!expectedGateway) return null;
  if (snapshot.gatewayOffline || snapshot.status?.connected !== true) {
    return null;
  }
  if (!isRosterCurrentForAuthority(snapshot)) return null;
  const currentGateway = snapshot.status.gatewayUrl?.trim() ?? "";
  if (currentGateway !== expectedGateway) return null;
  if (
    capturedSourceEpoch !== undefined &&
    (snapshot.sourceEpoch ?? 0) !== capturedSourceEpoch
  ) {
    return null;
  }
  const agentId = member.agentId?.trim() ?? "";
  const sessionId = member.sessionId?.trim() ?? "";
  const memberNode = member.node?.trim().toLowerCase() || null;
  if (!agentId || !sessionId) return null;
  const currentMember = snapshot.members.find(
    (candidate) =>
      candidate.agentId === agentId &&
      candidate.sessionId === sessionId &&
      (candidate.node?.trim().toLowerCase() || null) === memberNode,
  );
  if (!currentMember) return null;
  const resolvedNode = currentMember.node?.trim().toLowerCase() || undefined;
  return {
    name: currentMember.name,
    authority: {
      agentId,
      sessionId,
      gatewayUrl: expectedGateway,
      ...(resolvedNode ? { node: resolvedNode } : {}),
    },
  };
}

export type AgentRenameState = {
  source: string;
  name: string;
  value: string;
  busy: boolean;
  error: string | null;
  sourceKey: string | null;
} | null;

export type AgentLifecycleState = {
  action: "kill" | "delete";
  source: string;
  name: string;
  node?: string | null;
  busy: boolean;
  error: string | null;
  sourceKey: string | null;
  consent?: DestructiveAgentConsent;
} | null;

export type AgentLifecycleUi = {
  store?: {
    getSnapshot(): NexusSnapshot;
    cacheAuthority?: string | null;
  };
  isOwnerRemoteNode?(node: string | null | undefined): boolean;
  renameAgent?(
    source: string,
    currentName: string,
    nextName: string,
  ): Promise<string | null>;
  setAgentJobRole?(
    agentRef: string,
    jobRole: string | null,
    expectedGatewayUrl?: string,
  ): Promise<void>;
  killAgent?(source: string, authority?: { node?: string | null }): Promise<void>;
  deleteAgent?(
    source: string,
    currentName: string,
    consent?: DestructiveAgentConsent,
  ): Promise<void>;
  deleteAgentConfirmed?(
    source: string,
    currentName: string,
    consent: DestructiveAgentConsent,
  ): Promise<void>;
  runAgentLifecycleAction?(
    member: Pick<
      NexusMember,
      "agentId" | "sessionId" | "kind" | "agent" | "name" | "remote" | "node"
    >,
    action: RuntimeLifecycleAction,
  ): Promise<AgentLifecycleOperation | null>;
  subscribeAgentLifecycle?(listener: () => void): () => void;
  getAgentLifecycleSnapshot?(): ReadonlyMap<string, AgentLifecycleOperation>;
};

export function agentMenuAuthorityKey(
  snapshot: NexusSnapshot,
  options?: { requireGateway?: boolean },
): string | null {
  if (snapshot.gatewayOffline || !isRosterCurrentForAuthority(snapshot)) {
    return null;
  }
  const gatewayUrl = snapshot.status?.gatewayUrl?.trim() ?? "";
  if (options?.requireGateway && !gatewayUrl) return null;
  const sourceEpoch = snapshot.sourceEpoch ?? 0;
  const rosterEpoch = snapshot.rosterEpoch ?? "";
  const sourceGeneration = snapshot.status?.sourceGeneration?.trim() ?? "";
  return `${gatewayUrl}\0${sourceEpoch}\0${rosterEpoch}\0${sourceGeneration}`;
}

export function canDispatchAgentMenuAction(
  snapshot: NexusSnapshot,
  captured: {
    gatewayUrl: string | null | undefined;
    sourceEpoch: number;
    sourceGeneration: string | null | undefined;
  },
): boolean {
  const currentGateway =
    snapshot.status?.connected === true
      ? (snapshot.status.gatewayUrl?.trim() || null)
      : null;
  const currentSourceGeneration =
    snapshot.status?.sourceGeneration?.trim() || null;
  return (
    !snapshot.gatewayOffline &&
    isRosterCurrentForAuthority(snapshot) &&
    currentGateway === (captured.gatewayUrl?.trim() || null) &&
    (snapshot.sourceEpoch ?? 0) === captured.sourceEpoch &&
    currentSourceGeneration === (captured.sourceGeneration?.trim() || null)
  );
}

function captureDestructiveConsent(
  snapshot: NexusSnapshot | undefined,
  member: NexusMember,
): DestructiveAgentConsent | undefined {
  if (!snapshot) return undefined;
  return {
    gatewayUrl: snapshot.status?.gatewayUrl?.trim() ?? "",
    sourceEpoch: snapshot.sourceEpoch ?? 0,
    rosterEpoch: snapshot.rosterEpoch ?? null,
    sourceGeneration: snapshot.status?.sourceGeneration?.trim() || null,
    agentId: agentDeleteSource(member) || null,
    sessionId: member.sessionId?.trim() || null,
    node: remoteNodeOf(member) ?? null,
  };
}

function isOwnerRemoteAllowed(
  ui: AgentLifecycleUi,
  member: NexusMember,
): boolean {
  if (!isRemoteMember(member)) return true;
  const node = remoteNodeOf(member);
  if (!node) return false;
  if (typeof ui.isOwnerRemoteNode === "function") {
    return ui.isOwnerRemoteNode(node);
  }
  const snapshot = ui.store?.getSnapshot?.();
  const gatewayUrl = snapshot?.status?.connected
    ? snapshot.status.gatewayUrl ?? null
    : null;
  if (!snapshot || !gatewayUrl) return false;
  const scopeKey = peerLinksLookupScopeKey(
    snapshot.sourceEpoch,
    snapshot.status?.sourceGeneration,
    ui.store?.cacheAuthority,
  );
  if (!hasPeerLinksCacheEntry(gatewayUrl, scopeKey)) return false;
  return isOwnerPeerLink(getCachedPeerLink(gatewayUrl, node, scopeKey));
}

function isDestructiveConsentCurrent(
  snapshot: NexusSnapshot | undefined,
  consent: DestructiveAgentConsent | undefined,
): boolean {
  if (!snapshot || !consent) return true;
  if (snapshot.gatewayOffline || !isRosterCurrentForAuthority(snapshot)) {
    return false;
  }
  const liveGateway =
    snapshot.status?.connected === true
      ? (snapshot.status.gatewayUrl?.trim() ?? "")
      : null;
  if (liveGateway === null || liveGateway !== (consent.gatewayUrl?.trim() ?? "")) {
    return false;
  }
  if ((snapshot.sourceEpoch ?? 0) !== (consent.sourceEpoch ?? 0)) {
    return false;
  }
  if ((snapshot.rosterEpoch ?? null) !== (consent.rosterEpoch ?? null)) {
    return false;
  }
  const liveGeneration = snapshot.status?.sourceGeneration?.trim() || null;
  if (liveGeneration !== (consent.sourceGeneration?.trim() || null)) {
    return false;
  }
  return true;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim()) return error.message;
  const text = String(error ?? "").trim();
  return text || "Request failed";
}

export function agentRenameSource(member: NexusMember): string {
  return member.agentId ?? member.sessionId;
}

export function agentLifecycleSource(member: NexusMember): string {
  return member.agentId?.trim() || member.name;
}

export function agentDeleteSource(member: NexusMember): string {
  return member.agentId?.trim() ?? "";
}

export function isRenamingMember(
  renaming: AgentRenameState,
  member: NexusMember,
): boolean {
  if (!renaming) return false;
  return (
    renaming.source === agentRenameSource(member) &&
    renaming.name === member.name
  );
}

export function useAgentMenuActions(
  ui: AgentLifecycleUi,
  offline: boolean,
  sourceKey: string | null = null,
  canDispatch?: () => boolean,
) {
  const [agentRenaming, setAgentRenaming] = useState<AgentRenameState>(null);
  const [agentLifecycle, setAgentLifecycle] =
    useState<AgentLifecycleState>(null);
  const agentRenameDone = useRef(false);
  const agentLifecycleBusy = useRef(false);
  const latestSourceKey = useRef<string | null>(sourceKey);
  latestSourceKey.current = sourceKey;
  const canDispatchRef = useRef(canDispatch);
  canDispatchRef.current = canDispatch;

  useEffect(() => {
    setAgentRenaming(null);
    setAgentLifecycle(null);
    agentRenameDone.current = true;
    agentLifecycleBusy.current = false;
  }, [offline, sourceKey]);

  const startRename = useCallback(
    (member: NexusMember) => {
      if (
        offline ||
        isRemoteMember(member) ||
        (canDispatchRef.current && !canDispatchRef.current())
      ) {
        return;
      }
      agentRenameDone.current = false;
      setAgentRenaming({
        source: agentRenameSource(member),
        name: member.name,
        value: member.name,
        busy: false,
        error: null,
        sourceKey: latestSourceKey.current,
      });
    },
    [offline],
  );

  const startKill = useCallback(
    (member: NexusMember) => {
      if (
        offline ||
        !isOwnerRemoteAllowed(ui, member) ||
        (canDispatchRef.current && !canDispatchRef.current())
      ) {
        return;
      }
      agentLifecycleBusy.current = false;
      setAgentLifecycle({
        action: "kill",
        source: agentLifecycleSource(member),
        name: member.name,
        node: remoteNodeOf(member) ?? null,
        busy: false,
        error: null,
        sourceKey: latestSourceKey.current,
      });
    },
    [offline, ui],
  );

  const startDelete = useCallback(
    (member: NexusMember) => {
      if (
        offline ||
        !isOwnerRemoteAllowed(ui, member) ||
        (canDispatchRef.current && !canDispatchRef.current())
      ) {
        return;
      }
      agentLifecycleBusy.current = false;
      const consent = captureDestructiveConsent(
        ui.store?.getSnapshot?.(),
        member,
      );
      setAgentLifecycle({
        action: "delete",
        source: agentDeleteSource(member),
        name: member.name,
        node: remoteNodeOf(member) ?? null,
        busy: false,
        error: null,
        sourceKey: latestSourceKey.current,
        ...(consent ? { consent } : {}),
      });
    },
    [offline, ui],
  );

  const updateRenameValue = useCallback(
    (member: NexusMember, value: string) => {
      setAgentRenaming((current) =>
        isRenamingMember(current, member) ? { ...current!, value } : current,
      );
    },
    [],
  );

  const commitRename = useCallback(async () => {
    if (
      offline ||
      !agentRenaming ||
      agentRenaming.busy ||
      agentRenameDone.current ||
      !ui.renameAgent
    ) {
      return;
    }
    if (
      agentRenaming.sourceKey !== latestSourceKey.current ||
      (canDispatchRef.current && !canDispatchRef.current())
    ) {
      setAgentRenaming(null);
      return;
    }
    agentRenameDone.current = true;
    const next = agentRenaming.value.trim() || agentRenaming.name;
    if (next === agentRenaming.name) {
      setAgentRenaming(null);
      return;
    }
    const capturedSourceKey = agentRenaming.sourceKey;
    setAgentRenaming({
      ...agentRenaming,
      value: next,
      busy: true,
      error: null,
    });
    try {
      const renamed = await ui.renameAgent(
        agentRenaming.source,
        agentRenaming.name,
        next,
      );
      if (renamed && latestSourceKey.current === capturedSourceKey) {
        setAgentRenaming(null);
      }
    } catch (error) {
      if (latestSourceKey.current !== capturedSourceKey) return;
      agentRenameDone.current = false;
      setAgentRenaming({
        ...agentRenaming,
        value: next,
        busy: false,
        error: errorMessage(error),
      });
    }
  }, [agentRenaming, offline, ui]);

  const cancelRename = useCallback(() => {
    agentRenameDone.current = true;
    setAgentRenaming(null);
  }, []);

  const handleRenameKeyDown: KeyboardEventHandler<HTMLInputElement> =
    useCallback(
      (event) => {
        if (event.key === "Enter") {
          event.preventDefault();
          void commitRename();
        } else if (event.key === "Escape") {
          event.preventDefault();
          cancelRename();
        }
      },
      [cancelRename, commitRename],
    );

  const commitLifecycle = useCallback(async () => {
    if (
      !agentLifecycle ||
      agentLifecycle.busy ||
      agentLifecycleBusy.current
    ) {
      return;
    }
    if (
      offline ||
      agentLifecycle.sourceKey !== latestSourceKey.current ||
      (canDispatchRef.current && !canDispatchRef.current()) ||
      (agentLifecycle.action === "delete" &&
        !isDestructiveConsentCurrent(
          ui.store?.getSnapshot?.(),
          agentLifecycle.consent,
        ))
    ) {
      setAgentLifecycle(null);
      return;
    }
    if (agentLifecycle.action === "kill" && !ui.killAgent) return;
    if (
      agentLifecycle.action === "delete" &&
      !ui.deleteAgent &&
      !ui.deleteAgentConfirmed
    ) {
      return;
    }
    agentLifecycleBusy.current = true;
    const capturedSourceKey = agentLifecycle.sourceKey;
    const pending = { ...agentLifecycle, busy: true, error: null };
    setAgentLifecycle(pending);
    try {
      if (pending.action === "kill") {
        if (pending.node) {
          await ui.killAgent!(pending.source, { node: pending.node });
        } else {
          await ui.killAgent!(pending.source);
        }
      } else {
        const stableSource = pending.source.trim();
        if (!stableSource) {
          throw new Error("Cannot delete agent without a stable agent id.");
        }
        if (ui.deleteAgentConfirmed && pending.consent) {
          await ui.deleteAgentConfirmed(
            stableSource,
            pending.name,
            pending.consent,
          );
        } else {
          await ui.deleteAgent!(stableSource, pending.name);
        }
      }
      if (latestSourceKey.current === capturedSourceKey) {
        agentLifecycleBusy.current = false;
        setAgentLifecycle(null);
      }
    } catch (error) {
      if (latestSourceKey.current !== capturedSourceKey) return;
      agentLifecycleBusy.current = false;
      setAgentLifecycle({
        ...pending,
        busy: false,
        error: errorMessage(error),
      });
    }
  }, [agentLifecycle, offline, ui]);

  const cancelLifecycle = useCallback(() => {
    if (!agentLifecycle?.busy) setAgentLifecycle(null);
  }, [agentLifecycle]);

  return {
    agentRenaming,
    agentLifecycle,
    startRename,
    startKill,
    startDelete,
    updateRenameValue,
    handleRenameKeyDown,
    commitRename,
    commitLifecycle,
    cancelLifecycle,
  };
}

/** Shared agent context menu content (exact action labels and order across all Nexus rails). */
export function AgentContextMenuContent({
  remote = false,
  remoteMachineNode,
  onOpenMachineInSettings,
  allowRemoteLifecycle = false,
  openMode,
  onOpenInMain,
  onOpenAsTabInMain,
  onOpenInRail,
  onFloat,
  onOpenDetails,
  currentJobRole,
  onSetJobRole,
  onDismissFailure,
  onRestart,
  restartDisabled = false,
  onStop,
  stopDisabled = false,
  onResume,
  resumeDisabled = false,
  currentRuntimeMode,
  onSwitchMode,
  switchModeDisabled = false,
  onRename,
  onKill,
  onDelete,
  pinned = false,
  onPin,
  onNudgePin,
  onHideFromRail,
}: {
  remote?: boolean;
  remoteMachineNode?: string | null;
  onOpenMachineInSettings?: (node: string) => void;
  allowRemoteLifecycle?: boolean;
  openMode?: "session" | "dm";
  onOpenInMain?: () => void;
  /** "Open as tab in main" (the same open, as a deliberate tab). */
  onOpenAsTabInMain?: () => void;
  onOpenInRail?: () => void;
  onFloat?: () => void;
  onOpenDetails?: () => void;
  currentJobRole?: string | null;
  onSetJobRole?: (jobRoleId: string | null) => void;
  onDismissFailure?: () => void;
  onRestart?: () => void;
  restartDisabled?: boolean;
  onStop?: () => void;
  stopDisabled?: boolean;
  onResume?: () => void;
  resumeDisabled?: boolean;
  currentRuntimeMode?: "headed" | "headless" | null;
  onSwitchMode?: (mode: "headed" | "headless") => void;
  switchModeDisabled?: boolean;
  onRename?: () => void;
  onKill?: () => void;
  onDelete?: () => void;
  pinned?: boolean;
  /** Keep this agent at the top of the Workspace, or let it go. */
  onPin?: () => void;
  onNudgePin?: (by: -1 | 1) => void;
  /** hide this (remote) agent from the rail list only. */
  onHideFromRail?: () => void;
}) {
  const jobRoles = useJobRoles();
  const resolvedCurrent = resolveJobRole(jobRoles, currentJobRole);

  const opensAsDm = (openMode ?? (remote ? "dm" : "session")) === "dm";
  const allowLifecycle = !remote || allowRemoteLifecycle;
  const hasLifecycleActions = Boolean(
    allowLifecycle &&
      (onRestart || onStop || onResume || (onSwitchMode && currentRuntimeMode)),
  );
  const machineNode = remote ? remoteMachineNode?.trim() || null : null;
  return (
    <ContextMenuContent>
      {onOpenInMain ? (
        <ContextMenuItem onSelect={onOpenInMain}>
          {opensAsDm ? "Open DM in main" : "Open agent session in main"}
        </ContextMenuItem>
      ) : null}
      {onOpenAsTabInMain ? (
        // (Operator): the same open, tabbed in beside main's one thing
        // (r2.1: through the plugin's public nav door).
        <ContextMenuItem onSelect={onOpenAsTabInMain}>
          Open as tab in main
        </ContextMenuItem>
      ) : null}
      {onOpenInRail ? (
        <ContextMenuItem data-desktop-rail-action="" onSelect={onOpenInRail}>
          {opensAsDm ? "Open DM in rail" : "Open agent session in rail"}
        </ContextMenuItem>
      ) : null}
      {onFloat ? (
        <ContextMenuItem data-desktop-rail-action="" onSelect={onFloat}>Float</ContextMenuItem>
      ) : null}
      {onOpenDetails ? (
        <ContextMenuItem onSelect={onOpenDetails}>Details</ContextMenuItem>
      ) : null}
      {machineNode && onOpenMachineInSettings ? (
        <ContextMenuItem onSelect={() => onOpenMachineInSettings(machineNode)}>
          {`Open ${machineNode} in Settings`}
        </ContextMenuItem>
      ) : null}
      {onOpenInMain ||
      onOpenAsTabInMain ||
      onOpenInRail ||
      onOpenDetails ||
      (machineNode && onOpenMachineInSettings) ? (
        <ContextMenuSeparator />
      ) : null}
      {onPin ? (
        <ContextMenuItem onSelect={onPin}>{pinned ? "Unpin" : "Pin to the top"}</ContextMenuItem>
      ) : null}
      {onNudgePin ? (
        <>
          <ContextMenuItem onSelect={() => onNudgePin(-1)}>Move up</ContextMenuItem>
          <ContextMenuItem onSelect={() => onNudgePin(1)}>Move down</ContextMenuItem>
        </>
      ) : null}
      {!remote && onSetJobRole ? (
        <ContextMenuSub>
          <ContextMenuSubTrigger>Job role</ContextMenuSubTrigger>
          <ContextMenuSubContent>
            {jobRoles.map((role) => {
              const selected = Boolean(
                resolvedCurrent && !resolvedCurrent.custom && resolvedCurrent.id === role.id,
              );
              return (
                <ContextMenuItem
                  key={role.id}
                  data-checked={selected ? "true" : "false"}
                  onSelect={() => onSetJobRole(role.id)}
                >
                  <span className="nx-menu-role-row">
                    <JobRoleIcon
                      icon={role.icon}
                      size={13}
                      style={{ color: jobRoleColorVar(role.color) }}
                    />
                    <span className="nx-menu-role-label">{role.label}</span>
                    {selected ? (
                      <Check size={13} className="nx-menu-role-check" aria-hidden="true" />
                    ) : null}
                  </span>
                </ContextMenuItem>
              );
            })}
            {jobRoles.length > 0 ? <ContextMenuSeparator /> : null}
            <ContextMenuItem
              disabled={!currentJobRole?.trim()}
              onSelect={() => onSetJobRole(null)}
            >
              None (clear)
            </ContextMenuItem>
          </ContextMenuSubContent>
        </ContextMenuSub>
      ) : null}
      {onDismissFailure ? (
        <ContextMenuItem onSelect={onDismissFailure}>Dismiss failure</ContextMenuItem>
      ) : null}
      {allowLifecycle && onRestart ? (
        <ContextMenuItem onSelect={onRestart} disabled={restartDisabled}>
          Restart agent
        </ContextMenuItem>
      ) : null}
      {allowLifecycle && onStop ? (
        <ContextMenuItem onSelect={onStop} disabled={stopDisabled}>
          Stop agent
        </ContextMenuItem>
      ) : null}
      {allowLifecycle && onResume ? (
        <ContextMenuItem onSelect={onResume} disabled={resumeDisabled}>
          Resume agent
        </ContextMenuItem>
      ) : null}
      {allowLifecycle && onSwitchMode && currentRuntimeMode ? (
        <ContextMenuItem
          onSelect={() =>
            onSwitchMode(currentRuntimeMode === "headed" ? "headless" : "headed")
          }
          disabled={switchModeDisabled}
        >
          {currentRuntimeMode === "headed"
            ? "Switch to headless"
            : "Switch to headed"}
        </ContextMenuItem>
      ) : null}
      {hasLifecycleActions ? <ContextMenuSeparator /> : null}
      {!remote && onRename ? (
        <ContextMenuItem onSelect={onRename}>Rename agent</ContextMenuItem>
      ) : null}
      {allowLifecycle && onKill ? (
        <ContextMenuItem onSelect={onKill}>Kill runtime</ContextMenuItem>
      ) : null}
      {allowLifecycle && onDelete ? (
        <>
          {(!remote && onRename) || onKill ? <ContextMenuSeparator /> : null}
          <ContextMenuItem variant="destructive" onSelect={onDelete}>
            Delete agent…
          </ContextMenuItem>
        </>
      ) : null}
      {onHideFromRail ? (
        <ContextMenuItem onSelect={onHideFromRail}>Hide from rail</ContextMenuItem>
      ) : null}
    </ContextMenuContent>
  );
}

/** Shared Job role submenu for DropdownMenu (LinkRow kebab menu). */
export function AgentJobRoleDropdownSubmenu({
  currentJobRole,
  disabled = false,
  onSetJobRole,
}: {
  currentJobRole?: string | null;
  disabled?: boolean;
  onSetJobRole: (jobRoleId: string | null) => void;
}) {
  const jobRoles = useJobRoles();
  const resolvedCurrent = resolveJobRole(jobRoles, currentJobRole);

  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger disabled={disabled}>Job role</DropdownMenuSubTrigger>
      <DropdownMenuSubContent>
        {jobRoles.map((role) => {
          const selected = Boolean(
            resolvedCurrent && !resolvedCurrent.custom && resolvedCurrent.id === role.id,
          );
          return (
            <DropdownMenuItem
              key={role.id}
              data-checked={selected ? "true" : "false"}
              onSelect={() => onSetJobRole(role.id)}
            >
              <span className="nx-menu-role-row">
                <JobRoleIcon
                  icon={role.icon}
                  size={13}
                  style={{ color: jobRoleColorVar(role.color) }}
                />
                <span className="nx-menu-role-label">{role.label}</span>
                {selected ? (
                  <Check size={13} className="nx-menu-role-check" aria-hidden="true" />
                ) : null}
              </span>
            </DropdownMenuItem>
          );
        })}
        {jobRoles.length > 0 ? <DropdownMenuSeparator /> : null}
        <DropdownMenuItem
          disabled={!currentJobRole?.trim()}
          onSelect={() => onSetJobRole(null)}
        >
          None (clear)
        </DropdownMenuItem>
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}

export function AgentLifecycleDialog({
  state,
  onCancel,
  onConfirm,
}: {
  state: AgentLifecycleState;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  if (!state || typeof document === "undefined") return null;
  const deleting = state.action === "delete";
  const description = deleting
    ? `This permanently removes ${state.name}'s daemon-owned identity. Durable PACT history is preserved.`
    : `This stops ${state.name}'s live process. Its durable identity and history stay available to resume.`;
  return createPortal(
    <ConfirmDialog
      open
      title={
        deleting ? `Delete ${state.name}?` : `Kill ${state.name}'s runtime?`
      }
      description={description}
      error={state.error ? `Nexus rejected the action: ${state.error}` : null}
      confirmLabel={deleting ? "Delete agent" : "Kill runtime"}
      confirmContent={
        state.busy ? (deleting ? "Deleting…" : "Killing…") : undefined
      }
      destructive
      busy={state.busy}
      onConfirm={onConfirm}
      onCancel={onCancel}
    />,
    document.body,
  );
}

/**
 * Operator-only force-restart sequence for a busy or wedged runtime:
 * kill the live process first (preserving durable identity and session), then
 * resume the exact same session. Never resumes if kill fails.
 */
export async function forceRestartAgentSession({
  killAgent,
  runAgentLifecycleAction,
  source,
  target,
  agentName,
}: {
  killAgent: (source: string, authority?: { node?: string | null }) => Promise<unknown>;
  runAgentLifecycleAction: (
    target: { gatewayUrl: string; agentId: string; sessionId: string; node?: string },
    action: "resume",
    context?: { agentName?: string },
  ) => Promise<unknown>;
  source: string;
  target: { gatewayUrl: string; agentId: string; sessionId: string; node?: string };
  agentName: string;
}): Promise<void> {
  const result = target.node
    ? await killAgent(source, { node: target.node })
    : await killAgent(source);
  if (result === false) {
    throw new Error(`Could not kill ${agentName}'s runtime.`);
  }
  await runAgentLifecycleAction(target, "resume", { agentName });
}

export function ForceRestartConfirmDialog({
  open,
  agentName,
  sessionId,
  reasonDetail,
  busy,
  error,
  onCancel,
  onConfirm,
}: {
  open: boolean;
  agentName: string;
  sessionId: string;
  reasonDetail?: string | null;
  busy: boolean;
  error: string | null;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  if (!open || typeof document === "undefined") return null;
  const reasonPrefix = reasonDetail?.trim() ? `${agentName} could not restart cleanly (${reasonDetail.trim()}). ` : "";
  const description = `${reasonPrefix}Force-restarting kills the current runtime and resumes the same session (${sessionId}). Any in-progress turn will be interrupted.`;
  return createPortal(
    <ConfirmDialog
      open
      title={`Restart ${agentName} now?`}
      description={description}
      error={error ? `Force restart failed: ${error}` : null}
      confirmLabel="Restart now"
      confirmContent={busy ? "Restarting…" : undefined}
      destructive
      busy={busy}
      onConfirm={onConfirm}
      onCancel={onCancel}
    />,
    document.body,
  );
}
