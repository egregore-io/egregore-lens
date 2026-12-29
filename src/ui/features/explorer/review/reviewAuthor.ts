import type { CommentAuthor } from "@/runtime/types/comments";
import { humanLocalActorName, isGenericLocalActor, isOpaqueAgentId, isOpaqueInternalId } from "@/lib/humanLabels";

/**
 * Resolve display author and `authorType` for a stored review comment entry.
 * Generic local user labels ("User", "user", "local_user", empty) resolve to
 * the signed-in operator's name, falling back to "You" when no operator
 * identity is present. Raw opaque agent IDs (`a_*`) never render verbatim.
 */
export function reviewEntryAuthor(
  author: Pick<CommentAuthor, "type" | "id" | "label">,
  operatorName?: string | null,
): { author: string; authorType: "user" | "agent" } {
  if (author.type === "user") {
    const idFallback = author.id?.trim() && !isOpaqueInternalId(author.id) ? author.id.trim() : "";
    const raw = author.label?.trim() || idFallback;
    return {
      author: isGenericLocalActor(raw) ? humanLocalActorName(raw, operatorName) : raw,
      authorType: "user",
    };
  }
  const label = author.label?.trim() || "";
  if (label && !isOpaqueAgentId(label)) {
    return { author: label, authorType: "agent" };
  }
  const id = author.id?.trim() || "";
  return {
    author: id && !isOpaqueAgentId(id) ? id : "Agent",
    authorType: "agent",
  };
}
