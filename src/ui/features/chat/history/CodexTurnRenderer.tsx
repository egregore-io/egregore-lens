import { memo } from "react";
import { humanErrorMessage } from "@/lib/humanErrors";
import { ChatTurn } from "../rows/ChatTurn";
import { RegistryComponent } from "../rendering/componentRegistry";
import { useAguiComponent } from "@/stores/session/sessions/runtime/aguiComponentStore";
import type { ToolCallGroup } from "@/lib/types";
import type { AssistantMarkdownComponents } from "../rendering/xmlRenderers";
import { EmptyState } from "@/ui/design/patterns";
import { ToolCallGroupRow } from "../rows/ToolCallGroupRow";
import { AuxiliaryBubbleRow } from "./AuxiliaryBubbleRow";
import { ThinkingDots } from "./ThinkingDots";
import type {
  CodexTurn,
  ToolLayoutState,
} from "./types";
import {
  isNonForkableOverseerContext,
  isToolGroupOpen,
  toolOpenCallsForGroup,
} from "./toolLayoutHelpers";
import "./history.css";

export function renderCodexTurn({
  contentWidth,
  minimizedAuxiliaryRows,
  onAuxiliaryMinimizedChange,
  onBranchFromMessage,
  branchDisabled,
  branchDisabledReason,
  onEditFromMessage,
  onToolCallOpenChange,
  onToolCallRawChange,
  onToolGroupOpenChange,
  onToggleAllToolGroups,
  isToolGroupFullyOpen,
  onUndoFromMessage,
  assistantMarkdownComponents,
  assistantMarkdownTransform,
  onInspectAuxiliary,
  panelDragging,
  rewindDisabled,
  rewindDisabledReason,
  toolLayout,
  turn,
}: {
  contentWidth: number;
  minimizedAuxiliaryRows: ReadonlySet<string>;
  onAuxiliaryMinimizedChange: (id: string, minimized: boolean) => void;
  onBranchFromMessage: (messageOrdinal: number, messageId: string) => Promise<void>;
  branchDisabled: boolean;
  branchDisabledReason?: string;
  onEditFromMessage: (
    messageOrdinal: number,
    messageId: string,
    content: string,
  ) => Promise<void>;
  onToolCallOpenChange: (id: string, open: boolean) => void;
  onToolCallRawChange: (id: string, raw: boolean) => void;
  onToolGroupOpenChange: (id: string, open: boolean) => void;
  /** Expand/collapse ONE group fully (the group + every call inside it). */
  onToggleAllToolGroups?: (group: ToolCallGroup) => void;
  isToolGroupFullyOpen?: (group: ToolCallGroup) => boolean;
  onUndoFromMessage: (messageOrdinal: number) => Promise<void>;
  assistantMarkdownComponents?: AssistantMarkdownComponents;
  assistantMarkdownTransform?: (content: string) => string;
  onInspectAuxiliary: (sessionId: string) => Promise<void>;
  panelDragging: boolean;
  rewindDisabled: boolean;
  rewindDisabledReason?: string;
  toolLayout: ToolLayoutState;
  turn: CodexTurn;
}) {
  if (turn.kind === "boot-error") {
    return (
      <div className="lens-history-boot-error">
        {humanErrorMessage(turn.error, "Could not start the session.")}
      </div>
    );
  }
  if (turn.kind === "empty") {
    return (
      <EmptyState
        className="u-flex-1"
        body={
          turn.booting
            ? "Starting the session runtime..."
            : "Start with an instruction."
        }
      />
    );
  }
  return (
    <div className="u-stack u-gap-3">
      {turn.items.map((item) => {
        switch (item.kind) {
          case "message":
            // The row marker lets transcript features (quoting) tell which
            // message a selection or right-click belongs to; it adds no box.
            return (
              <div
                key={item.key}
                className="lens-chat-row"
                data-chat-row-id={item.item.id}
              >
                <ChatTurn
                  role={item.item.role}
                  content={item.item.content}
                  timestamp={item.item.timestamp}
                  metadata={item.item.metadata}
                  auxiliarySurface={item.item.auxiliarySurface}
                  chatKind={item.item.chatKind}
                  renderKind={item.item.renderKind}
                  xmlKind={item.item.xmlKind}
                  layoutWidth={contentWidth}
                  streaming={item.streaming}
                  reasoningDurationMs={numberMetadata(
                    item.item.metadata?.reasoning_duration_ms,
                  )}
                  terminalStatus={terminalStatusMetadata(
                    item.item.metadata?.live_terminal_status,
                  )}
                  terminalError={stringMetadata(
                    item.item.metadata?.live_terminal_error,
                  )}
                  panelDragging={panelDragging}
                  assistantMarkdownComponents={assistantMarkdownComponents}
                  assistantMarkdownTransform={assistantMarkdownTransform}
                  rewindDisabled={rewindDisabled}
                  rewindDisabledReason={rewindDisabledReason}
                  branchDisabled={branchDisabled}
                  branchDisabledReason={branchDisabledReason}
                  messageOrdinal={item.messageOrdinal}
                  messageId={item.item.id}
                  onBranchFromMessage={
                    isNonForkableOverseerContext(item.item)
                      ? undefined
                      : onBranchFromMessage
                  }
                  onEditFromMessage={
                    // Edit rides the history add-on exactly like branch —
                    // chats without history actions (nexus agent/DM lanes)
                    // must not offer a pencil that can't do anything.
                    item.item.role === "user" && !branchDisabled
                      ? onEditFromMessage
                      : undefined
                  }
                  onUndoFromMessage={onUndoFromMessage}
                />
                <MessageComponents messageId={item.item.id} />
              </div>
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
                onToggleAll={
                  onToggleAllToolGroups
                    ? () => onToggleAllToolGroups(item.item)
                    : undefined
                }
                allOpen={isToolGroupFullyOpen?.(item.item) ?? false}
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

function numberMetadata(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function stringMetadata(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

function terminalStatusMetadata(value: unknown): "error" | null {
  return value === "error" ? "error" : null;
}

// Renders the typed ComponentDTO a turn emitted (correlated by message id == pact_id), if any.
// One subscriber per message row; most resolve to null (only assistant turns that emitted a
// `lens.component` event carry one).
const MessageComponents = memo(function MessageComponents({ messageId }: { messageId: string }) {
  const dto = useAguiComponent(messageId);
  if (!dto) return null;
  return (
    <div className="lens-chat-message-components">
      <RegistryComponent dto={dto} />
    </div>
  );
});
