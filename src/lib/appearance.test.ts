import { describe, expect, it } from "vitest";
import {
  DEFAULT_APPEARANCE,
  LIGHT_APPEARANCE,
  resolveAppearancePalette,
  usesCuratedDarkPalette,
  type AppearanceSettings,
} from "./appearance";

// The curated dark palette ships as literal hexes; the derived path emits
// color-mix() strings. So a literal-hex surface is the unambiguous tell that
// the curated palette (not the derived greys) is in effect.
const CURATED = { bgPrimary: "#000000", surfaceRaised: "#161616", borderStrong: "#2c2c2c" };

describe("usesCuratedDarkPalette", () => {
  it("is true for the default appearance", () => {
    expect(usesCuratedDarkPalette(DEFAULT_APPEARANCE)).toBe(true);
  });

  // The regression that caused every 'grey' report: a custom accent threw away
  // the whole curated palette, even though accent never feeds a surface.
  it("stays true when only the accent changes", () => {
    const custom: AppearanceSettings = { ...DEFAULT_APPEARANCE, accent: "#d97706" };
    expect(usesCuratedDarkPalette(custom)).toBe(true);
  });

  it("stays true when only fonts / font sizes / sidebar / chat width change", () => {
    expect(
      usesCuratedDarkPalette({
        ...DEFAULT_APPEARANCE,
        uiFontSize: 21,
        chatFontSize: 13,
        codeFontSize: 18,
        uiFont: "Comic Sans",
        translucentSidebar: true,
        chatWidth: 72,
      }),
    ).toBe(true);
  });

  it("is false once a derivation input (bg / fg / contrast) changes", () => {
    expect(usesCuratedDarkPalette({ ...DEFAULT_APPEARANCE, background: "#101010" })).toBe(false);
    expect(usesCuratedDarkPalette({ ...DEFAULT_APPEARANCE, foreground: "#f0f0f0" })).toBe(false);
    expect(usesCuratedDarkPalette({ ...DEFAULT_APPEARANCE, contrast: 70 })).toBe(false);
  });

  it("is false for light mode (curated palette is dark-only)", () => {
    expect(usesCuratedDarkPalette(LIGHT_APPEARANCE)).toBe(false);
  });
});

describe("resolveAppearancePalette", () => {
  it("returns the curated palette verbatim for the default appearance", () => {
    const p = resolveAppearancePalette(DEFAULT_APPEARANCE);
    expect(p.bgPrimary).toBe(CURATED.bgPrimary);
    expect(p.surfaceRaised).toBe(CURATED.surfaceRaised);
    expect(p.borderStrong).toBe(CURATED.borderStrong);
  });

  it("keeps the curated palette when only the accent changes", () => {
    const p = resolveAppearancePalette({ ...DEFAULT_APPEARANCE, accent: "#d97706" });
    expect(p.surfaceRaised).toBe(CURATED.surfaceRaised); // not a color-mix() grey
  });

  it("derives from the custom background once bg changes", () => {
    const p = resolveAppearancePalette({ ...DEFAULT_APPEARANCE, background: "#101010" });
    expect(p.bgPrimary).toBe("#101010");
    expect(p.surfaceRaised.startsWith("color-mix(")).toBe(true);
  });

  // Continuity: a 1-point contrast nudge off the default must land on the
  // curated anchors, so the boundary is seamless rather than a grey cliff.
  it("reproduces the curated anchors just off the default (contrast 59)", () => {
    const p = resolveAppearancePalette({ ...DEFAULT_APPEARANCE, contrast: 59 });
    // baseMix 4 -> #0a0a0a, raisedMix 9 -> #161616, liftMix 11 -> #1c1c1c.
    expect(p.bgSecondary).toBe("color-mix(in srgb, #000000 96%, #ffffff)");
    expect(p.surfaceRaised).toBe("color-mix(in srgb, #000000 91%, #ffffff)");
    expect(p.bgHover).toBe("color-mix(in srgb, #000000 89%, #ffffff)");
  });
});
