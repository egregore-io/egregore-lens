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
  sessionManager.setModel("s1", { provider: "openai:gpt-4", reasoningEffort: "auto" });
  sessionManager.open("s1");
  assert.equal(useSessionStore.getState().sessions.s1.model?.provider, "openai:gpt-4");
});

test("switch sets current and opens the slice", () => {
  sessionManager.switch("s2");
  assert.equal(useSessionStore.getState().currentSessionId, "s2");
  assert.ok(useSessionStore.getState().sessions.s2);
});

test("setModel patches only the model field", () => {
  sessionManager.open("s3");
  sessionManager.patch("s3", { status: "running" });
  sessionManager.setModel("s3", { provider: "deepseek", reasoningEffort: "high" });
  const slice = useSessionStore.getState().sessions.s3;
  assert.equal(slice.model?.provider, "deepseek");
  assert.equal(slice.model?.reasoningEffort, "high");
  assert.equal(slice.status, "running");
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
