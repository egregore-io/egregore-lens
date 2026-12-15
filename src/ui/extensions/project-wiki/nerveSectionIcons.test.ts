import { expect, it } from "vitest";
import {
  Activity, BookOpen, ChartNoAxesColumn, Compass, Files, FileText, GitFork,
  Map as MapIcon, NotebookPen, Shield,
} from "lucide-react";
import { SECTION_DEFAULTS } from "./sections";
import { nerveSectionIcon } from "./nerveSectionIcons";

it("uses each home symbol with and without the stored seed name", () => {
  const expected = new Map([
    ["plans", MapIcon], ["specs", BookOpen], ["briefs", NotebookPen], ["reports", ChartNoAxesColumn],
    ["documents", Files], ["decisions", GitFork], ["rcas", Activity],
  ]);
  for (const [id, , stored] of SECTION_DEFAULTS) {
    expect(nerveSectionIcon(id)).toBe(expected.get(id));
    expect(nerveSectionIcon(id, stored)).toBe(expected.get(id));
  }
});

it("honors project overrides and keeps unknown sections readable", () => {
  expect(nerveSectionIcon("plans", "shield")).toBe(Shield);
  expect(nerveSectionIcon("field-notes", "compass")).toBe(Compass);
  expect(nerveSectionIcon("plans", "missing")).toBe(MapIcon);
  expect(nerveSectionIcon("field-notes")).toBe(FileText);
});
