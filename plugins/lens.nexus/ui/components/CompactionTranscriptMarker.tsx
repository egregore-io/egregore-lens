import { timeOfDay } from "@/ui/design/utils/dayClock";
import type { SpecialChatRowRendererProps } from "@/ui/features/chat/rendering/chatRenderTypes";
import type { NexusCompactionEpisode } from "../sessionStreamStore";
import { compactingTooltip, formatCompactionTokenDelta } from "./CompactingStrip";

export const NEXUS_COMPACTION_KIND = "nexus_compaction";

function formatClockTime(timestampMs: number | null | undefined): string | null {
  if (typeof timestampMs !== "number" || !Number.isFinite(timestampMs) || timestampMs <= 0) {
    return null;
  }
  const date = new Date(timestampMs);
  if (Number.isNaN(date.getTime())) return null;
  return timeOfDay(date);
}

export function completedCompactionTooltip(episode: NexusCompactionEpisode): string {
  const adverb =
    episode.trigger === "auto"
      ? "automatically"
      : episode.trigger === "manual"
        ? "manually"
        : null;
  const time = formatClockTime(episode.endedAt);
  const sizeDelta = formatCompactionTokenDelta(episode.preTokens, episode.postTokens);
  if (!adverb && !time && !sizeDelta) {
    return "Context compacted";
  }
  const leadParts = ["Compacted"];
  if (adverb) leadParts.push(adverb);
  if (time) leadParts.push(`at ${time}`);
  if (sizeDelta) leadParts.push(`(${sizeDelta})`);
  return leadParts.join(" ");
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
      <div
        className="nx-compact-marker-row nx-event-sep"
        role="separator"
        aria-label="Compacting"
      >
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

  const sizeDelta = formatCompactionTokenDelta(episode.preTokens, episode.postTokens);

  if (episode.summary?.trim()) {
    return (
      <details className="nx-compact-summary" data-testid="nexus-compaction-marker" data-state="done">
        <summary className="nx-compact-marker" title={completedCompactionTooltip(episode)}>
          <FoldIcon /> Conversation compacted
          {sizeDelta ? (
            <>
              <span className="nx-compact-marker-dot" aria-hidden="true" />
              <span className="nx-compact-marker-meta" data-testid="nexus-compaction-size-delta">{sizeDelta}</span>
            </>
          ) : null}
        </summary>
        <div style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", maxHeight: "24em", overflowY: "auto" }}>
          {episode.summary}
        </div>
      </details>
    );
  }

  const endedClock = formatClockTime(episode.endedAt);

  return (
    <div
      className="nx-compact-marker-row nx-event-sep"
      role="separator"
      aria-label="Context compacted"
    >
      <div
        className="nx-compact-marker"
        data-testid="nexus-compaction-marker"
        data-state="done"
        title={completedCompactionTooltip(episode)}
      >
        <FoldIcon />
        {episode.trigger === "manual" ? (
          <span className="nx-cmd-chip">/compact</span>
        ) : null}
        <span className="nx-compact-marker-label">Context compacted</span>
        {sizeDelta ? (
          <>
            <span className="nx-compact-marker-dot" aria-hidden="true" />
            <span className="nx-compact-marker-meta" data-testid="nexus-compaction-size-delta">{sizeDelta}</span>
          </>
        ) : null}
        {episode.trigger && episode.trigger !== "manual" ? (
          <>
            <span className="nx-compact-marker-dot" aria-hidden="true" />
            <span className="nx-compact-marker-meta">{episode.trigger}</span>
          </>
        ) : null}
        {endedClock ? (
          <>
            <span className="nx-compact-marker-dot" aria-hidden="true" />
            <span className="nx-compact-marker-meta">{endedClock}</span>
          </>
        ) : null}
      </div>
    </div>
  );
}
