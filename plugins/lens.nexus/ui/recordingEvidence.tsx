import { createContext, useContext, useEffect, useState } from "react";
import { useOnScreen } from "@lens/plugin";
import type { SpecialChatRowRendererProps } from "@/ui/features/chat/rendering/chatRenderTypes";
import "./recordingEvidence.css";

export const NEXUS_RECORDING_EVIDENCE_KIND = "nexus_recording_evidence";
/** The place between two rows where saved history may be missing that the lane has not read. */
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
 * raw text. excludes new evidence rows at the chat projection boundary.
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

/** The gaps of the chat around it: what reads them, and whether the last read failed. */
export const HistoryGaps = createContext<{ fill(side: "above" | "below"): Promise<boolean>; failed: boolean } | null>(null);

/** A gap is read when it is so near, so that mostly nobody sees it. */
const GAP_SCREENS_AWAY = 2;

/**
 * Between two rows of a chat between which others may be missing. Once it comes near, they are read,
 * and it is gone. It says something only when that fails.
 */
export function HistoryGap({ metadata }: SpecialChatRowRendererProps) {
  const gaps = useContext(HistoryGaps);
  const { ref, onScreen } = useOnScreen(GAP_SCREENS_AWAY);
  const [parts, readNext] = useState(0);
  const side = metadata?.side === "below" ? "below" : "above";
  const failed = gaps?.failed === true;
  const fill = gaps?.fill;
  useEffect(() => {
    if (!onScreen || failed || !fill) return;
    let seen = true;
    void fill(side).then((more) => { if (seen && more) readNext((count) => count + 1); });
    return () => { seen = false; };
  }, [failed, fill, onScreen, parts, side]);
  if (!failed) return <div ref={ref} className="nx-history-gap" aria-hidden="true" />;
  return (
    <div ref={ref} className="nx-history-gap nx-history-gap--failed" role="status">
      <span>Some messages could not be loaded</span>
      <button type="button" className="nx-history-gap__again" onClick={() => void fill?.(side)}>Try again</button>
    </div>
  );
}
