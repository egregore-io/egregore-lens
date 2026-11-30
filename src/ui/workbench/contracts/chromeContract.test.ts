import { describe, expect, it } from "vitest";
import {
  appHeaderStyleVars,
  buildChromeContract,
  headerOffsetClassName,
  LENS_HEADER_OFFSET_CLASS,
  LENS_CONTRACT_HEADER_INSET_VAR,
  LENS_CONTRACT_REGION_INLINE_SIZE_VAR,
  LENS_REGION_HEADER_OFFSET_CLASS,
  regionChromeForWorkbenchChrome,
  regionHeaderOffsetClassName,
} from ".";
import {
  createDefaultLayout,
  createIdFactory,
  restoreRegion,
} from "../protocol";

describe("chrome contract builder", () => {
  it("builds chrome from default layout rail and side state", () => {
    const layout = createDefaultLayout(createIdFactory());
    const chrome = buildChromeContract({ layout });
    const styleVars = appHeaderStyleVars(chrome);

    expect(chrome.header.mode).toBe("overlay");
    expect(chrome.regions.left?.inlineSize).toBe(
      "var(--rail-panel-width-px, var(--lens-workbench-left-width, 18vw))",
    );
    expect(chrome.regions.left?.safeAreaClassName).toBe(
      LENS_HEADER_OFFSET_CLASS,
    );
    expect(chrome.regions.right?.inlineSize).toBe(
      "var(--lens-header-side-closed-width)",
    );
    expect(styleVars["--lens-header-rail-width"]).toBe(
      `max(var(--lens-header-rail-closed-width), ${chrome.regions.left?.inlineSize})`,
    );
    expect(styleVars["--lens-header-side-width"]).toBe(
      chrome.regions.right?.inlineSize,
    );
  });

  it("preserves closed-rail floor width for header controls when left rail is closed or collapsed", () => {
    const base = createDefaultLayout(createIdFactory());
    for (const mode of ["closed", "collapsed"] as const) {
      const layout = {
        ...base,
        regions: {
          ...base.regions,
          left: { ...base.regions.left, mode },
        },
      };
      const chrome = buildChromeContract({ layout });
      const styleVars = appHeaderStyleVars(chrome);
      expect(chrome.regions.left?.inlineSize).toBe(
        "var(--lens-header-rail-closed-width)",
      );
      expect(styleVars["--lens-header-rail-width"]).toBe(
        "var(--lens-header-rail-closed-width)",
      );
    }
  });

  it("marks open right region as header-offset by contract", () => {
    const ids = createIdFactory();
    const layout = restoreRegion(createDefaultLayout(ids), "right", ids);
    const chrome = buildChromeContract({ layout });
    const right = regionChromeForWorkbenchChrome(chrome, "right", "tile-frame");

    expect(right.inlineSize).toBe("var(--side-panel-width-px, 0px)");
    expect(right.safeAreaClassName).toBe(LENS_REGION_HEADER_OFFSET_CLASS);
    expect(right.controls).toBe("tile-frame");
    expect(right.styleVars[LENS_CONTRACT_HEADER_INSET_VAR]).toBe(
      chrome.header.insetBlockStart,
    );
    expect(right.styleVars[LENS_CONTRACT_REGION_INLINE_SIZE_VAR]).toBe(
      right.inlineSize,
    );
  });

  it("does not emit offset classes for reserved or hidden headers", () => {
    const layout = createDefaultLayout(createIdFactory());
    const reserved = buildChromeContract({
      header: { mode: "reserved", safeAreaClassName: "reserved-offset" },
      layout,
    });
    const hidden = buildChromeContract({
      header: { mode: "hidden" },
      layout,
    });

    expect(headerOffsetClassName(reserved.header)).toBe("");
    expect(regionHeaderOffsetClassName("right", reserved.header)).toBe("");
    expect(reserved.regions.right?.safeAreaClassName).toBe("");
    expect(headerOffsetClassName(hidden.header)).toBe("");
    expect(hidden.regions.right?.safeAreaClassName).toBe("");
  });

  it("merges explicit region overrides over layout-derived chrome", () => {
    const layout = createDefaultLayout(createIdFactory());
    const chrome = buildChromeContract({
      layout,
      regions: {
        main: {
          safeAreaClassName: "main-safe-area",
          styleVars: { "--lens-test-chrome": "1" },
        },
      },
    });

    expect(chrome.regions.main?.safeAreaClassName).toBe("main-safe-area");
    expect(chrome.regions.main?.styleVars["--lens-test-chrome"]).toBe("1");
    expect(chrome.regions.main?.styleVars[LENS_CONTRACT_HEADER_INSET_VAR]).toBe(
      chrome.header.insetBlockStart,
    );
  });
});
