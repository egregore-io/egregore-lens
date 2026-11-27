import type { SpecialChatRowRendererProps } from "@/ui/features/chat/rendering/chatRenderTypes";
import type { NexusCompactionEpisode } from "../sessionStreamStore";
import { compactingTooltip } from "./CompactingStrip";

export const NEXUS_COMPACTION_KIND = "nexus_compaction";

export function formatCompactionDuration(durationMs: number | null | undefined): string | null {
  if (typeof durationMs !== "number" || !Number.isFinite(durationMs) || durationMs < 0) {
    return null;
  }
  const totalSeconds = Math.round(durationMs / 1000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
}

function formatClockTime(timestampMs: number | null | undefined): string | null {
  if (typeof timestampMs !== "number" || !Number.isFinite(timestampMs) || timestampMs <= 0) {
    return null;
  }
  const date = new Date(timestampMs);
  if (Number.isNaN(date.getTime())) return null;
  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");
  return `${hours}:${minutes}`;
}

export function completedCompactionTooltip(episode: NexusCompactionEpisode): string {
  const adverb =
    episode.trigger === "auto"
      ? "automatically"
      : episode.trigger === "manual"
        ? "manually"
        : null;
  const time = formatClockTime(episode.endedAt);
  const duration = formatCompactionDuration(episode.durationMs);
  if (!adverb && !time && !duration) {
    return "Context compacted";
  }
  const leadParts = ["Compacted"];
  if (adverb) leadParts.push(adverb);
  if (time) leadParts.push(`at ${time}`);
  const lead = leadParts.join(" ");
  return duration ? `${lead} · took ${duration}` : lead;
}

function FoldIcon() {
  return (
    <svg
      className="nx-compact-marker-icon"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M2.8 8h10.4M8 2.2v3.6M6.2 4.2 8 5.9l1.8-1.7M8 13.8v-3.6M6.2 11.8 8 10.1l1.8 1.7" />
    </svg>
  );
}

function readEpisode(metadata: SpecialChatRowRendererProps["metadata"]): NexusCompactionEpisode | null {
  const raw = metadata?.compaction;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const candidate = raw as Partial<NexusCompactionEpisode>;
  if (
    typeof candidate.operationId !== "string" ||
    !candidate.operationId.trim() ||
    (candidate.phase !== "started" && candidate.phase !== "ended")
  ) {
    return null;
  }
  return candidate as NexusCompactionEpisode;
}

export function CompactionTranscriptMarker({ metadata }: SpecialChatRowRendererProps) {
  const episode = readEpisode(metadata);
  if (!episode) return null;

  if (episode.phase === "started") {
    return (
      <div className="nx-compact-marker-row">
        <div
          className="nx-compact-marker"
          data-testid="nexus-compaction-marker"
          data-state="active"
          role="status"
          title={compactingTooltip(episode.trigger)}
        >
          <span className="nx-compact-spin-sm" aria-hidden="true" />
          <span className="nx-compact-marker-label">Compacting…</span>
          {episode.trigger ? (
            <>
              <span className="nx-compact-marker-dot" aria-hidden="true" />
              <span className="nx-compact-marker-meta">{episode.trigger}</span>
            </>
          ) : null}
        </div>
      </div>
    );
  }

  const duration = formatCompactionDuration(episode.durationMs);
  return (
    <div className="nx-compact-marker-row">
      <div
        className="nx-compact-marker"
        data-testid="nexus-compaction-marker"
        data-state="done"
        title={completedCompactionTooltip(episode)}
      >
        <FoldIcon />
        <span className="nx-compact-marker-label">Context compacted</span>
        {episode.trigger ? (
          <>
            <span className="nx-compact-marker-dot" aria-hidden="true" />
            <span className="nx-compact-marker-meta">{episode.trigger}</span>
          </>
        ) : null}
        {duration ? (
          <>
            <span className="nx-compact-marker-dot" aria-hidden="true" />
            <span className="nx-compact-marker-meta">{duration}</span>
          </>
        ) : null}
      </div>
    </div>
  );
}
