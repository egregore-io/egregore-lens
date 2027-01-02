"use strict";

const { answerInvoke } = require("./invokeErrors.cjs");
const { createMobileDesktop } = require("./mobileDesktop.cjs");
const { replicaResult } = require("./mobileReplica.cjs");
const { createHash, randomUUID } = require("node:crypto");
const admission = require("./mobileAdmission.json");
const { readPreviewPiece } = require("./phonePreview.cjs");
const reads = new Set([...require("./mobileReplica.json"), ...admission.extraReads, ...admission.ticketReads]);
const startupCommands = new Set(["plugins.interop_bootstrap", "plugins.interop_bind_frontend",
  "plugins.interop_activate", "nexus.status", "nexus.members", "nexus.runtimes", "lanes.subscribe",
  "bus.subscribe", "projects.list_projects", "profile.list", "profile.get_active_profile"]);
// The owner chat listener admits only named bootstrap and projection reads.
// In particular an unrecognized request cannot fall through to Python.
const phoneReads = new Set([...startupCommands, ...reads, "nexus.set_local_bridge_mode",
  "bus.unsubscribe", "lanes.unsubscribe", "phoneChat.status", "phoneChat.request", "phoneChat.roster",
  "phoneChat.questions", "phoneChat.answer",
  "comments.capabilities", "comments.discussion", "comments.board_changed"]);
// What its pages show about agents, and what goes with a message it sends or speaks. Changing rights is not among them,
// nor is agent_config_read: it carries the keys of an agent's own tool servers.
const phoneAgentPages = new Set(["nexus.session_skills", "nexus.inbox_times", "nexus.inbox_marks", "nexus.mcp_grants_effective",
  "nexus.agent_tool_requirements", "nexus.agent_config_library", "nexus.operator_profile_get",
  "nexus.agent_auto_approve_get", "nexus.model_ready", "nexus.message_arrived", "nexus.voice_cleanup"]);
// What the phone measured and noticed about itself.
const phoneReports = new Set(["logs.append_perf_marks", "logs.append_nexus_events", "logs.append_renderer_events", "logs.append_interactions"]);
// The live chat subscription brings what these watches bring elsewhere: there is nothing to start or to end.
const phoneNeedsNoWatch = new Set(["nexus.runtime_watch", "nexus.runtime_unwatch", "nexus.hook_requests_watch", "nexus.hook_requests_unwatch",
  "nexus.observe_park", "nexus.observe_stop"]);
// Projects, the board and comments are the owner's own Lens data: the phone reads and changes them as a window does.
const phoneAllows = command => phoneReads.has(command) || /^(?:projects|board|comments|activity)\.[a-z_]+$/.test(command) ||
  phoneReports.has(command) || phoneAgentPages.has(command);
// Pictures, mock-ups and attachments of those pages. Terminals stay on the computer.
const phoneDesktop = new Set(["getUserHomePath", "mockupOpen", "mockupChoices", "mockupClose", "readImageDataUrl",
  "readWorkspaceImageDataUrl", "readToolImageThumbnail", "writeImageAttachment", "writeFileAttachment",
  "uploadAttachmentStart", "uploadAttachmentChunk", "uploadAttachmentFinish", "uploadAttachmentAbort"]);
const sendCommands = new Set([...admission.sendCommands, ...admission.sendControls]);
const tracedCommands = new Set(admission.sendCommands);

const MAX_FRAME = 32 * 1024 * 1024;
const validName = value => typeof value === "string" && value.length > 0 && value.length <= 256;

const BUSY_MESSAGE = "Your computer is busy right now. Please try again in a moment.";
const SEND_LIMIT_MESSAGE = "Too many messages sending at once. Not sent — please wait a moment and try again.";
const READ_TIMEOUT_MESSAGE = "Loading took too long. Please try again.";
const GENERIC_ERROR_MESSAGE = "Something went wrong. Please try again.";
const CHANNEL_ERROR_MESSAGE = "Couldn't subscribe to live updates. Reconnecting will restore it.";

function sanitizeMobileErrorMessage(raw) {
  if (typeof raw !== "string") return GENERIC_ERROR_MESSAGE;
  let text = raw.replace(/\s+/g, " ").trim();
  if (!text) return GENERIC_ERROR_MESSAGE;

  // Strip Electron IPC wrappers, Python exception classes, and `<wire.command>:` prefixes.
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

  if (!text || /^Python bridge error$/i.test(text)) {
    return "Couldn't reach your computer. Please try again.";
  }

  // Extract human message from leaked HTTP status + URL + JSON body strings.
  const httpMatch = text.match(/^HTTP\s+\d{3}\b(?:\s+\S+)?:\s*(.+)$/i);
  if (httpMatch) {
    const body = httpMatch[1].trim();
    try {
      const parsed = JSON.parse(body);
      const extracted =
        (typeof parsed?.detail?.message === "string" && parsed.detail.message) ||
        (typeof parsed?.detail === "string" && parsed.detail) ||
        (typeof parsed?.message === "string" && parsed.message) ||
        (typeof parsed?.error === "string" && parsed.error);
      if (extracted) return sanitizeMobileErrorMessage(extracted);
    } catch {
      // Fall through to calm default if the HTTP payload is raw HTML/JSON fragments.
    }
    return "Couldn't reach your computer. Please try again.";
  }

  if (/^Mobile bridge is busy\.?$/i.test(text)) return BUSY_MESSAGE;
  if (/^Mobile send limit reached\b/i.test(text)) return SEND_LIMIT_MESSAGE;
  if (/^Mobile read timed out\b/i.test(text)) return READ_TIMEOUT_MESSAGE;
  if (/^Invalid Lens channel\.?$/i.test(text) || /^Expected one active listener per Lens channel\.?$/i.test(text)) {
    return CHANNEL_ERROR_MESSAGE;
  }
  if (/^(?:[\w-]+\.\w+|Python bridge invoke)\s+timed out\b/i.test(text)) {
    return "That request timed out. Please try again.";
  }
  if (/^(?:[\w-]+\.\w+|Python bridge invoke)\s+was not admitted\b/i.test(text)) {
    return "Your computer couldn't accept that right now. Please try again.";
  }
  if (/^Lens request failed\.?$/i.test(text)) return GENERIC_ERROR_MESSAGE;
  return text;
}

function sanitizeEnvelope(envelope) {
  if (!envelope || envelope.__lensInvokeResult !== false) return envelope;
  return { ...envelope, message: sanitizeMobileErrorMessage(envelope.message) };
}

// Trace metadata is untrusted and observational only. Keep the device clock
// separate from local elapsed times. Never log the correlation key itself.
function readTrace({ command, traceId, tapAt, socketAt, args }) {
  if (!tracedCommands.has(command) ||
      typeof traceId !== "string" || !/^[0-9a-f]{32}$/.test(traceId) ||
      !Number.isSafeInteger(tapAt) || !Number.isSafeInteger(socketAt) ||
      tapAt < 0 || socketAt < 0) return;
  const receivedAt = Date.now();
  const key = command === "nexus.dm_agent" ? args.idempotencyKey
    : command === "nexus.command" ? args.clientCommandId : args.clientMessageId;
  const clientHash = typeof key === "string" && key.length > 0 && key.length <= 1024
    ? createHash("sha256").update(key).digest("hex").slice(0, 16) : undefined;
  return { traceId, command, clientHash, tapAt, socketAt, receivedAt };
}

function peerLog(trace, stage) {
  const atMs = Date.now();
  try {
    console.info("lens-send", JSON.stringify({
      stage, ...trace, atMs, waitMs: trace.socketAt - trace.tapAt, elapsedMs: atMs - trace.receivedAt,
    }));
  } catch { /* Diagnostics cannot alter delivery. */ }
}

const bootstrapStages = new Set([
  "pong", "rpc_ready", "main_start", "main_loaded", "css_ready", "css_slow", "css_error", "main_error", "paint",
  "chat_surface_mounted", "first_transcript_rows",
]);
const voiceStages = new Set(["phone.tap", "whisper.tap", "bound", "listen", "upload", "finish",
  "pull", "recording", "stop", "preview", "cleanup", "inserted", "empty", "changed", "error", "cancel"]);
function traceIdValid(value) {
  return typeof value === "string" && /^[a-f0-9]{32}$/.test(value);
}

function recoveryReport(previous) {
  const { code, cause } = previous ?? {};
  if (!Number.isInteger(code) || code < 1000 || code >= 5000 ||
      !["socket", "offline", "foreground", "network", "pageshow", "probe", "restore", "frame"].includes(cause)) return;
  const report = { code, cause };
  if (traceIdValid(previous.connectionId)) report.connectionId = previous.connectionId;
  for (const key of ["retryMs", "handshakeMs"]) {
    const ms = previous[key];
    if (Number.isSafeInteger(ms) && ms >= 0 && ms <= 86_400_000) report[key] = ms;
  }
  for (const key of ["closedAt", "ageMs"]) {
    if (Number.isSafeInteger(previous[key]) && previous[key] >= 0) report[key] = previous[key];
  }
  for (const key of ["hidden", "backgrounded", "networkChanged", "wasClean"]) {
    if (typeof previous[key] === "boolean") report[key] = previous[key];
  }
  return report;
}

// Only mobileServer passes the fourth argument after its private Gateway upgrade.
// Nexus 0.3.1 verifies an owner passkey session again for every forwarded frame.
function createMobilePeer(ws, options, budget, bindOwnerDiscussions) {
  const changed = "lens:phone-discussions";
  let discussions;
  let unwatch;
  function watchDiscussions() {
    if (!closed && discussions && subscriptions.has(changed) && !unwatch) {
      unwatch = discussions.watch(() => publish(changed, null));
    }
  }
  // Keep 16 sends and 16 desktop slots outside the global read ceiling.
  const local = { count: 0, bytes: 0 };
  const inFlightReads = new Set();
  const waitingReads = [];
  const sendBudget = budget.sends ??= { count: 0, bytes: 0 };
  const ticketSlots = new Set();
  const subscriptions = new Set();
  const channels = new Map();
  const routes = new Map();
  let cleanup = Promise.resolve();
  const pending = new Map();
  const attachments = new Map();
  const desktop = createMobileDesktop(options, publish);
  // Each mobile peer gets a trusted observer ownership ID so desktop
  // tab switches/observe_stop cannot kill a chat's live observer while the
  // phone has it open, and disconnecting the phone cleanly releases its claim.
  const observerClientId = "mobile-" + randomUUID();
  let observedSessions = false;
  let opening = 0;
  let closed = false;
  let firstPing = true;
  const loggedStages = new Set();
  let rpcCount = 0;
  let extraSubscriptions = 0;
  let openedAt;
  let subscribed = false;
  let connectionId;
  let closeCause;
  function connectionLog(event, fields) {
    if (!connectionId) return;
    try {
      console.info("lens-connection", JSON.stringify({ hop: "desktop", connectionId, event, at: Date.now(), ...fields }));
    } catch { /* diagnostics only */ }
  }

  function terminate(cause) {
    closeCause ??= cause;
    ws.terminate();
  }

  function send(message) {
    if (closed || ws.readyState !== ws.OPEN) return;
    try {
      const data = JSON.stringify(message);
      if (ws.bufferedAmount + Buffer.byteLength(data) > MAX_FRAME) return terminate("overflow");
      ws.send(data);
    } catch {
      terminate("send_error");
    }
  }

  function publish(event, payload) {
    if (typeof event !== "string") return;
    if (event.startsWith("lanes:") || event.startsWith("bus:")) {
      event = routes.get(event);
      if (!event) return;
    }
    if (!subscriptions.has(event)) return;
    if (event.endsWith(":terminal") && attachments.get(payload?.attachId) !== event.slice(0, -9)) return;
    send({ type: "event", event, payload });
  }

  // Leases are issued by the existing provider. An attach still in flight
  // when this client goes away is detached as soon as the reply arrives.
  function detach(domain, attachId) {
    options.invoke(domain + ".terminal_detach", { attachId }).catch(() => {});
  }

  // Python keys each feed globally by channel_id. A tab's id is local to
  // its socket; never forward it to Python, even for an unsubscribe.
  async function release(event) {
    const channel = channels.get(event);
    if (!channel) return { ok: true };
    channels.delete(event);
    routes.delete(channel.backend);
    // Wait out an in-flight registration before releasing it. On timeout
    // its outcome is unknown, so still ask Python to unsubscribe.
    await channel.ready;
    // Disconnect can close 128 channels. Drain them one at a time so cleanup
    // itself doesn't exhaust the shared bridge's pending-call budget.
    const result = cleanup.then(() => options.invoke(channel.domain + ".unsubscribe", { channel_id: channel.id }));
    cleanup = result.catch(() => {});
    return result;
  }

  async function channelCommand(domain, verb, args) {
    if (!validName(args.channel_id)) throw new Error(CHANNEL_ERROR_MESSAGE);
    const event = domain + ":" + args.channel_id;
    if (verb === "unsubscribe") return release(event);
    if (!subscriptions.has(event) || channels.has(event)) {
      throw new Error(CHANNEL_ERROR_MESSAGE);
    }
    const id = "mobile-" + randomUUID();
    const backend = domain + ":" + id;
    routes.set(backend, event);
    const open = Promise.resolve().then(() => options.invoke(domain + ".subscribe", { ...args, channel_id: id }));
    // Do not retain the ack (it may contain a full "now" snapshot).
    const channel = { domain, id, backend, ready: open.then(() => {}, () => {}) };
    channels.set(event, channel);
    try {
      const ack = await open;
      if (ack?.ok === true) return { ...ack, channel: event };
      if (channels.get(event) === channel) {
        channels.delete(event);
        routes.delete(backend);
      }
      return ack;
    } catch (error) {
      if (channels.get(event) === channel) void release(event).catch(() => {});
      throw error;
    }
  }

  let unsubscribeChat;
  async function invoke(command, args, signal) {
    if (options.phoneChat && phoneNeedsNoWatch.has(command)) return { ok: true };
    if (options.phoneChat && !phoneAllows(command)) {
      // The name of a command only, never what came with it.
      if (/^[a-z_]{1,24}\.[a-z_]{1,48}$/.test(command)) connectionLog("rpc_refused", { operation: command });
      throw new Error("Unavailable on this phone.");
    }
    if (command === "workspace.read_binary_file_chunk") return readPreviewPiece(args);
    if (command.startsWith("phoneChat.")) {
      if (closed || !options.phoneChat) throw new Error("Phone chat unavailable.");
      if (command === "phoneChat.status") return options.phoneChat.status();
      if (command === "phoneChat.request") return options.phoneChat.request(args, {
        current: () => !closed && ws.readyState === ws.OPEN && Boolean(unsubscribeChat),
        roster: () => options.phoneChat.roster(true),
      });
      if (command === "phoneChat.roster") return options.phoneChat.roster();
      const peer = { current: () => !closed && ws.readyState === ws.OPEN };
      if (command === "phoneChat.questions") return options.phoneChat.questions.pending(peer);
      if (command === "phoneChat.answer") return options.phoneChat.questions.answer(args, peer);
      throw new Error("Unavailable on this phone.");
    }
    if (command === "comments.capabilities") {
      if (!bindOwnerDiscussions) throw new Error("Owner connection required.");
      discussions = await bindOwnerDiscussions(() => closed);
      watchDiscussions();
      return discussions?.capabilities ?? null;
    }
    if (command === "comments.discussion") {
      if (!discussions || closed) throw new Error("Owner connection required.");
      return discussions.invoke(args);
    }
    if (command === "comments.board_changed") {
      if (discussions && !closed) discussions.boardChanged(args.id);
      return null;
    }
    // The local operator's installation response can include a browser URL and device code,
    // and a phone must not use the operator's authority over OpenCode's keys.
    if (command === "nexus.harness_installations" || command === "nexus.harness_install_action" ||
        command.startsWith("nexus.opencode_key")) {
      throw new Error("Finish this on your computer.");
    }
    if (command === "nexus.voice_configure") throw new Error("Manage voice settings on desktop.");
    if (command === "nexus.observe_release_client") throw new Error("Observer client release is host-managed.");
    if (command === "nexus.voice_models") {
      // Legacy mobile builds need only selection metadata, not private routes.
      const { models } = await options.invoke("nexus.model_registry", {}, signal);
      return { models: models.map(({ name, type, enabled }) =>
        ({ name, type, keyRef: enabled ? null : "secret://disabled" })) };
    }
    if (
      (command === "nexus.prompt" || command === "nexus.steer") &&
      args &&
      typeof args === "object" &&
      !Array.isArray(args) &&
      Object.prototype.hasOwnProperty.call(args, "observerClientId")
    ) {
      const cleaned = { ...args };
      delete cleaned.observerClientId;
      args = cleaned;
    } else if (
      command === "nexus.observe_tail" ||
      command === "nexus.observe_park" ||
      command === "nexus.observe_stop"
    ) {
      if (command === "nexus.observe_tail") {
        observedSessions = true;
      }
      args = { ...args, observerClientId };
    }
    const [domain, verb] = command.split(".");
    if ((domain === "lanes" || domain === "bus") && (verb === "subscribe" || verb === "unsubscribe")) {
      return channelCommand(domain, verb, args);
    }
    if (verb === "terminal_attach") {
      if (attachments.size + opening >= 16) throw new Error("Too many attached terminals.");
      opening++;
      try {
        const result = await options.invoke(command, args);
        if (validName(result?.attachId)) {
          if (closed) detach(domain, result.attachId);
          else attachments.set(result.attachId, domain);
        }
        return result;
      } finally {
        opening--;
      }
    }
    if (/^terminal_(start|input|resize|detach)$/.test(verb)) {
      if (attachments.get(args.attachId) !== domain || "attach_id" in args) {
        throw new Error("Terminal is not attached to this client.");
      }
      const result = await options.invoke(command, args);
      if (verb === "terminal_detach") attachments.delete(args.attachId);
      return result;
    }
    return signal ? options.invoke(command, args, signal) : options.invoke(command, args);
  }

  async function dispatch(message, bytes) {
    const { type, id, command, args } = message;
    const ordinal = ++rpcCount;
    const started = Date.now();
    // Never record arbitrary client strings, arguments, IDs or response bodies.
    // A reconnect can mix snapshot reads with lane restoration. Reserve
    // additional trace slots for registration ACKs, independent of read volume.
    const registration = type === "invoke" && (command === "lanes.subscribe" || command === "bus.subscribe");
    const traced = ordinal <= 8 || (registration && extraSubscriptions++ < 32);
    if (traced) connectionLog("rpc_start", { ordinal, type, peerMs: started - openedAt,
      operation: startupCommands.has(command) ? command : "other" });
    const sending = sendCommands.has(command);
    const trace = sending && type === "invoke" ? readTrace(message) : undefined;
    if (trace) peerLog(trace, "peer.receive");
    const result = envelope => {
      if (trace && !closed) peerLog(trace, envelope.__lensInvokeResult ? "peer.reply" : "peer.rejected");
      if (traced) connectionLog("rpc_result", {
        peerMs: Date.now() - openedAt,
        ack: registration ? envelope.__lensInvokeResult === true && envelope.value?.ok === true : undefined,
        ordinal, ok: envelope.__lensInvokeResult === true, elapsedMs: Date.now() - started, closed,
      });
      const frame = { type: "result", id, envelope };
      if (!closed) send(message.replica && !sending ? replicaResult(budget, message, frame) : frame);
    };
    const pool = sending ? sendBudget : local;
    // The listener accepts at most eight peers. Preserve one first-call slot
    // for each even when several older connections are winding down.
    const safeRead = type === "invoke" && reads.has(command);
    const globalFull = !sending && (budget.count >= admission.globalRequests - (inFlightReads.size || !safeRead ? 8 : 0)
      || budget.bytes + bytes > 4 * MAX_FRAME);
    const ticketSlot = !sending && type === "invoke" && pool.count >= admission.maxRequests &&
      admission.ticketReads.includes(command) && !ticketSlots.has(command);
    if (globalFull || (!ticketSlot && pool.count >= (sending ? admission.maxSends : admission.maxRequests)) ||
        pool.bytes + bytes > (sending ? MAX_FRAME : 2 * MAX_FRAME)) {
      if (sending) return result({
        __lensInvokeResult: false, code: "NOT_ADMITTED", label: command,
        message: SEND_LIMIT_MESSAGE,
      });
      return result({ __lensInvokeResult: false, message: BUSY_MESSAGE });
    }
    pending.set(id, trace);
    const read = safeRead ? new AbortController() : null;
    if (!sending) budget.bytes += bytes;
    if (ticketSlot) ticketSlots.add(command);
    pool.count++;
    pool.bytes += bytes;
    let admitted = false;
    try {
      // Four reads leave room in the default eight Python workers for
      // another phone and interactive work. Never defer writes here.
      if (read && inFlightReads.size >= 4) {
        await new Promise((resolve, reject) => {
          const resume = () => { clearTimeout(timer); resolve(); };
          const timer = setTimeout(() => {
            waitingReads.splice(waitingReads.indexOf(resume), 1);
            reject(new Error(READ_TIMEOUT_MESSAGE));
          }, 45_000);
          waitingReads.push(resume);
        });
        if (closed) return;
      }
      if (!sending) {
        if (budget.count >= admission.globalRequests) {
          return result({ __lensInvokeResult: false, message: BUSY_MESSAGE });
        }
        budget.count++;
        admitted = true;
      }
      if (read) inFlightReads.add(read);
      if (trace) peerLog(trace, "peer.invoke");
      if (options.phoneChat && type === "desktop" && !phoneDesktop.has(command)) {
        throw new Error("Unavailable on this phone.");
      }
      const run = type === "desktop" ? desktop.invoke : (name, input) => invoke(name, input, read?.signal);
      result(sanitizeEnvelope(await answerInvoke(run, command, args, options.timeoutMs)));
    } catch (error) {
      result({ __lensInvokeResult: false, message: sanitizeMobileErrorMessage(error?.message) });
    } finally {
      pending.delete(id);
      if (read && inFlightReads.delete(read)) waitingReads.shift()?.();
      if (admitted) budget.count--;
      if (!sending) budget.bytes -= bytes;
      if (ticketSlot) ticketSlots.delete(command);
      pool.count--;
      pool.bytes -= bytes;
    }
  }

  ws.on("message", (data, binary) => {
    if (closed || ws.readyState !== ws.OPEN) return;
    const refuse = () => ws.close(1008, "Invalid Lens frame");
    if (binary) return refuse();
    let message;
    try { message = JSON.parse(data); } catch { return refuse(); }
    const { type, id, event, command, args } = message ?? {};
    if (type === "ping") {
      const stage = message.bootStage;
      if (!firstPing && bootstrapStages.has(stage) && !loggedStages.has(stage)) {
        loggedStages.add(stage);
        connectionLog("bootstrap", { stage });
      }
      const voice = message.voice;
      if (!firstPing && traceIdValid(voice?.id) && voiceStages.has(voice.stage) && Number.isSafeInteger(voice.at)) {
        connectionLog("voice", { voiceId: voice.id, stage: voice.stage, clientAt: voice.at });
      }
      if (firstPing) {
        const previousClose = recoveryReport(message.previousClose);
        if (traceIdValid(message.connectionId)) {
          connectionId = message.connectionId;
          openedAt = Date.now();
          connectionLog("open", { previousClose });
        } else if (previousClose) {
          try { console.info("lens-reconnect", JSON.stringify(previousClose)); } catch {}
        }
      }
      firstPing = false;
      return send({ type: "pong" });
    }
    if (type === "subscribe" || type === "unsubscribe") {
      if (!validName(event)) return refuse();
      if (type === "unsubscribe") {
        subscriptions.delete(event);
        if (event === "phoneChat") { unsubscribeChat?.(); unsubscribeChat = undefined; }
        if (event === changed) { unwatch?.(); unwatch = undefined; }
        if (channels.has(event)) void release(event).catch(() => {});
      } else {
        if (!subscribed) connectionLog("first_subscription", {});
        subscribed = true;
        subscriptions.add(event);
        if (event === "phoneChat" && options.phoneChat && !unsubscribeChat) {
          unsubscribeChat = options.phoneChat.subscribe(frame => publish(event, frame));
        }
        if (event === changed) watchDiscussions();
      }
      if (subscriptions.size > 128) refuse();
      return;
    }
    if ((type !== "invoke" && type !== "desktop") || !validName(id) || pending.has(id) ||
        !validName(command) || !args || typeof args !== "object" || Array.isArray(args) ||
        (type === "invoke" && !/^[\w-]+\.\w+$/.test(command))) return refuse();
    void dispatch(message, data.length);
  });

  function close(code) {
    if (closed) return;
    closed = true;
    connectionLog("close", { code: Number.isInteger(code) ? code : undefined,
      cause: closeCause ?? (code === undefined ? "shutdown" : code === 1008 ? "invalid_frame" : "socket") });
    for (const trace of pending.values()) if (trace) peerLog(trace, "peer.disconnect");
    pending.clear();
    for (const resume of waitingReads.splice(0)) resume();
    for (const read of inFlightReads) read.abort();
    inFlightReads.clear();
    unwatch?.();
    unsubscribeChat?.();
    subscriptions.clear();
    for (const event of channels.keys()) void release(event).catch(() => {});
    if (observedSessions) {
      observedSessions = false;
      const released = cleanup.then(() =>
        options.invoke("nexus.observe_release_client", { observerClientId }),
      );
      cleanup = released.catch(() => {});
    }
    desktop.close();
    for (const [attachId, domain] of attachments) detach(domain, attachId);
    attachments.clear();
  }
  ws.on("error", () => terminate("socket_error"));
  ws.once("close", close);
  return { publish, close };
}

module.exports = { createMobilePeer, MAX_FRAME, sanitizeMobileErrorMessage };
