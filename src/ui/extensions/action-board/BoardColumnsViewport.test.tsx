// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { BoardColumnsViewport } from "./BoardColumnsViewport";

afterEach(cleanup);

it("pins the header and editor footer to the visible page edges when an intermediate frame has no vertical scroll", () => {
  render(
    <div data-testid="page" style={{ overflowY: "auto" }}>
      <div style={{ overflowY: "auto" }}>
        <BoardColumnsViewport className="lens-project-action-board" columnClassName="lens-project-action-column"
          columns={[]} columnProps={() => { throw new Error("No columns"); }}>
          {() => null}
        </BoardColumnsViewport>
      </div>
    </div>,
  );
  const page = screen.getByTestId("page");
  const lane = screen.getByRole("region", { name: "Status columns" });
  const frame = lane.parentElement!.parentElement!;
  for (const [node, top, height, content] of [
    [page, 60, 400, 1500], [frame, -100, 1200, 1200], [lane, -100, 1200, 1200],
  ] as const) {
    node.getBoundingClientRect = () => new DOMRect(0, top, 600, height);
    Object.defineProperties(node, { clientHeight: { value: height }, scrollHeight: { value: content } });
  }
  fireEvent.scroll(page);
  expect(lane.style.getPropertyValue("--board-visible-top")).toBe("160px");
  expect(lane.style.getPropertyValue("--board-visible-bottom")).toBe("640px");
});
