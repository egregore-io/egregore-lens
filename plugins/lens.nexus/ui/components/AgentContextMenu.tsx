import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEventHandler,
} from "react";
import { createPortal } from "react-dom";
import { ConfirmDialog } from "@/ui/design/patterns/frames";
import {
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
} from "@/ui/design/primitives/overlays";
import type { NexusMember } from "../model";
import { isRosterCurrentForAuthority, type NexusSnapshot } from "../store";

export type ValidatedAgentOpenTarget = {
  name: string;
  authority: {
    agentId: string;
    sessionId: string;
    gatewayUrl: string;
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
  if (!agentId || !sessionId) return null;
  const currentMember = snapshot.members.find(
    (candidate) =>
      candidate.agentId === agentId && candidate.sessionId === sessionId,
  );
  if (!currentMember) return null;
  return {
    name: currentMember.name,
    authority: {
      agentId,
      sessionId,
      gatewayUrl: expectedGateway,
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
  busy: boolean;
  error: string | null;
  sourceKey: string | null;
} | null;

export type AgentLifecycleUi = {
  renameAgent?(
    source: string,
    currentName: string,
    nextName: string,
  ): Promise<string | null>;
  killAgent?(source: string): Promise<void>;
  deleteAgent?(source: string, currentName: string): Promise<void>;
};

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
      if (offline || (canDispatchRef.current && !canDispatchRef.current())) {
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
      if (offline || (canDispatchRef.current && !canDispatchRef.current())) {
        return;
      }
      agentLifecycleBusy.current = false;
      setAgentLifecycle({
        action: "kill",
        source: agentLifecycleSource(member),
        name: member.name,
        busy: false,
        error: null,
        sourceKey: latestSourceKey.current,
      });
    },
    [offline],
  );

  const startDelete = useCallback(
    (member: NexusMember) => {
      if (offline || (canDispatchRef.current && !canDispatchRef.current())) {
        return;
      }
      agentLifecycleBusy.current = false;
      setAgentLifecycle({
        action: "delete",
        source: agentDeleteSource(member),
        name: member.name,
        busy: false,
        error: null,
        sourceKey: latestSourceKey.current,
      });
    },
    [offline],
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
      (canDispatchRef.current && !canDispatchRef.current())
    ) {
      setAgentLifecycle(null);
      return;
    }
    if (agentLifecycle.action === "kill" && !ui.killAgent) return;
    if (agentLifecycle.action === "delete" && !ui.deleteAgent) return;
    agentLifecycleBusy.current = true;
    const capturedSourceKey = agentLifecycle.sourceKey;
    const pending = { ...agentLifecycle, busy: true, error: null };
    setAgentLifecycle(pending);
    try {
      if (pending.action === "kill") {
        await ui.killAgent!(pending.source);
      } else {
        const stableSource = pending.source.trim();
        if (!stableSource) {
          throw new Error("Cannot delete agent without a stable agent id.");
        }
        await ui.deleteAgent!(stableSource, pending.name);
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
  onOpenInMain,
  onOpenInRail,
  onRename,
  onKill,
  onDelete,
}: {
  onOpenInMain?: () => void;
  onOpenInRail?: () => void;
  onRename: () => void;
  onKill: () => void;
  onDelete: () => void;
}) {
  return (
    <ContextMenuContent>
      {onOpenInMain ? (
        <ContextMenuItem onSelect={onOpenInMain}>
          Open agent session in main
        </ContextMenuItem>
      ) : null}
      {onOpenInRail ? (
        <ContextMenuItem onSelect={onOpenInRail}>
          Open agent session in rail
        </ContextMenuItem>
      ) : null}
      {onOpenInMain || onOpenInRail ? <ContextMenuSeparator /> : null}
      <ContextMenuItem onSelect={onRename}>Rename agent</ContextMenuItem>
      <ContextMenuItem onSelect={onKill}>Kill runtime</ContextMenuItem>
      <ContextMenuSeparator />
      <ContextMenuItem variant="destructive" onSelect={onDelete}>
        Delete agent…
      </ContextMenuItem>
    </ContextMenuContent>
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
