// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PhoneBoxKey, type PhoneBoxMain } from "./phoneBox";

const send = vi.fn();
const stop = vi.fn();
const SEND: PhoneBoxMain = { does: "send", label: "Send", press: send };
const STOP: PhoneBoxMain = { does: "stop", label: "Stop", press: stop };

describe("the round key of the message box on the phone", () => {
  afterEach(() => { cleanup(); send.mockClear(); stop.mockClear(); });

  it("the second half of a double tap on Send never stops what was sent", () => {
    const { rerender } = render(<PhoneBoxKey main={SEND} />);
    const key = screen.getByRole("button", { name: "Send" });
    fireEvent.pointerDown(key);
    fireEvent.click(key, { detail: 1 });
    rerender(<PhoneBoxKey main={STOP} />);
    fireEvent.pointerDown(key);
    fireEvent.click(key, { detail: 2 });
    expect(send).toHaveBeenCalledOnce();
    expect(stop).not.toHaveBeenCalled();
    fireEvent.pointerDown(key);
    fireEvent.click(key, { detail: 1 });
    expect(stop).toHaveBeenCalledOnce();
  });

  it("a tap counts only for the sign it began on", () => {
    const { rerender } = render(<PhoneBoxKey main={SEND} />);
    const key = screen.getByRole("button", { name: "Send" });
    fireEvent.pointerDown(key);
    rerender(<PhoneBoxKey main={STOP} />);
    fireEvent.click(key, { detail: 1 });
    expect(stop).not.toHaveBeenCalled();
    fireEvent.pointerDown(key);
    rerender(<PhoneBoxKey main={SEND} />);
    fireEvent.click(key, { detail: 1 });
    expect(send).not.toHaveBeenCalled();
  });
});
