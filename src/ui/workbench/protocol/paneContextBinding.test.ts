import { describe, expect, it } from "vitest";
import {
  isPaneContextBinding,
  isPaneContextRef,
  matchesPaneContextRequirement,
  paneContextRefEquals,
  type PaneContextBinding,
} from "./paneContextBinding";

const validSubject = { kind: "lens.plugins.nexus.thread", id: "egregore-lens", label: "#egregore-lens" };

describe("paneContextBinding: validator (I11 structural denylist)", () => {
  it("accepts a minimal durable binding", () => {
    const binding: PaneContextBinding = { subject: validSubject };
    expect(isPaneContextBinding(binding)).toBe(true);
  });
  it("rejects empty kind and empty id (I3)", () => {
    expect(isPaneContextRef({ kind: "", id: "x" })).toBe(false);
    expect(isPaneContextRef({ kind: "x", id: "" })).toBe(false);
  });
  it("rejects structurally non-durable values (functions, Dates, Maps, class instances)", () => {
    expect(isPaneContextBinding({ subject: validSubject, metadata: { fn: () => 1 } })).toBe(false);
    expect(isPaneContextBinding({ subject: validSubject, metadata: { d: new Date() } })).toBe(false);
    expect(isPaneContextBinding({ subject: validSubject, metadata: { m: new Map() } })).toBe(false);
  });
  it("rejects cyclic metadata", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(isPaneContextBinding({ subject: validSubject, metadata: cyclic })).toBe(false);
  });
});

describe("paneContextBinding: ref equality is kind+id only (contract §150)", () => {
  it("equal when kind and id match, ignoring role/label", () => {
    expect(paneContextRefEquals(
      { kind: "lens.profile", id: "default", role: "a", label: "A" },
      { kind: "lens.profile", id: "default", role: "b", label: "B" },
    )).toBe(true);
  });
  it("unequal when kind differs", () => {
    expect(paneContextRefEquals({ kind: "x", id: "1" }, { kind: "y", id: "1" })).toBe(false);
  });
  it("unequal when id differs", () => {
    expect(paneContextRefEquals({ kind: "x", id: "1" }, { kind: "x", id: "2" })).toBe(false);
  });
});

describe("matchesPaneContextRequirement (§2.4, generic exact-match only)", () => {
  const snap = {
    sourcePaneId: "p1",
    paneContextBinding: {
      subject: { kind: "lens.plugins.nexus.thread", id: "egregore-lens" },
      scope: { kind: "lens.profile", id: "default" },
      purpose: "lens.auxiliary",
      refs: [{ kind: "lens.plugins.nexus.agent", id: "hugo" }],
    },
  } as const;

  it("subjectKinds matches subject.kind", () => {
    expect(matchesPaneContextRequirement(snap, { subjectKinds: ["lens.plugins.nexus.thread"] })).toBe(true);
    expect(matchesPaneContextRequirement(snap, { subjectKinds: ["lens.other"] })).toBe(false);
  });
  it("scopeKinds matches scope.kind", () => {
    expect(matchesPaneContextRequirement(snap, { scopeKinds: ["lens.profile"] })).toBe(true);
  });
  it("purposes matches purpose", () => {
    expect(matchesPaneContextRequirement(snap, { purposes: ["lens.auxiliary"] })).toBe(true);
    expect(matchesPaneContextRequirement(snap, { purposes: ["lens.settings"] })).toBe(false);
  });
  it("refKinds matches any of subject/scope/origin/refs kinds", () => {
    expect(matchesPaneContextRequirement(snap, { refKinds: ["lens.plugins.nexus.agent"] })).toBe(true);
    expect(matchesPaneContextRequirement(snap, { refKinds: ["lens.profile"] })).toBe(true);
  });
  it("empty requirement matches any present context; missing context never matches a constraint", () => {
    expect(matchesPaneContextRequirement(snap, {})).toBe(true);
    expect(matchesPaneContextRequirement({ sourcePaneId: "p2" }, { subjectKinds: ["x"] })).toBe(false);
    expect(matchesPaneContextRequirement({ sourcePaneId: "p2" }, {})).toBe(true);
  });
});
