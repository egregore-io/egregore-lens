// One connection for the trusted host and subscribed windows. Only the host may
// submit durable board commands. Windows receive revocable, frame-bound grants.
function nexusWindows(connect, objects) {
  const scopes = new Map(), reads = new Set();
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
    for (const read of reads) if (read.sender === sender) read.controller.abort();
    const scope = scopes.get(sender);
    if (!scope) return;
    scopes.delete(sender);
    sender.removeListener("destroyed", scope.close);
    scope.controller.abort();
  }
  function revoke({ sender, senderFrame }) {
    if (senderFrame && sender.mainFrame === senderFrame) retire(sender);
  }
  function reset() {
    for (const read of reads) read.controller.abort();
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
  // Trusted main code supplies the typed read, never a method selected by the frame.
  async function readLocal({ sender, senderFrame: frame }, read) {
    const controller = new AbortController();
    const request = { sender, controller };
    const current = () => !controller.signal.aborted && !sender.isDestroyed() && !!frame && sender.mainFrame === frame;
    if (!current()) throw new Error("Inactive window");
    const close = () => controller.abort();
    reads.add(request);
    sender.once("destroyed", close);
    try {
      const binding = await hostBinding();
      if (!current()) throw new Error("Inactive window");
      const answer = await read({ ...binding, signal: controller.signal, current });
      if (!current()) throw new Error("Local Nexus scope changed");
      return answer;
    } finally {
      reads.delete(request);
      sender.removeListener("destroyed", close);
      controller.abort();
    }
  }
  async function grant({ sender, senderFrame: frame }, boot, current) {
    if (!boot || !frame || frame !== sender.mainFrame || !current()) return;
    if (scopes.has(sender)) retire(sender);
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
    let launch;
    const roster = scope.rows.get("Agent");
    const authorize = call => {
      if (!current() || call.mode !== "query") return false;
      if (call.method === "live.command" && roster !== scope.rows.get("Agent")) return false;
      let bound = false;
      const lookup = (kind, id) => {
        const row = kind === "Program" && launch?.kind === id && scope.hasRoster ? launch : scope.rows.get(kind)?.get(id);
        if (row) bound = true;
        return row;
      };
      return sdk.permits(call, { capabilities: scope.nexus.capabilities, lookup }) &&
        (call.method !== "live.command" || bound);
    };
    try {
      const decode = data => JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(data));
      const call = decode(bytes);
      if (call.method === "live.command" && call.params?.method === sdk.Agent.startMethod) {
        // This launch has no existing agent. Check its program in the host and
        // keep the resulting permission private to this single signed request.
        if (!scope.nexus.nodeId || !scope.hasRoster) return "not_reached";
        const programs = await sdk.Program.list({ ...scope.nexus, current, signal: scope.controller.signal });
        if (!current()) return "not_reached";
        if (programs.state === "refused") return { reason: programs.reason };
        if (programs.state !== "done") return "not_reached";
        const matches = programs.value.harnesses.filter(item => item.kind === call.params.params?.kind);
        if (matches.length !== 1) return "not_reached";
        launch = matches[0];
      }
      if (!authorize(call)) return "not_reached";
      const kind = call.method === sdk.Agent.roster ? "Agent" :
        sdk.Question && call.method === sdk.Question.pendingMethod ? "Question" : undefined;
      const rows = new Map();
      if (kind === "Agent") {
        scope.hasRoster = false;
        scope.rows.delete("AgentSession");
      }
      if (kind) scope.rows.set(kind, rows);
      const reply = await scope.nexus.transport.write(bytes, { signal: scope.controller.signal,
        current, authorize, operator: call.method !== "live.command" });
      if (!current()) return "unknown";
      if (kind) {
        if (scope.rows.get(kind) !== rows) return "unknown";
        const value = decode(reply);
        const agents = kind === "Agent";
        if (agents && value.nodeId !== scope.nexus.nodeId) return "unknown";
        const list = agents ? sdk.Agent.decodeRoster(value).agents : sdk.Question.decodePending(value).items;
        const verified = new Map(), sessions = new Map();
        for (const row of list) {
          const id = agents ? row.agentId : row.requestId;
          if (verified.has(id) || (!agents && call.params.sessionId && row.sessionId !== call.params.sessionId))
            return "unknown";
          if (agents && (row.computer === "linked" || row.node || row.remoteName || row.kind === "human")) continue;
          if (agents && row.sessionId) {
            if (sessions.has(row.sessionId)) return "unknown";
            sessions.set(row.sessionId, row);
          }
          verified.set(id, row);
        }
        // A fresh local daemon can have no node ID. Its roster is read-only.
        if (scope.nexus.nodeId) {
          scope.rows.set(kind, verified);
          if (agents) {
            scope.hasRoster = true;
            scope.rows.set("AgentSession", sessions);
          }
        }
      }
      return reply;
    } catch (error) {
      return error?.state === "not_reached" ? "not_reached" :
        error?.state === "refused" && current() ? { reason: error.message } : "unknown";
    }
  }
  return { grant, hostBinding, readLocal, retire, revoke, reset, dispatch };
}
module.exports = { nexusWindows };
