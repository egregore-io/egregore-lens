import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { renderCodexTurn } from "@/ui/features/chat/history/CodexTurnRenderer";
import {
  emptyToolLayoutState,
  updateToolLayoutSet,
} from "@/ui/features/chat/history/layoutEstimates";
import type { ToolLayoutState } from "@/ui/features/chat/history/types";
import type { AssistantMarkdownComponents } from "@/ui/features/chat/rendering/xmlRenderers";
import { chatRowsToRenderableTurns } from "../adapters/chatRowsToRenderableTurns";
import type { LensChatViewModel } from "../adapters/chatContractAdapter";
import { isNearBottom, shouldVirtualizeTurns } from "./messageViewLogic";

export type LensMessageViewProps = {
  viewModel: LensChatViewModel;
  assistantMarkdownComponents?: AssistantMarkdownComponents;
  assistantMarkdownTransform?: (content: string) => string;
};

const STICK_TO_BOTTOM_PX = 120;
const MIN_CONTENT_WIDTH_PX = 320;

export function LensMessageView({
  assistantMarkdownComponents,
  assistantMarkdownTransform,
  viewModel,
}: LensMessageViewProps) {
  const [scrollEl, setScrollEl] = useState<HTMLDivElement | null>(null);
  const [toolLayout, setToolLayout] = useState<ToolLayoutState>(() =>
    emptyToolLayoutState(),
  );
  const [minimizedAuxiliaryRows, setMinimizedAuxiliaryRows] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const [contentWidth, setContentWidth] = useState(720);
  // Pinned-to-bottom intent captured from scroll events BEFORE rows grow, so a
  // large streaming chunk doesn't read a stale "far from bottom" height. Mirrors
  // CodexChatHistory tracking stick state from scroll events, not post-layout.
  const pinnedRef = useRef(true);
  // The single inner content wrapper for both the flat and virtual paths; its
  // height growth is the stick-to-bottom signal (see the ResizeObserver below).
  const contentRef = useRef<HTMLDivElement | null>(null);

  const turns = chatRowsToRenderableTurns({
    bootError: viewModel.bootError,
    inFlight: viewModel.inFlight,
    ready: viewModel.ready,
    readonlyBranchView: viewModel.readonlyBranchView,
    rows: viewModel.rows,
  });

  const virtualize = shouldVirtualizeTurns(turns.length, scrollEl);
  const virtualizer = useVirtualizer({
    count: virtualize ? turns.length : 0,
    getScrollElement: () => scrollEl,
    estimateSize: () => 240,
    overscan: 6,
    measureElement: (el) => el?.getBoundingClientRect().height ?? 0,
    getItemKey: (index) => turns[index]?.key ?? index,
  });

  const scrollToBottom = useCallback(() => {
    if (!scrollEl || turns.length === 0) return;
    if (virtualize) {
      virtualizer.scrollToIndex(turns.length - 1, { align: "end" });
    } else {
      scrollEl.scrollTop = scrollEl.scrollHeight;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scrollEl, virtualize, turns.length]);

  // Responsive content width for renderCodexTurn (parity with CodexChatHistory,
  // which measures its reading column, not the full scroll pane). Measuring the
  // centered column makes renderCodexTurn lay out at the width the user sees
  // instead of stretching turns to span the whole pane.
  useEffect(() => {
    const column = contentRef.current;
    if (!scrollEl || !column) return;
    const measure = () =>
      setContentWidth(Math.max(MIN_CONTENT_WIDTH_PX, column.clientWidth));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(column);
    return () => observer.disconnect();
  }, [scrollEl]);

  // Track pinned-to-bottom from scroll events; this fires as the user scrolls,
  // BEFORE the next content growth, so the stick effect reads the pre-growth intent.
  useEffect(() => {
    if (!scrollEl) return;
    const onScroll = () => {
      pinnedRef.current = isNearBottom(
        scrollEl.scrollHeight,
        scrollEl.scrollTop,
        scrollEl.clientHeight,
        STICK_TO_BOTTOM_PX,
      );
    };
    onScroll();
    scrollEl.addEventListener("scroll", onScroll, { passive: true });
    return () => scrollEl.removeEventListener("scroll", onScroll);
  }, [scrollEl]);

  // Land at the bottom when the THREAD identity changes (new session/chat), not
  // on every row-key change — two sessions can share a first-row shape, and
  // hydration can swap rows without changing the first key.
  const threadKey = viewModel.sessionId ?? viewModel.chatId;
  useLayoutEffect(() => {
    pinnedRef.current = true;
    // Drop cached turn heights from the previous thread before re-landing.
    // getItemKey already returns each turn's unique key (derived from row ids),
    // so different threads never reuse a key; measure() guarantees no stale cache.
    virtualizer.measure();
    scrollToBottom();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [threadKey, scrollEl]);

  // Stick to the bottom on ANY content-height growth — new turns AND streaming
  // tokens that grow the last row WITHOUT changing its key (a [lastKey, inFlight]
  // dep would miss intra-row token growth, since the key is stable and inFlight
  // stays true). A ResizeObserver on the single content wrapper is the growth
  // signal for both the flat and virtual paths (mirrors CopilotKit's total-size
  // growth detection). It scrolls only when the user was pinned before the growth.
  useEffect(() => {
    const content = contentRef.current;
    if (!content) return;
    const observer = new ResizeObserver(() => {
      if (pinnedRef.current) scrollToBottom();
    });
    observer.observe(content);
    return () => observer.disconnect();
  }, [scrollToBottom]);

  const renderTurn = useCallback(
    (turn: (typeof turns)[number]) =>
      renderCodexTurn({
        assistantMarkdownComponents,
        assistantMarkdownTransform,
        contentWidth,
        minimizedAuxiliaryRows,
        onAuxiliaryMinimizedChange: (id, minimized) =>
          setMinimizedAuxiliaryRows((previous) => {
            const next = new Set(previous);
            if (minimized) next.add(id);
            else next.delete(id);
            return next;
          }),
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
      }),
    [
      assistantMarkdownComponents,
      assistantMarkdownTransform,
      contentWidth,
      minimizedAuxiliaryRows,
      toolLayout,
      viewModel.branchFromMessage,
      viewModel.canRewind,
      viewModel.editMessage,
      viewModel.inFlight,
      viewModel.inspectAuxiliary,
      viewModel.undoFromMessage,
    ],
  );

  return (
    <div
      ref={setScrollEl}
      className="lens-copilot__messages"
      data-lens-copilot-messages
    >
      <div
        ref={contentRef}
        className="lens-copilot__column"
        style={
          virtualize
            ? {
                blockSize: virtualizer.getTotalSize(),
                position: "relative",
                inlineSize: "100%",
              }
            : undefined
        }
      >
        {virtualize
          ? virtualizer.getVirtualItems().map((item) => (
              <div
                key={turns[item.index].key}
                data-index={item.index}
                ref={virtualizer.measureElement}
                style={{
                  position: "absolute",
                  insetBlockStart: 0,
                  insetInlineStart: 0,
                  inlineSize: "100%",
                  transform: `translateY(${item.start}px)`,
                }}
              >
                <div className="lens-copilot__turn">
                  {renderTurn(turns[item.index])}
                </div>
              </div>
            ))
          : turns.map((turn) => (
              <div key={turn.key} className="lens-copilot__turn">
                {renderTurn(turn)}
              </div>
            ))}
      </div>
    </div>
  );
}
