import { useState } from "react";
import { renderCodexTurn } from "@/ui/features/chat/history/CodexTurnRenderer";
import {
  emptyToolLayoutState,
  updateToolLayoutSet,
} from "@/ui/features/chat/history/layoutEstimates";
import type { ToolLayoutState } from "@/ui/features/chat/history/types";
import { chatRowsToRenderableTurns } from "../adapters/chatRowsToRenderableTurns";
import type { LensChatViewModel } from "../adapters/chatContractAdapter";

export type LensMessageViewProps = {
  viewModel: LensChatViewModel;
};

export function LensMessageView({ viewModel }: LensMessageViewProps) {
  const [toolLayout, setToolLayout] = useState<ToolLayoutState>(() =>
    emptyToolLayoutState(),
  );
  const turns = chatRowsToRenderableTurns({
    bootError: viewModel.bootError,
    inFlight: viewModel.inFlight,
    ready: viewModel.ready,
    readonlyBranchView: viewModel.readonlyBranchView,
    rows: viewModel.rows,
  });

  return (
    <div className="lens-copilot__messages" data-lens-copilot-messages>
      {turns.map((turn) => (
        <div key={turn.key} className="lens-copilot__turn">
          {renderCodexTurn({
            assistantMarkdownComponents: undefined,
            assistantMarkdownTransform: undefined,
            contentWidth: 720,
            minimizedAuxiliaryRows: new Set(),
            onAuxiliaryMinimizedChange: () => {},
            onBranchFromMessage: viewModel.branchFromMessage,
            onEditFromMessage: viewModel.editMessage,
            onInspectAuxiliary: viewModel.inspectAuxiliary,
            onToolCallOpenChange: (id, open) =>
              setToolLayout((previous) =>
                updateToolLayoutSet(previous, "openCalls", id, open),
              ),
            onToolCallRawChange: (id, raw) =>
              setToolLayout((previous) =>
                updateToolLayoutSet(previous, "rawCalls", id, raw),
              ),
            onToolGroupOpenChange: (id, open) =>
              setToolLayout((previous) =>
                updateToolLayoutSet(previous, "openGroups", id, open),
              ),
            onUndoFromMessage: viewModel.undoFromMessage,
            panelDragging: false,
            rewindDisabled: !viewModel.canRewind || viewModel.inFlight,
            toolLayout,
            turn,
          })}
        </div>
      ))}
    </div>
  );
}
