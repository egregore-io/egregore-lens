import { expect, it } from "vitest";
import { noteSent, oncePerQuestion, unanswered, type AskedAgain } from "./askedAgain";
import type { NexusConversationRow } from "./chatContract";

const row = (key: string, body: string, more: Partial<NexusConversationRow> = {}): NexusConversationRow =>
  ({ key, body, mine: true, author: "", authorKind: "human", sessionId: "s", when: 1, ...more });
const answer = row("a", "Hi", { mine: false, authorKind: "codex" });
const bodies = (rows: readonly NexusConversationRow[]) => rows.map(item => item.body);

const PROMPT = "Your role is Builder. Hello";

it("shows a message once however often it was asked", () => {
  const rows = [row("1", "Hello"), row("2", PROMPT, { when: 11 }), row("3", PROMPT, { when: 21 })];
  const sent = new Map([[PROMPT, [{ at: 10, of: "Hello" }, { at: 20, of: "Hello" }]]]);
  expect(bodies(oncePerQuestion(rows, sent))).toEqual(["Hello"]);
  expect(bodies(oncePerQuestion([...rows, answer], sent))).toEqual(["Hello", "Hi"]);
});

it("never hides what somebody writes anew in the same words", () => {
  const chats = new Map<string, AskedAgain>();
  // Twice by hand, without asking again.
  noteSent(chats, "chat", "yes", undefined, 1);
  noteSent(chats, "chat", "yes", undefined, 2);
  const byHand = [row("1", "yes", { when: 1 }), row("2", "yes", { when: 2 })];
  expect(oncePerQuestion(byHand, chats.get("chat"))).toEqual(byHand);
  // Then asked again: only that one takes the place of the one before it.
  noteSent(chats, "chat", "yes", "yes", 3);
  const asked = [...byHand, row("3", "yes", { when: 3 }), { ...answer, when: 4 }];
  expect(bodies(oncePerQuestion(asked, chats.get("chat")))).toEqual(["yes", "yes", "Hi"]);
  // And again by hand after the answer, twice.
  noteSent(chats, "chat", "yes", undefined, 5);
  noteSent(chats, "chat", "yes", undefined, 6);
  const anew = [...asked, row("5", "yes", { when: 5 }), row("6", "yes", { when: 6 })];
  expect(bodies(oncePerQuestion(anew, chats.get("chat")))).toEqual(["yes", "yes", "Hi", "yes", "yes"]);
  expect(oncePerQuestion(byHand, chats.get("another"))).toBe(byHand);
});

it("never puts a message in the place of one in other words", () => {
  const chats = new Map<string, AskedAgain>();
  noteSent(chats, "chat", "yes", "yes", 2);
  // The try before it is not there: its row came late, or was cut off with the older ones.
  const rows = [row("1", "and the other thing"), row("2", "yes", { when: 2 }), row("3", "yes", { when: 3 })];
  expect(bodies(oncePerQuestion(rows, chats.get("chat")))).toEqual(["and the other thing", "yes"]);
});

it("finds the last message without an answer", () => {
  expect(unanswered([row("1", "a"), answer])).toBeNull();
  expect(unanswered([row("1", "a"), answer, row("2", "b")])?.body).toBe("b");
  expect(unanswered([row("1", "a"), row("2", "", { mine: false }), row("3", "note", { mine: false, systemLine: true })])?.body).toBe("a");
  expect(unanswered([])).toBeNull();
});
