/** Wire-naming contract (C4, docs/contracts/wire-naming.md) — transport-door
 * conformance. I2: a bare (non-namespaced) wire command id is uncompilable at
 * direct call sites and rejected at runtime before any bridge dispatch. */
import { describe, expect, it } from "vitest";

import {
  assertWireCommandId,
  invokeBackend,
  type WireCommandId,
} from "./nativeBackend";

describe("wire-naming contract — transport door (I2)", () => {
  it("rejects a bare command id at runtime, before bridge resolution", async () => {
    await expect(
      invokeBackend("bare_name" as WireCommandId, {}),
    ).rejects.toThrow(/wire-naming contract/);
  });

  it("assertWireCommandId names the offending id and the contract", () => {
    expect(() => assertWireCommandId("get_scaffold_state")).toThrow(
      /"get_scaffold_state".*wire-naming/s,
    );
    expect(assertWireCommandId("scaffolds.get_scaffold_state")).toBe(
      "scaffolds.get_scaffold_state",
    );
  });

  it("makes bare literals uncompilable at direct call sites (type door)", () => {
    // @ts-expect-error — a bare literal does not satisfy WireCommandId
    const bare: WireCommandId = "get_scaffold_state";
    void bare;
    const namespaced: WireCommandId = "scaffolds.get_scaffold_state";
    expect(namespaced.includes(".")).toBe(true);
  });
});
