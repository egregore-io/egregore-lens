import { describe, expect, it } from "vitest";
import { assertNavHeadMatchesView } from "./navHeadInvariant";

describe("assertNavHeadMatchesView", () => {
  it("passes when head equals the derived main view", () => {
    expect(() =>
      assertNavHeadMatchesView(
        { kind: "session", sessionId: "s1" },
        { kind: "session", sessionId: "s1" },
      ),
    ).not.toThrow();
  });

  it("throws when a main change bypassed navigation.to", () => {
    expect(() =>
      assertNavHeadMatchesView(
        { kind: "session", sessionId: "s1" },
        { kind: "app-page", page: "agents" },
      ),
    ).toThrow(/history head .* does not match/i);
  });

  it("ignores a null derived view (no navigable main)", () => {
    expect(() =>
      assertNavHeadMatchesView({ kind: "session", sessionId: "s1" }, null),
    ).not.toThrow();
  });

  it("throws when head is undefined and derived is non-null", () => {
    expect(() =>
      assertNavHeadMatchesView(undefined, { kind: "app-page", page: "agents" }),
    ).toThrow(/history head .* does not match/i);
  });
});
