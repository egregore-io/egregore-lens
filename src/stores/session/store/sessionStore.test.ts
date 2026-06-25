import { test, beforeEach } from "vitest";
import assert from "node:assert/strict";
import {
  useSessionStore,
  resolveActiveModelProvider,
  activeProfileForSession,
  emptySlice,
  DRAFT_KEY,
  type SessionModel,
} from "./sessionStore";
import { sessionManager } from "./sessionManager";
import type { ActiveProfileResult } from "@/runtime/types/profiles";

const model = (provider: string | null): SessionModel => ({
  provider,
  reasoningEffort: "auto",
});

// Minimal profile fixture — the resolver only passes the reference through.
const profile = (id: string) => ({ profile_id: id }) as unknown as ActiveProfileResult;

beforeEach(() => {
  useSessionStore.setState({ sessions: {}, currentSessionId: null, activeProfile: null });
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

// activeProfileForSession — the chip/composer/status profile. Regression coverage for
// FE-PROF-STATUS-1: the boot getActive→setActiveProfile resolution writes whatever slice
// is current at resolve-time; New chat then points at the empty draft slice. Without the
// global fallback the chip reads null ("◆ —"). The slice profile is the future per-pane
// override and still wins when present.

test("activeProfileForSession: empty draft slice falls back to the global active profile (FE-PROF-STATUS-1)", () => {
  // Simulate: boot resolved the app-wide profile; New chat reset to the draft slice.
  const ds = profile("current:ds-flash");
  useSessionStore.setState({
    sessions: { [DRAFT_KEY]: emptySlice(DRAFT_KEY) }, // profile: null
    currentSessionId: null, // → draft slot
    activeProfile: ds,
  });
  const state = useSessionStore.getState();
  assert.equal(activeProfileForSession(state, state.currentSessionId), ds);
});

test("activeProfileForSession: a slice with its OWN profile keeps it (override wins, no fallback)", () => {
  const global = profile("global");
  const own = profile("own");
  useSessionStore.setState({
    sessions: { s1: { ...emptySlice("s1"), profile: own } },
    currentSessionId: "s1",
    activeProfile: global,
  });
  const state = useSessionStore.getState();
  assert.equal(activeProfileForSession(state, "s1"), own);
});

test("activeProfileForSession: null when neither the slice nor the global has a profile", () => {
  useSessionStore.setState({
    sessions: { [DRAFT_KEY]: emptySlice(DRAFT_KEY) },
    currentSessionId: null,
    activeProfile: null,
  });
  const state = useSessionStore.getState();
  assert.equal(activeProfileForSession(state, state.currentSessionId), null);
});

test("setActiveProfile writes the app-wide fallback field", () => {
  const ds = profile("current:ds-flash");
  useSessionStore.getState().setActiveProfile(ds);
  assert.equal(useSessionStore.getState().activeProfile, ds);
});
