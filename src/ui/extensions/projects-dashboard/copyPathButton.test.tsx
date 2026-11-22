// @vitest-environment jsdom
// A path the project page needs but does not print (C44 "Paths on the
// project page"): a copy button named for what it copies, the full path in
// its tooltip, a short confirmation, and a visible failure. It copies
// through the clipboard as the other copy controls in Lens do.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CopyPathButton } from "./copyPathButton";

const PATH = "/home/u/.local/state/lens/projects/58838ccc278b435c9cb1a7142f505dad";
let writeText: ReturnType<typeof vi.fn>;

beforeEach(() => {
  writeText = vi.fn(async () => undefined);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("CopyPathButton", () => {
  it("is an icon button named for what it copies, with the path only in its tooltip", async () => {
    const view = render(<CopyPathButton path={PATH} name="nerve center" />);
    const button = screen.getByRole("button", { name: "Copy nerve center path" });
    expect(view.container.textContent).not.toContain(PATH);
    fireEvent.focus(button);
    expect((await screen.findAllByText(PATH)).length).toBeGreaterThan(0);
  });

  it("copies the exact path and confirms briefly", async () => {
    vi.useFakeTimers();
    render(<CopyPathButton path={PATH} name="nerve center" />);
    const button = screen.getByRole("button", { name: "Copy nerve center path" });
    await act(async () => {
      fireEvent.click(button);
    });
    expect(writeText).toHaveBeenCalledWith(PATH);
    expect(button.getAttribute("data-copied")).toBe("copied");
    expect(screen.getByRole("status").textContent).toBe("Copied");
    act(() => {
      vi.advanceTimersByTime(1600);
    });
    expect(button.getAttribute("data-copied")).toBeNull();
    expect(screen.getByRole("status").textContent).toBe("");
  });

  it("says so when the copy fails or there is no clipboard", async () => {
    writeText.mockRejectedValueOnce(new Error("denied"));
    render(<CopyPathButton path={PATH} name="lens" />);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Copy lens path" }));
    });
    expect(screen.getByRole("status").textContent).toBe("Copy failed");
    cleanup();
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
    render(<CopyPathButton path={PATH} name="lens" />);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Copy lens path" }));
    });
    expect(screen.getByRole("status").textContent).toBe("Copy failed");
  });
});
