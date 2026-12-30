// Only snapshots returned by the local bridge can grant a window access.
function nexusWindows(connect, permits, expiry = 30000) {
  const windows = new Map(), pending = new Map();
  let connection;
  function retire(sender) {
    const scope = windows.get(sender);
    if (scope) sender.removeListener("destroyed", scope.close);
    scope?.controller.abort();
    windows.delete(sender);
    for (const [id, owner] of pending) if (owner.sender === sender) { clearTimeout(owner.timer); pending.delete(id); }
  }
  function reset() {
    for (const sender of windows.keys()) retire(sender);
    connection = undefined;
  }
  async function grant({ sender, senderFrame }, boot, threads, current = () => true) {
    if (!boot || !senderFrame || senderFrame !== sender.mainFrame || (threads !== null && !Array.isArray(threads))) return;
    const selected = connection ??= connect();
    let nexus;
    try { nexus = await selected; }
    catch { if (connection === selected) connection = undefined; return; }
    if (!current() || selected !== connection || nexus.daemonBootId !== boot || sender.isDestroyed() ||
        sender.mainFrame !== senderFrame) return;
    let scope = windows.get(sender);
    if (scope?.frame !== senderFrame) {
      retire(sender);
      const controller = new AbortController();
      scope = { frame: senderFrame, boot, nexus, controller, generation: require("node:crypto").randomUUID() };
      windows.set(sender, scope);
      scope.close = () => retire(sender);
      sender.once("destroyed", scope.close);
    }
    if (threads) scope.threads = new Map(threads.filter(t => t?.threadId).map(t => [t.threadId, t]));
    return { generation: scope.generation, daemonBootId: boot, nodeId: nexus.nodeId, capabilities: nexus.capabilities };
  }
  function forget({ sender, senderFrame }, generation, callId) {
    const owner = pending.get(callId);
    if (!owner || owner.sender !== sender || owner.frame !== senderFrame || owner.generation !== generation) return;
    clearTimeout(owner.timer);
    pending.delete(callId);
  }
  function completion({ event, data: frame }) {
    if (event !== "command.done" && event !== "command.refused") return false;
    const data = frame?.data;
    const owner = pending.get(data?.callId);
    if (owner && owner.boot === data.generation && owner.target === data.target) {
      clearTimeout(owner.timer);
      pending.delete(data.callId);
      if (!owner.sender.isDestroyed() && owner.sender.mainFrame === owner.frame)
        owner.frame.send("lens:nexus-result", owner.generation, { ...data, event });
    }
    return true;
  }
  async function dispatch({ sender, senderFrame: frame }, generation, bytes) {
    const scope = windows.get(sender);
    const current = () => scope && scope === windows.get(sender) && scope.frame === frame &&
      scope.generation === generation && !sender.isDestroyed() && sender.mainFrame === frame;
    if (!current() || !(bytes instanceof Uint8Array) || bytes.length > 65536) return "not_reached";
    let owner;
    function authorize(call) {
      let target;
      if (!current() || !permits(call, { capabilities: scope.nexus.capabilities, lookup(kind, id) {
        target = id;
        return kind === "Thread" ? scope.threads?.get(id) : undefined;
      } })) return false;
      if (!target) return true;
      const { callId } = call.params;
      if (owner) return pending.get(callId) === owner && target === owner.target;
      if (pending.has(callId)) return false;
      owner = { sender, frame, generation, target, callId, boot: scope.boot };
      pending.set(callId, owner);
      return true;
    }
    try {
      // The SDK checks the full envelope before each write. The window never chooses the caller.
      const operator = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)).method !== "live.command";
      const reply = await scope.nexus.transport.write(bytes, { signal: scope.controller.signal, current, authorize, operator });
      if (owner && pending.get(owner.callId) === owner) {
        if (JSON.parse(new TextDecoder().decode(reply)).accepted === true)
          owner.timer = setTimeout(() => pending.delete(owner.callId), expiry).unref();
        else pending.delete(owner.callId);
      }
      return current() ? reply : "unknown";
    } catch (error) {
      if (owner && pending.get(owner.callId) === owner) pending.delete(owner.callId);
      return error?.state === "not_reached" ? "not_reached" :
        error?.state === "refused" && current() ? { reason: error.message } : "unknown";
    }
  }
  return { grant, retire, reset, forget, completion, dispatch };
}
module.exports = { nexusWindows };
