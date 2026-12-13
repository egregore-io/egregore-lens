import { useProjectCommentDelivery } from "@/stores/extensions/commentDelivery";
import { mentionTargetsOf } from "./recipientDecision";
import { documentMentionDispatch } from "./sendComment";
import type { CommentMentionControl } from "./CommentMentions";

export function useDocumentNoteMentions(projectId: string | null) {
  const delivery = useProjectCommentDelivery({ projectId, assigneeId: null });
  const control: CommentMentionControl | null = delivery ? {
    candidates: mentionTargetsOf(delivery).map(row => row.candidate),
    reachOf: () => ({ notified: true, reason: null }),
  } : null;
  return { control, capture: (text: string) => documentMentionDispatch(delivery, text) };
}
