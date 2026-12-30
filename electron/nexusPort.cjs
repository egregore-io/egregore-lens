// One connection for the trusted host and subscribed windows. Only the host may
// submit durable board commands. Windows receive revocable, frame-bound grants.
function nexusWindows(connect, objects) {
  const scopes = new Map();
  let connection;
  function session() {
    if (!connection) {
      const controller = new AbortController();
      const selected = { controller, ready: connect() };
      connection = selected;
      selected.ready.catch(() => { if (connection === selected) reset(); });
    }
    return connection;
  }
  function retire(sender) {
    const scope = scopes.get(sender);
    if (!scope) return;
    scopes.delete(sender);
    sender.removeListener("destroyed", scope.close);
    scope.controller.abort();
  }
  function revoke({ sender, senderFrame }) {
    if (scopes.get(sender)?.frame === senderFrame) retire(sender);
  }
  function reset() {
    for (const sender of scopes.keys()) retire(sender);
    connection?.controller.abort();
    connection = undefined;
  }
  async function hostBinding() {
    const selected = session();
    const nexus = await selected.ready;
    const signal = selected.controller.signal;
    if (signal.aborted) throw new Error("Local Nexus changed");
    return { ...nexus, signal, current: () => !signal.aborted,
      observe() { throw new Error("Deferred commands are unavailable."); } };
  }
  async function grant({ sender, senderFrame: frame }, boot, current) {
    if (!boot || !frame || frame !== sender.mainFrame || !current()) return;
    retire(sender);
    const scope = { frame, controller: new AbortController(), close: () => retire(sender),
      generation: require("node:crypto").randomUUID(), rows: new Map() };
    scopes.set(sender, scope);
    sender.once("destroyed", scope.close);
    try {
      const nexus = await session().ready;
      if (scopes.get(sender) !== scope) return;
      if (!current() || nexus.daemonBootId !== boot || sender.isDestroyed() || sender.mainFrame !== frame)
        return retire(sender);
      scope.nexus = nexus;
      return { generation: scope.generation, daemonBootId: boot, nodeId: nexus.nodeId, capabilities: nexus.capabilities };
    } catch {
      if (scopes.get(sender) === scope) retire(sender);
    }
  }
  async function dispatch({ sender, senderFrame: frame }, generation, bytes) {
    const scope = scopes.get(sender);
    const current = () => !!scope?.nexus && scope === scopes.get(sender) && scope.frame === frame &&
      scope.generation === generation && !sender.isDestroyed() && sender.mainFrame === frame;
    if (!current() || !(bytes instanceof Uint8Array) || bytes.length > 65536) return "not_reached";
    const sdk = objects();
    const authorize = call => {
      if (!current() || call.mode !== "query") return false;
      let bound = false;
      const lookup = (kind, id) => {
        const row = scope.rows.get(kind)?.get(id);
        if (row) bound = true;
        return row;
      };
      return sdk.permits(call, { capabilities: scope.nexus.capabilities, lookup }) &&
        (call.method !== "live.command" || bound);
    };
    try {
      const decode = data => JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(data));
      const call = decode(bytes);
      if (!authorize(call)) return "not_reached";
      const kind = call.method === sdk.Agent.roster ? "Agent" :
        sdk.Question && call.method === sdk.Question.pendingMethod ? "Question" : undefined;
      const rows = new Map();
      if (kind) scope.rows.set(kind, rows);
      const reply = await scope.nexus.transport.write(bytes, { signal: scope.controller.signal,
        current, authorize, operator: call.method !== "live.command" });
      if (!current()) return "unknown";
      if (kind) {
        if (scope.rows.get(kind) !== rows) return "unknown";
        const value = decode(reply);
        const agents = kind === "Agent";
        if (agents && (!scope.nexus.nodeId || value.nodeId !== scope.nexus.nodeId)) return "unknown";
        const list = agents ? sdk.Agent.decodeRoster(value).agents : sdk.Question.decodePending(value).items;
        const verified = new Map();
        for (const row of list) {
          const id = agents ? row.agentId : row.requestId;
          if (verified.has(id) || (!agents && call.params.sessionId && row.sessionId !== call.params.sessionId))
            return "unknown";
          verified.set(id, row);
        }
        scope.rows.set(kind, verified);
      }
      return reply;
    } catch (error) {
      return error?.state === "not_reached" ? "not_reached" :
        error?.state === "refused" && current() ? { reason: error.message } : "unknown";
    }
  }
  return { grant, hostBinding, retire, revoke, reset, dispatch };
}
module.exports = { nexusWindows };
