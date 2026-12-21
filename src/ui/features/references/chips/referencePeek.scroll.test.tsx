// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { PEEK_OPEN_DELAY_MS, ReferencePeek } from "./ReferencePeek";

afterEach(cleanup);

function fixture() {
  render(
    <>
      <div data-testid="feed" style={{ overflowY: "auto" }}>
        <ReferencePeek label="scribe preview" target={{ kind: "person", name: "scribe" }} actions={{}}>
          <button type="button">scribe</button>
        </ReferencePeek>
        <div data-testid="next-row">Next row</div>
      </div>
      <div data-testid="other" style={{ overflowY: "auto" }}>Another pane</div>
    </>,
  );
  return screen.getByRole("button", { name: "scribe" });
}

const hover = (element: HTMLElement) => fireEvent.pointerEnter(element, { pointerType: "mouse" });
const waitForHoverDelay = () => act(async () => {
  await new Promise(resolve => window.setTimeout(resolve, PEEK_OPEN_DELAY_MS + 50));
});

describe("reference peeks in a scrolling pane", () => {
  it.each(["wheel", "scrollbar"])("dismisses on %s scroll and waits for a fresh hover", async method => {
    const trigger = fixture();
    hover(trigger);
    const card = await screen.findByRole("tooltip");
    fireEvent.wheel(card, { deltaY: 24 });
    fireEvent.scroll(card);
    expect(screen.getByRole("tooltip")).toBe(card);

    const other = screen.getByTestId("other");
    fireEvent.wheel(other, { deltaY: 48 });
    fireEvent.scroll(other);
    expect(screen.getByRole("tooltip")).toBeTruthy();

    if (method === "wheel") fireEvent.wheel(screen.getByTestId("next-row"), { deltaY: 48 });
    else fireEvent.scroll(screen.getByTestId("feed"));
    expect(screen.queryByRole("tooltip")).toBeNull();
    fireEvent.pointerMove(trigger, { pointerType: "mouse" });
    await waitForHoverDelay();
    expect(screen.queryByRole("tooltip")).toBeNull();

    fireEvent.pointerLeave(trigger, { pointerType: "mouse" });
    hover(trigger);
    expect(await screen.findByRole("tooltip")).toBeTruthy();
  });

  it("cancels an open delay when the chip's container scrolls", async () => {
    hover(fixture());
    fireEvent.scroll(screen.getByTestId("feed"));
    await waitForHoverDelay();
    expect(screen.queryByRole("tooltip")).toBeNull();
  });
});
