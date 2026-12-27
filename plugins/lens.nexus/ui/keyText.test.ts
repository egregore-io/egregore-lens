import { expect, it } from "vitest";
import { errorWithoutKeys, KEY_REMOVED, withoutKeys } from "./keyText";
import { plainReason } from "./usageLimit";

// None of these is a real key.
it.each([
  "Incorrect API key provided: sk-madeupmadeup1234",
  "Incorrect API key provided: sk-mad…1234",
  "Incorrect API key provided: sk-mad****1234. You can find your API key at the maker.",
  "Rejected header Authorization: Bearer madeup.madeup-1234",
  'refused {"token": "madeup1234madeup"}',
  "invalid x-api-key: madeupmadeup1234",
  "Key AIzaMadeUpMadeUp1234 is not valid",
  "Invalid key: madeupmadeup1234",
])("never shows or passes on %s", answer => {
  expect(withoutKeys(answer)).toContain(KEY_REMOVED);
  expect(withoutKeys(answer)).not.toMatch(/madeup\w*1234|madeup\.madeup|1234/i);
  expect(plainReason(answer)).toBe("");
  expect(plainReason(withoutKeys(answer))).toBe("");
  expect((errorWithoutKeys(new Error(answer)) as Error).message).not.toMatch(/1234/);
});

it("leaves ordinary reasons alone", () => {
  for (const answer of ["Invalid API key: authentication_failed", "missing token: authentication required", "Authorization: Bearer realm unknown.", "Your account needs a phone number.", "The API key has expired.", "This model takes 200000 tokens.", "Task sk is done."]) {
    expect(withoutKeys(answer)).toBe(answer);
    expect(plainReason(answer)).toBe(/[.!?]$/.test(answer) ? answer : answer + ".");
  }
  const json = '{"error":{"code":"provider_invalid_key","message":"refused","token":"made12up34made"}}';
  expect(JSON.parse(withoutKeys(json))).toEqual({ error: { code: "provider_invalid_key", message: "refused", token: KEY_REMOVED } });
  const error = new Error("Launch refused");
  expect(errorWithoutKeys(error)).toBe(error);
});
