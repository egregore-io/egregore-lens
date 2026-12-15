"use strict";

// T-969: typed errors across the Python bridge → main → renderer seam.
//
// The Python bridge answers each invoke with {id, ok, error, code?}. `code` is
// set only from an exception TYPE (SendNotAdmittedError → "not_admitted"),
// never from text. Main keeps it on the Error that rejects exactly that
// request id, and the lens:invoke handler returns it to the renderer in the
// invoke envelope as its own field, so the renderer never reads a refusal out
// of an error message.

const BACKEND_TIMEOUT_CODE = "BACKEND_TIMEOUT";
const NOT_ADMITTED_CODE = "NOT_ADMITTED";
const BRIDGE_CODES = { not_admitted: NOT_ADMITTED_CODE };

/** The Error for one failed bridge response, typed only by its `code` field. */
function errorFromBridgeResponse(message) {
  const error = new Error((message && message.error) || "Python bridge error");
  const code =
    message && typeof message.code === "string"
      ? BRIDGE_CODES[message.code]
      : undefined;
  if (code) error.code = code;
  return error;
}

/** The renderer envelope for a typed failure, or null for an untyped one. */
function invokeErrorEnvelope(error, command, defaultTimeoutMs) {
  if (error && error.code === BACKEND_TIMEOUT_CODE) {
    return {
      __lensInvokeResult: false,
      code: BACKEND_TIMEOUT_CODE,
      label: error.label || command || "Python bridge invoke",
      timeoutMs: typeof error.timeoutMs === "number" ? error.timeoutMs : defaultTimeoutMs,
      message: error.message || `${command || "Python bridge invoke"} timed out`,
    };
  }
  if (error && error.code === NOT_ADMITTED_CODE) {
    return {
      __lensInvokeResult: false,
      code: NOT_ADMITTED_CODE,
      label: command || "Python bridge invoke",
      message: error.message || `${command || "Python bridge invoke"} was not admitted`,
    };
  }
  return null;
}

/** Strip internal IPC/command prefixes before surfacing untyped bridge errors. */
function cleanUntypedErrorMessage(error) {
  const raw = error && typeof error.message === "string" ? error.message : String(error || "");
  const cleaned = raw
    .replace(/^Error invoking remote method '[^']*':\s*/i, "")
    .replace(/^(?:Error|RuntimeError|ValueError|PluginCommandError):\s*/i, "")
    .trim();
  return cleaned || "The request failed.";
}

/** Main's lens:invoke handler body: always returns a plain-data envelope so
 *  Electron's ipcMain.handle never wraps rejections with
 *  "Error invoking remote method 'lens:invoke': Error:". */
async function answerInvoke(invoke, command, args, defaultTimeoutMs) {
  try {
    const value = await invoke(command, args || {});
    return { __lensInvokeResult: true, value };
  } catch (error) {
    const envelope = invokeErrorEnvelope(error, command, defaultTimeoutMs);
    if (envelope) return envelope;
    return {
      __lensInvokeResult: false,
      message: cleanUntypedErrorMessage(error),
    };
  }
}

module.exports = {
  BACKEND_TIMEOUT_CODE,
  NOT_ADMITTED_CODE,
  answerInvoke,
  errorFromBridgeResponse,
  invokeErrorEnvelope,
};
