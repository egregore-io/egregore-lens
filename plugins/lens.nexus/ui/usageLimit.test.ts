import { expect, it } from "vitest";
import { isRuntimeLiveForLifecycle, isRuntimeStoppedOrOffline } from "./agentLifecycle";
import { readRefusal, sayRefusal } from "./refusal";
import { limitText, plainReason, usageLimit } from "./usageLimit";

const session = "s_0123456789abcdef0123456789abcdef";
const said = "Free usage limit reached. Connect a provider or subscribe to OpenCode Go to continue, or switch models";

it.each([
  ["a refused start", `nexus gateway 500 on /api/v1/agents: {"error":{"message":"HarnessId(\\"opencode\\") provider limit for ${session} (RateLimit)"}}`, true],
  ["a refused start, by its usage", `HarnessId("opencode") provider limit for ${session} (UsageLimit)`, true],
  ["a refused start, by its quota", `HarnessId("opencode") provider limit for ${session} (QuotaExhausted)`, true],
  ["something for the operator to do", `HarnessId("opencode") operator action required for ${session} (${said})`, false],
  ["the program's own text", said, false],
  ["the program's own error", "AI_APICallError: FreeUsageLimitError", false],
])("reads used-up free models out of %s", (_, answer, onFreeModel) => {
  const limit = usageLimit(answer, onFreeModel)!;
  expect(limit).toEqual({ free: true, busy: false });
  expect(limitText(limit, "opencode", true)).toBe("You’ve used up the free models for now. We recommend a subscription for OpenCode.");
});

it("says when it is over only if Nexus does", () => {
  const at = new Date(Date.now() + 3 * 3600_000);
  const limit = usageLimit(`HarnessId("opencode") provider limit for ${session} (RateLimit); reset_at_ms=${at.getTime()}`, true)!;
  expect(limitText(limit, "opencode")).toMatch(/^You’ve used up the free models for now\. Nexus says it goes on at .*\d.*\. We recommend a subscription for OpenCode\.$/);
  expect(usageLimit(`HarnessId("opencode") provider limit for ${session} (RateLimit); reset_at_ms=1`, true)).toEqual({ free: true, busy: false });
});

it("keeps other limits apart from used-up free models", () => {
  const text = (answer: string, free = false, status?: number) => limitText(usageLimit(answer, free, status)!, "codex", true);
  expect(text(`provider limit for ${session} (UsageLimit)`)).toBe("You’ve reached the usage limit for Codex. Try again in a few minutes, or choose another program.");
  expect(text(`provider limit for ${session} (Overloaded)`, true)).toBe("Codex is busy right now. Try again in a few minutes, or choose another program.");
  expect(text(`provider limit for ${session} (RateLimit)`)).toContain("Codex is busy right now.");
  expect(text("openai upstream error", false, 429)).toContain("Codex is busy right now.");
  expect(text("You exceeded your current quota: insufficient_quota, quota exceeded")).toContain("usage limit for Codex");
  expect(usageLimit("The request timed out.")).toBeNull();
  expect(usageLimit("Please rate this limit of 4290 words", true)).toBeNull();
});

it("shows only what a person can read of an unknown refusal", () => {
  expect(plainReason(`HarnessId("opencode") operator action required for ${session} (Your account needs a phone number; auth_reason=other)`)).toBe("Your account needs a phone number.");
  expect(plainReason("name already taken")).toBe("name already taken.");
  expect(plainReason(`HarnessId("opencode") operator action required for ${session} (acp error code -32000 requires operator action)`)).toBe("");
  expect(plainReason(`HarnessId("opencode") failed for ${session}`)).toBe("");
});

it("formats quotaExhausted proxy_error with wall-clock back-at time and keeps quota_exhausted presence live (never Session stopped)", () => {
  const baseTs = new Date(2026, 11, 27, 3, 14, 0).getTime();
  const refusal = readRefusal("opencode rate limited (429); retry in 3600s", true, {
    status: 429,
    errorKind: "rate_limit",
    quotaExhausted: true,
    retryAfterMs: 3_600_000,
    resetAt: "in 1h",
    ts: baseTs,
  });
  expect(refusal.kind).toBe("limit");
  const msg = sayRefusal(refusal, { program: "opencode", name: "lens-opencode-hd", to: "continue" });
  expect(msg).toBe("Limit reached, back at 04:14, your message waits.");

  // Presence quota_exhausted must NOT be treated as a stopped session.
  expect(isRuntimeLiveForLifecycle({ presence: "quota_exhausted" }, null)).toBe(true);
  expect(isRuntimeStoppedOrOffline({ presence: "quota_exhausted" }, null)).toBe(false);
  expect(
    isRuntimeLiveForLifecycle(
      { presence: "quota_exhausted" },
      { active: true, presence: "quota_exhausted", stoppedAt: null },
    ),
  ).toBe(true);
});
