import { useSyncExternalStore } from "react";
import { ChevronRight } from "lucide-react";
import type { SpecialChatRowRendererProps } from "@/ui/features/chat/rendering/chatRenderTypes";
import "./recordingEvidence.css";

export const NEXUS_RECORDING_EVIDENCE_KIND = "nexus_recording_evidence";
/** One quiet divider where saved history the lane has not read sits between two rows. */
export const NEXUS_HISTORY_GAP_KIND = "nexus_history_gap";
/** One collapsed line standing for a run of consecutive saved-evidence rows. */
export const NEXUS_RECORDING_EVIDENCE_RUN_KIND = "nexus_recording_evidence_run";

/** Integration view only. The native entry and its payload are never rewritten. */
export type RecordingEvidence = {
  binding: { gateway: string; agentId: string; sessionId: string };
  recordingId: string;
  nativeVersion: { fileIdentity: string; branchId: string; revision: number };
  entry: { revision: number; ordinal: number; branch_id: string; record: Record<string, unknown>;
    processing?: Record<string, unknown>; hook?: Record<string, unknown> };
  kind: string;
  label: string;
};

export function RecordingEvidenceTurn({ metadata, content }: SpecialChatRowRendererProps) {
  const evidence = metadata?.recordingEvidence as RecordingEvidence | undefined;
  if (!evidence?.entry) return <pre className="nx-recording-evidence">{content}</pre>;
  const processing = evidence.entry.record.schema === "nexus.recording.processing.v1"
    && evidence.entry.record.kind === "nexus.recording.processing.v1";
  const hook = evidence.entry.record.schema === "nexus.recording.hook.v1"
    && evidence.entry.record.kind === "nexus.recording.hook.v1";
  const recordLabel = hook ? "Agent hook record" : processing ? "Processing record" : "Source record";
  return (
    <section className="nx-recording-evidence" aria-label="Saved source evidence">
      <div className="nx-recording-evidence__label">Saved evidence · {evidence.kind}</div>
      <div>{evidence.label}</div>
      <details>
        <summary>{recordLabel} · revision {evidence.entry.revision}, ordinal {evidence.entry.ordinal}</summary>
        <pre>{JSON.stringify(evidence, null, 2)}</pre>
      </details>
    </section>
  );
}

/** The evidence rows of one run, exactly as the transcript carried them. */
export type RecordingEvidenceRunRecord = { id: string; content: string; metadata: Record<string, unknown> };
export type RecordingEvidenceRunMetadata = { key: string; records: RecordingEvidenceRunRecord[] };

// Which runs are open: per conversation and run, for this app session only
// (never stored). Closed is the default.
const openRuns = new Set<string>();
const runListeners = new Set<() => void>();

export function recordingEvidenceRunOpen(key: string): boolean {
  return openRuns.has(key);
}

export function setRecordingEvidenceRunOpen(key: string, open: boolean): void {
  if (open === openRuns.has(key)) return;
  if (open) openRuns.add(key);
  else openRuns.delete(key);
  for (const listener of runListeners) listener();
}

function subscribeRuns(listener: () => void): () => void {
  runListeners.add(listener);
  return () => runListeners.delete(listener);
}

/**
 * Saved evidence is hidden from the conversation by default: one quiet line
 * per run ("12 saved records") that opens the same rows in place, drawn by
 * the same component. The rows are not rewritten, merged or interpreted.
 */
export function RecordingEvidenceRun({ metadata }: SpecialChatRowRendererProps) {
  const run = metadata?.evidenceRun as RecordingEvidenceRunMetadata | undefined;
  const key = run?.key ?? "";
  const open = useSyncExternalStore(subscribeRuns, () => recordingEvidenceRunOpen(key));
  if (!run || run.records.length === 0) return null;
  const count = run.records.length;
  const label = `${count} saved ${count === 1 ? "record" : "records"}`;
  return (
    <div className="nx-recording-evidence-run" data-open={open ? "true" : "false"}>
      <button
        type="button"
        className="nx-recording-evidence-run__toggle"
        aria-expanded={open}
        title={open ? "Hide the saved records" : "Saved recording entries, shown as recorded"}
        onClick={() => setRecordingEvidenceRunOpen(key, !open)}
      >
        <ChevronRight aria-hidden="true" className="nx-recording-evidence-run__chevron" />
        {label}
      </button>
      {open ? (
        <div className="nx-recording-evidence-run__records">
          {run.records.map((record) => (
            <RecordingEvidenceTurn key={record.id} role="system" content={record.content} metadata={record.metadata} />
          ))}
        </div>
      ) : null}
    </div>
  );
}

/**
 * Between two stretches of a lane that do not join (older rows the lane kept,
 * newer rows read since): one quiet line, so neither side reads as the other.
 */
export function HistoryGapDivider(_props: SpecialChatRowRendererProps) {
  return (
    <div className="nx-history-gap" role="separator" aria-label="Earlier history not loaded here">
      <span className="nx-history-gap__label">Earlier history not loaded here</span>
    </div>
  );
}
