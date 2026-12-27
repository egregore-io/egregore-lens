import { expect, it } from "vitest";
import { linkErrorWords } from "./linkErrorWords";

it.each([
  ["peer liveness probe timed out", "does not answer"],
  ["connect ECONNREFUSED 10.0.0.4:4100", "Its address does not answer"],
  ["node_id_conflict:n_1234567890", "already uses this name or identity"],
  ["relay member revoked: gone", "does not accept this link any more"],
  ["relay slot or session unavailable", "not connected to the relay"],
  ["relay rate limited", "tries again by itself"],
  ["peer runs Nexus 0.2.2 or older: update to 0.2.3 and re-link", "too old for this one"],
])("says %s in plain words", (raw, words) => {
  expect(linkErrorWords(raw)).toContain(words);
  expect(linkErrorWords(raw)).not.toContain(raw);
});

it.each(["store refused nxinvite.only-copy", "bad token=short-value", "closed wss://peer/path?token=short-value", "row nxs_AbCdEf123456 lost"])(
  "repeats nothing of a reason it does not know: %s", (raw) => {
    expect(linkErrorWords(raw)).toBe("The connection failed for a reason Lens does not know. It stands in the Nexus log.");
  });

it("says nothing where Nexus gives no reason", () => {
  expect(linkErrorWords("  ")).toBeNull();
  expect(linkErrorWords(null)).toBeNull();
});
