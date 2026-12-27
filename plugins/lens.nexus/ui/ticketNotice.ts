// A ticket the person closed or reopened, told by the Action Board. The chat shows it as one
// quiet line of Lens, never as something the person wrote.
const TOLD = /\b([A-Z]+-\d+)(?: \(.*?\))? was (closed as Done|abandoned|reopened) by the user\b/g;

// Lens used to send these in the person's own name. Only the exact sentence it wrote counts.
const SENT_AS_PERSON =
  /^Operator (?:(closed) ([A-Z]+-\d+)(?: \(.*\))? as Done|(abandoned) ([A-Z]+-\d+)(?: \(.*\))? \(status: cancelled\)|(reopened) ([A-Z]+-\d+)(?: \(.*\))? \(status: [^()\n]*\))\.(?:\nNote: ([^\n]+))?$/;

/** The lines for what the Action Board told in a delivered notification. */
export function ticketNoticeLines(from: string, body: string): string[] {
  if (from !== "lens.action-board") return [];
  return [...body.matchAll(TOLD)].map(([, ref, change]) =>
    change === "closed as Done" ? `You closed ${ref} as Done` : `You ${change} ${ref}`);
}

/** An old one that came as the person's message: its line, and the note they did type. */
export function ticketNoticeSentAsPerson(body: string): { line: string; note: string } | null {
  const found = SENT_AS_PERSON.exec(body.trim());
  if (!found) return null;
  const [, closed, closedRef, abandoned, abandonedRef, , reopenedRef, note = ""] = found;
  const line = closed ? `You closed ${closedRef} as Done` : abandoned ? `You abandoned ${abandonedRef}` : `You reopened ${reopenedRef}`;
  return { line, note };
}
