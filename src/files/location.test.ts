import { describe, expect, it } from "vitest";
import { absolutePath, locationKey, resolveFileLocation } from "./location";

describe("Files locations", () => {
  it("preserves spelling and compares Windows drive and share aliases", () => {
    for (const [original, expected] of [
      ["C:\\Work/ReadMe.MD", "c:/work/readme.md"],
      ["D:\\", "d:/"],
      ["\\\\SERVER\\Docs/Guide.MD", "//server/docs/guide.md"],
    ]) {
      expect(absolutePath(original)).toBe(original);
      expect(locationKey(original)).toBe(expected);
      expect(locationKey(expected)).toBe(expected);
    }
    expect(locationKey("D:/work/readme.md")).not.toBe(locationKey("C:/work/readme.md"));
  });

  it("preserves POSIX case, backslashes and spaces", () => {
    for (const path of ["/", "/W/ReadMe.MD", "/W/Name\\Other", "/some : name "]) expect(locationKey(path)).toBe(path);
    expect(locationKey("/A")).not.toBe(locationKey("/a"));
  });

  it.each([null, "", "~/test", "C:local", "\\test", "C:/../x", "C:\\a/./b", "C://bad",
    "C:/a./x", "C:/x:stream", "//server", "//server/../x", "\\\\?\\C:\\x", "\\\\.\\pipe\\x",
    "/a/.", "/a/../x", "/a//x", "/a\n", "/a\ud800", "/" + "🙂".repeat(4096)])(
    "rejects invalid location %#", input => expect(() => locationKey(input)).toThrow(),
  );
});

describe("missing discussion locations", () => {
  const missing = Object.assign(new Error("missing"), { code: "ENOENT" });
  it.each([
    ["/alias/sub/Plan.md", "/alias", "/work", "/work/sub/Plan.md"],
    ["/gone", "/", "/", "/gone"],
    ["C:\\gone", "C:\\", "C:\\", "C:\\gone"],
    ["\\\\server\\share\\gone", "\\\\server\\share", "\\\\server\\share", "\\\\server\\share\\gone"],
  ])("keeps the missing suffix of %s", async (path, parent, resolved, expected) => {
    expect(await resolveFileLocation(path, async candidate => {
      if (candidate === parent) return resolved;
      throw missing;
    })).toBe(expected);
  });

  it("never probes above a missing share or guesses past a permission error", async () => {
    const probes: string[] = [];
    await expect(resolveFileLocation("//server/share/doc", async path => {
      probes.push(path);
      throw missing;
    })).rejects.toBe(missing);
    expect(probes).toEqual(["//server/share/doc", "//server/share"]);
    const denied = Object.assign(new Error("denied"), { code: "EACCES" });
    await expect(resolveFileLocation("/private/note", async path => {
      if (path === "/private/note") throw denied;
      return path;
    })).rejects.toBe(denied);
  });
});
