import type { Entry, State } from "./store";

const minutes = (seconds: number) => seconds < 90 ? `${seconds} s` : seconds < 5400 ? `${Math.round(seconds / 60)} min` : `${Math.round(seconds / 3600)} h`;

export function ago(at: number, now = Date.now()): string {
  const passed = Math.max(0, Math.round((now - at) / 60_000));
  if (passed < 1) return "just now";
  if (passed < 60) return `${passed} min ago`;
  const hours = Math.round(passed / 60);
  return hours < 48 ? `${hours} h ago` : `${Math.round(hours / 24)} days ago`;
}

/** How a piece of work went, after its name. */
export function how(entry: Entry, now = Date.now()): string {
  if (entry.state === "running") return `running for ${minutes(Math.max(0, Math.round((now - entry.startedAt) / 1000)))}`;
  if (entry.state === "not_run") return entry.finishedAt === null ? "never said how it ended" : "did not run";
  return entry.durationS === null ? entry.state : `${entry.state} after ${minutes(entry.durationS)}`;
}

export const who = (entry: Entry) => entry.byName || "Unknown agent";

/** The latest result there is. What did not run says nothing. */
export const lastOf = (entries: readonly Entry[]) => entries.filter(({ state }) => state === "passed" || state === "failed")
  .reduce<Entry | undefined>((last, entry) => !last || (entry.finishedAt ?? 0) >= (last.finishedAt ?? 0) ? entry : last, undefined);

export const stateWord: Record<State, string> = { running: "running", passed: "passed", failed: "failed", not_run: "did not run" };
