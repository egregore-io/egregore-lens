import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { reviewStore } from "./__tests__/reviewStore";
import type { OpenReview, ReviewRef } from "./commands";
import { reviewExports, versionFiles } from "./localFiles";

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const ref = (file: OpenReview): ReviewRef => ({ fileId: file.file_id, projectId: file.project_id });
const note = { version: 1, page: 1, rect: [0.1, 0.1, 0.2, 0.2], body: "Only for this file" };

describe("a file saved while it is taken in", () => {
  it.each(["recordSave", "open"] as const)("ends with its newest content (%s)", async (command) => {
    const world = reviewStore();
    const desk = world.client();
    const file = world.file("a.pdf", "v1");
    const opened = await desk.open({ path: file });
    const files = versionFiles(world.versionsFolder);
    let paused = true;
    const slow = world.client("slow", { versions: { ...files, async publish(bytes) {
      const hash = await files.publish(bytes);
      if (paused) {
        paused = false;
        writeFileSync(file, "v3");
        await desk.recordSave(ref(opened), { expectedSha256: sha("v3") });
      }
      return hash;
    } } });
    writeFileSync(file, "v2");
    if (command === "open") await slow.open(ref(opened));
    else await expect(slow.recordSave(ref(opened), { expectedSha256: sha("v2") })).rejects.toThrow("changed on disk");
    const { versions } = await desk.read(ref(opened));
    expect(versions.at(-1)!.source_hash).toBe(sha("v3"));
    expect(world.nexus.rows("review_files")).toMatchObject([{ disk_sha256: sha("v3") }]);
  });

  it("does not note a save that the disk no longer holds, even when nobody recorded the newer one", async () => {
    const world = reviewStore();
    const file = world.file("a.pdf", "v1");
    const opened = await world.client().open({ path: file });
    const files = versionFiles(world.versionsFolder);
    const slow = world.client("slow", { versions: { ...files, async publish(bytes) {
      const hash = await files.publish(bytes);
      writeFileSync(file, "v3");
      return hash;
    } } });
    writeFileSync(file, "v2");
    await expect(slow.recordSave(ref(opened), { expectedSha256: sha("v2") })).rejects.toThrow("changed on disk");
    expect(world.nexus.rows("review_versions")).toHaveLength(1);
  });

  it("leaves the newest copy beside it when two clients write it at once", async () => {
    const world = reviewStore();
    const file = world.file("a.html", "<p>A</p>");
    const desk = world.client();
    const opened = await desk.open({ path: file });
    const real = reviewExports(path.join(world.folder, "lens", "review-files", "exports"));
    let paused = true;
    const slow = world.client("slow", { exports: { ...real, async write(...args) {
      if (paused) {
        paused = false;
        await desk.note(ref(opened), { ...note, body: "The newer note" });
      }
      return real.write(...args);
    } } });
    await slow.note(ref(opened), note);
    expect(JSON.parse(readFileSync(file + ".review.json", "utf8")).marks).toHaveLength(2);
  });
});
