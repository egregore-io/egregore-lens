import { ThemeView } from "@/ui/theme-views/ThemeView";

export type ChatEndView = Readonly<{
  /** The agent answers now. */
  working: boolean;
}>;
const NOTHING = {};

/**
 * What a theme lays beside the end of a chat. It takes no room, and lies behind the words: its box is as wide as the chat and has no height.
 * The turns say `data-asked-at` where the person spoke, with the time, and `data-long` where that is no headline.
 */
export function ChatEndPlace({ working }: ChatEndView) {
  return <ThemeView place="chat.end" given={{ working }} components={NOTHING} parts={NOTHING} frame={(drawn) => <div className="lens-copilot__end" aria-hidden="true">{drawn}</div>}>{null}</ThemeView>;
}
