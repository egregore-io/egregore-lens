import type { CommentAuthor } from "@/runtime/types/comments";

/**
 * Resolve display author and `authorType` for a stored review comment entry.
 * Generic local user labels ("User", "user", empty) resolve to the signed-in
 * operator's name, falling back to "You" when no operator identity is present.
 */
export function reviewEntryAuthor(
  author: Pick<CommentAuthor, "type" | "id" | "label">,
  operatorName?: string | null,
): { author: string; authorType: "user" | "agent" } {
  if (author.type === "user") {
    const raw = author.label?.trim() || author.id?.trim() || "";
    const isGeneric = !raw || raw.toLowerCase() === "user";
    return {
      author: isGeneric ? operatorName?.trim() || "You" : raw,
      authorType: "user",
    };
  }
  return {
    author: author.label || author.id,
    authorType: "agent",
  };
}
