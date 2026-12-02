// @vitest-environment jsdom
import { useRef, useState } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuxActionCardFrame, AuxActionCardPager } from "./AuxActionCardFrame";

afterEach(cleanup);

function CollapsibleCardHarness({
  initialExpanded = true,
  restoreFocusOnBodyClose = true,
}: {
  initialExpanded?: boolean;
  restoreFocusOnBodyClose?: boolean;
}) {
  const [expanded, setExpanded] = useState(initialExpanded);
  const toggleRef = useRef<HTMLButtonElement | null>(null);

  return (
    <AuxActionCardFrame
      role="group"
      aria-label="Approval card"
      data-testid="card-root"
      data-custom="ok"
      titleToggleRef={toggleRef}
      expanded={expanded}
      restoreFocusOnBodyClose={restoreFocusOnBodyClose}
      onEscapeCollapse={expanded ? () => setExpanded(false) : undefined}
      leading={<span data-testid="card-leading">Kicker</span>}
      title={
        <button
          ref={toggleRef}
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded((open) => !open)}
        >
          Card title
        </button>
      }
      meta={<span data-testid="card-meta">Meta info</span>}
      actions={
        <button
          type="button"
          onClick={() => setExpanded((open) => !open)}
        >
          Toggle header action
        </button>
      }
      bodyId="card-body-id"
    >
      <div>
        <button type="button" onClick={() => setExpanded(false)}>
          Finish inside body
        </button>
        <input
          aria-label="Child input"
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
            }
          }}
        />
      </div>
    </AuxActionCardFrame>
  );
}

function PagerHarness({
  count = 3,
  format = "slash",
}: {
  count?: number;
  format?: "slash" | "of";
}) {
  const [index, setIndex] = useState(0);
  return (
    <AuxActionCardFrame
      role="group"
      aria-label={`Item ${index + 1}`}
      title={<span>{`Card ${index + 1}`}</span>}
      pager={
        <AuxActionCardPager
          index={index}
          count={count}
          format={format}
          prevLabel="Previous item"
          nextLabel="Next item"
          onPrev={index > 0 ? () => setIndex((value) => value - 1) : undefined}
          onNext={
            index < count - 1 ? () => setIndex((value) => value + 1) : undefined
          }
        />
      }
    >
      <p>{`Body ${index + 1}`}</p>
    </AuxActionCardFrame>
  );
}

describe("AuxActionCardFrame", () => {
  it("renders leading, title, meta, pager, actions, body, and pass-through attributes", () => {
    render(
      <AuxActionCardFrame
        role="group"
        aria-label="Shared action card"
        data-testid="shared-card"
        data-kind="demo"
        leading={<span>Lead</span>}
        title={<span>Title</span>}
        meta={<span>Summary</span>}
        pager={
          <AuxActionCardPager
            index={0}
            count={2}
            onNext={vi.fn()}
            prevLabel="Prev card"
            nextLabel="Next card"
          />
        }
        actions={<button type="button">Dismiss</button>}
        bodyId="shared-body"
        bodyDataAttributes={{ "data-placement": "dock" }}
      >
        <p>Card body content</p>
      </AuxActionCardFrame>,
    );

    const card = screen.getByTestId("shared-card");
    expect(card.getAttribute("role")).toBe("group");
    expect(card.getAttribute("aria-label")).toBe("Shared action card");
    expect(card.getAttribute("data-aux-action-card")).toBe("");
    expect(card.getAttribute("data-kind")).toBe("demo");
    expect(card.getAttribute("data-expanded")).toBe("true");
    expect(screen.getByText("Lead")).toBeTruthy();
    expect(screen.getByText("Title")).toBeTruthy();
    expect(screen.getByText("Summary")).toBeTruthy();
    expect(screen.getByText("1/2")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Dismiss" })).toBeTruthy();
    expect(screen.getByText("Card body content")).toBeTruthy();

    const body = document.getElementById("shared-body");
    expect(body?.getAttribute("data-placement")).toBe("dock");
  });

  it("omits the header cleanly when showHeader is false", () => {
    const { container } = render(
      <AuxActionCardFrame showHeader={false} title={<span>Hidden title</span>}>
        <p>Visible body</p>
      </AuxActionCardFrame>,
    );

    expect(screen.queryByText("Hidden title")).toBeNull();
    expect(container.querySelector(".lens-aux-action-card-head")).toBeNull();
    expect(screen.getByText("Visible body")).toBeTruthy();
  });

  it("collapses on Escape, consumes the event, returns focus to titleToggleRef, and ignores Escape once collapsed", () => {
    render(<CollapsibleCardHarness />);

    const titleBtn = screen.getByRole("button", { name: "Card title" });
    const bodyBtn = screen.getByRole("button", { name: "Finish inside body" });
    bodyBtn.focus();
    expect(document.activeElement).toBe(bodyBtn);

    const escapeWhileOpen = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      bodyBtn.dispatchEvent(escapeWhileOpen);
    });

    expect(escapeWhileOpen.defaultPrevented).toBe(true);
    expect(screen.queryByRole("button", { name: "Finish inside body" })).toBeNull();
    expect(document.activeElement).toBe(titleBtn);

    // Once collapsed, Escape must not be swallowed so outer handlers (e.g. floating window) still receive it.
    const escapeWhileCollapsed = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      titleBtn.dispatchEvent(escapeWhileCollapsed);
    });
    expect(escapeWhileCollapsed.defaultPrevented).toBe(false);
  });

  it("respects defaultPrevented from child Escape handlers without collapsing", () => {
    render(<CollapsibleCardHarness />);
    const childInput = screen.getByRole("textbox", { name: "Child input" });
    childInput.focus();
    fireEvent.keyDown(childInput, { key: "Escape" });

    expect(screen.getByRole("button", { name: "Finish inside body" })).toBeTruthy();
  });

  it("rescues focus to titleToggleRef when body closes while focused without stealing focus from header actions", () => {
    render(<CollapsibleCardHarness />);

    // Closing from inside the body rescues focus onto the title toggle.
    const bodyBtn = screen.getByRole("button", { name: "Finish inside body" });
    bodyBtn.focus();
    fireEvent.click(bodyBtn);
    expect(screen.queryByRole("button", { name: "Finish inside body" })).toBeNull();
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Card title" }),
    );

    // Reopen, then collapse from a live header button: focus stays on the header button.
    const headerBtn = screen.getByRole("button", {
      name: "Toggle header action",
    });
    fireEvent.click(headerBtn);
    expect(screen.getByRole("button", { name: "Finish inside body" })).toBeTruthy();

    headerBtn.focus();
    fireEvent.click(headerBtn);
    expect(screen.queryByRole("button", { name: "Finish inside body" })).toBeNull();
    expect(document.activeElement).toBe(headerBtn);
  });

  it("keeps AuxActionCardPager buttons mounted and retains keyboard focus across middle and boundary steps", () => {
    render(<PagerHarness count={3} format="slash" />);

    const prevBtn = screen.getByRole("button", {
      name: "Previous item",
    }) as HTMLButtonElement;
    const nextBtn = screen.getByRole("button", {
      name: "Next item",
    }) as HTMLButtonElement;

    expect(screen.getByText("1/3")).toBeTruthy();
    expect(prevBtn.disabled).toBe(true);
    expect(nextBtn.disabled).toBe(false);

    // 1/3 -> 2/3: Next stays mounted and keeps keyboard focus.
    nextBtn.focus();
    fireEvent.click(nextBtn);
    expect(screen.getByText("2/3")).toBeTruthy();
    expect(nextBtn.isConnected).toBe(true);
    expect(prevBtn.isConnected).toBe(true);
    expect(document.activeElement).toBe(nextBtn);

    // 2/3 -> 3/3: Next hits disabled end boundary, focus shifts cleanly to enabled Prev button.
    fireEvent.click(nextBtn);
    expect(screen.getByText("3/3")).toBeTruthy();
    expect(nextBtn.disabled).toBe(true);
    expect(prevBtn.disabled).toBe(false);
    expect(document.activeElement).toBe(prevBtn);

    // 3/3 -> 2/3 -> 1/3: Prev stays focused in middle, then shifts to enabled Next at start boundary.
    fireEvent.click(prevBtn);
    expect(screen.getByText("2/3")).toBeTruthy();
    expect(document.activeElement).toBe(prevBtn);
    fireEvent.click(prevBtn);
    expect(screen.getByText("1/3")).toBeTruthy();
    expect(prevBtn.disabled).toBe(true);
    expect(nextBtn.disabled).toBe(false);
    expect(document.activeElement).toBe(nextBtn);
  });

  it("supports 'of' counter format and omits pager when count <= 1", () => {
    const view = render(<PagerHarness count={2} format="of" />);
    expect(screen.getByText("1 of 2")).toBeTruthy();
    view.rerender(<PagerHarness count={1} format="of" />);
    expect(screen.queryByRole("button", { name: "Next item" })).toBeNull();
  });

  it("supports labeled variant with mounted buttons, boundary focus handoff, and press guard gating", () => {
    let allowNext = true;
    const onPressStart = vi.fn();

    function LabeledPagerHarness() {
      const [index, setIndex] = useState(0);
      return (
        <AuxActionCardPager
          variant="labeled"
          index={index}
          count={3}
          onPrev={index > 0 ? () => setIndex((i) => i - 1) : undefined}
          onNext={index < 2 ? () => setIndex((i) => i + 1) : undefined}
          prevLabel="Previous"
          nextLabel="Next"
          prevTitle="Previous question"
          nextTitle="Next question"
          countAriaLabel={`Question ${index + 1} of 3`}
          onPressStart={onPressStart}
          canActivate={(dir) => (dir === "next" ? allowNext : true)}
        />
      );
    }

    render(<LabeledPagerHarness />);
    const prevBtn = screen.getByRole("button", { name: "Previous" }) as HTMLButtonElement;
    const nextBtn = screen.getByRole("button", { name: "Next" }) as HTMLButtonElement;
    expect(prevBtn.disabled).toBe(true);
    expect(nextBtn.disabled).toBe(false);
    expect(screen.getByLabelText("Question 1 of 3").textContent).toBe("1/3");

    // Blocked activation does not advance or move focus.
    allowNext = false;
    nextBtn.focus();
    fireEvent.pointerDown(nextBtn);
    fireEvent.click(nextBtn);
    expect(onPressStart).toHaveBeenCalledWith("next", { kind: "pointer" });
    expect(screen.getByText("1/3")).toBeTruthy();

    // Allowed steps keep buttons mounted and hand off focus cleanly at both boundaries.
    allowNext = true;
    fireEvent.click(nextBtn);
    expect(screen.getByText("2/3")).toBeTruthy();
    expect(document.activeElement).toBe(nextBtn);

    fireEvent.click(nextBtn);
    expect(screen.getByText("3/3")).toBeTruthy();
    expect(nextBtn.isConnected).toBe(true);
    expect(nextBtn.disabled).toBe(true);
    expect(document.activeElement).toBe(prevBtn);

    fireEvent.click(prevBtn);
    expect(screen.getByText("2/3")).toBeTruthy();
    expect(document.activeElement).toBe(prevBtn);

    fireEvent.click(prevBtn);
    expect(screen.getByText("1/3")).toBeTruthy();
    expect(prevBtn.disabled).toBe(true);
    expect(document.activeElement).toBe(nextBtn);

    // Repeated held Space/Enter keydowns must not re-arm onPressStart and are prevented.
    onPressStart.mockClear();
    const initialSpace = new KeyboardEvent("keydown", {
      key: " ",
      repeat: false,
      bubbles: true,
      cancelable: true,
    });
    nextBtn.dispatchEvent(initialSpace);
    expect(onPressStart).toHaveBeenCalledTimes(1);
    expect(onPressStart).toHaveBeenCalledWith("next", { kind: "key", key: " " });

    const repeatedSpace = new KeyboardEvent("keydown", {
      key: " ",
      repeat: true,
      bubbles: true,
      cancelable: true,
    });
    nextBtn.dispatchEvent(repeatedSpace);
    expect(repeatedSpace.defaultPrevented).toBe(true);
    expect(onPressStart).toHaveBeenCalledTimes(1);

    const repeatedEnter = new KeyboardEvent("keydown", {
      key: "Enter",
      repeat: true,
      bubbles: true,
      cancelable: true,
    });
    nextBtn.dispatchEvent(repeatedEnter);
    expect(repeatedEnter.defaultPrevented).toBe(true);
    expect(onPressStart).toHaveBeenCalledTimes(1);
  });
});
