import { describe, expect, it } from "vitest";
import type { ProjectActivityEntry, PersistedActionItem } from "@/ui/extensions/host";
import { activityCaption, projectAuthor } from "./projectActivityDisplay";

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
