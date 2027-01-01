// Host-side controller for unified live log settings over the authorized local Nexus daemon IPC.
// Never routes local.logs.* through PythonBridge; propagates daemon refusals explicitly.
"use strict";

function isMethodNotFoundError(err) {
  if (!err || typeof err !== "object") return false;
  const code = Number(err.code);
  const msg = String(err.message || "");
  return code === -32601 || /unknown local bridge method|method not found/i.test(msg);
}

function createLogSettingsHost({
  nexusHome,
  load,
  logModeController,
  timeoutMs = 5_000,
} = {}) {
  function resolveHome() {
    const h = typeof nexusHome === "function" ? nexusHome() : nexusHome;
    return typeof h === "string" && h.trim() ? h.trim() : null;
  }

  async function callDaemon(method, params = {}) {
    const home = resolveHome();
    if (!home) {
      throw new Error("Local Nexus home is not available yet.");
    }
    const bundle = load();
    if (typeof bundle?.askNexus !== "function" || typeof bundle?.nexusEndpoint !== "function") {
      throw new Error("Local Nexus IPC client is unavailable.");
    }
    const endpoint = await bundle.nexusEndpoint(home);
    const answer = await bundle.askNexus(
      endpoint,
      { mode: "query", method, params },
      undefined,
      timeoutMs,
    );
    if (answer && answer.error) {
      const err = new Error(String(answer.error.message || `Nexus refused ${method}`));
      err.code = Number(answer.error.code);
      throw err;
    }
    return answer ? answer.result : undefined;
  }

  let revision = 0;
  function applyModeSnapshot(remote) {
    if (remote && (remote.mode === "errors" || remote.mode === "everything")) {
      revision++;
      logModeController.setMode(remote.mode, remote.source === "saved" ? "saved" : "channel");
      return true;
    }
    return false;
  }

  async function get() {
    try {
      const atRead = revision;
      let remote = await callDaemon("local.logs.settings.get", {});
      // A push or a successful setting change can overtake a slow startup read.
      if (atRead !== revision) remote = { ...remote, ...logModeController.getState() };
      if (remote && applyModeSnapshot(remote)) {
        const archive = remote.archive && typeof remote.archive === "object" ? remote.archive : null;
        return {
          ...remote,
          archiveRunSupported: archive ? archive.runSupported === true : false,
          reachable: true,
        };
      }
      return {
        ...logModeController.getState(),
        archiveRunSupported: false,
        reachable: false,
        error: "Nexus returned an unexpected log setting.",
      };
    } catch (err) {
      return {
        ...logModeController.getState(),
        archiveRunSupported: false,
        reachable: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async function set(reqBody) {
    const remote = await callDaemon("local.logs.settings.set", reqBody);
    applyModeSnapshot(remote);
    if (remote && typeof remote === "object") {
      const archive = remote.archive && typeof remote.archive === "object" ? remote.archive : null;
      return {
        ...remote,
        archiveRunSupported: archive ? archive.runSupported === true : false,
      };
    }
    return remote;
  }

  async function runArchive() {
    try {
      return await callDaemon("local.logs.archive.run", {});
    } catch (err) {
      if (isMethodNotFoundError(err)) {
        const unsupported = new Error("Log archiving is not available in this version of Nexus yet.");
        unsupported.code = "UNSUPPORTED";
        throw unsupported;
      }
      throw err;
    }
  }

  async function syncFromDaemon() {
    const snap = await get();
    return snap;
  }

  function handleChangedEvent(data) {
    const payload = data && typeof data === "object" ? (data.data && typeof data.data === "object" ? data.data : data) : null;
    if (!payload) return false;
    return applyModeSnapshot(payload);
  }

  return {
    get,
    set,
    runArchive,
    syncFromDaemon,
    handleChangedEvent,
  };
}

module.exports = {
  createLogSettingsHost,
  isMethodNotFoundError,
};
