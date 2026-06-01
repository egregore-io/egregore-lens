import { useMemo } from "react";
import { createMockChatPort, type ChatPort } from "@/ports";
import { CodexChatHistoryView } from "./CodexChatHistory";

export function MockChatHistory({
  port,
}: {
  port?: Partial<ChatPort>;
}) {
  const chat = useMemo(() => createMockChatPort(port), [port]);
  return <CodexChatHistoryView chat={chat} compact />;
}
