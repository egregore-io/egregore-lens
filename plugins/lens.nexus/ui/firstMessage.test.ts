import { expect, it } from "vitest";
import type { NexusConversationRow } from "./chatContract";
import { withFirstMessage } from "./firstMessage";

const first = { prompt: "Load skills: a\n\nHello", text: "Hello", when: 5 };
const row = (key: string, body: string, mine = false): NexusConversationRow =>
  ({ key, body, mine, author: "", authorKind: mine ? "human" : "codex", sessionId: "s", when: 6 });
const open = (rows: NexusConversationRow[]) => withFirstMessage(rows, first, "operator", "s").map(r => r.body);

it("opens an empty chat with the person's words", () => {
  expect(open([])).toEqual(["Hello"]);
});
it("shows those words in place of the recorded launch prompt, then the answer", () => {
  expect(open([row("1", first.prompt, true)])).toEqual(["Hello"]);
  expect(open([row("1", first.prompt, true), row("2", "Hi")])).toEqual(["Hello", "Hi"]);
  expect(open([row("1", "Hi")])).toEqual(["Hello", "Hi"]);
});
it("leaves every other chat as it is", () => {
  const rows = [row("1", "Something else", true)];
  expect(withFirstMessage(rows, first, "operator", "s")).toBe(rows);
  expect(withFirstMessage(rows, undefined, "operator", "s")).toBe(rows);
});
it("shows the setup line of an agent started without a message as a quiet step", () => {
  const setup = "Your role is Reviewer.\nLoad skills: a, b";
  for (const known of [undefined, { prompt: setup, text: "", when: 5 }]) {
    const rows = withFirstMessage([row("1", setup, true), row("2", "Hi"), row("3", "Go", true)], known, "operator", "s");
    expect(rows.map(r => r.body)).toEqual(["Loads its skills", "Hi", "Go"]);
    expect(rows.map(r => r.mine)).toEqual([false, false, true]);
    expect(rows[0]).toMatchObject({ key: "1", systemLine: true });
  }
  expect(open([row("1", "Load skills: a\n\nSomething else", true)])).toEqual(["Load skills: a\n\nSomething else"]);
});
