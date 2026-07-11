import { describe, expect, it } from "vitest";
import { toggleProjectBento } from "./projectBentoState";

describe("toggleProjectBento", () => {
  it("allows only one expanded integration at a time", () => {
    expect(toggleProjectBento(null, "action-board")).toBe("action-board");
    expect(toggleProjectBento("action-board", "nexus")).toBe("nexus");
    expect(toggleProjectBento("nexus", "nexus")).toBeNull();
  });
});
