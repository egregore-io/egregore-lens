// @vitest-environment jsdom
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useNavigationHotkeys } from "./useNavigationHotkeys";

afterEach(cleanup);

function Harness(props: Parameters<typeof useNavigationHotkeys>[0]) {
  useNavigationHotkeys(props);
  return <input aria-label="field" />;
}

it("Alt+Left goes back and Alt+Right goes forward (v23 B-002, B-003)", () => {
  const back = vi.fn();
  const forward = vi.fn();
  render(<Harness canGoBack canGoForward back={back} forward={forward} />);
  fireEvent.keyDown(document.body, { key: "ArrowLeft", altKey: true });
  fireEvent.keyDown(document.body, { key: "ArrowRight", altKey: true });
  expect(back).toHaveBeenCalledTimes(1);
  expect(forward).toHaveBeenCalledTimes(1);
});

it("does nothing at the history's boundaries", () => {
  const back = vi.fn();
  const forward = vi.fn();
  render(<Harness canGoBack={false} canGoForward={false} back={back} forward={forward} />);
  fireEvent.keyDown(document.body, { key: "ArrowLeft", altKey: true });
  fireEvent.keyDown(document.body, { key: "ArrowRight", altKey: true });
  expect(back).not.toHaveBeenCalled();
  expect(forward).not.toHaveBeenCalled();
});

it("leaves the chord to text fields", () => {
  const back = vi.fn();
  const view = render(<Harness canGoBack canGoForward back={back} forward={vi.fn()} />);
  fireEvent.keyDown(view.getByLabelText("field"), { key: "ArrowLeft", altKey: true });
  expect(back).not.toHaveBeenCalled();
});

it("leaves Alt+Left to the modal that owns the focused button", () => {
  const back = vi.fn();
  const view = render(<>
    <Harness canGoBack canGoForward back={back} forward={vi.fn()} />
    <div role="dialog" aria-modal="true" aria-label="Confirm">
      <button type="button">Keep editing</button>
    </div>
  </>);
  const control = view.getByRole("button", { name: "Keep editing" });
  control.focus();
  fireEvent.keyDown(control, { key: "ArrowLeft", altKey: true });
  expect(back).not.toHaveBeenCalled();
});
