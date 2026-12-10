"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const {
  NOT_ADMITTED_CODE,
  errorFromBridgeResponse,
  invokeErrorEnvelope,
} = require("./invokeErrors.cjs");

test("a typed not_admitted response becomes the NOT_ADMITTED envelope for its request", () => {
  const error = errorFromBridgeResponse({
    type: "response",
    id: 7,
    ok: false,
    error: "sessions.send_message: a turn is already in flight",
    code: "not_admitted",
  });
  assert.equal(error.code, NOT_ADMITTED_CODE);
  assert.deepEqual(invokeErrorEnvelope(error, "sessions.send_message", 35_000), {
    __lensInvokeResult: false,
    code: NOT_ADMITTED_CODE,
    label: "sessions.send_message",
    message: "sessions.send_message: a turn is already in flight",
  });
});

test("an ordinary error is untyped whatever its text says", () => {
  const error = errorFromBridgeResponse({
    type: "response",
    id: 8,
    ok: false,
    error: "sessions.send_message: not_admitted NOT_ADMITTED lens.not_admitted: boom",
  });
  assert.equal(error.code, undefined);
  assert.equal(invokeErrorEnvelope(error, "sessions.send_message", 35_000), null);
});

test("an unknown code is not mapped", () => {
  const error = errorFromBridgeResponse({ id: 9, ok: false, error: "x", code: "NOT_ADMITTED" });
  assert.equal(error.code, undefined);
});

test("timeouts keep their envelope", () => {
  const error = Object.assign(new Error("sessions.send_message timed out after 35000ms"), {
    code: "BACKEND_TIMEOUT",
    label: "sessions.send_message",
    timeoutMs: 35_000,
  });
  assert.equal(invokeErrorEnvelope(error, "sessions.send_message", 1).code, "BACKEND_TIMEOUT");
});
