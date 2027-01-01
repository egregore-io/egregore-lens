// The quotes of one chat panel: added from its transcript, shown above its
// chat bar, and sent with its next message. Answers to an agent's list items
// wait beside them, one row per item, and ride the same send.
//
// The chat bar is reached only through its public contract: the panel hands
// the composer a contract whose submit and steer put the quote blocks in
// front of the typed text. The composer's own draft, caret and focus are
// never written, so adding a quote cannot replace what the user typed.
//
// Quotes and answers belong to the chat AND the source visit its transcript
// was read in (the contract identity's `sourceKey`): the same chat name on
// another Gateway, or the same
// Gateway after a move away and back, starts with none, and a send from one
// visit can neither carry nor clear another visit's answers.
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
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
import {
  composeReplyMessage,
  replyTargetFromRow,
  type ChatMessageReplyTarget,
  type ChatRowActionsContextValue,
} from "./chatReplies";
import type { ChatQuoteNavigation } from "./ChatQuoteCards";
import type { ChatListItemReplies } from "./ListItemReply";
import { replyChipLabel, listItemMatches, type ListItemSourceText } from "./listItemSource";
import { CHAT_ROW_ATTRIBUTE } from "./messageSelection";

const NO_QUOTES: readonly ChatQuote[] = [];
const NO_ITEMS: readonly ChatItemReply[] = [];

/** Who a whole-message action belongs to: chat + bound source visit on any
 *  source-witnessed lane (null while the lane's source is unproved), or
 *  chatId alone for native chats with no source witness. */
function messageOwnerOf(contract: ChatContract): string | null {
  const identity = contract.core.identity;
  if (identity.sourceKey) {
    return `${identity.chatId}\u0000${identity.sourceKey}`;
  }
  if (identity.sourceKeyNow) {
    return null;
  }
  return identity.chatId;
}

/** Whether the source visit is still current NOW. Source-witnessed lanes
 *  require positive source proof matching sourceKeyNow(); native chats without
 *  a source witness stay bound to their chatId. */
function stillBoundForMessage(contract: ChatContract): boolean {
  const identity = contract.core.identity;
  if (identity.sourceKeyNow) {
    return Boolean(identity.sourceKey) && identity.sourceKeyNow() === identity.sourceKey;
  }
  return true;
}

/** Who answers belong to: the chat and its bound source visit, or nobody when no visit is proved. */
function itemOwnerOf(contract: ChatContract): string | null {
  const sourceKey = contract.core.identity.sourceKey;
  return sourceKey ? `${contract.core.identity.chatId}\u0000${sourceKey}` : null;
}

/** Whether the visit this contract was drawn for is still the owner's visit NOW. */
function stillBound(contract: ChatContract): boolean {
  const identity = contract.core.identity;
  if (!identity.sourceKey) return false;
  return identity.sourceKeyNow ? identity.sourceKeyNow() === identity.sourceKey : true;
}

/**
 * What one send carries, captured once: the quote blocks and answers it is
 * composed from are exactly the ones it clears when it is accepted.
 */
export type ChatQuotePayload = {
  /** Owner (chatId + sourceKey when supplied) of the pending Quotes. */
  quoteOwner: string | null;
  quotes: readonly ChatQuote[];
  /** Owner (chatId + sourceKey when supplied) of the pending Reply target. */
  replyOwner?: string | null;
  /** Unique selection instance of the pending Reply target for exact retirement. */
  replyInstance?: string | null;
  /** Optional whole-message Reply target waiting in the composer (A-097). */
  replyTarget?: ChatMessageReplyTarget | null;
  /** The chat and source visit the answers belong to (null: none can be sent). */
  itemOwner: string | null;
  /** Answered items only, in address order, as captured (instance and revision). */
  items: readonly ChatItemReply[];
};

/**
 * The same contract with a submit (and steer) that sends the waiting quotes
 * and answered items ahead of the text, then clears only what went out. A
 * failed send keeps them, as the composer keeps the draft. A slash command
 * goes out untouched and leaves them for the next message. The composer is
 * told there is something to send with an empty box only while this chat's
 * bound visit holds at least one answered item; that is asked again when it
 * sends. A send carrying quotes or answers names their source visit.
 */
export type ChatQuoteInFlightTracker = {
  quotes: Set<string>;
  replies: Set<string>;
  items: Set<string>;
};

export function withChatQuotes(
  contract: ChatContract,
  capture: () => ChatQuotePayload,
  onSent: (sent: ChatQuotePayload) => void,
  inFlight?: ChatQuoteInFlightTracker,
): ChatContract {
  const composer = contract.core.composer;
  const sourceKey = contract.core.identity.sourceKey;
  const messageAction = contract.core.identity.messageAction ?? "quote";
  const owner = composer.readonly ? null : messageOwnerOf(contract);
  const quoteOwner = messageAction === "quote" ? owner : null;
  const replyOwner = messageAction === "reply" ? owner : null;
  const itemOwner = composer.readonly ? null : itemOwnerOf(contract);
  const inFlightQuotes = inFlight?.quotes ?? new Set<string>();
  const inFlightReplies = inFlight?.replies ?? new Set<string>();
  const inFlightItems = inFlight?.items ?? new Set<string>();
  const itemKey = (item: ChatItemReply) => `${item.instance}\u0000${item.revision}`;
  const owned = (): ChatQuotePayload => {
    const payload = capture();
    const ownItems = itemOwner !== null && payload.itemOwner === itemOwner && stillBound(contract);
    const ownQuotes =
      quoteOwner !== null &&
      payload.quoteOwner === quoteOwner &&
      stillBoundForMessage(contract);
    const ownReply =
      replyOwner !== null &&
      payload.replyTarget != null &&
      payload.replyOwner === replyOwner &&
      stillBoundForMessage(contract);
    const availableQuotes = ownQuotes
      ? payload.quotes.filter((quote) => !inFlightQuotes.has(quote.id))
      : NO_QUOTES;
    const replyInst = ownReply ? (payload.replyInstance ?? null) : null;
    const replyAvailable = ownReply && (!replyInst || !inFlightReplies.has(replyInst));
    const availableItems = ownItems
      ? payload.items.filter((item) => !inFlightItems.has(itemKey(item)))
      : NO_ITEMS;
    return {
      quoteOwner: ownQuotes ? quoteOwner : null,
      quotes: availableQuotes,
      replyOwner: replyAvailable ? replyOwner : null,
      replyInstance: replyAvailable ? replyInst : null,
      replyTarget: replyAvailable ? (payload.replyTarget ?? null) : null,
      itemOwner: ownItems ? itemOwner : null,
      items: availableItems,
    };
  };
  const quoted =
    (send: (input: ChatInput) => Promise<void> | void) => async (input: ChatInput) => {
      const payload = owned();
      const hasReply = payload.replyTarget != null;
      if (isSlashCommand(input.text) || (!hasReply && payload.quotes.length === 0 && payload.items.length === 0)) {
        await send(input);
        return;
      }
      const capturedQuoteIds = payload.quotes.map((quote) => quote.id);
      const capturedReplyInstance = payload.replyInstance ?? null;
      const capturedItemKeys = payload.items.map(itemKey);
      for (const id of capturedQuoteIds) inFlightQuotes.add(id);
      if (capturedReplyInstance) inFlightReplies.add(capturedReplyInstance);
      for (const k of capturedItemKeys) inFlightItems.add(k);
      const releaseInFlight = () => {
        for (const id of capturedQuoteIds) inFlightQuotes.delete(id);
        if (capturedReplyInstance) inFlightReplies.delete(capturedReplyInstance);
        for (const k of capturedItemKeys) inFlightItems.delete(k);
      };
      const quotedBody = composeQuotedMessage(payload.quotes, input.text, payload.items);
      try {
        await send({
          ...input,
          text: composeReplyMessage(payload.replyTarget ?? null, quotedBody),
          ...(quotedBody.includes("@") || payload.replyTarget ? {
            mentionText: [...payload.items.map(item => item.answer), input.text].join("\n"),
          } : {}),
          ...((payload.quotes.length > 0 || payload.items.length > 0 || hasReply) && sourceKey
            ? { sourceKey }
            : {}),
        });
        onSent(payload);
      } finally {
        releaseInFlight();
      }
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

type QuoteState = { owner: string | null; quotes: readonly ChatQuote[] };
type ReplyState = {
  owner: string | null;
  instance: string | null;
  reply: ChatMessageReplyTarget | null;
};
type ItemState = { owner: string | null; items: readonly ChatItemReply[] };

/** The map from before as long as it says the same: a message that grows is no other message. */
function useSameEntries(found: ReadonlyMap<string, string>): ReadonlyMap<string, string> {
  const kept = useRef(found);
  const before = kept.current;
  const now = before.size !== found.size || [...found].some(([key, value]) => before.get(key) !== value) ? found : before;
  useLayoutEffect(() => { kept.current = now; }, [now]);
  return now;
}

// Every added reply is a new instance, however often the same item is added.
let nextInstance = 0;

export function useChatQuotes({
  contract,
  focusComposer,
  focusItem = () => {},
  revealRow,
}: {
  contract: ChatContract;
  focusComposer(): void;
  /** Moves the caret into one item reply's answer line. */
  focusItem?(id: string, anchor?: Element): void;
  revealRow(rowId: string): void;
}) {
  const messageAction = contract.core.identity.messageAction ?? "quote";
  const owner = contract.core.composer.readonly ? null : messageOwnerOf(contract);
  const quoteOwner = messageAction === "quote" ? owner : null;
  const replyOwner = messageAction === "reply" ? owner : null;
  const itemOwner = contract.core.composer.readonly ? null : itemOwnerOf(contract);
  const rows = contract.core.transcript.rows;
  const [quoteState, setQuoteState] = useState<QuoteState>({ owner: quoteOwner, quotes: NO_QUOTES });
  const [replyState, setReplyState] = useState<ReplyState>({
    owner: replyOwner,
    instance: null,
    reply: null,
  });
  const [itemState, setItemState] = useState<ItemState>({ owner: itemOwner, items: NO_ITEMS });
  const ownQuotes =
    quoteOwner !== null &&
    quoteState.owner === quoteOwner &&
    stillBoundForMessage(contract);
  const quotes = ownQuotes ? quoteState.quotes : NO_QUOTES;
  const ownReply =
    replyOwner !== null &&
    replyState.owner === replyOwner &&
    stillBoundForMessage(contract);
  const replyTarget = ownReply ? replyState.reply : null;
  const replyInstance = ownReply ? replyState.instance : null;
  const ownItems = itemOwner !== null && itemState.owner === itemOwner;
  // The keyboard tray follows source order; numbering and delivery follow
  // the order of first nonblank edits, independent of transcript layout.
  const addressed = useMemo(() => ownItems ? itemState.items.filter(hasItemAnswer) : NO_ITEMS,
    [ownItems, itemState.items]);
  const items = useMemo(
    () => (ownItems ? orderItems(itemState.items, rows) : NO_ITEMS),
    [itemState.items, ownItems, rows],
  );
  const live = useRef({
    addressed,
    quoteOwner,
    replyOwner,
    replyInstance,
    itemOwner,
    quotes,
    replyTarget,
    items,
    rows,
    contract,
    focusComposer,
    focusItem,
  });
  live.current = {
    addressed,
    quoteOwner,
    replyOwner,
    replyInstance,
    itemOwner,
    quotes,
    replyTarget,
    items,
    rows,
    contract,
    focusComposer,
    focusItem,
  };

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
      const owner = current.quoteOwner;
      if (owner === null || !stillBoundForMessage(current.contract)) return;
      const quote = quoteFromRow(messageRow(rowId), {
        text,
        agentLabel: current.contract.core.identity.agentId ?? null,
      });
      if (!quote) return;
      setQuoteState((previous) => {
        const base = previous.owner === owner ? previous : { owner, quotes: NO_QUOTES };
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
      const owner = current.itemOwner;
      // A click counts only in the visit the owner holds now.
      if (owner === null || !stillBound(current.contract)) return;
      const rowId = from.closest(`[${CHAT_ROW_ATTRIBUTE}]`)?.getAttribute(CHAT_ROW_ATTRIBUTE) ?? null;
      const row = rowId ? messageRow(rowId) : undefined;
      if (!row || !rowId) return;
      // Proved again from the row itself: a settled agent post with this
      // producer id, whose own shown text gives this item from these spans.
      const proof = listItemAnswerProof(row);
      if (!proof || proof.messageId !== messageId) return;
      if (!listItemMatches(shownMessageText(row.content), item)) return;
      const quote = quoteFromRow(row, {
        text: item.text,
        agentLabel: current.contract.core.identity.agentId ?? null,
      });
      if (!quote) return;
      const id = `${rowId}\u0000${item.start}-${item.end}`;
      setItemState((previous) => {
        const base = previous.owner === owner ? previous : { owner, items: NO_ITEMS };
        if (base.items.some((existing) => existing.id === id)) return base;
        nextInstance += 1;
        const reply: ChatItemReply = {
          id,
          instance: `${id}\u0000${nextInstance}`,
          label: replyChipLabel(item),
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
      current.focusItem(id, from);
    },
    [messageRow],
  );

  const setItemAnswer = useCallback((id: string, answer: string) => {
    const owner = live.current.itemOwner;
    setItemState((previous) => {
      if (owner === null || previous.owner !== owner) return previous;
      let changed = false;
      const next = previous.items.map((item) => {
        if (item.id !== id || item.answer === answer) return item;
        changed = true;
        return { ...item, answer, revision: item.revision + 1 };
      });
      if (!changed) return previous;
      const index = previous.items.findIndex(item => item.id === id);
      if (!hasItemAnswer(previous.items[index]!) && hasItemAnswer(next[index]!)) {
        next.push(...next.splice(index, 1));
      }
      return { ...previous, items: next };
    });
  }, []);

  const removeQuotes = useCallback((ids: readonly string[]) => {
    const drop = new Set(ids);
    setQuoteState((previous) => {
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
    const owner = live.current.itemOwner;
    setItemState((previous) => {
      if (owner === null || previous.owner !== owner) return previous;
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

  const replyToRow = useCallback(
    (rowId: string, fallback?: Partial<ChatMessageReplyTarget>) => {
      const current = live.current;
      const derived = replyTargetFromRow(messageRow(rowId), {
        agentLabel: current.contract.core.identity.agentId ?? null,
      });
      const target: ChatMessageReplyTarget | null =
        derived ??
        (fallback?.author && fallback?.excerpt
          ? {
              rowId,
              messageId: fallback.messageId ?? rowId,
              author: fallback.author,
              authorKind: fallback.authorKind ?? "agent",
              excerpt: fallback.excerpt,
              timestamp: fallback.timestamp ?? null,
            }
          : null);
      if (!target || current.replyOwner === null || !stillBoundForMessage(current.contract)) return;
      nextInstance += 1;
      setReplyState({
        owner: current.replyOwner,
        instance: `reply\u0000${nextInstance}`,
        reply: target,
      });
      current.focusComposer();
    },
    [messageRow],
  );

  const clearReply = useCallback(() => {
    setReplyState((previous) =>
      previous.reply === null
        ? previous
        : { owner: live.current.replyOwner, instance: null, reply: null },
    );
    live.current.focusComposer();
  }, []);

  // Only what this send captured: its quotes and exact reply
  // selection instance in its source visit, and its exact answer instances at
  // the revisions it carried in its source visit.
  // also retire them synchronously on `live.current` so a second submit
  // triggered before React commits state cannot re-capture the already-sent payload.
  const clearSent = useCallback((sent: ChatQuotePayload) => {
    const quoteIds = new Set(sent.quotes.map((quote) => quote.id));
    if (quoteIds.size > 0) {
      if (live.current.quoteOwner === sent.quoteOwner) {
        live.current = {
          ...live.current,
          quotes: live.current.quotes.filter((quote) => !quoteIds.has(quote.id)),
        };
      }
      setQuoteState((previous) => {
        if (previous.owner !== sent.quoteOwner) return previous;
        const kept = previous.quotes.filter((quote) => !quoteIds.has(quote.id));
        return kept.length === previous.quotes.length ? previous : { ...previous, quotes: kept };
      });
    }
    if (sent.replyTarget && sent.replyOwner && sent.replyInstance) {
      if (
        live.current.replyOwner === sent.replyOwner &&
        live.current.replyInstance === sent.replyInstance
      ) {
        live.current = {
          ...live.current,
          replyInstance: null,
          replyTarget: null,
        };
      }
      setReplyState((previous) => {
        if (
          previous.owner !== sent.replyOwner ||
          previous.instance !== sent.replyInstance
        ) {
          return previous;
        }
        return { owner: previous.owner, instance: null, reply: null };
      });
    }
    const revisions = new Map(sent.items.map((item) => [item.instance, item.revision]));
    if (sent.itemOwner === null || revisions.size === 0) return;
    if (live.current.itemOwner === sent.itemOwner) {
      live.current = {
        ...live.current,
        addressed: live.current.addressed.filter(
          (item) => revisions.get(item.instance) !== item.revision,
        ),
      };
    }
    setItemState((previous) => {
      if (previous.owner !== sent.itemOwner) return previous;
      const kept = previous.items.filter((item) => revisions.get(item.instance) !== item.revision);
      return kept.length === previous.items.length ? previous : { ...previous, items: kept };
    });
  }, []);

  const capture = useCallback((): ChatQuotePayload => {
    const current = live.current;
    return {
      quoteOwner: current.quoteOwner,
      quotes: current.quotes,
      replyOwner: current.replyOwner,
      replyInstance: current.replyInstance,
      replyTarget: current.replyTarget,
      itemOwner: current.itemOwner,
      items: current.addressed,
    };
  }, []);

  // Persist in-flight sets across mid-send contract re-renders so optimistic
  // queue/lifecycle updates never wipe the double-send guard while a submit is pending.
  const inFlightRef = useRef<ChatQuoteInFlightTracker | null>(null);
  if (!inFlightRef.current) {
    inFlightRef.current = {
      quotes: new Set<string>(),
      replies: new Set<string>(),
      items: new Set<string>(),
    };
  }

  // A new contract when this flips, so the composer redraws Send; it asks
  // `hasPendingContent` again when it sends.
  const sendable = addressed.length > 0;
  const quotedContract = useMemo(() => {
    void sendable;
    return withChatQuotes(contract, capture, clearSent, inFlightRef.current!);
  }, [contract, capture, clearSent, sendable]);

  const byMessageId = useSameEntries(useMemo(() => {
    const found = new Map<string, string>();
    for (const row of rows) {
      if (row.kind !== "message") continue;
      found.set(row.id, row.id);
      const busId = nexusMessageId(row);
      if (busId && !found.has(busId)) found.set(busId, row.id);
    }
    return found;
  }, [rows]));
  const navigation = useMemo<ChatQuoteNavigation>(() => ({
    canReveal: (messageId) => byMessageId.has(messageId),
    reveal: (messageId) => {
      const rowId = byMessageId.get(messageId);
      if (rowId) revealRow(rowId);
    },
  }), [byMessageId, revealRow]);

  const listItemReplies = useMemo<ChatListItemReplies>(
    () => ({
      // No proved source visit, no answers.
      enabled: itemOwner !== null,
      add: addItem,
      number: (messageId, item) => addressed.findIndex(reply =>
        reply.messageId === messageId && reply.start === item.start && reply.end === item.end) + 1,
      isSelected: (messageId, item) =>
        items.some((reply) => reply.messageId === messageId && reply.start === item.start && reply.end === item.end),
    }),
    [addItem, itemOwner, items, addressed],
  );

  const pendingItemCount = stillBound(contract) ? addressed.length : 0;
  const rowActions = useMemo<ChatRowActionsContextValue>(
    () => ({
      messageAction,
      replyToRow,
      quoteRow: (rowId: string) => addQuote(rowId, null),
      pendingItemCount,
      activeReply: replyTarget,
      clearReply,
    }),
    [addQuote, clearReply, messageAction, pendingItemCount, replyTarget, replyToRow],
  );

  return {
    quotes,
    quoteOwner,
    replyTarget,
    items,
    addQuote,
    removeQuote,
    replyToRow,
    clearReply,
    rowActions,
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
