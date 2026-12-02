import type { SpecialChatRowRendererProps } from "@/ui/features/chat/rendering/chatRenderTypes";

export const NEXUS_SLASH_COMMAND_KIND = "nexus_slash_command";

export type NexusSlashCommandPhase = "sent" | "running" | "done" | "failed";

export type NexusSlashCommandPayload = {
  command: string;
  args?: string | null;
  phase?: NexusSlashCommandPhase | null;
  detail?: string | null;
};

/**
 * Matches only genuine session-control slash commands (`/model`, `/clear`,
 * and bare `/compact`). `/compact <note>` and prompt/skill commands (`/review`,
 * `/plan`, custom skills) return `null` so they stay normal user bubbles.
 */
export function parseControlSlashCommand(
  body: string,
): { command: "model" | "clear" | "compact"; args?: string } | null {
  const trimmed = body.trim();
  if (!trimmed.startsWith("/") || /[\r\n]/.test(trimmed)) return null;
  if (/^\/compact$/i.test(trimmed)) return { command: "compact" };
  if (/^\/clear$/i.test(trimmed)) return { command: "clear" };
  const modelMatch = /^\/model(?:\s+(.+))?$/i.exec(trimmed);
  if (modelMatch) {
    const args = modelMatch[1]?.trim();
    return args ? { command: "model", args } : { command: "model" };
  }
  return null;
}

function normalizePhase(raw: unknown): NexusSlashCommandPhase {
  if (raw === "sent" || raw === "running" || raw === "failed" || raw === "done") {
    return raw;
  }
  return "sent";
}

function readSlashCommand(
  metadata: SpecialChatRowRendererProps["metadata"],
): (NexusSlashCommandPayload & { command: string; phase: NexusSlashCommandPhase }) | null {
  const raw = metadata?.slashCommand;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const candidate = raw as Partial<NexusSlashCommandPayload>;
  if (typeof candidate.command !== "string") return null;
  const command = candidate.command.trim().replace(/^\/+/, "").toLowerCase();
  if (!command) return null;
  const args = typeof candidate.args === "string" ? candidate.args.trim() : "";
  const detail = typeof candidate.detail === "string" ? candidate.detail.trim() : "";
  return {
    command,
    ...(args ? { args } : {}),
    ...(detail ? { detail } : {}),
    phase: normalizePhase(candidate.phase),
  };
}

function defaultDetailFor(
  command: string,
  args: string | null | undefined,
  detail: string | null | undefined,
  phase: NexusSlashCommandPhase,
): string | null {
  if (phase === "failed") {
    if (args && detail && detail !== args) return `${args} · ${detail}`;
    if (detail) return detail;
    if (args) return `${args} · Failed`;
    return "Failed";
  }
  if (args && detail && detail !== args) return `${args} · ${detail}`;
  if (detail) return detail;
  if (args) return args;
  if (phase === "sent") {
    return null;
  }
  if (command === "clear") {
    return phase === "running" ? "Clearing context…" : "Context cleared";
  }
  if (command === "compact") {
    return phase === "running" ? "Compacting…" : "Context compacted";
  }
  return null;
}

function CommandIcon({
  command,
  phase,
}: {
  command: string;
  phase: NexusSlashCommandPhase;
}) {
  if (phase === "failed") {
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
        <circle cx="8" cy="8" r="5.8" />
        <path d="M8 5.2v3.3M8 10.9h.01" />
      </svg>
    );
  }
  if (command === "compact") {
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
  if (command === "model") {
    return (
      <svg
        className="nx-compact-marker-icon"
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth={1.5}
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <path d="M3 5h10M3 11h10" />
        <circle cx="6" cy="5" r="1.5" />
        <circle cx="10" cy="11" r="1.5" />
      </svg>
    );
  }
  if (command === "clear") {
    return (
      <svg
        className="nx-compact-marker-icon"
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth={1.5}
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <path d="M3 13h10M4.5 9.5l5.8-5.8a1.2 1.2 0 0 1 1.7 0l.8.8a1.2 1.2 0 0 1 0 1.7L7 12H4.5V9.5Z" />
      </svg>
    );
  }
  return (
    <svg
      className="nx-compact-marker-icon"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M3.5 4.5 7 8l-3.5 3.5M8.5 11.5h4" />
    </svg>
  );
}

function formatCommandClock(timestamp: number | null | undefined): string | null {
  if (typeof timestamp !== "number" || !Number.isFinite(timestamp) || timestamp <= 0) {
    return null;
  }
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return null;
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

export function SlashCommandMarker({ metadata, timestamp }: SpecialChatRowRendererProps) {
  const payload = readSlashCommand(metadata);
  if (!payload) return null;

  const { command, args, detail, phase } = payload;
  const detailText = defaultDetailFor(command, args, detail, phase);
  const label = detailText ? `/${command} ${detailText}` : `/${command}`;
  const clock = formatCommandClock(timestamp);

  return (
    <div
      className="nx-compact-marker-row nx-event-sep nx-slash-cmd-row"
      role="separator"
      aria-label={label}
    >
      <div
        className="nx-slash-cmd-marker"
        data-testid="nexus-slash-command-marker"
        data-command={command}
        data-state={phase}
        role={phase === "running" ? "status" : undefined}
        title={label}
      >
        {phase === "running" ? (
          <span className="nx-compact-spin-sm" aria-hidden="true" />
        ) : (
          <CommandIcon command={command} phase={phase} />
        )}
        <span className="nx-cmd-chip">/{command}</span>
        {detailText ? (
          <span className="nx-slash-cmd-detail">{detailText}</span>
        ) : null}
        {clock ? (
          <>
            <span className="nx-compact-marker-dot" aria-hidden="true" />
            <span className="nx-compact-marker-meta">{clock}</span>
          </>
        ) : null}
      </div>
    </div>
  );
}
