// @vitest-environment jsdom
// Older messages in a long chat whose turns are arranged, as in Obsidian Deco.

import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { ChatMessage } from "@/lib/types";
import type { LensChatViewModel } from "../adapters/chatContractAdapter";
import { LensMessageView } from "./LensMessageView";

vi.mock("@/stores/userActions", () => ({ surfaceUserActionError: vi.fn() }));
vi.mock("@/ui/features/chat/versions/chatVersion", async (original) => ({
  ...(await original<object>()),
  useChatVersion: () => "detailed",
}));

const observers: Array<{ callback: ResizeObserverCallback; targets: Element[]; self: ResizeObserver }> = [];
class ResizeObserverStub implements ResizeObserver {
  private entry: { callback: ResizeObserverCallback; targets: Element[]; self: ResizeObserver };
  constructor(callback: ResizeObserverCallback) {
    this.entry = { callback, targets: [], self: this };
    observers.push(this.entry);
  }
  observe(target: Element) { this.entry.targets.push(target); }
  unobserve() {}
  disconnect() {}
}
vi.stubGlobal("ResizeObserver", ResizeObserverStub);

function messages(from: number, count: number): Array<ChatMessage & { kind: "message" }> {
  return Array.from({ length: count }, (_, at) => ({
    id: `row-${from + at}`, kind: "message" as const, role: (from + at) % 2 ? "assistant" as const : "user" as const,
    content: `Words ${from + at}`, timestamp: 1_700_000_000_000 + (from + at) * 1000,
  }));
}

function model(rows: ReturnType<typeof messages>, pagination: LensChatViewModel["pagination"]): LensChatViewModel {
  return {
    bootError: null, canRewind: false, chatId: "chat-arranged", draft: "", inFlight: false,
    listRewindSnapshots: async () => [], messages: rows as ChatMessage[], ready: true, readonly: false,
    rows, sessionId: "s_arranged", suggestions: [], toolCalls: [], branchFromMessage: vi.fn(),
    editMessage: vi.fn(), inspectAuxiliary: vi.fn(), submit: vi.fn(), pagination,
  } as unknown as LensChatViewModel;
}

afterEach(cleanup);

it("takes older messages into a long arranged chat without drawing for ever", async () => {
  const wait = (ms = 30) => act(async () => { await new Promise((done) => setTimeout(done, ms)); });
  const loadBefore = vi.fn(async () => undefined);
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  const newer = messages(200, 160);
  const view = render(<LensMessageView viewModel={model(newer, { hasBefore: true, loadingBefore: false, loadBefore })} />);
  const scroller = view.container.querySelector("[data-lens-copilot-messages]") as HTMLElement;
  let top = 13_800;
  for (const [name, value] of [["clientHeight", 600], ["offsetHeight", 600], ["scrollHeight", 14_400]] as const) {
    Object.defineProperty(scroller, name, { configurable: true, value });
  }
  Object.defineProperty(scroller, "scrollTop", { configurable: true, get: () => top, set: (next: number) => { top = next; } });
  await wait();
  act(() => { fireEvent.keyDown(scroller, { key: "Home" }); });
  for (let at = 0; at < 12 && !loadBefore.mock.calls.length; at += 1) {
    top = 0;
    act(() => { fireEvent.scroll(scroller); });
    await wait(25);
  }
  expect(loadBefore).toHaveBeenCalled();
  act(() => {
    for (const { callback, targets, self } of observers) for (const target of targets) {
      const size = [{ inlineSize: 760, blockSize: 600 }];
      callback([{ target, contentRect: { width: 760, height: 600 }, borderBoxSize: size, contentBoxSize: size, devicePixelContentBoxSize: [] } as unknown as ResizeObserverEntry], self);
    }
  });
  view.rerender(<LensMessageView viewModel={model(newer, { hasBefore: true, loadingBefore: true, loadBefore })} />);
  view.rerender(<LensMessageView viewModel={model([...messages(100, 100), ...newer], { hasBefore: true, loadingBefore: false, loadBefore })} />);
  await wait(60);
  expect(errors.mock.calls.flat().map(String).filter((text) => /Maximum update depth/.test(text))).toEqual([]);
  expect(view.container.querySelectorAll(".lens-copilot__virtual-row").length).toBeGreaterThan(0);
});
