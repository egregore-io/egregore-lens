"use strict";

const { answerInvoke } = require("./invokeErrors.cjs");
const { createMobileDesktop } = require("./mobileDesktop.cjs");
const { replicaResult } = require("./mobileReplica.cjs");
const { createHash, randomUUID } = require("node:crypto");
const admission = require("./mobileAdmission.json");
const reads = new Set([...require("./mobileReplica.json"), ...admission.extraReads, ...admission.ticketReads]);
const sendCommands = new Set([...admission.sendCommands, ...admission.sendControls]);
const tracedCommands = new Set(admission.sendCommands);

const MAX_FRAME = 32 * 1024 * 1024;
const validName = value => typeof value === "string" && value.length > 0 && value.length <= 256;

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

const voiceStages = new Set(["phone.tap", "whisper.tap", "bound", "listen", "upload", "finish",
  "pull", "recording", "stop", "preview", "cleanup", "inserted", "empty", "changed", "error", "cancel"]);
function traceIdValid(value) {
  return typeof value === "string" && /^[a-f0-9]{32}$/.test(value);
}

function recoveryReport(previous) {
  const { code, cause } = previous ?? {};
  if (!Number.isInteger(code) || code < 1000 || code >= 5000 ||
      !["socket", "offline", "pageshow", "probe", "restore", "frame"].includes(cause)) return;
  const report = { code, cause };
  if (traceIdValid(previous.connectionId)) report.connectionId = previous.connectionId;
  for (const key of ["closedAt", "ageMs"]) {
    if (Number.isSafeInteger(previous[key]) && previous[key] >= 0) report[key] = previous[key];
  }
  for (const key of ["hidden", "backgrounded", "networkChanged", "wasClean"]) {
    if (typeof previous[key] === "boolean") report[key] = previous[key];
  }
  return report;
}

function createMobilePeer(ws, options, budget) {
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
  let opening = 0;
  let closed = false;
  let firstPing = true;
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
    if (!validName(args.channel_id)) throw new Error("Invalid Lens channel.");
    const event = domain + ":" + args.channel_id;
    if (verb === "unsubscribe") return release(event);
    if (!subscriptions.has(event) || channels.has(event)) {
      throw new Error("Expected one active listener per Lens channel.");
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

  async function invoke(command, args, signal) {
    if (command === "nexus.voice_configure") throw new Error("Manage voice settings on desktop.");
    if (command === "nexus.voice_models") {
      // Legacy mobile builds need only selection metadata, not private routes.
      const { models } = await options.invoke("nexus.model_registry", {}, signal);
      return { models: models.map(({ name, type, enabled }) =>
        ({ name, type, keyRef: enabled ? null : "secret://disabled" })) };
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
    const sending = sendCommands.has(command);
    const trace = sending && type === "invoke" ? readTrace(message) : undefined;
    if (trace) peerLog(trace, "peer.receive");
    const result = envelope => {
      if (trace && !closed) peerLog(trace, envelope.__lensInvokeResult ? "peer.reply" : "peer.rejected");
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
        message: "Mobile send limit reached. Not sent; try again.",
      });
      return result({ __lensInvokeResult: false, message: "Mobile bridge is busy." });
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
            reject(new Error("Mobile read timed out before dispatch."));
          }, 20_000);
          waitingReads.push(resume);
        });
        if (closed) return;
      }
      if (!sending) {
        if (budget.count >= admission.globalRequests) {
          return result({ __lensInvokeResult: false, message: "Mobile bridge is busy." });
        }
        budget.count++;
        admitted = true;
      }
      if (read) inFlightReads.add(read);
      if (trace) peerLog(trace, "peer.invoke");
      const run = type === "desktop" ? desktop.invoke : (name, input) => invoke(name, input, read?.signal);
      result(await answerInvoke(run, command, args, options.timeoutMs));
    } catch (error) {
      result({ __lensInvokeResult: false, message: error?.message || "Lens request failed." });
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
      const voice = message.voice;
      if (!firstPing && traceIdValid(voice?.id) && voiceStages.has(voice.stage) && Number.isSafeInteger(voice.at)) {
        connectionLog("voice", { voiceId: voice.id, stage: voice.stage, clientAt: voice.at });
      }
      if (firstPing) {
        const previousClose = recoveryReport(message.previousClose);
        if (traceIdValid(message.connectionId)) {
          connectionId = message.connectionId;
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
        if (channels.has(event)) void release(event).catch(() => {});
      } else subscriptions.add(event);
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
    subscriptions.clear();
    for (const event of channels.keys()) void release(event).catch(() => {});
    desktop.close();
    for (const [attachId, domain] of attachments) detach(domain, attachId);
    attachments.clear();
  }
  ws.on("error", () => terminate("socket_error"));
  ws.once("close", close);
  return { publish, close };
}

module.exports = { createMobilePeer, MAX_FRAME };
