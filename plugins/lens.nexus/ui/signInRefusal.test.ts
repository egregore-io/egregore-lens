import { expect, it } from "vitest";
import { signInRefusal } from "./signInRefusal";

const session = "s_18ddb8c098fc461688c833f1464091b8";
/** What reaches Lens: the Gateway's envelope, cut to 200 characters. */
const answered = (error: object) => `nexus gateway 500 on /api/v1/agents: ${JSON.stringify({ error }).slice(0, 200)}`;

it.each([
  ["expired", "provider_key_expired", "Your OpenCode key has expired"],
  ["no_credit", "provider_no_credit", "Your OpenCode account has no credit"],
  ["invalid_key", "provider_invalid_key", "Your OpenCode key is invalid"],
])("reads the reason a newer Nexus names: %s", (why, code, userMessage) => {
  const message = `HarnessId("opencode") operator action required for ${session} (${userMessage}; auth_reason=${why})`;
  expect(signInRefusal(answered({ code, message, authReason: why, userMessage }))).toBe(why);
  expect(signInRefusal(`operator action required: ${userMessage}; auth_reason=${why}`)).toBe(why);
});

it.each([
  "acp error code -32000 requires operator action", "acp error code 401 requires operator action",
  "auth_required", "unauthorized", "invalid_api_key", "401",
])("reads a refusal without a name for its reason: %s", (reason) => {
  expect(signInRefusal(answered({
    code: "internal_error", message: `HarnessId("opencode") operator action required for ${session} (${reason})`,
  }))).toBe("sign_in");
});

it.each([
  "Gateway authentication required", "Sign in to Nexus first",
  `HarnessId("claude") operator action required for ${session} (acp error code 403 requires operator action)`,
  `HarnessId("opencode") provider limit for ${session} (RateLimit); reset_at_ms=1798036479613`,
  "Could not launch agent.",
])("leaves every other refusal alone: %s", (answer) => {
  expect(signInRefusal(answer)).toBeNull();
});
