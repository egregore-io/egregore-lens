import { expect, it } from "vitest";
import { isCredentialPreviewPath } from "./filePreviewName";

it("knows a file with keys in it by its name, on every system", () => {
  const files = ["/shop/.env", "C:\\shop\\.env", "C:/shop/.env.local", "C:\\Users\\Ana\\.ssh\\id_rsa", "\\\\server\\keys\\id_ed25519", ".env"];
  expect(files.filter((path) => !isCredentialPreviewPath(path))).toEqual([]);
  expect(["/shop/readme.md", "C:\\shop\\readme.md", "C:\\.env\\readme.md"].filter(isCredentialPreviewPath)).toEqual([]);
});
