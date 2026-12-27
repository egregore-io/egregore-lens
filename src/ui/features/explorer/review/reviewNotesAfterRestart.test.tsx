// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from "vitest";
import type { ReviewNoteDraft } from "./reviewDraftContext";

beforeEach(() => window.localStorage.clear());

/** Lens started anew, with the same storage. */
async function lens() {
  vi.resetModules();
  const { reviewNoteDrafts } = await import("./reviewNoteDrafts");
  const runtime = {};
  return (path: string) => reviewNoteDrafts(runtime, path);
}
const soon = () => new Promise((done) => setTimeout(done, 5));
const anchor = { page: 1, x: 1, y: 2, width: 3, height: 4, key: "rail" };
const FILE = "C:\\work\\pier@home.html";
const note = (words: string, replies: Record<string, string> = {}): ReviewNoteDraft =>
  ({ draft: { anchor, version: 2 }, composerTexts: { "draft-3": words, ...replies } });

it("has the new note with its place, and the replies, of the same file only", async () => {
  (await lens())(FILE).set(note("Narrow the rail", { a: "Half a reply" }));
  const after = await lens();
  const heard = vi.fn();
  after(FILE).onRestored!(heard);
  after("other.html");
  await soon();
  expect(after(FILE).get()).toEqual(note("Narrow the rail", { a: "Half a reply" }));
  expect(heard).toHaveBeenCalledExactlyOnceWith(after(FILE).get());
  expect(after("other.html").get()).toBeNull();
});

it("forgets what was saved or cleared, and a pin without words", async () => {
  const before = (await lens())(FILE);
  before.set(note("Narrow the rail"));
  before.set(note(" "));
  expect(window.localStorage.length).toBe(0);
  before.set(note("Narrow the rail"));
  before.set(null);
  expect(window.localStorage.length).toBe(0);
});

it("drops neither what is written now nor what two windows had", async () => {
  (await lens())(FILE).set(note("One", { a: "Same reply" }));
  const second = (await lens())(FILE);
  second.set(note("Two", { a: "Same reply" }));
  await soon();
  const after = (await lens())(FILE);
  after.set(note("Now"));
  await soon();
  const { composerTexts } = after.get()!;
  expect(composerTexts["draft-1"]!.split("\n\n")).toEqual(expect.arrayContaining(["Now", "One", "Two"]));
  expect(composerTexts.a).toBe("Same reply");
});
