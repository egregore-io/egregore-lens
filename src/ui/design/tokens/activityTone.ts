import "./activityTone.css";

export type ActivityTone = "neutral" | "accent" | "good" | "warning" | "danger";

const tones = new Map<string, ActivityTone>([
  ["active", "warning"],
  ["urgent", "warning"],
  ["in_progress", "warning"],
  ["started", "warning"],
  ["held", "warning"],
  ["decision_asked", "warning"],
  ["decision_changed", "warning"],
  ["decision_reopened", "warning"],
  ["working", "accent"],
  ["review", "accent"],
  ["column_review", "accent"],
  ["your_comment", "accent"],
  ["your_decision", "accent"],
  ["in_review", "accent"],
  ["sent_to_review", "accent"],
  ["discussion_opened", "accent"],
  ["ready", "good"],
  ["verdict", "good"],
  ["column_done", "good"],
  ["done", "good"],
  ["passed", "good"],
  ["shipped", "good"],
  ["ticket_closed", "good"],
  ["decision_answered", "good"],
  ["blocked", "danger"],
  ["decision_withdrawn", "danger"],
  ["column_waiting", "warning"],
  ["waiting", "warning"],
]);

/** Routine activity, unstarted stages and unknown future kinds use neutral ink. */
export function activityTone(kind: string): ActivityTone {
  const exact = tones.get(kind);
  if (exact) return exact;
  // Historical project-stream events include producer-specific names.
  if (
    kind.includes("error") ||
    kind.includes("comment") ||
    kind.includes("waiting")
  )
    return "warning";
  if (
    kind === "tool_end" ||
    kind.includes("completed") ||
    kind.includes("resolved")
  )
    return "good";
  if (kind === "assistant_message" || kind.includes("artifact"))
    return "accent";
  return "neutral";
}
