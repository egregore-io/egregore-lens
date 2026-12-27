// @vitest-environment jsdom
// Somebody reads further up in a very long chat: older rows come in, and live ones at the same time.
// The drawing has to come to rest after each, in every way a chat can be arranged.

import { Profiler } from "react";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { LensChatViewModel } from "../adapters/chatContractAdapter";
import { LensMessageView } from "./LensMessageView";

const arranged = vi.hoisted(() => ({ as: "sleek" }));
vi.mock("@/stores/userActions", () => ({ surfaceUserActionError: vi.fn() }));
vi.mock("@/ui/features/chat/versions/chatVersion", async (original) => ({ ...(await original<object>()), useChatVersion: () => arranged.as }));
vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

/** A question, some steps and an answer, over and over. */
const rows = (from: number, to: number) => Array.from({ length: to - from }, (_, index) => {
  const at = from + index;
  const common = { id: `row-${at}`, timestamp: 1_700_000_000_000 + at * 1000 };
  return at % 6 === 0 || at % 6 === 5
    ? { ...common, kind: "message", role: at % 6 ? "assistant" : "user", content: `Words ${at}` }
    : { ...common, kind: "tool_call", name: "shell", params: {}, status: "done" };
});

it.each(["today", "sleek", "detailed"])("comes to rest each time older and live rows come into a chat of 1200, arranged as %s", async (as) => {
  arranged.as = as;
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  const loadBefore = vi.fn(async () => undefined);
  let draws = 0;
  const view = (from: number, to: number, loadingBefore = false) => {
    const all = rows(from, to);
    const viewModel = {
      bootError: null, canRewind: false, chatId: "long", draft: "", inFlight: true, listRewindSnapshots: async () => [], ready: true, readonly: false,
      rows: all, messages: all.filter(({ kind }) => kind === "message"), sessionId: "long", suggestions: [], toolCalls: [],
      branchFromMessage: vi.fn(), editMessage: vi.fn(), inspectAuxiliary: vi.fn(), submit: vi.fn(), pagination: { hasBefore: true, loadingBefore, loadBefore },
    } as unknown as LensChatViewModel;
    return <Profiler id="chat" onRender={() => { draws += 1; }}><LensMessageView viewModel={viewModel} /></Profiler>;
  };
  const wait = (ms: number) => act(async () => { await new Promise((done) => setTimeout(done, ms)); });
  const { container, rerender } = render(view(1200, 2400));
  const scroller = container.querySelector("[data-lens-copilot-messages]") as HTMLElement;
  let top = 47_000;
  for (const [name, value] of [["clientHeight", 600], ["offsetHeight", 600], ["scrollHeight", 48_000]] as const) Object.defineProperty(scroller, name, { configurable: true, value });
  Object.defineProperty(scroller, "scrollTop", { configurable: true, get: () => top, set: (next: number) => { top = next; } });
  await wait(30);
  let [from, to] = [1200, 2400];
  for (let page = 0; page < 3; page += 1) {
    const asked = loadBefore.mock.calls.length;
    act(() => { fireEvent.keyDown(scroller, { key: "Home" }); });
    for (let turn = 0; turn < 100 && loadBefore.mock.calls.length === asked; turn += 1) { top = 0; act(() => { fireEvent.scroll(scroller); }); await wait(20); }
    expect(loadBefore.mock.calls.length).toBeGreaterThan(asked);
    rerender(view(from, to, true));
    draws = 0;
    rerender(view(from, to += 1, true));
    rerender(view(from -= 100, to += 1));
    rerender(view(from, to += 1));
    await wait(400);
    expect(draws).toBeLessThan(40);
    draws = 0;
    await wait(200);
    expect(draws).toBe(0);
  }
  expect(errors.mock.calls.flat().map(String).filter((said) => said.includes("Maximum update depth"))).toEqual([]);
}, 60_000);
