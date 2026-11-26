// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { createRef } from "react";
import { StatusRingGlyph } from "../../primitives/display/StatusRing";
import { StyledRow, TicketPresenter, activityTone } from "../index";

afterEach(cleanup);

it("gives an interactive row its density, selection and keyboard activation", () => {
  const press = vi.fn();
  render(
    <StyledRow density="compact" selected onPress={press}>
      Entry
    </StyledRow>,
  );
  const row = screen.getByRole("button");
  expect(row.dataset.density).toBe("compact");
  expect(row.dataset.selected).toBe("true");
  fireEvent.keyDown(row, { key: "Enter" });
  expect(press).toHaveBeenCalledTimes(1);
});

it("keeps disabled native buttons out of activation", () => {
  const click = vi.fn();
  render(
    <StyledRow as="button" disabled onClick={click}>
      Open
    </StyledRow>,
  );
  const button = screen.getByRole("button") as HTMLButtonElement;
  expect(button.tagName).toBe("BUTTON");
  fireEvent.click(button);
  expect(click).not.toHaveBeenCalled();
});

it.each(["row", "card"] as const)(
  "leaves %s ticket actions under feature control",
  (variant) => {
    const press = vi.fn();
    const frame = createRef<HTMLDivElement>();
    render(
      <TicketPresenter ref={frame} variant={variant} selected data-testid="ticket">
        <button onClick={press}>Nested</button>
      </TicketPresenter>,
    );
    const ticket = screen.getByTestId("ticket");
    expect(frame.current).toBe(ticket);
    expect(ticket.dataset.variant).toBe(variant);
    expect(ticket.dataset.selected).toBe("true");
    expect(ticket.hasAttribute("role")).toBe(false);
    expect(ticket.hasAttribute("tabindex")).toBe(false);
    fireEvent.click(screen.getByRole("button"));
    expect(press).toHaveBeenCalledTimes(1);
  },
);

it.each([
  [
    "neutral",
    [
      "backlog",
      "todo",
      "cancelled",
      "note",
      "status_change",
      "assignee_change",
      "ticket_created",
      "document_added",
      "link_added",
      "unfamiliar",
    ],
  ],
  [
    "warning",
    [
      "in_progress",
      "started",
      "held",
      "decision_asked",
      "decision_changed",
      "decision_reopened",
    ],
  ],
  ["accent", ["in_review", "sent_to_review", "discussion_opened"]],
  ["good", ["done", "passed", "shipped", "ticket_closed", "decision_answered"]],
  ["danger", ["blocked", "decision_withdrawn"]],
] as const)(
  "assigns %s to corresponding activity and board states",
  (tone, kinds) => {
    for (const kind of kinds) expect(activityTone(kind)).toBe(tone);
  },
);

it("keeps review and blocked progress shapes distinct while inheriting shared inks", () => {
  const view = render(
    <>
      <StatusRingGlyph stage="in_review" />
      <StatusRingGlyph stage="blocked" />
    </>,
  );
  const [review, blocked] = view.container.querySelectorAll("svg");
  expect(review.dataset.activityTone).toBe("accent");
  expect(blocked.dataset.activityTone).toBe("danger");
  expect(review.querySelectorAll("circle")).toHaveLength(2);
  expect(blocked.querySelectorAll("circle")).toHaveLength(3);
  expect(review.querySelector("circle")?.getAttribute("stroke")).toBe(
    "var(--activity-ink)",
  );
});

it.each(["button", "a"] as const)(
  "leaves nested %s clicks and key defaults to the nested control",
  (tag) => {
    const press = vi.fn();
    const click = vi.fn();
    const child =
      tag === "button" ? (
        <button onClick={click}>Nested</button>
      ) : (
        <a href="#nested" onClick={click}>
          Nested
        </a>
      );
    render(
      <StyledRow onPress={press} aria-label="Row">
        {child}
      </StyledRow>,
    );
    const nested = screen.getByText("Nested");
    expect(fireEvent.keyDown(nested, { key: " " })).toBe(true);
    expect(fireEvent.keyDown(nested, { key: "Enter" })).toBe(true);
    fireEvent.click(nested);
    expect(click).toHaveBeenCalledTimes(1);
    expect(press).not.toHaveBeenCalled();
  },
);

it.each([
  ["review", "accent"],
  ["verdict", "good"],
  ["column_waiting", "warning"],
  ["column_done", "good"],
  ["ready", "good"],
  ["column_review", "accent"],
  ["waiting", "warning"],
  ["working", "accent"],
  ["active", "warning"],
  ["urgent", "warning"],
  ["minor", "neutral"],
])("uses the shared tone for dashboard kind %s", (kind, tone) => {
  expect(activityTone(kind)).toBe(tone);
});
