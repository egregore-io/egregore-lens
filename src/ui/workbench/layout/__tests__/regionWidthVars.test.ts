// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import {
  applyLastRegionWidthsToHeader,
  applyLastSideWidthToElement,
  publishRegionWidths,
} from "../regionWidthVars";

describe("regionWidthVars", () => {
  it("re-applies unchanged rail and side widths to a replaced header and side element", () => {
    const shell = document.createElement("div");
    shell.className = "lens-app-shell";
    const firstHeader = document.createElement("div");
    firstHeader.className = "lens-app-header";
    const firstSide = document.createElement("div");
    firstSide.className = "lens-tiled-side";
    shell.append(firstHeader, firstSide);
    document.body.append(shell);

    try {
      publishRegionWidths("264px", "420px", firstSide, firstSide);
      expect(firstHeader.style.getPropertyValue("--rail-panel-width-px")).toBe("264px");
      expect(firstHeader.style.getPropertyValue("--side-panel-width-px")).toBe("420px");
      expect(firstSide.style.getPropertyValue("--side-panel-width-px")).toBe("420px");

      // Simulate AppHeader switching branch ("rail-only" <-> normal) with identical widths.
      const replacedHeader = document.createElement("div");
      replacedHeader.className = "lens-app-header";
      firstHeader.replaceWith(replacedHeader);
      expect(replacedHeader.style.getPropertyValue("--rail-panel-width-px")).toBe("");
      expect(replacedHeader.style.getPropertyValue("--side-panel-width-px")).toBe("");

      applyLastRegionWidthsToHeader(replacedHeader);
      expect(replacedHeader.style.getPropertyValue("--rail-panel-width-px")).toBe("264px");
      expect(replacedHeader.style.getPropertyValue("--side-panel-width-px")).toBe("420px");

      // Simulate side element remounting with identical width.
      const replacedSide = document.createElement("div");
      replacedSide.className = "lens-tiled-side";
      firstSide.replaceWith(replacedSide);
      expect(replacedSide.style.getPropertyValue("--side-panel-width-px")).toBe("");

      applyLastSideWidthToElement(replacedSide);
      expect(replacedSide.style.getPropertyValue("--side-panel-width-px")).toBe("420px");

      // Also verify publishRegionWidths itself does not skip a brand-new element when widths match.
      const thirdHeader = document.createElement("div");
      thirdHeader.className = "lens-app-header";
      const thirdSide = document.createElement("div");
      thirdSide.className = "lens-tiled-side";
      replacedHeader.replaceWith(thirdHeader);
      replacedSide.replaceWith(thirdSide);

      publishRegionWidths("264px", "420px", thirdSide, thirdSide);
      expect(thirdHeader.style.getPropertyValue("--rail-panel-width-px")).toBe("264px");
      expect(thirdHeader.style.getPropertyValue("--side-panel-width-px")).toBe("420px");
      expect(thirdSide.style.getPropertyValue("--side-panel-width-px")).toBe("420px");
    } finally {
      shell.remove();
    }
  });

  it("updates header and remounted header to 0px when both rail and side refs are removed", () => {
    const shell = document.createElement("div");
    shell.className = "lens-app-shell";
    const root = document.createElement("div");
    root.className = "lens-tiled-root";
    const header = document.createElement("div");
    header.className = "lens-app-header";
    const leftRail = document.createElement("div");
    leftRail.className = "lens-tiled-rail";
    root.append(leftRail);
    shell.append(header, root);
    document.body.append(shell);

    try {
      publishRegionWidths("264px", "0px", root, null);
      expect(header.style.getPropertyValue("--rail-panel-width-px")).toBe("264px");
      expect(header.style.getPropertyValue("--side-panel-width-px")).toBe("0px");

      // Remove rail so both rail/side refs are gone; stable rootRef keeps the shell scope.
      leftRail.remove();
      publishRegionWidths("0px", "0px", root, null);
      expect(header.style.getPropertyValue("--rail-panel-width-px")).toBe("0px");
      expect(header.style.getPropertyValue("--side-panel-width-px")).toBe("0px");

      // A header remounted afterwards inherits 0px rather than stale 264px.
      const remountedHeader = document.createElement("div");
      remountedHeader.className = "lens-app-header";
      header.replaceWith(remountedHeader);
      applyLastRegionWidthsToHeader(remountedHeader);
      expect(remountedHeader.style.getPropertyValue("--rail-panel-width-px")).toBe("0px");
      expect(remountedHeader.style.getPropertyValue("--side-panel-width-px")).toBe("0px");
    } finally {
      shell.remove();
    }
  });
});
