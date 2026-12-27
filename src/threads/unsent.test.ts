import { expect, it } from "vitest";
import { unsentComments, type SavedComment } from "./unsent";

const comment = (number: number, answers: (string | null)[] = [], body = "Comment " + number): SavedComment => ({ number, answers, body });
const numbers = (...comments: SavedComment[]) => unsentComments(comments, (item) => item).map(({ number }) => number);

it("are all of them, in the order in which they were written, also before one that was taken", () => {
  expect(numbers(comment(4), comment(1), comment(2, ["failed"]), comment(3, ["accepted_by_bus"]))).toEqual([1, 2, 4]);
});

it("leave out what somebody has, and what may have arrived", () => {
  expect(numbers(comment(1, ["accepted_by_bus", "failed"]), comment(2, ["delivered"]), comment(3, ["unknown"]), comment(4, [null]), comment(5, ["failed"]))).toEqual([5]);
});

it("leave out one that was refused and asked again in the same words, but not the person's own repetition", () => {
  expect(numbers(comment(1, ["failed"], "Wider"), comment(2, ["accepted_by_bus"], "Wider"))).toEqual([]);
  expect(numbers(comment(1, [], "Wider"), comment(2, [], "Wider"))).toEqual([1, 2]);
});
