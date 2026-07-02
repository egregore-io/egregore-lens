import { describe, expect, it } from "vitest";

import {
  EMPTY_DRAFT,
  actionDisplayTitle,
  type ActionItem,
} from "./actionBoardModel";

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
