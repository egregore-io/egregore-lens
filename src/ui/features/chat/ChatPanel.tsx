// ChatPanel — THE panel-level chat primitive (missing-primitives hunt; plan:
// the design notes). Every chat surface renders THIS:
// the shell root, the occlusion mechanics, the virtualized transcript
// (LensChatHistory), and the bottom-chrome structure that docks the composer.
//
// It is CONTRACT-fed: everything session-specific (overseer ring, watermark,
// hydration pill, draft hero, readonly banner, the session
// Composer until step 2 makes it contract-fed) arrives through slots from the
// caller. ChatSurface (sessions) and the nexus conversation both compose this
// one panel — same shell, same virtualization, same classes.
import { BOX_MOVES } from "./composer/boxMoves";
import { useRowsAfterGlide, useTranscriptOpening, useTranscriptReveal } from "./useTranscriptReveal";
import {
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type RefObject,
} from "react";
import {
  isLayoutResizeActive,
  subscribeLayoutResizeActive,
} from "@/ui/workbench/routing/panelDragSignals";
import { ChatFileOpenContext } from "@/ui/workbench/routing/openChatFile";
import { usePhoneLayout } from "@/ui/design/utils/phonePeek";
import { BlockReplyEditor } from "./quotes/BlockReplyEditor";
import { ChatTicketReferenceTarget, TicketReferenceTarget } from "@/ui/features/references/ReferenceScope";
import { useFrameHolds, useSurfaceFrameUnderAppHeader } from "@/ui/workbench/frame/surfaceHeader";
import { PanelSurface } from "@/ui/design/patterns";
import type { ChatContract, FooterStatusContract } from "@/ui/workbench/contracts";
import { LENS_HEADER_HEIGHT_VAR } from "@/ui/workbench/contracts";
import { recordPerfTrace } from "@/ui/dev/perfTrace";
import { LensChatHistory } from "./lens-copilot";
import {
  ChatRowRevealContext,
  INERT_CHAT_ROW_REVEAL,
  createChatRowReveal,
  useChatRowReveal,
} from "./lens-copilot/revealChatRow";
import { ChatContractProvider } from "./chatContractContext";
import { useTicketsReadAhead } from "@/ui/features/references/mentionedTickets";
import {
  ChatComposerOwnerProvider,
  createComposerInstanceId,
  isComposerElementDisplayed,
} from "./composer/composerRouting";
import { chatStillKey } from "./keptChatStills";
import { TranscriptStill, type ChatStill } from "./TranscriptStill";
import { FooterStatusBar } from "./FooterStatusBar";
import { ChatQuoteMenu } from "./quotes/ChatQuoteMenu";
import {
  ChatItemReplyTray,
  ChatQuoteNavigationContext,
  ChatQuoteTray,
  ChatReplyChip,
} from "./quotes/ChatQuoteCards";
import {
  ChatRowActionsContext,
  INERT_CHAT_ROW_ACTIONS,
} from "./quotes/chatReplies";
import {
  ChatAuxQuoteProvider,
  useChatAuxQuoteSlotState,
} from "./quotes/chatAuxQuoteContext";
import {
  ChatListItemRepliesContext,
  INERT_LIST_ITEM_REPLIES,
} from "./quotes/ListItemReply";
import { useChatQuotes } from "./quotes/useChatQuotes";
import type { AssistantMarkdownComponents } from "./rendering/xmlRenderers";
import { OperatorChatTranscript, useOperatorChatShellOpener, type OperatorChatRunScope } from "./rendering/operatorCodeRun";
import { operatorSessionShellKey, useOperatorShellSelection } from "@/ui/scaffolds/shell/operatorSessionSelection";
import { ChatTranscriptSkeleton } from "./ChatTranscriptSkeleton";
import "./chat-shell-chrome.css";
import "./chat-shell.css";

export type ChatPanelFooterStatus = {
  contract: FooterStatusContract;
  onPagerAction?(
    action: NonNullable<FooterStatusContract["pager"]>["action"],
  ): void;
  onTokenModeToggle?(): void;
};

export type ChatPanelProps = {
  contract: ChatContract;
  surfaceId?: string;
  className?: string;
  style?: CSSProperties;
  "data-chat-empty"?: string;
  /** A chat that was opened by its first message. That message stays where it is
   * while the answer comes in below it. */
  "data-opening-exchange"?: "awaiting" | "drawn";
  /** Optional panel-top chrome supplied by the surface. */
  header?: ReactNode;
  /**
   * Optional explicit top inset (px) above `header` and transcript occlusion.
   * When omitted, reads `--lens-header-height` (main floating app header).
   * Side-rail panes whose host already seats its own chrome pass `0`.
   */
  topChromeInsetPx?: number;
  /** Render the transcript (false while a pane awaits its session binding). */
  transcriptReady?: boolean;
  /** Changes only on whole transcript replacement. */
  transcriptPaintKey?: string;
  /** Gather already drew this transcript. Only the first mount is exempt. */
  transcriptAlreadyVisible?: boolean;
  /** The picture of a chat with the same rows that this one replaces. */
  transcriptStill?: RefObject<ChatStill | null>;
  /** Whose view of the chat this is, where that is proven. Without it no still is kept and none is shown. */
  stillSeenAs?: string | null;
  /** Measure cached rows while waiting for this visit's history read. */
  transcriptRefreshPending?: boolean;
  /** Shown in the transcript slot while `transcriptReady` is false. */
  transcriptFallback?: ReactNode;
  assistantMarkdownComponents?: AssistantMarkdownComponents;
  assistantMarkdownTransform?: (content: string) => string;
  /** Absolute overlays (overseer ring, watermark, hydration pill, hero). */
  overlays?: ReactNode;
  /** The docked composer region content (readonly banner OR composer). */
  composer?: ReactNode;
  /** Standard footer/status row derived by buildFooterStatusContract. */
  footerStatus?: ChatPanelFooterStatus | null;
};

export function ChatPanel({
  contract,
  surfaceId,
  className = "",
  style,
  header,
  topChromeInsetPx,
  transcriptReady = true,
  transcriptPaintKey,
  transcriptAlreadyVisible = false,
  transcriptRefreshPending = false,
  transcriptStill,
  stillSeenAs,
  transcriptFallback,
  assistantMarkdownComponents,
  assistantMarkdownTransform,
  overlays,
  composer,
  footerStatus,
  ...rest
}: ChatPanelProps) {
  const ticketTarget = useContext(ChatTicketReferenceTarget);
  const frameUnderAppHeader = useSurfaceFrameUnderAppHeader();
  useFrameHolds("chat");
  const bottomChromeRef = useRef<HTMLDivElement>(null);
  const bottomOcclusionElRef = useRef<HTMLDivElement>(null);
  const bottomOcclusionValueRef = useRef(148);
  const headerRef = useRef<HTMLDivElement>(null);
  const [chromeTopPx, setChromeTopPx] = useState(() =>
    typeof document !== "undefined"
      ? resolveCssLengthPx(LENS_HEADER_HEIGHT_VAR, 48)
      : 48,
  );
  const [headerHeightPx, setHeaderHeightPx] = useState(0);
  const [bottomOcclusionPx, setBottomOcclusionPx] = useState(148);
  const effectiveTopInsetPx =
    topChromeInsetPx !== undefined
      ? topChromeInsetPx
      : frameUnderAppHeader === false
        ? 0
        : chromeTopPx;
  // The transcript is occluded by the host top inset plus any panel header slot;
  // both are measured, never assumed.
  const topOcclusionPx = effectiveTopInsetPx + headerHeightPx;
  // Jump-to-message requests: the pane's own channel when one is provided
  // above (interactive elements), else one owned by this panel.
  const inheritedReveal = useChatRowReveal();
  const [ownReveal] = useState(createChatRowReveal);
  const [composerOwnerId] = useState(createComposerInstanceId);
  const rowReveal =
    inheritedReveal === INERT_CHAT_ROW_REVEAL ? ownReveal : inheritedReveal;
  // Quotes taken from this transcript wait above this panel's chat bar and
  // ride its next send (through the contract, never the composer's draft).
  const focusComposer = useCallback(() => {
    window.requestAnimationFrame(() => {
      // The chat bar's own box, never an answer line in the quote tray or an
      // interactive action card above it.
      const boxes =
        bottomChromeRef.current?.querySelectorAll<HTMLTextAreaElement>("textarea:not([disabled])") ?? [];
      for (const box of boxes) {
        if (
          box.closest(
            ".lens-chat-quote-tray-seat, .lens-chat-item-reply-tray, [data-aux-quote-band], [data-aux-action-card]",
          )
        ) {
          continue;
        }
        if (!isComposerElementDisplayed(box)) continue;
        box.focus();
        return;
      }
    });
  }, []);
  // An item reply's answer line, found by its row id (never a selector built
  // from the id, which may hold any character).
  const phone = usePhoneLayout();
  const [editing, edit] = useState<{ id: string; anchor: Element } | null>(null);
  const focusItem = useCallback((id: string, anchor?: Element) => {
    if (phone && anchor) {
      edit({ id, anchor });
      return;
    }
    window.requestAnimationFrame(() => {
      const rows = bottomChromeRef.current?.querySelectorAll<HTMLElement>("[data-item-reply-id]") ?? [];
      for (const row of rows) {
        if (row.getAttribute("data-item-reply-id") !== id) continue;
        row.querySelector<HTMLTextAreaElement>("textarea")?.focus();
        return;
      }
    });
  }, [phone]);
  const revealRow = useCallback(
    (rowId: string) => rowReveal.reveal(rowId),
    [rowReveal],
  );
  const chatQuotes = useChatQuotes({ contract, focusComposer, focusItem, revealRow });
  const currentReply = phone && editing && composer != null
    ? chatQuotes.items.find(item => item.id === editing.id) : null;
  useLayoutEffect(() => {
    if (!currentReply && editing) edit(null);
  }, [currentReply, editing]);
  const trayItems = useMemo(() => phone ? [] : chatQuotes.items, [phone, chatQuotes.items]);
  // Every turn reads these actions. They ask for the composer of the moment when they are pressed, so a contract that
  // is new with each piece of an answer does not draw all turns again.
  const composerNow = useRef(contract.core.composer);
  // Only what is on screen counts: a chat that is still being prepared must not receive them.
  useLayoutEffect(() => { composerNow.current = contract.core.composer; }, [contract.core.composer]);
  const canAct = composer != null && !contract.core.composer.readonly;
  const canRetry = contract.core.composer.retryOutgoing !== undefined;
  const canDismiss = contract.core.composer.dismissOutgoing !== undefined;
  const rowActionsValue = useMemo(
    () =>
      canAct
        ? {
            ...chatQuotes.rowActions,
            resendMessage: (text: string) => composerNow.current.submit({ text }),
            ...(canRetry ? { retryOutgoing: (rowId: string) => composerNow.current.retryOutgoing?.(rowId) } : {}),
            ...(canDismiss ? { dismissOutgoing: (rowId: string) => composerNow.current.dismissOutgoing?.(rowId) } : {}),
          }
        : INERT_CHAT_ROW_ACTIONS,
    [canAct, canDismiss, canRetry, chatQuotes.rowActions],
  );
  const auxQuoteSlot = useChatAuxQuoteSlotState({
    chatId: contract.core.identity.chatId,
    ownerId: composerOwnerId,
    quotes: chatQuotes.quotes,
    replyTarget: chatQuotes.replyTarget,
    items: trayItems,
    removeQuote: chatQuotes.removeQuote,
    clearReply: chatQuotes.clearReply,
    setItemAnswer: chatQuotes.setItemAnswer,
    removeItem: chatQuotes.removeItem,
    advanceItem: chatQuotes.advanceItem,
  });
  const activeFooterStatus = phone ? undefined : footerStatus;
  const footerStatusNode = activeFooterStatus ? (
    <FooterStatusBar
      contract={activeFooterStatus.contract}
      onPagerAction={activeFooterStatus.onPagerAction}
      onTokenModeToggle={activeFooterStatus.onTokenModeToggle}
    />
  ) : null;
  const identity = contract.core.identity;
  const shellSessionKey = identity.presentation !== "thread" && identity.scope !== "readonly-branch"
    ? operatorSessionShellKey(identity.operatorSession)
    : null;
  const shellFrame = useOperatorShellSelection(shellSessionKey);
  const { chatId, sourceKey, sourceKeyNow, projectId } = identity;
  const localSessionFolder = identity.operatorSession?.localSessionFolder;
  const retryLocalSessionFolder = identity.operatorSession?.retryLocalSessionFolder;
  const projectIsCurrent = identity.operatorSession?.kind === "native"
    ? identity.operatorSession.projectIsCurrent
    : undefined;
  const hasComposer = composer != null;
  const operatorChatVisit = useMemo<OperatorChatRunScope | null>(() =>
    hasComposer && shellFrame && shellSessionKey &&
    (!sourceKeyNow || (sourceKey && sourceKeyNow() === sourceKey))
      ? { sessionKey: shellSessionKey, frame: shellFrame, projectId, localSessionFolder, retryLocalSessionFolder, projectIsCurrent, sourceKey, sourceKeyNow, chatId }
      : null,
  [hasComposer, shellFrame, shellSessionKey, projectId, localSessionFolder, retryLocalSessionFolder, projectIsCurrent, sourceKey, sourceKeyNow, chatId]);
  useOperatorChatShellOpener(operatorChatVisit);

  useLayoutEffect(() => {
    let pendingAfterDrag = false;
    let rafId = 0;
    const update = () => {
      rafId = 0;
      const next = resolveCssLengthPx(LENS_HEADER_HEIGHT_VAR, 48);
      setChromeTopPx((previous) => {
        if (Math.abs(previous - next) < 1) return previous;
        recordPerfTrace("chatSurface.topOcclusionChange", Math.abs(next - previous), {
          from: previous,
          to: next,
        });
        return next;
      });
    };
    const schedule = () => {
      if (rafId) return;
      if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
        rafId = window.requestAnimationFrame(update);
      } else {
        update();
      }
    };
    const onResize = () => {
      if (isLayoutResizeActive()) {
        pendingAfterDrag = true;
        return;
      }
      schedule();
    };
    update();
    const observer = new ResizeObserver(onResize);
    observer.observe(document.documentElement);
    window.addEventListener("lens:appearance-changed", schedule);
    const unsubDrag = subscribeLayoutResizeActive((active) => {
      if (!active && pendingAfterDrag) {
        pendingAfterDrag = false;
        schedule();
      }
    });
    return () => {
      if (rafId && typeof window !== "undefined" && typeof window.cancelAnimationFrame === "function") {
        window.cancelAnimationFrame(rafId);
      }
      observer.disconnect();
      window.removeEventListener("lens:appearance-changed", schedule);
      unsubDrag();
    };
  }, []);

  useLayoutEffect(() => {
    const node = headerRef.current;
    if (!node) {
      setHeaderHeightPx((prev) => (prev === 0 ? prev : 0));
      return;
    }
    let pendingAfterDrag = false;
    let rafId = 0;
    const applyHeight = (rawHeight: number) => {
      const next = Math.ceil(rawHeight);
      setHeaderHeightPx((previous) => (previous === next ? previous : next));
    };
    const update = () => {
      rafId = 0;
      applyHeight(node.getBoundingClientRect().height);
    };
    const schedule = () => {
      if (rafId) return;
      if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
        rafId = window.requestAnimationFrame(update);
      } else {
        update();
      }
    };
    const onResize = (entries?: ResizeObserverEntry[]) => {
      if (isLayoutResizeActive()) {
        pendingAfterDrag = true;
        return;
      }
      const entry = entries?.[0];
      const boxHeight = entry?.borderBoxSize?.[0]?.blockSize ?? entry?.contentRect?.height;
      if (typeof boxHeight === "number" && Number.isFinite(boxHeight) && boxHeight > 0) {
        applyHeight(boxHeight);
        return;
      }
      schedule();
    };
    update();
    const observer = new ResizeObserver(onResize);
    observer.observe(node);
    const unsubDrag = subscribeLayoutResizeActive((active) => {
      if (!active && pendingAfterDrag) {
        pendingAfterDrag = false;
        schedule();
      }
    });
    return () => {
      if (rafId && typeof window !== "undefined" && typeof window.cancelAnimationFrame === "function") {
        window.cancelAnimationFrame(rafId);
      }
      observer.disconnect();
      unsubDrag();
    };
  }, [header != null]);

  useLayoutEffect(() => {
    const node = bottomChromeRef.current;
    if (!node) return;
    let pendingAfterDrag = false;
    let rafId = 0;
    let stateRafId = 0;
    const syncState = () => {
      stateRafId = 0;
      const next = bottomOcclusionValueRef.current;
      setBottomOcclusionPx((previous) => (Math.abs(previous - next) < 1 ? previous : next));
    };
    const scheduleStateSync = () => {
      if (stateRafId) return;
      if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
        stateRafId = window.requestAnimationFrame(syncState);
      } else {
        syncState();
      }
    };
    const applyHeight = (rawHeight: number) => {
      const next = Math.ceil(rawHeight);
      const previous = bottomOcclusionValueRef.current;
      if (Math.abs(previous - next) < 1) return;
      bottomOcclusionValueRef.current = next;
      // Write occlusion geometry directly so growing the message box updates
      // room before the next picture without running flushSync or re-rendering
      // the full chat panel inside ResizeObserver.
      if (bottomOcclusionElRef.current) {
        bottomOcclusionElRef.current.style.height = `${next}px`;
      }
      const root = node.parentElement;
      if (root) {
        root.style.setProperty("--lens-copilot-bottom-occlusion", `${next}px`);
        // The chat has a copy of its own, which React writes only for the next picture.
        root.querySelector<HTMLElement>(".lens-copilot")?.style.setProperty("--lens-copilot-bottom-occlusion", `${next}px`);
      }
      recordPerfTrace("chatSurface.bottomOcclusionChange", Math.abs(next - previous), {
        from: previous,
        to: next,
      });
      scheduleStateSync();
    };
    const update = () => {
      rafId = 0;
      const height = node.getBoundingClientRect().height;
      if (height > 0) {
        applyHeight(height);
      }
    };
    const schedule = () => {
      if (rafId) return;
      if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
        rafId = window.requestAnimationFrame(update);
      } else {
        update();
      }
    };
    const onResize = (entries?: ResizeObserverEntry[]) => {
      if (isLayoutResizeActive()) {
        pendingAfterDrag = true;
        return;
      }
      const entry = entries?.[0];
      const boxHeight = entry?.borderBoxSize?.[0]?.blockSize ?? entry?.contentRect?.height;
      if (typeof boxHeight === "number" && Number.isFinite(boxHeight) && boxHeight > 0) {
        applyHeight(boxHeight);
        return;
      }
      schedule();
    };
    update();
    const observer = new ResizeObserver(onResize);
    observer.observe(node);
    node.addEventListener(BOX_MOVES, update);
    const unsubDrag = subscribeLayoutResizeActive((active) => {
      if (!active && pendingAfterDrag) {
        pendingAfterDrag = false;
        schedule();
      }
    });
    return () => {
      if (rafId && typeof window !== "undefined" && typeof window.cancelAnimationFrame === "function") {
        window.cancelAnimationFrame(rafId);
      }
      if (stateRafId && typeof window !== "undefined" && typeof window.cancelAnimationFrame === "function") {
        window.cancelAnimationFrame(stateRafId);
      }
      observer.disconnect();
      node.removeEventListener(BOX_MOVES, update);
      unsubDrag();
    };
  }, []);

  const rows = contract.core.transcript.rows;
  useTicketsReadAhead(rows);
  const pagination = contract.core.transcript.pagination;
  const lastSent = lastSentRow(rows);
  const sentBefore = useRef(lastSent);
  const sent = lastSent !== undefined && lastSent !== sentBefore.current;
  const { phase, soon, still } = useTranscriptReveal(bottomChromeRef, chatId, transcriptPaintKey, transcriptReady, transcriptFallback != null, transcriptAlreadyVisible, transcriptRefreshPending,
    { key: stillSeenAs ? chatStillKey(chatId, stillSeenAs) : null, more: Boolean(pagination?.hasBefore || pagination?.loadingBefore), sent });
  const ownStill = useRef(still);
  ownStill.current = still;
  const buildsRows = useRowsAfterGlide(transcriptReady, still !== null, sent);
  useTranscriptOpening(bottomChromeRef, chatId, transcriptPaintKey,
    // A settled error withholds the empty transcript and has no loader left to paint.
    transcriptReady ? !transcriptRefreshPending && phase === "shown" : transcriptFallback == null,
    rows.length, rows.at(-1)?.id);
  // Only for the change from that chat to this one, never for a later one.
  const replaces = useRef(Boolean(transcriptStill));
  if (phase === "shown") replaces.current = false;
  const revealActive = phase === "revealing" && !replaces.current;
  const prefersReducedMotion =
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const panelStyle = useMemo(
    () =>
      ({
        ...style,
        "--lens-copilot-top-occlusion": `${Math.max(0, Math.ceil(topOcclusionPx))}px`,
        "--lens-copilot-bottom-occlusion": `${Math.max(0, Math.ceil(bottomOcclusionValueRef.current))}px`,
      }) as CSSProperties,
    [bottomOcclusionPx, style, topOcclusionPx],
  );

  return (
    <TicketReferenceTarget.Provider value={ticketTarget}>
    <ChatRowRevealContext.Provider value={rowReveal}>
    <ChatQuoteNavigationContext.Provider value={chatQuotes.navigation}>
    <ChatRowActionsContext.Provider value={rowActionsValue}>
    <ChatComposerOwnerProvider ownerId={composerOwnerId}>
    <ChatAuxQuoteProvider slot={auxQuoteSlot}>
    <ChatContractProvider contract={chatQuotes.quotedContract}>
    <PanelSurface
      className={`lens-chat-shell-root u-relative ${className}`.trim()}
      onClick={phone ? event => {
        if (event.defaultPrevented || window.getSelection()?.toString()) return;
        const target = event.target as Element;
        if (target.closest("button,a,input,textarea,select,pre,code,[contenteditable],[role=button],[role=link]")) return;
        const block = target.closest("[data-list-item-reply]");
        block?.querySelector<HTMLButtonElement>(":scope > .lens-list-item-reply")?.click();
      } : undefined}
      style={panelStyle}
      {...rest}
    >
      {overlays}
      {currentReply && editing && <BlockReplyEditor key={currentReply.instance}
        item={currentReply} anchor={editing.anchor} onChange={chatQuotes.setItemAnswer}
        onClose={() => {
          edit(null);
          if (!currentReply.answer.trim()) chatQuotes.removeItem(currentReply.id);
        }} />}
      {header ? (
        <div
          ref={headerRef}
          className="lens-chat-panel-header u-absolute"
          style={{
            top: effectiveTopInsetPx,
            maxHeight: `max(0px, calc(100% - ${effectiveTopInsetPx + bottomOcclusionPx}px))`,
          }}
        >
          {header}
        </div>
      ) : null}
      {still ? <TranscriptStill still={ownStill} /> : null}
      {buildsRows ? (
        <ChatQuoteMenu
          enabled={composer != null}
          allowQuote={chatQuotes.rowActions.messageAction === "quote" && !contract.core.composer.readonly}
          quoteOwner={chatQuotes.quoteOwner}
          messageText={chatQuotes.messageText}
          onQuote={chatQuotes.addQuote}
          quotable={chatQuotes.quotable}
        >
          <ChatListItemRepliesContext.Provider
            value={composer != null && !contract.core.composer.readonly ? chatQuotes.listItemReplies : INERT_LIST_ITEM_REPLIES}
          >
            <ChatFileOpenContext.Provider value>
              <OperatorChatTranscript.Provider value={operatorChatVisit}>
                <LensChatHistory
                  assistantMarkdownComponents={assistantMarkdownComponents}
                  assistantMarkdownTransform={assistantMarkdownTransform}
                  bottomOcclusionPx={bottomOcclusionPx}
                  className="lens-chat-shell-history"
                  contract={contract}
                  exitingFallback={
                    still ? null
                    : phase === "covered" && replaces.current && transcriptStill ? <TranscriptStill still={transcriptStill} />
                    : phase === "covered" || (revealActive && !prefersReducedMotion) ? (
                      <ChatTranscriptSkeleton
                        exiting={revealActive}
                        late={soon}
                        topOcclusionPx={topOcclusionPx}
                        bottomOcclusionPx={bottomOcclusionPx}
                      />
                    ) : null
                  }
                  revealFromSkeleton={revealActive}
                  surfaceId={surfaceId}
                  topOcclusionPx={topOcclusionPx}
                  underStill={still !== null}
                />
              </OperatorChatTranscript.Provider>
            </ChatFileOpenContext.Provider>
          </ChatListItemRepliesContext.Provider>
        </ChatQuoteMenu>
      ) : still ? null : (
        transcriptFallback ?? (transcriptReady ? <ChatTranscriptSkeleton className="lens-chat-shell-history" /> : null)
      )}
      <div
        aria-hidden="true"
        className="lens-chat-top-occlusion lens-chat-shell-occlusion-top u-absolute"
        style={{ height: topOcclusionPx, right: "var(--lens-scrollbar-gutter)" }}
      />
      <div
        ref={bottomOcclusionElRef}
        aria-hidden="true"
        className="lens-chat-bottom-occlusion lens-chat-shell-occlusion-bottom u-absolute"
        style={{ height: bottomOcclusionValueRef.current, right: "var(--lens-scrollbar-gutter)" }}
      />
      <div
        ref={bottomChromeRef}
        className="lens-chat-shell-bottom-chrome u-absolute"
      >
        <div
          className="lens-chat-shell-bottom-chrome-inner"
          data-reserve-status-space={!phone && composer != null && !activeFooterStatus ? "true" : undefined}
        >
          {composer != null &&
          auxQuoteSlot.claimedBy === null &&
          (chatQuotes.replyTarget != null || chatQuotes.quotes.length > 0 || trayItems.length > 0) ? (
            <div className="lens-chat-quote-tray-seat">
              <ChatReplyChip
                reply={chatQuotes.replyTarget}
                onClear={chatQuotes.clearReply}
              />
              <ChatQuoteTray
                onRemove={chatQuotes.removeQuote}
                quotes={chatQuotes.quotes}
              />
              <ChatItemReplyTray
                items={trayItems}
                onAdvance={chatQuotes.advanceItem}
                onAnswer={chatQuotes.setItemAnswer}
                onRemove={chatQuotes.removeItem}
              />
            </div>
          ) : null}
          {composer}
          {activeFooterStatus?.contract.placement === "below-composer"
            ? footerStatusNode
            : null}
        </div>
      </div>
      {activeFooterStatus?.contract.placement === "status-dock" ? (
        <div className="lens-chat-shell-status-dock">{footerStatusNode}</div>
      ) : null}
    </PanelSurface>
    </ChatContractProvider>
    </ChatAuxQuoteProvider>
    </ChatComposerOwnerProvider>
    </ChatRowActionsContext.Provider>
    </ChatQuoteNavigationContext.Provider>
    </ChatRowRevealContext.Provider>
    </TicketReferenceTarget.Provider>
  );
}

function lastSentRow(rows: ChatContract["core"]["transcript"]["rows"]): string | undefined {
  for (let at = rows.length - 1; at >= 0; at -= 1) {
    const row = rows[at]!;
    const status = row.kind === "message" ? row.metadata?.outgoingStatus : undefined;
    if (status === "sending" || status === "sent") return row.id;
  }
  return undefined;
}

function readCssPx(
  styles: CSSDeclarationLike,
  variable: string,
  fallback: number,
): number {
  const raw = styles.getPropertyValue(variable);
  const parsed = Number.parseFloat(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

const cssLengthCache = new Map<string, number>();

/**
 * A CSS length custom property resolved to pixels without mutating document.body
 * on every mount or resize. Resolves simple px/rem values directly and caches
 * complex expressions (such as clamp()) per (raw value, root font size, viewport).
 */
function resolveCssLengthPx(variable: string, fallback: number): number {
  const rootStyles = getComputedStyle(document.documentElement);
  const raw = rootStyles.getPropertyValue(variable).trim();
  if (!raw) return fallback;
  const pxMatch = /^(-?\d+(?:\.\d+)?)px$/i.exec(raw);
  if (pxMatch) {
    const parsed = Number.parseFloat(pxMatch[1]!);
    return Number.isFinite(parsed) && parsed > 0 ? Math.ceil(parsed) : fallback;
  }
  const remMatch = /^(-?\d+(?:\.\d+)?)rem$/i.exec(raw);
  if (remMatch) {
    const remPx = Number.parseFloat(rootStyles.fontSize) || 16;
    const parsed = Number.parseFloat(remMatch[1]!) * remPx;
    return Number.isFinite(parsed) && parsed > 0 ? Math.ceil(parsed) : fallback;
  }
  if (variable === LENS_HEADER_HEIGHT_VAR) {
    const appHeader = document.querySelector(".lens-app-header");
    if (appHeader) {
      const height = appHeader.getBoundingClientRect().height;
      if (Number.isFinite(height) && height > 0) return Math.ceil(height);
    }
  }
  const cacheKey = `${variable}\0${raw}\0${rootStyles.fontSize}\0${window.innerWidth}\0${window.innerHeight}`;
  const cached = cssLengthCache.get(cacheKey);
  if (cached !== undefined) return cached;
  // Never append a probe node to document.body during render/layout (forces full-doc reflow).
  const resolved = readCssPx(rootStyles, variable, fallback);
  if (cssLengthCache.size > 32) cssLengthCache.clear();
  cssLengthCache.set(cacheKey, resolved);
  return resolved;
}

type CSSDeclarationLike = { getPropertyValue(name: string): string };
