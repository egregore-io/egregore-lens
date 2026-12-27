// What a comment message brings besides its words, folded away, and where it belongs by name.
import { useEffect, useState } from "react";
import { lensRuntimeVisit, useLensRuntimeOptional, type LensRuntimeContract } from "@/runtime";
import { AssistantMarkdown } from "@/ui/features/chat/rendering/xmlRenderers";
import { loadDiscussionReference, type DiscussionTarget } from "@/ui/features/references/chips/discussionReference";
import { discussionOwner } from "@/ui/features/references/discussionOwners";
import { openChatFileInRail } from "@/ui/workbench/routing/openChatFile";
import { useUnplacedAnswer } from "@/stores/threads/unplacedAnswers";
import { discussionOfFile, discussionReferenceOf, isFileDiscussion, rememberDiscussionPlace, type DiscussionExtras, type DiscussionMessage } from "./messageThread";

const KEPT_MS = 60_000;
const MAX_KEPT = 200;
const found = new Map<string, { at: number; target: Promise<DiscussionTarget | null> }>();

function find(reference: string, runtime: LensRuntimeContract | null) {
  const key = `${lensRuntimeVisit()}\n${reference}`;
  const known = found.get(key);
  if (known && Date.now() - known.at < KEPT_MS) return known.target;
  const target = loadDiscussionReference(reference, runtime);
  found.delete(key);
  found.set(key, { at: Date.now(), target });
  if (found.size > MAX_KEPT) found.delete(found.keys().next().value!);
  return target;
}

/** The message with its file, where the message itself did not say it, and a ticket's or decision's title. */
export function useDiscussionPlace(message: DiscussionMessage): { message: DiscussionMessage; title: string | null } {
  const runtime = useLensRuntimeOptional();
  const reference = discussionReferenceOf(message);
  const known = isFileDiscussion(message) && Boolean(message.filePath || message.link);
  const [at, setAt] = useState<{ reference: string; path: string | null; title: string | null } | null>(null);
  useEffect(() => {
    if (known || !runtime) return;
    let live = true;
    void find(reference, runtime).then((target) => {
      if (!live || !target) return;
      const file = target.ownerKind.startsWith("file");
      const title = file ? null : discussionOwner(target.ownerKind)?.peek?.(target).ownerTitle ?? null;
      if (file) rememberDiscussionPlace(target.threadRef, discussionOfFile(target.ownerRef));
      setAt({ reference, path: file ? target.ownerRef : null, title });
    });
    return () => { live = false; };
  }, [known, reference, runtime]);
  const mine = at?.reference === reference ? at : null;
  return {
    message: isFileDiscussion(message) && !known && mine?.path ? { ...message, ...discussionOfFile(mine.path), fileKind: message.fileKind } : message,
    title: mine?.title ?? null,
  };
}

/** The marked text and what was said before, folded away under plain words. */
export function CommentMore({ message, layoutWidth }: { message: DiscussionExtras & { content: string }; layoutWidth?: number }) {
  const { quote, earlier, earlierFile, files, content } = message;
  const brought = files && files.join(", ") !== content ? files : null;
  if (!quote && !earlier && !earlierFile && !brought) return null;
  return (
    <div className="nx-abc-more">
      {brought ? <p className="nx-abc-files">With {brought.join(", ")}</p> : null}
      {quote ? (
        <details>
          <summary>The marked text</summary>
          <blockquote>{quote}</blockquote>
        </details>
      ) : null}
      {earlier || earlierFile ? (
        <details>
          <summary>What was said before</summary>
          {earlier?.map(({ who, text }, index) => (
            <div key={index} className="nx-abc-earlier">
              <b>{who}</b>
              <AssistantMarkdown content={text} layoutWidth={layoutWidth} />
            </div>
          ))}
          {earlierFile ? (
            <button type="button" className="nx-abc-open" onClick={() => openChatFileInRail(earlierFile)}>Open everything that was said before</button>
          ) : null}
        </details>
      ) : null}
    </div>
  );
}

/** Why an answer is only here and not in its discussion. */
export function AnswerNotPlaced({ messageId }: { messageId: string | null | undefined }) {
  const why = useUnplacedAnswer(messageId);
  return why ? <p className="nx-abc-unplaced" role="status">{why.text}</p> : null;
}
