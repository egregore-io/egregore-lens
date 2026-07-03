import { describe, expect, it } from "vitest";
import type { SurfaceInstance } from "@/ui/workbench/protocol";
import { titleBarChipLabel } from "./titleBarChip";

function surface(overrides: Partial<SurfaceInstance> = {}): SurfaceInstance {
  return {
    id: "s1",
    kind: "chat",
    title: "Chat",
    closePolicy: "replace-with-empty-chat",
    regionAffinity: "main",
    ...overrides,
  };
}

describe("titleBarChipLabel", () => {
  it("falls back to 'New conversation' when no surface and no session title", () => {
    expect(titleBarChipLabel(null, null)).toBe("New conversation");
  });

  it("uses the session title when no active surface", () => {
    expect(titleBarChipLabel(null, "My session")).toBe("My session");
  });

  it("trims whitespace on the session title", () => {
    expect(titleBarChipLabel(null, "  spaced  ")).toBe("spaced");
  });

  it("uses the session title on a chat surface", () => {
    expect(titleBarChipLabel(surface({ kind: "chat" }), "My session")).toBe(
      "My session",
    );
  });

  it("falls back to 'New conversation' on a chat surface with no session", () => {
    expect(titleBarChipLabel(surface({ kind: "chat" }), null)).toBe(
      "New conversation",
    );
  });

  it("reflects the EXTENSION surface title, not the stale session label", () => {
    expect(
      titleBarChipLabel(
        surface({ kind: "extension", title: "Action Board" }),
        "My session",
      ),
    ).toBe("Action Board");
  });

  it("reflects the Projects page surface title", () => {
    expect(
      titleBarChipLabel(
        surface({ kind: "page", title: "Projects" }),
        "My session",
      ),
    ).toBe("Projects");
  });

  it("reflects a logs surface title", () => {
    expect(
      titleBarChipLabel(surface({ kind: "logs", title: "Logs" }), "My session"),
    ).toBe("Logs");
  });

  it("uses the surface title even when session title is null", () => {
    expect(
      titleBarChipLabel(surface({ kind: "extension", title: "Projects" }), null),
    ).toBe("Projects");
  });

  it("falls back to a capitalized kind label when the surface title is blank", () => {
    expect(
      titleBarChipLabel(surface({ kind: "extension", title: "   " }), "s"),
    ).toBe("Extension");
  });
});
