import type { SpecialChatRowRendererProps } from "@/ui/features/chat/rendering/chatRenderTypes";
import "./recordingEvidence.css";

export const NEXUS_RECORDING_EVIDENCE_KIND = "nexus_recording_evidence";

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
