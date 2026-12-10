"use strict";

// T-969: the actual preload adapter over main's actual lens:invoke answer
// (invokeErrors.cjs answerInvoke + the Python-response mapping). Only the
// Electron seam itself (contextBridge / ipcRenderer) is stubbed.

const assert = require("node:assert/strict");
const Module = require("node:module");
const test = require("node:test");
const { answerInvoke, errorFromBridgeResponse } = require("./invokeErrors.cjs");

/** The Python bridge's outcome for one request, as main receives it. */
function pythonBridge(outcomes) {
  return async (command) => {
    const outcome = outcomes[command];
    if (outcome.ok) return outcome.result;
    if (outcome.lost) {
      throw Object.assign(new Error(`${command} timed out after 35000ms`), {
        code: "BACKEND_TIMEOUT",
        label: command,
        timeoutMs: 35_000,
      });
    }
    throw errorFromBridgeResponse({
      type: "response",
      id: 1,
      ok: false,
      error: `${command}: ${outcome.error}`,
      ...(outcome.code ? { code: outcome.code } : {}),
    });
  };
}

function loadPreload(outcomes) {
  let exposed = null;
  const invoke = pythonBridge(outcomes);
  const electron = {
    contextBridge: { exposeInMainWorld: (_key, api) => { exposed = api; } },
    ipcRenderer: {
      setMaxListeners() {},
      // ipcMain.handle("lens:invoke"): main's own answer.
      invoke: (_channel, command, args) => answerInvoke(invoke, command, args, 35_000),
      on() {},
      removeListener() {},
    },
    webUtils: { getPathForFile: () => "" },
  };
  const load = Module._load;
  Module._load = function (request, ...rest) {
    if (request === "electron") return electron;
    return load.call(this, request, ...rest);
  };
  try {
    delete require.cache[require.resolve("./preload.cjs")];
    require("./preload.cjs");
  } finally {
    Module._load = load;
  }
  return exposed;
}

const OUTCOMES = {
  "sessions.list": { ok: true, result: { sessions: [] } },
  "sessions.send_message": { ok: false, error: "a turn is already in flight", code: "not_admitted" },
  "sessions.inject_message": { ok: false, error: "no live session to inject into", code: "not_admitted" },
  "sessions.get_context": { ok: false, error: "lens.not_admitted: ordinary failure" },
  "sessions.continue_session": { lost: true },
};

test("plain invoke fulfils only real results", async () => {
  const api = loadPreload(OUTCOMES);
  assert.deepEqual(await api.invoke("sessions.list", {}), { sessions: [] });
});

test("plain invoke rejects a typed refusal on both send routes; it never fulfils a failure envelope", async () => {
  const api = loadPreload(OUTCOMES);
  for (const command of ["sessions.send_message", "sessions.inject_message"]) {
    await assert.rejects(api.invoke(command, {}), (error) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, new RegExp(command.replace(".", "\\.")));
      return true;
    });
  }
});

test("plain invoke rejects a timeout and an ordinary failure", async () => {
  const api = loadPreload(OUTCOMES);
  await assert.rejects(api.invoke("sessions.continue_session", {}), /timed out/);
  await assert.rejects(api.invoke("sessions.get_context", {}), /ordinary failure/);
});

test("invokeEnvelope keeps the typed envelope for the renderer to type", async () => {
  const api = loadPreload(OUTCOMES);
  const refusal = await api.invokeEnvelope("sessions.send_message", {});
  assert.equal(refusal.__lensInvokeResult, false);
  assert.equal(refusal.code, "NOT_ADMITTED");
  const timeout = await api.invokeEnvelope("sessions.continue_session", {});
  assert.equal(timeout.code, "BACKEND_TIMEOUT");
  await assert.rejects(api.invokeEnvelope("sessions.get_context", {}), /ordinary failure/);
});
