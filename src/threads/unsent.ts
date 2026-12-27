// Which saved comments of the person still have to go out. One rule for every place that has comments:
// all of them, but for what somebody has and what may have arrived.

export type SavedComment = {
  number: number;
  /** Per recipient what Nexus answered; null while it has not. */
  answers: readonly (string | null)[];
  body: string;
};

/** Somebody has it, or may have it: Lens asks by itself, and never sends it a second time. */
export const isOnItsWay = (answers: SavedComment["answers"]) =>
  answers.some((state) => state === "accepted_by_bus" || state === "delivered" || state === "unknown" || state === null);

/** In the order in which they were written. `read` gives null for whatever is not a comment that can be sent. */
export function unsentComments<T>(entries: readonly T[], read: (entry: T) => SavedComment | null): T[] {
  const saved = entries.flatMap((entry) => {
    const comment = read(entry);
    return comment ? [{ entry, ...comment }] : [];
  }).sort((a, b) => a.number - b.number);
  return saved.filter(({ number, answers, body }) => !isOnItsWay(answers)
    // Lens wrote a refused one once more, in the same words, to ask it again for a newer version: that one stands for it.
    && !(answers.length && saved.some((later) => later.number > number && later.body === body))).map(({ entry }) => entry);
}
