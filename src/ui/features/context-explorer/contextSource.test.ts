import { describe, expect, it } from "vitest";
import { resolveContextExplorerSource } from "./contextSource";

describe("context explorer stored source", () => {
  it("restores the remembered source when the switch is on", () => {
    expect(resolveContextExplorerSource("egregore")).toBe("egregore");
    expect(resolveContextExplorerSource("analytics")).toBe("analytics");
    expect(resolveContextExplorerSource(null)).toBe("analytics");
  });
});
