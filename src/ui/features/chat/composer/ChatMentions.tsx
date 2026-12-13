import { createContext } from "react";
import type { CommentMentionControl } from "@/ui/features/comments/CommentMentions";

/** The conversation provides suggestions only; send resolves against its live roster. */
export const ChatMentionsContext = createContext<CommentMentionControl | null>(null);
