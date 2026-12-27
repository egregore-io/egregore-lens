import type { CommentSubjectInput } from "@/ports/comments/CommentsPort";
import type { ChangeDetail } from "./changesStore";

export type ChangeSubject = Extract<CommentSubjectInput, { kind: "element" }>;

const OWNER = "lens.activity";
const TITLE_MAX = 200;

/** The change as a whole, as the comments know it: whose it is, which one, and where it is opened. */
export function changeSubject(projectId: string, detail: Pick<ChangeDetail, "changeKey" | "title"> | null): ChangeSubject | null {
  if (!projectId || !detail) return null;
  const [repoId, kind, ...rest] = detail.changeKey.split(":");
  const target = rest.join(":");
  if (!repoId || !kind || !target || /\p{Cs}/u.test(detail.changeKey)) return null;
  const title = Array.from(detail.title.replace(/[\s\p{Cc}\p{Cs}]+/gu, " ").trim()).slice(0, TITLE_MAX).join("").trim();
  // The slashes in the name of a branch stay as they are.
  const path = [projectId, "change", repoId, kind, ...target.split("/")].map(encodeURIComponent).join("/");
  return { kind: "element", owner: OWNER, elementId: detail.changeKey, projectId, title: title || "Change", link: `lens://project/${path}` };
}
