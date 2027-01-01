import { memo, useEffect, useRef, useState, type ReactNode } from "react";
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
  CodexTurnItem,
  MessageItem,
  ToolGroupItem,
  ToolLayoutState,
} from "./types";
import {
  isNonForkableOverseerContext,
  isToolGroupOpen,
  toolOpenCallsForGroup,
} from "./toolLayoutHelpers";
import "./history.css";

/** What a version of the chat draws in its own way. Everything it leaves out stays as it is here. */
export type TurnParts = {
  renderKind(row: MessageItem): MessageItem["renderKind"];
  /** Draws a message whole, or null to leave it to the row. */
  message(item: Extract<CodexTurnItem, { kind: "message" }>): ReactNode;
  drawText(text: string, draw: (text: string) => ReactNode): ReactNode;
  below?: ReactNode;
  tools(item: ToolGroupItem): ReactNode;
};

export function renderCodexTurn({
  parts,
  contentWidth,
  minimizedAuxiliaryRows,
  onAuxiliaryMinimizedChange,
  onBranchFromMessage,
  branchDisabled,
  branchDisabledReason,
  onEditFromMessage,
  onLoadFullBlock,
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
  parts?: TurnParts;
  contentWidth: number;
  minimizedAuxiliaryRows: ReadonlySet<string>;
  onAuxiliaryMinimizedChange: (id: string, minimized: boolean) => void;
  onBranchFromMessage: (messageOrdinal: number, messageId: string) => Promise<void>;
  branchDisabled: boolean;
  branchDisabledReason?: string;
  onEditFromMessage?: (
    messageOrdinal: number,
    messageId: string,
    content: string,
  ) => Promise<void>;
  onLoadFullBlock?: (blockId: string) => Promise<boolean>;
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
  if (turn.kind === "preview") {
    return (
      <div className="u-stack u-gap-3" data-assistant-preview="" {...{ inert: "" }}>
        <ChatTurn
          role="assistant"
          content={turn.text}
          layoutWidth={contentWidth}
          streaming
          preview
          drawText={parts?.drawText}
          assistantMarkdownComponents={assistantMarkdownComponents}
          assistantMarkdownTransform={assistantMarkdownTransform}
        />
      </div>
    );
  }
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
                {parts?.message(item) ?? <ChatTurn
                  rowId={item.item.id}
                  role={item.item.role}
                  content={item.item.content}
                  timestamp={item.item.timestamp}
                  metadata={item.item.metadata}
                  auxiliarySurface={item.item.auxiliarySurface}
                  chatKind={item.item.chatKind}
                  renderKind={parts ? parts.renderKind(item.item) : item.item.renderKind}
                  drawText={parts?.drawText}
                  below={parts?.below}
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
                    item.item.role === "user"
                      ? onEditFromMessage
                      : undefined
                  }
                  onUndoFromMessage={onUndoFromMessage}
                />}
                {item.item.metadata?.bridgeTruncated === true &&
                typeof item.item.metadata?.bridgeBlockId === "string" &&
                onLoadFullBlock ? (
                  <TruncatedBlockExpand
                    blockId={item.item.metadata.bridgeBlockId}
                    onLoadFullBlock={onLoadFullBlock}
                  />
                ) : null}
                {item.item.role !== "user" &&
                item.item.metadata?.bridgeUnsaved === true &&
                item.item.metadata?.turnEnded === true ? (
                  <DelayedUnsavedMark
                    finalizedAt={numberMetadata(item.item.metadata?.bridgeFinalizedAt)}
                  />
                ) : null}
                <MessageComponents messageId={item.item.id} />
              </div>
            );
          case "tool-call-group":
            return parts?.tools(item.item) ?? (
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

const TruncatedBlockExpand = memo(function TruncatedBlockExpand({
  blockId,
  onLoadFullBlock,
}: {
  blockId: string;
  onLoadFullBlock: (blockId: string) => Promise<boolean>;
}) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const handleExpand = async () => {
    if (loading) return;
    setLoading(true);
    setError(null);
    try {
      const ok = await onLoadFullBlock(blockId);
      if (!ok) {
        setError("Could not load the rest of this message.");
      }
    } catch (caught) {
      const detail = caught instanceof Error && caught.message ? caught.message : "";
      setError(detail ? `Could not load the rest of this message (${detail}).` : "Could not load the rest of this message.");
    } finally {
      setLoading(false);
    }
  };
  return (
    <div className="lens-chat-long-end" data-truncated-block-expand={blockId}>
      <button
        type="button"
        className="lens-chat-quiet-button"
        disabled={loading}
        onClick={() => void handleExpand()}
      >
        {loading ? "Loading..." : error ? "Try again" : "Show all"}
      </button>
      {error ? (
        <span role="alert" data-truncated-block-error>
          {error}
        </span>
      ) : null}
    </div>
  );
});

export const UNSAVED_HISTORY_GRACE_MS = 10_000;

function unsavedGraceRemainingMs(
  finalizedAt: number | null,
  fallbackStartMs: number,
  nowMs: number,
): number {
  const anchor = finalizedAt !== null && finalizedAt > 0 ? finalizedAt : fallbackStartMs;
  const elapsed = nowMs - anchor;
  if (elapsed >= UNSAVED_HISTORY_GRACE_MS) return 0;
  return Math.max(0, UNSAVED_HISTORY_GRACE_MS - Math.max(0, elapsed));
}

export const DelayedUnsavedMark = memo(function DelayedUnsavedMark({
  finalizedAt,
}: {
  finalizedAt: number | null;
}) {
  const fallbackStartRef = useRef<number>(Date.now());
  const [visible, setVisible] = useState<boolean>(
    () => unsavedGraceRemainingMs(finalizedAt, fallbackStartRef.current, Date.now()) === 0,
  );

  useEffect(() => {
    const remaining = unsavedGraceRemainingMs(finalizedAt, fallbackStartRef.current, Date.now());
    if (remaining === 0) {
      setVisible(true);
      return;
    }
    setVisible(false);
    const timer = setTimeout(() => setVisible(true), remaining);
    return () => clearTimeout(timer);
  }, [finalizedAt]);

  if (!visible) return null;
  return (
    <div
      className="text-[11px] text-muted-foreground/65 mt-0.5 px-1"
      data-bridge-unsaved="true"
    >
      Not saved to history yet
    </div>
  );
});
