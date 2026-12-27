// An entry of a note as a review host makes it, from the few words that a test cares about.
import type { ReviewEntry } from "./reviewTypes";

let made = 0;
export function reviewEntry(entry: Omit<ReviewEntry, "comment">): ReviewEntry {
  const agent = entry.authorType === "agent";
  const number = ++made;
  return { ...entry, comment: {
    id: `entry-${number}`, alias: `TH-1#${number}`, number, threadId: "t", body: entry.body, createdAt: 1_000 * number, delivery: [],
    author: { kind: agent ? "agent" : "user", label: entry.author }, provenance: agent ? "relay" : "local",
  } };
}
