// src/stores/ai/scaffolds/scaffoldStateStore.busfeed.test.ts
// The store must re-pull a watched scaffold when a scaffold.state.changed fact
// arrives — pure-logic test of the extracted handler, no provider render.
import { describe, it, expect, vi } from "vitest";
import { applyScaffoldStateFact } from "./scaffoldStateStore";

describe("applyScaffoldStateFact", () => {
  const okDeps = () => ({
    hasReader: vi.fn(() => true),
    hasRecord: vi.fn(() => true),
    markStale: vi.fn(() => true),
    load: vi.fn(),
  });

  it("marks stale + re-pulls a watched, present scaffold (scaffold.state.changed shape)", () => {
    const d = okDeps();
    applyScaffoldStateFact({ session_id: "s1", scaffold_key: "shell" }, d);
    expect(d.markStale).toHaveBeenCalledWith("s1", "shell");
    expect(d.load).toHaveBeenCalledWith("s1", "shell");
  });

  it("keys re-pull off scaffold_type when scaffold_key is absent (scaffold.op.complete shape)", () => {
    // scaffold.op.complete carries scaffold_type, not scaffold_key — confirmed live.
    const d = okDeps();
    applyScaffoldStateFact({ session_id: "s1", scaffold_type: "file_manager" }, d);
    expect(d.markStale).toHaveBeenCalledWith("s1", "file_manager");
    expect(d.load).toHaveBeenCalledWith("s1", "file_manager");
  });

  it("ignores facts for scaffolds with no live reader", () => {
    const d = { ...okDeps(), hasReader: vi.fn(() => false) };
    applyScaffoldStateFact({ session_id: "s1", scaffold_key: "shell" }, d);
    expect(d.load).not.toHaveBeenCalled();
  });

  it("ignores facts missing session_id or scaffold_key", () => {
    const d = okDeps();
    applyScaffoldStateFact({ scaffold_key: "shell" }, d);
    applyScaffoldStateFact({}, d);
    expect(d.load).not.toHaveBeenCalled();
  });
});
