import { describe, expect, it } from "vitest";
import { codeOf, FIRST_TEXT, freshHook, IN_USE, journey, PLACES, type Hooks, type Outcome } from "./messageLine";

/** Follows a message to its end. `allowed` is what the person answers. */
function follow(text: string, hooks: Hooks, allowed = true): Outcome {
  const steps = journey(text, hooks);
  let next = steps.next(), last: Outcome | undefined;
  while (!next.done) { last = next.value.outcome; next = steps.next(last.waits ? allowed : undefined); }
  return last!;
}
describe("a message on the line", () => {
  it("goes all the way when nothing stands on it", () => {
    expect(follow(FIRST_TEXT, {})).toMatchObject({ see: "Answered", read: FIRST_TEXT, asked: 2, command: "rm -r build", ran: true, ended: true });
  });
  it("is asked only once when nothing has to be run", () => {
    expect(follow("Hello", {})).toMatchObject({ see: "Answered", asked: 1, answer: "Understood: Hello" });
    expect(follow("Hello", {}).ran).toBeUndefined();
  });
  it("reads what the hook made of it", () => {
    expect(follow(FIRST_TEXT, { 0: freshHook(0, "change") })).toMatchObject({ read: "Delete the old build. The password is •••.", changed: true });
    expect(follow(IN_USE[0].text, IN_USE[0].hooks).read).toBe("make it 24 on Nexus");
  });
  it("is stopped only where the text says what the hook looks for", () => {
    expect(follow("Please deploy it", { 0: freshHook(0, "stop") })).toMatchObject({ see: "Refused", cut: 0, asked: 0 });
    expect(follow("Hello", { 0: freshHook(0, "stop") }).see).toBe("Answered");
    expect(follow("Hello", { 3: freshHook(3, "stop") })).toMatchObject({ refusedModel: true, cut: 3, asked: 0 });
    expect(follow("Hello", { 4: freshHook(4, "stop") })).toMatchObject({ endedOnTheWay: true, cut: 4 });
  });
  it("tells the truth about a crash at each moment", () => {
    expect(follow("Hello", { 0: freshHook(0, "crash") }).see).toBe("No receipt");
    expect(follow("Hello", { 1: freshHook(1, "crash") })).toMatchObject({ see: "Answered", note: expect.stringContaining("carries on") });
    expect(follow("Hello", { 2: freshHook(2, "crash") })).toMatchObject({ see: "Outcome unknown", asked: 0 });
  });
  it("runs the command only when the person allows it", () => {
    const { text, hooks } = IN_USE[3];
    expect(follow(text, hooks, true).ran).toBe(true);
    expect(follow(text, hooks, false)).toMatchObject({ ran: false, asked: 1 });
  });
  it("has code for every tool a place takes, but not for a crash", () => {
    PLACES.forEach(({ takes }, at) => takes.forEach(tool => expect(Boolean(codeOf(at, freshHook(at, tool)))).toBe(tool !== "crash")));
  });
});
