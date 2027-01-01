import { fileNameOf } from "@/files/paths";
import { toast } from "@/stores/toasts";
import type { CommentSubjectInput } from "@/ports/comments/CommentsPort";
import type { CommentSendOutcome } from "./sendComment";

/** Long enough to read, also for somebody who just went elsewhere. */
const SHOWN_MS = 15_000;

/** A result that nobody would see where it belongs, because that place is no longer shown. */
export function sayUnseen(message: string): void {
  toast({ kind: "error", message, durationMs: SHOWN_MS });
}

export function discussionName(subject: CommentSubjectInput): string {
  if (subject.kind === "file" || subject.kind === "file_range") return fileNameOf(subject.path) || "a file";
  if (subject.kind === "element") return subject.title;
  return subject.alias || (subject.kind === "task" ? "a ticket" : "a decision");
}

/** The comment is there, but some of its agents did not get it. */
export function sayUnsent(name: string, outcomes: readonly Pick<CommentSendOutcome, "label" | "ok" | "error" | "pending">[], more: readonly string[] = []): void {
  const pending = outcomes.filter(outcome => outcome.pending).map(({ label }) => "@" + label.replace(/^@/, ""));
  const reasons = [...outcomes.flatMap(({ label, ok, error, pending }) => ok || pending ? [] : [`@${label.replace(/^@/, "")}: ${error || "not sent."}`]), ...more];
  if (pending.length) {
    toast({ kind: reasons.length ? "error" : "info", durationMs: SHOWN_MS, message: [
      `Your comment on ${name} is saved. Delivery unconfirmed for ${pending.join(", ")}.`, ...reasons,
    ].join(" ") });
  } else if (reasons.length) sayUnseen(`Your comment on ${name} is saved, but did not reach everybody. ${[...new Set(reasons)].join(" ")}`);
}
