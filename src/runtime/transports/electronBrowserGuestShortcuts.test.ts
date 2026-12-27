import { createRequire } from "node:module";
import { describe, expect, it, vi } from "vitest";

type KeyInput = { type: string; key: string; control?: boolean; meta?: boolean; alt?: boolean; shift?: boolean; isAutoRepeat?: boolean };
const { browserGuestShortcut, installBrowserGuestShortcuts } = createRequire(import.meta.url)(
  "../../../electron/browserGuestShortcuts.cjs",
) as {
  browserGuestShortcut(input: KeyInput, platform: string): string | null;
  installBrowserGuestShortcuts(win: unknown, guest: unknown, platform: string): void;
};

const down = (key: string, held: Partial<KeyInput> = {}): KeyInput => ({ type: "keyDown", key, ...held });

describe("keys a website gives up to the Browser", () => {
  it.each([
    [down("l", { control: true }), "linux", "address"],
    [down("L", { meta: true }), "darwin", "address"],
    [down("ArrowLeft", { alt: true }), "linux", "back"],
    [down("ArrowRight", { alt: true }), "win32", "forward"],
    [down("[", { meta: true }), "darwin", "back"],
    [down("]", { meta: true }), "darwin", "forward"],
  ])("%o on %s is %s", (input, platform, shortcut) => {
    expect(browserGuestShortcut(input, platform)).toBe(shortcut);
  });

  it.each([
    [down("ArrowLeft", { alt: true }), "darwin"],
    [down("ArrowLeft", { alt: true, shift: true }), "linux"],
    [down("ArrowLeft", { alt: true, control: true }), "linux"],
    [down("ArrowLeft"), "linux"],
    [down("w", { control: true }), "linux"],
    [down("t", { control: true }), "linux"],
    [down("p", { control: true }), "linux"],
    [{ ...down("l", { control: true }), type: "keyUp" }, "linux"],
  ])("the page keeps %o on %s", (input, platform) => {
    expect(browserGuestShortcut(input, platform)).toBeNull();
  });

  it("tells only the owning window, with the guest it came from", () => {
    let press!: (event: { preventDefault(): void }, input: KeyInput) => void;
    const send = vi.fn();
    const event = { preventDefault: vi.fn() };
    installBrowserGuestShortcuts(
      { isDestroyed: () => false, webContents: { send } },
      { id: 7, on: (_name: string, handler: typeof press) => { press = handler; } }, "linux",
    );
    press(event, down("a"));
    expect(event.preventDefault).not.toHaveBeenCalled();
    press(event, down("ArrowLeft", { alt: true }));
    press(event, down("ArrowLeft", { alt: true, isAutoRepeat: true }));
    press(event, down("l", { control: true }));
    expect(send.mock.calls).toEqual([["lens:browser-walk-shortcut", 7, "back"], ["lens:browser-address-shortcut", 7]]);
    expect(event.preventDefault).toHaveBeenCalledTimes(3);
  });
});
