import { describe, expect, it } from "vitest";
import {
  isPaneContextBinding,
  isPaneContextRef,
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
