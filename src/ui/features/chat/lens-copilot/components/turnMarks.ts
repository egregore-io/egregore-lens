import type { CodexTurn } from "../../history/types";

const clock = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });
/** More than this is no headline any more. */
const SHORT = 140;

/** What a style can read on a turn: that the person said it, when, and that it is long. */
export function turnMarks(turn: CodexTurn) {
  const first = turn.kind === "turn" && turn.items[0]?.kind === "message" ? turn.items[0].item : null;
  if (first?.role !== "user") return undefined;
  return {
    "data-asked-at": first.timestamp ? clock.format(first.timestamp) : "",
    "data-long": first.content.length > SHORT || first.content.trim().includes("\n") ? "" : undefined,
  };
}
