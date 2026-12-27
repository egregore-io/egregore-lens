import { expect, it } from "vitest";
import { COMMENT_MESSAGE_PATTERN, describeElement, discussionsIn, historyCommand, howToAnswer, MOST_MESSAGE, readCommentMessage, writeCommentMessage, writeCommentMessages } from "./commentMessage";

const PAGE = "/m/pier.html";
const comment = (thread: string, entry: string, words: string, on = PAGE + ', "Header"') =>
  ({ author: "Owner", on, thread, comment: words, address: `${thread}:${entry}`, more: historyCommand(thread), command: true });
const whole = (body: string) => new RegExp("^" + COMMENT_MESSAGE_PATTERN + "$").test(body);
const words = (body: string) => readCommentMessage(body)?.payload.content;

it("says of one comment who, where and what, without a number", () => {
  expect(writeCommentMessage(comment("TH-8", "001", "Thinner"))).toBe(
    `Owner, on ${PAGE}, "Header" (TH-8):\n"Thinner"\n${howToAnswer("TH-8:001")}. More: lens thread history TH-8`);
});

it("says how many there are, and gives each its own address", () => {
  const body = writeCommentMessages([comment("TH-8", "002", "Thinner"), { ...comment("TH-8", "003", "And lower"), attachments: [{ name: "a.png" }] }]);
  expect(body).toBe([`Owner, 2 comments on ${PAGE}, "Header" (TH-8):`, '"Thinner"', howToAnswer("TH-8:002") + ".", "",
    '"And lower"', "Attached: a.png", howToAnswer("TH-8:003") + ".", "More: lens thread history TH-8"].join("\n"));
  expect(whole(body)).toBe(true);
  expect(readCommentMessage(body)?.payload).toMatchObject({ id: "TH-8", type: "file_mark", at: PAGE, content: "Thinner\n\nAnd lower" });
});

it("names the place of each when they are in several discussions", () => {
  const body = writeCommentMessages([comment("TH-8", "001", "Thinner"), comment("TH-9", "001", "Wider", PAGE + ", page 1")]);
  expect(body.split("\n").filter((line) => /\(TH-/.test(line) && !line.startsWith("Answer"))).toEqual([
    `Owner, 2 comments on ${PAGE} (TH-8, TH-9):`, `On ${PAGE}, "Header" (TH-8):`, `On ${PAGE}, page 1 (TH-9):`]);
  expect(body.split("\n").at(-1)).toBe("More: lens thread history TH-8, lens thread history TH-9");
  expect([whole(body), words(body), discussionsIn(body)]).toEqual([true, "Thinner\n\nWider", ["TH-8", "TH-9"]]);
});

it("names what a plugin shows by its title and its link, and reads both again", async () => {
  const { on } = await describeElement(async () => { throw new Error("There is no file"); },
    { kind: "element", title: 'Queue "messages" safely', link: "lens://project/p/sketch/a:12" });
  const body = writeCommentMessage(comment("TH-8", "001", "Not yet", on));
  expect(body.split("\n")[0]).toBe(`Owner, on "Queue 'messages' safely", lens://project/p/sketch/a:12 (TH-8):`);
  expect(whole(body)).toBe(true);
  expect(readCommentMessage(body)).toEqual({ type: "message-thread", source: "element", payload: {
    id: "TH-8", type: "element", seq: 0, content: "Not yet", title: "Queue 'messages' safely", link: "lens://project/p/sketch/a:12" } });
  // Of several discussions on it, the place all have in common is still that link.
  expect(writeCommentMessages([comment("TH-8", "001", "A", on), comment("TH-9", "001", "B", on)]).split("\n")[0])
    .toBe(`Owner, 2 comments on "Queue 'messages' safely", lens://project/p/sketch/a:12 (TH-8, TH-9):`);
});

it.each([
  ["Fix issue (TH-42)", "lens://project/p/sketch/a"],
  ["Fix issue", "lens://project/p/sketch/(TH-42)"],
  ["Fix (TH-42): On the pier (TH-43)", "lens://project/p/sketch/a,TH-44)"],
])("takes no number in the title %s or the link %s for a discussion", async (title, link) => {
  const { on } = await describeElement(async () => { throw new Error("There is no file"); }, { kind: "element", title, link });
  const one = writeCommentMessage(comment("TH-8", "001", "See (TH-45), and\nMore: TH-46", on));
  expect(discussionsIn(one)).toEqual(["TH-8"]);
  expect(readCommentMessage(one)?.payload).toMatchObject({ id: "TH-8", title, link });
  const several = writeCommentMessages([comment("TH-8", "001", "A", on), comment("TH-9", "001", "B", on), comment("TH-10", "001", "C", PAGE + ", page 1")]);
  expect(discussionsIn(several)).toEqual(["TH-8", "TH-9", "TH-10"]);
  expect(readCommentMessage(several)?.payload.id).toBe("TH-8");
});

it("leaves out whole comments when it gets too long, says so, and ends with the command for all", () => {
  const body = writeCommentMessages([1, 2, 3, 4, 5].map((n) => comment("TH-8", "00" + n, String(n).repeat(3500))));
  expect(body.length).toBeLessThanOrEqual(MOST_MESSAGE);
  expect(body.split("\n")[0]).toBe(`Owner, 5 comments, 3 shown here, on ${PAGE}, "Header" (TH-8):`);
  expect(body.split("\n").at(-1)).toBe("More: lens thread history TH-8");
  expect(body).toContain("3".repeat(3500) + '"');
  expect(body).not.toContain("4444");
  expect(whole(body)).toBe(true);
});

it("carries the longest comment that can be written in full, and cuts only what is longer than a message", () => {
  expect(writeCommentMessage(comment("TH-8", "001", "x".repeat(8000)))).toContain("x".repeat(8000) + '"');
  const body = writeCommentMessage(comment("TH-8", "001", "x".repeat(20_000)));
  expect(body.length).toBeLessThanOrEqual(MOST_MESSAGE);
  expect(body).toMatch(/x…"\n[^\n]*\. More: lens thread history TH-8$/);
});
