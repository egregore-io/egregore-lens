/**
 * L7 — Overlay Host Contract conformance gate (overlay-host.md).
 *
 * Invariants under test (spec §3):
 *   I1 single-mount          — assertOverlayHostSingleton
 *   I4 registered-before-open — assertOverlayKindRegistered
 *   registration uniqueness  — assertOverlayKindRegistrationUnique
 *
 * The gates are STATELESS (caller owns the registry/mount-count and passes the
 * boolean), mirroring the B5/B6 plugin-gate pattern. Error contract follows
 * contract §6: `[overlay-gate] <id>: <locus> <violation>. <EXACT FIX>.`
 *
 * Written RED-FIRST.
 */
import { describe, expect, it } from "vitest";
import {
  assertOverlayHostSingleton,
  assertOverlayKindRegistered,
  assertOverlayKindRegistrationUnique,
} from "./conformanceGate";

// ---------------------------------------------------------------------------
// I4 — registered-before-open
// ---------------------------------------------------------------------------
describe("assertOverlayKindRegistered — I4 openOverlay gate", () => {
  it("throws when the kind has no registered component", () => {
    expect(() => assertOverlayKindRegistered("nope", false)).toThrow(
      /\[overlay-gate\].*"nope".*registerOverlay/s,
    );
  });

  it("passes when the kind is registered", () => {
    expect(() => assertOverlayKindRegistered("command-palette", true)).not.toThrow();
  });

  it("error names the kind, the locus, the violation, AND the fix", () => {
    try {
      assertOverlayKindRegistered("ghost", false);
      throw new Error("should have thrown");
    } catch (e) {
      const msg = (e as Error).message;
      expect(msg).toContain("[overlay-gate]");
      expect(msg).toContain('"ghost"');
      expect(msg).toMatch(/openOverlay|kind/i);
      expect(msg).toMatch(/registerOverlay/);
    }
  });
});

// ---------------------------------------------------------------------------
// I1 — single-mount
// ---------------------------------------------------------------------------
describe("assertOverlayHostSingleton — I1 single-mount gate", () => {
  it("passes when no host is mounted yet", () => {
    expect(() =>
      assertOverlayHostSingleton("OverlayHost", false),
    ).not.toThrow();
  });

  it("throws when a host is already mounted", () => {
    expect(() =>
      assertOverlayHostSingleton("OverlayHost", true),
    ).toThrow(/\[overlay-gate\].*OverlayHost.*mount/s);
  });

  it("throws for ToastHost too (parallel authority)", () => {
    expect(() =>
      assertOverlayHostSingleton("ToastHost", true),
    ).toThrow(/\[overlay-gate\].*ToastHost.*mount/s);
  });

  it("error names the host, the violation, and the fix", () => {
    try {
      assertOverlayHostSingleton("OverlayHost", true);
      throw new Error("should have thrown");
    } catch (e) {
      const msg = (e as Error).message;
      expect(msg).toContain("[overlay-gate]");
      expect(msg).toContain("OverlayHost");
      expect(msg).toMatch(/mount|duplicate/i);
      expect(msg).toMatch(/remove/i);
    }
  });
});

// ---------------------------------------------------------------------------
// Registration uniqueness
// ---------------------------------------------------------------------------
describe("assertOverlayKindRegistrationUnique — registerOverlay gate", () => {
  it("passes when the kind is free", () => {
    expect(() =>
      assertOverlayKindRegistrationUnique("create-project", false),
    ).not.toThrow();
  });

  it("throws when a different component already owns the kind", () => {
    expect(() =>
      assertOverlayKindRegistrationUnique("create-project", true),
    ).toThrow(/\[overlay-gate\].*"create-project".*register.*unique/s);
  });

  it("error names the kind, the locus, the violation, and the fix", () => {
    try {
      assertOverlayKindRegistrationUnique("session-details", true);
      throw new Error("should have thrown");
    } catch (e) {
      const msg = (e as Error).message;
      expect(msg).toContain("[overlay-gate]");
      expect(msg).toContain('"session-details"');
      expect(msg).toMatch(/register/);
      expect(msg).toMatch(/unique/i);
    }
  });
});
