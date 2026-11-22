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

export const ChatRowRevealContext = createContext<ReturnType<typeof createChatRowReveal>>({
  reveal() {},
  subscribe: () => () => {},
});

export function useChatRowReveal() {
  return useContext(ChatRowRevealContext);
}
