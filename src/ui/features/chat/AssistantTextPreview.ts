import { createContext } from "react";

// Display only. Never pass provisional text to transcript adapters, message
// actions, reading positions, or the unread counter.
export const AssistantTextPreview = createContext<{ chatId: string; id: string; text: string } | null>(null);
