// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { carryReadingPosition, forgetReadingPosition, messagePlace, readingPosition, rememberReadingPosition } from "./chatReadingPosition";

/** A scroller of 800 px whose turns stand where they are said to. */
function chat(turns: { row: string; top: number; height: number; message?: string; told?: string }[]) {
  const scroller = document.createElement("div");
  const box = (node: HTMLElement, top: number, height: number) => {
    node.getBoundingClientRect = () => new DOMRect(0, top, 600, height);
    node.getClientRects = () => [new DOMRect(0, top, 600, height)] as unknown as DOMRectList;
  };
  box(scroller, 0, 800);
  Object.defineProperty(scroller, "clientHeight", { value: 800 });
  for (const { row, top, height, message, told } of turns) {
    const turn = document.createElement("div");
    turn.dataset.readingRow = row;
    const inside = document.createElement("div");
    if (message) inside.dataset.chatRowId = message;
    if (told) inside.dataset.chatRowIds = told;
    turn.append(inside);
    for (const node of [turn, inside]) box(node, top, height);
    scroller.append(turn);
  }
  return scroller;
}

describe("the reading place across versions of the chat", () => {
  afterEach(() => forgetReadingPosition("chat"));

  it("is told by the message one reads", () => {
    const read = (turns: Parameters<typeof chat>[0]) => {
      rememberReadingPosition("chat", chat(turns), 0, undefined, "sleek");
      return readingPosition("chat")!.message;
    };
    // The end of an answer at the top edge is not what one reads; one that fills the view is.
    expect(read([{ row: "a", top: -200, height: 230, message: "a" }, { row: "q", top: 60, height: 50, message: "q" }])).toEqual({ id: "q", offset: 60 });
    expect(read([{ row: "a", top: -200, height: 900, message: "a" }, { row: "q", top: 720, height: 50, message: "q" }])).toEqual({ id: "a", offset: -200 });
  });
  it("is carried to the turn that holds the message in the other one", () => {
    rememberReadingPosition("chat", chat([{ row: "q", top: 60, height: 50, message: "q" }]), 0, undefined, "sleek");
    const other = chat([{ row: "step", top: 300, height: 400, message: "q" }]);
    const found = messagePlace(other, "q")!;
    expect(carryReadingPosition("chat", readingPosition("chat")!, found.turn, found.place, "detailed")).toMatchObject({ rowId: "step", offset: 60, version: "detailed" });
    expect(readingPosition("chat")!.version).toBe("detailed");
  });
  it("finds a message that is told in one line with others", () => {
    const place = messagePlace(chat([{ row: "a", top: 90, height: 30, told: "x y" }]), "y");
    expect(place!.place.top).toBe(90);
    expect(messagePlace(chat([{ row: "a", top: 90, height: 30, told: "x y" }]), "z")).toBeNull();
  });
});
