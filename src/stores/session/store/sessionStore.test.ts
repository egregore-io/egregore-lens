import { test, beforeEach } from "vitest";
import assert from "node:assert/strict";
import {
  useSessionStore,
  resolveActiveModelProvider,
  type SessionModel,
} from "./sessionStore";
import { sessionManager } from "./sessionManager";

const model = (provider: string | null): SessionModel => ({
  provider,
  reasoningEffort: "auto",
});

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

// resolveActiveModelProvider — the effective model the chip shows + the agent uses.
// A session-local override (Zustand cache) wins; without one, a new chat reverts
// to the profile.

test("resolveActiveModelProvider: a session-local override wins over the profile", () => {
  assert.equal(
    resolveActiveModelProvider(model("anthropic:claude"), "openai:gpt-4o"),
    "anthropic:claude",
  );
});

test("resolveActiveModelProvider: no override falls back to the profile (new chats revert)", () => {
  assert.equal(resolveActiveModelProvider(null, "openai:gpt-4o"), "openai:gpt-4o");
  assert.equal(resolveActiveModelProvider(model(null), "openai:gpt-4o"), "openai:gpt-4o");
});

test("resolveActiveModelProvider: the profile is the source of truth — never null", () => {
  // A profile is always active, so profileProvider is always a string; with no
  // override the model is ALWAYS the profile's (never null).
  assert.equal(resolveActiveModelProvider(null, "openai:gpt-4o"), "openai:gpt-4o");
  assert.equal(resolveActiveModelProvider(undefined, "deepseek-v4"), "deepseek-v4");
});

test("a fresh session resolves to the profile; an overridden one resolves to its own model", () => {
  sessionManager.open("new-chat");
  const fresh = useSessionStore.getState().sessions["new-chat"];
  assert.equal(resolveActiveModelProvider(fresh.model, "openai:gpt-4o"), "openai:gpt-4o");

  sessionManager.setModel("new-chat", model("anthropic:claude"));
  const overridden = useSessionStore.getState().sessions["new-chat"];
  assert.equal(
    resolveActiveModelProvider(overridden.model, "openai:gpt-4o"),
    "anthropic:claude",
  );
});
