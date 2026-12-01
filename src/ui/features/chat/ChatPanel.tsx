// ChatPanel — THE panel-level chat primitive (missing-primitives hunt; plan:
// internal/plans/chat-panel-contract.md). Every chat surface renders THIS:
// the shell root, the occlusion mechanics, the virtualized transcript
// (LensChatHistory), and the bottom-chrome structure that docks the composer.
//
// It is CONTRACT-fed: everything session-specific (overseer ring, watermark,
// hydration pill, draft hero, readonly banner, the session
// Composer until step 2 makes it contract-fed) arrives through slots from the
// caller. ChatSurface (sessions) and the nexus conversation both compose this
// one panel — same shell, same virtualization, same classes.
import {
  useCallback,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { ChatTicketReferenceTarget, TicketReferenceTarget } from "@/ui/features/references/ReferenceScope";
import { useSurfaceFrameUnderAppHeader } from "@/ui/workbench/frame/surfaceHeader";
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
import {
  ChatComposerOwnerProvider,
  createComposerInstanceId,
  isComposerElementDisplayed,
} from "./composer/composerRouting";
import { FooterStatusBar } from "./FooterStatusBar";
import { ChatQuoteMenu } from "./quotes/ChatQuoteMenu";
import {
  ChatItemReplyTray,
  ChatQuoteNavigationContext,
  ChatQuoteTray,
} from "./quotes/ChatQuoteCards";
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
  const bottomChromeRef = useRef<HTMLDivElement>(null);
  const headerRef = useRef<HTMLDivElement>(null);
  const [chromeTopPx, setChromeTopPx] = useState(48);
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
  const focusItem = useCallback((id: string) => {
    window.requestAnimationFrame(() => {
      const rows = bottomChromeRef.current?.querySelectorAll<HTMLElement>("[data-item-reply-id]") ?? [];
      for (const row of rows) {
        if (row.getAttribute("data-item-reply-id") !== id) continue;
        row.querySelector<HTMLTextAreaElement>("textarea")?.focus();
        return;
      }
    });
  }, []);
  const revealRow = useCallback(
    (rowId: string) => rowReveal.reveal(rowId),
    [rowReveal],
  );
  const chatQuotes = useChatQuotes({ contract, focusComposer, focusItem, revealRow });
  const auxQuoteSlot = useChatAuxQuoteSlotState({
    chatId: contract.core.identity.chatId,
    ownerId: composerOwnerId,
    quotes: chatQuotes.quotes,
    items: chatQuotes.items,
    removeQuote: chatQuotes.removeQuote,
    setItemAnswer: chatQuotes.setItemAnswer,
    removeItem: chatQuotes.removeItem,
    advanceItem: chatQuotes.advanceItem,
  });
  const footerStatusNode = footerStatus ? (
    <FooterStatusBar
      contract={footerStatus.contract}
      onPagerAction={footerStatus.onPagerAction}
      onTokenModeToggle={footerStatus.onTokenModeToggle}
    />
  ) : null;

  useLayoutEffect(() => {
    const update = () => {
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
    update();
    const observer = new ResizeObserver(update);
    observer.observe(document.documentElement);
    window.addEventListener("lens:appearance-changed", update);
    return () => {
      observer.disconnect();
      window.removeEventListener("lens:appearance-changed", update);
    };
  }, []);

  useLayoutEffect(() => {
    const node = headerRef.current;
    if (!node) {
      setHeaderHeightPx(0);
      return;
    }
    const update = () => {
      setHeaderHeightPx(Math.ceil(node.getBoundingClientRect().height));
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(node);
    return () => observer.disconnect();
  }, [header != null]);

  useLayoutEffect(() => {
    const node = bottomChromeRef.current;
    if (!node) return;
    const update = () => {
      const rect = node.getBoundingClientRect();
      setBottomOcclusionPx((previous) => {
        const next = Math.ceil(rect.height);
        if (Math.abs(previous - next) < 1) return previous;
        recordPerfTrace("chatSurface.bottomOcclusionChange", Math.abs(next - previous), {
          from: previous,
          to: next,
        });
        return next;
      });
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  return (
    <TicketReferenceTarget.Provider value={ticketTarget}>
    <ChatRowRevealContext.Provider value={rowReveal}>
    <ChatQuoteNavigationContext.Provider value={chatQuotes.navigation}>
    <ChatComposerOwnerProvider ownerId={composerOwnerId}>
    <ChatAuxQuoteProvider slot={auxQuoteSlot}>
    <ChatContractProvider contract={chatQuotes.quotedContract}>
    <PanelSurface
      className={`lens-chat-shell-root u-relative ${className}`.trim()}
      style={style}
      {...rest}
    >
      {overlays}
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
      {transcriptReady ? (
        <ChatQuoteMenu
          enabled={composer != null}
          messageText={chatQuotes.messageText}
          onQuote={chatQuotes.addQuote}
          quotable={chatQuotes.quotable}
        >
          <ChatListItemRepliesContext.Provider
            value={composer != null ? chatQuotes.listItemReplies : INERT_LIST_ITEM_REPLIES}
          >
            <LensChatHistory
              assistantMarkdownComponents={assistantMarkdownComponents}
              assistantMarkdownTransform={assistantMarkdownTransform}
              bottomOcclusionPx={bottomOcclusionPx}
              className="lens-chat-shell-history"
              contract={contract}
              surfaceId={surfaceId}
              topOcclusionPx={topOcclusionPx}
            />
          </ChatListItemRepliesContext.Provider>
        </ChatQuoteMenu>
      ) : (
        transcriptFallback ?? null
      )}
      <div
        aria-hidden="true"
        className="lens-chat-top-occlusion lens-chat-shell-occlusion-top u-absolute"
        style={{ height: topOcclusionPx, right: "var(--lens-scrollbar-gutter)" }}
      />
      <div
        aria-hidden="true"
        className="lens-chat-bottom-occlusion lens-chat-shell-occlusion-bottom u-absolute"
        style={{ height: bottomOcclusionPx, right: "var(--lens-scrollbar-gutter)" }}
      />
      <div
        ref={bottomChromeRef}
        className="lens-chat-shell-bottom-chrome u-absolute"
      >
        <div
          className="lens-chat-shell-bottom-chrome-inner"
          data-reserve-status-space={composer != null && !footerStatus ? "true" : undefined}
        >
          {composer != null &&
          auxQuoteSlot.claimedBy === null &&
          (chatQuotes.quotes.length > 0 || chatQuotes.items.length > 0) ? (
            <div className="lens-chat-quote-tray-seat">
              <ChatQuoteTray
                onRemove={chatQuotes.removeQuote}
                quotes={chatQuotes.quotes}
              />
              <ChatItemReplyTray
                items={chatQuotes.items}
                onAdvance={chatQuotes.advanceItem}
                onAnswer={chatQuotes.setItemAnswer}
                onRemove={chatQuotes.removeItem}
              />
            </div>
          ) : null}
          {composer}
          {footerStatus?.contract.placement === "below-composer"
            ? footerStatusNode
            : null}
        </div>
      </div>
      {footerStatus?.contract.placement === "status-dock" ? (
        <div className="lens-chat-shell-status-dock">{footerStatusNode}</div>
      ) : null}
    </PanelSurface>
    </ChatContractProvider>
    </ChatAuxQuoteProvider>
    </ChatComposerOwnerProvider>
    </ChatQuoteNavigationContext.Provider>
    </ChatRowRevealContext.Provider>
    </TicketReferenceTarget.Provider>
  );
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

/**
 * A CSS length custom property resolved to pixels. The header height is a `clamp()` expression,
 * which parseFloat cannot read (T-470: it always fell back to 48px and the panel header slot
 * overlapped the app header at larger UI sizes). A hidden probe lets the browser compute it.
 */
function resolveCssLengthPx(variable: string, fallback: number): number {
  const probe = document.createElement("div");
  probe.setAttribute("aria-hidden", "true");
  probe.style.cssText =
    "position:absolute;visibility:hidden;pointer-events:none;inset-inline-start:0;inset-block-start:0;" +
    `inline-size:0;block-size:var(${variable})`;
  document.body.appendChild(probe);
  const measured = probe.getBoundingClientRect().height;
  probe.remove();
  if (Number.isFinite(measured) && measured > 0) return Math.ceil(measured);
  return readCssPx(getComputedStyle(document.documentElement), variable, fallback);
}

type CSSDeclarationLike = { getPropertyValue(name: string): string };
