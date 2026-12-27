// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { installPressDiagnostics } from "./pressDiagnostics";

let stop: (() => void) | undefined;
afterEach(() => {
  stop?.();
  document.body.replaceChildren();
  delete document.documentElement.dataset.lensPanelDragActive;
  vi.restoreAllMocks();
});

function press(target: Element) {
  return target.dispatchEvent(new Event("pointerdown", { bubbles: true, cancelable: true }));
}

it("records an invisible ancestor without logging user content or blocking the press", () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  stop = installPressDiagnostics("popout", () => false);
  document.body.innerHTML = '<div class="lens-overlay-band" data-overlay-kind="ticket-popup"><button id="private">private</button></div>';
  const button = document.querySelector("button")!;
  button.checkVisibility = options => !options?.checkOpacity;
  expect(press(button)).toBe(true);
  press(button);
  expect(warn).toHaveBeenCalledTimes(1);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining("invisible layer=ticket-popup window=popout"));
  expect(JSON.stringify(warn.mock.calls)).not.toContain("private");
});

it("identifies transparent layers without trusting arbitrary overlay names", () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  stop = installPressDiagnostics("main", () => false);
  document.body.innerHTML = '<div class="lens-overlay-band" data-overlay-kind="/private" style="position:fixed;background:transparent"></div>';
  press(document.body.firstElementChild!);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining("transparent-layer layer=.lens-overlay-band window=main"));
  expect(JSON.stringify(warn.mock.calls)).not.toContain("private");
});

it("ignores normal hits and reports a resize still active at the next press", () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  stop = installPressDiagnostics("main", () => false);
  const button = document.body.appendChild(document.createElement("button"));
  press(button);
  expect(warn).not.toHaveBeenCalled();
  document.documentElement.dataset.lensPanelDragActive = "true";
  press(button);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining("drag=resize"));
  stop();
  press(document.body);
  expect(warn).toHaveBeenCalledTimes(1);
});

it("names a covering layer that takes the press, and leaves presses in its dialog alone", () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  stop = installPressDiagnostics("main", () => false);
  document.body.innerHTML = '<div class="lens-dialog-frame-overlay private" style="position:fixed;background:black"><section role="dialog"><p>private</p></section></div>' +
    '<div class="private" style="position:fixed;background:black"><i>private</i></div>';
  for (const layer of document.body.children) {
    layer.getBoundingClientRect = () => ({ width: innerWidth, height: innerHeight }) as DOMRect;
  }
  press(document.querySelector("p")!);
  expect(warn).not.toHaveBeenCalled();
  press(document.body.firstElementChild!);
  expect(warn).toHaveBeenLastCalledWith(expect.stringContaining("taken-by-layer layer=.lens-dialog-frame-overlay window=main"));
  press(document.querySelector("i")!);
  expect(warn).toHaveBeenLastCalledWith(expect.stringContaining("taken-by-layer layer=other window=main"));
  expect(JSON.stringify(warn.mock.calls)).not.toContain("private");
});

it("names an inert part that lets the press fall through", () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  stop = installPressDiagnostics("main", () => false);
  document.body.innerHTML = '<main><div inert data-behind-maximized="true">private</div></main>';
  document.querySelector("[inert]")!.getBoundingClientRect = () => ({ left: 0, top: 0, right: 100, bottom: 100 }) as DOMRect;
  const at = (clientX: number) => document.querySelector("main")!
    .dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, clientX, clientY: 10 }));
  at(200);
  expect(warn).not.toHaveBeenCalled();
  at(10);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining("inert layer=[data-behind-maximized] window=main"));
});

it("notes when the system's file window opens and closes", () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  stop = installPressDiagnostics("main", () => false);
  document.body.innerHTML = '<input type="file"><input type="checkbox">';
  const [file, box] = document.querySelectorAll("input");
  box!.click();
  file!.dispatchEvent(new Event("click", { bubbles: true }));
  file!.dispatchEvent(new Event("cancel", { bubbles: true }));
  expect(warn.mock.calls.map(call => call[0])).toEqual(["opened", "closed"]
    .map(state => `[lens:press] file-window ${state} window=main`));
});
