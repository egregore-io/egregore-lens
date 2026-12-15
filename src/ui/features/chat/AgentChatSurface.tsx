import { useMemo } from "react";
import { Bot } from "lucide-react";
import { humanAgentStatusLabel, humanizeEnumToken, isOpaqueAgentId } from "@/lib/humanLabels";
import { useChatPaneContract } from "@/stores/session/chatPanes/useChatPaneContract";
import { useSessionAgentLanes } from "@/stores/session/agentLanes";
import type {
  ChatPaneBinding,
  PaneContributionRenderProps,
  WorkbenchPane,
} from "@/ui/workbench/protocol";
import { ChatPanel } from "./ChatPanel";

function stringParam(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function transcriptDurability(role: string | null | undefined): "durable" | "ephemeral" {
  return !role || role === "main" || role === "subagent" ? "durable" : "ephemeral";
}

function agentBinding(
  sessionId: string | null,
  agentId: string | null,
  role: string | null | undefined,
): ChatPaneBinding {
  return {
    resolverId: "egregore.session",
    target: {
      ...(sessionId ? { sessionId } : {}),
      ...(agentId ? { agentId } : {}),
    },
    bindingRef: {
      scope: sessionId
        ? { kind: "egregore.session", id: sessionId, label: sessionId }
        : undefined,
      subject: {
        kind: "egregore.agent",
        id: agentId ?? "main",
        label: agentId ?? "Main agent",
      },
      title: agentId ?? "Main agent",
    },
    metadata: {
      transcriptDurability: transcriptDurability(role),
    },
  };
}

export function AgentChatSurface({
  pane,
  paneId,
}: PaneContributionRenderProps) {
  const sessionId =
    stringParam(pane.sessionId) ?? stringParam(pane.params?.sessionId);
  const agentId = stringParam(pane.params?.agentId);
  const lanes = useSessionAgentLanes(sessionId ?? "");
  const lane = agentId ? lanes[agentId] ?? null : null;
  const displayAgent = agentId && !isOpaqueAgentId(agentId) ? agentId : "Agent";
  const displayRole = lane?.role ? humanizeEnumToken(lane.role) : "";
  const title = displayRole
    ? `${displayAgent} (${displayRole})`
    : displayAgent;
  const boundPane = useMemo<WorkbenchPane>(
    () => ({
      ...pane,
      title,
      sessionId: sessionId ?? pane.sessionId,
      chatBinding: agentBinding(sessionId, agentId, lane?.role ?? null),
      params: {
        ...pane.params,
        ...(sessionId ? { sessionId } : {}),
        ...(agentId ? { agentId } : {}),
      },
    }),
    [agentId, lane?.role, pane, sessionId, title],
  );
  const contract = useChatPaneContract({ pane: boundPane, paneId });

  return (
    <ChatPanel
      contract={contract}
      surfaceId={paneId}
      header={
        <div className="u-row u-gap-3 u-min-w-0">
          <Bot className="lens-chat-status-icon u-shrink-0" />
          <div className="u-min-w-0 u-flex-1">
            <div className="u-truncate">{title}</div>
            <div className="u-truncate">
              {humanAgentStatusLabel(lane?.status ?? contract.core.lifecycle.status)}
            </div>
          </div>
        </div>
      }
    />
  );
}
