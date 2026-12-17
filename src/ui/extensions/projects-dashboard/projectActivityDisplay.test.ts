import { describe, expect, it } from "vitest";
import type { ProjectActivityEntry, PersistedActionItem } from "@/ui/extensions/host";
import { activityCaption, decoActivityCaption, projectAuthor } from "./projectActivityDisplay";

describe("compact project activity", () => {
  const note = {
    source_kind: "comment_entry", ticket_id: "t", ticket_ref: "T-17", summary: "Long body\nMore lines",
  } as ProjectActivityEntry;

  it("uses Board titles without leaking comment bodies or matching an unrelated ticket", () => {
    const tickets = [{ id: "other", title: "Elsewhere" }, { id: "t", title: "Check the release" }] as PersistedActionItem[];
    expect(activityCaption(note, tickets)).toBe("Note · T-17 · Check the release");
    expect(activityCaption(note, [])).toBe("Note · T-17");
    expect(activityCaption({ ...note, ticket_id: null, ticket_ref: null, target_ref: "D-5" }, tickets)).toBe("Note · D-5");
    expect(activityCaption({ ...note, source_kind: "status_change", summary: "Closed" }, tickets)).toBe("Closed");
  });

  it("uses a verified operator only for local placeholders, retaining real authors", () => {
    expect(projectAuthor("User", true, "Alpha")).toBe("Alpha");
    expect(projectAuthor("User", true)).toBe("You");
    expect(projectAuthor("User", false, "Alpha")).toBeUndefined();
    expect(projectAuthor(" Unknown ", false, "Alpha")).toBeUndefined();
    expect(projectAuthor("Lee", true, "Alpha")).toBe("Lee");
    expect(projectAuthor("Pat", false, "Alpha")).toBe("Pat");
  });
});

it("summarizes ticket activity without changing the underlying feed", () => {
  const entry = { source_kind: "action_item_update", target_kind: "ticket", ticket_id: "a",
    ticket_ref: "T-1", kind: "verdict", summary: "PASS\nDetails" } as ProjectActivityEntry;
  const tickets = [{ id: "a", title: "Fix the toolbar" }] as PersistedActionItem[];
  expect(decoActivityCaption(entry, tickets)).toBe("Passed review · Fix the toolbar");
  expect(decoActivityCaption({ ...entry, kind: "held" }, [])).toBe("Review held · T-1");
  expect(decoActivityCaption({ ...entry, kind: "minor" }, tickets)).toBe("Updated · Fix the toolbar");
  expect(decoActivityCaption({ ...entry, source_kind: "comment_entry" }, tickets)).toBe("Note · T-1 · Fix the toolbar");
  expect(activityCaption(entry, tickets)).toBe("PASS\nDetails");
});
