// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WordFade } from "./wordFade";

class Marks extends Set<{ startContainer: Text; startOffset: number; endOffset: number }> {}
const all = new Map<string, Marks>();
let frames: FrameRequestCallback[] = [];
let now = 0;
const hidden = () => [...all].flatMap(([name, marks]) => name.endsWith("-0") ? [...marks] : [])
  .map(({ startContainer, startOffset, endOffset }) => startContainer.data.slice(startOffset, endOffset)).join("");
const marked = () => [...all.values()].reduce((sum, marks) => sum + marks.size, 0);
const goTo = (time: number) => { now = time; for (const frame of frames.splice(0)) frame(time); };
const told = () => new Promise((done) => setTimeout(done));

beforeEach(() => {
  now = 1000;
  frames = [];
  vi.stubGlobal("CSS", { highlights: all });
  vi.stubGlobal("Highlight", Marks);
  vi.stubGlobal("StaticRange", class { constructor(made: object) { Object.assign(this, made); } });
  vi.stubGlobal("CSSStyleSheet", class { insertRule() {} });
  Object.defineProperty(document, "adoptedStyleSheets", { configurable: true, writable: true, value: [] });
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  vi.stubGlobal("requestAnimationFrame", (run: FrameRequestCallback) => frames.push(run));
  vi.stubGlobal("cancelAnimationFrame", () => {});
  vi.spyOn(performance, "now").mockImplementation(() => now);
  Element.prototype.animate = (() => ({ playState: "running", cancel() {} })) as unknown as typeof Element.prototype.animate;
});
afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(Element.prototype, "animate");
});

function answer(html: string) {
  const root = document.createElement("div");
  root.innerHTML = html;
  document.body.append(root);
  return root;
}

it("only the words that have just come are hidden, and all are there in the end", async () => {
  const root = answer(`<p>${"old words ".repeat(60)}</p>`);
  const fade = new WordFade(root);
  fade.set(true);
  expect(marked()).toBe(0);
  root.firstChild!.appendChild(document.createTextNode("three new words"));
  await told();
  expect(hidden()).toBe("three new words");
  goTo(1200);
  expect(hidden()).not.toContain("three");
  goTo(3000);
  expect(marked()).toBe(0);
  fade.stop();
});

it("an answer that ends still shows its last words one after the other, and one that is closed leaves no mark", async () => {
  const root = answer("<p>Yes </p>");
  const fade = new WordFade(root);
  fade.set(true);
  fade.set(false);
  // What is done is drawn by other elements.
  root.innerHTML = "<p><b>Yes </b></p>";
  await told();
  expect(hidden()).toBe("Yes ");
  fade.stop();
  expect(marked()).toBe(0);
});

it("when very much arrives at once the end of the answer is there within a moment", async () => {
  const root = answer("<p>Yes </p>");
  const fade = new WordFade(root);
  fade.set(true);
  root.firstChild!.appendChild(document.createTextNode("word ".repeat(150_000)));
  await told();
  expect(hidden().split(" ").length).toBeLessThan(100);
  fade.set(false);
  goTo(now + 1200);
  expect(marked()).toBe(0);
  fade.stop();
});
