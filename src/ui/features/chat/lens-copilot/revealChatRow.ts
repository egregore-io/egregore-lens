// Each pane owns its reveal requests, including when two panes show the same chat.
import { createContext, useContext } from "react";

type RevealListener = (rowId: string) => void;

export function createChatRowReveal() {
  const listeners = new Set<RevealListener>();
  return {
    reveal(rowId: string) {
      for (const listener of listeners) listener(rowId);
    },
    subscribe(listener: RevealListener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

export type ChatRowReveal = ReturnType<typeof createChatRowReveal>;

/** What a transcript reads when no pane owns reveal requests: nothing moves. */
export const INERT_CHAT_ROW_REVEAL: ChatRowReveal = {
  reveal() {},
  subscribe: () => () => {},
};

export const ChatRowRevealContext = createContext<ChatRowReveal>(INERT_CHAT_ROW_REVEAL);

export function useChatRowReveal() {
  return useContext(ChatRowRevealContext);
}
