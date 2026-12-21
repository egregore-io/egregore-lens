/**
 * L2 navigation-door gate — unit tests (Slice A: fn isolated, unwired).
 *
 * Spec: docs/contracts/navigation-door.md
 * Forgery is inexpressible (editor hardening): nav-driven is minted only by
 * markNavDriven; exemptions are a closed enumerated set of pre-built constants.
 * Wiring (Slice B) threads NavProvenance through materializeSurface +
 * NavigationProvider and fixes the bypass sites.
 */
import { describe, expect, it } from "vitest";
import * as gateExports from "./conformanceGate";
import {
  assertNavProvenance,
  EXEMPT_LAYOUT_BOOTSTRAP,
  EXEMPT_MARKETPLACE_SELF_MATERIALIZE,
  EXEMPT_REDUCER_STRUCTURAL,
  markNavDriven,
  type NavProvenance,
} from "./conformanceGate";
import type { RegionId } from "../protocol/tiling";

describe("assertNavProvenance — L2 navigation-door gate", () => {
  it("rejects a direct open for the main region", () => {
    expect(() => assertNavProvenance("main", { kind: "direct" })).toThrow(
      /direct layout\.openSurface for the main region bypassed/i,
    );
  });

  it("allows a nav-driven open for main (to/record/reconcile)", () => {
    for (const op of ["to", "record", "reconcile"] as const) {
      expect(() =>
        assertNavProvenance("main", markNavDriven(op)),
      ).not.toThrow();
    }
  });

  it("allows the enumerated exemption constants for main", () => {
    expect(() => assertNavProvenance("main", EXEMPT_LAYOUT_BOOTSTRAP)).not.toThrow();
    expect(() =>
      assertNavProvenance("main", EXEMPT_MARKETPLACE_SELF_MATERIALIZE),
    ).not.toThrow();
    expect(() => assertNavProvenance("main", EXEMPT_REDUCER_STRUCTURAL)).not.toThrow();
  });

  it("does NOT gate non-main regions (L4 owns them)", () => {
    const regions: RegionId[] = ["left", "right", "bottom"];
    for (const regionId of regions) {
      expect(() =>
        assertNavProvenance(regionId, { kind: "direct" }),
      ).not.toThrow();
    }
  });

  it("names the fix in the error message (gate-error contract)", () => {
    try {
      assertNavProvenance("main", { kind: "direct" });
      throw new Error("expected assertNavProvenance to throw");
    } catch (e) {
      const msg = (e as Error).message;
      expect(msg).toMatch(/navigation\.to|navigation\.record|navigation\.reconcile/);
      expect(msg).toMatch(/NavigationProvider|exemption/);
    }
  });

  // --- forgery resistance (editor hardening) ---

  it("rejects a FORGED nav-driven (brand absent) at runtime", () => {
    // External code cannot construct the branded variant through the type
    // system; this simulates an `as any` forgery — kind set, brand missing.
    const forged = { kind: "nav-driven", op: "to" } as unknown as NavProvenance;
    expect(() => assertNavProvenance("main", forged)).toThrow(
      /carries no brand|not minted by markNavDriven/i,
    );
  });

  it("rejects a FORGED exempt (brand absent) at runtime", () => {
    const forged = {
      kind: "exempt",
      reason: "layout-bootstrap",
    } as unknown as NavProvenance;
    expect(() => assertNavProvenance("main", forged)).toThrow(
      /carries no brand|not minted by markNavDriven/i,
    );
  });

  it("exposes NO parameterized exemption constructor (closed set)", () => {
    // The only exemption-minting surface is the named constants; there is
    // no markExempt(reason) export. Structural guarantee — a future refactor
    // that adds a constructor breaks this test.
    expect("markExempt" in gateExports).toBe(false);
    expect(typeof (gateExports as { markExempt?: unknown }).markExempt).toBe(
      "undefined",
    );
  });
});
