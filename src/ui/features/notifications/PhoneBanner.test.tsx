// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { toast } from "@/stores/toasts";
import { BannerControl, PhoneBannerProvider } from "./PhoneBanner";
import { ToastHost } from "./ToastHost";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.documentElement.removeAttribute("data-lens-phone");
  document.documentElement.removeAttribute("data-lens-mobile");
});

function view() {
  return <PhoneBannerProvider>
    <div className="lens-composer-shell">
      <textarea aria-label="Draft" defaultValue="Keep typing" />
      <BannerControl requestKey="one" title="Review task">Respond</BannerControl>
    </div>
    <ToastHost />
  </PhoneBannerProvider>;
}

it("bounds legacy controls and transient notices above a multiline draft without taking focus", () => {
  document.documentElement.setAttribute("data-lens-phone", "");
  document.documentElement.setAttribute("data-lens-mobile", "");
  let resize!: () => void;
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback: () => void) { resize = callback; }
    observe() {}
    disconnect() {}
  });
  let top = 300;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function(this: HTMLElement) {
    return new DOMRect(0, this.matches(".lens-composer-shell") ? top : 60, 360, 100);
  });
  render(view());
  const draft = screen.getByLabelText("Draft") as HTMLTextAreaElement;
  draft.focus();
  const action = vi.fn();
  act(() => { toast({ message: "Archived", actionLabel: "Undo", onAction: action }); });
  const lane = screen.getByText("Archived").closest<HTMLElement>(".lens-toast-viewport")!;
  expect(lane.contains(screen.getByText("Review task"))).toBe(true);
  expect(lane.style.getPropertyValue("--banner-room")).toBe("232px");
  top = 176;
  resize();
  expect(lane.style.getPropertyValue("--banner-room")).toBe("108px");
  expect(document.activeElement).toBe(draft);
  fireEvent.click(screen.getByRole("button", { name: "Undo" }));
  expect(action).toHaveBeenCalledOnce();
  expect(draft.value).toBe("Keep typing");
});

it("keeps desktop controls in the composer and leaves no empty viewport", () => {
  render(view());
  expect(screen.getByText("Respond").closest(".lens-composer-shell")).toBeTruthy();
  expect(document.querySelector(".lens-toast-viewport")).toBeNull();
});

it("skips document.body observation and composer layout reads when the phone banner lane is empty", () => {
  document.documentElement.setAttribute("data-lens-phone", "");
  document.documentElement.setAttribute("data-lens-mobile", "");
  const observeCalls: Element[] = [];
  vi.stubGlobal("ResizeObserver", class {
    observe(target: Element) { observeCalls.push(target); }
    disconnect() {}
  });
  const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect");
  render(
    <PhoneBannerProvider>
      <div className="lens-composer-shell" />
      <ToastHost />
    </PhoneBannerProvider>,
  );
  expect(observeCalls).toHaveLength(0);
  expect(rectSpy).not.toHaveBeenCalled();

  act(() => { toast({ message: "Saved" }); });
  expect(observeCalls.length).toBeGreaterThan(0);
  expect(rectSpy).toHaveBeenCalled();
});
