// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";

beforeEach(() => window.localStorage.clear());
afterEach(() => { vi.unstubAllGlobals(); });

/** Another page of Lens, with storage in common. */
async function page() {
  vi.resetModules();
  return import("./unsentText");
}

const rows = (left: Array<{ key: string; value: unknown }>) => left.map(({ key, value }) => [key, value]);

it("drops a pending storage flush when its window closes", async () => {
  const frame = document.createElement("iframe");
  document.body.appendChild(frame);
  const flushStorage = vi.fn(async () => true);
  vi.stubGlobal("lensElectron", { flushStorage });
  const lens = await page();
  const original = window;
  try {
    vi.stubGlobal("window", frame.contentWindow);
    lens.keepUnsent("comment:pending", "draft");
    expect(frame.contentWindow!.localStorage.length).toBe(1);
  } finally {
    vi.stubGlobal("window", original);
    frame.remove();
  }
  await new Promise(resolve => setTimeout(resolve, 350));
  expect(flushStorage).not.toHaveBeenCalled();
});

it("hands on what a page that is gone has left until it is done with, and not its own", async () => {
  const first = await page();
  first.keepUnsent("ticket:a", { text: "Half a sentence" });
  expect(await first.takeLeftUnsent("ticket:")).toEqual([]);
  const second = await page();
  expect(await second.takeLeftUnsent("comment:")).toEqual([]);
  // A stop before it is done with leaves it for the next one.
  expect(rows(await second.takeLeftUnsent("ticket:"))).toEqual([["ticket:a", { text: "Half a sentence" }]]);
  const [left] = await (await page()).takeLeftUnsent("ticket:");
  left!.done();
  expect(await (await page()).takeLeftUnsent("ticket:")).toEqual([]);
});

it("keeps the texts of two pages under one key apart", async () => {
  const first = await page();
  const second = await page();
  first.keepUnsent("ticket:a", "one");
  second.keepUnsent("ticket:a", "two");
  second.keepUnsent("ticket:a", null);
  second.keepUnsent("ticket:a", "two again");
  expect(rows(await (await page()).takeLeftUnsent("ticket:")).map(([, value]) => value).sort()).toEqual(["one", "two again"]);
});

it("leaves the text of a page that still runs alone", async () => {
  const held: string[] = [];
  vi.stubGlobal("navigator", { locks: {
    request: async (name: string) => { held.push(name); return new Promise(() => undefined); },
    query: async () => ({ held: held.map(name => ({ name })) }),
  } });
  const first = await page();
  first.keepUnsent("ticket:a", "typing");
  const second = await page();
  expect(await second.takeLeftUnsent("ticket:")).toEqual([]);
  held.length = 0;
  expect(await second.takeLeftUnsent("ticket:")).toHaveLength(1);
});

it("does without storage, and forgets what it cannot read", async () => {
  window.localStorage.setItem("lens.unsent:ticket:a@gone", "{");
  const lens = await page();
  expect(await lens.takeLeftUnsent("ticket:")).toEqual([]);
  expect(window.localStorage.length).toBe(0);
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new DOMException("full"); });
  expect(() => lens.keepUnsent("ticket:a", "x")).not.toThrow();
  vi.restoreAllMocks();
});

it("asks for what is typed to be on disk soon, and not at every key", async () => {
  vi.useFakeTimers();
  const flushStorage = vi.fn(async () => true);
  vi.stubGlobal("lensElectron", { flushStorage });
  const lens = await page();
  for (const text of ["a", "ab", "abc"]) lens.keepUnsent("ticket:a", text);
  expect(flushStorage).not.toHaveBeenCalled();
  vi.advanceTimersByTime(300);
  expect(flushStorage).toHaveBeenCalledOnce();
  lens.keepUnsent("ticket:a", "abcd");
  vi.advanceTimersByTime(300);
  expect(flushStorage).toHaveBeenCalledTimes(2);
  vi.useRealTimers();
});

it("leaves nothing readable on a phone", async () => {
  document.documentElement.setAttribute("data-lens-mobile", "");
  const lens = await page();
  lens.keepUnsent("ticket:a", "Private");
  expect(window.localStorage.length).toBe(0);
  document.documentElement.removeAttribute("data-lens-mobile");
});

it("signals a restart veto when localStorage write fails until saved or discarded", async () => {
  const durableDraftUnsafe = vi.fn();
  vi.stubGlobal("lensElectron", { durableDraftUnsafe });
  const lens = await page();
  const spy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new DOMException("quota", "QuotaExceededError");
  });

  lens.keepUnsent("chat:a", "unsaved text");
  expect(durableDraftUnsafe.mock.calls).toEqual([[true]]);

  // A subsequent failing write stays vetoed without spamming duplicate IPC.
  lens.keepUnsent("chat:a", "still unsaved");
  expect(durableDraftUnsafe.mock.calls).toEqual([[true]]);

  // Once durable write succeeds again, the veto clears.
  spy.mockRestore();
  lens.keepUnsent("chat:a", "saved now");
  expect(durableDraftUnsafe.mock.calls).toEqual([[true], [false]]);

  // Failing again and discarding via null also clears the veto.
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new DOMException("quota", "QuotaExceededError");
  });
  lens.keepUnsent("chat:b", "temporary");
  expect(durableDraftUnsafe.mock.calls).toEqual([[true], [false], [true]]);
  lens.keepUnsent("chat:b", null);
  expect(durableDraftUnsafe.mock.calls).toEqual([[true], [false], [true], [false]]);
  vi.restoreAllMocks();
});

it("signals a restart veto when flushStorage fails while unsent text is kept", async () => {
  vi.useFakeTimers();
  const durableDraftUnsafe = vi.fn();
  const flushStorage = vi.fn()
    .mockResolvedValueOnce(false)
    .mockResolvedValueOnce(true);
  vi.stubGlobal("lensElectron", { flushStorage, durableDraftUnsafe });
  const lens = await page();

  lens.keepUnsent("chat:a", "typed text");
  await vi.advanceTimersByTimeAsync(300);
  expect(durableDraftUnsafe.mock.calls).toEqual([[true]]);

  lens.keepUnsent("chat:a", "typed text more");
  await vi.advanceTimersByTimeAsync(300);
  expect(durableDraftUnsafe.mock.calls).toEqual([[true], [false]]);
  vi.useRealTimers();
});
