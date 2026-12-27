// @vitest-environment jsdom
import { expect, it } from "vitest";
import type { WorkspaceFileReadResult } from "@/lib/types";
import { fileChipLabel } from "@/ui/features/references/chips/ReferenceChip";
import { commentablePath } from "./useFileReaderComments";

const file = (path: string, more = {}) => ({ path, binary: false, contents: "", ...more }) as unknown as WorkspaceFileReadResult;

it("takes comments on a text file wherever its path begins", () => {
  for (const path of ["/w/plan.md", "C:\\Work\\plan.md", "c:/Work/plan.md", "\\\\server\\docs\\plan.md"]) expect(commentablePath(file(path), false)).toBe(path);
  for (const refused of [file("plan.md"), file("C:plan.md"), file("C:\\Work\\plan.md", { binary: true }), null]) expect(commentablePath(refused, false)).toBeNull();
  expect(commentablePath(file("C:\\Work\\plan.md"), true)).toBeNull();
});

it("names a file by its name and folder, never by its whole Windows path", () => {
  expect(fileChipLabel("C:\\Users\\Me\\harbour\\plan.md")).toBe("harbour/plan.md");
  expect(fileChipLabel("/w/harbour/plan.md")).toBe("harbour/plan.md");
});
