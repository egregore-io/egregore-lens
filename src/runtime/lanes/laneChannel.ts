/**
 * Renderer client for the Lens event bus: one channel per lane.
 *
 * Backend frames arrive on `lanes:<channelId>` as AG-UI CustomEvent "lane"
 * (through the EventEmitter seam). A `resync` ack or a `gap` frame means the
 * bus no longer holds what this view missed: reload the lane's state from its
 * owner's tables, then continue from `headSeq`. Events are deleted once
 * delivered, so there is never a backlog to replay here.
 */
import { markForegroundLane } from "./restorePriority";
import { isBackendTimeoutError } from "@/lib/backendTimeout";
import { reportRendererFailure } from "@/lib/rendererLog";
import { invokeBackend } from "../transports/nativeBackend";
import { nativeListen } from "../transports/nativeEvents";

export const LANES_CHANNEL_PREFIX = "lanes:";

/**
 * True when a lane refresh detail signals that this window may have missed events
 * (either a bus gap `resync` or a cold-start `catchUp` after delayed subscription).
 * Delta-capable stores like `actionBoardStore` handle `resync` vs `catchUp` separately;
 * smaller page/surface listeners use this helper so neither signal is ignored.
 */
export function missedEvents(detail: unknown): boolean {
  if (!detail || typeof detail !== "object") return false;
  const record = detail as { resync?: unknown; catchUp?: unknown };
  return record.resync === true || record.catchUp === true;
}

export interface LaneEnvelope {
  readonly id: string;
  readonly lane: string;
  readonly type: string;
  readonly seq: number;
  readonly origin: { device: string; seq: number; plugin: string; actor: { kind: string; id: string } };
  readonly hlc: string;
  readonly at: string;
  readonly payload: unknown;
  readonly cause?: string;
  readonly corr?: string;
  readonly key?: string;
  readonly src?: Record<string, unknown>;
}

export type LaneFrame =
  | { readonly t: "event"; readonly event: LaneEnvelope }
  | { readonly t: "gap"; readonly reason: "evicted" | "expired" | "reset" | string };

export interface LaneAck {
  readonly ok: boolean;
  readonly lane?: string;
  readonly kind?: "event" | "now";
  readonly epoch?: string | null;
  readonly headSeq?: number;
  readonly resync?: boolean;
  readonly snapshot?: readonly LaneEnvelope[];
  readonly refused?: string;
  readonly detail?: string;
}

export interface LaneSubscription {
  readonly channelId: string;
  readonly ack: LaneAck;
  close(): void;
}

export interface LaneSubscribeOptions {
  readonly pluginId: string;
  readonly foreground?: boolean;
  readonly afterSeq?: number;
  readonly epoch?: string | null;
  readonly onGap?: (reason: string) => void;
  readonly signal?: AbortSignal;
  readonly createChannelId?: () => string;
}

interface DecodedLaneResult {
  frame: LaneFrame | null;
  dropReason?: "malformed_json" | "unrecognized_frame";
  error?: unknown;
}

function decodeLaneFrameDetailed(payload: unknown): DecodedLaneResult {
  let data: unknown = payload;
  if (typeof payload === "string") {
    const start = payload.indexOf("data:");
    if (start < 0) return { frame: null };
    try {
      data = JSON.parse(payload.slice(start + 5).trim());
    } catch (error) {
      return { frame: null, dropReason: "malformed_json", error };
    }
  }
  const event = data as { type?: unknown; name?: unknown; value?: unknown };
  if (!event || event.type !== "CUSTOM" || event.name !== "lane") {
    return { frame: null, dropReason: "unrecognized_frame" };
  }
  const frame = event.value as { t?: unknown; event?: unknown; reason?: unknown };
  if (!frame || typeof frame !== "object") {
    return { frame: null, dropReason: "unrecognized_frame" };
  }
  if (frame.t === "event" && frame.event && typeof frame.event === "object") {
    return { frame: { t: "event", event: frame.event as LaneEnvelope } };
  }
  if (frame.t === "gap" && typeof frame.reason === "string") {
    return { frame: { t: "gap", reason: frame.reason } };
  }
  return { frame: null, dropReason: "unrecognized_frame" };
}

export function decodeLaneFrame(payload: unknown): LaneFrame | null {
  const decoded = decodeLaneFrameDetailed(payload);
  if (decoded.dropReason === "malformed_json") {
    reportRendererFailure(
      "runtime.lane.frame_dropped",
      "lens.runtime.lanes",
      "dropped malformed JSON lane frame",
      { error: decoded.error, details: { reason: "malformed_json" } },
    );
  }
  return decoded.frame;
}

/** Channels this document holds open on the backend. A reload or a closed
 * window releases them all at once (`pagehide`), so the bus never keeps live
 * subscribers for a document that no longer exists. On an unexpected Python
 * bridge exit (`lens:bridge-restarted`), every active desktop channel
 * automatically re-subscribes and emits a `reset` gap so views resync cleanly
 * instead of staying orphaned at `live=0`. */
const openChannels = new Map<string, (restartGen: number) => Promise<void>>();
let releaseOnPageHideInstalled = false;
let bridgeRestartGen = 0;
let installedBridgeRestartFn: unknown = null;
let uninstallBridgeRestartListener: (() => void) | null = null;

const INITIAL_UNDECLARED_RETRY_DELAYS_MS = [150, 350, 750, 1500, 2500] as const;
/** Only in case the backend never reports that it answers again. The last pause repeats. */
const UNANSWERED_RETRY_DELAYS_MS = [15_000, 30_000, 60_000] as const;
/** After an exit the next request starts the backend anew, so the first pause is short. */
const EXITED_RETRY_DELAYS_MS = [1000, 5000, 15_000, 60_000] as const;
const BRIDGE_RESTART_RETRY_DELAYS_MS = [0, 250, 500, 1000, 1500, 2000] as const;

function waitRetryDelay(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (ms <= 0) return Promise.resolve(!signal?.aborted);
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve(false);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** The pauses for a request that got no answer but can still get one. Any other error is final. */
function pausesAfter(error: unknown): readonly number[] | null {
  if (isBackendTimeoutError(error)) return UNANSWERED_RETRY_DELAYS_MS;
  // It ended, was too busy to take the request, or dropped all that were waiting. Not: "shutting down".
  if (error instanceof Error && /^Python bridge (exited|is busy|produced)/.test(error.message)) return EXITED_RETRY_DELAYS_MS;
  return null;
}

/** Until the main process says that the backend answers again, or at the latest after `ms`. */
async function waitForAnswers(ms: number, signal: AbortSignal): Promise<"answers" | "pause" | "closed"> {
  const page = (globalThis as { window?: Window }).window;
  const heard = new AbortController();
  const stop = () => heard.abort();
  signal.addEventListener("abort", stop, { once: true });
  const unlisten = page?.lensElectron?.onBridgeAnswers?.(stop);
  try {
    const paused = await waitRetryDelay(ms, heard.signal);
    return signal.aborted ? "closed" : paused ? "pause" : "answers";
  } finally {
    signal.removeEventListener("abort", stop);
    unlisten?.();
  }
}

function installBridgeRestartRecovery(): void {
  const page = (globalThis as { window?: Window }).window;
  const register = page?.lensElectron?.onBridgeRestarted;
  if (typeof register !== "function") return;
  if (installedBridgeRestartFn === register) return;
  uninstallBridgeRestartListener?.();
  installedBridgeRestartFn = register;
  uninstallBridgeRestartListener = register(() => {
    bridgeRestartGen += 1;
    const gen = bridgeRestartGen;
    for (const resubscribe of [...openChannels.values()]) {
      void resubscribe(gen);
    }
  });
}

function releaseOnPageHide(): void {
  if (releaseOnPageHideInstalled) return;
  const page = (globalThis as { window?: EventTarget }).window;
  if (!page || typeof page.addEventListener !== "function") return;
  releaseOnPageHideInstalled = true;
  page.addEventListener("pagehide", event => {
    // BFCache restores this same document and its listeners. Forgetting
    // the subscriptions here leaves no lanes to restore on pageshow.
    if ((event as PageTransitionEvent).persisted) return;
    for (const channelId of [...openChannels.keys()]) {
      openChannels.delete(channelId);
      // Sent now, inside the event: the document may not run another task.
      try {
        void Promise.resolve(invokeBackend("lanes.unsubscribe", { channel_id: channelId })).catch(() => undefined);
      } catch {
        /* a backend-less renderer has no lanes door */
      }
    }
  });
}

export async function subscribeLane(
  lane: string,
  onEvent: (event: LaneEnvelope) => void,
  options: LaneSubscribeOptions,
): Promise<LaneSubscription> {
  const channelId = (options.createChannelId ?? createLaneChannelId)();
  const channel = `${LANES_CHANNEL_PREFIX}${channelId}`;
  let closed = false;
  // Each computer counts its own events, so each has a cursor of its own. A "now" lane has one count for all.
  const cursors = new Map<string, number>();
  let kind: LaneAck["kind"];
  const counter = (event: LaneEnvelope) => kind === "now" ? "" : event.origin?.device ?? "";
  const beginAt = (ack: LaneAck) => {
    kind = ack.kind;
    if (kind === "now" && typeof ack.headSeq === "number") cursors.set("", Math.max(ack.headSeq, cursors.get("") ?? -1));
  };
  const closeAbort = new AbortController();
  const unlisten = await nativeListen<unknown>(channel, ({ payload }) => {
    if (closed) return;
    const decoded = decodeLaneFrameDetailed(payload);
    if (!decoded.frame) {
      if (decoded.dropReason) {
        reportRendererFailure(
          "runtime.lane.frame_dropped",
          "lens.runtime.lanes",
          decoded.dropReason === "malformed_json"
            ? `dropped malformed JSON lane frame (${lane})`
            : `dropped unrecognized lane frame (${lane})`,
          {
            ...(decoded.error !== undefined ? { error: decoded.error } : {}),
            details: { lane, reason: decoded.dropReason },
          },
        );
      }
      return;
    }
    const frame = decoded.frame;
    if (frame.t === "gap") {
      // A replacement desktop can restart the sequence below the previous head.
      if (frame.reason === "reset") cursors.clear();
      options.onGap?.(frame.reason);
      return;
    }
    const from = counter(frame.event), lastSeq = cursors.get(from) ?? -1;
    if (frame.event.seq <= lastSeq) {
      reportRendererFailure(
        "runtime.lane.frame_dropped",
        "lens.runtime.lanes",
        `dropped non-monotonic lane frame (${lane} seq=${frame.event.seq} <= ${lastSeq})`,
        { details: { lane, seq: frame.event.seq, lastSeq, reason: "non_monotonic_seq" } },
      );
      return; // never apply an older or repeated event
    }
    cursors.set(from, frame.event.seq);
    onEvent(frame.event);
  });
  const close = () => {
    if (closed) return;
    closed = true;
    closeAbort.abort();
    openChannels.delete(channelId);
    options.signal?.removeEventListener("abort", close);
    unlisten();
    // Fire and forget: a backend-less renderer (tests/previews) has no lanes door.
    void Promise.resolve()
      .then(() => invokeBackend("lanes.unsubscribe", { channel_id: channelId }))
      .catch(() => undefined);
  };
  // Stopped while the listener was being set up: nothing was asked yet, so nothing is released.
  if (options.signal?.aborted) {
    closed = true;
    unlisten();
    return { channelId, ack: { ok: false, lane }, close };
  }
  options.signal?.addEventListener("abort", close, { once: true });
  const unmark = options.foreground ? markForegroundLane(channel) : undefined;
  let ack: LaneAck = { ok: false, lane };
  let recovered = false;
  const subscribeOnce = async (): Promise<LaneAck> => (await invokeBackend("lanes.subscribe", {
    channel_id: channelId,
    lane,
    plugin_id: options.pluginId,
    after_seq: options.afterSeq ?? null,
    epoch: options.epoch ?? null,
  })) as LaneAck;
  // Cold-start guard. A lane that is not declared yet gets a few short pauses. A request
  // that got no answer is repeated as soon as the backend answers again: without its lane
  // a view that stays mounted would show old data until the window is reloaded. The backend
  // replaces a subscription with the same channel id, so a late first answer does no harm.
  try {
    for (let undeclared = 0, unanswered = 0; ;) {
      let refused = false, pauses: readonly number[] | null = null;
      try {
        ack = await subscribeOnce();
        if (ack?.ok || ack?.refused !== "undeclared_lane") break;
        refused = true;
      } catch (error) {
        if (closed) break;
        pauses = pausesAfter(error);
        if (!pauses) throw error;
      }
      if (closed) break;
      if (refused) {
        const delayMs = INITIAL_UNDECLARED_RETRY_DELAYS_MS[undeclared++];
        if (delayMs === undefined || !(await waitRetryDelay(delayMs, closeAbort.signal))) break;
      } else if (pauses) {
        unmark?.(); // Others need not wait for a lane that waits itself.
        const ms = pauses[Math.min(unanswered++, pauses.length - 1)], came = await waitForAnswers(ms, closeAbort.signal);
        if (came === "closed") break;
        reportRendererFailure(
          "runtime.lane.subscribe_repeated",
          "lens.runtime.lanes",
          `lane subscription got no answer, asking again (${lane})`,
          { details: { lane, pluginId: options.pluginId, attempt: unanswered + 1, after: came === "answers" ? "backend answers again" : `${ms} ms` } },
        );
      }
      if (closed) break;
      recovered = true;
    }
  } catch (error) {
    close();
    throw error;
  } finally {
    unmark?.();
  }
  if (ack?.ok && closed) {
    // Aborted while the subscribe was in flight: close() already ran, before the
    // backend registered the channel, so release it now.
    void Promise.resolve()
      .then(() => invokeBackend("lanes.unsubscribe", { channel_id: channelId }))
      .catch(() => undefined);
  } else if (!ack?.ok) {
    if (!closed) {
      reportRendererFailure(
        "runtime.lane.subscribe_refused",
        "lens.runtime.lanes",
        `lane subscription refused (${lane})`,
        { level: "error", details: { lane, pluginId: options.pluginId, kind: ack?.kind ?? "refused", refused: ack?.refused } },
      );
      close();
    }
  } else {
    beginAt(ack);
  }
  if (ack?.ok && !closed) {
    if (recovered) {
      options.onGap?.("delayed_subscribe");
    }
    const resubscribeAfterBridgeRestart = async (gen: number): Promise<void> => {
      cursors.clear();
      for (const delayMs of BRIDGE_RESTART_RETRY_DELAYS_MS) {
        const proceed = await waitRetryDelay(delayMs, closeAbort.signal);
        if (!proceed || closed || gen !== bridgeRestartGen) return;
        let nextAck: LaneAck | undefined;
        try {
          nextAck = (await invokeBackend("lanes.subscribe", {
            channel_id: channelId,
            lane,
            plugin_id: options.pluginId,
            after_seq: null,
            epoch: null,
          })) as LaneAck;
        } catch {
          continue;
        }
        if (closed || gen !== bridgeRestartGen) {
          if (nextAck?.ok && closed) {
            void Promise.resolve()
              .then(() => invokeBackend("lanes.unsubscribe", { channel_id: channelId }))
              .catch(() => undefined);
          }
          return;
        }
        if (nextAck?.ok) {
          beginAt(nextAck);
          options.onGap?.("reset");
          return;
        }
        if (nextAck?.refused !== "undeclared_lane") {
          reportRendererFailure(
            "runtime.lane.subscribe_refused",
            "lens.runtime.lanes",
            `lane resubscription refused after bridge restart (${lane})`,
            { level: "error", details: { lane, pluginId: options.pluginId, kind: nextAck?.kind ?? "refused", refused: nextAck?.refused } },
          );
          return;
        }
      }
      if (!closed && gen === bridgeRestartGen) {
        reportRendererFailure(
          "runtime.lane.subscribe_failed",
          "lens.runtime.lanes",
          `lane resubscription exhausted retries after bridge restart (${lane})`,
          { level: "error", details: { lane, pluginId: options.pluginId } },
        );
      }
    };
    openChannels.set(channelId, resubscribeAfterBridgeRestart);
    releaseOnPageHide();
    installBridgeRestartRecovery();
  }
  return { channelId, ack, close };
}

export function createLaneChannelId(): string {
  return `l-${Date.now()}-${Math.floor(Math.random() * 1e9)}`;
}
