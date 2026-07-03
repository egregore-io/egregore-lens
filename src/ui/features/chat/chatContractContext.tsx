// The ChatContract context — how the composer stack (and any other panel
// child) reads the conversation it serves. ChatPanel PROVIDES it; children
// consume via useChatContract(). One door: no panel child reaches into
// session stores for conversation state (resolve-from-contract).
import { createContext, useContext, type ReactNode } from "react";
import type { ChatContract } from "@/ui/workbench/contracts";

const ChatContractContext = createContext<ChatContract | null>(null);

export function ChatContractProvider({
  contract,
  children,
}: {
  contract: ChatContract;
  children: ReactNode;
}) {
  return (
    <ChatContractContext.Provider value={contract}>
      {children}
    </ChatContractContext.Provider>
  );
}

export function useChatContract(): ChatContract {
  const contract = useContext(ChatContractContext);
  if (!contract) {
    throw new Error(
      "useChatContract must be used inside a ChatPanel (ChatContractProvider)",
    );
  }
  return contract;
}
