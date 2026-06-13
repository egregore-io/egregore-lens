import { describe, expect, it } from "vitest";
import { surfaceKindForActivatedPane } from "./paneActivation";

describe("pane activation surface routing", () => {
  it("routes only known surface-backed contributions", () => {
    expect(surfaceKindForActivatedPane("file_manager")).toBe("explorer");
    expect(surfaceKindForActivatedPane("unknown_contribution")).toBeNull();
  });
});
