// The quotes of one chat panel: added from its transcript, shown above its
// chat bar, and sent with its next message. Answers to an agent's list items
// wait beside them, one row per item, and ride the same send.
//
// The chat bar is reached only through its public contract: the panel hands
// the composer a contract whose submit and steer put the quote blocks in
// front of the typed text. The composer's own draft, caret and focus are
// never written, so adding a quote cannot replace what the user typed.
import { useCallback, useMemo, useRef, useState } from "react";
import type { ChatInput } from "@/ports";
import type { ChatStreamRow } from "@/lib/types";
import type { ChatContract } from "@/ui/workbench/contracts";
import { stripNexusAttachmentBlock } from "@/ui/features/chat/attachments/NexusAttachmentBlock";
import {
  composeQuotedMessage,
  hasItemAnswer,
  isSlashCommand,
  listItemAnswerProof,
  quoteFromRow,
  shownMessageText,
  type ChatItemReply,
  type ChatQuote,
} from "./chatQuotes";
import type { ChatQuoteNavigation } from "./ChatQuoteCards";
import type { ChatListItemReplies } from "./ListItemReply";
import { listItemMatches, type ListItemSourceText } from "./listItemSource";
import { CHAT_ROW_ATTRIBUTE } from "./messageSelection";

const NO_QUOTES: readonly ChatQuote[] = [];
const NO_ITEMS: readonly ChatItemReply[] = [];

/**
 * What one send carries, captured once: the quote blocks and answers it is
 * composed from are exactly the ones it clears when it is accepted.
 */
export type ChatQuotePayload = {
  chatId: string;
  quotes: readonly ChatQuote[];
  /** Answered items only, in transcript then source order, at the revision captured. */
  items: readonly ChatItemReply[];
};

/**
 * The same contract with a submit (and steer) that sends the waiting quotes
 * and answered items ahead of the text, then clears only what went out. A
 * failed send keeps them, as the composer keeps the draft. A slash command
 * goes out untouched and leaves them for the next message. The composer is
 * told there is something to send with an empty box only while this chat
 * holds at least one answered item; that is asked again when it sends.
 */
export function withChatQuotes(
  contract: ChatContract,
  capture: () => ChatQuotePayload,
  onSent: (sent: ChatQuotePayload) => void,
): ChatContract {
  const composer = contract.core.composer;
  const chatId = contract.core.identity.chatId;
  const owned = (): ChatQuotePayload => {
    const payload = capture();
    return payload.chatId === chatId ? payload : { chatId, quotes: NO_QUOTES, items: NO_ITEMS };
  };
  const quoted =
    (send: (input: ChatInput) => Promise<void> | void) => async (input: ChatInput) => {
      const payload = owned();
      if (isSlashCommand(input.text) || (payload.quotes.length === 0 && payload.items.length === 0)) {
        await send(input);
        return;
      }
      await send({ ...input, text: composeQuotedMessage(payload.quotes, input.text, payload.items) });
      onSent(payload);
    };
  const steer = composer.steer;
  const inner = composer.hasPendingContent;
  return {
    ...contract,
    core: {
      ...contract.core,
      composer: {
        ...composer,
        submit: quoted((input) => composer.submit(input)),
        ...(steer ? { steer: quoted((input) => steer.call(composer, input)) } : {}),
        hasPendingContent: () => owned().items.length > 0 || inner?.call(composer) === true,
      },
    },
  };
}

function nexusMessageId(row: ChatStreamRow): string | null {
  if (row.kind !== "message") return null;
  const nexus = row.metadata?.nexus;
  const id = nexus && typeof nexus === "object" ? (nexus as Record<string, unknown>).messageId : null;
  return typeof id === "string" && id ? id : null;
}

/** Item replies in transcript order, then source order within a message. */
function orderItems(items: readonly ChatItemReply[], rows: readonly ChatStreamRow[]): readonly ChatItemReply[] {
  if (items.length < 2) return items;
  const index = new Map(rows.map((row, at) => [row.id, at]));
  return [...items].sort((a, b) => {
    const left = index.get(a.rowId);
    const right = index.get(b.rowId);
    if (a.rowId !== b.rowId) {
      if (left !== undefined && right !== undefined) return left - right;
      const byTime = (a.quote.timestamp ?? 0) - (b.quote.timestamp ?? 0);
      if (byTime !== 0) return byTime;
    }
    return a.start - b.start || a.end - b.end;
  });
}

type QuoteState = {
  chatId: string;
  quotes: readonly ChatQuote[];
  items: readonly ChatItemReply[];
};

/** The state to add to for `chatId`: its own, or a fresh one for a new chat. */
function stateFor(previous: QuoteState, chatId: string): QuoteState {
  return previous.chatId === chatId ? previous : { chatId, quotes: NO_QUOTES, items: NO_ITEMS };
}

export function useChatQuotes({
  contract,
  focusComposer,
  focusItem = () => {},
  revealRow,
}: {
  contract: ChatContract;
  focusComposer(): void;
  /** Moves the caret into one item reply's answer line. */
  focusItem?(id: string): void;
  revealRow(rowId: string): void;
}) {
  const chatId = contract.core.identity.chatId;
  const rows = contract.core.transcript.rows;
  const [state, setState] = useState<QuoteState>({ chatId, quotes: NO_QUOTES, items: NO_ITEMS });
  // Quotes and item replies belong to the chat they were taken in; another
  // chat in the same panel starts with none.
  const own = state.chatId === chatId;
  const quotes = own ? state.quotes : NO_QUOTES;
  const items = useMemo(() => (own ? orderItems(state.items, rows) : NO_ITEMS), [own, rows, state.items]);
  const live = useRef({ chatId, quotes, items, rows, contract, focusComposer, focusItem });
  live.current = { chatId, quotes, items, rows, contract, focusComposer, focusItem };

  const messageRow = useCallback((rowId: string) => {
    const row = live.current.rows.find((candidate) => candidate.id === rowId);
    return row?.kind === "message" ? row : undefined;
  }, []);

  const quotable = useCallback(
    (rowId: string) => quoteFromRow(messageRow(rowId), { text: null, id: "probe" }) !== null,
    [messageRow],
  );

  const messageText = useCallback(
    (rowId: string) => {
      const row = messageRow(rowId);
      return row ? stripNexusAttachmentBlock(row.content).trim() || null : null;
    },
    [messageRow],
  );

  const addQuote = useCallback(
    (rowId: string, text: string | null) => {
      const current = live.current;
      const quote = quoteFromRow(messageRow(rowId), {
        text,
        agentLabel: current.contract.core.identity.agentId ?? null,
      });
      if (!quote) return;
      setState((previous) => {
        const base = stateFor(previous, current.chatId);
        if (base.quotes.some((existing) => existing.rowId === quote.rowId && existing.text === quote.text)) {
          return base;
        }
        return { ...base, quotes: [...base.quotes, quote] };
      });
      current.focusComposer();
    },
    [messageRow],
  );

  const addItem = useCallback(
    (from: Element, messageId: string, item: ListItemSourceText) => {
      const current = live.current;
      const rowId = from.closest(`[${CHAT_ROW_ATTRIBUTE}]`)?.getAttribute(CHAT_ROW_ATTRIBUTE) ?? null;
      const row = rowId ? messageRow(rowId) : undefined;
      if (!row || !rowId) return;
      // Proved again from the row itself: a settled agent post with this
      // bus id, whose own shown text says this item at these lines.
      const proof = listItemAnswerProof(row);
      if (!proof || proof.messageId !== messageId) return;
      if (!listItemMatches(shownMessageText(row.content), item)) return;
      const quote = quoteFromRow(row, {
        text: item.text,
        agentLabel: current.contract.core.identity.agentId ?? null,
      });
      if (!quote) return;
      const id = `${rowId}\u0000${item.start}-${item.end}`;
      setState((previous) => {
        const base = stateFor(previous, current.chatId);
        if (base.items.some((existing) => existing.id === id)) return base;
        const reply: ChatItemReply = {
          id,
          rowId,
          messageId,
          start: item.start,
          end: item.end,
          quote,
          answer: "",
          revision: 0,
        };
        return { ...base, items: [...base.items, reply] };
      });
      current.focusItem(id);
    },
    [messageRow],
  );

  const setItemAnswer = useCallback((id: string, answer: string) => {
    const current = live.current;
    setState((previous) => {
      if (previous.chatId !== current.chatId) return previous;
      let changed = false;
      const next = previous.items.map((item) => {
        if (item.id !== id || item.answer === answer) return item;
        changed = true;
        return { ...item, answer, revision: item.revision + 1 };
      });
      return changed ? { ...previous, items: next } : previous;
    });
  }, []);

  const removeQuotes = useCallback((ids: readonly string[]) => {
    const drop = new Set(ids);
    setState((previous) => {
      const kept = previous.quotes.filter((quote) => !drop.has(quote.id));
      return kept.length === previous.quotes.length ? previous : { ...previous, quotes: kept };
    });
  }, []);

  const removeQuote = useCallback(
    (id: string) => {
      removeQuotes([id]);
      live.current.focusComposer();
    },
    [removeQuotes],
  );

  const removeItem = useCallback((id: string) => {
    setState((previous) => {
      const kept = previous.items.filter((item) => item.id !== id);
      return kept.length === previous.items.length ? previous : { ...previous, items: kept };
    });
    live.current.focusComposer();
  }, []);

  /** Enter in an answer line: on to the next answer, then to the chat bar. */
  const advanceItem = useCallback((id: string) => {
    const current = live.current;
    const at = current.items.findIndex((item) => item.id === id);
    const next = at >= 0 ? current.items[at + 1] : undefined;
    if (next) current.focusItem(next.id);
    else current.focusComposer();
  }, []);

  // Only this chat's own, exact rows: a send that finishes after the panel
  // moved to another chat, or after an answer was edited, clears nothing else.
  const clearSent = useCallback((sent: ChatQuotePayload) => {
    const quoteIds = new Set(sent.quotes.map((quote) => quote.id));
    const revisions = new Map(sent.items.map((item) => [item.id, item.revision]));
    setState((previous) => {
      if (previous.chatId !== sent.chatId) return previous;
      const keptQuotes = previous.quotes.filter((quote) => !quoteIds.has(quote.id));
      const keptItems = previous.items.filter((item) => revisions.get(item.id) !== item.revision);
      return keptQuotes.length === previous.quotes.length && keptItems.length === previous.items.length
        ? previous
        : { ...previous, quotes: keptQuotes, items: keptItems };
    });
  }, []);

  const capture = useCallback((): ChatQuotePayload => {
    const current = live.current;
    return { chatId: current.chatId, quotes: current.quotes, items: current.items.filter(hasItemAnswer) };
  }, []);

  // A new contract when this flips, so the composer redraws Send; it asks
  // `hasPendingContent` again when it sends.
  const sendable = items.some(hasItemAnswer);
  const quotedContract = useMemo(() => {
    void sendable;
    return withChatQuotes(contract, capture, clearSent);
  }, [contract, capture, clearSent, sendable]);

  const navigation = useMemo<ChatQuoteNavigation>(() => {
    const byMessageId = new Map<string, string>();
    for (const row of rows) {
      if (row.kind !== "message") continue;
      byMessageId.set(row.id, row.id);
      const busId = nexusMessageId(row);
      if (busId && !byMessageId.has(busId)) byMessageId.set(busId, row.id);
    }
    return {
      canReveal: (messageId) => byMessageId.has(messageId),
      reveal: (messageId) => {
        const rowId = byMessageId.get(messageId);
        if (rowId) revealRow(rowId);
      },
    };
  }, [revealRow, rows]);

  const listItemReplies = useMemo<ChatListItemReplies>(
    () => ({
      enabled: true,
      add: addItem,
      isSelected: (messageId, item) =>
        items.some((reply) => reply.messageId === messageId && reply.start === item.start && reply.end === item.end),
    }),
    [addItem, items],
  );

  return {
    quotes,
    items,
    addQuote,
    removeQuote,
    setItemAnswer,
    removeItem,
    advanceItem,
    listItemReplies,
    quotable,
    messageText,
    quotedContract,
    navigation,
  };
}
