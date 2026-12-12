// @vitest-environment jsdom
import { cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { usePhoneLayout } from "@/ui/design/utils/phonePeek";
import { usePhoneBoard } from "@/ui/extensions/action-board/usePhoneBoard";
import { installPhoneViewport } from "./phoneViewport";

it("routes Android Back to the foreground sheet, then the Lens header, then Android", () => {
  document.documentElement.dataset.lensMobile = "true";
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
  uninstall = installPhoneViewport();
  const root = document.createElement("div");
  root.innerHTML = '<header class="lens-phone-head"><button aria-label="Back"></button></header><div role="dialog" tabindex="-1"></div>';
  document.body.append(root);
  const go = vi.fn();
  root.querySelector("button")!.onclick = go;
  const dialog = root.querySelector<HTMLElement>("[role=dialog]")!;
  vi.spyOn(dialog, "getClientRects").mockReturnValue([new DOMRect(0, 0, 100, 100)] as unknown as DOMRectList);
  dialog.focus();
  const escape = vi.fn();
  dialog.onkeydown = escape;
  const back = () => window.dispatchEvent(new Event("lens:android-back", { cancelable: true }));
  try {
    expect(back()).toBe(false);
    expect(escape).toHaveBeenCalledWith(expect.objectContaining({ key: "Escape" }));
    expect(go).not.toHaveBeenCalled();
    dialog.remove();
    expect(back()).toBe(false);
    expect(go).toHaveBeenCalledTimes(1);
  } finally {
    root.remove();
  }
  expect(back()).toBe(true);
});

let uninstall: ReturnType<typeof installPhoneViewport>;

afterEach(() => {
  cleanup();
  uninstall?.();
  delete document.documentElement.dataset.lensMobile;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("keeps the phone board, peeks and overlay rails on an Android wrapper with a desktop-sized viewport", async () => {
  document.documentElement.dataset.lensMobile = "true";
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (Linux; Android 15) Mobile Safari/537.36");
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  uninstall = installPhoneViewport();
  expect(document.documentElement.hasAttribute("data-lens-phone")).toBe(true);
  const { getRailShellState } = await import("@/stores/workbench/railShell");
  const { result } = renderHook(() => [usePhoneLayout(), usePhoneBoard(), !!getRailShellState().narrow]);
  expect(result.current).toEqual([true, true, true]);
});

it.each([
  ["landscape phone reporting a desktop UA", true, false, 844, 390, 5, true],
  ["wide touchscreen laptop", true, false, 1366, 768, 10, false],
  ["narrow web browser", true, true, 1440, 900, 0, true],
  ["narrow native pane", false, true, 390, 844, 5, false],
] as const)("picks the right layout on a %s", (_, mobile, narrow, width, height, touch, expected) => {
  document.documentElement.toggleAttribute("data-lens-mobile", mobile);
  vi.stubGlobal("screen", { width, height });
  vi.stubGlobal("navigator", { userAgent: "Desktop", maxTouchPoints: touch });
  vi.stubGlobal("matchMedia", () => ({ matches: narrow, addEventListener() {}, removeEventListener() {} }));
  uninstall = installPhoneViewport();
  expect(document.documentElement.hasAttribute("data-lens-phone")).toBe(expected);
  expect(renderHook(() => usePhoneLayout()).result.current).toBe(expected);
});
