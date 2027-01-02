import { isForegroundLane } from "../lanes/restorePriority";
import type { LensInvokeEnvelope } from "@/types/electron";
import admission from "../../../electron/mobileAdmission.json";
import snapshotReads from "../../../electron/mobileReplica.json";
import { takeSendTrace } from "@/lib/lensSendTrace";
import { MobileDisconnect } from "@/lib/mobileDisconnect";
import { reportRendererFailure } from "@/lib/rendererLog";
import { activatePhoneCache, clearLegacyPhoneProjections, wipePhoneCache } from "@/lib/phoneCache";
import { replicate, type ReplicaRequest } from "@/lib/phoneReplica";
import { assertWireCommandId, BackendTimeoutError, isTauriRuntime } from "./nativeBackend";
import { mobileDesktop, retireTerminals, type DesktopCommand } from "./mobileDesktop";

export type MobileConnectionStatus = "connecting" | "connected" | "reconnecting" | "disconnected";
type Listener = (payload: unknown) => void;
type Channel = {
  command: "bus.subscribe" | "lanes.subscribe";
  args: Record<string, unknown>;
  opening?: Pick<Pending, "resolve" | "reject">;
  interrupted?: boolean;
  foreground: boolean;
};
type SendTrace = { command: string; traceId: string; tapAt: number; socketAt: number };
type Resend = { command: string; frame: Record<string, unknown>; resent: boolean };
type Pending = {
  ticketSlot?: string;
  trace?: SendTrace;
  /** A session prompt that may be resent once, unchanged, after a proved reconnect. */
  resend?: Resend;
  timer: ReturnType<typeof setTimeout>;
  resolve: (reply: LensInvokeEnvelope) => void;
  reject: (reason: Error) => void;
};

const FRAME_LIMIT = 32 * 1024 * 1024;
const REQUEST_TIMEOUT = 60_000;
// A lost registration reply leaves restored surfaces waiting for activation.
// Only C34's idempotent registration steps have a kernel retry policy.
const registrationSteps = new Set([
  "plugins.interop_bootstrap", "plugins.interop_bind_frontend", "plugins.interop_activate",
]);
const REGISTRATION_TIMEOUT = 4000;
/** How often in a row a step got no answer in time. A slow line is given longer each time. */
const registrationMissed = new Map<string, number>();
const KEEPALIVE_INTERVAL_MS = 5 * 60_000;
// Sends never wait for snapshots or cross a socket boundary.
const sendCommands = new Set([...admission.sendCommands, ...admission.sendControls]);
const tracedCommands = new Set(admission.sendCommands);
const pendingSends = new Map<string, Pending>();
/** A session prompt carries its clientMessageId end to end, and the plugin
 * backend's submission journal and Gateway's harness.prompt ingress are both
 * idempotent on it, so it alone is resent: once, with the same frame, after a
 * proved reconnect. Every other send (DMs, posts, steers, commands, uploads,
 * stop) stays never-replayed. */
const RESENDABLE_SENDS = new Set(["nexus.prompt"]);
/** In-flight prompts the drop interrupted, waiting for a proved reconnect. */
const heldResends = new Map<string, Pending>();
/** the rule: Lens never holds a send. A session prompt made while the link
 * is down, or while an earlier prompt waits for its resend, has not left the
 * phone: it waits here, in order, and goes out once after the held resends on
 * the next proved reconnect. A refusal fails it as unsent. */
type Outbound = {
  /** Put this prompt on the wire now. False: it could not leave (the link is
   *  gone, the socket is backed up, or every send slot is taken) and stays at
   *  the head of the outbox. */
  send: () => boolean;
  reject: (reason: Error) => void;
};
const outbox: Outbound[] = [];
function queuesBehind() {
  return !peer || peer.readyState !== WebSocket.OPEN || status !== "connected" ||
    heldResends.size > 0 || outbox.length > 0;
}
/** One at a time, oldest first; the first that cannot leave stops the flush,
 * so nothing behind it overtakes it. A later reply or reconnect resumes. */
function flushOutbox() {
  while (outbox.length > 0 && heldResends.size === 0) {
    if (!outbox[0]!.send()) return;
    outbox.shift();
  }
}
let interruptedSend = false;
export function hasInterruptedSend() { return interruptedSend; }
/** exponential reconnect backoff, 1s doubling to a 30s cap, with
 * +/-20% jitter so many phones do not retry in lockstep. Reset on success. */
export const MOBILE_RETRY_BASE_MS = 1000;
export const MOBILE_RETRY_CAP_MS = 30_000;
const RETRY_JITTER = 0.2;
export function mobileRetryDelay(attempt: number, random: () => number = Math.random): number {
  const base = Math.min(MOBILE_RETRY_CAP_MS, MOBILE_RETRY_BASE_MS * 2 ** Math.max(0, Math.min(attempt, 16)));
  const jittered = base * (1 + (random() * 2 - 1) * RETRY_JITTER);
  return Math.round(Math.min(MOBILE_RETRY_CAP_MS, Math.max(MOBILE_RETRY_BASE_MS * (1 - RETRY_JITTER), jittered)));
}
/** Somebody who looks at the phone never waits longer than this for the next try. */
const WATCHED_RETRY_CAP_MS = 5000;
/** A working line answers within a second. Right after the phone changed networks a try can hang without an end,
 * so the first tries give up early and make room for the next. A line that is only slow gets the full time later. */
const WATCHED_HANDSHAKE_MS = [4000, 4000, 6000];
const HANDSHAKE_MS = 10_000;
const handshakeTime = () => (pageHidden() ? undefined : WATCHED_HANDSHAKE_MS[attempts]) ?? HANDSHAKE_MS;
const PROBE_TIMEOUT_MS = 4500;
const FOREGROUND_STALE_MS = 1000;
let lastInboundAt = 0;
const observers = new Set<() => void>();
const subscriptions = new Map<string, Set<Listener>>();
const channels = new Map<string, Channel>();
const pending = new Map<string, Pending>();
const safeReads = new Set([...snapshotReads, ...admission.extraReads, ...admission.ticketReads]);
const deferredReads = new Set<() => void>();

/** After a break the phone learns first what became of its own messages: what is large waits behind the prompts
 * that go out again, at most this long. These small reads are the question itself. */
export const OWN_MESSAGES_FIRST_MS = 10_000;
const ownStateReads = new Set(["nexus.status", "nexus.submission_recovery"]);
let ownMessagesFirst: ReturnType<typeof setTimeout> | undefined;
function awaitsOwnMessages() {
  if (ownMessagesFirst === undefined) return false;
  for (const entry of pendingSends.values()) if (entry.resend) return true;
  clearTimeout(ownMessagesFirst);
  ownMessagesFirst = undefined;
  return false;
}

/** While a chat loads its rows, reads for what is not on the screen (other lists, the board, projects) wait for it.
 * Then they go one after the other: each leaves room for what somebody does meanwhile. */
const chatRows = new Set(["nexus.session_transcript", "nexus.session_transcript_recording"]);
const chatReads = new Set([...chatRows, "nexus.session_transcript_cached", "nexus.members", "nexus.threads", "nexus.runtimes",
  "nexus.dm_history", "nexus.thread_history", "nexus.thread_history_cached", ...ownStateReads]);
let chatsLoading = 0;
let backgroundRunning = false;
const afterChat = new Set<() => void>();
const waitsForChat = (command: string) => safeReads.has(command) && !chatReads.has(command) &&
  !admission.ticketReads.includes(command) && (chatsLoading > 0 || afterChat.size > 0 || backgroundRunning);
function drainAfterChat() {
  if (chatsLoading === 0 && !backgroundRunning) afterChat.values().next().value?.();
}

function drainReads() {
  if (awaitsOwnMessages()) return;
  while (peer && pending.size < admission.maxRequests && deferredReads.size) {
    deferredReads.values().next().value?.();
  }
}
const ticketSlots = new Set<string>();
let status: MobileConnectionStatus = "disconnected";
let socket: WebSocket | undefined;
// The browser can upgrade before Gateway finishes proving the owner and
// connecting to Electron. Only a pong from that peer opens the RPC gate.
let peer: WebSocket | undefined;
let hasConnectedBefore = false;
let ready: Promise<void> | undefined;
let connected: () => void;
let retry: ReturnType<typeof setTimeout> | undefined;
let nextRetryAt: number | undefined;
let disconnectedAt: number | undefined;
let networkOffline = false;
let attempts = 0;
let refused = false;
let authRequired = false;
let probe: ReturnType<typeof setTimeout> | undefined;
let keepalive: ReturnType<typeof setInterval> | undefined;
let sequence = 0;
type CloseCause = "socket" | "offline" | "network" | "pageshow" | "foreground" | "probe" | "restore" | "frame";
type SocketTrace = { connectionId: string; startedAt: number; backgrounded: boolean; networkChanged: boolean };
let socketTrace: SocketTrace | undefined;
let previousClose: {
  code: number; cause: CloseCause; connectionId: string; closedAt: number; ageMs: number;
  hidden: boolean; backgrounded: boolean; networkChanged: boolean; wasClean: boolean;
} | undefined;

function connectionId() {
  const bytes = new Uint8Array(16);
  try { globalThis.crypto.getRandomValues(bytes); }
  catch {
    // Correlation only, never authority. Diagnostics must not block an old WebView.
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  return Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
}

const pageHidden = () => typeof document !== "undefined" && document.visibilityState === "hidden";

export function getMobileConnectionStatus(): MobileConnectionStatus {
  return status;
}

export function isMobileAuthRequired(): boolean {
  return authRequired;
}

export type MobileConnectionDetail = {
  status: MobileConnectionStatus;
  /** When the scheduled reconnect fires; absent while a try is in flight. */
  nextRetryAt?: number;
  /** When the phone lost its last working connection. */
  disconnectedAt?: number;
  /** The phone reports no network; a try happens as soon as it returns. */
  offline: boolean;
  /** Refused or signed out: no automatic retry. */
  refused: boolean;
};

export function getMobileConnectionDetail(): MobileConnectionDetail {
  return { status, nextRetryAt: retry ? nextRetryAt : undefined, disconnectedAt, offline: networkOffline, refused };
}

export function subscribeMobileConnection(listener: () => void): () => void {
  observers.add(listener);
  return () => observers.delete(listener);
}

function publish(next: MobileConnectionStatus, force = false) {
  if (status === next && !force) return;
  if (next === "connected") {
    disconnectedAt = undefined;
    networkOffline = false;
  } else if (next !== "connecting") disconnectedAt ??= Date.now();
  status = next;
  for (const listener of observers) listener();
}

const SOCKET_BACKED_UP_MESSAGE = "Connection is backed up. Please wait a moment and try again.";
const COMPUTER_BUSY_MESSAGE = "Your computer is busy right now. Please try again in a moment.";
const SEND_LIMIT_MESSAGE = "Too many messages sending at once. Not sent — please wait a moment and try again.";
const UNREADABLE_REPLY_MESSAGE = "Received an unreadable response from your computer. Please try again.";

function cleanPeerReplyMessage(raw: string): string {
  let text = raw.replace(/\s+/g, " ").trim();
  let previous = "";
  while (text && text !== previous) {
    previous = text;
    text = text
      .replace(/^Error invoking remote method '[^']+':\s*/i, "")
      .replace(/^(?:IPC|Bridge)\s+error:\s*/i, "")
      .replace(/^(?:Error|RuntimeError|ValueError|KeyError|TypeError|PermissionError|FileNotFoundError|OSError|TimeoutError|LookupError|PluginCommandError|Exception):\s*/i, "")
      .replace(/^[\w-]+\.\w+:\s*/, "")
      .trim();
  }
  if (!text) return UNREADABLE_REPLY_MESSAGE;
  if (/^Mobile bridge is busy\.?$/i.test(text)) return COMPUTER_BUSY_MESSAGE;
  if (/^Mobile send limit reached\b/i.test(text)) return SEND_LIMIT_MESSAGE;
  if (/^Mobile read timed out\b/i.test(text)) return "Loading took too long. Please try again.";
  return text;
}

function send(frame: object, opening?: WebSocket) {
  // Only a handshake ping may precede the authenticated peer's pong.
  const owner = opening ?? peer;
  if (!owner || owner !== socket || owner.readyState !== WebSocket.OPEN ||
      (opening && (peer || !("type" in frame) || frame.type !== "ping"))) {
    throw new MobileDisconnect();
  }
  const data = JSON.stringify(frame);
  if (data.length > FRAME_LIMIT || new TextEncoder().encode(data).length + owner.bufferedAmount > FRAME_LIMIT) {
    throw new Error(SOCKET_BACKED_UP_MESSAGE);
  }
  owner.send(data);
}

let chatMounted = false;
let transcriptShown = false;
export function tracePhoneBoot(bootStage: string) {
  if ((bootStage === "chat_surface_mounted" && chatMounted) ||
      (bootStage === "first_transcript_rows" && transcriptShown)) return;
  try {
    send({ type: "ping", bootStage });
    if (bootStage === "chat_surface_mounted") chatMounted = true;
    if (bootStage === "first_transcript_rows") transcriptShown = true;
  }
  catch { /* Never queue telemetry across connections. */ }
}

function socketLog(trace: SendTrace, stage: string) {
  const atMs = Date.now();
  try {
    console.info("lens-send", JSON.stringify({
      stage, ...trace, atMs, waitMs: trace.socketAt - trace.tapAt, elapsedMs: atMs - trace.socketAt,
    }));
  } catch { /* Diagnostics cannot alter delivery. */ }
}

async function request<T>(type: "invoke" | "desktop", command: string, args: Record<string, unknown>): Promise<LensInvokeEnvelope<T>> {
  if (type !== "invoke") return wireRequest<T>(type, command, args);
  if (chatRows.has(command) && peer) {
    chatsLoading += 1;
    try {
      return await replicatedRequest<T>(command, args);
    } finally {
      chatsLoading -= 1;
      drainAfterChat();
    }
  }
  if (!peer || !waitsForChat(command)) return replicatedRequest<T>(command, args);
  const owner = peer;
  await new Promise<void>((resolve, reject) => {
    const resume = () => {
      afterChat.delete(resume);
      clearTimeout(timer);
      if (peer !== owner) return reject(new MobileDisconnect());
      backgroundRunning = true;
      resolve();
    };
    const timer = setTimeout(() => {
      afterChat.delete(resume);
      reject(new BackendTimeoutError(command, REQUEST_TIMEOUT));
    }, REQUEST_TIMEOUT);
    afterChat.add(resume);
  });
  try {
    return await replicatedRequest<T>(command, args);
  } finally {
    backgroundRunning = false;
    drainAfterChat();
  }
}

async function replicatedRequest<T>(command: string, args: Record<string, unknown>) {
  const type = "invoke";
  const current = peer;
  return replicate<T>(command, args, hint => {
    if (peer !== current) throw new MobileDisconnect();
    return wireRequest<T>(type, command, args, hint);
  });
}

async function wireRequest<T>(type: "invoke" | "desktop", command: string, args: Record<string, unknown>, replica?: ReplicaRequest) {
  // Keep a cold launch pending until the desktop bridge (110s) can answer.
  const timeoutMs = type === "invoke" && registrationSteps.has(command)
    ? Math.min(REGISTRATION_TIMEOUT * 2 ** (registrationMissed.get(command) ?? 0), 32_000)
    : type === "invoke" && command === "nexus.agent_launch" ? 115_000 : REQUEST_TIMEOUT;
  if (type === "invoke" && (command.length > 256 || !/^[\w-]+\.\w+$/.test(command))) {
    throw new Error("This action isn't supported here.");
  }
  const sending = sendCommands.has(command);
  let trace: SendTrace | undefined;
  if (sending && type === "invoke" && tracedCommands.has(command)) {
    const { traceId, tapAt } = takeSendTrace(args);
    trace = { command, traceId, tapAt, socketAt: Date.now() };
  }
  const queueable = sending && type === "invoke" && RESENDABLE_SENDS.has(command) &&
    typeof args.clientMessageId === "string" && Boolean(args.clientMessageId.trim());
  if (queueable && !refused && queuesBehind()) {
    if (pendingSends.size + heldResends.size + outbox.length >= admission.maxSends) {
      if (trace) socketLog(trace, "socket.rejected");
      return {
        __lensInvokeResult: false, code: "NOT_ADMITTED", label: command,
        message: SEND_LIMIT_MESSAGE,
      } satisfies LensInvokeEnvelope<T>;
    }
    if (trace) socketLog(trace, "socket.queued");
    return new Promise<LensInvokeEnvelope<T>>((resolve, reject) => {
      outbox.push({ reject, send: () => {
        if (!peer || peer.readyState !== WebSocket.OPEN || pendingSends.size >= admission.maxSends) return false;
        if (trace) trace.socketAt = Date.now();
        let wired = false;
        const reply = transmit<T>(type, command, args, replica, timeoutMs, sending, trace, () => { wired = true; });
        if (!wired) {
          void reply.catch(() => {});
          return false;
        }
        reply.then(resolve, reject);
        return true;
      } });
    });
  }
  return transmit<T>(type, command, args, replica, timeoutMs, sending, trace);
}

async function transmit<T>(
  type: "invoke" | "desktop", command: string, args: Record<string, unknown>, replica: ReplicaRequest | undefined,
  timeoutMs: number, sending: boolean, trace: SendTrace | undefined, onWire?: () => void,
): Promise<LensInvokeEnvelope<T>> {
  if (!peer || peer.readyState !== WebSocket.OPEN) {
    if (trace) socketLog(trace, "socket.rejected");
    throw new MobileDisconnect();
  }
  const calls = sending ? pendingSends : pending;
  const ticketSlot = !sending && type === "invoke" && calls.size >= admission.maxRequests &&
    admission.ticketReads.includes(command) && !ticketSlots.has(command) ? command : undefined;
  const behindMessages = type === "invoke" && !sending && !ownStateReads.has(command) &&
    (safeReads.has(command) || command === "nexus.observe_tail") && awaitsOwnMessages();
  if (behindMessages || (!ticketSlot && calls.size >= (sending ? admission.maxSends : admission.maxRequests))) {
    if (type === "invoke" && !sending && (behindMessages || safeReads.has(command)) && deferredReads.size < admission.maxRequests * 4) {
      const owner = peer;
      return new Promise<LensInvokeEnvelope<T>>((resolve, reject) => {
        const resume = () => {
          deferredReads.delete(resume);
          clearTimeout(timer);
          if (peer !== owner) return reject(new MobileDisconnect());
          resolve(wireRequest<T>(type, command, args, replica));
        };
        const timer = setTimeout(() => {
          deferredReads.delete(resume);
          reject(new BackendTimeoutError(command, timeoutMs));
        }, timeoutMs);
        deferredReads.add(resume);
      });
    }
    if (trace) socketLog(trace, "socket.rejected");
    if (!sending) throw new Error(COMPUTER_BUSY_MESSAGE);
    return {
      __lensInvokeResult: false, code: "NOT_ADMITTED", label: command,
      message: SEND_LIMIT_MESSAGE,
    } satisfies LensInvokeEnvelope<T>;
  }
  const id = String(++sequence);
  let frame: Record<string, unknown>;
  if (trace) {
    // Gateway can read this fixed prefix without decoding the payload.
    const { traceId, tapAt, socketAt } = trace;
    frame = { type, id, command, traceId, tapAt, socketAt, args };
    try {
      send(frame);
    } catch (error) {
      socketLog(trace, "socket.rejected");
      throw error;
    }
    socketLog(trace, "socket.send");
  } else {
    frame = { type, id, command, args, ...(replica && { replica }) };
    send(frame);
  }
  onWire?.();
  const resend: Resend | undefined = sending && type === "invoke" && RESENDABLE_SENDS.has(command) &&
    typeof args.clientMessageId === "string" && args.clientMessageId.trim()
    ? { command, frame, resent: false }
    : undefined;
  return new Promise<LensInvokeEnvelope<T>>((resolve, reject) => {
    if (ticketSlot) ticketSlots.add(ticketSlot);
    const timer = setTimeout(() => {
      calls.delete(id);
      if (registrationSteps.has(command)) registrationMissed.set(command, (registrationMissed.get(command) ?? 0) + 1);
      if (ticketSlot) ticketSlots.delete(ticketSlot);
      if (!sending) drainReads();
      if (trace) socketLog(trace, "socket.timeout");
      reject(new BackendTimeoutError(command, timeoutMs));
    }, timeoutMs);
    calls.set(id, {
      timer, trace, ticketSlot, ...(resend && { resend }),
      resolve: reply => { registrationMissed.delete(command); resolve(reply as LensInvokeEnvelope<T>); }, reject,
    });
  });
}

/** A held prompt whose resend cannot happen or failed: its outcome is unknown. */
function failResend(entry: Pending) {
  clearTimeout(entry.timer);
  interruptedSend = true;
  entry.reject(new MobileDisconnect(true));
  publish(status, true);
}

function holdForResend(id: string, entry: Pending) {
  // Bounded: no proved reconnect within a request's lifetime means Check delivery.
  entry.timer = setTimeout(() => {
    if (heldResends.get(id) !== entry) return;
    heldResends.delete(id);
    failResend(entry);
  }, REQUEST_TIMEOUT);
  heldResends.set(id, entry);
}

/** After a proved reconnect, each held prompt goes out once more with its
 * original frame (same clientMessageId). A second loss is Check delivery. */
function resendHeld() {
  for (const [id, entry] of [...heldResends]) {
    heldResends.delete(id);
    clearTimeout(entry.timer);
    const resend = entry.resend!;
    resend.resent = true;
    try {
      send(resend.frame);
    } catch {
      failResend(entry);
      continue;
    }
    if (entry.trace) socketLog(entry.trace, "socket.resend");
    entry.timer = setTimeout(() => {
      pendingSends.delete(id);
      if (entry.trace) socketLog(entry.trace, "socket.timeout");
      entry.reject(new BackendTimeoutError(resend.command, REQUEST_TIMEOUT));
    }, REQUEST_TIMEOUT);
    pendingSends.set(id, entry);
  }
}

function value<T>(reply: LensInvokeEnvelope<T>): T {
  if (!reply.__lensInvokeResult) throw new Error(reply.message);
  return reply.value;
}

const bootstrapReads = new Set([
  "plugins.interop_bootstrap", "nexus.status", "projects.list_projects",
  "profile.get_active_profile", "profile.list",
]);
const loading = new Map<string, Promise<LensInvokeEnvelope>>();

const isConnected = () => peer?.readyState === WebSocket.OPEN;

async function untilConnected(deadline: number, orRefused = false) {
  await new Promise<void>((resolve, reject) => {
    const stop = subscribeMobileConnection(() => {
      const gaveUp = orRefused && refused;
      if (status !== "connected" && !gaveUp) return;
      clearTimeout(timer);
      stop();
      if (gaveUp) reject(new MobileDisconnect());
      else resolve();
    });
    const timer = setTimeout(() => {
      stop();
      reject(new MobileDisconnect());
    }, deadline - Date.now());
  });
}

/** Choosing a file sends Lens to the background, and coming back replaces the
 * socket, just when the chosen file arrives. Saving an attachment only leaves
 * one more file, so it waits for the connection and starts over if it drops. */
async function savedOnceConnected<T>(save: () => Promise<T>): Promise<T> {
  const deadline = Date.now() + REQUEST_TIMEOUT;
  for (;;) {
    if (refused) throw new MobileDisconnect();
    if (!isConnected()) await untilConnected(deadline, true);
    try {
      return await save();
    } catch (error) {
      if (!(error instanceof MobileDisconnect) || Date.now() >= deadline) throw error;
    }
  }
}

// A bounded, shared retry only for these argument-free bootstrap snapshots.
// Operator actions and other calls still fail immediately and are never replayed
// (the exceptions: an in-flight session prompt, resent once, see resendHeld;
// and saving an attachment, see savedOnceConnected).
async function bootstrap(command: string) {
  const deadline = Date.now() + REQUEST_TIMEOUT;
  for (;;) {
    if (!isConnected()) await untilConnected(deadline);
    try {
      return await request("invoke", command, {});
    } catch (error) {
      if (!(error instanceof MobileDisconnect) || Date.now() >= deadline) throw error;
    }
  }
}

function forget(event: string) {
  channels.get(event)?.opening?.reject(new MobileDisconnect());
  channels.delete(event);
}

export const PHONE_GATEWAY_OFF = "The Nexus Gateway is off on your computer.";

function gatewayOff(message: unknown): boolean {
  return typeof message === "string" &&
    /no healthy nexus gateway|nexus gateway (?:is )?not configured|local gateway is unavailable/i.test(message);
}

async function backend<T>(command: string, args: Record<string, unknown>) {
  assertWireCommandId(command);
  if (bootstrapReads.has(command) && Object.keys(args).length === 0) {
    if (!loading.has(command)) loading.set(command, bootstrap(command).finally(() => loading.delete(command)));
    return loading.get(command) as Promise<LensInvokeEnvelope<T>>;
  }
  if (command !== "bus.subscribe" && command !== "lanes.subscribe" &&
      command !== "bus.unsubscribe" && command !== "lanes.unsubscribe") {
    if (command === "nexus.interrupt" || command === "nexus.prompt" || command === "nexus.configure_model") {
      try {
        const reply = await request<T>("invoke", command, args);
        // A prompt can carry a typed pre-admission refusal in a successful RPC.
        if (reply.__lensInvokeResult && reply.value && typeof reply.value === "object" &&
            "error" in reply.value && gatewayOff(reply.value.error)) {
          return { ...reply, value: { ...reply.value, error: PHONE_GATEWAY_OFF } };
        }
        return reply;
      } catch (error) {
        if (error instanceof Error && gatewayOff(error.message)) throw new Error(PHONE_GATEWAY_OFF);
        throw error;
      }
    }
    return request<T>("invoke", command, args);
  }
  const event = command.split(".", 1)[0] + ":" + args.channel_id;
  if (command === "bus.unsubscribe" || command === "lanes.unsubscribe") forget(event);
  if ((command === "bus.subscribe" || command === "lanes.subscribe") && subscriptions.has(event)) {
    // Only these two kernel registrations can be re-issued. Remember their
    // bounded subscription descriptors, never other invokes or payloads.
    if (JSON.stringify(args).length > 4096) throw new Error("Live updates couldn't start for this view. Reconnecting may help.");
    const channel: Channel = { command, args: { ...args }, foreground: isForegroundLane(event) };
    if (channels.has(event)) throw new Error("Live updates are already active for this view.");
    return new Promise<LensInvokeEnvelope>((resolve, reject) => {
      channel.opening = { resolve, reject };
      channels.set(event, channel);
      if (peer) void registerChannel(peer, event, channel);
    }) as Promise<LensInvokeEnvelope<T>>;
  }
  return request<T>("invoke", command, args);
}

async function registerChannel(owner: WebSocket, event: string, channel: Channel) {
  try {
    const reply = await request<{ ok: boolean }>("invoke", channel.command, channel.args);
    if (peer !== owner || channels.get(event) !== channel) return;
    const opening = channel.opening;
    channel.opening = undefined;
    opening?.resolve(reply);
    if (!reply.__lensInvokeResult || !reply.value?.ok) {
      const transient = !reply.__lensInvokeResult &&
        (reply.code === "BACKEND_TIMEOUT" || reply.code === "NOT_ADMITTED");
      if (!opening && channel.foreground) {
        // Preserve the registration for explicit retry. A permanent refusal
        // must neither loop nor turn into a false "connected" indication.
        owner.close(transient ? 4001 : 4003, "Foreground channel unavailable");
        return;
      }
      // A computer that was only busy is asked again at the next connection:
      // the listener is still there, and heard of no error.
      if (opening || !transient) channels.delete(event);
      if (!opening) console.warn("Lens subscription refused during reconnect", event);
    } else if ((!opening || channel.interrupted) && channel.command === "lanes.subscribe") {
      channel.interrupted = false;
      return true;
    }
  } catch (error) {
    // A disconnect must not reject the original subscription promise: lane
    // owners would dispose the local listener, making restoration impossible.
    if (peer !== owner || channels.get(event) !== channel || error instanceof MobileDisconnect) return;
    reportRendererFailure(
      "mobile.channel.restore_failed",
      "lens.runtime.mobile",
      `mobile channel registration failed (${event})`,
      { level: "error", error, details: { event, command: channel.command, opening: Boolean(channel.opening) } },
    );
    if (channel.opening) {
      channels.delete(event);
      channel.opening.reject(error instanceof Error ? error : new Error("Live updates are temporarily unavailable."));
    } else {
      owner.close(4001, "Lens channel unavailable");
    }
  }
}

// Capacity can be consumed by refreshes as soon as the foreground ACK lands.
// Only dispatch a queued registration if its listener and socket still own it.
function restoreChannel(current: WebSocket, event: string, channel: Channel) {
  const valid = () => peer === current && current.readyState === WebSocket.OPEN &&
    channels.get(event) === channel;
  if (!valid()) return;
  if (pending.size < admission.maxRequests) return registerChannel(current, event, channel);
  return new Promise<boolean | void>((resolve, reject) => {
    const resume = () => {
      deferredReads.delete(resume);
      clearTimeout(timer);
      if (valid()) resolve(registerChannel(current, event, channel));
      else resolve();
    };
    const timer = setTimeout(() => {
      deferredReads.delete(resume);
      if (valid()) reject(new BackendTimeoutError(channel.command, REQUEST_TIMEOUT));
      else resolve();
    }, REQUEST_TIMEOUT);
    deferredReads.add(resume);
  });
}

function markReady(current: WebSocket) {
  // a proved, restored connection is success; the next drop starts at 1s.
  attempts = 0;
  clearInterval(keepalive);
  keepalive = setInterval(() => {
    if (peer !== current || current.readyState !== WebSocket.OPEN) return;
    try { send({ type: "ping" }); }
    catch { /* Disconnect handler owns recovery. */ }
  }, KEEPALIVE_INTERVAL_MS);
  interruptedSend = false;
  // Held resends, then queued prompts, go out before anyone hears "connected":
  // a listener's own send must not overtake them or take their send slots.
  resendHeld();
  flushOutbox();
  clearTimeout(ownMessagesFirst);
  ownMessagesFirst = setTimeout(() => { ownMessagesFirst = undefined; drainReads(); }, OWN_MESSAGES_FIRST_MS);
  publish("connected");
  connected();
  if (typeof document !== "undefined" && document.documentElement?.dataset?.lensMobile) tracePhoneBoot("rpc_ready");
}

const DISCUSSIONS = "lens:phone-discussions";
type DiscussionBridge = NonNullable<NonNullable<Window["lensElectron"]>["discussions"]>;
type Capabilities = Pick<DiscussionBridge, "operations" | "localAgentRepliesOnly" | "deliveryStates"> & { owner: string | null };
let negotiateDiscussions = false;
let bound: Capabilities | null | undefined;
let discussionSocket: WebSocket | undefined;

async function bindDiscussions(current: WebSocket) {
  const caps = value(await request<Capabilities | null>("invoke", "comments.capabilities", {}));
  if (peer !== current) return;
  if (bound !== undefined) {
    if (!!bound !== !!caps || bound?.owner !== caps?.owner) {
      // Never carry a write across an owner or storage change.
      window.location.reload();
      return;
    }
    discussionSocket = current;
    return;
  }
  bound = caps;
  if (!caps) return;
  discussionSocket = current;
  type Answer = Awaited<ReturnType<DiscussionBridge["call"]>> & { bytes?: string };
  const bridge: DiscussionBridge = {
    operations: caps.operations, localAgentRepliesOnly: caps.localAgentRepliesOnly, deliveryStates: caps.deliveryStates === true,
    async call(operation, args) {
      if (!peer || peer !== discussionSocket) throw new MobileDisconnect();
      const answer = value(await request<Answer>("invoke", "comments.discussion", { operation, args }));
      if (answer.ok && typeof answer.bytes === "string") {
        return { ok: true, value: { ...(answer.value as object), bytes: Uint8Array.from(atob(answer.bytes), c => c.charCodeAt(0)) } };
      }
      return answer;
    },
    watch: (_subject, invalidate) => listen(DISCUSSIONS, invalidate),
    boardChanged(id) {
      if (peer && peer === discussionSocket) void request("invoke", "comments.board_changed", { id }).catch(() => {});
    },
  };
  Object.assign(window.lensElectron!, { discussions: bridge });
}

async function activate(current: WebSocket) {
  const reconnected = hasConnectedBefore;
  hasConnectedBefore = true;
  peer = current;
  chatMounted = transcriptShown = false;
  if (typeof document !== "undefined" && document.documentElement?.dataset?.lensMobile) tracePhoneBoot("pong");
  if (negotiateDiscussions) {
    await bindDiscussions(current);
    if (peer !== current || (bound && discussionSocket !== current)) return;
  }
  for (const event of subscriptions.keys()) send({ type: "subscribe", event });
  if (reconnected && bound) emit(DISCUSSIONS, null);
  const entries = [...channels].sort((a, b) => Number(b[1].foreground) - Number(a[1].foreground));
  let remaining = entries.filter(([, channel]) => channel.foreground).length;
  const prioritized = remaining > 0;
  const live = () => peer === current && current.readyState === WebSocket.OPEN;
  const reset = (event: string, channel: Channel) => {
    if (live() && channels.get(event) === channel) {
      emit(event, { type: "CUSTOM", name: "lane", value: { t: "gap", reason: "reset" } });
    }
  };
  const resets = new Map<string, Channel>();
  let next = 0;
  async function worker() {
    while (live() && next < entries.length) {
      const [event, channel] = entries[next++];
      const gap = await restoreChannel(current, event, channel);
      if (!live()) return;
      if (channel.foreground && --remaining === 0) markReady(current);
      if (gap) {
        if (channel.foreground) reset(event, channel);
        else resets.set(event, channel);
      }
    }
  }
  if (entries.length) {
    await Promise.all(Array.from({ length: Math.min(4, entries.length) }, worker));
  }
  if (!live()) return;
  if (!prioritized) markReady(current);
  // Preserve every reset, but spread independent snapshot refreshes over time.
  for (const [event, channel] of resets) {
    if (!live()) return;
    reset(event, channel);
    if (prioritized) await new Promise(resolve => setTimeout(resolve, 50));
  }
  if (reconnected && peer === current && subscriptions.has("agui")) {
    emit("agui", 'data: {"type":"CUSTOM","name":"projects_changed","value":{"resync":true,"reason":"reset"}}\n\n');
  }
}

function listen<T>(event: string, handler: (payload: T) => void) {
  if (!event || typeof event !== "string" || event.length > 256) throw new Error("Live updates aren't available for this view.");
  let listeners = subscriptions.get(event);
  if (!listeners) {
    if (subscriptions.size >= 128) throw new Error("Too many views are listening for live updates. Close a tab and try again.");
    if (peer?.readyState === WebSocket.OPEN) send({ type: "subscribe", event });
    listeners = new Set();
    subscriptions.set(event, listeners);
  }
  const listener = (payload: unknown) => handler(payload as T);
  listeners.add(listener);
  return () => {
    if (!listeners.delete(listener) || listeners.size) return;
    subscriptions.delete(event);
    forget(event);
    if (peer?.readyState === WebSocket.OPEN) send({ type: "unsubscribe", event });
  };
}

function emit(event: string, payload: unknown) {
  for (const listener of subscriptions.get(event) ?? []) {
    try { listener(payload); }
    catch (error) { console.error("Lens event listener failed", error); }
  }
}

function receive(data: unknown) {
  if (typeof data !== "string" || data.length > FRAME_LIMIT) {
    throw new Error("Received an unreadable response from your computer. Reconnecting…");
  }
  const frame = JSON.parse(data);
  if (frame?.type === "pong") {
    clearTimeout(probe);
    probe = undefined;
    return;
  }
  if (frame?.type === "event" && typeof frame.event === "string") {
    emit(frame.event, frame.payload);
    return;
  }
  if (frame?.type !== "result" || typeof frame.id !== "string") throw new Error(UNREADABLE_REPLY_MESSAGE);
  const calls = pendingSends.has(frame.id) ? pendingSends : pending;
  const entry = calls.get(frame.id);
  if (!entry) {
    reportRendererFailure(
      "mobile.reply.late_dropped",
      "lens.runtime.mobile",
      `dropped late mobile RPC reply (${frame.id})`,
      { details: { frameId: frame.id } },
    );
    return; // A late response after timeout is never reassigned.
  }
  calls.delete(frame.id);
  clearTimeout(entry.timer);
  if (entry.ticketSlot) ticketSlots.delete(entry.ticketSlot);
  if (calls === pendingSends && outbox.length > 0 && status === "connected") flushOutbox();
  drainReads();
  const reply = frame.envelope;
  if (entry.trace) socketLog(entry.trace, reply?.__lensInvokeResult === true ? "socket.reply" : "socket.rejected");
  if (reply?.__lensInvokeResult === true || (reply?.__lensInvokeResult === false &&
      (reply.code === "BACKEND_TIMEOUT" || reply.code === "NOT_ADMITTED"))) {
    const normalized = reply.__lensInvokeResult === false && typeof reply.message === "string"
      ? { ...reply, message: cleanPeerReplyMessage(reply.message) }
      : reply;
    entry.resolve(frame.replica ? { ...normalized, replica: frame.replica } : normalized);
  } else {
    entry.reject(new Error(typeof reply?.message === "string" ? cleanPeerReplyMessage(reply.message) : UNREADABLE_REPLY_MESSAGE));
  }
}

function disconnect(code: number, cause: CloseCause = "socket", wasClean = false) {
  // Keep the report until a peer answers. A failed replacement's own close
  // code still controls retry/refusal below, but cannot erase the initial loss.
  if (socketTrace && !previousClose) {
    const closedAt = Date.now();
    const { connectionId, startedAt, backgrounded, networkChanged } = socketTrace;
    previousClose = { code, cause, connectionId, closedAt, ageMs: Math.max(0, closedAt - startedAt),
      hidden: pageHidden(), backgrounded, networkChanged, wasClean };
  }
  socketTrace = undefined;
  clearTimeout(probe);
  probe = undefined;
  clearTimeout(retry);
  retry = undefined;
  nextRetryAt = undefined;
  clearInterval(keepalive);
  keepalive = undefined;
  socket = undefined;
  peer = undefined;
  emit("phoneChat", { type: "status", status: { available: false, reason: "disconnected" } });
  for (const channel of channels.values()) channel.interrupted = true;
  ticketSlots.clear();
  clearTimeout(ownMessagesFirst);
  ownMessagesFirst = undefined;
  for (const resume of deferredReads) resume();
  for (const resume of afterChat) resume();
  for (const calls of [pendingSends, pending]) {
    for (const [id, entry] of calls) {
      clearTimeout(entry.timer);
      if (entry.trace) socketLog(entry.trace, "socket.disconnect");
      // A prompt not yet resent waits for the reconnect; any other send, or a
      // prompt already resent once, has an unknown outcome.
      if (calls === pendingSends && entry.resend && !entry.resend.resent) {
        holdForResend(id, entry);
        continue;
      }
      if (calls === pendingSends) interruptedSend = true;
      entry.reject(new MobileDisconnect(true));
    }
    calls.clear();
  }
  retireTerminals(emit);
  const authRefused = [4401, 4403].includes(code);
  refused = authRefused || [1008, 1009, 4003].includes(code);
  authRequired = authRefused;
  if (authRefused || code === 1008) {
    void wipePhoneCache();
  }
  if (refused) {
    // No automatic reconnect follows a refusal: nothing held can be resent,
    // and a queued prompt that never left the phone fails as unsent.
    for (const entry of heldResends.values()) failResend(entry);
    heldResends.clear();
    for (const entry of outbox.splice(0)) entry.reject(new MobileDisconnect(false));
    reportRendererFailure(
      "mobile.socket.disconnected",
      "lens.runtime.mobile",
      `mobile socket refused (code=${code}, cause=${cause})`,
      { level: "error", details: { code, cause, wasClean, refused: true } },
    );
    publish("disconnected");
    return;
  }
  const delay = Math.min(mobileRetryDelay(attempts), pageHidden() ? MOBILE_RETRY_CAP_MS : WATCHED_RETRY_CAP_MS);
  attempts += 1;
  reportRendererFailure(
    "mobile.socket.disconnected",
    "lens.runtime.mobile",
    `mobile socket disconnected (code=${code}, cause=${cause}, retryInMs=${delay})`,
    { details: { code, cause, wasClean, attempts, delayMs: delay } },
  );
  nextRetryAt = Date.now() + delay;
  retry = setTimeout(() => {
    retry = undefined;
    nextRetryAt = undefined;
    publish("reconnecting", true);
    connect();
  }, delay);
  publish("reconnecting", true);
}

function connect() {
  const url = new URL("/lens/socket", window.location.origin);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  let current: WebSocket;
  try {
    current = new WebSocket(url.href);
  } catch (error) {
    reportRendererFailure(
      "mobile.socket.disconnected",
      "lens.runtime.mobile",
      "mobile WebSocket constructor failed",
      { level: "error", error },
    );
    disconnect(1006);
    return;
  }
  socket = current;
  const trace = { connectionId: connectionId(), startedAt: Date.now(), backgrounded: pageHidden(), networkChanged: false };
  socketTrace = trace;
  const handshakeMs = handshakeTime();
  const deadline = setTimeout(() => {
    reportRendererFailure(
      "mobile.socket.handshake_timeout",
      "lens.runtime.mobile",
      `mobile WebSocket handshake timed out after ${handshakeMs}ms`,
      { level: "error", details: { connectionId: trace.connectionId } },
    );
    // One that is closing already brings its own reason, and a refusal must be heard.
    if (current.readyState > WebSocket.OPEN) return;
    // A dead line can hold back the close event as well: do not wait for it.
    if (socket === current) disconnect(1006);
    current.close();
  }, handshakeMs);
  current.onopen = () => {
    if (socket !== current) return;
    try {
      send({ type: "ping", connectionId: trace.connectionId,
        previousClose: previousClose && {
          ...previousClose,
          retryMs: Math.max(0, trace.startedAt - previousClose.closedAt),
          handshakeMs: Math.max(0, Date.now() - trace.startedAt),
        },
        replica: typeof indexedDB === "undefined" ? undefined : 1 }, current);
    }
    catch { current.close(); }
  };
  current.onmessage = ({ data }) => {
    if (socket !== current) return;
    lastInboundAt = Date.now();
    try {
      if (peer !== current) {
        if (typeof data !== "string" || data.length > 128 || JSON.parse(data)?.type !== "pong") {
          current.close(4000, "Lens peer not ready");
          return;
        }
        clearTimeout(deadline);
        previousClose = undefined;
        const cacheKey = JSON.parse(data).cacheKey;
        const start = async () => {
          if (typeof indexedDB === "undefined") clearLegacyPhoneProjections();
          else if (!await activatePhoneCache(cacheKey)) {
            if (socket === current) window.location.reload();
            return;
          }
          if (socket === current && current.readyState === WebSocket.OPEN) await activate(current);
        };
        void start().catch((error: unknown) => {
          reportRendererFailure(
            "mobile.channel.restore_failed",
            "lens.runtime.mobile",
            "mobile cache/channel activation failed",
            { level: "error", error },
          );
          current.close(4001, "Lens restore failed");
        });
      } else {
        receive(data);
      }
    } catch (error) {
      reportRendererFailure(
        "mobile.socket.disconnected",
        "lens.runtime.mobile",
        "closing mobile socket after invalid frame",
        { error },
      );
      current.close(4000, "Invalid Lens frame");
    }
  };
  current.onclose = ({ code, wasClean }) => {
    clearTimeout(deadline);
    if (socket === current) disconnect(code, code === 4001 ? "restore" : code === 4000 ? "frame" : "socket", wasClean);
  };
}

export function retryMobileConnection(): void {
  if (!ready || socket) return;
  clearTimeout(retry);
  retry = undefined;
  nextRetryAt = undefined;
  refused = false;
  authRequired = false;
  attempts = 0;
  publish(hasConnectedBefore ? "reconnecting" : "connecting", true);
  connect();
}

export function hasMobileBridge(): boolean {
  return ready !== undefined;
}

/** Install before importing App: its runtime capabilities are captured at module load.
 * Use the native preload shape for consumers that need synchronous access to it. */
export function installMobileTransport(options: { discussions?: boolean } = {}): Promise<void> {
  if (ready) return ready;
  if (window.lensElectron || isTauriRuntime()) return Promise.resolve();
  const { pathname, protocol } = window.location;
  if (!pathname.startsWith("/lens/") || !["https:", "http:"].includes(protocol)) {
    return Promise.reject(new Error("Open Lens from your computer's remote link to connect."));
  }
  negotiateDiscussions = !!options.discussions;
  window.lensElectron = {
    ...mobileDesktop(async <T>(command: DesktopCommand, args: Record<string, unknown>) =>
      value(await request<T>("desktop", command, args)), savedOnceConnected),
    on: listen,
    bridgeLive: {
      status: async () => value(await request<import("@/host/bridgeLive").BridgeLiveStatus>(
        "invoke", "phoneChat.status", {})),
      request: async (method, params = {}) => value(await request<import("@/host/bridgeLive").BridgeLiveRequestEnvelope>(
        "invoke", "phoneChat.request", { method, params })),
      onEvent: listener => listen("phoneChat", listener),
    },
    async invokeEnvelope<T>(command: string, args = {}) {
      return backend<T>(command, args);
    },
    async invoke<T>(command: string, args = {}) {
      return value(await backend<T>(command, args));
    },
  };
  ready = new Promise<void>((resolve) => { connected = resolve; });
  networkOffline = (globalThis.navigator as Navigator | undefined)?.onLine === false;
  const resume = () => {
    if (!refused && !socket) retryMobileConnection();
  };
  const retire = (cause: CloseCause) => {
    // Android can leave a dead socket OPEN indefinitely after switching networks.
    const stale = socket;
    if (!stale) return;
    disconnect(1006, cause);
    stale.close();
  };
  const retireStuckHandshakeAndReconnect = (cause: CloseCause) => {
    const stale = socket;
    if (!stale || stale === peer) return;
    if (socketTrace && !previousClose) {
      const closedAt = Date.now();
      const { connectionId, startedAt, backgrounded, networkChanged } = socketTrace;
      previousClose = {
        code: 1006, cause, connectionId, closedAt, ageMs: Math.max(0, closedAt - startedAt),
        hidden: pageHidden(), backgrounded, networkChanged, wasClean: false,
      };
    }
    socketTrace = undefined;
    clearTimeout(probe);
    probe = undefined;
    clearTimeout(retry);
    retry = undefined;
    nextRetryAt = undefined;
    socket = undefined;
    stale.close();
    attempts = 0;
    publish(hasConnectedBefore ? "reconnecting" : "connecting", true);
    connect();
  };
  const replaceStale = (cause: CloseCause) => {
    retire(cause);
    if (!networkOffline && !pageHidden()) resume();
  };
  const probeLiveSocket = (owner: WebSocket) => {
    if (probe !== undefined) return;
    // Mobile OSes may suspend timers and network activity without closing the
    // socket. Probe once on foreground/network return; retire if unanswered.
    try {
      send({ type: "ping" });
      probe = setTimeout(() => {
        probe = undefined;
        if (owner === socket) replaceStale("probe");
      }, PROBE_TIMEOUT_MS);
    } catch {
      probe = undefined;
      replaceStale("probe");
    }
  };
  const wakeOrRecover = (trigger: "online" | "network" | "foreground" | "pageshow") => {
    if (refused) return;
    const owner = socket;
    if (!owner) {
      resume();
      return;
    }
    // The OS may suspend both timers and close events. Trust recent inbound
    // activity, never the OPEN flag alone. Preserve a closing socket's refusal.
    if (trigger === "foreground" && socketTrace && owner.readyState <= WebSocket.OPEN) {
      const lastProof = owner === peer ? lastInboundAt : socketTrace.startedAt;
      if (Date.now() - lastProof >= FOREGROUND_STALE_MS) {
        if (owner === peer) replaceStale("foreground");
        else retireStuckHandshakeAndReconnect("foreground");
        return;
      }
    }
    if (owner === peer && owner.readyState === WebSocket.OPEN) {
      probeLiveSocket(owner);
      return;
    }
    if ((trigger === "online" || trigger === "network") && owner !== peer) {
      retireStuckHandshakeAndReconnect(trigger === "online" ? "offline" : "network");
    }
  };
  // Only a hint: a quality estimate can change without a network switch.
  // Never inspect the network type, name or measurements.
  const networkChanged = () => { if (socketTrace) socketTrace.networkChanged = true; };
  const network = (globalThis.navigator as Navigator & { connection?: EventTarget })?.connection;
  network?.addEventListener?.("change", () => {
    networkChanged();
    if (!pageHidden()) wakeOrRecover("network");
  });
  window.addEventListener?.("lens-voice-stage", event => {
    if (!peer) return;
    try {
      const {id, stage, at} = (event as CustomEvent).detail;
      send({ type: "ping", voice: {id, stage, at} });
    } catch { /* Never queue diagnostics across disconnects. */ }
  });
  const setOffline = (next: boolean) => {
    if (networkOffline === next) return;
    networkOffline = next;
    if (status !== "connected") publish(status, true);
  };
  window.addEventListener?.("offline", () => { setOffline(true); networkChanged(); retire("offline"); });
  window.addEventListener?.("online", () => { setOffline(false); networkChanged(); wakeOrRecover("online"); });
  window.addEventListener?.("focus", () => {
    if (!pageHidden()) wakeOrRecover("foreground");
  });
  window.addEventListener?.("pageshow", event => {
    if (event.persisted) retire("pageshow");
    wakeOrRecover("pageshow");
  });
  if (typeof document !== "undefined") document.addEventListener?.("visibilitychange", () => {
    clearTimeout(probe);
    probe = undefined;
    if (socketTrace && pageHidden()) socketTrace.backgrounded = true;
    if (document.visibilityState !== "visible") return;
    wakeOrRecover("foreground");
  });
  retryMobileConnection();
  return ready;
}
