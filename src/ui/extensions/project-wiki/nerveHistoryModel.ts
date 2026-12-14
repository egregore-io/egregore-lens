import type { ProjectHistoryEntry } from "@/ui/extensions/host";

const status = {
  pending: "history pending",
  failed: "history not recorded",
  unavailable: "history unavailable",
  not_enrolled: "history off",
  partial: "history incomplete",
  unknown: "history uncertain",
  not_queued: "history not queued",
  held: "history on hold",
};

type BylineState = {state: "recorded"; updatedAt: number} | {state: keyof typeof status; savedAt: number; reason?: string};

export function historyByline(entry: BylineState) {
  if (entry.state === "recorded") return { text: "updated " + new Date(entry.updatedAt).toLocaleString(), opensHistory: true };
  const detail = entry.reason ? " · " + entry.reason : "";
  return { text: status[entry.state] + detail, opensHistory: entry.state !== "not_enrolled" };
}

export function historyEntryLabel(entry: {writerLabel: string; recordedByLens: boolean; source: ProjectHistoryEntry["source"]}) {
  return entry.writerLabel + (entry.recordedByLens ? "" : " · not recorded by Lens");
}

export function diffLines(diff: {path: string; text: string}) {
  type Line = {kind: "hunk" | "context" | "added" | "removed"; text: string};
  const result: Line[] = [];
  for (const line of diff.text.split("\n")) {
    if (line.startsWith("@@")) result.push({kind: "hunk", text: line});
    else if (result.length && /^[+ -]/.test(line)) {
      result.push({kind: line[0] === "+" ? "added" : line[0] === "-" ? "removed" : "context", text: line.slice(1)});
    }
  }
  return result;
}
