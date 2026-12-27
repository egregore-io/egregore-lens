// The agent actions menu opened from a profile or agent preview "Actions"
// button: the same AgentContextMenuContent the rail rows use, on the exact
// agent/session binding, with the same lifecycle availability rules.
import { useRef, useSyncExternalStore } from "react";
import { MoreHorizontal } from "lucide-react";
import { ContextMenu, ContextMenuTrigger } from "@/ui/design/primitives/overlays";
import { Button } from "@/ui/design/primitives/controls";
import type { NexusUi } from "../runtime";
import { isRemoteMember, remoteNodeOf, type NexusMember, type NexusRuntime } from "../model";
import { openMachineInSettingsCommand } from "../nexusSettingsCommands";
import {
  agentLifecycleTargetKey,
  resolveAgentLifecycleAvailability,
} from "../agentLifecycle";
import { classifyRuntimeTransport } from "../sessionRuntimeMode";
import {
  AgentContextMenuContent,
  AgentLifecycleDialog,
  useAgentMenuActions,
} from "./AgentContextMenu";
import { useRestartConfirm } from "./RestartAgentSheet";

const NO_SUB = () => () => {};

export function memberBinding(m: NexusMember) {
  const node = remoteNodeOf(m);
  return {
    agentId: m.agentId ?? "",
    sessionId: m.sessionId,
    ...(node ? { node } : {}),
  };
}

export function AgentActionsMenu({
  ui,
  member,
  runtime,
  offline,
  compact = false,
}: {
  ui: NexusUi;
  member: NexusMember;
  runtime: NexusRuntime | null;
  offline: boolean;
  /** An icon-only trigger for list rows. */
  compact?: boolean;
}) {
  const anchor = useRef<HTMLSpanElement | null>(null);
  const menu = useAgentMenuActions(ui, offline);
  const snapshot = ui.store.getSnapshot();
  const ops = useSyncExternalStore(
    ui.agentLifecycle?.subscribe ?? NO_SUB,
    () => ui.agentLifecycle?.getSnapshot() ?? null,
    () => null,
  );
  const binding = memberBinding(member);
  const gatewayUrl = snapshot.status?.gatewayUrl ?? "";
  const op = ops?.get(
    agentLifecycleTargetKey(gatewayUrl, binding.agentId, binding.sessionId, binding.node),
  ) ?? null;
  const avail = resolveAgentLifecycleAvailability({
    status: snapshot.status,
    offline,
    member,
    runtime,
    operation: op,
  });
  const lifecycle =
    avail.authorized && avail.target && typeof ui.runAgentLifecycleAction === "function";
  const run = (action: "stop" | "resume") =>
    void ui.runAgentLifecycleAction(member, action).catch(() => undefined);
  const remote = isRemoteMember(member);
  const remoteNode = remoteNodeOf(member);
  const restartConfirm = useRestartConfirm(
    async (target) => {
      await ui.runAgentLifecycleAction(target, "restart");
    },
    (target) => ui.openAgentSession(target.name, memberBinding(target)),
  );
  return (
    <>
      <ContextMenu>
        <ContextMenuTrigger asChild>
          <span ref={anchor} className="nx-actions-anchor">
            <Button
              variant={compact ? "ghost" : "outline"}
              size={compact ? "icon-sm" : "default"}
              disabled={offline}
              aria-label={`Actions for ${member.name}`}
              onClick={(event) => {
                const rect = event.currentTarget.getBoundingClientRect();
                anchor.current?.dispatchEvent(
                  new MouseEvent("contextmenu", {
                    bubbles: true,
                    cancelable: true,
                    clientX: rect.left,
                    clientY: rect.bottom + 4,
                  }),
                );
              }}
            >
              <MoreHorizontal size={15} aria-hidden="true" />
              {compact ? null : "Actions"}
            </Button>
          </span>
        </ContextMenuTrigger>
        {!offline && (
          <AgentContextMenuContent
            remote={remote}
            remoteMachineNode={remoteNode}
            onOpenMachineInSettings={(node) => openMachineInSettingsCommand(ui, node)}
            onOpenInMain={() => ui.openAgentSession(member.name, binding)}
            onOpenAsTabInMain={() =>
              ui.openAgentSession(member.name, binding, { asTab: true })
            }
            onOpenInRail={() => ui.openAgentSessionInRail(member.name, binding)}
            onFloat={() => ui.openAgentSessionInRail(member.name, binding, "float")}
            onOpenDetails={() => ui.openAgentBrief(member.name, binding)}
            onRestart={lifecycle ? () => restartConfirm.request(member) : undefined}
            restartDisabled={!avail.canRestart}
            onStop={lifecycle ? () => run("stop") : undefined}
            stopDisabled={!avail.canStop}
            onResume={lifecycle ? () => run("resume") : undefined}
            resumeDisabled={!avail.canResume}
            currentRuntimeMode={
              runtime ? classifyRuntimeTransport(runtime.transport) : undefined
            }
            onKill={
              !remote && typeof ui.killAgent === "function"
                ? () => menu.startKill(member)
                : undefined
            }
            onDelete={!remote ? () => menu.startDelete(member) : undefined}
          />
        )}
      </ContextMenu>
      <AgentLifecycleDialog
        state={menu.agentLifecycle}
        onConfirm={menu.commitLifecycle}
        onCancel={menu.cancelLifecycle}
      />
    </>
  );
}
