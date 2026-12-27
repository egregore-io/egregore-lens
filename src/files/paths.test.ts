import { expect, it } from "vitest";
import { addressPathOf, fileNameOf, folderOf, isAbsoluteLocalPath, isAbsolutePath, isInside, isPlainHomePath, joinPath, otherPlaces, partsOf, pathOfAddress, samePlace, trimFolder, typedPath } from "./paths";

it.each([
  ["/repo/plan.md", ["/repo/plan.md", "/repo/notes.md", "untitled"], ["/repo/notes.md"]],
  ["C:\\repo\\plan.md", ["C:\\repo\\plan.md", "c:/repo/plan.md", "C:\\repo\\notes.md"], ["C:\\repo\\notes.md"]],
  [null, ["/repo/plan.md", ""], ["/repo/plan.md"]],
])("names the other open files beside %s", (path, open, others) => {
  expect(otherPlaces(open, path)).toEqual(others);
});

it.each([["~/lens/", true], ["~\\lens\\", true], ["~/../etc/", false], ["~/a\u0000b/", false], ["/lens/", false]])(
  "takes %j as a plain path in the home folder: %s", (path, plain) => { expect(isPlainHomePath(path)).toBe(plain); });

it.each([
  ["/w/harbour/Pier.md", "/w/harbour", "Pier.md", ["w", "harbour", "Pier.md"]],
  ["/Pier.md", "/", "Pier.md", ["Pier.md"]],
  ["/w/a\\b.md", "/w", "a\\b.md", ["w", "a\\b.md"]],
  ["C:\\Work\\Pier.md", "C:\\Work", "Pier.md", ["C:", "Work", "Pier.md"]],
  ["c:/Work/Pier.md", "c:/Work", "Pier.md", ["c:", "Work", "Pier.md"]],
  ["C:\\Pier.md", "C:\\", "Pier.md", ["C:", "Pier.md"]],
  ["\\\\server\\docs\\Pier.md", "\\\\server\\docs", "Pier.md", ["server", "docs", "Pier.md"]],
])("reads %s", (path, folder, name, parts) => {
  expect([isAbsolutePath(path), folderOf(path), fileNameOf(path), partsOf(path)]).toEqual([true, folder, name, parts]);
  expect(joinPath(folder, name)).toBe(path);
  expect([fileNameOf(folder + "/"), isInside(path, folder)]).toEqual([fileNameOf(folder), true]);
});

it("takes nothing else for a full path", () => {
  for (const path of ["", "Pier.md", "work/Pier.md", "C:", "C:Pier.md", "\\Pier.md", "\\\\server", "~/Pier.md", null, undefined]) expect(isAbsolutePath(path)).toBe(false);
  expect(folderOf("Pier.md")).toBeNull();
  expect([folderOf("/"), folderOf("C:\\")]).toEqual([null, null]);
  expect(typedPath(' "C:\\My Work\\Pier" ')).toBe("C:\\My Work\\Pier");
});

it("knows one place under several spellings, and only on Windows", () => {
  expect(samePlace("C:\\Work\\", "c:/work")).toBe(true);
  expect(samePlace("\\\\Server\\Docs", "\\\\server\\docs\\")).toBe(true);
  expect([samePlace("/w/A", "/w/a"), samePlace("/w/a/", "/w/a"), samePlace("C:\\a", "D:\\a")]).toEqual([false, true, false]);
  expect(trimFolder("~\\lens\\")).toBe("~\\lens");
  // What is fetched by itself must be on this computer.
  expect(["C:\\Work", "\\\\server\\docs", "//server/docs", "C:\\a\\..\\b"].map(isAbsoluteLocalPath)).toEqual([true, false, false, false]);
});

it("writes a path for an address and reads it back", () => {
  expect(["C:\\Work\\a b.md", "c:/Work/x.md", "/C:/Work/x.md", "/work/x.md", "\\\\server\\docs\\x.md"].map(addressPathOf))
    .toEqual(["/C:/Work/a b.md", "/c:/Work/x.md", "/C:/Work/x.md", "/work/x.md", "\\\\server\\docs\\x.md"]);
  expect(["/C:/Work/a b.md", "C:/Work/x.md", "/work/x.md", "C:x.md"].map(pathOfAddress))
    .toEqual(["C:\\Work\\a b.md", "C:\\Work\\x.md", "/work/x.md", "C:x.md"]);
});
