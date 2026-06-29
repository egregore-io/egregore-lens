import { test, beforeEach } from "vitest";
import assert from "node:assert/strict";
import { useSessionStore } from "./sessionStore";
import { sessionManager } from "./sessionManager";

beforeEach(() => {
  useSessionStore.setState({ sessions: {}, currentSessionId: null });
});

test("open creates an empty idle slice", () => {
  sessionManager.open("s1");
  const slice = useSessionStore.getState().sessions.s1;
  assert.ok(slice);
  assert.equal(slice.id, "s1");
  assert.equal(slice.status, "idle");
  assert.deepEqual(slice.messages, []);
});

test("open is idempotent (does not clobber an existing slice)", () => {
  sessionManager.open("s1");
  sessionManager.patch("s1", { status: "running" });
  sessionManager.open("s1");
  assert.equal(useSessionStore.getState().sessions.s1.status, "running");
});

test("switch sets current and opens the slice", () => {
  sessionManager.switch("s2");
  assert.equal(useSessionStore.getState().currentSessionId, "s2");
  assert.ok(useSessionStore.getState().sessions.s2);
});

test("close removes the slice", () => {
  sessionManager.open("s4");
  sessionManager.close("s4");
  assert.equal(useSessionStore.getState().sessions.s4, undefined);
});

test("patch on an unknown id creates the slice from empty", () => {
  sessionManager.patch("s5", { status: "error" });
  assert.equal(useSessionStore.getState().sessions.s5.status, "error");
});
