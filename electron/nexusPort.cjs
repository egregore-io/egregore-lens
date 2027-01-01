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
      generation: require("node:crypto").randomUUID(), rows: new Map(), pendingTokens: new Map(),
      inflightListReads: new Map() };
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
  function ensureKindMap(scope, kind) {
    let map = scope.rows.get(kind);
    if (!map) {
      map = new Map();
      scope.rows.set(kind, map);
    }
    return map;
  }
  function ensureTokenMap(scope, kind) {
    let map = scope.pendingTokens.get(kind);
    if (!map) {
      map = new Map();
      scope.pendingTokens.set(kind, map);
    }
    return map;
  }
  function clearJobSourcesForAgent(scope, agentId) {
    const map = scope.rows.get("JobSource");
    if (!map) return;
    const prefix = `${agentId}\0`;
    for (const key of [...map.keys()]) {
      if (key.startsWith(prefix)) map.delete(key);
    }
  }
  function clearJobSourcesForSource(scope, source) {
    const map = scope.rows.get("JobSource");
    if (!map) return;
    for (const [key, row] of [...map.entries()]) {
      if (row?.source === source) map.delete(key);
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
    const globalToolRights = scope.rows.get("ToolRightGlobal");
    const authorize = call => {
      if (!current()) return false;
      if (call.mode === "command") {
        if (!scope.nexus.nodeId || !sdk.permitsToolRight || !sdk.ToolRight) return false;
        if (call.kind === sdk.ToolRight.setGlobalMethod) {
          if (globalToolRights !== scope.rows.get("ToolRightGlobal")) return false;
        } else if (roster !== scope.rows.get("Agent")) {
          return false;
        }
        let bound = false;
        const lookup = (kind, id) => {
          const row = scope.rows.get(kind)?.get(id);
          if (row) bound = true;
          return row;
        };
        return sdk.permitsToolRight(call, { capabilities: scope.nexus.capabilities, lookup }) && bound;
      }
      if (call.mode !== "query") return false;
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
    let finishShared = value => value;
    let sharedList = null;
    let listKind = null;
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
      const Account = sdk.Account;
      const ScheduledJob = sdk.ScheduledJob;
      const ToolRight = sdk.ToolRight;
      const method = call.mode === "query" ? call.method : null;
      listKind = method && Account?.decodeList && method === Account.listMethod
        ? "AccountList"
        : method && ScheduledJob?.decodeList && method === ScheduledJob.listMethod
          ? "ScheduledJobList"
          : null;
      if (listKind) {
        const inFlight = scope.inflightListReads.get(listKind);
        if (inFlight) {
          const reply = await inFlight;
          return current() ? reply : "unknown";
        }
        let resolveShared;
        sharedList = new Promise(resolve => { resolveShared = resolve; });
        scope.inflightListReads.set(listKind, sharedList);
        finishShared = value => { resolveShared(value); return value; };
      }
      const region = await (async () => {
      let tracking = null;
      if (method === sdk.Agent.roster) {
        const rows = new Map();
        scope.hasRoster = false;
        scope.rows.delete("AgentSession");
        scope.rows.set("Agent", rows);
        tracking = { kind: "Agent", rows };
      } else if (sdk.Question && method === sdk.Question.pendingMethod) {
        const rows = new Map();
        scope.rows.set("Question", rows);
        tracking = { kind: "Question", rows };
      } else if (ToolRight?.decodeGlobal && method === ToolRight.globalMethod) {
        const rows = new Map();
        scope.rows.set("ToolRightGlobal", rows);
        tracking = { kind: "ToolRightGlobal", rows };
      } else if (Account?.decodeList && method === Account.listMethod) {
        const rows = new Map();
        scope.rows.set("Account", rows);
        scope.rows.delete("AccountRemoval");
        scope.pendingTokens.delete("AccountRemoval");
        scope.pendingTokens.delete("AccountGet");
        const listToken = Symbol();
        scope.pendingTokens.set("AccountList", listToken);
        tracking = { kind: "AccountList", rows, listToken };
      } else if (Account?.decodeGet && method === Account.getMethod) {
        const expectedMap = ensureKindMap(scope, "Account");
        const id = call.params.id.trim();
        expectedMap.delete(id);
        scope.rows.get("AccountRemoval")?.delete(id);
        scope.pendingTokens.get("AccountRemoval")?.delete(id);
        scope.pendingTokens.delete("AccountList");
        scope.inflightListReads?.delete("AccountList");
        const token = Symbol();
        ensureTokenMap(scope, "AccountGet").set(id, token);
        tracking = { kind: "AccountGet", expectedMap, id, token };
      } else if (Account?.decodeRemoval && method === Account.removalMethod) {
        const id = call.params.id.trim();
        const removalMap = ensureKindMap(scope, "AccountRemoval");
        removalMap.delete(id);
        const token = Symbol();
        const tokens = ensureTokenMap(scope, "AccountRemoval");
        tokens.set(id, token);
        tracking = { kind: "AccountRemoval", removalMap, tokens, id, token };
      } else if (Account?.decodeLoginHarnesses && method === Account.loginHarnessesMethod) {
        const rows = new Map();
        scope.rows.set("LoginHarness", rows);
        tracking = { kind: "LoginHarness", rows };
      } else if (ScheduledJob?.decodeList && method === ScheduledJob.listMethod) {
        const rows = new Map();
        scope.rows.set("ScheduledJob", rows);
        scope.pendingTokens.delete("ScheduledJobGet");
        const listToken = Symbol();
        scope.pendingTokens.set("ScheduledJobList", listToken);
        tracking = { kind: "ScheduledJobList", rows, listToken };
      } else if (ScheduledJob?.decodeGet && method === ScheduledJob.getMethod) {
        const expectedMap = ensureKindMap(scope, "ScheduledJob");
        const id = call.params.id.trim();
        expectedMap.delete(id);
        scope.pendingTokens.delete("ScheduledJobList");
        scope.inflightListReads?.delete("ScheduledJobList");
        const token = Symbol();
        ensureTokenMap(scope, "ScheduledJobGet").set(id, token);
        tracking = { kind: "ScheduledJobGet", expectedMap, id, token };
      } else if (ScheduledJob?.decodeForAgent && method === ScheduledJob.forAgentMethod) {
        const agentId = call.params.agentId.trim();
        clearJobSourcesForAgent(scope, agentId);
        const token = Symbol();
        const tokens = ensureTokenMap(scope, "JobSource");
        tokens.set(agentId, token);
        tracking = { kind: "JobSource", tokens, agentId, token };
      }

      const reply = await scope.nexus.transport.write(bytes, { signal: scope.controller.signal,
        current, authorize, operator: method !== "live.command" });
      if (!current()) return "unknown";

      if (tracking) {
        const value = decode(reply);
        if (tracking.kind === "Agent" || tracking.kind === "Question") {
          const agents = tracking.kind === "Agent";
          // Of two agent lists read at once only the later one stands for permissions; both are answers.
          const latest = scope.rows.get(tracking.kind) === tracking.rows;
          if (!latest && !agents) return "unknown";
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
          if (latest && scope.nexus.nodeId) {
            scope.rows.set(tracking.kind, verified);
            if (agents) {
              scope.hasRoster = true;
              scope.rows.set("AgentSession", sessions);
            }
          }
        } else if (tracking.kind === "ToolRightGlobal") {
          if (scope.rows.get("ToolRightGlobal") !== tracking.rows) return "unknown";
          const snap = ToolRight.decodeGlobal(value);
          const verified = new Map();
          for (const target of ToolRight.globalTargets(snap)) {
            if (verified.has(target)) return "unknown";
            verified.set(target, { target });
          }
          if (scope.nexus.nodeId) scope.rows.set("ToolRightGlobal", verified);
        } else if (tracking.kind === "AccountList") {
          if (
            scope.rows.get("Account") !== tracking.rows ||
            scope.pendingTokens.get("AccountList") !== tracking.listToken
          ) {
            return "unknown";
          }
          const list = Account.decodeList(value).accounts;
          const verified = new Map();
          for (const row of list) {
            if (verified.has(row.id)) return "unknown";
            verified.set(row.id, row);
          }
          if (scope.nexus.nodeId) scope.rows.set("Account", verified);
        } else if (tracking.kind === "AccountGet") {
          if (
            scope.rows.get("Account") !== tracking.expectedMap ||
            scope.pendingTokens.get("AccountGet")?.get(tracking.id) !== tracking.token
          ) {
            return "unknown";
          }
          const row = Account.decodeGet(value, tracking.id);
          if (scope.nexus.nodeId) tracking.expectedMap.set(row.id, row);
        } else if (tracking.kind === "AccountRemoval") {
          if (
            scope.rows.get("AccountRemoval") !== tracking.removalMap ||
            scope.pendingTokens.get("AccountRemoval")?.get(tracking.id) !== tracking.token
          ) {
            return "unknown";
          }
          const plan = Account.decodeRemoval(value);
          if (scope.nexus.nodeId) {
            tracking.removalMap.set(tracking.id, { id: tracking.id, revision: plan.revision });
          }
        } else if (tracking.kind === "LoginHarness") {
          if (scope.rows.get("LoginHarness") !== tracking.rows) return "unknown";
          const list = Account.decodeLoginHarnesses(value);
          const verified = new Map();
          for (const entry of list) {
            if (verified.has(entry.harness)) return "unknown";
            verified.set(entry.harness, entry);
          }
          if (scope.nexus.nodeId) scope.rows.set("LoginHarness", verified);
        } else if (tracking.kind === "ScheduledJobList") {
          if (
            scope.rows.get("ScheduledJob") !== tracking.rows ||
            scope.pendingTokens.get("ScheduledJobList") !== tracking.listToken
          ) {
            return "unknown";
          }
          const list = ScheduledJob.decodeList(value);
          const verified = new Map();
          for (const row of list) {
            if (verified.has(row.id)) return "unknown";
            verified.set(row.id, row);
          }
          if (scope.nexus.nodeId) scope.rows.set("ScheduledJob", verified);
        } else if (tracking.kind === "ScheduledJobGet") {
          if (
            scope.rows.get("ScheduledJob") !== tracking.expectedMap ||
            scope.pendingTokens.get("ScheduledJobGet")?.get(tracking.id) !== tracking.token
          ) {
            return "unknown";
          }
          const row = ScheduledJob.decodeGet(value, tracking.id);
          if (scope.nexus.nodeId) tracking.expectedMap.set(row.id, row);
        } else if (tracking.kind === "JobSource") {
          if (scope.pendingTokens.get("JobSource")?.get(tracking.agentId) !== tracking.token) {
            return "unknown";
          }
          const res = ScheduledJob.decodeForAgent(value, tracking.agentId);
          const verified = [];
          const seen = new Set();
          for (const item of res.items) {
            if (seen.has(item.source)) return "unknown";
            seen.add(item.source);
            verified.push(item.source);
          }
          if (scope.nexus.nodeId) {
            const map = ensureKindMap(scope, "JobSource");
            clearJobSourcesForAgent(scope, tracking.agentId);
            for (const source of verified) {
              map.set(`${tracking.agentId}\0${source}`, {
                agentId: tracking.agentId,
                source,
              });
            }
          }
        }
      } else if (method === "live.command") {
        const innerMethod = call.params.method;
        const innerParams = call.params.params;
        if (Account?.decodeLoginSnapshot && innerMethod === Account.loginStartMethod) {
          const value = decode(reply);
          if (value?.callId !== call.params.callId) return "unknown";
          if (value?.ok === true && value?.status === "done") {
            const expectedHarness = Account.canonicalHarness?.(innerParams.harness) ?? undefined;
            const snap = Account.decodeLoginSnapshot(value.result, {
              harness: expectedHarness,
              accountId: innerParams.accountId,
            });
            if (scope.nexus.nodeId) {
              ensureKindMap(scope, "AccountLogin").set(snap.loginId, { loginId: snap.loginId });
            }
          }
        } else if (Account && innerMethod === Account.removeMethod) {
          const value = decode(reply);
          if (value?.callId === call.params.callId && value?.ok === true && value?.status === "done" && value?.result?.removed === true) {
            const prevAccounts = scope.rows.get("Account");
            if (prevAccounts) {
              const nextAccounts = new Map(prevAccounts);
              nextAccounts.delete(innerParams.id);
              scope.rows.set("Account", nextAccounts);
            }
            scope.rows.get("AccountRemoval")?.delete(innerParams.id);
            scope.pendingTokens.get("AccountRemoval")?.delete(innerParams.id);
            scope.pendingTokens.get("AccountGet")?.delete(innerParams.id);
            scope.pendingTokens.delete("AccountList");
            scope.inflightListReads?.delete("AccountList");
          }
        } else if (Account && innerMethod === Account.loginCancelMethod) {
          const value = decode(reply);
          if (value?.callId === call.params.callId && value?.ok === true && value?.status === "done") {
            scope.rows.get("AccountLogin")?.delete(innerParams.loginId);
          }
        } else if (ScheduledJob && innerMethod === ScheduledJob.deleteMethod) {
          const value = decode(reply);
          if (value?.callId === call.params.callId && value?.ok === true && value?.status === "done" && value?.result?.deleted === true) {
            const prevJobs = scope.rows.get("ScheduledJob");
            if (prevJobs) {
              const nextJobs = new Map(prevJobs);
              nextJobs.delete(innerParams.id);
              scope.rows.set("ScheduledJob", nextJobs);
            }
            scope.pendingTokens.get("ScheduledJobGet")?.delete(innerParams.id);
            scope.pendingTokens.delete("ScheduledJobList");
            scope.inflightListReads?.delete("ScheduledJobList");
            clearJobSourcesForSource(scope, innerParams.id);
            scope.pendingTokens.delete("JobSource");
          }
        }
      }
      return reply;
      })();
      if (sharedList && scope.inflightListReads.get(listKind) === sharedList) {
        scope.inflightListReads.delete(listKind);
      }
      return finishShared(region);
    } catch (error) {
      if (sharedList && scope.inflightListReads.get(listKind) === sharedList) {
        scope.inflightListReads.delete(listKind);
      }
      return finishShared(error?.state === "not_reached" ? "not_reached" :
        error?.state === "refused" && current() ? { reason: error.message } : "unknown");
    }
  }
  return { grant, hostBinding, readLocal, retire, revoke, reset, dispatch };
}
module.exports = { nexusWindows };
