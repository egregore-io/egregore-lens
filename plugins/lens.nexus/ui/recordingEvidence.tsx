import type { SpecialChatRowRendererProps } from "@/ui/features/chat/rendering/chatRenderTypes";
import "./recordingEvidence.css";

export const NEXUS_RECORDING_EVIDENCE_KIND = "nexus_recording_evidence";
/** One quiet divider where saved history the lane has not read sits between two rows. */
export const NEXUS_HISTORY_GAP_KIND = "nexus_history_gap";
/** Legacy cached run kind: kept registered with an empty renderer. */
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

/** Legacy renderer keys remain registered so cached rows cannot fall back to
 * raw text. T-456 excludes new evidence rows at the chat projection boundary.
 */
export function RecordingEvidenceTurn(_props: SpecialChatRowRendererProps) {
  return null;
}

/** Legacy cached run DTOs; new transcripts never carry these records. */
export type RecordingEvidenceRunRecord = { id: string; content: string; metadata: Record<string, unknown> };
export type RecordingEvidenceRunMetadata = { key: string; records: RecordingEvidenceRunRecord[] };

/** Legacy run metadata is accepted but never rendered in a conversation. */
export function RecordingEvidenceRun(_props: SpecialChatRowRendererProps) {
  return null;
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
