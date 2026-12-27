// The mock-up host shows a stored version of the shared reviews. Not connected yet.
import { readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createMockupHost, readSharedMockupVersion } from "../../electron/mockupHostCore.cjs";
import { reviewStore } from "./__tests__/reviewStore";

const OLD = "<p>Édition — 文書 🧭</p>";
async function setup(text: string | Uint8Array = OLD) {
  const world = reviewStore();
  const file = world.file("draft.html", "");
  writeFileSync(file, text);
  const desk = world.client();
  const { file_id: fileId, project_id: projectId, versions } = await desk.open({ path: file });
  const review = { fileId, projectId, version: 1, sourceHash: versions[0].source_hash };
  return { ...world, file, desk, review, read: (other: object = {}, at = file) => readSharedMockupVersion(at, { ...review, ...other }, desk.content) };
}

describe("a stored version of a mock-up", () => {
  it("is served by its file ID while the file itself went on", async () => {
    const { file, folder, read } = await setup();
    writeFileSync(file, "<p>Newer</p>");
    const html = await read();
    expect(html).toBe(OLD);
    const host = createMockupHost();
    const { url } = host.open({ root: folder, file, html });
    expect((await host.handle({ method: "GET", url })).body).toBe(OLD);
  });

  it("is refused under another hash, number, ID or path", async () => {
    const { desk, folder, read } = await setup();
    writeFileSync(path.join(folder, "other.html"), "<p>Other</p>");
    const other = await desk.open({ path: path.join(folder, "other.html") });
    await expect(read({ sourceHash: "a".repeat(64) })).rejects.toThrow("This mock-up version changed");
    await expect(read({ version: 2 })).rejects.toThrow("Unknown file review version");
    for (const wrong of [{ fileId: "../draft" }, { fileId: undefined }, { projectId: 7 }, { version: 0 }, { sourceHash: "x" }]) {
      await expect(read(wrong)).rejects.toThrow("Invalid mock-up version");
    }
    // The ID of one file never shows its text as another one.
    await expect(read({ fileId: other.file_id, sourceHash: other.versions[0].source_hash })).rejects.toThrow("This mock-up was moved");
    await expect(read({}, path.join(folder, "other.html"))).rejects.toThrow("This mock-up was moved");
  });

  it("is refused after the file left its place, when its bytes changed, and when it is not text", async () => {
    const moved = await setup();
    renameSync(moved.file, moved.file + ".away.html");
    await expect(moved.read()).rejects.toThrow();
    const damaged = await setup();
    const [stored] = readdirSync(damaged.versionsFolder);
    rmSync(path.join(damaged.versionsFolder, stored));
    writeFileSync(path.join(damaged.versionsFolder, stored), "x".repeat(Buffer.byteLength(OLD)));
    await expect(damaged.read()).rejects.toThrow("damaged");
    await expect((await setup(new Uint8Array([0xf0, 0x90]))).read()).rejects.toThrow("not valid UTF-8");
  });
});
