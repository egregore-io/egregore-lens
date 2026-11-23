// @vitest-environment jsdom
// A received message that opens with quotes renders quote cards, not markup.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/stores/workbench/explorer", () => ({ requestExplorerFileOpen: vi.fn() }));
vi.mock("@/ui/workbench/routing", () => ({ requestPaneActivation: vi.fn() }));

import { ChatTurn } from "../rows/ChatTurn";
import { ChatQuoteNavigationContext } from "./ChatQuoteCards";
import { composeQuotedMessage, type ChatQuote } from "./chatQuotes";

afterEach(cleanup);

const QUOTE: ChatQuote = {
  id: "q1",
  rowId: "r1",
  text: "the stall is a queue deadlock\non same-second sends",
  author: "falcon",
  authorKind: "agent",
  timestamp: Date.UTC(2026, 10, 23, 6, 2),
  messageId: "m_4079e6ae",
  where: { kind: "channel", name: "nexus-dev" },
};
const WIRE = composeQuotedMessage([QUOTE], "can you prove it?");

describe("quoted message rendering", () => {
  it.each(["user", "assistant"])("draws the quote card and the body for a %s message", (role) => {
    const view = render(<ChatTurn role={role} content={WIRE} timestamp={1} />);
    const card = view.container.querySelector("figure.lens-chat-quote");
    expect(card).not.toBeNull();
    expect(card!.querySelector("figcaption")!.textContent).toContain("falcon");
    expect(card!.querySelector("figcaption")!.textContent).toContain("#nexus-dev");
    expect(card!.querySelector("blockquote")!.textContent).toBe(
      "the stall is a queue deadlock\non same-second sends",
    );
    expect(screen.getByText("can you prove it?")).toBeTruthy();
    expect(view.container.textContent).not.toContain("> Quoting");
    expect(view.container.textContent).not.toContain("Quoting falcon");
  });

  it("opens the quoted message from the attribution when it is in this transcript", () => {
    const reveal = vi.fn();
    render(
      <ChatQuoteNavigationContext.Provider
        value={{ canReveal: (id) => id === "m_4079e6ae", reveal }}
      >
        <ChatTurn role="user" content={WIRE} timestamp={1} />
      </ChatQuoteNavigationContext.Provider>,
    );
    fireEvent.click(screen.getByRole("button", { name: /fink/ }));
    expect(reveal).toHaveBeenCalledWith("m_4079e6ae");
  });

  it("keeps the attribution as plain text when the original is not here", () => {
    render(<ChatTurn role="user" content={WIRE} timestamp={1} />);
    expect(screen.queryByRole("button", { name: /fink/ })).toBeNull();
  });

  it("renders an ordinary message without quote cards", () => {
    const view = render(<ChatTurn role="user" content={"> just a blockquote\n\nhi"} timestamp={1} />);
    expect(view.container.querySelector("figure.lens-chat-quote")).toBeNull();
  });
});
