"use strict";

const { answerInvoke } = require("./invokeErrors.cjs");
const { createMobileDesktop } = require("./mobileDesktop.cjs");
const { randomUUID } = require("node:crypto");

const MAX_FRAME = 32 * 1024 * 1024;
const validName = value => typeof value === "string" && value.length > 0 && value.length <= 256;

function createMobilePeer(ws, options, budget) {
  const subscriptions = new Set();
  const channels = new Map();
  const routes = new Map();
  let cleanup = Promise.resolve();
  const pending = new Set();
  const attachments = new Map();
  const desktop = createMobileDesktop(options, publish);
  let opening = 0;
  let closed = false;

  function send(message) {
    if (closed || ws.readyState !== ws.OPEN) return;
    try {
      const data = JSON.stringify(message);
      if (ws.bufferedAmount + Buffer.byteLength(data) > MAX_FRAME) return ws.terminate();
      ws.send(data);
    } catch {
      ws.terminate();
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

  async function invoke(command, args) {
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
    return options.invoke(command, args);
  }

  async function dispatch({ type, id, command, args }, bytes) {
    const result = envelope => send({ type: "result", id, envelope });
    if (budget.count >= 48 || budget.bytes + bytes > 2 * MAX_FRAME) {
      return result({ __lensInvokeResult: false, message: "Mobile bridge is busy." });
    }
    pending.add(id);
    budget.count++;
    budget.bytes += bytes;
    try {
      result(await answerInvoke(type === "desktop" ? desktop.invoke : invoke, command, args, options.timeoutMs));
    } catch (error) {
      result({ __lensInvokeResult: false, message: error?.message || "Lens request failed." });
    } finally {
      pending.delete(id);
      budget.count--;
      budget.bytes -= bytes;
    }
  }

  ws.on("message", (data, binary) => {
    if (closed || ws.readyState !== ws.OPEN) return;
    const refuse = () => ws.close(1008, "Invalid Lens frame");
    if (binary) return refuse();
    let message;
    try { message = JSON.parse(data); } catch { return refuse(); }
    const { type, id, event, command, args } = message ?? {};
    if (type === "ping") return send({ type: "pong" });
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

  function close() {
    if (closed) return;
    closed = true;
    subscriptions.clear();
    for (const event of channels.keys()) void release(event).catch(() => {});
    desktop.close();
    for (const [attachId, domain] of attachments) detach(domain, attachId);
    attachments.clear();
  }
  ws.on("error", () => ws.terminate());
  ws.once("close", close);
  return { publish, close };
}

module.exports = { createMobilePeer, MAX_FRAME };
