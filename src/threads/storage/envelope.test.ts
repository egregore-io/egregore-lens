import { expect, it, vi } from "vitest";
import type { CommentThread } from "../../runtime/types/comments";
import { describeFile, describeMark, howToAnswer, readCommentMessage, writeCommentMessage, type DescribePlace } from "../commentMessage";
import { entryMessage, placeNow } from "./envelope";

const FILE = "file_" + "a".repeat(32);
const thread = (kind: string, subject: object = {}, more: object = {}) => ({ id: "one", ref: "TH-8", subject_kind: kind, subject_key: FILE,
  subject_ref: null, subject: { kind, fileId: FILE, ...subject }, ...more }) as unknown as CommentThread;
const store = (anchor?: object) => ({ read: vi.fn(async () => ({ rows: anchor ? [{ file_id: FILE, thread_id: "one", ...anchor }] : [],
  revision: 1, truncated: false, seq: 1, elapsedMs: 0, bootEpoch: "b" })) });
const send = (on: CommentThread, describe: DescribePlace, { text, anchor, number = 1, body = "Do they add up?", ...source }: {
  text?: string; anchor?: object; number?: number; body?: string; more?: (thread: string) => string } = {}) =>
  entryMessage(store(anchor), { subject: "s", revision: 1, thread: on }, { address: "TH-8:001", body, number },
    { author: "Owner", describe, ...source, ...(text !== undefined ? { text: async () => text } : {}) }).then(writeCommentMessage);

const NOTES = "---\ntitle: Plan\n---\n# Goals\n\n```\n# no heading\n```\n## Order\n\nCheck the totals\nof the year\n";
const onNotes = thread("file", { path: "/work/notes.md", startLine: 3, endLine: 4, block: "paragraph", anchor: "Check the totals\nof the year" });

it("tells of a file by its path and the lines as they are now", async () => {
  expect(await send(onNotes, describeFile, { text: NOTES })).toBe('Owner, on /work/notes.md:11-12 (TH-8):\n"Do they add up?"\n' + howToAnswer("TH-8:001") + '. More: lens thread history TH-8');
  // Without the file its last known lines are told.
  expect(await send(onNotes, describeFile, { anchor: { start_line: 7, end_line: 7, state: "placed" } })).toContain("on /work/notes.md:7 (TH-8)");
  expect(await send(thread("file", { path: "/work/notes.md", startLine: 1, endLine: 1, block: "file", anchor: "x" }), describeFile, { text: NOTES })).toContain("on /work/notes.md (TH-8)");
});

it("tells of a mock-up by its file and the element in words", async () => {
  const on = { path: "/m/pier.html", version: 1, page: 1, number: 2 };
  expect(await send(thread("file_mark", { ...on, quote: "Book  a\n\"table\"" }), describeMark)).toBe('Owner, on /m/pier.html, "Book a \'table\'" (TH-8):\n"Do they add up?"\n' + howToAnswer("TH-8:001") + '. More: lens thread history TH-8');
  expect(await send(thread("file_mark", on), describeMark)).toContain("on /m/pier.html, page 1 (TH-8)");
});

it("lets a kind of place name itself and say how to look it up", async () => {
  const describe: DescribePlace = async () => ({ on: "Slide 4 of Launch", more: "lens slides show 4" });
  const on = thread("task", {}, { subject_ref: "T-7" });
  expect(await send(on, describe)).toBe('Owner, on Slide 4 of Launch (TH-8):\n"Do they add up?"\n' + howToAnswer("TH-8:001") + '. More: lens slides show 4');
  expect(await send(on, describe, { number: 4 })).toMatch(/More: lens slides show 4, lens thread history TH-8$/);
  expect(await send(on, describe, { more: ref => "C:\\Lens\\" + ref + ".txt" })).toMatch(/Answer with: a message to the person that begins with TH-8:001\. More: C:\\Lens\\TH-8\.txt$/);
});

it("keeps for the history what the message leaves out: the marked text, the headings and the lines as they are now", async () => {
  const at = (text: string, anchor?: object) => placeNow(store(anchor), { subject: "s", revision: 1, thread: onNotes }, async () => text);
  expect(await at(NOTES)).toEqual({ path: "/work/notes.md", lines: { start: 11, end: 12 }, section: ["Goals", "Order"], marked: "Check the totals\nof the year" });
  expect(await at("# Other\n\nNothing of it\n")).toMatchObject({ note: expect.stringContaining("no longer in the file") });
  await expect(placeNow(store({ thread_id: "other", start_line: 1, end_line: 1 }), { subject: "s", revision: 1, thread: onNotes })).rejects.toMatchObject({ kind: "conflict" });
});

it.each(["TH-8", "TH-9:001", "T-7/TH-8:001", "TH-8:000", "TH-8:1", "TH-8:00A"])("refuses an invalid or foreign stored address %s", async address => {
  await expect(entryMessage(store(), { subject: "s", revision: 1, thread: onNotes }, { address, body: "Hi", number: 1 }, { author: "Owner", describe: describeFile })).rejects.toThrow();
});

it("is read by the chat, whatever stands in the comment, also on one line or cut off, and nothing else is taken for one", async () => {
  const body = 'Say "yes".\nReply here. More: later\n(TH-9):\n"x"';
  const whole = await send(onNotes, describeFile, { text: NOTES, body });
  expect(readCommentMessage(whole)).toEqual({ type: "message-thread", source: "file-reader",
    payload: { id: "TH-8", type: "file", seq: 0, content: body, at: "/work/notes.md:11-12" } });
  expect(readCommentMessage(whole.replace(/\s+/g, " "))?.payload).toMatchObject({ id: "TH-8", at: "/work/notes.md:11-12" });
  expect(readCommentMessage(whole.slice(0, 60))?.payload).toMatchObject({ id: "TH-8", type: "file" });
  const ticket = await send(thread("task", {}, { subject_ref: "T-7" }), async () => ({ on: 'T-7 "Ship (now)", In Progress' }));
  expect(readCommentMessage(ticket)).toMatchObject({ source: "action-board", payload: { id: "T-7/TH-8", type: "task", content: "Do they add up?" } });
  for (const other of ["Owner, on it (TH-8)", "Look at /work/notes.md:3", "", "T-7/TH-8:001 done"]) expect(readCommentMessage(other)).toBeNull();
});

it("keeps revision-anchored comments on their line and resolves worktree or quote at send time", async () => {
  const onBranch = thread("file", {
    path: "/repo/app.ts", startLine: 14, endLine: 15, block: "code",
    anchor: "const ready = true;\nreturn ready;", quote: "const ready = true;",
    revision: { commit: "abcdef1234567890", branch: "feat/branch-change" },
  });
  // Unrelated disk text on the main checkout must not relocate or drift a revision-anchored thread.
  expect(await placeNow(store(), { subject: "s", revision: 1, thread: onBranch }, async () => "different main checkout\n"))
    .toEqual({
      path: "/repo/app.ts",
      lines: { start: 14, end: 15 },
      revision: { commit: "abcdef1234567890", branch: "feat/branch-change" },
      marked: "const ready = true;",
    });
  // When a worktree holds the branch, the envelope points at that worktree path + branch + commit + line.
  const withWorktree = writeCommentMessage(await entryMessage(
    store(),
    { subject: "s", revision: 1, thread: onBranch },
    { address: "TH-8:001", body: "Check this.", number: 1 },
    {
      author: "Operator",
      describe: describeFile,
      text: async () => "different main checkout\n",
      worktreeAt: async (_path, branch) => (branch === "feat/branch-change" ? "/wt/branch/app.ts" : null),
    },
  ));
  expect(withWorktree).toContain("on /wt/branch/app.ts:14-15 (feat/branch-change @ abcdef123) (TH-8)");
  // When no worktree holds the branch, the envelope carries path + branch + commit + line + quote.
  const withoutWorktree = writeCommentMessage(await entryMessage(
    store(),
    { subject: "s", revision: 1, thread: onBranch },
    { address: "TH-8:001", body: "Check this.", number: 1 },
    {
      author: "Operator",
      describe: describeFile,
      text: async () => "different main checkout\n",
      worktreeAt: async () => null,
    },
  ));
  expect(withoutWorktree).toContain('on /repo/app.ts:14-15 (feat/branch-change @ abcdef123) — "const ready = true;" (TH-8)');
});
