import { describe, expect, it } from "vitest";

import {
  EMPTY_DRAFT,
  actionDisplayTitle,
  normalizeActionItem,
  type ActionItem,
} from "./actionBoardModel";

describe("action item track normalisation", () => {
  it("keeps a stored trackId", () => {
    expect(normalizeActionItem({ id: "a1", trackId: "track-1" })?.trackId).toBe("track-1");
  });

  it("normalises items without a track to null", () => {
    expect(normalizeActionItem({ id: "a1" })?.trackId).toBeNull();
    expect(normalizeActionItem({ id: "a1", trackId: null })?.trackId).toBeNull();
    expect(normalizeActionItem({ id: "a1", trackId: "" })?.trackId).toBeNull();
    expect(normalizeActionItem({ id: "a1", trackId: 7 })?.trackId).toBeNull();
  });

  it("keeps a served display alias and normalises a missing one to null", () => {
    expect(normalizeActionItem({ id: "a1", ref: "T-12" })?.ref).toBe("T-12");
    expect(normalizeActionItem({ id: "a1" })?.ref).toBeNull();
    expect(normalizeActionItem({ id: "a1", ref: 12 })?.ref).toBeNull();
  });

  it("leaves every other field as before", () => {
    const legacy = { id: "a1", title: "Old row", egregoreProjectId: "p1", createdAt: 1, updatedAt: 2 };
    const { trackId, ref, ...rest } = normalizeActionItem(legacy) as ActionItem;
    expect(trackId).toBeNull();
    expect(ref).toBeNull();
    expect(rest).toEqual({ ...EMPTY_DRAFT, ...legacy, title: "Old row" });
  });
});

describe("action board display labels", () => {
  it("derives a visible action title without persisting placeholder copy", () => {
    expect(
      actionDisplayTitle(
        action({
          title: "",
          description: "Review the Projects dashboard labels\nand trim repeats.",
        }),
      ),
    ).toBe("Review the Projects dashboard labels");

    expect(
      actionDisplayTitle(
        action({
          title: "   ",
          description: "",
          linearKey: "LENS-42",
        }),
      ),
    ).toBe("LENS-42");

    expect(actionDisplayTitle(action({ title: "", description: "" }))).toBe(
      "Untitled action",
    );
  });
});

function action(patch: Partial<ActionItem> = {}): ActionItem {
  return {
    ...EMPTY_DRAFT,
    id: "a1",
    createdAt: 1,
    updatedAt: 2,
    ...patch,
  };
}
