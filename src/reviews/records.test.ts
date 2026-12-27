// What Lens keeps for a file, asked before it gets another name.
import { writeFileSync } from "node:fs";
import { expect, it } from "vitest";
import { reviewStore } from "./__tests__/reviewStore";

it("counts the discussions, the pins on the page and earlier versions, and starts no record by asking", async () => {
  const world = reviewStore();
  const file = world.file("brief.html", "<p>Old</p>");
  const desk = world.client();
  expect(await desk.records({ path: file })).toEqual({ comments: 0, earlier_versions: false });
  expect(world.nexus.rows("file_identities")).toEqual([]);

  const { file_id: fileId, project_id: projectId } = await desk.open({ path: file });
  const me = { fileId, projectId };
  expect(await desk.records({ path: file })).toEqual({ comments: 0, earlier_versions: false });
  const pin = async () => (await desk.note(me, { version: 1, page: 1, rect: [0, 0, 1, 1], body: "Rewrite this" })).created_thread_id!;
  await pin();
  await desk.remove(me, await pin());
  await desk.talk(me).openThread({ kind: "file", v: 1, path: file, startLine: 1, endLine: 1, block: "paragraph", anchor: "x" } as never);
  expect(await desk.records({ path: file })).toEqual({ comments: 2, earlier_versions: false });
  writeFileSync(file, "<p>New</p>");
  await desk.open({ path: file });
  expect(await desk.records({ path: file })).toEqual({ comments: 2, earlier_versions: true });
  // Any file can have discussions, also one that has no review.
  expect(await desk.records({ path: world.file("notes.md", "# Notes") })).toEqual({ comments: 0, earlier_versions: false });
});
