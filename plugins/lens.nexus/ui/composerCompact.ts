/**
 * T-395: `/compact [note]` typed in the composer compacts the agent's context instead of being
 * sent as a chat message. These helpers carry no UI: they recognise the command, decide how a
 * lane can compact, route the request, and derive the state the composer shows.
 */
import type { NexusMember } from "./model";
import type { NexusUi } from "./runtime";
import { sameCompactionKey, type NexusCompactionKey, type NexusLaneCompactionState } from "./sessionStreamStore";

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
  | { kind: "uncertain"; clientCommandId: string; reason: string }
  | { kind: "failed"; reason: string };

export type ComposerCompactRequest = {
  id: string;
  text: string;
  draftKey: number;
  draftRevision: number;
  dispatchRevision: number | null;
  episode?: NexusCompactionKey;
  settled?: boolean;
  outcome: CompactRequestOutcome;
};

export type CompactInvokeResult =
  | { ok?: boolean; status?: "done" }
  | { ok?: boolean; status: "pending"; clientCommandId: string; timeoutMs?: number }
  | { ok?: boolean; status: "uncertain"; clientCommandId: string; timeoutMs?: number; error?: string }
  | { ok?: boolean; status: "refused"; clientCommandId?: string; timeoutMs?: number; error?: string };

export class CompactUncertainError extends Error {
  readonly clientCommandId: string;

  constructor(clientCommandId: string, message: string) {
    super(message);
    this.name = "CompactUncertainError";
    this.clientCommandId = clientCommandId;
  }
}

export type CompactLaneOptions = {
  signal?: AbortSignal;
  isActive?: () => boolean;
  pollIntervalMs?: number;
  replacePreDispatchId?: string;
  node?: string | null;
  reservationMeta?: {
    text?: string;
    draftKey?: number;
    draftRevision?: number;
  };
};

const COMPACT_POLL_INTERVAL_MS = 250;

function allocateClientCommandId(): string {
  const uuid =
    typeof globalThis.crypto?.randomUUID === "function"
      ? globalThis.crypto.randomUUID().replace(/-/g, "")
      : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;
  return `compact_${uuid}`;
}

function isCompactCancelled(ui: NexusUi, options?: CompactLaneOptions): boolean {
  return Boolean(
    (ui as unknown as { disposed?: boolean }).disposed ||
      options?.signal?.aborted ||
      options?.isActive?.() === false,
  );
}

function waitCompactPollDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new Error("Compact cancelled after the lane or runtime was disposed"));
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("Compact cancelled after the lane or runtime was disposed"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function compactLane(
  ui: NexusUi,
  name: string,
  member: Pick<NexusMember, "agentId" | "sessionId" | "node"> | null,
  capturedGateway: string | null | undefined,
  onDispatch?: () => void,
  options?: CompactLaneOptions,
): Promise<void> {
  const agentId = member?.agentId;
  const sessionId = member?.sessionId;
  const node =
    options?.node?.trim().toLowerCase() ||
    member?.node?.trim().toLowerCase() ||
    null;
  const requireCapturedBinding = () => {
    if (isCompactCancelled(ui, options)) {
      throw new Error("Compact cancelled after the lane or runtime was disposed");
    }
    const current = ui.store.getSnapshot();
    const matches = current.members.filter(
      (candidate) =>
        candidate.name === name &&
        (candidate.node?.trim().toLowerCase() || null) === node,
    );
    if (
      current.gatewayOffline || current.status?.connected === false || !capturedGateway ||
      capturedGateway !== current.status?.gatewayUrl ||
      !agentId?.trim() || !sessionId?.trim() ||
      matches.length !== 1 ||
      matches[0].agentId !== agentId || matches[0].sessionId !== sessionId
    ) {
      throw new Error("Compact requires the uniquely resolved displayed session binding");
    }
  };
  let reservedAuthority: { gatewayUrl: string; agentId: string; sessionId: string } | null = null;
  let reservedClientCommandId: string | null = null;
  const releaseMyReservation = (failureReason?: string) => {
    if (reservedAuthority && reservedClientCommandId) {
      ui.releaseCompactReservation?.(reservedAuthority, reservedClientCommandId, failureReason);
    }
    reservedClientCommandId = null;
  };
  const pollUntilSettled = async (
    initialReply: CompactInvokeResult | void,
    args: {
      name: string;
      agentId: string | null | undefined;
      sessionId: string | null | undefined;
      expectedGatewayUrl: string | null | undefined;
    },
    fallbackClientCommandId: string,
  ): Promise<void> => {
    let reply = initialReply;
    const pollIntervalMs = Math.max(1, options?.pollIntervalMs ?? COMPACT_POLL_INTERVAL_MS);
    while (reply && typeof reply === "object" && reply.status === "pending") {
      const currentId =
        typeof reply.clientCommandId === "string" && reply.clientCommandId
          ? reply.clientCommandId
          : fallbackClientCommandId;
      await waitCompactPollDelay(pollIntervalMs, options?.signal);
      requireCapturedBinding();
      try {
        reply = await ui.ctx.backend.invoke<CompactInvokeResult>(
          "compact_status",
          { ...args, clientCommandId: currentId }, { read: true },
        );
      } catch (pollError) {
        requireCapturedBinding();
        throw new CompactUncertainError(
          currentId,
          cleanCompactErrorMessage(pollError) ||
            "Compaction status could not be confirmed; wait before trying again.",
        );
      }
      requireCapturedBinding();
    }
    if (reply && typeof reply === "object") {
      const correlatedId =
        "clientCommandId" in reply && typeof reply.clientCommandId === "string" && reply.clientCommandId
          ? reply.clientCommandId
          : fallbackClientCommandId;
      if (reply.status === "uncertain") {
        throw new CompactUncertainError(
          correlatedId,
          cleanCompactErrorMessage(reply.error) ||
            "Compaction may already be running; wait before trying again.",
        );
      }
      if (reply.status === "refused") {
        const reason = cleanCompactErrorMessage(reply.error) || "Could not compact.";
        releaseMyReservation(reason);
        throw new Error(reason);
      }
    }
  };
  try {
    if (node && !ui.isOwnerRemoteNode?.(node)) {
      throw new Error("Cannot compact a non-owner remote peer session");
    }
    requireCapturedBinding();
    const clientCommandId = allocateClientCommandId();
    if (agentId?.trim() && sessionId?.trim() && capturedGateway) {
      const authority = {
        gatewayUrl: capturedGateway,
        agentId,
        sessionId,
        ...(node ? { node } : {}),
      };
      if (typeof ui.reserveCompactAttempt === "function") {
        const existing = ui.reserveCompactAttempt(authority, {
          clientCommandId,
          reason: "Compaction is in progress; wait before trying again.",
          ...(options?.replacePreDispatchId
            ? { replacePreDispatchId: options.replacePreDispatchId }
            : {}),
          ...(options?.reservationMeta ?? {}),
        });
        if (existing) {
          throw new CompactUncertainError(existing.clientCommandId, existing.reason);
        }
        reservedAuthority = authority;
        reservedClientCommandId = clientCommandId;
      } else {
        const existing = ui.unresolvedCompactReservation?.(authority);
        if (existing) {
          throw new CompactUncertainError(existing.clientCommandId, existing.reason);
        }
        reservedAuthority = authority;
      }
    }
    onDispatch?.();
    const args = {
      name,
      agentId,
      sessionId,
      expectedGatewayUrl: capturedGateway,
      ...(node ? { node } : {}),
    };
    let reply: CompactInvokeResult | void;
    try {
      reply = await ui.ctx.backend.invoke<CompactInvokeResult | void>("compact", {
        ...args,
        clientCommandId,
      });
      requireCapturedBinding();
    } catch (submitError) {
      requireCapturedBinding();
      if (submitError instanceof CompactUncertainError) throw submitError;
      let recovery: CompactInvokeResult | void;
      try {
        recovery = await ui.ctx.backend.invoke<CompactInvokeResult>(
          "compact_status",
          { ...args, clientCommandId }, { read: true },
        );
      } catch (recoveryError) {
        requireCapturedBinding();
        throw new CompactUncertainError(
          clientCommandId,
          cleanCompactErrorMessage(recoveryError) ||
            cleanCompactErrorMessage(submitError) ||
            "Compaction status could not be confirmed; wait before trying again.",
        );
      }
      requireCapturedBinding();
      if (recovery && typeof recovery === "object" && recovery.status === "refused") {
        const reason =
          cleanCompactErrorMessage(recovery.error) ||
          cleanCompactErrorMessage(submitError) ||
          "Could not compact.";
        releaseMyReservation(reason);
        throw new Error(reason);
      }
      await pollUntilSettled(recovery, args, clientCommandId);
      releaseMyReservation();
      return;
    }
    await pollUntilSettled(reply, args, clientCommandId);
    releaseMyReservation();
  } catch (error) {
    if (
      error instanceof CompactUncertainError &&
      agentId?.trim() &&
      sessionId?.trim() &&
      capturedGateway
    ) {
      if (reservedClientCommandId === null || reservedClientCommandId === error.clientCommandId) {
        if (typeof ui.promoteCompactReservationToUncertain === "function" && reservedClientCommandId) {
          ui.promoteCompactReservationToUncertain(
            { gatewayUrl: capturedGateway, agentId, sessionId, ...(node ? { node } : {}) },
            error.clientCommandId,
            error.message,
            options?.reservationMeta,
          );
        } else if (reservedClientCommandId === null && typeof ui.reserveCompactAttempt !== "function") {
          ui.reserveUncertainCompact?.(
            { gatewayUrl: capturedGateway, agentId, sessionId },
            {
              clientCommandId: error.clientCommandId,
              reason: error.message,
              ...(options?.reservationMeta ?? {}),
            },
          );
        }
      }
    } else if (reservedAuthority && reservedClientCommandId) {
      // Aborted/disconnected/failed without affirmative no-write proof after reserving:
      // promote our active reservation to uncertain (if not already cleared by an operator switch).
      const reason =
        cleanCompactErrorMessage(error) ||
        "Compaction may already be running; wait before trying again.";
      ui.promoteCompactReservationToUncertain?.(
        reservedAuthority,
        reservedClientCommandId,
        reason,
        options?.reservationMeta,
      );
    }
    if (!isCompactCancelled(ui, options)) {
      ui.ctx.fail(`nexus.compact(${name})`, error);
    }
    throw error;
  }
}

function cleanCompactErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return raw
    .trim()
    .replace(/^Error invoking remote method\s+['"][^'"]+['"]:\s*/i, "")
    .replace(/^(?:Error|PluginCommandError):\s*/i, "")
    .replace(/^nexus\.[a-z_]+(?:\([^)]*\))?:\s*/i, "")
    .replace(/^nexus command \/[a-z_]+:\s*/i, "")
    .trim();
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
    if (error instanceof CompactUncertainError) {
      return {
        kind: "uncertain",
        clientCommandId: error.clientCommandId,
        reason:
          cleanCompactErrorMessage(error.message) ||
          "Compaction may already be running; wait before trying again.",
      };
    }
    const message = cleanCompactErrorMessage(error);
    return { kind: "failed", reason: message || "Could not compact." };
  }
}

export type CompactPhase = "idle" | "requested" | "compacting" | "done" | "uncertain" | "failed";

/** How long "done" stays after a verified end (the strip's own confirmation hold). */
export const COMPACT_DONE_HOLD_MS = 1800;

/**
 * The composer's compaction state from the local request and the lane's keyed episodes:
 * a local request shows `requested` until the lane reports `compacting` (or the request fails);
 * a verified end shows `done` briefly.
 */
export function compactPhase(input: {
  request: Pick<ComposerCompactRequest, "episode" | "outcome" | "settled"> | null;
  compaction: NexusLaneCompactionState;
  now: number;
}): CompactPhase {
  const { request, compaction, now } = input;
  if (request?.outcome.kind === "failed") return "failed";
  const belongsToRequest = (episode: NexusLaneCompactionState["active"]) =>
    episode !== null && (!request || Boolean(request.episode && sameCompactionKey(request.episode, episode)));
  if (!request?.settled && belongsToRequest(compaction.active)) return "compacting";
  const done = compaction.lastCompleted;
  const doneAt = done?.observedAtMs ?? null;
  if (belongsToRequest(done)) {
    return doneAt !== null && now - doneAt < COMPACT_DONE_HOLD_MS ? "done" : "idle";
  }
  if (request?.outcome.kind === "uncertain") return "uncertain";
  return request && !request.episode && !request.settled ? "requested" : "idle";
}
