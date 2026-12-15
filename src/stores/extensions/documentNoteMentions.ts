import { documentNoteMentionsFor } from "@/ui/features/comments";
import { useProjectCommentDelivery } from "./commentDelivery";

export function useDocumentNoteMentions(projectId: string | null) {
  const delivery = useProjectCommentDelivery({ projectId, assigneeId: null });
  return documentNoteMentionsFor(delivery);
}
