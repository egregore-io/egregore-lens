import { describe, expect, it } from "vitest";
import { createRequire } from "node:module";
import { nativeSurfaceStateFragment, parseNativeSurfaceStateFragment } from "./nativeSurfaceState";

const require = createRequire(import.meta.url);
const host = require("../../../../electron/nativePaneWindow.cjs") as { nativeSurfaceStateFragment: typeof nativeSurfaceStateFragment };

describe("native state transfer boundary", () => {
  const state = { surfaceId: "browser-1", snapshot: { tabs: ["a", "b"], activeTabId: "b", draftOpen: true } };
  it("round trips the same bounded state through Electron and Tauri fragment encoders", () => {
    expect(host.nativeSurfaceStateFragment(state)).toBe(nativeSurfaceStateFragment(state));
    expect(parseNativeSurfaceStateFragment(`#${host.nativeSurfaceStateFragment(state)}`)).toEqual(state);
  });
  it.each([
    { ...state, surfaceId: "" },
    { ...state, snapshot: [] },
    { ...state, snapshot: { text: "x".repeat(65536) } },
    { ...state, snapshot: JSON.parse('{"__proto__":{"polluted":true}}') },
  ])("rejects malformed transfers at both host and renderer", (invalid) => {
    expect(() => nativeSurfaceStateFragment(invalid as never)).toThrow();
    expect(() => host.nativeSurfaceStateFragment(invalid as never)).toThrow();
    expect(() => parseNativeSurfaceStateFragment(`#surfaceState=${encodeURIComponent(JSON.stringify(invalid))}`)).toThrow();
  });
});
