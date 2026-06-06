import { ChatTurn } from "../rows/ChatTurn";
import { ToolCallGroupRow } from "../rows/ToolCallGroupRow";
import { AuxiliaryBubbleRow } from "./AuxiliaryBubbleRow";
import { EmptyState } from "./EmptyState";
import { ThinkingDots } from "./ThinkingDots";
import { isNonForkableOverseerContext } from "./layoutEstimates";
import type { ChatMessage } from "@/lib/types";
import type {
  CodexTurn,
  ToolLayoutState,
} from "./types";
import {
  isToolGroupOpen,
  toolOpenCallsForGroup,
} from "./layoutEstimates";

export function renderCodexTurn({
  contentWidth,
  minimizedAuxiliaryRows,
  onAuxiliaryMinimizedChange,
  onBranchFromMessage,
  onEditFromMessage,
  onToolCallOpenChange,
  onToolCallRawChange,
  onToolGroupOpenChange,
  onUndoFromMessage,
  onInspectAuxiliary,
  panelDragging,
  rewindDisabled,
  toolLayout,
  turn,
}: {
  contentWidth: number;
  minimizedAuxiliaryRows: ReadonlySet<string>;
  onAuxiliaryMinimizedChange: (id: string, minimized: boolean) => void;
  onBranchFromMessage: (messageOrdinal: number, messageId: string) => Promise<void>;
  onEditFromMessage: (
    messageOrdinal: number,
    messageId: string,
    content: string,
  ) => Promise<void>;
  onToolCallOpenChange: (id: string, open: boolean) => void;
  onToolCallRawChange: (id: string, raw: boolean) => void;
  onToolGroupOpenChange: (id: string, open: boolean) => void;
  onUndoFromMessage: (messageOrdinal: number) => Promise<void>;
  onInspectAuxiliary: (sessionId: string) => Promise<void>;
  panelDragging: boolean;
  rewindDisabled: boolean;
  toolLayout: ToolLayoutState;
  turn: CodexTurn;
}) {
  if (turn.kind === "boot-error") {
    return (
      <div className="rounded-md border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm text-destructive">
        {turn.error}
      </div>
    );
  }
  if (turn.kind === "empty") return <EmptyState booting={turn.booting} />;
  return (
    <div className="flex min-w-0 flex-col gap-4">
      {turn.items.map((item) => {
        switch (item.kind) {
          case "message":
            return (
              <ChatTurn
                key={item.key}
                role={item.item.role}
                content={item.item.content}
                timestamp={item.item.timestamp}
                auxiliarySurface={item.item.auxiliarySurface}
                chatKind={item.item.chatKind}
                renderKind={item.item.renderKind}
                xmlKind={item.item.xmlKind}
                layoutWidth={contentWidth}
                streaming={isLiveContentSegment(item.item)}
                panelDragging={panelDragging}
                rewindDisabled={rewindDisabled}
                onBranch={
                  isNonForkableOverseerContext(item.item)
                    ? undefined
                    : () => onBranchFromMessage(item.messageOrdinal, item.item.id)
                }
                onEdit={
                  item.item.role === "user"
                    ? () =>
                        onEditFromMessage(
                          item.messageOrdinal,
                          item.item.id,
                          item.item.content,
                        )
                    : undefined
                }
                onUndo={() => onUndoFromMessage(item.messageOrdinal)}
              />
            );
          case "streaming":
            return (
              <ChatTurn
                key={item.key}
                role="assistant"
                content={item.content}
                auxiliarySurface={null}
                renderKind={null}
                xmlKind={null}
                layoutWidth={contentWidth}
                streaming
                panelDragging={panelDragging}
              />
            );
          case "tool-call-group":
            return (
              <ToolCallGroupRow
                key={item.key}
                calls={item.item.calls}
                open={isToolGroupOpen(item.item, toolLayout)}
                openCalls={toolOpenCallsForGroup(item.item, toolLayout)}
                rawCalls={toolLayout.rawCalls}
                onOpenChange={(open) => onToolGroupOpenChange(item.item.id, open)}
                onCallOpenChange={onToolCallOpenChange}
                onCallRawChange={onToolCallRawChange}
              />
            );
          case "auxiliary":
            return (
              <AuxiliaryBubbleRow
                key={item.key}
                item={item.item}
                minimized={minimizedAuxiliaryRows.has(item.item.id)}
                onMinimizedChange={(minimized) =>
                  onAuxiliaryMinimizedChange(item.item.id, minimized)
                }
                onInspectAuxiliary={onInspectAuxiliary}
              />
            );
          case "thinking":
            return <ThinkingDots key={item.key} />;
        }
      })}
    </div>
  );
}

function isLiveContentSegment(message: ChatMessage): boolean {
  const metadata = message.metadata;
  return (
    metadata?.lens_ephemeral === "live_response_segment" &&
    metadata.channel === "content" &&
    metadata.pact_validation !== "committed"
  );
}
