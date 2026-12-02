// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import {
  applyAppearanceSettings,
  compileAppearanceCss,
  DEFAULT_APPEARANCE,
  normalizeAppearanceSettings,
  normalizePresetKnobs,
  type AppearanceSettings,
} from "./appearance";

describe("surface finish (v23 Glass / Matte)", () => {
  it("defaults to Glass and reads only the two known finishes", () => {
    expect(DEFAULT_APPEARANCE.surface).toBe("glass");
    expect(normalizeAppearanceSettings({}).surface).toBe("glass");
    expect(normalizeAppearanceSettings({ surface: "matte" }).surface).toBe("matte");
    expect(normalizeAppearanceSettings({ surface: "chrome" }).surface).toBe("glass");
  });

  it("accepts the finish as a preset knob and drops anything else", () => {
    expect(normalizePresetKnobs({ surface: "matte" })).toEqual({ surface: "matte" });
    expect(normalizePresetKnobs({ surface: 1 })).toEqual({});
  });

  it("is a signal on the root, not a palette delta", () => {
    const matte: AppearanceSettings = { ...DEFAULT_APPEARANCE, surface: "matte" };
    expect(compileAppearanceCss(matte)).toBe(compileAppearanceCss(DEFAULT_APPEARANCE));
    applyAppearanceSettings(matte);
    expect(document.documentElement.dataset.surface).toBe("matte");
    applyAppearanceSettings(DEFAULT_APPEARANCE);
    expect(document.documentElement.dataset.surface).toBe("glass");
  });
});
