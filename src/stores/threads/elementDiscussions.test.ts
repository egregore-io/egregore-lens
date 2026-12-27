// @vitest-environment jsdom
// Discussions on something that a plugin shows, over the real port and commands on the stand-in store. No Board, no files, no plugin.
import { beforeEach, expect, it, vi } from "vitest";
import type { CommentSubjectInput } from "@/ports/comments/CommentsPort";
import { guardedStore } from "./__tests__/guardedStore";
import { lensClient } from "./__tests__/lensClient";

let store: ReturnType<typeof guardedStore>;
beforeEach(() => { store = guardedStore(); });
const sketch: CommentSubjectInput = { kind: "element", owner: "acme.boards", elementId: "one:sketch:a/b", projectId: "p1",
  title: "A sketch", link: "lens://project/p1/sketch/a/b" };
const words = async (port: ReturnType<typeof lensClient>["port"], subject: CommentSubjectInput) =>
  (await port.listThreads(subject)).threads.map(({ entries }) => entries.map(({ body }) => body));

it("opens, lists, answers, closes and reopens one, and keeps its title and link", async () => {
  const { port } = lensClient(store, "system:lens");
  const { thread } = await port.openWithEntry!(sketch, "Larger, please", crypto.randomUUID());
  expect(store.rows("comment_threads")).toMatchObject([{ subject_kind: "element", subject_key: '["p1","acme.boards","one:sketch:a/b"]', project_id: "p1" }]);
  expect(JSON.parse(String(store.rows("comment_threads")[0]!.subject_json))).toEqual({ ...sketch, v: 1 });
  await port.appendComment(thread.id, "And blue");
  expect(await words(port, sketch)).toEqual([["Larger, please", "And blue"]]);
  // Another window knows it only from the list, and a new title does not make it another discussion.
  const other = lensClient(store, "device:phone");
  expect(await words(other.port, { ...sketch, title: "Renamed" })).toEqual([["Larger, please", "And blue"]]);
  expect((await other.port.closeThread(thread.id)).state).toBe("closed");
  await expect(port.appendComment(thread.id, "Too late")).rejects.toThrow(/closed/);
  expect((await port.reopenThread(thread.id)).state).toBe("open");
  await port.appendComment(thread.id, "In time");
  expect((await port.listEntries(thread.id)).entries).toHaveLength(3);
});

it("keeps projects, owners and elements apart", async () => {
  const { port } = lensClient(store, "system:lens");
  const all = [sketch, { ...sketch, projectId: "p2" }, { ...sketch, owner: "acme.other" }, { ...sketch, elementId: "one:sketch:a" }] as CommentSubjectInput[];
  for (const [index, subject] of all.entries()) await port.appendComment((await port.openThread(subject)).id, "Number " + index);
  for (const [index, subject] of all.entries()) expect(await words(port, subject)).toEqual([["Number " + index]]);
});

it("stands in the list of its project, under its title", async () => {
  const { port } = lensClient(store, "system:lens");
  await port.appendComment((await port.openThread(sketch)).id, "Larger, please");
  await port.appendComment((await port.openThread({ ...sketch, projectId: "p2" })).id, "Elsewhere");
  const [row, ...more] = await port.listProjectSurfaceThreads!("p1");
  expect(more).toEqual([]);
  expect(row).toMatchObject({ source: "element", title: "A sketch", link: sketch.link, count: 1, state: "open", latest: { preview: "Larger, please" }, subject: sketch });
});

it("is found by its number, also by a client that never showed it", async () => {
  const { port } = lensClient(store, "system:lens");
  const thread = await port.openThread(sketch);
  await port.appendComment(thread.id, "Larger, please");
  const found = await lensClient(store, "device:phone").comments.lookup!(thread.alias);
  expect(found.thread).toMatchObject({ id: thread.id, subject_kind: "element", subject: { title: "A sketch", link: sketch.link } });
});

it("tells whoever watches it when somebody else writes there, and nobody else", async () => {
  const desk = lensClient(store, "system:lens");
  const [mine, others] = [vi.fn(), vi.fn()];
  const stops = [desk.port.subscribe(mine, sketch), desk.port.subscribe(others, { ...sketch, projectId: "p2" })];
  await vi.waitFor(() => { expect(mine).toHaveBeenCalled(); expect(others).toHaveBeenCalled(); });
  mine.mockClear();
  others.mockClear();
  const { port } = lensClient(store, "device:phone");
  await port.appendComment((await port.openThread(sketch)).id, "From elsewhere");
  await vi.waitFor(() => expect(mine).toHaveBeenCalledWith(expect.objectContaining({ subjectKind: "element", subjectKey: desk.port.subjectKey(sketch) })));
  expect(others).not.toHaveBeenCalled();
  stops.forEach(stop => stop());
});

it("ends with the connection it was opened in", async () => {
  let visit: number | null = 1;
  const { port } = lensClient(store, "system:lens", { visit: () => visit });
  const { id } = await port.openThread(sketch);
  visit = null;
  await expect(port.appendComment(id, "Nobody there")).rejects.toThrow();
});
