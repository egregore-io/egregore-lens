import { opensWrittenTarget, openWrittenTarget } from "@/ui/features/references/chips/openWrittenTarget";
import { isFileDiscussion, type DiscussionMessage } from "./messageThread";

/** Whether the discussion is on something that a plugin shows, not on a file, a ticket or a decision. */
export const isElementDiscussion = (message: DiscussionMessage) => isFileDiscussion(message) && message.fileKind === "element";

/** Opens what the discussion is on. Undefined when nothing here opens its link: then there is no button. */
export function elementOpener(message: DiscussionMessage): (() => void) | undefined {
  const link = isFileDiscussion(message) ? message.link : undefined;
  return link && opensWrittenTarget(link) ? () => void openWrittenTarget(link) : undefined;
}
