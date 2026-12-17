import { describe, expect, it } from "vitest";
import {
  DEFAULT_APPEARANCE,
  LIGHT_APPEARANCE,
  normalizePresetKnobs,
  resolveAppearancePalette,
  usesCuratedDarkPalette,
  type AppearanceSettings,
} from "./appearance";
import bundledThemes from "@/ui/features/app-pages/settings/bundledThemes.json";

// Bundled entries are DATA (bundledThemes.json); sourcing the test knobs
// through normalizePresetKnobs keeps the JSON in lockstep with the compiler.
function bundledKnobs(id: string) {
  const entry = [...bundledThemes.themes, ...bundledThemes.presets].find((theme) => theme.id === id);
  if (!entry || !("settings" in entry)) throw new Error(`no bundled entry ${id}`);
  return normalizePresetKnobs(entry.settings as Record<string, unknown>);
}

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

// eslint-disable-next-line import/first
import { compileAppearanceCss } from "./appearance";

describe("compileAppearanceCss — the lens-appearance delta compiler", () => {
  it("emits NOTHING for default settings (foundations + theme own the look)", () => {
    expect(compileAppearanceCss(DEFAULT_APPEARANCE)).toBe("");
  });

  it("emits exactly the accent trio when only the accent changes", () => {
    const css = compileAppearanceCss({ ...DEFAULT_APPEARANCE, accent: "#d97706" });
    expect(css).toContain("--lens-accent: #d97706;");
    expect(css).toContain("--lens-accent-hover: color-mix(in srgb, #d97706 82%, #ffffff);");
    expect(css).toContain("--lens-accent-faint: color-mix(in srgb, #d97706 13%, transparent);");
    // No palette leakage: untouched surfaces fall through to foundations.
    expect(css).not.toContain("--lens-bg-primary");
    expect(css).not.toContain("--lens-font-ui");
  });

  it("emits the full derived palette once a palette knob is touched", () => {
    const css = compileAppearanceCss({ ...DEFAULT_APPEARANCE, background: "#101010" });
    expect(css).toContain("--lens-bg-primary: #101010;");
    expect(css).toContain("--lens-surface-raised: color-mix(");
    expect(css).toContain("--lens-border-focus: color-mix(");
    // Accent untouched -> not emitted even though the palette is.
    expect(css).not.toContain("--lens-accent:");
  });

  it("emits ONLY the ui-size var — the rem ramp scales via the root (type-scaling root fix)", () => {
    const css = compileAppearanceCss({ ...DEFAULT_APPEARANCE, uiFontSize: 21 });
    expect(css).toContain("--lens-font-ui-size: 21px;");
    // No derived px scale: foundations text tokens are rem and follow the
    // scaled document root.
    expect(css).not.toContain("--lens-text-xs");
    expect(css).not.toContain("--lens-font-chat-size");
  });

  it("light mode with untouched knobs emits nothing — the light foundations block renders", () => {
    // themeMode is a MODE, not a delta: switching to light must not emit a
    // dark-default palette over the light foundations.
    expect(compileAppearanceCss({ ...DEFAULT_APPEARANCE, themeMode: "light" })).toBe("");
  });
});

describe("presets on the spine (mode-aware deltas)", () => {
  it("paper preset in light mode compiles to zero deltas (foundations light IS paper)", () => {
    const settings: AppearanceSettings = {
      ...DEFAULT_APPEARANCE,
      ...bundledKnobs("paper"),
      themeMode: "light",
    };
    expect(compileAppearanceCss(settings)).toBe("");
  });

  it("ember preset emits its palette + accent deltas in dark mode", () => {
    const css = compileAppearanceCss({ ...DEFAULT_APPEARANCE, ...bundledKnobs("ember") });
    expect(css).toContain("--lens-bg-primary: #15140f;");
    expect(css).toContain("--lens-accent: #d97706;");
  });

  it("paper's light colors applied while in DARK mode still emit (explicit knobs)", () => {
    const css = compileAppearanceCss({
      ...DEFAULT_APPEARANCE,
      ...bundledKnobs("paper"),
      themeMode: "dark",
    });
    expect(css).toContain("--lens-bg-primary: #f6f3ec;");
  });
});
