import { expect, it } from "vitest";
import { inferFolderPathFromFiles } from "./projectRailFolders";

const file = (path: string, webkitRelativePath = "") => ({ name: path.split(/[\\/]/).pop(), path, webkitRelativePath }) as unknown as File;

it.each([
  ["/home/me/harbour/src/app.ts", "harbour/src/app.ts", "/home/me/harbour"],
  ["C:\\Users\\Me\\harbour\\src\\app.ts", "harbour/src/app.ts", "C:\\Users\\Me\\harbour"],
  ["C:\\Users\\Me\\harbour\\app.ts", "", "C:\\Users\\Me\\harbour"],
  ["", "harbour/app.ts", "harbour"],
])("takes the folder of %s", (path, inside, folder) => {
  expect(inferFolderPathFromFiles([file(path, inside)])).toBe(folder);
});
