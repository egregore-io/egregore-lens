import { expect, it } from "vitest";
import { Cloud, Folder, MoreHorizontal } from "lucide-react";
import { PROJECT_ICONS, projectIconForValue } from "./projectIcons";

it("resolves each picker choice identically on every project surface", () => {
  const marks = PROJECT_ICONS.map(({ value }) => projectIconForValue(value));
  expect(marks).toEqual(PROJECT_ICONS.map(({ Icon }) => Icon));
  expect(new Set(marks).size).toBe(marks.length);
  expect(projectIconForValue("cloud")).toBe(Cloud);
  expect(projectIconForValue("more")).toBe(MoreHorizontal);
  expect(marks).not.toContain(MoreHorizontal);
  expect(projectIconForValue(null)).toBe(Folder);
  expect(projectIconForValue("unknown")).toBe(Folder);
});
