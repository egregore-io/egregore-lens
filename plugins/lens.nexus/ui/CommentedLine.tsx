// The one quiet line that a chat has for something a person wrote on a place in Lens. The words and all that the agent got with
// them stand at that place; the line leads there.
import { useLensRuntimeOptional } from "@/runtime";
import { useLayoutPortOptional } from "@/stores/workbench/layout";
import { openDiscussionReference } from "@/ui/features/references/openDiscussionReference";
import { openChatFileInRail } from "@/ui/workbench/routing/openChatFile";
import { elementOpener, isElementDiscussion } from "./elementDiscussion";
import { discussionPlaceName, discussionReferenceOf, isFileDiscussion, type DiscussionMessage } from "./messageThread";
import "./actionBoardCommentCard.css";

export function CommentedLine({ author, message, onOpen }: { author: string; message: DiscussionMessage; onOpen?: () => void }) {
  const layout = useLayoutPortOptional();
  const runtime = useLensRuntimeOptional();
  const path = isFileDiscussion(message) ? message.filePath : undefined;
  const open = isElementDiscussion(message) ? elementOpener(message) : path ? () => openChatFileInRail(path, { commentThreadRef: message.threadRef })
    : layout ? () => void openDiscussionReference(discussionReferenceOf(message), layout, undefined, runtime) : onOpen;
  const words = `${author} commented on ${discussionPlaceName(message)}`;
  return (
    <p className="nx-commented" data-testid="commented-line">
      {open ? <button type="button" onClick={event => { event.stopPropagation(); open(); }}>{words}</button> : words}
    </p>
  );
}
