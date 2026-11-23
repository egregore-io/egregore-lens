// The quotes of one chat panel: added from its transcript, shown above its
// chat bar, and sent with its next message.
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
  isSlashCommand,
  quoteFromRow,
  type ChatQuote,
} from "./chatQuotes";
import type { ChatQuoteNavigation } from "./ChatQuoteCards";

const NO_QUOTES: readonly ChatQuote[] = [];

/**
 * The same contract with a submit (and steer) that sends the waiting quotes
 * ahead of the text, then drops only the quotes that went out. A failed send
 * keeps them, as the composer keeps the draft. A slash command goes out
 * untouched and leaves the quotes for the next message.
 */
export function withChatQuotes(
  contract: ChatContract,
  readQuotes: () => readonly ChatQuote[],
  onSent: (ids: readonly string[]) => void,
): ChatContract {
  const composer = contract.core.composer;
  const quoted =
    (send: (input: ChatInput) => Promise<void> | void) => async (input: ChatInput) => {
      const quotes = readQuotes();
      if (quotes.length === 0 || isSlashCommand(input.text)) {
        await send(input);
        return;
      }
      await send({ ...input, text: composeQuotedMessage(quotes, input.text) });
      onSent(quotes.map((quote) => quote.id));
    };
  const steer = composer.steer;
  return {
    ...contract,
    core: {
      ...contract.core,
      composer: {
        ...composer,
        submit: quoted((input) => composer.submit(input)),
        ...(steer ? { steer: quoted((input) => steer.call(composer, input)) } : {}),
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

export function useChatQuotes({
  contract,
  focusComposer,
  revealRow,
}: {
  contract: ChatContract;
  focusComposer(): void;
  revealRow(rowId: string): void;
}) {
  const chatId = contract.core.identity.chatId;
  const rows = contract.core.transcript.rows;
  const [state, setState] = useState<{ chatId: string; quotes: readonly ChatQuote[] }>({
    chatId,
    quotes: NO_QUOTES,
  });
  // Quotes belong to the chat they were taken in; another chat in the same
  // panel starts with none.
  const quotes = state.chatId === chatId ? state.quotes : NO_QUOTES;
  const live = useRef({ chatId, quotes, rows, contract, focusComposer });
  live.current = { chatId, quotes, rows, contract, focusComposer };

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
        const base = previous.chatId === current.chatId ? previous.quotes : NO_QUOTES;
        if (base.some((existing) => existing.rowId === quote.rowId && existing.text === quote.text)) {
          return previous.chatId === current.chatId ? previous : { chatId: current.chatId, quotes: base };
        }
        return { chatId: current.chatId, quotes: [...base, quote] };
      });
      current.focusComposer();
    },
    [messageRow],
  );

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

  const quotedContract = useMemo(
    () => withChatQuotes(contract, () => live.current.quotes, removeQuotes),
    [contract, removeQuotes],
  );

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

  return { quotes, addQuote, removeQuote, quotable, messageText, quotedContract, navigation };
}
