import { afterEach, expect, it, vi } from "vitest";
import { leaveChatPlace, openChatAtPlace, provideChatOrigin, readChatPlace, returnFromChat, settleChatPlace } from ".";

const scout = { name: "scout", agentId: "a_scout" };
let stop: (() => void) | undefined;
afterEach(() => { stop?.(); stop = undefined; leaveChatPlace(); });

it("keeps the place and the way back, and goes back once", () => {
  const back = vi.fn();
  stop = provideChatOrigin(() => ({ title: "Browser", back }));
  expect(openChatAtPlace(scout, { key: "q1", messageId: "m1" }, () => true)).toBe(true);
  expect(readChatPlace()).toMatchObject({ agent: "scout", settled: false, question: { key: "q1" }, origin: { title: "Browser" } });
  settleChatPlace();
  expect(readChatPlace()).toMatchObject({ settled: true, origin: { title: "Browser" } });
  returnFromChat();
  expect(back).toHaveBeenCalledOnce();
  expect(readChatPlace()).toBeNull();
});

it("keeps nothing of a chat that did not open", () => {
  expect(openChatAtPlace(scout, null, () => false)).toBe(false);
  expect(readChatPlace()).toBeNull();
  expect(() => openChatAtPlace(scout, null, () => { throw new Error("no"); })).toThrow("no");
  expect(readChatPlace()).toBeNull();
});
