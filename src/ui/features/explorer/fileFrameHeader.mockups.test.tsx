import { describe, expect, it, vi } from "vitest";
import { fileFrameDeclaration } from "./fileFrameHeader";

const base = { editing: false, dirty: false, findAvailable: true, onFind: () => {} };

describe("Files header: Open in Mock-ups (C47 P2)", () => {
  it("offers the action when given one", () => {
    const open = vi.fn();
    const decl = fileFrameDeclaration({ ...base, path: "/w/site/page.html", onOpenInMockups: open });
    const item = decl.items?.find((entry) => entry.id === "open-mockups");
    expect(item).toMatchObject({ label: "Open in Mock-ups", kind: "tool" });
    item?.onSelect?.();
    expect(open).toHaveBeenCalledTimes(1);
  });

  it("leaves it out otherwise", () => {
    const decl = fileFrameDeclaration({ ...base, path: "/w/site/notes.md" });
    expect(decl.items?.some((entry) => entry.id === "open-mockups")).toBe(false);
  });
});
