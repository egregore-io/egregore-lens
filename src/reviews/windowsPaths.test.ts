// Reviews on Windows, on a computer that only pretends: one file under several spellings, a disk that names
// the drive differently for an open file, and a file that cannot be replaced while it is read-only or in use.
import { chmodSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { reviewStore } from "./__tests__/reviewStore";
import { reviewCommands } from "./commands";
import { localDisk, localReviewHost, versionFiles } from "./localFiles";
import type { ReviewHost } from "./host";
import { sha } from "./__tests__/formerReviews";

vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  return { ...real, stat: vi.fn(real.stat), rename: vi.fn(real.rename) };
});

function folder() {
  const at = mkdtempSync(path.join(tmpdir(), "lens-windows-"));
  onTestFinished(() => rmSync(at, { recursive: true, force: true }));
  return at;
}

/** Windows finds a file under any spelling and says its own. */
function windows(contents: Record<string, string>) {
  const { nexus, folder: home } = reviewStore();
  const files = new Map(Object.entries(contents));
  const plain = (at: string) => at.replace(/\//g, "\\").toLowerCase();
  const named = (at: string) => [...files.keys(), "C:\\Work", "C:\\"].find((known) => plain(known) === plain(at));
  const source: ReviewHost["source"] = {
    dataHome: "C:\\Users\\Me\\AppData\\egregore-lens", generation: () => 1,
    realpath: async (at) => named(at) ?? Promise.reject(Object.assign(new Error("missing"), { code: "ENOENT" })),
    projects: { list: async () => ({ projects: [{ id: "p" }] }), get: async () => ({ project: { id: "p" }, runtime_links: [],
      resources: [{ project_id: "p", kind: "folder", path: "c:\\work\\", role: null, metadata: {} }] }) as never },
  };
  const local = localReviewHost({ ...source, dataHome: path.join(home, "lens") });
  const text = (at: string) => files.get(named(at)!);
  const commands = reviewCommands(nexus.client("desktop"), { ...local, source,
    exports: { ...local.exports, write: async () => null, known: async () => false, former: async () => null },
    disk: { stamp: async (at) => { const body = text(at); return body === undefined ? null : `1:2:${body.length}:3:${sha(body).slice(0, 8)}`; },
      read: async (at) => ({ bytes: new TextEncoder().encode(text(at)), stamp: `1:2:${text(at)!.length}:3:${sha(text(at)!).slice(0, 8)}` }) } });
  return { commands, files, nexus };
}
const at = { page: 1, rect: [0.1, 0.1, 0.2, 0.2] };

it("knows one file under every spelling, in its project, and keeps the name the disk gives it", async () => {
  const { commands, nexus } = windows({ "C:\\Work\\Mockups\\Pier.html": "<h1>Pier</h1>\r\n<p>Low water</p>\r\n" });
  const opened = await commands.open({ path: "c:/work/mockups/pier.html" });
  expect(opened).toMatchObject({ path: "C:\\Work\\Mockups\\Pier.html", project_id: "p", versions: [{ number: 1 }] });
  await commands.note({ fileId: opened.file_id, projectId: "p" }, { version: 1, ...at, body: "Wider" });
  for (const spelling of ["C:\\Work\\Mockups\\Pier.html", "C:/Work/Mockups/Pier.html", "c:\\WORK\\mockups/PIER.HTML"]) {
    const review = await commands.open({ path: spelling });
    expect([review.file_id, review.marks.map(({ entries }) => entries[0].body), review.versions.length]).toEqual([opened.file_id, ["Wider"], 1]);
  }
  expect(nexus.rows("file_identities")).toHaveLength(1);
  // The very bytes, with their Windows line ends.
  expect(new TextDecoder().decode((await commands.content({ fileId: opened.file_id, projectId: "p" }, 1)).bytes)).toContain("</h1>\r\n<p>");
  await expect(commands.open({ path: "C:\\Work\\Mockups\\Other.html" })).rejects.toMatchObject({ kind: "not_found" });
});

it("reads a file whose drive has another number when it is asked for by its path", async () => {
  const file = path.join(folder(), "pier.html");
  writeFileSync(file, "<h1>Pier</h1>");
  const { stat } = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  const elsewhere = async (...args: Parameters<typeof stat>) => { const info = await stat(...args) as any; info.dev = 77n; return info; };
  vi.mocked(fs.stat).mockImplementation(elsewhere as never);
  onTestFinished(() => { vi.mocked(fs.stat).mockImplementation(stat as never); });
  const { bytes, stamp } = await localDisk.read(file, 100);
  expect(new TextDecoder().decode(bytes)).toBe("<h1>Pier</h1>");
  // The next look asks by the path again and finds nothing changed.
  expect(await localDisk.stamp(file)).toBe(stamp);
  expect(stamp.startsWith("77:")).toBe(true);
});

it("puts a damaged version right also where a read-only or busy file cannot be replaced", async () => {
  const at = folder();
  const files = versionFiles(at), bytes = new TextEncoder().encode("whole");
  const name = path.join(at, sha("whole"));
  writeFileSync(name, "wrong");
  chmodSync(name, 0o400);
  const { rename, stat } = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  let busy = 2;
  vi.mocked(fs.rename).mockImplementation(async (from, to) => {
    const there = await stat(to).catch(() => null);
    if (there && (!(there.mode & 0o200) || busy-- > 0)) throw Object.assign(new Error("operation not permitted"), { code: "EPERM" });
    return rename(from, to);
  });
  onTestFinished(() => { vi.mocked(fs.rename).mockImplementation(rename); });
  expect(await files.publish(bytes)).toBe(sha("whole"));
  expect(await files.read(sha("whole"), bytes.length)).toEqual(bytes);
  expect(readdirSync(at)).toEqual([sha("whole")]);
  vi.mocked(fs.rename).mockImplementation(async () => { throw Object.assign(new Error("no space"), { code: "ENOSPC" }); });
  await expect(files.publish(new TextEncoder().encode("other"))).rejects.toThrow("no space");
  expect(readdirSync(at)).toEqual([sha("whole")]);
});
