import { describe, expect, it } from "vitest";
import { nexusPaneContextFromParams } from "./nexusPaneContext";

describe("nexusPaneContextFromParams (params → context, no globals)", () => {
  it("thread → lens.plugins.nexus.thread subject", () => {
    expect(nexusPaneContextFromParams({ mode: "thread", target: "egregore-lens" })).toEqual({
      subject: { kind: "lens.plugins.nexus.thread", id: "egregore-lens", label: "egregore-lens" },
      purpose: "lens.auxiliary",
    });
  });
  it("dm → lens.plugins.nexus.dm subject", () => {
    expect(nexusPaneContextFromParams({ mode: "dm", target: "hugo" })?.subject.kind).toBe(
      "lens.plugins.nexus.dm",
    );
  });
  it("session → lens.plugins.nexus.agent subject (NOT thread — Iris B2)", () => {
    expect(nexusPaneContextFromParams({ mode: "session", target: "s1" })?.subject.kind).toBe(
      "lens.plugins.nexus.agent",
    );
  });
  it("no mode/target → undefined (contextual entry stays hidden)", () => {
    expect(nexusPaneContextFromParams({ mode: "thread" })).toBeUndefined();
    expect(nexusPaneContextFromParams({ target: "t" })).toBeUndefined();
    expect(nexusPaneContextFromParams({})).toBeUndefined();
    expect(nexusPaneContextFromParams({ mode: "unknown", target: "t" })).toBeUndefined();
  });
});
