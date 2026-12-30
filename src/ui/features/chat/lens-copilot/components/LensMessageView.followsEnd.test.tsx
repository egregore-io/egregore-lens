// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readingPosition, rememberReadingPosition } from "./chatReadingPosition";
import { tellUnfolding } from "@/ui/design/motion/unfolding";
import { LensMessageView } from "./LensMessageView";
vi.mock("@/stores/userActions", () => ({ surfaceUserActionError: vi.fn() }));
const observed: { target: Element; callback: ResizeObserverCallback }[] = [];
beforeEach(() => { observed.length = 0; vi.stubGlobal("ResizeObserver", class { constructor(readonly callback: ResizeObserverCallback) {} observe(target: Element) { observed.push({ target, callback: this.callback }); } unobserve() {} disconnect() {} }); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
const row = { id: "a1", kind: "message", role: "assistant", content: "Done", timestamp: 1 };
const model = (pagination?: object) => ({ bootError: null, canRewind: false, chatId: "c", sessionId: "s", draft: "", inFlight: false, listRewindSnapshots: async () => [], messages: [row], rows: [row],
  ready: true, readonly: false, suggestions: [], toolCalls: [], branchFromMessage() {}, editMessage() {}, inspectAuxiliary() {}, submit() {}, submitText() {}, undoFromMessage() {}, stop() {}, pagination }) as never;

const page = (returnToLatest: (byHand?: boolean) => (() => void) | void, hasAfter = true, more: object = {}) =>
  ({ hasBefore: true, hasAfter, canAutoFillBefore: false, loadingBefore: false, loadBefore: async () => {}, returnToLatest, ...more });

function scroller(initial = { scrollHeight: 1000, clientHeight: 400, scrollTop: 600 }) {
  const el = document.querySelector("[data-lens-copilot-messages]") as HTMLDivElement;
  const g = { ...initial };
  for (const key of Object.keys(g) as (keyof typeof g)[]) {
    Object.defineProperty(el, key, { configurable: true, get: () => g[key], set: (value) => { g[key] = Number(value); } });
  }
  const swipe = (from: number, to: number, top: number, lift = true) => {
    fireEvent.touchStart(el, { touches: [{ clientY: from }] });
    fireEvent.touchMove(el, { touches: [{ clientY: to }] });
    g.scrollTop = top;
    fireEvent.scroll(el);
    if (lift) fireEvent.touchEnd(el, { touches: [] });
  };
  const resize = () => { for (const { target, callback } of observed) callback([{ target } as never], {} as never); };
  const follows = () => {
    const before = g.scrollTop;
    g.scrollHeight += 200;
    resize();
    return g.scrollTop !== before;
  };
  return { el, g, swipe, resize, follows };
}

it("goes for the end once, and gives that up when the reader scrolls up or closes the chat", () => {
  const stop = vi.fn(), go = vi.fn(() => stop);
  const view = render(<LensMessageView viewModel={model(page(go))} />);
  view.rerender(<LensMessageView viewModel={model(page(go))} />);
  expect(go).toHaveBeenCalledTimes(1);
  expect(stop).not.toHaveBeenCalled();
  const s = scroller();
  s.swipe(100, 300, 400);
  expect(stop).toHaveBeenCalledTimes(1);
  s.swipe(300, 100, 600);
  expect(go).toHaveBeenCalledTimes(2);
  view.unmount();
  expect(stop).toHaveBeenCalledTimes(2);
});

it("stops going for the end once the newest messages are there", () => {
  const stop = vi.fn(), go = vi.fn(() => stop);
  const view = render(<LensMessageView viewModel={model(page(go))} />);
  view.rerender(<LensMessageView viewModel={model(page(go, false))} />);
  expect(stop).toHaveBeenCalledTimes(1);
});

it("says that its reader is further up, until they are back or the chat closes", () => {
  const leave = vi.fn(), up = vi.fn(() => leave);
  const view = render(<LensMessageView viewModel={model(page(() => {}, false, { readFurtherUp: up }))} />);
  expect(up).not.toHaveBeenCalled();
  const s = scroller();
  s.swipe(100, 300, 400);
  view.rerender(<LensMessageView viewModel={model(page(() => {}, false, { readFurtherUp: up }))} />);
  expect(up).toHaveBeenCalledTimes(1);
  expect(leave).not.toHaveBeenCalled();
  s.swipe(300, 100, 600);
  expect(leave).toHaveBeenCalledTimes(1);
  s.swipe(100, 300, 400);
  view.unmount();
  expect(leave).toHaveBeenCalledTimes(2);
});

it("offers the way to the end while another reader holds the newest messages back, and asks by hand", () => {
  const go = vi.fn(() => () => {});
  const view = render(<LensMessageView viewModel={model(page(go))} />);
  expect(go).toHaveBeenLastCalledWith(false);
  const button = () => document.querySelector<HTMLButtonElement>("[data-lens-jump-to-latest]");
  expect(button()).toBeNull();
  view.rerender(<LensMessageView viewModel={model(page(go, true, { heldByReader: true }))} />);
  expect(button()!.title).toBe("Jump to latest");
  fireEvent.click(button()!);
  expect(go).toHaveBeenCalledTimes(2);
  expect(go).toHaveBeenLastCalledWith(true);
  view.rerender(<LensMessageView viewModel={model(page(go, false))} />);
  expect(button()).toBeNull();
});

it("does not carry a press over to messages that go missing later", () => {
  const go = vi.fn(() => () => {});
  const view = render(<LensMessageView viewModel={model(page(go, false))} />);
  scroller().swipe(100, 300, 400);
  fireEvent.click(document.querySelector<HTMLButtonElement>("[data-lens-jump-to-latest]")!);
  expect(go).not.toHaveBeenCalled();
  view.rerender(<LensMessageView viewModel={model(page(go))} />);
  expect(go).toHaveBeenCalledTimes(1);
  expect(go).toHaveBeenLastCalledWith(false);
});

it("counts the messages that wait", () => {
  render(<LensMessageView viewModel={model(page(() => {}, true, { heldByReader: true, waitingMessages: 11 }))} />);
  expect(document.querySelector<HTMLButtonElement>("[data-lens-jump-to-latest]")!.title).toBe("Jump to latest · 11 new messages");
});

it("reads on until its screen is full when a long turn is one line, and not while more has no room", async () => {
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(400);
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(300);
  vi.spyOn(HTMLElement.prototype, "scrollTop", "get").mockReturnValue(0);
  const loadBefore = vi.fn(async () => {});
  const at = (canAutoFillBefore = true) => <LensMessageView viewModel={model(page(() => {}, false, { canAutoFillBefore, loadBefore }))} />;
  const view = render(at());
  for (let k = 0; k < 5; k++) { await act(() => new Promise((done) => setTimeout(done, 40))); view.rerender(at()); }
  const read = loadBefore.mock.calls.length;
  expect(read).toBeGreaterThan(3);
  await act(() => new Promise((done) => setTimeout(done, 40)));
  view.rerender(at(false));
  expect(loadBefore).toHaveBeenCalledTimes(read);
});

it("does not move for a reader at the end when rows come in further up", () => {
  let now = 10_000;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  // Where motion is not turned off, new rows are glided to.
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  const frames = vi.spyOn(window, "requestAnimationFrame").mockImplementation(() => 1);
  const older = Array.from({ length: 5 }, (_, index) => ({ ...row, id: `older-${index}` }));
  const drawn = (rows: object[]) => ({ ...(model() as object), rows, messages: rows }) as never;
  const view = render(<LensMessageView viewModel={drawn([row])} />);
  const s = scroller();
  now += 5_000;
  frames.mockClear();
  s.g.scrollHeight = 1500;
  view.rerender(<LensMessageView viewModel={drawn([...older, row])} />);
  s.resize();
  expect(s.g.scrollTop).toBeGreaterThanOrEqual(1100);
});

for (const [name, wait, change] of [
  ["straight away", 100, {}],
  ["after a long coast", 5_000, {}],
  ["while the address bar slides away", 100, { clientHeight: 456 }],
  ["while an answer grows", 100, { scrollHeight: 1030 }],
  ["while a tall row closes", 100, { scrollHeight: 900 }],
] as const) it(`follows again when a swipe reaches the end ${name}`, () => {
  let now = 1000;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  render(<LensMessageView viewModel={model()} />);
  const s = scroller();
  s.swipe(100, 300, 400);
  s.swipe(300, 150, 450);
  now += wait;
  Object.assign(s.g, change);
  s.g.scrollTop = s.g.scrollHeight - s.g.clientHeight;
  fireEvent.scroll(s.el);
  expect(s.follows()).toBe(true);
});

it("follows again when only the taller view puts the reader at the end", () => {
  render(<LensMessageView viewModel={model()} />);
  const s = scroller();
  s.swipe(100, 300, 400);
  s.swipe(300, 150, 550);
  s.g.clientHeight = 450;
  s.resize();
  expect(s.follows()).toBe(true);
});

it("follows again when the finger lifts at the end that moved under it", () => {
  render(<LensMessageView viewModel={model()} />);
  const s = scroller();
  s.swipe(100, 300, 400);
  s.swipe(300, 150, 550, false);
  s.g.clientHeight = 456;
  s.g.scrollTop = 544;
  fireEvent.scroll(s.el);
  fireEvent.touchEnd(s.el, { touches: [] });
  expect(s.follows()).toBe(true);
});

it("stays with a reader whose last gesture went up, wherever the layout puts them", () => {
  render(<LensMessageView viewModel={model()} />);
  const s = scroller();
  s.swipe(300, 100, 600);
  s.swipe(100, 150, 550);
  s.g.scrollHeight = 950;
  fireEvent.scroll(s.el);
  s.resize();
  expect(s.follows()).toBe(false);
});

it("stays with a reader who went down but not to the end", () => {
  render(<LensMessageView viewModel={model()} />);
  const s = scroller();
  s.swipe(100, 300, 400);
  s.swipe(300, 200, 500);
  expect(s.follows()).toBe(false);
});

it("draws some of what stands above the place somebody comes back to, so that nothing has to come in there", () => {
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(400);
  const rows = Array.from({ length: 44 }, (_, n) => ({ id: `m${n}`, kind: "message", role: n % 2 ? "assistant" : "user", content: `Message ${n}`, timestamp: n + 1 }));
  const place = document.createElement("div");
  place.innerHTML = '<div data-reading-row="m24"></div>';
  vi.spyOn(place.firstElementChild!, "getBoundingClientRect").mockReturnValue({ top: 0, bottom: 50, height: 50 } as DOMRect);
  rememberReadingPosition(JSON.stringify([undefined, "s", "long"]), place, 0, undefined, "today");
  render(<LensMessageView viewModel={{ ...(model(page(() => {}, false)) as object), chatId: "long", rows, messages: rows } as never} />);
  const drawn = [...document.querySelectorAll<HTMLElement>("[data-reading-row]")].map((row) => row.dataset.readingRow);
  expect(drawn).toContain("m24");
  expect(drawn.indexOf("m24")).toBeGreaterThan(10);
  // What scrolls by itself while the rows above get their height is not the reader.
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ top: 0, bottom: 50, height: 50 } as DOMRect);
  const s = scroller({ scrollHeight: 4000, clientHeight: 400, scrollTop: 900 });
  const reads = () => readingPosition(JSON.stringify([undefined, "s", "long"]))?.rowId;
  s.g.scrollTop = 1500;
  fireEvent.scroll(s.el);
  expect(reads()).toBe("m24");
  s.swipe(100, 200, 1300);
  expect(reads()).toBe(drawn[0]);
});

it("keeps what somebody reads in its place when rows come in above it, in a list that draws only a part", { timeout: 20_000 }, async () => {
  const HEIGHT = 60;
  const message = (n: number) => ({ id: `m${n}`, kind: "message", role: n % 2 ? "assistant" : "user", content: `Message ${n}`, timestamp: n + 1000 });
  const many = (from: number, to: number) => Array.from({ length: to - from }, (_, k) => message(from + k));
  let top = 0;
  // As a browser does, whoever has scrolled.
  const scrolled = () => { setTimeout(() => document.querySelector("[data-lens-copilot-messages]")?.dispatchEvent(new Event("scroll")), 0); };
  const offset = (el: Element) => { const y = /translateY\((-?[\d.]+)px\)/.exec((el.closest(".lens-copilot__virtual-row") as HTMLElement | null)?.style.transform ?? ""); return y ? Number(y[1]) - top : 0; };
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(400);
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(400);
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(400);
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(20_000);
  vi.spyOn(HTMLElement.prototype, "scrollTop", "get").mockImplementation(() => top);
  vi.spyOn(HTMLElement.prototype, "scrollTop", "set").mockImplementation((value) => { if (value !== top) scrolled(); top = value; });
  vi.stubGlobal("scrollTo", () => {});
  const moves = (to?: ScrollToOptions | number) => { if (typeof to === "object" && to.top !== undefined) { top = to.top; scrolled(); } };
  Object.defineProperty(HTMLElement.prototype, "scrollTo", { configurable: true, value: moves });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this.matches("[data-lens-copilot-messages]")) return { top: 0, bottom: 400, height: 400, width: 400 } as DOMRect;
    const y = offset(this);
    return { top: y, bottom: y + HEIGHT, height: HEIGHT, width: 400 } as DOMRect;
  });
  const settle = () => act(() => new Promise((done) => setTimeout(done, 60)));
  const at = (gap: boolean) => { const rows = [...many(0, 60), ...(gap ? [] : many(60, 100)), ...many(100, 200)]; return <LensMessageView viewModel={{ ...(model(page(() => {}, false)) as object), chatId: "tall", rows, messages: rows } as never} />; };
  const view = render(at(true));
  await settle();
  const el = document.querySelector("[data-lens-copilot-messages]") as HTMLDivElement;
  for (let n = 0; n < 12; n++) { act(() => { fireEvent.wheel(el, { deltaY: -100 }); top = 100; fireEvent.scroll(el); }); await settle(); }
  const first = () => { const row = [...document.querySelectorAll<HTMLElement>("[data-reading-row]")].find((node) => node.getBoundingClientRect().bottom > 0)!; return [row?.dataset.readingRow, Math.round(row?.getBoundingClientRect().top)]; };
  // Down again to a message below the place where some are missing.
  for (let n = 0; n < 60 && !/^m1[1-9]\d$/.test(String(first()[0])); n++) { act(() => { fireEvent.wheel(el, { deltaY: 100 }); top += 300; fireEvent.scroll(el); }); await settle(); }
  await settle();
  const was = first();
  await settle();
  expect(first()).toEqual(was);
  view.rerender(at(false));
  await settle(); await settle();
  expect(was[0]).toMatch(/^m1/);
  // The row that was read stands where it stood.
  const row = [...document.querySelectorAll<HTMLElement>("[data-reading-row]")].find((node) => node.dataset.readingRow === was[0]);
  expect([row?.dataset.readingRow, Math.round(row!.getBoundingClientRect().top)]).toEqual(was);
  Reflect.deleteProperty(HTMLElement.prototype, "scrollTo");
});

it("keeps what somebody reads in its place when answers and steps come in between the top edge and it", async () => {
  const answer = (n: number) => ({ id: `a${n}`, kind: "message", role: "assistant", content: `Answer ${n}`, timestamp: n });
  const steps = (from: number, to: number) => ({ id: `tools:s${from}`, kind: "tool_call_group", timestamp: from,
    calls: Array.from({ length: to - from + 1 }, (_, k) => ({ id: `s${from + k}`, kind: "tool_call", name: "shell", params: {}, status: "done", timestamp: from + k })) });
  let top = 0;
  // Every line is as high as the others.
  const lines = () => [...document.querySelectorAll<HTMLElement>("[data-reading-row]")];
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(200);
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(() => lines().length * 60 + 400);
  vi.spyOn(HTMLElement.prototype, "scrollTop", "get").mockImplementation(() => top);
  vi.spyOn(HTMLElement.prototype, "scrollTop", "set").mockImplementation((value) => { top = value; });
  vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue([{}] as never);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this.matches("[data-lens-copilot-messages]")) return { top: 0, bottom: 200, height: 200 } as DOMRect;
    const at = lines().findIndex((line) => line.contains(this)) * 60 - top;
    return { top: at, bottom: at + 60, height: 60 } as DOMRect;
  });
  const at = (missing: boolean) => {
    const rows = [answer(1), answer(2), ...(missing ? [steps(7, 8)] : [answer(3), answer(4), steps(5, 8)]), ...[9, 10, 11, 12, 13].map(answer)];
    return <LensMessageView viewModel={{ ...(model(page(() => {}, false, { hasBefore: false })) as object), chatId: "inside", rows, messages: rows.filter((one) => one.kind === "message") } as never} />;
  };
  const view = render(at(true));
  const el = document.querySelector("[data-lens-copilot-messages]") as HTMLDivElement;
  await act(() => new Promise((done) => setTimeout(done, 40)));
  act(() => { fireEvent.wheel(el, { deltaY: -100 }); top = 100; fireEvent.scroll(el); });
  const reads = () => document.querySelector<HTMLElement>('[data-chat-row-id="a9"]')!.getBoundingClientRect().top;
  const was = reads();
  view.rerender(at(false));
  await act(() => new Promise((done) => setTimeout(done, 40)));
  act(() => { for (const { target, callback } of observed) callback([{ target } as never], {} as never); });
  expect(document.querySelector('[data-chat-row-id="a3"]')).not.toBeNull();
  expect(reads()).toBe(was);
});

it("keeps what somebody reads in its place when older rows come in that they asked for, and a new answer below", async () => {
  const answer = (n: number) => ({ id: `a${n}`, kind: "message", role: "assistant", content: `Answer ${n}`, timestamp: n });
  const steps = (from: number, to: number) => ({ id: `tools:s${from}`, kind: "tool_call_group", timestamp: from,
    calls: Array.from({ length: to - from + 1 }, (_, k) => ({ id: `s${from + k}`, kind: "tool_call", name: "shell", params: {}, status: "done", timestamp: from + k })) });
  let top = 0;
  // Every line is as high as the others.
  const lines = () => [...document.querySelectorAll<HTMLElement>("[data-reading-row]")];
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(200);
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(() => lines().length * 60 + 400);
  vi.spyOn(HTMLElement.prototype, "scrollTop", "get").mockImplementation(() => top);
  vi.spyOn(HTMLElement.prototype, "scrollTop", "set").mockImplementation((value) => { top = value; });
  vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue([{}] as never);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this.matches("[data-lens-copilot-messages]")) return { top: 0, bottom: 200, height: 200 } as DOMRect;
    const at = lines().findIndex((line) => line.contains(this)) * 60 - top;
    return { top: at, bottom: at + 60, height: 60 } as DOMRect;
  });
  const loadBefore = vi.fn(async () => {});
  const at = (missing: boolean) => {
    const rows = [answer(1), answer(2), ...(missing ? [steps(7, 8)] : [answer(3), answer(4), steps(5, 8)]), ...[9, 10, 11, 12, 13, ...(missing ? [] : [14])].map(answer)];
    return <LensMessageView viewModel={{ ...(model(page(() => {}, false, { hasBefore: missing, loadBefore })) as object), chatId: "inside", rows, messages: rows.filter((one) => one.kind === "message") } as never} />;
  };
  const view = render(at(true));
  const el = document.querySelector("[data-lens-copilot-messages]") as HTMLDivElement;
  await act(() => new Promise((done) => setTimeout(done, 40)));
  act(() => { fireEvent.wheel(el, { deltaY: -100 }); top = 100; fireEvent.scroll(el); });
  const reads = () => document.querySelector<HTMLElement>('[data-chat-row-id="a9"]')!.getBoundingClientRect().top;
  const was = reads();
  expect(loadBefore).toHaveBeenCalled();
  view.rerender(at(false));
  await act(() => new Promise((done) => setTimeout(done, 40)));
  act(() => { for (const { target, callback } of observed) callback([{ target } as never], {} as never); });
  expect(document.querySelector('[data-chat-row-id="a3"]')).not.toBeNull();
  expect(reads()).toBe(was);
});

/** Steps under a heading in the chat, and a press on that heading. */
function steps(el: HTMLElement) {
  const work = document.createElement("div");
  work.innerHTML = '<button aria-expanded="false">Ran 3 commands</button><div></div>';
  el.append(work);
  const place = work.lastElementChild as HTMLElement;
  return { place, press: (open: boolean) => { fireEvent.click(work.firstElementChild!); act(() => tellUnfolding(place, open)); } };
}

it("lets go of the end for steps that the reader opens, and follows again once they are folded", () => {
  render(<LensMessageView viewModel={model()} />);
  const s = scroller();
  expect(s.follows()).toBe(true);
  s.g.scrollTop = 800;
  const { press } = steps(s.el);
  press(true);
  expect(s.follows()).toBe(false);
  press(false);
  s.g.scrollHeight = 1200;
  s.resize();
  expect(s.follows()).toBe(true);
});

it("goes on following when something opens by itself", () => {
  render(<LensMessageView viewModel={model()} />);
  const s = scroller();
  const { place } = steps(s.el);
  act(() => tellUnfolding(place, true));
  expect(s.follows()).toBe(true);
});
