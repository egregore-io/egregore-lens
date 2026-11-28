/**
 * T-395: `/compact [note]` typed in the composer compacts the agent's context instead of being
 * sent as a chat message. These helpers carry no UI: they recognise the command, decide how a
 * lane can compact, route the request, and derive the state the composer shows.
 */
import type { NexusMember } from "./model";
import type { NexusUi } from "./runtime";
import type { NexusLaneCompactionState } from "./sessionStreamStore";

/** `/compact`, or `/compact <note>`: what to keep when summarising. */
export type CompactCommand = { note?: string };

export function parseCompactCommand(text: string): CompactCommand | null {
  const match = /^\/compact(?:\s+([\s\S]*))?$/.exec(text.trim());
  if (!match) return null;
  const note = match[1]?.trim();
  return note ? { note } : {};
}

/**
 * How a lane can compact:
 * - `full`: headed Claude (the note reaches Claude as `/compact <note>`: what to keep);
 * - `message`: agy (`/compact <message>` compacts, then agy answers the message);
 * - `no-note`: Codex, or Claude without a headed terminal (compaction only; no note);
 * - `unsupported`: other harnesses (no compaction command Nexus can send).
 */
export type CompactSupport = "full" | "message" | "no-note" | "unsupported";

export function compactSupport(harness: string | null | undefined, transport?: string | null): CompactSupport {
  if (harness === "claude") return transport === "pty" ? "full" : "no-note";
  if (harness === "agy") return "message";
  if (harness === "codex") return "no-note";
  return "unsupported";
}

/** The faint hint after `/compact `, per lane. */
export function compactHint(support: CompactSupport): string | undefined {
  if (support === "full") return "what to keep (optional)";
  if (support === "message") return "message for agy after compacting (optional)";
  if (support === "no-note") return "no note for this agent · Enter";
  return undefined;
}

export type CompactRequestOutcome =
  | { kind: "requested" }
  | { kind: "failed"; reason: string };

export type ComposerCompactRequest = {
  id: string;
  text: string;
  draftKey: number;
  draftRevision: number;
  dispatchRevision: number | null;
  outcome: CompactRequestOutcome;
};

export async function compactLane(
  ui: NexusUi,
  name: string,
  member: Pick<NexusMember, "agentId" | "sessionId"> | null,
  capturedGateway: string | null | undefined,
  onDispatch?: () => void,
): Promise<void> {
  const agentId = member?.agentId;
  const sessionId = member?.sessionId;
  const requireCapturedBinding = () => {
    const current = ui.store.getSnapshot();
    const matches = current.members.filter((candidate) => candidate.name === name);
    if (
      current.gatewayOffline || !capturedGateway ||
      capturedGateway !== current.status?.gatewayUrl ||
      !agentId?.trim() || !sessionId?.trim() ||
      matches.length !== 1 ||
      matches[0].agentId !== agentId || matches[0].sessionId !== sessionId
    ) {
      throw new Error("Compact requires the uniquely resolved displayed session binding");
    }
  };
  try {
    requireCapturedBinding();
    onDispatch?.();
    await ui.ctx.backend.invoke("compact", { name, agentId, sessionId, expectedGatewayUrl: capturedGateway });
    requireCapturedBinding();
  } catch (error) {
    ui.ctx.fail(`nexus.compact(${name})`, error);
    throw error;
  }
}

/**
 * Send one compaction request. A note on a `full` lane goes through the lane's ordinary prompt
 * path (Nexus types `/compact <note>` into Claude); otherwise the plugin's compact call. A note a
 * lane cannot carry, or an unsupported lane, fails with a reason instead of silently.
 */
export async function requestCompact(
  command: CompactCommand,
  support: CompactSupport,
  io: { compact: () => Promise<void>; sendPrompt: (text: string) => Promise<void> },
): Promise<CompactRequestOutcome> {
  if (support === "unsupported") {
    return { kind: "failed", reason: "This agent can't compact from Lens." };
  }
  if (command.note && support !== "full" && support !== "message") {
    return { kind: "failed", reason: "This agent can't take a note with /compact. Send /compact on its own." };
  }
  try {
    if (command.note) await io.sendPrompt(`/compact ${command.note}`);
    else await io.compact();
    return { kind: "requested" };
  } catch (error) {
    const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
    return { kind: "failed", reason: message.trim() || "Could not compact." };
  }
}

export type CompactPhase = "idle" | "requested" | "compacting" | "done" | "failed";

/** How long "done" stays after a verified end (the strip's own confirmation hold). */
export const COMPACT_DONE_HOLD_MS = 1800;

/**
 * The composer's compaction state from the local request and the lane's keyed episodes:
 * a local request shows `requested` until the lane reports `compacting` (or the request fails);
 * a verified end shows `done` briefly.
 */
export function compactPhase(input: {
  request: { dispatchRevision: number | null; outcome: CompactRequestOutcome } | null;
  compaction: NexusLaneCompactionState;
  lastNonAutomaticCompactionStartRevision?: number;
  now: number;
}): CompactPhase {
  const { request, compaction, now } = input;
  if (request?.outcome.kind === "failed") return "failed";
  const belongsToRequest = (episode: NexusLaneCompactionState["active"]) =>
    episode !== null && (!request || (
      request.dispatchRevision !== null && episode.trigger !== "auto" &&
      (episode.startRevision ?? 0) > request.dispatchRevision
    ));
  if (belongsToRequest(compaction.active)) return "compacting";
  const done = compaction.lastCompleted;
  const doneAt = done?.observedAtMs ?? done?.endedAt ?? null;
  if (belongsToRequest(done)) {
    return doneAt !== null && now - doneAt < COMPACT_DONE_HOLD_MS ? "done" : "idle";
  }
  if (!request) return "idle";
  const ownEpisodeCleared = request.dispatchRevision !== null &&
    (input.lastNonAutomaticCompactionStartRevision ?? 0) > request.dispatchRevision;
  return ownEpisodeCleared ? "idle" : "requested";
}
