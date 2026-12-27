// A command stays with the file that it was given, whatever happens to its place meanwhile.
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { fileIdentities } from "@/files/identity";
import { sharedReviews } from "@/stores/threads/sharedReviews";
import { reviewStore } from "./__tests__/reviewStore";
import type { OpenReview, ReviewRef } from "./commands";

const ref = (file: OpenReview): ReviewRef => ({ fileId: file.file_id, projectId: file.project_id });
const note = { version: 1, page: 1, rect: [0.1, 0.1, 0.2, 0.2] as [number, number, number, number], body: "Only for this file" };
const change = { key: "a", page: 1, before: "A", after: "B", anchor: { page: 1, x: 0, y: 0, width: 1, height: 1 } };
type World = ReturnType<typeof reviewStore>;

/** What a file manager does through Files: the old file moves away and another takes its place. */
function replacer(world: World, at: string, file: OpenReview) {
  const other = world.client("other");
  return async () => {
    const to = path.join(world.folder, "moved-" + path.basename(at));
    renameSync(at, to);
    await fileIdentities(other.store).confirmMove({ fileId: file.file_id, from: { path: at, projectId: file.project_id }, to: { path: to, projectId: file.project_id } });
    writeFileSync(at, "<p>Another file</p>");
    await other.open({ path: at });
  };
}
/** Every row that a write could have left, by the file it belongs to. */
const written = (world: World, fileId: string) => ({
  notes: world.nexus.rows("review_marks").filter((row) => row.file_id === fileId).length,
  versions: world.nexus.rows("review_versions").filter((row) => row.file_id === fileId).length,
  suggestions: world.nexus.rows("review_suggestions").filter((row) => row.file_id === fileId).length,
});

describe("a screen that still shows the file before", () => {
  async function setup() {
    const world = reviewStore();
    const [a, b] = [world.file("a.html", "<p>A</p>"), world.file("b.html", "<p>A</p>")];
    const desk = world.client();
    const screen = sharedReviews(() => desk);
    const shown = await screen.open(a);
    const thread = (await screen.note({ path: a, ...note })).created_thread_id!;
    const other = await desk.open({ path: b });
    renameSync(b, a);
    await fileIdentities(desk.store).confirmMove({ fileId: other.file_id, from: { path: b, projectId: "p" }, to: { path: a, projectId: "p" } });
    return { world, a, screen, shown, thread, other };
  }

  it.each<[string, (screen: ReturnType<typeof sharedReviews>, a: string, thread: string) => Promise<unknown>]>([
    ["note", (screen, a) => screen.note({ path: a, ...note })],
    ["edit", (screen, a) => screen.edit({ path: a, version: 1, edits: [change] })],
    ["save", (screen, a) => screen.recordSave({ path: a })],
    ["suggestion", (screen, a) => screen.suggestionCreate({ path: a, author: "Editor", kind: "note", page: 1 })],
    ["keep", (screen, a, thread) => screen.keep(a, thread, 1)],
    ["remove", (screen, a, thread) => screen.remove(a, thread)],
    ["send", (screen, a, thread) => screen.sendEntry(a, thread, 1)],
  ])("writes no %s onto the one that took its place, also when it tries again", async (_name, write) => {
    const { world, a, screen, thread, other } = await setup();
    const before = written(world, other.file_id);
    for (let attempt = 0; attempt < 2; attempt++) await expect(write(screen, a, thread)).rejects.toThrow("moved");
    // Looking again by itself does not take the other file for this one either.
    await expect(screen.open(a)).rejects.toThrow("moved");
    await expect(write(screen, a, thread)).rejects.toThrow("moved");
    expect(written(world, other.file_id)).toEqual(before);
  });

  it("goes on with the new one when the person opens it, and a second screen does not carry its note over", async () => {
    const { world, a, screen, shown, other } = await setup();
    screen.reopen!(a);
    const opened = await screen.open(a);
    expect(opened.file_id).toBe(other.file_id);
    // The first screen names the file that it shows.
    await expect(screen.note({ path: a, ...note, file_id: shown.file_id })).rejects.toThrow("moved");
    await expect(screen.edit({ path: a, version: 1, edits: [change], file_id: shown.file_id })).rejects.toThrow("moved");
    expect(written(world, other.file_id)).toMatchObject({ notes: 0, versions: 1 });
    expect((await screen.note({ path: a, ...note, file_id: opened.file_id })).marks).toHaveLength(1);
  });
});

describe("a file replaced while a command runs", () => {
  const commands: [string, (desk: ReturnType<World["client"]>, me: ReviewRef, thread: string, at: string) => Promise<unknown>][] = [
    ["open", (desk, me) => desk.open(me)],
    ["note", (desk, me) => desk.note(me, note)],
    ["edit", (desk, me) => desk.edit(me, { version: 1, edits: [change] })],
    ["keep", (desk, me, thread) => desk.keep(me, thread, 1)],
    ["remove", (desk, me, thread) => desk.remove(me, thread)],
    ["send", (desk, me, thread) => desk.sendEntry(me, thread, { version: 1 })],
    ["save", (desk, me) => desk.recordSave(me)],
    ["suggestion", (desk, me) => desk.suggestionCreate(me, { author: "Editor", kind: "note", page: 1 })],
  ];
  it.each(commands)("never gets this %s, at whatever moment that is", async (_name, run) => {
    for (let moment = 0; ; moment++) {
      const world = reviewStore();
      const file = world.file("old.html", "<p>A</p>");
      const desk = world.client();
      const opened = await desk.open({ path: file });
      const thread = (await desk.note(ref(opened), note)).created_thread_id!;
      if (_name === "open" || _name === "save") writeFileSync(file, "<p>A, saved</p>");
      const own = written(world, opened.file_id);
      const replace = replacer(world, file, opened);
      let reached = false;
      const copy = () => existsSync(file + ".review.json") && readFileSync(file + ".review.json", "utf8");
      let left: string | false = false;
      for (let skip = 0; skip < moment; skip++) world.nexus.next("read", {});
      world.nexus.next("read", { after: async () => {
        reached = true;
        left = copy();
        await replace();
      } });
      const result = await run(desk, ref(opened), thread, file).then(() => "done", String);
      const others = world.nexus.rows("file_identities").filter((row) => row.file_id !== opened.file_id);
      if (!reached) {
        expect(moment).toBeGreaterThan(4);
        break;
      }
      expect(others).toHaveLength(1);
      // The other file has only its own first version.
      expect(written(world, String(others[0].file_id)), `${moment}: ${result}`).toEqual({ notes: 0, versions: 1, suggestions: 0 });
      expect(world.nexus.rows("comment_threads").every((row) => row.subject_key === opened.file_id)).toBe(true);
      // From then on the first file writes no copy there.
      expect(copy(), String(moment)).toBe(left);
      const after = written(world, opened.file_id);
      if (result !== "done" && !result.includes("was saved")) expect(after, `${moment}: ${result}`).toMatchObject({ notes: own.notes, suggestions: own.suggestions });
    }
  }, 60_000);

  it("keeps a stored note with its file, and writes no copy of it beside the other one", async () => {
    const world = reviewStore();
    const file = world.file("old.html", "<p>A</p>");
    const desk = world.client();
    const opened = await desk.open({ path: file });
    world.nexus.next("batch", { after: replacer(world, file, opened) });
    const noted = await desk.note(ref(opened), note);
    expect(noted).toMatchObject({ file_id: opened.file_id, path: path.join(world.folder, "moved-old.html"), marks: [{ number: 1 }] });
    expect(existsSync(file + ".review.json")).toBe(false);
    expect(readFileSync(noted.path + ".review.json", "utf8")).toContain("Only for this file");
  });

  it("is not written to when its folder went to another project meanwhile", async () => {
    const world = reviewStore();
    const file = world.file("a.html", "<p>A</p>");
    const opened = await world.client().open({ path: file });
    const source = { dataHome: path.join(world.folder, "lens"), generation: () => 1, realpath: async (at: string) => at, projects: {
      list: async () => ({ projects: [{ id: "q" }, { id: "p" }] }),
      get: async (id: string) => ({ project: { id }, runtime_links: [], resources: id === "q"
        ? [{ project_id: "q", role: "workspace", kind: "folder", path: world.folder, metadata: {} }] : [] }),
    } } as never;
    const desk = world.client("other", { source });
    await expect(desk.note(ref(opened), note)).rejects.toThrow("belongs to another project now");
    await expect(desk.recordSave(ref(opened))).rejects.toThrow("belongs to another project now");
    expect(world.nexus.rows("file_identities")).toMatchObject([{ file_id: opened.file_id, project_id: "p" }]);
    expect(written(world, opened.file_id)).toEqual({ notes: 0, versions: 1, suggestions: 0 });
  });
});
