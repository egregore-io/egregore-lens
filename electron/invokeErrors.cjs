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

/** Main's lens:invoke handler body: a success envelope, a typed failure
 *  envelope, or a rejection for an untyped failure. */
async function answerInvoke(invoke, command, args, defaultTimeoutMs) {
  try {
    const value = await invoke(command, args || {});
    return { __lensInvokeResult: true, value };
  } catch (error) {
    const envelope = invokeErrorEnvelope(error, command, defaultTimeoutMs);
    if (envelope) return envelope;
    throw error;
  }
}

module.exports = {
  BACKEND_TIMEOUT_CODE,
  NOT_ADMITTED_CODE,
  answerInvoke,
  errorFromBridgeResponse,
  invokeErrorEnvelope,
};
