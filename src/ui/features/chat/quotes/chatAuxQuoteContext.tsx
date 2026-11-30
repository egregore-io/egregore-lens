import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { ChatItemReply, ChatQuote } from "./chatQuotes";

export type ChatAuxQuoteSlot = {
  /** Exact chatId of the owning ChatPanel; AuxiliaryChatBar verifies a match before claiming. */
  chatId: string;
  /** Unique per-panel owner instance id (isolates split panes even on the same chatId). */
  ownerId: string;
  quotes: readonly ChatQuote[];
  items: readonly ChatItemReply[];
  removeQuote(id: string): void;
  setItemAnswer(id: string, answer: string): void;
  removeItem(id: string): void;
  advanceItem(id: string): void;
  /**
   * Claims rendering of this panel's quote and item-reply trays inside an
   * AuxiliaryChatBar. Returns a release callback for effect cleanup.
   */
  claim(claimantId: string): () => void;
  /** Claimant id currently owning the slot, or null when unclaimed (fallback seat active). */
  claimedBy: string | null;
};

export const ChatAuxQuoteContext = createContext<ChatAuxQuoteSlot | null>(null);

export function useChatQuoteTraySlot(): ChatAuxQuoteSlot | null {
  return useContext(ChatAuxQuoteContext);
}

/**
 * Manages single-owner claiming for one ChatPanel's quote/item-reply band.
 * Strict per-panel state ensures sibling panes never leak or claim each other's
 * trays, and returns a stable `claim` callback so typing never churns ownership.
 */
export function useChatAuxQuoteSlotState({
  chatId,
  ownerId,
  quotes,
  items,
  removeQuote,
  setItemAnswer,
  removeItem,
  advanceItem,
}: {
  chatId: string;
  ownerId: string;
  quotes: readonly ChatQuote[];
  items: readonly ChatItemReply[];
  removeQuote(id: string): void;
  setItemAnswer(id: string, answer: string): void;
  removeItem(id: string): void;
  advanceItem(id: string): void;
}): ChatAuxQuoteSlot {
  const claimantsRef = useRef<string[]>([]);
  const [claimedBy, setClaimedBy] = useState<string | null>(null);

  const claim = useCallback((claimantId: string) => {
    if (!claimantsRef.current.includes(claimantId)) {
      claimantsRef.current = [...claimantsRef.current, claimantId];
    }
    const nextOwner = claimantsRef.current[0] ?? null;
    setClaimedBy((current) => (current === nextOwner ? current : nextOwner));

    return () => {
      const remaining = claimantsRef.current.filter((id) => id !== claimantId);
      claimantsRef.current = remaining;
      const fallbackOwner = remaining[0] ?? null;
      setClaimedBy((current) =>
        current === fallbackOwner ? current : fallbackOwner,
      );
    };
  }, []);

  return useMemo<ChatAuxQuoteSlot>(
    () => ({
      chatId,
      ownerId,
      quotes,
      items,
      removeQuote,
      setItemAnswer,
      removeItem,
      advanceItem,
      claim,
      claimedBy,
    }),
    [
      advanceItem,
      chatId,
      claim,
      claimedBy,
      items,
      ownerId,
      quotes,
      removeItem,
      removeQuote,
      setItemAnswer,
    ],
  );
}

export function ChatAuxQuoteProvider({
  slot,
  children,
}: {
  slot: ChatAuxQuoteSlot;
  children: ReactNode;
}) {
  return (
    <ChatAuxQuoteContext.Provider value={slot}>
      {children}
    </ChatAuxQuoteContext.Provider>
  );
}
