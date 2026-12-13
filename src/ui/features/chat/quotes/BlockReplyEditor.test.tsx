// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { BlockReplyEditor } from "./BlockReplyEditor";
import { ChatItemReplyTray } from "./ChatQuoteCards";
import type { ChatItemReply } from "./chatQuotes";

const label = "2. Projects work without the Board";
const item: ChatItemReply = {
  label, id: "second", instance: "i", rowId: "row", messageId: "m",
  start: 2, end: 2, answer: "", revision: 0,
  quote: { id: "q", rowId: "row", text: label, author: "Sam", authorKind: "agent",
    timestamp: null, messageId: "m", where: null },
};

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it("reserves space for a labelled phone reply in its own item and keeps Done separate from Send", () => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  const onChange = vi.fn(), onClose = vi.fn();
  render(<ol><li data-list-item-reply=""><button>Reply</button>Projects</li><li>Next</li></ol>);
  const anchor = screen.getByText("Reply");
  render(<BlockReplyEditor {...{ item, anchor, onChange, onClose }} />);
  const field = screen.getByRole("textbox");
  expect(field.closest("li")).toBe(anchor.closest("li"));
  expect(screen.getByText(label)).toBeTruthy();
  expect(document.activeElement).toBe(field);
  fireEvent.change(field, { target: { value: "Yes" } });
  expect(onChange).toHaveBeenCalledWith("second", "Yes");
  fireEvent.keyDown(field, { key: "Enter", shiftKey: true });
  expect(onClose).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Done editing reply" }));
  expect(onClose).toHaveBeenCalledTimes(1);
});

it("desktop Done advances like Enter without removing the answer", () => {
  const onAdvance = vi.fn(), onRemove = vi.fn();
  render(<ChatItemReplyTray items={[item]} onAnswer={vi.fn()} {...{ onAdvance, onRemove }} />);
  fireEvent.click(screen.getByRole("button", { name: "Done editing reply" }));
  expect(onAdvance).toHaveBeenCalledWith(item.id);
  expect(onRemove).not.toHaveBeenCalled();
});
