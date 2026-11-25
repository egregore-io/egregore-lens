// @vitest-environment jsdom
// A message reference lands on its row even when the row is outside the
// transcript's drawn window: the landing asks the transcript to reveal it
// (its own row reveal), then marks it once drawn (found by hand in the review
// copy, 2026-11-25: an older loaded message was not in the DOM).
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ChatRowRevealContext } from "@/ui/features/chat/lens-copilot/revealChatRow";
import { ReferenceLanding } from "./components/Conversation";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it("reveals a row that is not drawn, then marks it once, and lands again on a new click", () => {
  vi.useFakeTimers();
  const container = document.createElement("div");
  document.body.append(container);
  const scrolled = vi.fn();
  const reveal = vi.fn((rowId: string) => {
    if (container.querySelector("[data-chat-row-id]")) return;
    const row = document.createElement("div");
    row.dataset.chatRowId = rowId;
    row.scrollIntoView = scrolled;
    container.append(row);
  });
  const value = { reveal, subscribe: () => () => undefined };
  const ref = { current: container };
  const view = render(
    <ChatRowRevealContext.Provider value={value}>
      <ReferenceLanding landingKey="m_1#1" rowKey="message:m_1" container={ref} />
    </ChatRowRevealContext.Provider>,
  );
  expect(reveal).toHaveBeenCalledWith("message:m_1");
  act(() => { vi.advanceTimersByTime(100); });
  const row = container.querySelector<HTMLElement>("[data-chat-row-id]")!;
  expect(row.dataset.referenceLanded).toBe("true");
  expect(scrolled).toHaveBeenCalledTimes(1);
  act(() => { vi.advanceTimersByTime(2500); });
  expect(row.dataset.referenceLanded).toBeUndefined();
  // The same landing does not repeat; a new click (new landing key) lands again.
  view.rerender(
    <ChatRowRevealContext.Provider value={value}>
      <ReferenceLanding landingKey="m_1#1" rowKey="message:m_1" container={ref} />
    </ChatRowRevealContext.Provider>,
  );
  expect(scrolled).toHaveBeenCalledTimes(1);
  view.rerender(
    <ChatRowRevealContext.Provider value={value}>
      <ReferenceLanding landingKey="m_1#2" rowKey="message:m_1" container={ref} />
    </ChatRowRevealContext.Provider>,
  );
  expect(scrolled).toHaveBeenCalledTimes(2);
  container.remove();
});

it("gives up after a bounded number of tries when the row never appears", () => {
  vi.useFakeTimers();
  const container = document.createElement("div");
  const reveal = vi.fn();
  render(
    <ChatRowRevealContext.Provider value={{ reveal, subscribe: () => () => undefined }}>
      <ReferenceLanding landingKey="m_2#1" rowKey="message:m_2" container={{ current: container }} />
    </ChatRowRevealContext.Provider>,
  );
  act(() => { vi.advanceTimersByTime(10_000); });
  expect(reveal).toHaveBeenCalledTimes(30);
});
