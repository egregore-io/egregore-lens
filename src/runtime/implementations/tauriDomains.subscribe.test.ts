// @vitest-environment jsdom
/**
 * T-1170 audit step 1, defect 1: `subscribe(channel)` (behind `useSubscribe`)
 * hears the window event its channel's change arrives as, not a raw native
 * channel that nothing emits any more.
 */
import { describe, expect, it, vi } from "vitest";

const nativeListen = vi.fn(async () => () => {});
vi.mock("../transports/nativeEvents", () => ({ nativeListen: (...args: unknown[]) => nativeListen(...(args as [])) }));

import { CHANNEL_WINDOW_EVENTS } from "../lanes/coreLanes";
import { subscribe } from "./tauriDomains";
import { onDisplayShapeUpdated } from "./tauriCommands";

describe("subscribe(channel) follows the live change source", () => {
  it.each([
    ["profiles_changed", CHANNEL_WINDOW_EVENTS.profiles_changed],
    ["sessions_changed", "lens:sessions-refresh"],
    ["projects_changed", "lens:projects-refresh"],
  ] as const)("%s fires on %s and stops after unlisten", async (channel, windowEvent) => {
    const got: unknown[] = [];
    const unlisten = await subscribe(channel, (payload) => got.push(payload));
    window.dispatchEvent(new CustomEvent(windowEvent, { detail: { id: "x" } }));
    unlisten();
    window.dispatchEvent(new CustomEvent(windowEvent, { detail: { id: "y" } }));
    expect(got).toEqual([{ id: "x" }]);
    expect(nativeListen).not.toHaveBeenCalled();
  });

  it("onDisplayShapeUpdated hears the sessions-lane notice", async () => {
    const got: unknown[] = [];
    const unlisten = await onDisplayShapeUpdated((payload) => got.push(payload));
    window.dispatchEvent(new CustomEvent(CHANNEL_WINDOW_EVENTS.display_shape_updated, { detail: { session_id: "s9" } }));
    unlisten();
    expect(got).toEqual([{ session_id: "s9" }]);
  });
});
